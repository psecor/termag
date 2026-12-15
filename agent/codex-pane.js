'use strict';
// The lifecycle of a Codex agent pane, owned by the per-user agent: its
// bridge (agent/codex-status-bridge.js, which starts the pane's app server and
// posts its status) and the `--remote` client typed into the pane. Kept apart
// from agent.js so it can be tested: the agent has no hot reload.
//
//   * One bridge per pane, and one start at a time per pane. A start first
//     stops the pane's old bridge and waits for it to exit (bounded, then its
//     whole process group, app server included, is killed): its app server holds the pane's thread, and a
//     resume under the new one must not race the old server writing the same
//     rollout. Its last status post (not_running) lands before the new
//     bridge's first (idle), not after it.
//   * The client is typed only once the bridge says its app server answers
//     (READY_LINE). Typed earlier, the client fails to connect ("Connection
//     refused") and the pane is left at a shell. A bridge that exits or never
//     gets ready fails the start, and nothing is typed.
//   * The pane's thread, as the bridge reports it (THREAD_LINE), is recorded
//     per session (agent/codex-pane-threads.js). A start with `resumeThread`
//     (reconstruction, a rename, a parked spawn) resumes exactly that thread,
//     or starts fresh when there is none it can trust; a start with neither it
//     nor an id (a first launch, a switch to Codex) forgets the pane's old one,
//     unless it says `keepThread` (a relaunch with thread resume still off).
//     A tool update's `resumeSessionId` names the thread itself.
//   * A start interrupts whatever is in the pane (C-c), and waits for its
//     shell before it types: a client of a stopped bridge's server never
//     exits by itself.
//   * A renamed session keeps its record, bound to the checkout the rename
//     moved it to, and its bridge's later reports land under the new name
//     until the orchestrator replaces the bridge.

const { codexPaneCommand, isCodexSessionId } = require('./codex-launch');

const READY_LINE = 'termag-codex-bridge ready';
// Announced in the agent's hello: this agent records each Codex pane's thread
// and takes it back up on `resumeThread` (backend agentRuntime.ts asks only then).
const CAPABILITIES = ['codex-pane-thread-v1'];
const THREAD_LINE = 'termag-codex-thread';
const READY_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 6_000;

const SHELLS = new Set(['zsh', 'bash', 'sh', 'dash', 'fish', 'ksh', 'tcsh', 'csh']);
const INTERRUPT_SETTLE_MS = 3_000;

/**
 * Signal a bridge's whole process group: spawnBridge starts it detached, so
 * it leads a group its app server (and the telemetry wrapper in between)
 * belongs to. A SIGKILL of the bridge alone would leave the server holding
 * the pane's thread while a replacement resumes it under another one.
 */
function signalGroup(child, sig) {
  if (!child.pid) return false;
  try { process.kill(-child.pid, sig); return true; } catch { return false; }
}

