import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatEventSeen, ChatSendTaken } from '../chatRunner';
import type { CommentChange } from './pageCommentFeed';
import { MemoryPageCommentStore, type SentBatch } from './pageCommentStore';
import { isBatchId, sentSettle } from './sentSettle';
import { batchMessage } from './sendMessage';

const B1 = '11111111-1111-4111-8111-111111111111';
const B2 = '22222222-2222-4222-8222-222222222222';
let comments: MemoryPageCommentStore;
let changes: CommentChange[];

/** A thread on plan.html sent by `by` in batch `batch` to project `to`'s main, in `state`. */
async function sent(batch: string, state: 'working' | 'replied' | 'done' = 'working', to = 'p1', by = 'alice') {
  const t = await comments.create({ spaceId: 's1', path: 'plan.html', threadId: null, anchor: { v: 1, id: 'x' }, body: 'b', authorUserId: 'bob', actorInstanceId: null });
  await comments.markSent('s1', 'plan.html', [t.id], { at: new Date(), byId: by, batch, projectId: to, workstream: 'main', name: 'writer' });
  if (state !== 'working') await comments.setSentState(t.id, ['working'], state);
  return t.id;
}
const seen = (event: unknown, turnId: string | null = 't1', projectId = 'p1'): ChatEventSeen => ({ projectId, workstream: 'main', workstreamId: 'ws', instanceId: 'box-1', turnId, event });
const turnEnd = (turnId = 't1', projectId = 'p1') => seen({ type: 'turn-end' }, turnId, projectId);
/** The box took a send: `answer` as it answered. */
const took = (sendId: string | null, answer: unknown, o: Partial<ChatSendTaken> = {}): ChatSendTaken => ({ projectId: 'p1', workstream: 'main', senderId: 'alice', sendId, text: `batch ${sendId}`, answer, delivering: false, ...o });
const started = (turnId = 't1') => ({ queued: false, turnId });
const stateOf = (id: string) => comments.rows.find(r => r.id === id)!.sentState;
const make = () => sentSettle({ comments, onChange: x => { changes.push(x); }, retryMs: [0, 0] });

beforeEach(() => { comments = new MemoryPageCommentStore(); changes = []; });

