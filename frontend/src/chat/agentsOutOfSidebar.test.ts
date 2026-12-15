import { describe, expect, it } from 'vitest';
import { agentsUnder, agentsWaiting, asAgent, foldAgentsOut, withAgents, withoutKept } from './agentsOutOfSidebar';
import type { RowState, RowStateKind } from './rowState';

const row = (ws: string) => ({ key: `p|${ws}`, projectId: 'p', workstream: ws });
const link = (child: string, parent: string) => ({ projectId: 'p', workstream: child, parentProjectId: 'p', parentWorkstream: parent });
const state = (kind: RowStateKind, text: string = kind): RowState => ({ kind, text, message: null, unseen: kind === 'done' });

describe('foldAgentsOut', () => {
  it('takes the agents under a listed session out of the list, all the way down', () => {
    const rows = [row('main'), row('ask-1'), row('ask-2'), row('other')];
    const fold = foldAgentsOut(rows, [link('ask-1', 'main'), link('ask-2', 'ask-1')]);
    expect(fold.rows.map(r => r.workstream)).toEqual(['main', 'other']);
    expect(fold.agentsOf.get('p|main')?.map(r => r.workstream)).toEqual(['ask-1', 'ask-2']);
    expect(fold.agentsOf.has('p|other')).toBe(false);
  });

  it('keeps an agent whose session is not listed, and the members of a link loop', () => {
    const rows = [row('ask-1'), row('a'), row('b')];
    const fold = foldAgentsOut(rows, [link('ask-1', 'archived'), link('a', 'b'), link('b', 'a')]);
    expect(fold.rows.map(r => r.workstream)).toEqual(['ask-1', 'a', 'b']);
    expect(fold.agentsOf.size).toBe(0);
  });

  it('keeps a row keep names (open, pinned) listed, and its own agents go under it', () => {
    const rows = [row('main'), row('ask-1'), row('ask-2'), row('ask-3')];
    const fold = foldAgentsOut(rows, [link('ask-1', 'main'), link('ask-2', 'main'), link('ask-3', 'ask-2')], r => r.key === 'p|ask-2');
    expect(fold.rows.map(r => r.workstream)).toEqual(['main', 'ask-2']);
    expect(fold.agentsOf.get('p|main')?.map(r => r.workstream)).toEqual(['ask-1']);
    expect(fold.agentsOf.get('p|ask-2')?.map(r => r.workstream)).toEqual(['ask-3']);
  });

  it('hides quiet automation asks with no listed parent and keeps visible exceptions', () => {
    const rows = [
      { ...row('idle'), automationAsk: true, band: 'other' },
      { ...row('opened'), automationAsk: true, band: 'other' },
      { ...row('kept'), automationAsk: true, band: 'other', keptAsSession: true },
      { ...row('waiting'), automationAsk: true, band: 'attention' },
      { ...row('working'), automationAsk: true, band: 'running' },
      { ...row('starting'), automationAsk: true, band: 'other', heldWaiting: 1 },
      { ...row('parent'), automationAsk: true, band: 'other' },
      { ...row('nested'), band: 'attention' },
      { ...row('ordinary-orphan'), band: 'other' },
    ] as const;
    const links = [link('idle', 'missing-run'), link('opened', 'missing-run'), link('nested', 'parent')];
    const fold = foldAgentsOut(rows, links, r => r.workstream === 'opened');
    expect(fold.rows.map(r => r.workstream)).toEqual(['opened', 'kept', 'waiting', 'working', 'starting', 'parent', 'ordinary-orphan']);
    expect(fold.agentsOf.get('p|parent')?.map(r => r.workstream)).toEqual(['nested']);
  });

  it('reads a quiet automation ask by the caller\'s needs, and by agents that are not rows', () => {
    const ask = { ...row('ask'), automationAsk: true, band: 'other' as const };
    const nested = { ...row('nested'), band: 'attention' as const };
    const all = [ask, nested];
    const links = [link('nested', 'ask')];
    // The tabs view passes its open tabs as rows; the nested agent is no tab, and only `all` knows it waits.
    expect(foldAgentsOut([ask], links, () => false, all, new Set(['p|nested'])).rows.map(r => r.workstream)).toEqual(['ask']);
    expect(foldAgentsOut([ask], links, () => false, all, new Set()).rows).toEqual([]);
    // A stale `running` band isn't the caller's reading (its box is down: Not running), so the ask folds away.
    const stale = { ...row('stale'), automationAsk: true, band: 'running' as const };
    expect(foldAgentsOut([stale], [], () => false, [stale]).rows.map(r => r.workstream)).toEqual(['stale']);
    expect(foldAgentsOut([stale], [], () => false, [stale], new Set()).rows).toEqual([]);
  });

  it('puts each agent under its nearest listed ancestor (agentsUnder)', () => {
    const rows = [row('main'), row('b'), row('c')];
    const links = [link('b', 'main'), link('c', 'b')];
    // The session's tab closed, the ask's open: the ask's own ask is the ask's.
    expect([...agentsUnder(rows, links, new Set(['p|b']))].map(([k, v]) => [k, v.map(r => r.workstream)])).toEqual([['p|b', ['c']]]);
    expect(agentsUnder(rows, links, new Set(['p|main'])).get('p|main')?.map(r => r.workstream)).toEqual(['b', 'c']);
    expect(agentsUnder(rows, [link('b', 'c'), link('c', 'b')], new Set(['p|main'])).size).toBe(0);
  });

  it('changes nothing without links', () => {
    const rows = [row('main'), row('other')];
    expect(foldAgentsOut(rows, []).rows).toEqual(rows);
  });
});

