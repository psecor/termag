import { beforeEach, describe, expect, it } from 'vitest';
import {
  CLAIM_STALE_MS, drainPending, noteSpaceTurnEnded, noteSpaceTurnStarted, PENDING_MAX_MS, PENDING_TTL_MS, readyOrQueue, resetSpaceTurns, resetWakeThrottle,
  spaceSlackBusyIds, SPACE_TURN_MAX_MS, type PendingTurn, type WakeBox, type WakeDeps,
} from './wake';

const RUNNER = 'u-runner';
const T0 = Date.parse('2026-11-04T12:00:00Z');
const turn = { spaceId: 'sp1', channelId: 'C1', threadTs: '1.0', slackId: 'U1', message: 'hi' };

function fake(status: string, opts: { connected?: boolean; refusal?: string | null; startThrows?: boolean; moved?: boolean; resizing?: boolean } = {}) {
  const box: WakeBox = { id: 'box1', name: 'box-one', userId: RUNNER, status };
  const rows: PendingTurn[] = [];
  const starts: string[] = [];
  let seq = 0;
  const deps: WakeDeps = {
    async box(id) { return id === 'box1' ? box : null; },
    connected: () => opts.connected ?? false,
    async tryStart(b) {
      if (opts.moved) return 'moved' as const;
      if (opts.refusal) return { refused: opts.refusal };
      if (opts.startThrows) throw new Error('changed state');
      starts.push(b.status);
      return 'started' as const;
    },
    async resizing() { return opts.resizing ?? false; },
    async restore(turns) { for (const r of rows) if (turns.some(t => t.id === r.id)) r.claimedAt = null; },
    async enqueue(t) { const row: PendingTurn = { ...t, id: `q${++seq}`, queuedAt: new Date(now), claimedAt: null }; rows.push(row); return row; },
    // As the real query orders them: by queuedAt, then id.
    async pending() { return [...rows].sort((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime() || (a.id < b.id ? -1 : 1)); },
    // As the real one: a claim sets claimedAt and keeps the row; finish deletes it.
    async take(ids) {
      const taken = ids.filter(id => rows.some(r => r.id === id && !r.claimedAt));
      for (const r of rows) if (taken.includes(r.id)) r.claimedAt = new Date(now);
      return taken;
    },
    async finish(ids) { for (const id of ids) { const i = rows.findIndex(r => r.id === id); if (i >= 0) rows.splice(i, 1); } },
    async dropStale(turns) {
      const gone: string[] = [];
      for (const t of turns) {
        const i = rows.findIndex(r => r.id === t.id && !!r.claimedAt && r.claimedAt.getTime() === t.claimedAt?.getTime());
        if (i >= 0) { rows.splice(i, 1); gone.push(t.id); }
      }
      return gone;
    },
    async orchestratorOf(spaceId) { return spaceId === 'sp1' ? { instanceId: 'box1', runnerUserId: RUNNER } : null; },
  };
  let now = T0;
  return { deps, box, rows, starts, at: (t: number) => { now = t; } };
}

beforeEach(() => { resetWakeThrottle(); resetSpaceTurns(); });

describe('readyOrQueue', () => {
  it('runs now on a box that is up and connected', async () => {
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, fake('ready', { connected: true }).deps, T0)).toEqual({ kind: 'ready' });
  });

  for (const status of ['stopped', 'hibernated']) {
    it(`wakes a ${status} box as the runner and queues the turn (gotcha box-hibernated-not-stopped)`, async () => {
      const f = fake(status);
      const r = await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
      expect(r).toMatchObject({ kind: 'queued', woke: true, pending: { spaceId: 'sp1', message: 'hi' } });
      expect(f.starts).toEqual([status]);
    });
  }

  it('waits for a box already starting, and starts it at most once a minute', async () => {
    const starting = fake('starting');
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, starting.deps, T0)).toMatchObject({ kind: 'queued', woke: false });
    expect(starting.starts).toEqual([]);
    const stopped = fake('stopped');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, stopped.deps, T0);
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, stopped.deps, T0 + 30_000);
    expect(stopped.starts).toHaveLength(1);
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, stopped.deps, T0 + 61_000);
    expect(stopped.starts).toHaveLength(2);
  });

  it('a ready box whose agent is not connected yet waits without a start', async () => {
    const f = fake('ready', { connected: false });
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toMatchObject({ kind: 'queued', woke: false });
    expect(f.starts).toEqual([]);
  });

  it('refuses a terminated box, no box, and a start the runner may not make', async () => {
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, fake('terminated').deps, T0)).toMatchObject({ kind: 'refused', text: expect.stringContaining('terminated') });
    expect(await readyOrQueue(turn, { instanceId: null, runnerUserId: RUNNER }, fake('ready').deps, T0)).toMatchObject({ kind: 'refused' });
    const f = fake('stopped', { refusal: 'This box is being terminated automatically' });
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toMatchObject({ kind: 'refused', text: expect.stringContaining('terminated automatically') });
    expect(f.rows).toEqual([]);
  });

  it('a start that loses a race still queues the turn', async () => {
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, fake('stopped', { startThrows: true }).deps, T0)).toMatchObject({ kind: 'queued', woke: false });
  });
});