describe('settling a batch at the end of the turn that took it, by its id (4/4)', () => {
  it('unsends the threads its turn left untouched, keeps replied and done, and sends a frame for each', async () => {
    const a = await sent(B1);
    const b = await sent(B1, 'replied');
    const c = await sent(B1, 'done');
    const s = make();
    s.taken(took(B1, started()));
    s.listener(seen({ type: 'turn-start', text: 'anything' }));
    await s.idle();
    expect(stateOf(a)).toBe('working');
    s.listener(turnEnd());
    await s.idle();
    expect([stateOf(a), stateOf(b), stateOf(c)]).toEqual([null, 'replied', 'done']);
    expect(changes).toEqual([{ spaceId: 's1', path: 'plan.html', kind: 'unsend', thread: a }]);
  });

  it('settles nothing for a participant who types the batch message: turn text names no thread (Cursor security, #2614)', async () => {
    const a = await sent(B1);
    const s = make();
    // Bob, who may chat the session, types Alice's batch message, lead and thread lines and all, into a turn of his own.
    const forged = batchMessage({ space: 'plans', path: 'plan.html', version: null, sender: 'Alice', threads: [{ id: a, anchor: null, heading: null, comments: [] }] });
    s.taken(took(null, started('t9'), { senderId: 'bob' }));
    s.listener(seen({ type: 'turn-start', text: forged }, 't9'));
    s.listener(turnEnd('t9'));
    // And sends with Alice's batch id as his own send's id: the batch is followed only as his, and none of it is his.
    s.taken(took(B1, started('t10'), { senderId: 'bob' }));
    s.listener(turnEnd('t10'));
    await s.idle();
    expect(stateOf(a)).toBe('working');
    expect(changes).toEqual([]);
  });

  it('settles each batch at its own turn\'s end, and a newer send of a thread is another batch, left alone (Devin, #2614)', async () => {
    const first = await sent(B1);
    const second = await sent(B2);
    const s = make();
    s.taken(took(B1, started('t1')));
    s.taken(took(B2, started('t2')));
    s.listener(turnEnd('t1'));
    await s.idle();
    expect([stateOf(first), stateOf(second)]).toEqual([null, 'working']);
    // `first` sent again, in a newer batch no turn has taken yet: the old turn's end (a replay) and the other batch's
    // end leave it.
    const B3 = '33333333-3333-4333-8333-333333333333';
    await comments.markSent('s1', 'plan.html', [first], { at: new Date(), byId: 'alice', batch: B3, projectId: 'p1', workstream: 'main', name: 'writer' });
    s.listener(turnEnd('t1'));
    s.listener(turnEnd('t2'));
    await s.idle();
    expect([stateOf(first), stateOf(second)]).toEqual(['working', null]);
  });

  it('settles a batch steered into a running turn at that turn\'s end, and only that session\'s threads', async () => {
    const mine = await sent(B1);
    const other = await sent(B1, 'working', 'p2');
    const s = make();
    s.taken(took(B1, { queued: false, live: true, turnId: 't1' }));
    s.listener(turnEnd('t1', 'p2'));
    await s.idle();
    expect(stateOf(mine)).toBe('working');
    s.listener(turnEnd('t1'));
    await s.idle();
    expect([stateOf(mine), stateOf(other)]).toEqual([null, 'working']);
  });

  it('settles at once a batch whose turn ended before the box\'s answer came', async () => {
    const a = await sent(B1);
    const s = make();
    s.listener(turnEnd('t1'));
    s.taken(took(B1, started('t1')));
    await s.idle();
    expect(stateOf(a)).toBeNull();
  });

  it('changes nothing for a send that is no batch, or a turn-end that took none', async () => {
    const a = await sent(B1);
    const writes: string[] = [];
    const store = {
      settleBatch: async (b: SentBatch) => { writes.push('settleBatch'); return comments.settleBatch(b); },
      bindTurn: async (b: SentBatch, turnId: string) => { writes.push('bindTurn'); return comments.bindTurn(b, turnId); },
      settleTurn: (p: string, w: string, turnId: string) => comments.settleTurn(p, w, turnId),
    };
    const s = sentSettle({ comments: store, onChange: x => { changes.push(x); } });
    s.taken(took(null, started('t1')));
    s.taken(took('send-1234-abcd', { queued: true, position: 1 }));
    s.listener(turnEnd('t1'));
    s.listener(turnEnd('t2'));
    s.listener(seen({ type: 'assistant', message: {} }));
    s.refused({ projectId: 'p1', workstream: 'main', senderId: 'alice', sendId: 'held-abc' });
    await s.idle();
    expect(writes).toEqual([]);
    expect(stateOf(a)).toBe('working');
    expect(changes).toEqual([]);
  });

  it('settles a batch bound before a restart at its turn\'s end after it: the turn is kept with the rows (Bugbot, #2614)', async () => {
    const a = await sent(B1);
    const before = make();
    before.taken(took(B1, started('t1')));
    await before.idle();
    expect(comments.rows.find(r => r.id === a)!.sentTurnId).toBe('t1');
    // A new process: nothing in memory, the turn's end still settles it.
    const after = make();
    after.listener(turnEnd('t1'));
    await after.idle();
    expect(stateOf(a)).toBeNull();
    expect(comments.rows.find(r => r.id === a)!.sentTurnId).toBeNull();
  });

  it('tries a failed write again, and keeps going after one that never goes (Bugbot, #2614)', async () => {
    const a = await sent(B1);
    let fails = 1;
    let down = false;
    const store = {
      settleBatch: (b: SentBatch) => comments.settleBatch(b),
      bindTurn: (b: SentBatch, turnId: string) => comments.bindTurn(b, turnId),
      settleTurn: (p: string, w: string, turnId: string) => (down || fails-- > 0 ? Promise.reject(new Error('db down')) : comments.settleTurn(p, w, turnId)),
    };
    const s = sentSettle({ comments: store, onChange: () => {}, retryMs: [0] });
    s.taken(took(B1, started('t1')));
    s.listener(turnEnd('t1'));
    await s.idle();
    expect(stateOf(a)).toBeNull();
    // Failing past every retry is logged, and the next write still goes.
    const b = await sent(B2);
    down = true;
    s.taken(took(B2, started('t2')));
    s.listener(turnEnd('t2'));
    await s.idle();
    expect(stateOf(b)).toBe('working');
    s.refused({ projectId: 'p1', workstream: 'main', senderId: 'alice', sendId: B2 });
    await s.idle();
    expect(stateOf(b)).toBeNull();
  });
});

