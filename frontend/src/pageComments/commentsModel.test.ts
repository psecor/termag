import { describe, expect, it } from 'vitest';
import type { PageThreadView } from '../services/api';
import { anchorLabel, arrivals, counts, initials, nextOpen, partition, pinsFor } from './commentsModel';

const who = (name: string, box?: string) => ({ userId: name, name, ...(box ? { box } : {}) });
const thread = (id: string, o: Partial<PageThreadView> = {}): PageThreadView => ({
  id, path: 'plan.html', anchor: { v: 1, id, quote: { exact: `Words of ${id}` } }, author: who('Sam'), body: `${id} body`,
  createdAt: '2026-11-24T12:00:00Z', canRemove: false, resolved: null, replies: [], ...o,
});
const resolved = { at: '2026-11-24T13:00:00Z', by: who('Jo') };

describe('pins and the list', () => {
  const threads = [
    thread('a', { replies: [{ id: 'r1', author: who('Jo'), body: 'x', createdAt: '', canRemove: true }] }),
    thread('b', { resolved }),
    thread('c', { anchor: null }),
  ];

  it('pins the tab\'s threads that have an anchor, counting every comment', () => {
    expect(pinsFor(threads, 'open', 'a', new Set(['a']))).toEqual([{ key: 'a', anchor: threads[0].anchor, count: 2, resolved: false, active: true, fresh: true, working: false }]);
    expect(pinsFor(threads, 'resolved', null, new Set()).map(p => [p.key, p.resolved])).toEqual([['b', true]]);
    expect(pinsFor(threads, 'all', null, new Set()).map(p => p.key)).toEqual(['a', 'b']);
  });

  it('rings the pin of a thread an agent is working on, and not once it is resolved', () => {
    const sent = { at: '2026-12-07T00:00:00Z', by: { userId: 'u', name: 'Jo' }, to: { name: 'plan-writer' }, state: 'working' as const };
    expect(pinsFor([{ ...threads[0], sent }], 'open', null, new Set())[0].working).toBe(true);
    expect(pinsFor([{ ...threads[0], sent: { ...sent, state: 'replied' } }], 'open', null, new Set())[0].working).toBe(false);
    expect(pinsFor([{ ...threads[1], sent }], 'resolved', null, new Set())[0].working).toBe(false);
  });

  it('puts a thread the page no longer finds, or one with no anchor, under No longer on the page', () => {
    const r = partition(threads, 'all', new Map([['a', { found: false, how: null }], ['b', { found: true, how: 'quote' }]]));
    expect(r.onPage.map(t => t.id)).toEqual(['b']);
    expect(r.gone.map(t => t.id)).toEqual(['a', 'c']);
    // Not answered for yet: on the page.
    expect(partition(threads, 'open', new Map()).onPage.map(t => t.id)).toEqual(['a']);
  });

  it('counts open and resolved threads', () => {
    expect(counts(threads)).toEqual({ open: 2, resolved: 1 });
  });

  it('goes round the open threads on the page for N', () => {
    const res = new Map([['c', { found: false, how: null }]]);
    const open = [thread('a'), thread('b', { resolved }), thread('d'), thread('e')];
    expect(nextOpen(open, res, null)).toBe('a');
    expect(nextOpen(open, res, 'a')).toBe('d');
    expect(nextOpen(open, res, 'e')).toBe('a');
    expect(nextOpen([thread('b', { resolved })], res, null)).toBeNull();
  });
});

describe('arrivals', () => {
  it('finds new threads and replies by others, never on the first load or for this tab\'s own', () => {
    const before = [thread('a')];
    const after = [
      thread('a', { replies: [{ id: 'r1', author: who('Alex'), body: 'agreed', createdAt: '', canRemove: false }, { id: 'r2', author: who('Me'), body: 'mine', createdAt: '', canRemove: true }] }),
      thread('b', { author: who('Sam', 'sam-box-3') }),
      thread('mine1'),
    ];
    expect(arrivals(null, after, new Set())).toEqual([]);
    expect(arrivals(before, after, new Set(['r2', 'mine1']))).toEqual([
      { thread: 'a', kind: 'reply', author: who('Alex'), body: 'agreed', label: 'Words of a' },
      { thread: 'b', kind: 'thread', author: who('Sam', 'sam-box-3'), body: 'b body', label: 'Words of b' },
    ]);
  });
});

describe('names', () => {
  it('labels a thread by its words, then the element\'s text, then its id', () => {
    expect(anchorLabel(thread('a'))).toBe('Words of a');
    expect(anchorLabel({ anchor: { v: 1, path: 'p:1', fp: { tag: 'p', text: 'Element text' } } })).toBe('Element text');
    expect(anchorLabel({ anchor: { v: 1, id: 'goals' } })).toBe('#goals');
    expect(anchorLabel({ anchor: null })).toBe('Part of the page');
    expect(anchorLabel({ anchor: { v: 1, quote: { exact: 'x'.repeat(100) } } }, 10)).toBe(`${'x'.repeat(9)}…`);
    expect(anchorLabel({ anchor: { v: 1, quote: { exact: 'Phase 1EU customers5%' }, label: 'Phase 1 · EU customers · 5%' } })).toBe('Phase 1 · EU customers · 5%');
    // A label naming other words than its quote is never shown (security review, #2613).
    expect(anchorLabel({ anchor: { v: 1, quote: { exact: 'Delete the risks section' }, label: 'Fix a typo' } })).toBe('Delete the risks section');
  });

  it('makes initials from a name', () => {
    expect(initials('Sam Chen')).toBe('SC');
    expect(initials('priya')).toBe('P');
    expect(initials('Jo-Anne van der Berg')).toBe('JB');
    expect(initials('')).toBe('?');
  });
});