describe('drainPending', () => {
  it('drops a turn after 15 minutes and tells the thread', async () => {
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    const dropped: string[] = [];
    const handlers = { run: async () => {}, dropped: async (_t: PendingTurn, why: string) => { dropped.push(why); } };
    expect(await drainPending(f.deps, handlers, T0 + PENDING_TTL_MS - 1)).toEqual({ ran: 0, dropped: 0 });
    expect(await drainPending(f.deps, handlers, T0 + PENDING_TTL_MS)).toEqual({ ran: 0, dropped: 1 });
    expect(dropped).toEqual(["the orchestrator's box didn't wake within 15 minutes"]);
    expect(f.rows).toEqual([]);
  });

  it('runs the waiting turns once the box is up, each once', async () => {
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await readyOrQueue({ ...turn, message: 'second' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const ran: string[] = [];
    const handlers = { run: async (ts: PendingTurn[]) => { ran.push(...ts.map(t => t.message)); }, dropped: async () => {} };
    // Not connected yet: nothing runs.
    expect(await drainPending(f.deps, handlers, T0 + 1000)).toEqual({ ran: 0, dropped: 0 });
    const up = { ...f.deps, connected: () => true };
    expect(await drainPending(up, handlers, T0 + 2000)).toEqual({ ran: 2, dropped: 0 });
    expect(await drainPending(up, handlers, T0 + 3000)).toEqual({ ran: 0, dropped: 0 });
    expect(ran).toEqual(['hi', 'second']);
  });

  it('wakes a box that went back down while turns wait, and drops them if it is gone', async () => {
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'hibernated';
    const handlers = { run: async () => {}, dropped: async () => {} };
    await drainPending(f.deps, handlers, T0 + 1000);
    expect(f.starts).toEqual(['hibernated']);
    f.box.status = 'terminated';
    expect(await drainPending(f.deps, handlers, T0 + 2000)).toEqual({ ran: 0, dropped: 1 });
  });
});

describe('the space-slack-turn busy check', () => {
  it('holds a box while a turn runs there, and releases it at the end', async () => {
    const f = fake('ready', { connected: true });
    noteSpaceTurnStarted('C1:1.0', 'box1', T0);
    expect(await spaceSlackBusyIds(['box1', 'box2'], f.deps, T0 + 1000)).toEqual(new Set(['box1']));
    noteSpaceTurnEnded('C1:1.0');
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + 2000)).toEqual(new Set());
  });

  it('releases a turn that never reported its end after the 30-minute timeout', async () => {
    const f = fake('ready', { connected: true });
    noteSpaceTurnStarted('C1:1.0', 'box1', T0);
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + SPACE_TURN_MAX_MS - 1)).toEqual(new Set(['box1']));
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + SPACE_TURN_MAX_MS)).toEqual(new Set());
  });

  it('holds the box a turn is waiting for, only within the 15 minutes', async () => {
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + 60_000)).toEqual(new Set(['box1']));
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + PENDING_TTL_MS)).toEqual(new Set());
  });
});

