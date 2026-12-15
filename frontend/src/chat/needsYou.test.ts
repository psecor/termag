import { describe, expect, it, vi } from 'vitest';
import { actionOutcome, actionRequest, badgeCount, badgeText, entryLabel, NEEDS_YOU_LABEL, needsYouStore, orderNeedsYou, timeMs, type NeedsYouList } from './needsYou';
import { item, list } from './needsYouTestkit';

vi.mock('../services/api', () => ({ needsYouApi: { list: vi.fn(), act: vi.fn() } }));


describe('the order', () => {
  it('puts the highest priority first, then the soonest deadline, then the oldest', () => {
    const items = [
      item({ id: 'low', priority: 20 }),
      item({ id: 'mid-late', priority: 60, due: '2026-12-10T05:00:00.000+0000' }),
      item({ id: 'mid-undated-old', priority: 60, createdAt: '2026-12-09T00:00:00.000+0000' }),
      item({ id: 'mid-soon', priority: 60, due: '2026-12-10T01:00:00.000+0000' }),
      item({ id: 'mid-undated-new', priority: 60, createdAt: '2026-12-10T03:00:00Z' }),
      item({ id: 'top', priority: 100 }),
    ];
    expect(orderNeedsYou(items).map(i => i.id)).toEqual(['top', 'mid-soon', 'mid-late', 'mid-undated-old', 'mid-undated-new', 'low']);
  });

  it("puts what someone forwarded to you above everything else, as the server does", () => {
    const items = [item({ id: 'top', priority: 100 }), item({ id: 'fwd', priority: 10, forwardedToYou: true })];
    expect(orderNeedsYou(items).map(i => i.id)).toEqual(['fwd', 'top']);
  });

  it("compares the engine's times and termag's alike, and keeps the input as it was", () => {
    expect(timeMs('2026-12-10T01:00:00.000+0000')).toBe(Date.parse('2026-12-10T01:00:00.000Z'));
    expect(timeMs('2026-12-10T01:00:00.000-0130')).toBe(Date.parse('2026-12-10T02:30:00.000Z'));
    expect(Number.isNaN(timeMs(null))).toBe(true);
    const items = [item({ id: 'b', createdAt: '2026-12-10T02:00:00Z' }), item({ id: 'a', createdAt: '2026-12-10T01:30:00.000+0000' })];
    expect(orderNeedsYou(items).map(i => i.id)).toEqual(['a', 'b']);
    expect(items.map(i => i.id)).toEqual(['b', 'a']);
  });

  it('breaks a full tie by id, so the order never flickers between reads', () => {
    expect(orderNeedsYou([item({ id: 'task:b' }), item({ id: 'task:a' })]).map(i => i.id)).toEqual(['task:a', 'task:b']);
  });
});

describe('the badge', () => {
  it('counts every open item, answerable or not, and nothing before the first read', () => {
    expect(badgeCount(null)).toBe(0);
    expect(badgeCount(list([]))).toBe(0);
    expect(badgeCount(list([item({ id: 'a' }), item({ id: 'b', kind: 'suspended', canAnswer: false }), item({ id: 'c', kind: 'failure', canAnswer: false })]))).toBe(3);
  });

  it('names the entry from the one label constant, so a rename is one line', () => {
    expect(NEEDS_YOU_LABEL).toBe('Needs you');
    expect(entryLabel(1)).toBe(`${NEEDS_YOU_LABEL}, 1 open item from agent processes`);
    expect(entryLabel(3)).toBe(`${NEEDS_YOU_LABEL}, 3 open items from agent processes`);
    expect(entryLabel(0)).toBe(`${NEEDS_YOU_LABEL}: nothing from agent processes`);
  });

  it('says 99+ past 99', () => {
    expect(badgeText(7)).toBe('7');
    expect(badgeText(99)).toBe('99');
    expect(badgeText(100)).toBe('99+');
  });
});