describe('withAgents', () => {
  it('counts a question (unread) as waiting on you too', () => {
    expect(withAgents(state('done'), [state('unread')])).toMatchObject({ kind: 'unread', text: 'Needs you · 1 agent is waiting on you' });
    expect(withAgents(state('done'), [state('unread'), state('approval')])).toMatchObject({ kind: 'approval', text: 'Needs you · 2 agents are waiting on you' });
  });

  it("doesn't count an agent's review as one waiting on you or working", () => {
    const review = (kind: RowStateKind): RowState => ({ ...state(kind), reviewLed: true });
    expect(withAgents(state('done'), [review('unread'), review('working')])).toEqual(state('done'));
  });

  it('reads Needs you while an agent waits on you, unless the session has its own news', () => {
    expect(withAgents(state('done'), [state('approval'), state('working')])).toMatchObject({ kind: 'approval', unseen: false, text: 'Needs you · 1 agent is waiting on you' });
    expect(withAgents(state('working'), [state('approval'), state('approval')]).text).toBe('Needs you · 2 agents are waiting on you');
    for (const own of ['approval', 'error', 'unread'] as const) expect(withAgents(state(own), [state('approval')])).toEqual(state(own));
  });

  it('reads Working while an agent works and the session is at rest', () => {
    expect(withAgents(state('done'), [state('working'), state('working'), state('done')])).toMatchObject({ kind: 'working', unseen: false, text: 'Working · 2 agents' });
    expect(withAgents(state('working', 'Working · editing'), [state('working')]).text).toBe('Working · editing');
  });

  it('leaves the session as it is when its agents are at rest', () => {
    expect(withAgents(state('off'), [state('done'), state('error')])).toEqual(state('off'));
  });
});

describe('asAgent', () => {
  const review = (kind: RowStateKind): RowState => ({ ...state(kind, 'PR #3 · reviewed'), reviewLed: true });

  it("counts an agent's own work under a review that leads its words", () => {
    const working = asAgent(review('unread'), { status: 'working' });
    expect(working.kind).toBe('working');
    expect(working.reviewLed).toBeUndefined();
    expect(withAgents(state('done'), [working]).text).toBe('Working · 1 agent');
    expect(asAgent(review('unread'), { status: 'waiting', waitingReason: 'approval' }).kind).toBe('approval');
    expect(asAgent(review('unread'), { status: 'waiting', waitingReason: 'user_input' }).kind).toBe('unread');
  });

  it('leaves an idle agent with a review as its review, and any other state as it is', () => {
    expect(asAgent(review('unread'), { status: 'idle' })).toEqual(review('unread'));
    expect(asAgent(state('error'), { status: 'working' })).toEqual(state('error'));
  });

  it('counts the agents that wait on you, no review among them', () => {
    expect(agentsWaiting([state('approval'), state('unread'), review('unread'), state('working')])).toBe(2);
  });
});

describe('withoutKept (Keep as a session)', () => {
  it("drops the links to a kept agent, so the fold lists it as a session and its own agents go under it", () => {
    const rows = [row('main'), { ...row('ask-1'), keptAsSession: true }, row('ask-2'), row('ask-3')];
    const links = withoutKept([link('ask-1', 'main'), link('ask-2', 'ask-1'), link('ask-3', 'main')], rows);
    expect(links.map(l => l.workstream)).toEqual(['ask-2', 'ask-3']);
    const fold = foldAgentsOut(rows, links);
    expect(fold.rows.map(r => r.workstream)).toEqual(['main', 'ask-1']);
    expect(fold.agentsOf.get('p|main')?.map(r => r.workstream)).toEqual(['ask-3']);
    expect(fold.agentsOf.get('p|ask-1')?.map(r => r.workstream)).toEqual(['ask-2']);
  });

  it('leaves the links as they are with nothing kept', () => {
    const links = [link('ask-1', 'main')];
    expect(withoutKept(links, [row('main'), row('ask-1')])).toEqual(links);
  });
});
