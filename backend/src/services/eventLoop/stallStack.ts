/**
 * The call stack of a long event-loop stall, taken while the loop is still
 * blocked (services/eventLoop/monitor.ts; docs/agents/observability.md,
 * "Event loop"). Off unless eventloop-stall-profile-seconds (a number flag,
 * the service context) is above 0.
 *
 * The stall detector runs on the loop it watches, so it can only report a
 * stall once it is over. This watchdog runs on a worker thread instead: the
 * main thread stamps a shared heartbeat every 100 ms, and once the stamp is
 * at least the flag's seconds old the worker connects to the main thread's
 * inspector (connectToMainThread) and sends Debugger.pause. The inspector
 * delivers that as a V8 interrupt, so it lands inside the blocking code (a
 * JS loop at its next back-edge, a sync zlib/fs call at its next JS frame);
 * the paused call frames are the stack of whatever holds the loop. The
 * worker resumes the thread at once: one capture per stall, at most once
 * per 15 min.
 *
 * The worker writes the `[EVENTLOOP] stall stack` line straight to fd 2, so
 * it reaches the logs even if the loop never comes back and the ASG replaces
 * the host. Function names and source locations only, nothing a request
 * carried. The flag is read on the main thread (the flag client lives
 * there) every minute, and handed to the worker through the shared buffer.
 */
import { performance } from 'perf_hooks';
import { Worker } from 'worker_threads';

export const STALL_STACK_MIN_GAP_MS = 15 * 60_000;
export const HEARTBEAT_MS = 100;
export const CHECK_MS = 100;
export const FLAG_REFRESH_MS = 60_000;
export const MAX_FRAMES = 40;
/** How long the worker waits on each inspector answer before giving up (and resuming the thread). */
/** Wait before replacing a worker that exited. */
export const WORKER_RESTART_MS = 1_000;
export const STEP_TIMEOUT_MS = 30_000;

/** What the worker reports for one capture. */
export interface StallStack {
  /** How long the heartbeat was stale when the pause was sent. */
  blockedMs: number;
  /** True when the heartbeat had not moved by the time the thread paused: the frames are from inside the stall. */
  duringStall: boolean;
  frames: string[];
  line: string;
}

export interface StallStackDeps {
  /** The flag: the shortest stall, in seconds, whose stack is taken; 0 or less is off. */
  minStallSeconds: () => Promise<number>;
  minGapMs?: number;
  flagRefreshMs?: number;
  /** How long the worker waits on each inspector answer; defaults to STEP_TIMEOUT_MS. */
  stepTimeoutMs?: number;
  /**
   * Called once with a function that re-reads the flag now. The flag source calls it when the
   * flag can have changed (the flag client got its flags, the flag was edited), so the
   * watchdog does not wait for the next periodic refresh.
   */
  watchFlag?: (refresh: () => void) => void;
  /** After each capture, on the main thread once it runs again. */
  onCapture?: (s: StallStack) => void;
}