function createCodexPanes({ spawnBridge, sendKeys, paneThreads, rolloutExists, paneForeground = null, killGroup = signalGroup, strayBridges = () => [], inspectStray = () => ({ descendants: [], leader: false }), signalPid = (pid, sig) => { try { process.kill(pid, sig); return true; } catch { return false; } }, alive = (pid) => signalPid(pid, 0), log = () => {}, wait = (ms) => new Promise((r) => setTimeout(r, ms)), readyTimeoutMs = READY_TIMEOUT_MS, stopTimeoutMs = STOP_TIMEOUT_MS }) {
  const bridges = new Map();
  // Ports picked by starts that have not spawned their bridge yet.
  const reservedPorts = new Set();

  function onLines(stream, fn) {
    let buf = '';
    stream.setEncoding?.('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        fn(line);
      }
      if (buf.length > 65536) buf = '';
    });
  }

  /**
   * Stop one bridge and wait for it to exit. Past the bound its whole process
   * group is killed, app server included (signalGroup). Only that bridge: a
   * newer start's bridge under the same name is never touched.
   */
  async function stopBridge(sessionName, bridge) {
    if (bridges.get(sessionName) === bridge) bridges.delete(sessionName);
    bridge.stopped = true;
    if (bridge.exited) return;
    const exited = new Promise((resolve) => bridge.child.once('exit', resolve));
    try { bridge.child.kill('SIGTERM'); } catch { /* gone */ }
    const done = await Promise.race([exited.then(() => true), wait(stopTimeoutMs).then(() => false)]);
    if (!done) {
      log(`[CODEX] ${sessionName}: bridge did not exit in ${stopTimeoutMs}ms, killing it and its app server`);
      if (!killGroup(bridge.child, 'SIGKILL')) { try { bridge.child.kill('SIGKILL'); } catch { /* gone */ } }
      await Promise.race([exited, wait(1000)]);
    }
  }

  /** Stop the pane's current bridge, if any (codex-session-stop, a rename, an agent shutdown). */
  async function stop(sessionName) {
    const bridge = bridges.get(sessionName);
    if (bridge) await stopBridge(sessionName, bridge);
  }

  /** The thread a start resumes, if any, and why. */
  function resumeFor(sessionName, cwd, { resumeSessionId, resumeThread, paneKey }) {
    if (isCodexSessionId(resumeSessionId)) return { threadId: resumeSessionId, reason: 'named' };
    if (resumeThread) return paneThreads.resumable(sessionName, cwd, { rolloutExists, paneKey });
    return { threadId: null, reason: 'fresh' };
  }

  // One start at a time per pane: RPCs run concurrently, and two starts
  // interleaving would each type a client, or one would stop the other's bridge.
  const starting = new Map();
  function start(sessionName, cwd, opts = {}) {
    const prev = starting.get(sessionName) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => startNow(sessionName, cwd, opts));
    const tail = run.catch(() => {});
    starting.set(sessionName, tail);
    void tail.then(() => { if (starting.get(sessionName) === tail) starting.delete(sessionName); });
    return run;
  }

  /**
   * Bridges for this pane that this agent did not start: a previous agent's,
   * left running when it died without its shutdown (KillMode=process, a
   * crash), or one that predates the stdin lifeline. Their app server still
   * holds the pane's thread, so it is stopped before a new server resumes that
   * thread (Bugbot on #2465). Its descendants are taken first, while they are
   * still its children: an older agent exec()ed its bridge inside its own
   * process group, so past the bound each is SIGKILLed by pid (the group only
   * when the bridge leads one), and the start waits until all are gone.
   */
  async function stopStrays(sessionName) {
    const own = new Set([...bridges.values()].map((b) => b.child.pid));
    const strays = (await strayBridges(sessionName)).filter((pid) => !own.has(pid));
    const until = async (pids, ms) => {
      for (let waited = 0; waited < ms; waited += 100) {
        if (!pids.some(alive)) return true;
        await wait(100);
      }
      return !pids.some(alive);
    };
    for (const pid of strays) {
      const { descendants = [], leader = false } = (await inspectStray(pid)) ?? {};
      const all = [pid, ...descendants];
      log(`[CODEX] ${sessionName}: stopping bridge ${pid} a previous agent left${descendants.length ? ` (and ${descendants.join(', ')})` : ''}`);
      signalPid(pid, 'SIGTERM');
      if (await until(all, stopTimeoutMs)) continue;
      if (leader) signalPid(-pid, 'SIGKILL');
      for (const p of all) if (alive(p)) signalPid(p, 'SIGKILL');
      if (!(await until(all, 1000))) log(`[CODEX] ${sessionName}: bridge ${pid} or its app server outlived SIGKILL`);
    }
  }

  async function startNow(sessionName, cwd, { port: givenPort, getPort = null, env, resumeSessionId = null, resumeThread = false, keepThread = false, paneKey = null, notice = null } = {}) {
    await stop(sessionName);
    await stopStrays(sessionName);
    // The port is picked now, right before the bridge binds it, not when the
    // RPC arrived: a start can wait seconds for the old bridge, and a port
    // picked then could go to another pane's start meanwhile (Bugbot on #2465).
    // One a live bridge of this agent holds is never reused.
    // A pick is checked and reserved in one synchronous step after its await,
    // so two panes' starts overlapping never take the same one (Devin on #2465).
    let port = givenPort;
    if (getPort) {
      const taken = () => new Set([...bridges.values()].map((b) => b.port).concat([...reservedPorts]));
      port = null;
      for (let tries = 0; tries < 5 && port == null; tries += 1) {
        const p = await getPort();
        if (p != null && !taken().has(p)) port = p;
      }
      if (port == null) throw new Error('no free port for the Codex app server');
    }
    reservedPorts.add(port);
    try {
      return await launch(sessionName, cwd, { port, env, resumeSessionId, resumeThread, keepThread, paneKey, notice });
    } finally {
      // The bridge now holds it (bridges), or the start failed.
      reservedPorts.delete(port);
    }
  }

  async function launch(sessionName, cwd, { port, env, resumeSessionId, resumeThread, keepThread, paneKey, notice }) {
    const resume = resumeFor(sessionName, cwd, { resumeSessionId, resumeThread, paneKey });
    if (resume.threadId) {
      // Recorded now, so a pane that dies before its thread reports keeps it.
      paneThreads.record(sessionName, { threadId: resume.threadId, cwd, paneKey });
    } else if (!resumeThread && !resumeSessionId && !keepThread) {
      // A new pane (a first launch, a switch to Codex). A relaunch the
      // orchestrator won't resume yet (keepThread: its flag is off) starts
      // fresh too, but keeps the record (Bugbot on #2465).
      paneThreads.forget(sessionName);
    }
    if (resumeThread || resumeSessionId) log(`[CODEX] ${sessionName}: ${resume.threadId ? `resuming thread ${resume.threadId} (${resume.reason})` : `starting fresh (${resume.reason})`}`);

    const remoteUrl = `ws://127.0.0.1:${port}`;
    const child = spawnBridge({ sessionName, cwd, port, env });
    // keepThread: the fresh client's threads never replace the record the pane
    // had at this start, or the flag going on later would find those, not the
    // conversation it kept (Bugbot on #2465). Each relaunch and report marks the
    // kept record as in use, so it doesn't age out. Decided here, once: a pane
    // that had no record records, and updates, its threads as usual.
    const keepRecord = keepThread && !resume.threadId && Boolean(paneThreads.get?.(sessionName));
    if (keepRecord) paneThreads.touch?.(sessionName);
    const bridge = { child, port, remoteUrl, recordAs: sessionName, paneKey, keepRecord, exited: false, stopped: false };
    bridges.set(sessionName, bridge);

    let markReady;
    let markFailed;
    const ready = new Promise((resolve, reject) => { markReady = resolve; markFailed = reject; });
    ready.catch(() => {});
    onLines(child.stdout, (line) => {
      if (line === READY_LINE) { markReady(); return; }
      if (!line.startsWith(`${THREAD_LINE} `) || bridge.stopped) return;
      let msg;
      try { msg = JSON.parse(line.slice(THREAD_LINE.length + 1)); } catch { return; }
      if (!isCodexSessionId(msg?.threadId)) return;
      // The pane's cwd as this start set it, not the thread's: a renamed
      // checkout's thread still names the old one. Once the session is renamed,
      // the checkout the rename moved it to (none, if it didn't say: never resumed).
      const at = bridge.recordAs === sessionName ? cwd : (bridge.recordCwd ?? null);
      if (bridge.keepRecord) { paneThreads.touch?.(bridge.recordAs); return; }
      if (paneThreads.record(bridge.recordAs, { threadId: msg.threadId, cwd: at, paneKey: bridge.paneKey })) {
        log(`[CODEX] ${bridge.recordAs}: pane thread ${msg.threadId}`);
      }
    });
    if (child.stderr) onLines(child.stderr, (line) => { if (line.trim()) log(`[CODEX-BRIDGE] ${sessionName}: ${line}`); });
    child.on('exit', (code, signal) => {
      bridge.exited = true;
      // A bridge that died without stopping its app server (a crash) must not
      // leave it behind; after a clean exit the group is empty and this is a no-op.
      killGroup(child, 'SIGTERM');
      markFailed(new Error(`Codex bridge exited before its app server was ready (${signal || code})`));
      if (bridges.get(sessionName) === bridge) {
        bridges.delete(sessionName);
        if (!bridge.stopped) log(`[CODEX] ${sessionName}: bridge exited (${signal || code})`);
      }
    });

    await sendKeys(sessionName, ['C-c']);
    await wait(200);
    // A client left from a stopped bridge (it sits at "Reconnect failed" and
    // never exits by itself) quits on that C-c; let it reach the shell before
    // anything is typed, or the keys land in its prompt.
    if (paneForeground) {
      for (let waited = 200; waited < INTERRUPT_SETTLE_MS; waited += 100) {
        const fg = await paneForeground(sessionName).catch(() => null);
        if (!fg || SHELLS.has(fg)) break;
        await wait(100);
      }
    }
    await sendKeys(sessionName, ['clear', 'Enter']);
    const timer = setTimeout(() => markFailed(new Error(`Codex bridge was not ready after ${readyTimeoutMs}ms`)), readyTimeoutMs);
    try {
      await ready;
    } catch (err) {
      // This start's own bridge, never a newer one that took the name meanwhile.
      await stopBridge(sessionName, bridge);
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (bridges.get(sessionName) !== bridge) throw new Error('Codex bridge was replaced before the pane started');
    const codexCmd = codexPaneCommand({ remoteUrl, cwd, resumeSessionId: resume.threadId, notice });
    await sendKeys(sessionName, [codexCmd, 'Enter']);
    return { ok: true, remoteUrl, port, ...(resume.threadId ? { resumedThreadId: resume.threadId } : {}) };
  }

  /** A tmux rename (`project-rename`, `tmux-rename-session`): the record follows, and so do the live bridge's reports. */
  function renamed(from, to, dirs, opts) {
    paneThreads.rename(from, to, dirs, opts);
    const bridge = bridges.get(from);
    if (bridge) {
      bridge.recordAs = to;
      // Its later reports land bound to the checkout the rename moved it to.
      bridge.recordCwd = paneThreads.get?.(to)?.cwd ?? null;
    }
  }

  /** The pane is gone for good (its workstream or project removed): drop its record, so a later pane reusing the name starts fresh. */
  function forget(sessionName) {
    paneThreads.forget(sessionName);
  }

  return { start, stop, renamed, forget, bridges };
}

module.exports = { createCodexPanes, READY_LINE, THREAD_LINE, CAPABILITIES };
