import { describe, expect, it } from 'vitest';
import { clearGeneration, clearMayBeRunning, clearSettled, clearSpaceSession, REMOTE_CLEAR_GRACE_MS, settleOwedReset, type ClearDeps } from './clear';

function fake(opts: { scope?: string; chat?: boolean; resetFails?: boolean; changedMeanwhile?: boolean } = {}) {
  const calls: string[] = [];
  const marks = { resetAt: null as Date | null, owed: null as Date | null };
  const deps: ClearDeps = {
    async owedReset() { return marks.owed; },
    async oweReset(_c, _t, at) { calls.push('owe'); if (!marks.owed || marks.owed < at) marks.owed = at; },
    async settleReset(_c, _t, at) { calls.push('settle'); if (marks.owed && marks.owed <= at) marks.owed = null; },
    async thread() { calls.push('read'); return { scope: opts.scope ?? 'space', spaceId: 'sp1', routeSeq: 0, mixedReasons: { seq: 3, reasons: [] }, memoryVersions: null }; },
    async spaceChat() { return opts.chat === false ? null : { host: { userId: 'u-r', instanceId: 'b1' }, chats: [{ chatKey: 'p1--ws1', projectId: 'p1', workstream: 'slack-x', workstreamId: 'ws1' }] }; },
    async markReset(_c, _t, at) { calls.push('mark'); marks.resetAt = at; },
    async resetBoxChat() { calls.push('box-reset'); if (opts.resetFails) throw new Error('box offline'); },
    async clearProvenanceIfUnchanged(_c, _t, seen) { calls.push(`cas@${JSON.stringify(seen)}`); return !opts.changedMeanwhile; },
  };
  return { deps, calls, marks };
}

describe('clearSpaceSession (Clear on a space thread)', () => {
  it('resets the box\'s chat first, then clears provenance only if the row is unchanged since it was read', async () => {
    const f = fake();
    expect(await clearSpaceSession('C1:1.0', f.deps)).toBe('cleared');
    // The session mark goes first, unfenced, so a turn in any process sees the Clear (review 4498140817).
    // Owed first, settled once the box's chats are reset (review 4623305901).
    expect(f.calls).toEqual(['read', 'owe', 'mark', 'box-reset', 'settle', 'cas@{"mixedReasons":{"seq":3,"reasons":[]},"memoryVersions":null}']);
    expect(f.marks.owed).toBeNull();
  });

  it('keeps the session mixed when the box\'s chat could not be reset: its Claude session still holds the context (review 4496917100)', async () => {
    const f = fake({ resetFails: true });
    expect(await clearSpaceSession('C1:1.0', f.deps)).toBe('kept');
    // And owed to the box: the next turn resets it first (review 4593625933).
    expect(f.calls).toEqual(['read', 'owe', 'mark', 'box-reset']);
    expect(f.marks.owed).toEqual(f.marks.resetAt);
  });

  it('keeps it mixed when a turn marked it after the read: a late Clear never erases newer provenance (review 4496917218)', async () => {
    expect(await clearSpaceSession('C1:1.0', fake({ changedMeanwhile: true }).deps)).toBe('kept');
  });

  it("resets the guest's chat too: its session holds the same thread (review 4569168179)", async () => {
    const f = fake();
    const reset: string[] = [];
    f.deps.spaceChat = async () => ({ host: { userId: 'u-r', instanceId: 'b1' }, chats: [
      { chatKey: 'p1--ws1', projectId: 'p1', workstream: 'slack-a', workstreamId: 'ws1' },
      { chatKey: 'p1--ws2', projectId: 'p1', workstream: 'slack-b', workstreamId: 'ws2' },
    ] });
    f.deps.resetBoxChat = async (_h, chat) => { reset.push(chat.chatKey); if (chat.chatKey === 'p1--ws2' && reset.length > 2) throw new Error('box offline'); };
    expect(await clearSpaceSession('C1:1.0', f.deps)).toBe('cleared');
    expect(reset).toEqual(['p1--ws1', 'p1--ws2']);
    // Either one not reset keeps the session mixed.
    expect(await clearSpaceSession('C1:1.0', f.deps)).toBe('kept');
  });

  it('a chat never made has no session to reset; a thread that is not a space thread is not this module\'s', async () => {
    const none = fake({ chat: false });
    expect(await clearSpaceSession('C1:1.0', none.deps)).toBe('cleared');
    expect(none.calls).not.toContain('box-reset');
    expect(await clearSpaceSession('C1:1.0', fake({ scope: 'personal' }).deps)).toBe('not-space');
  });
});

