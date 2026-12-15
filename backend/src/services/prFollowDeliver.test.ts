import { describe, expect, it, vi } from 'vitest';
import { MAX_PRS_PER_UPDATE, deliverFollowUpdate, deliveryDecision, followSendId, restoredPending, type DeliverDeps, type SessionFacts } from './prFollowDeliver';
import type { FollowRow } from './prFollowWatch';
import { FOLLOW_MARK } from './prFollowMessage';

const facts = (o: Partial<SessionFacts> = {}): SessionFacts => ({
  projectId: 'p1', workstream: 'main', ownerId: 'u1', archived: false, box: { status: 'ready', kind: 'ec2' }, connected: true, turnRunning: false, ...o,
});
const row = (o: Partial<FollowRow> = {}): FollowRow => ({
  id: 'f1', userId: 'u1', workstreamId: 'w1', repo: 'example-org/termag', number: 2030, instruction: 'act',
  snapshot: null, pending: { changes: [{ kind: 'conflict' }], dropped: 0 }, pendingSince: new Date(0), deliveredAt: null, ...o,
});

describe('deliveryDecision', () => {
  it('sends to a ready box between turns, and to a parked one through its wake', () => {
    expect(deliveryDecision(facts(), 'u1')).toEqual({ act: 'send', via: 'ready' });
    expect(deliveryDecision(facts({ box: { status: 'stopped', kind: 'ec2' } }), 'u1')).toEqual({ act: 'send', via: 'parked' });
    expect(deliveryDecision(facts({ box: { status: 'hibernated', kind: 'ec2' } }), 'u1')).toEqual({ act: 'send', via: 'parked' });
  });

  it('waits while a turn runs, and for a box on its way, gone, or without its agent', () => {
    expect(deliveryDecision(facts({ turnRunning: true }), 'u1')).toEqual({ act: 'wait', why: 'a turn is running' });
    for (const status of ['starting', 'stopping', 'hibernating', 'terminated', 'provisioning']) {
      expect(deliveryDecision(facts({ box: { status, kind: 'ec2' } }), 'u1').act).toBe('wait');
    }
    expect(deliveryDecision(facts({ connected: false }), 'u1').act).toBe('wait');
    expect(deliveryDecision(facts({ box: { status: 'stopped', kind: 'external' } }), 'u1').act).toBe('wait');
  });

  it("waits for a session with no box, as for a box gone: no chat turn runs without one, and an update never makes one (review, Devin, Bugbot)", () => {
    expect(deliveryDecision(facts({ box: null }), 'u1')).toEqual({ act: 'wait', why: 'no box' });
    expect(deliveryDecision(facts({ box: null, connected: false }), 'u1')).toEqual({ act: 'wait', why: 'no box' });
  });

  it('ends the follows of a session that is archived, gone, or not the follower\'s', () => {
    expect(deliveryDecision(null, 'u1')).toEqual({ act: 'gone' });
    expect(deliveryDecision(facts({ archived: true }), 'u1')).toEqual({ act: 'gone' });
    expect(deliveryDecision(facts({ ownerId: 'u2' }), 'u1')).toEqual({ act: 'gone' });
  });
});

