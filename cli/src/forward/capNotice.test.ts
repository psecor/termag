import { describe, expect, it, vi } from 'vitest';
import type { Admission } from './admission.js';
import { createCapNotices } from './capNotice.js';
import type { Listening } from './forwarder.js';

const crdb: Listening = { port: 26257, local: 26257, name: 'crdb', addresses: ['127.0.0.1:26257'] };
const floci: Listening = { port: 6379, local: 6379, name: 'floci', addresses: ['127.0.0.1:6379'] };
const app: Listening = { port: 8090, local: 8090, name: 'app', addresses: ['127.0.0.1:8090'] };
const other: Listening = { port: 3000, local: 3000, name: 'webapp', addresses: ['127.0.0.1:3000'] };

function notices(held: Array<{ local: number; n: number }>, opts: { perPort?: number | null; everyMs?: number } = {}) {
  const lines: string[] = [];
  let t = 0;
  const admission: Admission = {
    acquire: () => { throw new Error('unused'); },
    holdWait: () => { throw new Error('unused'); },
    held: () => ({ total: held.reduce((s, x) => s + x.n, 0), byPort: held }),
  };
  const n = createCapNotices({
    box: 'webapp', admission, limits: { perPort: opts.perPort ?? 32 }, listening: () => [crdb, floci, app, other],
    waitMs: 30_000, queueMax: 256, everyMs: opts.everyMs ?? 30_000, notify: l => lines.push(l), now: () => t,
  });
  return { n, lines, at: (ms: number) => { t = ms; } };
}

describe('cap notices', () => {
  it("say a port's share with the program to look for, and what holds the slots at the total", () => {
    // Busiest first, ties by port, as admission.held() sorts them.
    const { n, lines } = notices([{ local: 6379, n: 32 }, { local: 26257, n: 32 }, { local: 8090, n: 3 }, { local: 3000, n: 1 }]);
    n.event(crdb, { kind: 'wait', why: 'port' });
    n.event(app, { kind: 'wait', why: 'total' });
    n.event(floci, { kind: 'retry', code: 'too_many_tunnels', what: 'the orchestrator refused another connection to webapp: At most 128 forwarded connections to one box' });
    n.event(other, { kind: 'closed', why: 'timeout' });
    const holds = 'this forward holds 68 connections to webapp: 32 on localhost:6379 (floci), 32 on localhost:26257 (crdb), 3 on localhost:8090 (app), …';
    expect(lines).toEqual([
      'crdb (localhost:26257): 32 connections are open on this port, the most the orchestrator gives one port; new ones wait up to 30 s for a free slot. '
        + 'A program on this machine keeps connecting to localhost:26257: `lsof -nP -iTCP:26257 -sTCP:ESTABLISHED` names it',
      `app (localhost:8090): ${holds}, the most the orchestrator allows; new ones wait up to 30 s for a free slot`,
      `floci (localhost:6379): too_many_tunnels: the orchestrator refused another connection to webapp: At most 128 forwarded connections to one box; it waits up to 30 s for a free slot (${holds})`,
      `webapp (localhost:3000): a connection waited 30 s for a free slot and was closed (${holds})`,
    ]);
    n.stop();
  });

  it('say a refused dial on a port or box with nothing behind it, and that it tries again', () => {
    const { n, lines } = notices([{ local: 26257, n: 1 }]);
    n.event(crdb, { kind: 'retry', code: 'port_closed', what: 'nothing listens on port 26257 on webapp' });
    n.event(crdb, { kind: 'retry', code: 'port_closed', what: 'nothing listens on port 26257 on webapp' });
    const holds = 'this forward holds 1 connection to webapp: 1 on localhost:26257 (crdb)';
    expect(lines).toEqual([
      `crdb (localhost:26257): port_closed: nothing listens on port 26257 on webapp; it waits up to 30 s and tries again (${holds})`,
    ]);
    n.stop();
  });

  it('print one line per port per window, then one summary of the rest, however often connections get through', async () => {
    vi.useFakeTimers();
    try {
      const { n, lines, at } = notices([{ local: 26257, n: 2 }], { perPort: 2, everyMs: 1000 });
      n.event(crdb, { kind: 'wait', why: 'port' });
      for (let i = 0; i < 5; i++) n.event(crdb, { kind: 'wait', why: 'port' });
      n.event(crdb, { kind: 'retry', code: 'too_many_tunnels', what: 'x' });
      for (let i = 0; i < 2; i++) n.event(crdb, { kind: 'retry', code: 'port_closed', what: 'nothing listens on port 26257' });
      n.event(crdb, { kind: 'closed', why: 'timeout' });
      n.event(crdb, { kind: 'closed', why: 'full' });
      expect(lines).toHaveLength(1);
      at(1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(lines.slice(1)).toEqual([
        'crdb (localhost:26257): in the last 1 s, 5 connections waited for a free slot, the orchestrator refused 1 dial (retried), '
          + '2 dials found port 26257 closed on webapp (retried), 2 closed without a slot '
          + '(this forward holds 2 connections to webapp: 2 on localhost:26257 (crdb))',
      ]);
      // Quiet for a window: the next event has its own line again.
      at(2500);
      n.event(crdb, { kind: 'closed', why: 'full' });
      expect(lines[2]).toBe('crdb (localhost:26257): 256 connections are already waiting for a slot, so a new one was closed (this forward holds 2 connections to webapp: 2 on localhost:26257 (crdb))');
      n.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("say an overdue summary before the event that beat its timer, and only once", async () => {
    vi.useFakeTimers();
    try {
      const { n, lines, at } = notices([{ local: 26257, n: 2 }], { perPort: 2, everyMs: 1000 });
      n.event(crdb, { kind: 'wait', why: 'port' });
      n.event(crdb, { kind: 'retry', code: 'port_closed', what: 'nothing listens on port 26257' });
      // The clock passes the window, its timer not yet run, and an event comes first.
      at(1001);
      n.event(crdb, { kind: 'retry', code: 'too_many_tunnels', what: 'x' });
      const hold = '(this forward holds 2 connections to webapp: 2 on localhost:26257 (crdb))';
      expect(lines.slice(1)).toEqual([`crdb (localhost:26257): in the last 1 s, 1 dial found port 26257 closed on webapp (retried) ${hold}`]);
      // The old timer says nothing; the new window's summary has the event that beat it.
      at(2001);
      await vi.advanceTimersByTimeAsync(2000);
      expect(lines.slice(2)).toEqual([`crdb (localhost:26257): in the last 1 s, the orchestrator refused 1 dial (retried) ${hold}`]);
      n.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