describe('the actions', () => {
  const q = item({ id: 'task:t1', actions: { answer: '/tasks/t1/answer', delegate: '/tasks/t1/delegate', forward: '/tasks/t1/forward' } });
  const np = item({ id: 'incident:i1', kind: 'needs_person', freeText: true, choices: [], actions: { answer: '/incidents/i1/answer', delegate: '/incidents/i1/delegate', forward: '/incidents/i1/forward' } });
  const failed = item({ id: 'incident:i2', kind: 'failure', choices: [], canAnswer: false, actions: { delegate: '/incidents/i2/delegate', forward: '/incidents/i2/forward' } });
  const suspended = item({ id: 'process:proc1:suspended', kind: 'suspended', choices: [], canAnswer: false, actions: { resume: '/proc1/resume' } });

  it("answers a question with its choice and a note, at the item's own path", () => {
    expect(actionRequest(q, { kind: 'answer', choice: 'ship', note: '  looks good ' })).toEqual({ path: '/tasks/t1/answer', body: { choice: 'ship', note: 'looks good' } });
    expect(actionRequest(q, { kind: 'answer', choice: 'hold', note: '   ' })).toEqual({ path: '/tasks/t1/answer', body: { choice: 'hold' } });
  });

  it("answers an agent's ask in words, a choice, or both", () => {
    expect(actionRequest(np, { kind: 'answer', text: 'Revert it.' })).toEqual({ path: '/incidents/i1/answer', body: { text: 'Revert it.' } });
    expect(actionRequest(np, { kind: 'answer', choice: 'small', text: 'and tell the team' })).toEqual({ path: '/incidents/i1/answer', body: { choice: 'small', text: 'and tell the team' } });
  });

  it('delegates to a person by email, gives an item back with null, and forwards with a note', () => {
    expect(actionRequest(q, { kind: 'delegate', to: ' olive@termag.local ' })).toEqual({ path: '/tasks/t1/delegate', body: { to: 'olive@termag.local' } });
    expect(actionRequest(q, { kind: 'delegate', to: null })).toEqual({ path: '/tasks/t1/delegate', body: { to: null } });
    expect(actionRequest(failed, { kind: 'forward', to: 'olive@termag.local', note: 'you know this one' })).toEqual({ path: '/incidents/i2/forward', body: { to: 'olive@termag.local', note: 'you know this one' } });
    expect(actionRequest(failed, { kind: 'forward', to: 'olive@termag.local' })).toEqual({ path: '/incidents/i2/forward', body: { to: 'olive@termag.local' } });
  });

  it('resumes a suspended process at its path, with an empty body', () => {
    expect(actionRequest(suspended, { kind: 'resume' })).toEqual({ path: '/proc1/resume', body: {} });
  });

  it("offers nothing an item doesn't: no answer to a failure, no resume of a question", () => {
    expect(actionRequest(failed, { kind: 'answer', text: 'x' })).toBeNull();
    expect(actionRequest(q, { kind: 'resume' })).toBeNull();
    expect(actionRequest(suspended, { kind: 'delegate', to: 'a@b' })).toBeNull();
  });

  it("says what an answer did: answered, or too late and kept as a record", () => {
    expect(actionOutcome({ kind: 'answer', choice: 'ship' }, 200, { answered: true, late: false })).toEqual({ ok: true, late: false, message: 'Answered.' });
    const late = actionOutcome({ kind: 'answer', choice: 'ship' }, 202, { answered: false, late: true, recordId: 'r1' });
    expect(late).toMatchObject({ ok: true, late: true });
    expect(late.message).toMatch(/kept as a record/);
  });

  it('names who it went to after a delegation or a forward', () => {
    expect(actionOutcome({ kind: 'delegate', to: 'olive@termag.local' }, 200, { delegated: true, assignee: { id: 'u2', name: 'Olive' } }).message).toBe('Delegated to Olive.');
    expect(actionOutcome({ kind: 'delegate', to: null }, 200, { delegated: false, assignee: null }).message).toBe('Given back.');
    expect(actionOutcome({ kind: 'forward', to: 'olive@termag.local' }, 200, { forwarded: true, to: { id: 'u2', name: 'Olive' } }).message).toBe('Forwarded to Olive.');
    expect(actionOutcome({ kind: 'resume' }, 200, {}).message).toBe('Resumed.');
  });

  it("gives a refusal in the server's own words, with its code, and says so when termag couldn't be reached", () => {
    expect(actionOutcome({ kind: 'answer', choice: 'x' }, 400, { code: 'undeclared_choice', error: 'Answer with one of: ship, hold', choices: ['ship', 'hold'] }))
      .toEqual({ ok: false, late: false, message: 'Answer with one of: ship, hold', code: 'undeclared_choice' });
    expect(actionOutcome({ kind: 'resume' }, 409, { code: 'creator_unavailable', error: "Its creator can't run it" })).toMatchObject({ ok: false, code: 'creator_unavailable' });
    expect(actionOutcome({ kind: 'answer', text: 'x' }, 0, null)).toMatchObject({ ok: false, message: "Couldn't reach termag. Try again." });
    expect(actionOutcome({ kind: 'answer', text: 'x' }, 503, {})).toMatchObject({ ok: false, message: 'Something went wrong on our side. Try again shortly.' });
  });
});