describe('deliverFollowUpdate', () => {
  function deps(o: Partial<DeliverDeps> & { answer?: Awaited<ReturnType<NonNullable<ReturnType<DeliverDeps['send']>>>> } = {}) {
    const send = vi.fn(async () => o.answer ?? { kind: 'sent' as const });
    const d: DeliverDeps = {
      facts: async () => facts(),
      send: () => send,
      claim: vi.fn(async (ids: string[]) => ids),
      restore: vi.fn(async () => {}),
      end: vi.fn(async () => {}),
      giveUp: vi.fn(async () => {}),
      ...o,
    };
    return { d, send };
  }

  it('sends one update for every PR waiting, as the owner, and clears them', async () => {
    const { d, send } = deps();
    expect(await deliverFollowUpdate([row(), row({ id: 'f2', number: 7 })], 1000, d)).toBe('send');
    expect(send).toHaveBeenCalledTimes(1);
    const arg = (send.mock.calls[0] as unknown as [{ userId: string; projectId: string; workstream: string; text: string }])[0];
    expect(arg).toMatchObject({ userId: 'u1', projectId: 'p1', workstream: 'main' });
    expect(arg.text.split(FOLLOW_MARK)[0]).toBe('[termag] Update on termag#2030: a conflict; termag#7: a conflict.');
    expect(d.claim).toHaveBeenCalledWith(['f1', 'f2'], new Date(1000));
  });

  it('keeps the changes while it waits, or the chat isn\'t ready', async () => {
    const waiting = deps({ facts: async () => facts({ turnRunning: true }) });
    expect(await deliverFollowUpdate([row()], 1000, waiting.d)).toBe('wait');
    expect(waiting.send).not.toHaveBeenCalled();
    const notReady = deps({ answer: { kind: 'not-ready' } });
    const r = row();
    expect(await deliverFollowUpdate([r], 1000, notReady.d)).toBe('not-ready');
    // Claimed, then put back as it was, gap and all.
    expect(notReady.d.claim).toHaveBeenCalledWith(['f1'], new Date(1000));
    expect(notReady.d.restore).toHaveBeenCalledWith([expect.objectContaining({ id: 'f1', pending: r.pending, deliveredAt: null })], new Date(1000), false);
  });

  it('claims an update before sending it, so a send that lands never goes twice (Bugbot, Devin)', async () => {
    const order: string[] = [];
    const { d, send } = deps({ claim: vi.fn(async (ids: string[]) => { order.push('claim'); return ids; }) });
    send.mockImplementation(async () => { order.push('send'); return { kind: 'sent' as const }; });
    await deliverFollowUpdate([row()], 1000, d);
    expect(order).toEqual(['claim', 'send']);
    // A claim that fails sends nothing.
    const failing = deps({ claim: vi.fn(async () => { throw new Error('db down'); }) });
    await expect(deliverFollowUpdate([row()], 1000, failing.d)).rejects.toThrow('db down');
    expect(failing.send).not.toHaveBeenCalled();
    // A send that throws puts what waited back.
    const throwing = deps();
    throwing.send.mockImplementation(async () => { throw new Error('socket closed'); });
    await expect(deliverFollowUpdate([row()], 1000, throwing.d)).rejects.toThrow('socket closed');
    expect(throwing.d.restore).toHaveBeenCalledTimes(1);
  });

  it('sends only the session owner\'s follows, and ends anyone else\'s alone', async () => {
    const { d, send } = deps();
    expect(await deliverFollowUpdate([row({ id: 'x', userId: 'u2', number: 9 }), row()], 1000, d)).toBe('send');
    expect(d.end).toHaveBeenCalledWith(['x'], new Date(1000));
    const arg = (send.mock.calls[0] as unknown as [{ userId: string; text: string }])[0];
    expect(arg.userId).toBe('u1');
    expect(arg.text).not.toContain('termag#9');
    expect(d.claim).toHaveBeenCalledWith(['f1'], new Date(1000));
  });

  it("ends a gone session's follows even when their changes are over a day old (Bugbot)", async () => {
    const giveUp = vi.fn(async () => {});
    const { d } = deps({ giveUp, facts: async () => facts({ archived: true }) });
    const now = Date.parse('2026-11-20T12:00:00Z');
    expect(await deliverFollowUpdate([row({ pendingSince: new Date(now - 25 * 60 * 60_000) })], now, d)).toBe('gone');
    expect(d.end).toHaveBeenCalledWith(['f1'], new Date(now));
    expect(giveUp).not.toHaveBeenCalled();
  });

  it('drops changes that waited over a day, keeping the follow', async () => {
    const giveUp = vi.fn(async () => {});
    const { d, send } = deps({ giveUp });
    const now = Date.parse('2026-11-20T12:00:00Z');
    expect(await deliverFollowUpdate([row({ pendingSince: new Date(now - 25 * 60 * 60_000) })], now, d)).toBe('wait');
    expect(giveUp).toHaveBeenCalledWith(['f1'], new Date(now));
    expect(send).not.toHaveBeenCalled();
    expect(d.end).not.toHaveBeenCalled();
  });

  it("doesn't send the quiet changes alone when the one worth an update was dropped as a day old (review, #2035)", async () => {
    const { d, send } = deps();
    const now = Date.parse('2026-11-20T12:00:00Z');
    const stale = row({ pendingSince: new Date(now - 25 * 60 * 60_000) });
    const quiet = row({ id: 'f2', number: 2041, pendingSince: null, pending: { changes: [{ kind: 'checks-passed', head: 'h' }], dropped: 0 } });
    expect(await deliverFollowUpdate([stale, quiet], now, d)).toBe('wait');
    expect(send).not.toHaveBeenCalled();
  });

  it('carries at most MAX_PRS_PER_UPDATE PRs, the oldest waiting first', async () => {
    const { d, send } = deps();
    const rows = Array.from({ length: MAX_PRS_PER_UPDATE + 2 }, (_, i) => row({ id: `f${i}`, number: 100 + i, pendingSince: new Date(1000 - i) }));
    await deliverFollowUpdate(rows, 2000, d);
    const ids = (vi.mocked(d.claim).mock.calls[0] as unknown as [string[]])[0];
    expect(ids).toHaveLength(MAX_PRS_PER_UPDATE);
    expect(ids).not.toContain('f0');
    expect(ids).toContain(`f${MAX_PRS_PER_UPDATE + 1}`);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends an update with a send id that a retry of it shares, and new changes don\'t (Bugbot)', async () => {
    const { d, send } = deps();
    const rows = [row(), row({ id: 'f2', number: 7 })];
    await deliverFollowUpdate(rows, 1000, d);
    const id = (send.mock.calls[0] as unknown as [{ sendId: string }])[0].sendId;
    expect(id).toMatch(/^follow-[0-9a-f]{40}$/);
    expect(followSendId([...rows].reverse())).toBe(id);
    expect(followSendId([row({ pending: { changes: [{ kind: 'approved' }], dropped: 0 } }), rows[1]])).not.toBe(id);
    // The same pending with its keys in another order (as jsonb gives it back) is the same send.
    const reordered = rows.map(r => ({ ...r, pending: JSON.parse(JSON.stringify({ dropped: r.pending!.dropped, changes: r.pending!.changes.map(c => Object.fromEntries(Object.entries(c).reverse())) })) }));
    expect(followSendId(reordered)).toBe(id);
  });

  it('drops a follow unfollowed since the tick read it, just before the send', async () => {
    const { d, send } = deps({ live: async () => new Map([['f2', 'act' as const]]) });
    expect(await deliverFollowUpdate([row(), row({ id: 'f2', number: 7 })], 1000, d)).toBe('send');
    const arg = (send.mock.calls[0] as unknown as [{ text: string }])[0];
    expect(arg.text.split(FOLLOW_MARK)[0]).toBe('[termag] Update on termag#7: a conflict.');
    const none = deps({ live: async () => new Map() });
    expect(await deliverFollowUpdate([row()], 1000, none.d)).toBe('wait');
    expect(none.send).not.toHaveBeenCalled();
  });

  it("takes the send id from exactly what's sent: changes dropped as stale aren't in it (Devin)", async () => {
    const now = Date.parse('2026-11-20T12:00:00Z');
    const stale = row({ pendingSince: new Date(now - 25 * 60 * 60_000) });
    const fresh = row({ id: 'f2', number: 7, pendingSince: new Date(now - 5 * 60_000) });
    const { d, send } = deps({ giveUp: vi.fn(async () => {}) });
    await deliverFollowUpdate([stale, fresh], now, d);
    expect((send.mock.calls[0] as unknown as [{ sendId: string }])[0].sendId).toBe(followSendId([fresh]));
  });

  it('goes with the instruction as it is at the send, not as the tick read it', async () => {
    const { d, send } = deps({ live: async () => new Map([['f1', 'tell' as const]]) });
    expect(await deliverFollowUpdate([row({ instruction: 'act' })], 1000, d)).toBe('send');
    const arg = (send.mock.calls[0] as unknown as [{ text: string }])[0];
    expect(arg.text).toContain("The person's instruction for this PR: just tell them.");
  });

  it('defers a refused update to after the gap, and ends a gone session\'s follows', async () => {
    const refused = deps({ answer: { kind: 'refused', error: 'nope' } });
    expect(await deliverFollowUpdate([row()], 1000, refused.d)).toBe('refused');
    expect(refused.d.restore).toHaveBeenCalledWith([expect.objectContaining({ id: 'f1' })], new Date(1000), true);
    const gone = deps({ facts: async () => null });
    expect(await deliverFollowUpdate([row()], 1000, gone.d)).toBe('gone');
    expect(gone.d.end).toHaveBeenCalledWith(['f1'], new Date(1000));
  });

  it("ends the follows when the chat refuses the update in a way waiting can't clear, rather than retry it all day (review)", async () => {
    const { d, send } = deps({ answer: { kind: 'gone', error: 'Chat not found' } });
    expect(await deliverFollowUpdate([row()], 1000, d)).toBe('gone');
    expect(send).toHaveBeenCalledTimes(1);
    expect(d.end).toHaveBeenCalledWith(['f1'], new Date(1000));
    // Claimed, then ended: nothing put back to try again, but the claim's time comes off (keepGap false), after the
    // end, so a re-follow starts no gap through an update that never ran (Devin, #2041).
    expect(d.claim).toHaveBeenCalledWith(['f1'], new Date(1000));
    expect(d.restore).toHaveBeenCalledWith([expect.objectContaining({ id: 'f1' })], new Date(1000), false);
    expect(vi.mocked(d.end).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(d.restore).mock.invocationCallOrder[0]);
  });

  it('still ends the follows when the claim\'s time can\'t come off', async () => {
    const { d } = deps({ answer: { kind: 'gone', error: 'on Codex' }, restore: vi.fn(async () => { throw new Error('db down'); }) });
    expect(await deliverFollowUpdate([row()], 1000, d)).toBe('gone');
    expect(d.end).toHaveBeenCalledWith(['f1'], new Date(1000));
  });
});

describe('restoredPending', () => {
  const snap = { head: 'bbb', mergeable: 'CONFLICTING', reviewDecision: 'APPROVED' };
  const old = { changes: [{ kind: 'conflict' as const }], dropped: 1 };
  it("puts back what didn't go, under anything a read recorded since the claim (Bugbot, #2041)", () => {
    expect(restoredPending(old, null, snap)).toEqual(old);
    expect(restoredPending(null, old, snap)).toEqual(old);
    const both = restoredPending(old, { changes: [{ kind: 'approved' }], dropped: 2 }, snap)!;
    expect(both.changes.map(c => c.kind).sort()).toEqual(['approved', 'conflict']);
    expect(both.dropped).toBe(3);
  });

  it('checks what it puts back against the PR as it is now: a conflict since cleared, or an approval undone, no longer goes (Bugbot, #2041)', () => {
    expect(restoredPending(old, null, { ...snap, mergeable: 'MERGEABLE' })).toBeNull();
    expect(restoredPending({ changes: [{ kind: 'conflict' }, { kind: 'approved' }], dropped: 0 }, null, { ...snap, reviewDecision: 'REVIEW_REQUIRED' })?.changes).toEqual([{ kind: 'conflict' }]);
    // Never read: nothing to check against.
    expect(restoredPending(old, null, null)).toEqual(old);
  });
});

describe('deliverFollowUpdate and its claim', () => {
  const base = (o: Partial<DeliverDeps>): DeliverDeps => ({
    facts: async () => facts(), send: () => null, claim: vi.fn(async (ids: string[]) => ids), restore: vi.fn(async () => {}),
    end: vi.fn(async () => {}), giveUp: vi.fn(async () => {}), ...o,
  });

  it("sends nothing, and wakes no box, when its follows ended or were replaced between the recheck and the claim (Bugbot, #2041)", async () => {
    const send = vi.fn(async () => ({ kind: 'sent' as const }));
    const d = base({ send: () => send, claim: vi.fn(async () => []), facts: async () => facts({ box: { status: 'stopped', kind: 'ec2' } }) });
    expect(await deliverFollowUpdate([row(), row({ id: 'f2', number: 2041 })], 1000, d)).toBe('wait');
    expect(send).not.toHaveBeenCalled();
    expect(d.restore).not.toHaveBeenCalled();
  });

  it("says so when an update that didn't go can't be put back: its changes are lost, never sent twice (Bugbot, #2041)", async () => {
    const send = vi.fn(async () => ({ kind: 'not-ready' as const }));
    const d = base({ send: () => send, restore: vi.fn(async () => { throw new Error('db down'); }) });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(deliverFollowUpdate([row()], 1000, d)).rejects.toThrow('db down');
      expect(error).toHaveBeenCalledWith(expect.stringContaining("couldn't be put back, so its changes are lost"));
    } finally { error.mockRestore(); }
  });

  it('sends only what it claimed, its id of those alone', async () => {
    const send = vi.fn(async (_: { text: string; sendId?: string }) => ({ kind: 'sent' as const }));
    const kept = row({ id: 'f2', number: 2041 });
    const d = base({ send: () => send, claim: vi.fn(async () => ['f2']) });
    expect(await deliverFollowUpdate([row(), kept], 1000, d)).toBe('send');
    const sentArg = send.mock.calls[0][0];
    expect(sentArg.text).toContain('termag#2041');
    expect(sentArg.text).not.toContain('termag#2030');
    expect(sentArg.sendId).toBe(followSendId([kept]));
  });
});