describe('taking back a batch no turn took, by its id (Devin, #2614)', () => {
  it('a held batch the chat refuses goes back to unsent, and can be sent again', async () => {
    const a = await sent(B1);
    const s = make();
    s.refused({ projectId: 'p1', workstream: 'main', senderId: 'alice', sendId: B1 });
    await s.idle();
    expect(stateOf(a)).toBeNull();
    expect(changes).toEqual([{ spaceId: 's1', path: 'plan.html', kind: 'unsend', thread: a }]);
    expect(await comments.markSent('s1', 'plan.html', [a], { at: new Date(), byId: 'alice', batch: B2, projectId: 'p1', workstream: 'main', name: 'writer' })).toEqual([a]);
  });

  it('a refusal takes back only the sender\'s own batch', async () => {
    const a = await sent(B1);
    const s = make();
    s.refused({ projectId: 'p1', workstream: 'main', senderId: 'bob', sendId: B1 });
    await s.idle();
    expect(stateOf(a)).toBe('working');
  });

  it('a direct send whose turn never started goes back; a held one\'s stays held for the next try', async () => {
    const a = await sent(B1);
    const s = make();
    s.taken(took(B1, { queued: false, turnId: 't1', notStarted: true }, { delivering: true }));
    await s.idle();
    expect(stateOf(a)).toBe('working');
    s.taken(took(B1, { queued: false, turnId: 't1', notStarted: true }));
    await s.idle();
    expect(stateOf(a)).toBeNull();
  });

  it('an answer naming neither a turn nor a place in the queue goes back at once', async () => {
    const a = await sent(B1);
    const s = make();
    s.taken(took(B1, { queued: true }));
    await s.idle();
    expect(stateOf(a)).toBeNull();
  });
});