describe('review fixes (#1362)', () => {
  it('a quarantined box is gone: refused at once, and its waiting turns dropped (4496912481)', async () => {
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, fake('quarantined').deps, T0)).toMatchObject({ kind: 'refused', text: expect.stringContaining('quarantined') });
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'quarantined';
    expect(await drainPending(f.deps, { run: async () => {}, dropped: async () => {} }, T0 + 1000)).toEqual({ ran: 0, dropped: 1 });
  });

  it('a start that another caller won (the box moved since it was read) queues the turn, and drops nothing (4496912323, 4496933551)', async () => {
    const f = fake('stopped', { moved: true });
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toMatchObject({ kind: 'queued', woke: false });
    expect(f.starts).toEqual([]);
    resetWakeThrottle();
    expect(await drainPending(f.deps, { run: async () => {}, dropped: async () => {} }, T0 + 1000)).toEqual({ ran: 0, dropped: 0 });
    expect(f.rows).toHaveLength(1);
  });

  it('a box held by a resize is waited for: no turn runs on it and nothing starts it (4496933567)', async () => {
    const f = fake('ready', { connected: true, resizing: true });
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toMatchObject({ kind: 'queued' });
    const ran: string[] = [];
    expect(await drainPending(f.deps, { run: async ts => { ran.push(...ts.map(t => t.id)); }, dropped: async () => {} }, T0 + 1000)).toEqual({ ran: 0, dropped: 0 });
    expect(ran).toEqual([]);
    const stopped = fake('stopped', { resizing: true });
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, stopped.deps, T0);
    expect(stopped.starts).toEqual([]);
  });

  it('turns a failed run claimed go back in the queue as they were, and the 15 minutes still end them (4496912095)', async () => {
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    const queuedAt = f.rows[0].queuedAt;
    f.box.status = 'ready';
    const up = { ...f.deps, connected: () => true };
    const failing = { run: async () => { throw new Error('send failed'); }, dropped: async () => {} };
    expect(await drainPending(up, failing, T0 + 1000)).toEqual({ ran: 0, dropped: 0 });
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0].queuedAt).toEqual(queuedAt);
    const ran: string[] = [];
    expect(await drainPending(up, { run: async ts => { ran.push(...ts.map(t => t.message)); }, dropped: async () => {} }, T0 + 2000)).toEqual({ ran: 1, dropped: 0 });
    expect(ran).toEqual(['hi']);
  });
});

