import type { Admission, WaitReason } from './admission.js';
import type { Listening } from './forwarder.js';

/**
 * What the forward says while connections wait out the orchestrator's caps, or a
 * refusal they wait out (refusals.ts's WAIT_CODES):
 * a port's first event prints its own line, and the rest within `everyMs`
 * are counted and said in one summary at the window's end. Unlike the other
 * notices, a connection that gets through doesn't re-arm it: at the cap,
 * connections get through between waits, and a line per flip was the noise
 * in 2026-11-17's report. Each line names what holds the slots. The Go
 * forwarder tracks closed-port outages separately in forward_quiet.go.
 */
export type CapEvent =
  | { kind: 'wait'; why: WaitReason }
  /** The orchestrator refused the dial with a code it waits out (refusals.ts's WAIT_CODES); it is
   * tried again. `what` is describeRefusal's. */
  | { kind: 'retry'; code: string; what: string }
  /** It gave up: waited `waitMs`, or CAP_QUEUE_MAX were waiting already. */
  | { kind: 'closed'; why: 'timeout' | 'full' };

export interface CapNotices {
  event: (p: Listening, e: CapEvent) => void;
  /** Drop pending summaries (Ctrl-C prints the totals). */
  stop: () => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const are = (n: number, word: string) => `${plural(n, word)} ${n === 1 ? 'is' : 'are'}`;

export function createCapNotices(opts: {
  box: string;
  admission: Admission;
  limits: { perPort: number | null };
  /** Every listening port, for naming the ones that hold slots. */
  listening: () => Listening[];
  waitMs: number;
  queueMax: number;
  everyMs: number;
  notify: (line: string) => void;
  now?: () => number;
}): CapNotices {
  const now = opts.now ?? Date.now;
  const seconds = Math.round(opts.waitMs / 1000);
  interface Window {
    until: number;
    waited: number;
    retried: number;
    portClosedRetries: number;
    closed: number;
    timer: NodeJS.Timeout | null;
  }
  const newWindow = (t: number): Window => ({
    until: t + opts.everyMs, waited: 0, retried: 0, portClosedRetries: 0, closed: 0, timer: null,
  });
  const windows = new Map<number, Window>();
  let stopped = false;

  const label = (p: Listening) => `${p.name} (localhost:${p.local})`;
  /** "this forward holds 70 connections to webapp: 32 on localhost:26257 (crdb), …", the three busiest ports. */
  const holds = (): string => {
    const { total, byPort } = opts.admission.held();
    const names = new Map(opts.listening().map(l => [l.local, l.name]));
    const top = byPort.slice(0, 3).map(x => `${x.n} on localhost:${x.local}${names.has(x.local) ? ` (${names.get(x.local)})` : ''}`);
    const more = byPort.length > 3 ? ', …' : '';
    return `this forward holds ${plural(total, 'connection')} to ${opts.box}${top.length ? `: ${top.join(', ')}${more}` : ''}`;
  };

  const first = (p: Listening, e: CapEvent): string => {
    if (e.kind === 'wait' && e.why === 'port') {
      return `${label(p)}: ${are(opts.limits.perPort ?? 0, 'connection')} open on this port, the most the orchestrator gives one port; `
        + `new ones wait up to ${seconds} s for a free slot. A program on this machine keeps connecting to localhost:${p.local}: `
        + `\`lsof -nP -iTCP:${p.local} -sTCP:ESTABLISHED\` names it`;
    }
    if (e.kind === 'wait') return `${label(p)}: ${holds()}, the most the orchestrator allows; new ones wait up to ${seconds} s for a free slot`;
    if (e.kind === 'retry') {
      const waits = e.code === 'too_many_tunnels' ? `for a free slot` : `and tries again`;
      return `${label(p)}: ${e.code}: ${e.what}; it waits up to ${seconds} s ${waits} (${holds()})`;
    }
    if (e.why === 'full') return `${label(p)}: ${are(opts.queueMax, 'connection')} already waiting for a slot, so a new one was closed (${holds()})`;
    return `${label(p)}: a connection waited ${seconds} s for a free slot and was closed (${holds()})`;
  };

  const flush = (p: Listening, w: Window) => {
    // A window an event already replaced, or flushed early: nothing of its own is left.
    if (windows.get(p.local) !== w) return;
    if (w.timer) clearTimeout(w.timer);
    w.timer = null;
    const parts: string[] = [];
    if (w.waited) parts.push(`${plural(w.waited, 'connection')} waited for a free slot`);
    if (w.retried) parts.push(`the orchestrator refused ${plural(w.retried, 'dial')} (retried)`);
    if (w.portClosedRetries) parts.push(`${plural(w.portClosedRetries, 'dial')} found port ${p.port} closed on ${opts.box} (retried)`);
    if (w.closed) parts.push(`${w.closed} closed without a slot`);
    if (parts.length === 0) return;
    opts.notify(`${label(p)}: in the last ${Math.round(opts.everyMs / 1000)} s, ${parts.join(', ')} (${holds()})`);
    windows.set(p.local, newWindow(now()));
  };

  return {
    event: (p, e) => {
      if (stopped) return;
      const t = now();
      // An event can beat its window's overdue summary: say that summary first, and count this
      // event in the window the summary starts.
      const due = windows.get(p.local);
      if (due && t >= due.until) flush(p, due);
      const w = windows.get(p.local);
      if (!w || t >= w.until) {
        if (w?.timer) clearTimeout(w.timer);
        windows.set(p.local, newWindow(t));
        opts.notify(first(p, e));
        return;
      }
      if (e.kind === 'wait') w.waited++;
      else if (e.kind === 'retry') {
        if (e.code === 'port_closed') w.portClosedRetries++;
        else w.retried++;
      }
      else w.closed++;
      if (!w.timer) {
        w.timer = setTimeout(() => flush(p, w), Math.max(0, w.until - t));
        w.timer.unref?.();
      }
    },
    stop: () => {
      stopped = true;
      for (const w of windows.values()) if (w.timer) clearTimeout(w.timer);
      windows.clear();
    },
  };
}