// Plain CommonJS, run with `eval: true`, so it needs no build step of its own.
const WORKER_SOURCE = String.raw`
const { workerData, parentPort } = require('node:worker_threads');
const inspector = require('node:inspector');
const { writeSync } = require('node:fs');
const { heartbeat, config, checkMs, minGapMs, maxFrames, stepTimeoutMs } = workerData;
const beat = new BigInt64Array(heartbeat);
const cfg = new Int32Array(config);
const nowMs = () => Math.round(performance.timeOrigin + performance.now());

function shortUrl(url) {
  if (!url) return '';
  const u = url.replace(/^file:\/\//, '');
  const nm = u.lastIndexOf('node_modules/');
  if (nm >= 0) return u.slice(nm + 'node_modules/'.length);
  const m = u.match(/\/(?:src|dist)\/(.+)$/);
  return m ? m[1] : (u.split('/').pop() || u);
}

function within(promise, what) {
  // The inspector may answer (or fail) after the timer wins; that late result is not an error.
  promise.catch(() => {});
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' timed out')), stepTimeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

async function capture(stamp, blockedMs) {
  const session = new inspector.Session();
  session.connectToMainThread();
  const post = (method, params) => new Promise((resolve, reject) =>
    session.post(method, params || {}, (err, res) => (err ? reject(err) : resolve(res))));
  const urls = new Map();
  session.on('Debugger.scriptParsed', m => urls.set(m.params.scriptId, m.params.url));
  const paused = new Promise(resolve => session.once('Debugger.paused', m => resolve(m.params)));
  try {
    await within(post('Debugger.enable'), 'Debugger.enable');
    await within(post('Debugger.pause'), 'Debugger.pause');
    const params = await within(paused, 'the pause');
    const duringStall = Atomics.load(beat, 0) === stamp;
    const frames = params.callFrames.slice(0, maxFrames).map(f => {
      const where = shortUrl(urls.get(f.location.scriptId) || f.url || '');
      return (f.functionName || '(anonymous)') + (where ? ' (' + where + ':' + (f.location.lineNumber + 1) + ')' : '');
    });
    return { blockedMs, duringStall, frames };
  } finally {
    // Resumes the thread whatever happened above; disconnecting releases a pause too.
    try { await within(post('Debugger.resume'), 'Debugger.resume'); } catch {}
    try { await within(post('Debugger.disable'), 'Debugger.disable'); } catch {}
    session.disconnect();
  }
}

process.on('unhandledRejection', err => {
  try { writeSync(2, '[EVENTLOOP] stall stack worker ignored: ' + ((err && err.message) || String(err)) + '\n'); } catch {}
});

let busy = false;
let last = -Infinity;
// One capture per stall: the heartbeat has to move before the next.
let lastStamp = null;
setInterval(() => {
  const thresholdMs = Atomics.load(cfg, 0);
  if (busy || thresholdMs <= 0) return;
  const stamp = Atomics.load(beat, 0);
  const blockedMs = nowMs() - Number(stamp);
  if (blockedMs < thresholdMs || stamp === lastStamp || nowMs() - last < minGapMs) return;
  busy = true;
  last = nowMs();
  lastStamp = stamp;
  capture(stamp, blockedMs).then(r => {
    const line = '[EVENTLOOP] stall stack blocked>=' + r.blockedMs + 'ms ' + (r.duringStall ? 'paused during the stall' : 'paused after the stall ended')
      + ' at: ' + r.frames.join(' <- ');
    try { writeSync(2, line + '\n'); } catch {}
    parentPort.postMessage({ ...r, line });
  }, err => {
    try { writeSync(2, '[EVENTLOOP] stall stack failed: ' + ((err && err.message) || String(err)) + '\n'); } catch {}
  }).finally(() => { busy = false; });
}, checkMs);
`;

/** Start the heartbeat, the flag refresh and the worker. Never throws; returns the stop function. */
export function startStallStackWatchdog(deps: StallStackDeps): () => void {
  const heartbeat = new SharedArrayBuffer(8);
  const config = new SharedArrayBuffer(4);
  const beat = new BigInt64Array(heartbeat);
  const cfg = new Int32Array(config);
  const stamp = () => Atomics.store(beat, 0, BigInt(Math.round(performance.timeOrigin + performance.now())));
  stamp();

  const refresh = async () => {
    try {
      const seconds = await deps.minStallSeconds();
      const ms = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.round(seconds * 1000), 2 ** 31 - 1) : 0;
      Atomics.store(cfg, 0, ms);
    } catch {
      Atomics.store(cfg, 0, 0);
    }
  };

  let worker: Worker | null = null;
  let stopped = false;
  let restartTimer: NodeJS.Timeout | null = null;
  const spawn = (): boolean => {
    try {
      const w = new Worker(WORKER_SOURCE, {
        eval: true,
        // Nothing the main process was started with (an --require, an --inspect) belongs in it.
        execArgv: [],
        workerData: {
          heartbeat, config, checkMs: CHECK_MS, minGapMs: deps.minGapMs ?? STALL_STACK_MIN_GAP_MS, maxFrames: MAX_FRAMES,
          stepTimeoutMs: deps.stepTimeoutMs ?? STEP_TIMEOUT_MS,
        },
      });
      w.unref();
      w.on('message', (s: StallStack) => { try { deps.onCapture?.(s); } catch { /* never */ } });
      w.on('error', err => console.warn('[EVENTLOOP] stall stack watchdog stopped:', err.message));
      // A worker that dies for any reason is replaced, so the watchdog outlives one bad capture.
      w.on('exit', () => {
        if (stopped || worker !== w) return;
        restartTimer = setTimeout(() => { restartTimer = null; if (!stopped) spawn(); }, WORKER_RESTART_MS);
        restartTimer.unref?.();
      });
      worker = w;
      return true;
    } catch (err) {
      console.warn('[EVENTLOOP] could not start the stall stack watchdog:', (err as Error).message);
      return false;
    }
  };
  if (!spawn()) return () => {};

  const beatTimer = setInterval(stamp, HEARTBEAT_MS);
  beatTimer.unref?.();
  void refresh();
  try { deps.watchFlag?.(() => { void refresh(); }); } catch { /* never */ }
  const flagTimer = setInterval(() => { void refresh(); }, deps.flagRefreshMs ?? FLAG_REFRESH_MS);
  flagTimer.unref?.();
  return () => {
    stopped = true;
    if (restartTimer) clearTimeout(restartTimer);
    clearInterval(beatTimer);
    clearInterval(flagTimer);
    void worker?.terminate();
  };
}