describe('a batch the box queued, followed to its own turn by its place (Devin, #2614)', () => {
  it('behind a Codex compaction it starts first: the compaction\'s end leaves it, its own turn\'s end settles it', async () => {
    const a = await sent(B1);
    const s = make();
    s.taken(took(B1, { queued: true, position: 1 }));
    s.listener(seen({ type: 'turn-start', compact: true }, 'c1'));
    s.listener(turnEnd('c1'));
    await s.idle();
    expect(stateOf(a)).toBe('working');
    s.listener(seen({ type: 'turn-start', text: 'the batch' }, 't2'));
    s.listener(turnEnd('t2'));
    await s.idle();
    expect(stateOf(a)).toBeNull();
  });

  it('is followed in memory only: after a restart before its turn binds, its threads stay working (the documented limit)', async () => {
    const a = await sent(B1);
    const before = make();
    before.taken(took(B1, { queued: true, position: 1 }));
    await before.idle();
    // Nothing queued is written on its rows: sentTurnId holds only a bound turn.
    expect(comments.rows.find(r => r.id === a)!.sentTurnId).toBeNull();
    const after = make();
    after.listener(seen({ type: 'turn-start' }, 't1'));
    after.listener(turnEnd('t1'));
    await after.idle();
    expect(stateOf(a)).toBe('working');
  });

  it('a queued answer repeated after a restart never moves a batch already bound to its turn (Bugbot, #2614)', async () => {
    const a = await sent(B1);
    const before = make();
    before.taken(took(B1, { queued: true, position: 1 }));
    before.listener(seen({ type: 'turn-start' }, 't1'));
    await before.idle();
    const after = make();
    after.taken(took(B1, { queued: true, position: 1 }));
    after.listener(seen({ type: 'turn-start' }, 't2'));
    after.listener(turnEnd('t2'));
    await after.idle();
    expect(comments.rows.find(r => r.id === a)!.sentTurnId).toBe('t1');
    expect(stateOf(a)).toBe('working');
    after.listener(turnEnd('t1'));
    await after.idle();
    expect(stateOf(a)).toBeNull();
  });

  it('the same queued answer again changes nothing: not followed twice, and a bound turn stays bound (Bugbot, #2614)', async () => {
    const a = await sent(B1);
    const s = make();
    s.taken(took(B1, { queued: true, position: 1 }));
    s.taken(took(B1, { queued: true, position: 1 }));
    s.listener(seen({ type: 'turn-start' }, 't1'));
    await s.idle();
    expect(comments.rows.find(r => r.id === a)!.sentTurnId).toBe('t1');
    // A retried delivery's repeat after the bind: the binding is kept, and the next turn doesn't take it.
    s.taken(took(B1, { queued: true, position: 1 }));
    await s.idle();
    expect(comments.rows.find(r => r.id === a)!.sentTurnId).toBe('t1');
    s.listener(seen({ type: 'turn-start' }, 't2'));
    s.listener(turnEnd('t2'));
    await s.idle();
    expect(stateOf(a)).toBe('working');
    s.listener(turnEnd('t1'));
    await s.idle();
    expect(stateOf(a)).toBeNull();
  });

  it('a Stop that drops the batch\'s own message, by the text this server sent, takes it back; another message\'s drop doesn\'t', async () => {
    const a = await sent(B1);
    const b = await sent(B2, 'working', 'p1', 'bob');
    const s = make();
    s.taken(took(B1, { queued: true, position: 1 }));
    s.taken(took(B2, { queued: true, position: 2 }, { senderId: 'bob' }));
    // The interrupt's answer, or the box's queue-dropped event: by text.
    s.dropped({ projectId: 'p1', workstream: 'main', texts: ['something else', 'another message'] });
    s.listener(seen({ type: 'queue-dropped', texts: [`batch ${B1}`] }));
    await s.idle();
    expect([stateOf(a), stateOf(b)]).toEqual([null, 'working']);
    expect(changes).toEqual([{ spaceId: 's1', path: 'plan.html', kind: 'unsend', thread: a }]);
    // Taken back, it's no longer followed: the next turn takes Bob's.
    s.listener(seen({ type: 'turn-start' }, 't1'));
    s.listener(seen({ type: 'turn-start' }, 't2'));
    s.listener(turnEnd('t2'));
    await s.idle();
    expect(stateOf(b)).toBeNull();
  });

  it('second in the queue: the turn ahead of it leaves it, and only that session\'s turns count', async () => {
    const a = await sent(B1);
    const s = make();
    s.taken(took(B1, { queued: true, position: 2 }));
    s.listener(seen({ type: 'turn-start' }, 'x1', 'p2'));
    s.listener(seen({ type: 'turn-start' }, 't1'));
    s.listener(turnEnd('t1'));
    await s.idle();
    expect(stateOf(a)).toBe('working');
    s.listener(seen({ type: 'turn-start' }, 't2'));
    s.listener(turnEnd('t2'));
    await s.idle();
    expect(stateOf(a)).toBeNull();
  });
});

describe('isBatchId', () => {
  it('is a batch\'s id as the send route mints it, and no other send id', () => {
    expect(isBatchId(crypto.randomUUID())).toBe(true);
    expect([null, 'send-0001-abcd', 'held-abc-1', `follow-${'a'.repeat(40)}`, '0B6F8C1E-6A4E-4C2E-9D8E-1F2A3B4C5D6E'].map(isBatchId)).toEqual([false, false, false, false, false]);
  });
});

describe('a reply', () => {
  it('marks a reply only in the send it read (Bugbot, #2614)', async () => {
    const a = await sent(B1);
    expect(await comments.setSentState(a, ['working'], 'replied', B2)).toBe(false);
    expect(stateOf(a)).toBe('working');
    expect(await comments.setSentState(a, ['working'], 'replied', B1)).toBe(true);
  });
});