describe('partly started batches (review 4497255464)', () => {
  it('a run that fails puts back only its own turn; the turns that started never run again', async () => {
    const f = fake('starting');
    // Three threads: a failure holds back only its own thread's later turns.
    for (const message of ['one', 'two', 'three']) await readyOrQueue({ ...turn, threadTs: message, message }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const up = { ...f.deps, connected: () => true };
    const started: string[] = [];
    const failOnTwo = { run: async (ts: PendingTurn[]) => { for (const t of ts) { if (t.message === 'two') throw new Error('send failed'); started.push(t.message); } }, dropped: async () => {} };
    expect(await drainPending(up, failOnTwo, T0 + 1000)).toEqual({ ran: 2, dropped: 0 });
    expect(started).toEqual(['one', 'three']);
    expect(f.rows.map(r => r.message)).toEqual(['two']);
    const again: string[] = [];
    await drainPending(up, { run: async ts => { again.push(...ts.map(t => t.message)); }, dropped: async () => {} }, T0 + 2000);
    expect(again).toEqual(['two']);
  });
});

describe('claiming one at a time, in thread order (review 4497402083, 4497363570)', () => {
  it('claims each turn just before it runs, so a pass that dies loses at most the one in flight', async () => {
    const f = fake('starting');
    for (const message of ['one', 'two', 'three']) await readyOrQueue({ ...turn, threadTs: message, message }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const up = { ...f.deps, connected: () => true };
    // The process dies while running the first turn.
    await expect(drainPending(up, { run: async () => { throw Object.assign(new Error('killed'), { fatal: true }); }, dropped: async () => {} }, T0 + 1000).then(() => 'done')).resolves.toBe('done');
    // Only the failing turn was taken and put back; the other two were never taken.
    expect(f.rows.map(r => r.message).sort()).toEqual(['one', 'three', 'two']);
  });

  it('once a thread\'s turn fails, its later turns wait behind it; other threads still run', async () => {
    const f = fake('starting');
    await readyOrQueue({ ...turn, threadTs: 'A', message: 'A1' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await readyOrQueue({ ...turn, threadTs: 'A', message: 'A2' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await readyOrQueue({ ...turn, threadTs: 'B', message: 'B1' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const up = { ...f.deps, connected: () => true };
    const started: string[] = [];
    await drainPending(up, { run: async ts => { for (const t of ts) { if (t.message === 'A1') throw new Error('no'); started.push(t.message); } }, dropped: async () => {} }, T0 + 1000);
    expect(started).toEqual(['B1']);
    expect(f.rows.map(r => r.message).sort()).toEqual(['A1', 'A2']);
    const next: string[] = [];
    await drainPending(up, { run: async ts => { next.push(...ts.map(t => t.message)); }, dropped: async () => {} }, T0 + 2000);
    expect(next).toEqual(['A1', 'A2']);
  });
});

describe('review fixes (#1362, round 4)', () => {
  it('a refusal is said to every turn, not hidden behind the start throttle (4497544501, 4497641733)', async () => {
    const f = fake('stopped', { refusal: 'This box is being terminated automatically' });
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toMatchObject({ kind: 'refused' });
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0 + 1000)).toMatchObject({ kind: 'refused' });
    expect(f.rows).toEqual([]);
  });

  it('a turn on a thread with turns still waiting queues behind them, even on a box that is up (4497580349)', async () => {
    const f = fake('starting');
    await readyOrQueue({ ...turn, message: 'first' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const up = { ...f.deps, connected: () => true };
    expect(await readyOrQueue({ ...turn, message: 'second' }, { instanceId: 'box1', runnerUserId: RUNNER }, up, T0 + 10)).toMatchObject({ kind: 'queued' });
    expect(await readyOrQueue({ ...turn, threadTs: 'other', message: 'elsewhere' }, { instanceId: 'box1', runnerUserId: RUNNER }, up, T0 + 20)).toEqual({ kind: 'ready' });
    const ran: string[] = [];
    await drainPending(up, { run: async ts => { ran.push(...ts.map(t => t.message)); }, dropped: async () => {} }, T0 + 1000);
    expect(ran).toEqual(['first', 'second']);
  });

  it('a turn another pass took holds its thread back for this pass (4497580369)', async () => {
    const f = fake('starting');
    await readyOrQueue({ ...turn, message: 'A1' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await readyOrQueue({ ...turn, message: 'A2' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const firstId = f.rows[0].id;
    const take = f.deps.take;
    // The other process already holds A1.
    const up = { ...f.deps, connected: () => true, take: async (ids: string[]) => (ids.includes(firstId) ? [] : take(ids)) };
    const ran: string[] = [];
    await drainPending(up, { run: async ts => { ran.push(...ts.map(t => t.message)); }, dropped: async () => {} }, T0 + 1000);
    expect(ran).toEqual([]);
  });
});

describe('a start that throws (review 4497812868)', () => {
  it('counts against the minute: the next turn within it doesn\'t try again', async () => {
    let tries = 0;
    const f = fake('stopped');
    const deps = { ...f.deps, tryStart: async () => { tries++; throw new Error('EC2 unavailable'); } };
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, deps, T0)).toMatchObject({ kind: 'queued', woke: false });
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, deps, T0 + 1000);
    expect(tries).toBe(1);
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, deps, T0 + 61_000);
    expect(tries).toBe(2);
  });
});

describe('a paused space while the box wakes (review 4498833577)', () => {
  it('keeps its waiting turns, never drops them as a gone box; the 15 minutes still end them; turned off drops them, saying so', async () => {
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    const why: string[] = [];
    const handlers = { run: async () => {}, dropped: async (_t: PendingTurn, w: string) => { why.push(w); } };
    const paused = { ...f.deps, orchestratorOf: async () => ({ instanceId: 'box1', runnerUserId: RUNNER, state: 'paused' as const }) };
    expect(await drainPending(paused, handlers, T0 + 1000)).toEqual({ ran: 0, dropped: 0 });
    expect(f.rows).toHaveLength(1);
    // A paused space's waiting turns don't keep the box up.
    expect(await spaceSlackBusyIds(['box1'], paused, T0 + 1000)).toEqual(new Set());
    expect(await drainPending(paused, handlers, T0 + PENDING_TTL_MS)).toEqual({ ran: 0, dropped: 1 });
    // Said as the pause it was, not as a box that didn't wake (review 4593523500).
    expect(why.at(-1)).toMatch(/paused/);
    expect(why.at(-1)).not.toMatch(/didn't wake/);
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    const off = { ...f.deps, orchestratorOf: async () => ({ instanceId: 'box1', runnerUserId: RUNNER, state: 'off' as const }) };
    expect(await drainPending(off, handlers, T0 + 1000)).toEqual({ ran: 0, dropped: 1 });
    expect(why.at(-1)).toBe('Slack is turned off for this space');
  });
});

describe('a claimed turn stays in the queue until its run settles (review 4590602278)', () => {
  it('a drain that reads the queue after another claimed A1 never runs A2; A1 fails, and the next pass runs A1 then A2', async () => {
    const f = fake('starting');
    await readyOrQueue({ ...turn, message: 'A1' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await readyOrQueue({ ...turn, message: 'A2' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const up = { ...f.deps, connected: () => true };
    const ranY: string[] = [];
    let failX!: (e: Error) => void;
    let xStarted!: () => void;
    const started = new Promise<void>(r => { xStarted = r; });
    // Drain X claims A1 and is still running it.
    const x = drainPending(up, { run: () => { xStarted(); return new Promise<void>((_r, reject) => { failX = reject; }); }, dropped: async () => {} }, T0 + 1000);
    await started;
    // Drain Y (another process) reads the queue only now.
    expect(await drainPending(up, { run: async ts => { ranY.push(...ts.map(t => t.message)); }, dropped: async () => {} }, T0 + 1500)).toEqual({ ran: 0, dropped: 0 });
    expect(ranY).toEqual([]);
    failX(new Error('send failed'));
    await x;
    expect(f.rows.map(r => [r.message, r.claimedAt ?? null])).toEqual([['A1', null], ['A2', null]]);
    const next: string[] = [];
    await drainPending(up, { run: async ts => { next.push(...ts.map(t => t.message)); }, dropped: async () => {} }, T0 + 2000);
    expect(next).toEqual(['A1', 'A2']);
    expect(f.rows).toEqual([]);
  });

  it('a claimed turn never expires as a waiting one, nor is dropped with a gone box; a claim past CLAIM_STALE_MS is a dead drain, dropped and said', async () => {
    const f = fake('starting');
    await readyOrQueue({ ...turn, message: 'A1' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await f.deps.take([f.rows[0].id]);
    const why: string[] = [];
    const handlers = { run: async () => {}, dropped: async (_t: PendingTurn, w: string) => { why.push(w); } };
    f.box.status = 'terminated';
    expect(await drainPending(f.deps, handlers, T0 + PENDING_TTL_MS + 1)).toEqual({ ran: 0, dropped: 0 });
    expect(f.rows).toHaveLength(1);
    expect(await drainPending(f.deps, handlers, T0 + CLAIM_STALE_MS + 1)).toEqual({ ran: 0, dropped: 1 });
    expect(f.rows).toEqual([]);
    expect(why[0]).toMatch(/restarted/);
  });

  it("a thread's later turns don't expire while its claimed turn runs, and run once it settles (review 4591121088)", async () => {
    const f = fake('ready', { connected: true });
    const a1 = await f.deps.enqueue({ ...turn, message: 'A1' });
    await f.deps.enqueue({ ...turn, message: 'A2' });
    await f.deps.take([a1.id]);
    const why: string[] = [];
    const ran: string[] = [];
    const handlers = { run: async (ts: PendingTurn[]) => { ran.push(...ts.map(t => t.message)); }, dropped: async (_t: PendingTurn, w: string) => { why.push(w); } };
    // Another process's run of A1 is past the 15 minutes: A2 waits behind it, neither run nor dropped.
    expect(await drainPending(f.deps, handlers, T0 + PENDING_TTL_MS + 1)).toEqual({ ran: 0, dropped: 0 });
    expect(f.rows.map(r => r.message)).toEqual(['A1', 'A2']);
    await f.deps.finish([a1.id]);
    expect(await drainPending(f.deps, handlers, T0 + PENDING_TTL_MS + 2)).toEqual({ ran: 1, dropped: 0 });
    expect(ran).toEqual(['A2']);
    expect(why).toEqual([]);
  });

  it('a turn past PENDING_MAX_MS is dropped even with its box up, and one behind a running turn holds the box', async () => {
    const f = fake('ready', { connected: true });
    const a1 = await f.deps.enqueue({ ...turn, message: 'A1' });
    await f.deps.enqueue({ ...turn, message: 'A2' });
    await f.deps.take([a1.id]);
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + PENDING_TTL_MS + 1)).toEqual(new Set(['box1']));
    await f.deps.finish([a1.id]);
    const why: string[] = [];
    expect(await drainPending(f.deps, { run: async () => {}, dropped: async (_t, w) => { why.push(w); } }, T0 + PENDING_MAX_MS)).toEqual({ ran: 0, dropped: 1 });
    expect(why[0]).toMatch(/never ran/);
  });

  it('negative: a turn waiting behind its space\'s live claim is not dropped at PENDING_MAX_MS; once the claim is stale it is (Bugbot 4637543081)', async () => {
    const f = fake('ready', { connected: true });
    const a1 = await f.deps.enqueue({ ...turn, message: 'A1' });
    await f.deps.enqueue({ ...turn, message: 'A2' });
    // A1 started late (the pass ran other turns first) and is still running when A2 reaches PENDING_MAX_MS.
    f.at(T0 + PENDING_MAX_MS - 60_000);
    await f.deps.take([a1.id]);
    const why: string[] = [];
    const handlers = { run: async () => {}, dropped: async (_t: unknown, w: string) => { why.push(w); } };
    expect(await drainPending(f.deps, handlers, T0 + PENDING_MAX_MS)).toEqual({ ran: 0, dropped: 0 });
    expect(f.rows.map(r => r.message)).toEqual(['A1', 'A2']);
    // The claim goes stale (its drain died): it is dropped, and A2, past PENDING_MAX_MS with nothing ahead, is too.
    expect(await drainPending(f.deps, handlers, T0 + PENDING_MAX_MS - 60_000 + CLAIM_STALE_MS)).toEqual({ ran: 0, dropped: 2 });
    expect(why).toEqual([expect.stringMatching(/restarted/), expect.stringMatching(/never ran/)]);
  });

  it('another thread\'s turn still expires at 15 minutes while one thread runs', async () => {
    const f = fake('starting');
    const a1 = await f.deps.enqueue({ ...turn, message: 'A1' });
    await f.deps.enqueue({ ...turn, threadTs: '2.0', message: 'B1' });
    await f.deps.take([a1.id]);
    const why: string[] = [];
    await drainPending(f.deps, { run: async () => {}, dropped: async (_t, w) => { why.push(w); } }, T0 + PENDING_TTL_MS + 1);
    expect(f.rows.map(r => r.message)).toEqual(['A1']);
    expect(why).toHaveLength(1);
  });

  it('a stopped box whose last waiting turns just expired is not started (review 4593465662)', async () => {
    const f = fake('stopped');
    await f.deps.enqueue({ ...turn, message: 'A1' });
    const why: string[] = [];
    expect(await drainPending(f.deps, { run: async () => {}, dropped: async (_t, w) => { why.push(w); } }, T0 + PENDING_TTL_MS)).toEqual({ ran: 0, dropped: 1 });
    expect(why[0]).toMatch(/didn't wake/);
    expect(f.starts).toEqual([]);
  });

  it('a claim past CLAIM_STALE_MS holds the box no longer, nor its thread\'s later turns, before any drain deletes it (reviews 4593465515, 4593523506)', async () => {
    const f = fake('ready', { connected: true });
    const a1 = await f.deps.enqueue({ ...turn, message: 'A1' });
    await f.deps.enqueue({ ...turn, message: 'A2' });
    await f.deps.take([a1.id]);
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + CLAIM_STALE_MS - 1)).toEqual(new Set(['box1']));
    // A2 waits on an up box, which the next drain runs it on: it holds the box to PENDING_MAX_MS, no longer (Bugbot 4646465782).
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + CLAIM_STALE_MS)).toEqual(new Set(['box1']));
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + PENDING_MAX_MS)).toEqual(new Set());
    expect(f.rows).toHaveLength(2);
    // The stale claim alone holds nothing.
    const alone = { ...f.deps, pending: async () => (await f.deps.pending()).filter(r => r.id === a1.id) };
    expect(await spaceSlackBusyIds(['box1'], alone, T0 + CLAIM_STALE_MS)).toEqual(new Set());
  });

  it('negative: a relinked channel\'s leftover rows of its old space never hold the new space\'s turns on that thread (Bugbot 4646632241)', async () => {
    const f = fake('ready', { connected: true });
    // The old space's turns on the same channel and thread: one waiting, one claimed and live.
    await f.deps.enqueue({ ...turn, spaceId: 'sp0', message: 'old waiting' });
    const oldClaimed = await f.deps.enqueue({ ...turn, spaceId: 'sp0', message: 'old running' });
    await f.deps.take([oldClaimed.id]);
    // The new space's turn runs at once, not queued behind the old space's waiting one.
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toEqual({ kind: 'ready' });
    // Its turn waiting on a box that didn't wake ends at the 15 minutes: the old space's live claim isn't its thread's.
    f.box.status = 'starting';
    const mine = await f.deps.enqueue({ ...turn, message: 'new' });
    const why: string[] = [];
    await drainPending(f.deps, { run: async () => {}, dropped: async (t, w) => { if (t.id === mine.id) why.push(w); } }, T0 + PENDING_TTL_MS + 1);
    expect(why).toEqual([expect.stringContaining("didn't wake")]);
  });

  it('negative: a turn waiting on an up box whose socket is another process\'s holds it past the 15 minutes, so the idle sweep never parks it under the turn; a waking box only for the 15 (Bugbot 4646465782)', async () => {
    const f = fake('ready', { connected: false });
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toMatchObject({ kind: 'queued' });
    const handlers = { run: async () => {}, dropped: async () => {} };
    // The drain keeps it waiting on the up box past the 15 minutes...
    expect(await drainPending(f.deps, handlers, T0 + PENDING_TTL_MS + 1)).toEqual({ ran: 0, dropped: 0 });
    // ...and so the busy check holds the box as long.
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + PENDING_TTL_MS + 1)).toEqual(new Set(['box1']));
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + PENDING_MAX_MS - 1)).toEqual(new Set(['box1']));
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + PENDING_MAX_MS)).toEqual(new Set());
    // A box still waking is the 15 minutes' alone: the drain drops the turn then.
    f.box.status = 'starting';
    expect(await spaceSlackBusyIds(['box1'], f.deps, T0 + PENDING_TTL_MS + 1)).toEqual(new Set());
  });

  it('two passes that read one stale claim tell its thread once (review 4590684487)', async () => {
    const f = fake('starting');
    await readyOrQueue({ ...turn, message: 'A1' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await f.deps.take([f.rows[0].id]);
    // Each pass reads its own snapshot of the queue before either deletes the row.
    const snapshot = (await f.deps.pending()).map(r => ({ ...r }));
    const late = { ...f.deps, pending: async () => snapshot };
    const why: string[] = [];
    const handlers = { run: async () => {}, dropped: async (_t: PendingTurn, w: string) => { why.push(w); } };
    const at = T0 + CLAIM_STALE_MS + 1;
    const [a, b] = await Promise.all([drainPending(f.deps, handlers, at), drainPending(late, handlers, at)]);
    expect(a.dropped + b.dropped).toBe(1);
    expect(why).toHaveLength(1);
    expect(f.rows).toEqual([]);
  });

  it('a stale claim re-claimed since the pass read it is not dropped', async () => {
    const f = fake('starting');
    await readyOrQueue({ ...turn, message: 'A1' }, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    await f.deps.take([f.rows[0].id]);
    const snapshot = (await f.deps.pending()).map(r => ({ ...r }));
    f.rows[0].claimedAt = new Date(T0 + CLAIM_STALE_MS);
    const why: string[] = [];
    const late = { ...f.deps, pending: async () => snapshot };
    expect(await drainPending(late, { run: async () => {}, dropped: async (_t, w) => { why.push(w); } }, T0 + CLAIM_STALE_MS + 1)).toMatchObject({ dropped: 0 });
    expect(why).toEqual([]);
    expect(f.rows).toHaveLength(1);
  });

  it("a new message isn't queued behind a claimed turn: that one runs under runTurn's claim, and a drained turn's own wait comes through readyOrQueue", async () => {
    const f = fake('ready', { connected: true });
    const row = await f.deps.enqueue(turn);
    await f.deps.take([row.id]);
    expect(await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0)).toEqual({ kind: 'ready' });
  });
});

describe('a drain on every process (review 4590652134)', () => {
  it('leaves a box connected to another process to that process: not run, woken or dropped here; run there', async () => {
    const f = fake('starting');
    await readyOrQueue(turn, { instanceId: 'box1', runnerUserId: RUNNER }, f.deps, T0);
    f.box.status = 'ready';
    const ran: string[] = [];
    const why: string[] = [];
    const handlers = { run: async (ts: PendingTurn[]) => { ran.push(...ts.map(t => t.message)); }, dropped: async (_t: PendingTurn, w: string) => { why.push(w); } };
    // This process doesn't hold the box's socket.
    const here = { ...f.deps, connected: () => false };
    expect(await drainPending(here, handlers, T0 + 1000)).toEqual({ ran: 0, dropped: 0 });
    expect(f.starts).toEqual([]);
    expect(f.rows).toHaveLength(1);
    // The process that does runs it on its own pass.
    const there = { ...f.deps, connected: () => true };
    expect(await drainPending(there, handlers, T0 + 2000)).toEqual({ ran: 1, dropped: 0 });
    expect(ran).toEqual(['hi']);
    expect(why).toEqual([]);
  });
});