describe('a Clear that dies between its mark and its chat-reset still owes the reset (review 4623305901)', () => {
  it('negative: a chat lookup that throws, or a process that stops during chat-reset, leaves it owed, and the next turn resets first', async () => {
    const f = fake();
    f.deps.spaceChat = async () => { throw new Error('db down'); };
    await expect(clearSpaceSession('C1:1.0', f.deps)).rejects.toThrow('db down');
    expect(f.marks.owed).toEqual(f.marks.resetAt);
    // A drain mid-reset: the chat-reset never returns in this process.
    const g = fake();
    g.deps.resetBoxChat = () => new Promise<void>(() => {});
    void clearSpaceSession('C9:9.0', g.deps);
    await new Promise(r => setTimeout(r, 5));
    expect(g.marks.owed).toEqual(g.marks.resetAt);
    // The next turn, from any process, settles it before it is sent.
    const reset: string[] = [];
    f.deps.spaceChat = fake().deps.spaceChat;
    f.deps.resetBoxChat = async (_h, chat) => { reset.push(chat.chatKey); };
    expect(await settleOwedReset('C1:1.0', f.deps)).toBe(true);
    expect(reset).toEqual(['p1--ws1']);
    expect(f.marks.owed).toBeNull();
  });
});

describe('settleOwedReset: a Clear whose chat-reset never reached the box (review 4593625933)', () => {
  it('the next turn, sent where the box socket is, resets the chats for the mark first; then nothing is owed', async () => {
    const f = fake({ resetFails: true });
    // The Clear ran in a process without the box's socket: its chat-reset failed, so the box owes it.
    expect(await clearSpaceSession('C1:1.0', f.deps)).toBe('kept');
    expect(f.marks.owed).toEqual(f.marks.resetAt);
    const reset: string[] = [];
    f.deps.resetBoxChat = async (_h, chat) => { reset.push(chat.chatKey); };
    expect(await settleOwedReset('C1:1.0', f.deps)).toBe(true);
    expect(reset).toEqual(['p1--ws1']);
    expect(f.marks.owed).toBeNull();
    // Settled: the next turn resets nothing.
    expect(await settleOwedReset('C1:1.0', f.deps)).toBe(true);
    expect(reset).toEqual(['p1--ws1']);
  });

  it('a reset that fails again keeps it owed and refuses the turn; a Clear that reached the box owes nothing', async () => {
    const f = fake({ resetFails: true });
    await clearSpaceSession('C1:1.0', f.deps);
    expect(await settleOwedReset('C1:1.0', f.deps)).toBe(false);
    expect(f.marks.owed).toEqual(f.marks.resetAt);
    const ok = fake();
    await clearSpaceSession('C1:1.0', ok.deps);
    ok.calls.length = 0;
    expect(await settleOwedReset('C1:1.0', ok.deps)).toBe(true);
    expect(ok.calls).not.toContain('box-reset');
    // A thread never cleared owes nothing either.
    expect(await settleOwedReset('C1:1.0', fake().deps)).toBe(true);
  });
});

describe('a settled owed reset is a finished Clear (review 4606310123)', () => {
  it("the mark it settled no longer reads as a Clear running elsewhere; a newer Clear's mark still does", async () => {
    const f = fake({ resetFails: true });
    // The Clear ran in another process: its chat-reset failed there, and its mark is the row's resetAt.
    const mark = new Date();
    f.marks.resetAt = mark;
    f.marks.owed = mark;
    expect(clearMayBeRunning('C3:1.0', mark.toISOString(), mark.getTime() + 1000)).toBe(true);
    f.deps.resetBoxChat = async () => {};
    expect(await settleOwedReset('C3:1.0', f.deps)).toBe(true);
    expect(clearMayBeRunning('C3:1.0', mark.toISOString(), mark.getTime() + 1000)).toBe(false);
    const newer = new Date(mark.getTime() + 500).toISOString();
    expect(clearMayBeRunning('C3:1.0', newer, mark.getTime() + 1000)).toBe(true);
  });
});

describe('settleOwedReset and a Clear at once (review 4593870607)', () => {
  it('a Clear asked for during an owed reset runs after it, and a turn waits for both', async () => {
    const f = fake({ resetFails: true });
    await clearSpaceSession('C2:1.0', f.deps);
    const order: string[] = [];
    let finishOwed!: () => void;
    f.deps.resetBoxChat = () => { order.push('owed-reset start'); return new Promise<void>(r => { finishOwed = () => { order.push('owed-reset end'); r(); }; }); };
    const settling = settleOwedReset('C2:1.0', f.deps);
    await new Promise(r => setTimeout(r, 0));
    // The Clear starts while the owed reset is on the box.
    const second = fake();
    second.deps.resetBoxChat = async () => { order.push('clear-reset'); };
    const clearing = clearSpaceSession('C2:1.0', second.deps);
    await new Promise(r => setTimeout(r, 0));
    expect(order).toEqual(['owed-reset start']);
    // A turn checking now waits on the chain: not settled until both are done.
    expect(await clearSettled('C2:1.0', 5)).toBe(false);
    finishOwed();
    expect(await settling).toBe(true);
    expect(await clearing).toBe('cleared');
    expect(order).toEqual(['owed-reset start', 'owed-reset end', 'clear-reset']);
    expect(await clearSettled('C2:1.0', 5)).toBe(true);
  });
});