describe('the store', () => {
  it('reads the list in its order, and reads once more when asked during a read, so the last push is never lost', async () => {
    let n = 0;
    let release: (() => void) | null = null;
    const reader = { list: vi.fn(() => new Promise<NeedsYouList>(resolve => {
      n++;
      const items = n === 1 ? [item({ id: 'a', priority: 10 }), item({ id: 'b', priority: 90 })] : [item({ id: 'b', priority: 90 })];
      release = () => resolve(list(items));
    })) };
    const store = needsYouStore(reader);
    const first = store.refresh();
    expect(store.getSnapshot().status).toBe('loading');
    void store.refresh();
    void store.refresh();
    release!();
    await vi.waitFor(() => expect(reader.list).toHaveBeenCalledTimes(2));
    release!();
    await first;
    const s = store.getSnapshot();
    expect(s.status).toBe('ready');
    expect(s.status === 'ready' && s.list.items.map(i => i.id)).toEqual(['b']);
    expect(reader.list).toHaveBeenCalledTimes(2);
  });

  it('is off when the server says agent processes are off for this person', async () => {
    const store = needsYouStore({ list: () => Promise.reject({ response: { status: 404, data: { code: 'agent_processes_disabled', error: 'Agent processes are not on for you' } } }) });
    await store.refresh();
    expect(store.getSnapshot()).toEqual({ status: 'off' });
  });

  it('keeps showing the last good list when a read fails, with the error', async () => {
    let fail = false;
    const store = needsYouStore({ list: () => (fail ? Promise.reject({ response: { status: 503, data: { code: 'engine_unavailable', error: 'The process engine is unavailable; try again shortly' } } }) : Promise.resolve(list([item({ id: 'a' })]))) });
    await store.refresh();
    fail = true;
    await store.refresh();
    const s = store.getSnapshot();
    expect(s).toMatchObject({ status: 'error', message: 'The process engine is unavailable; try again shortly' });
    expect(s.status === 'error' && s.list?.items.map(i => i.id)).toEqual(['a']);
  });

  it('takes an answered item out at once, and the badge with it', async () => {
    const store = needsYouStore({ list: () => Promise.resolve(list([item({ id: 'a' }), item({ id: 'b', canAnswer: false })])) });
    await store.refresh();
    store.drop('a');
    const s = store.getSnapshot();
    expect(s.status === 'ready' && s.list).toEqual({ items: [expect.objectContaining({ id: 'b' })], count: 1, answerable: 0 });
    expect(badgeCount(s.status === 'ready' ? s.list : null)).toBe(1);
  });
});