describe('clearSettled', () => {
  it('waits for a Clear in flight on the thread, from the moment it is asked for, and returns at once otherwise', async () => {
    let land!: () => void;
    const landed = new Promise<void>(r => { land = r; });
    const f = fake();
    const clearing = clearSpaceSession('C7:1.0', f.deps, landed);
    let settled = false;
    expect(clearGeneration('C7:1.0')).toBeGreaterThan(0);
    const waiting = clearSettled('C7:1.0').then(ok => { settled = ok; });
    await new Promise(r => setTimeout(r, 5));
    expect(settled).toBe(false);
    expect(f.calls).toEqual([]);
    land();
    await clearing;
    await waiting;
    expect(settled).toBe(true);
    expect(await clearSettled('C7:1.0')).toBe(true);
    // Still running after the wait: not settled, so the turn isn't sent.
    const stuck = clearSpaceSession('C8:1.0', fake().deps, new Promise<void>(() => {}));
    expect(await clearSettled('C8:1.0', 10)).toBe(false);
    void stuck;
  });
});

describe('clear generations (review 4497825257)', () => {
  it('never repeat, and stay bounded', async () => {
    const before = clearGeneration('G:1');
    void clearSpaceSession('G:1', fake().deps);
    const after = clearGeneration('G:1');
    expect(after).toBeGreaterThan(before);
    for (let i = 0; i < 10_050; i++) void clearSpaceSession(`G:${i + 2}`, fake({ scope: 'personal' }).deps);
    // The oldest entry is gone, and its thread reads 0, never an old value.
    expect(clearGeneration('G:1')).toBe(0);
  });
});

describe('clearMayBeRunning (review 4498115068)', () => {
  it('a recent mark is a Clear that may be running elsewhere, until this process finishes one with that mark; an old one is not', async () => {
    const now = Date.now();
    expect(clearMayBeRunning('R:1', null, now)).toBe(false);
    expect(clearMayBeRunning('R:1', new Date(now - 1000).toISOString(), now)).toBe(true);
    expect(clearMayBeRunning('R:1', new Date(now - REMOTE_CLEAR_GRACE_MS).toISOString(), now)).toBe(false);
    // A Clear this process ran writes its own mark, and once it is done that mark is not "running".
    let mark: Date | null = null;
    const f = fake();
    f.deps.markReset = async (_c, _t, at) => { mark = at; };
    await clearSpaceSession('R:1', f.deps);
    expect(clearMayBeRunning('R:1', mark!.toISOString(), mark!.getTime() + 1000)).toBe(false);
  });
});

describe('a failed Clear (review 4498698531)', () => {
  it('is finished, not running: its mark does not refuse later turns here', async () => {
    let mark: Date | null = null;
    const f = fake({ resetFails: true });
    f.deps.markReset = async (_c, _t, at) => { mark = at; };
    expect(await clearSpaceSession('F:1', f.deps)).toBe('kept');
    expect(clearMayBeRunning('F:1', mark!.toISOString(), mark!.getTime() + 1000)).toBe(false);
  });
});

describe('a chat-reset that timed out (review 4498804590)', () => {
  it('may still be resetting on the box: its mark stays "maybe running" for the grace, while a refused one is finished', async () => {
    let mark: Date | null = null;
    const f = fake();
    f.deps.markReset = async (_c, _t, at) => { mark = at; };
    f.deps.resetBoxChat = async () => { throw new Error('Agent request timed out'); };
    expect(await clearSpaceSession('T:1', f.deps)).toBe('kept');
    expect(clearMayBeRunning('T:1', mark!.toISOString(), mark!.getTime() + 1000)).toBe(true);
    expect(clearMayBeRunning('T:1', mark!.toISOString(), mark!.getTime() + REMOTE_CLEAR_GRACE_MS)).toBe(false);
  });
});

describe('overlapping Clears of a thread (review 4499227736)', () => {
  it('run one at a time: the second starts only once the first chat-reset is done, and the thread is settled only then', async () => {
    let finishFirst!: () => void;
    const order: string[] = [];
    const first = fake();
    first.deps.resetBoxChat = () => { order.push('reset-1 start'); return new Promise<void>(r => { finishFirst = () => { order.push('reset-1 end'); r(); }; }); };
    const second = fake();
    second.deps.resetBoxChat = async () => { order.push('reset-2'); };
    const a = clearSpaceSession('C9:1.0', first.deps);
    await new Promise(r => setTimeout(r, 5));
    const b = clearSpaceSession('C9:1.0', second.deps);
    await new Promise(r => setTimeout(r, 5));
    // The second has not finished (nor started) while the first reset runs, so a turn is still held.
    expect(order).toEqual(['reset-1 start']);
    expect(await clearSettled('C9:1.0', 5)).toBe(false);
    finishFirst();
    await Promise.all([a, b]);
    expect(order).toEqual(['reset-1 start', 'reset-1 end', 'reset-2']);
    expect(await clearSettled('C9:1.0')).toBe(true);
  });
});
