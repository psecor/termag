// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { PageThreadView } from '../services/api';
import { addOffered, addToBatch, setBatchError, setBatchSending, useBatchError, useBatchSending, publishBesideChat, useBesideChat, type CommentsChat, batchThread, dropFromBatch, dropSent, headingFor, offerBatch, onBatchComposer, onShowThread, showThreadInFile, parsePage, resetBatches, restageBatch, sendable, setBatchFirst, useBatch, useBatchComposer, useBatchFirst, useBatchOffer, type BatchThread } from './sendBatch';
import { batchTarget } from './sendTarget';

const row = (id: string): BatchThread => ({ id, label: `"${id}"`, who: 'Hal', body: `${id} body`, replies: 0, heading: null });
const who = { userId: 'sam', name: 'Sam' };
const thread = (id: string, o: Partial<PageThreadView> = {}): PageThreadView => ({
  id, path: 'plan.html', anchor: { v: 1, quote: { exact: `Words of ${id}` } }, author: who, body: `${id} body`,
  createdAt: '2026-12-07T12:00:00Z', canRemove: false, resolved: null, replies: [], ...o,
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const unmounts: (() => void)[] = [];
afterEach(() => { act(() => { for (const u of unmounts.splice(0)) u(); resetBatches(); }); });

/** A hook's latest value, rendered in a throwaway root. */
function renderHook<T>(hook: () => T): { result: { current: T } } {
  const result = { current: undefined as T };
  const root = createRoot(document.createElement('div'));
  function Probe() { result.current = hook(); return null; }
  act(() => root.render(<Probe />));
  unmounts.push(() => root.unmount());
  return { result };
}

describe('the batch between the panel and the composer', () => {
  it('keeps a send on its way and why one did not go by file, the line for the session it was about, gone with the batch (Bugbot, #2807)', () => {
    const sending = renderHook(() => useBatchSending('plans', 'plan.md'));
    const otherSending = renderHook(() => useBatchSending('plans', 'other.md'));
    const toA = renderHook(() => useBatchError('plans', 'plan.md', 'a'));
    const toB = renderHook(() => useBatchError('plans', 'plan.md', 'b'));
    const otherA = renderHook(() => useBatchError('plans', 'other.md', 'a'));
    act(() => setBatchSending('plans', 'plan.md', true));
    expect(sending.result.current).toBe(true);
    // Another file's composer isn't held by it (Bugbot, #2807).
    expect(otherSending.result.current).toBe(false);
    act(() => setBatchSending('plans', 'plan.md', false));
    expect(sending.result.current).toBe(false);
    act(() => addToBatch({ space: 'plans', path: 'plan.md', writerBox: null, threads: [row('x')] }));
    act(() => setBatchError('plans', 'plan.md', 'a', 'a is still working.'));
    expect(toA.result.current).toBe('a is still working.');
    expect(toB.result.current).toBeNull();
    expect(otherA.result.current).toBeNull();
    act(() => dropFromBatch('plans'));
    expect(toA.result.current).toBeNull();
    // A batch from another file of the space replaces this one, with none of its line (Devin, Bugbot, #2807).
    act(() => addToBatch({ space: 'plans', path: 'plan.md', writerBox: null, threads: [row('x')] }));
    act(() => setBatchError('plans', 'plan.md', 'a', 'a is still working.'));
    act(() => addToBatch({ space: 'plans', path: 'other.md', writerBox: null, threads: [row('y')] }));
    expect(toA.result.current).toBeNull();
    // A send from plan.md that fails after that writes no line on other.md's composer.
    act(() => setBatchError('plans', 'plan.md', 'a', "Couldn't send to a. Try again."));
    expect(otherA.result.current).toBeNull();
  });

  it('leaves out what a send took, from its own page only, keeping threads added meanwhile (Bugbot, #2807)', () => {
    const { result } = renderHook(() => useBatch('plans', 'plan.md'));
    const other = renderHook(() => useBatch('plans', 'other.md'));
    act(() => addToBatch({ space: 'plans', path: 'plan.md', writerBox: null, threads: [row('a'), row('b')] }));
    act(() => addToBatch({ space: 'plans', path: 'plan.md', writerBox: null, threads: [row('c')] }));
    act(() => dropSent('plans', 'plan.md', ['a', 'b']));
    expect(result.current?.threads.map(t => t.id)).toEqual(['c']);
    act(() => addToBatch({ space: 'plans', path: 'other.md', writerBox: null, threads: [row('c'), row('d')] }));
    act(() => dropSent('plans', 'plan.md', ['c']));
    expect(other.result.current?.threads.map(t => t.id)).toEqual(['c', 'd']);
    act(() => dropSent('plans', 'other.md', ['c', 'd']));
    expect(other.result.current).toBeNull();
  });

  it('says its threads again from the file as drawn now, telling nothing when nothing moved (Devin, #2703)', () => {
    const { result } = renderHook(() => useBatch('plans', 'plan.md'));
    act(() => addToBatch({ space: 'plans', path: 'plan.md', writerBox: null, threads: [
      { ...row('a'), heading: 'Rollout', lines: '8-8', kind: 'list item' }, row('b'),
    ] }));
    const before = result.current;
    act(() => restageBatch('plans', 'plan.md', id => (id === 'a' ? { heading: 'Rollout', lines: '8-8', kind: 'list item' } : null)));
    expect(result.current).toBe(before);
    act(() => restageBatch('plans', 'plan.md', id => (id === 'a' ? { heading: 'Rollout', lines: '9-9', kind: 'paragraph' } : null)));
    expect(result.current?.threads[0]).toMatchObject({ id: 'a', heading: 'Rollout', lines: '9-9', kind: 'paragraph' });
    // Not found now: kept as it was.
    expect(result.current?.threads[1]).toEqual(row('b'));
    // Another page's batch isn't touched.
    act(() => restageBatch('plans', 'other.md', () => ({ heading: null, lines: null, kind: null })));
    expect(result.current?.threads[0].lines).toBe('9-9');
  });

  it('adds to the batch for the same page, keeping a thread once, and replaces one for another page', () => {
    const { result } = renderHook(() => useBatch('plans', 'plan.html'));
    expect(result.current).toBeNull();
    act(() => addToBatch({ space: 'plans', path: 'plan.html', threads: [row('a'), row('b')], writerBox: 'box-1' }));
    act(() => addToBatch({ space: 'plans', path: 'plan.html', threads: [row('b'), row('c')], writerBox: null }));
    expect(result.current?.threads.map(t => t.id)).toEqual(['a', 'b', 'c']);
    expect(result.current?.writerBox).toBe('box-1');
    act(() => addToBatch({ space: 'plans', path: 'other.html', threads: [row('z')], writerBox: null }));
    expect(result.current).toBeNull();
  });

  it('drops one thread with ×, and the whole batch once the last goes or it is sent', () => {
    const { result } = renderHook(() => useBatch('plans', 'plan.html'));
    act(() => addToBatch({ space: 'plans', path: 'plan.html', threads: [row('a'), row('b')], writerBox: null }));
    act(() => dropFromBatch('plans', 'a'));
    expect(result.current?.threads.map(t => t.id)).toEqual(['b']);
    act(() => dropFromBatch('plans', 'b'));
    expect(result.current).toBeNull();
    act(() => addToBatch({ space: 'plans', path: 'plan.html', threads: [row('a'), row('b')], writerBox: null }));
    act(() => dropFromBatch('plans'));
    expect(result.current).toBeNull();
  });

  it('knows a composer is there only while one is mounted for the space', () => {
    const { result } = renderHook(() => useBatchComposer('plans'));
    expect(result.current).toBe(false);
    let off1 = () => {}, off2 = () => {};
    act(() => { off1 = onBatchComposer('plans'); off2 = onBatchComposer('plans'); });
    expect(result.current).toBe(true);
    act(() => off1());
    expect(result.current).toBe(true);
    act(() => off2());
    expect(result.current).toBe(false);
  });

  it('offers only open threads nobody has sent', () => {
    const sent = { at: '2026-12-07T12:00:00Z', by: who, to: { name: 'writer' }, state: 'working' as const };
    const threads = [thread('a'), thread('b', { resolved: { at: '', by: who } }), thread('c', { sent })];
    expect(sendable(threads).map(t => t.id)).toEqual(['a']);
    expect(batchThread(thread('a', { replies: [{ id: 'r', author: who, body: 'x', createdAt: '', canRemove: false }] }), 'Risks'))
      .toEqual({ id: 'a', label: 'Words of a', who: who.name, body: 'a body', replies: 1, heading: 'Risks' });
  });
});

describe('headingFor', () => {
  const doc = parsePage(`<body><h1>Plan</h1><p id="intro">Hi</p><section><h2 id="risks">Risks  and
    limits</h2><ul><li>One</li><li>Two</li></ul></section><h2>Rollout</h2><table><tbody><tr><td>EU</td></tr></tbody></table></body>`);

  it('reads the element itself when it is a heading, else the nearest heading before it', () => {
    expect(headingFor(doc, { v: 1, id: 'risks' })).toBe('Risks and limits');
    expect(headingFor(doc, { v: 1, id: 'intro' })).toBe('Plan');
    expect(headingFor(doc, { v: 1, path: 'section>ul>li:2' })).toBe('Risks and limits');
    expect(headingFor(doc, { v: 1, path: 'table>tbody>tr' })).toBe('Rollout');
  });

  it('finds none for an element the source lacks, a heading-less page, or no anchor', () => {
    expect(headingFor(doc, { v: 1, id: 'built-by-a-script' })).toBeNull();
    expect(headingFor(doc, { v: 1, path: 'div:3>p' })).toBeNull();
    expect(headingFor(parsePage('<body><p id="x">No headings</p></body>'), { v: 1, id: 'x' })).toBeNull();
    expect(headingFor(doc, null)).toBeNull();
    expect(headingFor(null, { v: 1, id: 'risks' })).toBeNull();
  });
});

describe('batchTarget', () => {
  const t = (projectId: string, order: number, activeAt: number | null) => ({ projectId, workstream: 'main', name: projectId, order, activeAt });
  const boxes: Record<string, string> = { p1: 'box-1', p2: 'box-2', p3: 'box-1' };
  const instanceOf = (p: string) => boxes[p] ?? null;

  it('picks the space session on the box that wrote the page, the latest active first', () => {
    expect(batchTarget([t('p1', 0, 100), t('p2', 1, 900), t('p3', 2, 500)], 'box-1', instanceOf)?.projectId).toBe('p3');
    expect(batchTarget([t('p1', 1, null), t('p3', 0, null)], 'box-1', instanceOf)?.projectId).toBe('p3');
  });

  it('has none when no box wrote it or that box has no session in the space', () => {
    expect(batchTarget([t('p1', 0, 100)], null, instanceOf)).toBeNull();
    expect(batchTarget([t('p2', 0, 100)], 'box-1', instanceOf)).toBeNull();
  });
});

describe('showThreadInFile', () => {
  it('tells each listening Comments panel which thread a card asks for, until it stops listening', () => {
    const asked: string[] = [];
    const stop = onShowThread((space, path, id) => { asked.push(`${space}:${path}#${id}`); });
    showThreadInFile('docs', 'plan.md', 't1');
    stop();
    showThreadInFile('docs', 'plan.md', 't2');
    expect(asked).toEqual(['docs:plan.md#t1']);
  });
});

describe('the offer a Comments panel makes its composer', () => {
  const offer = (path: string, ...ids: string[]) => ({ space: 'docs', path, writerBox: 'box-1', threads: ids.map(row) });
  it('shows a file\'s offer only to a composer for that file, telling nothing when it is offered again unchanged', () => {
    const panel = {};
    const here = renderHook(() => useBatchOffer('docs', 'plan.md'));
    const other = renderHook(() => useBatchOffer('docs', 'notes.md'));
    act(() => offerBatch(panel, offer('plan.md', 't1', 't2')));
    const first = here.result.current;
    expect(first?.threads.map(t => t.id)).toEqual(['t1', 't2']);
    expect(other.result.current).toBeNull();
    act(() => offerBatch(panel, offer('plan.md', 't1', 't2')));
    expect(here.result.current).toBe(first);
    act(() => offerBatch(panel, null));
    expect(here.result.current).toBeNull();
  });

  it('is a new offer when a thread on it changes, so Add N never copies a stale card (Bugbot and Devin, #2804)', () => {
    const panel = {};
    const here = renderHook(() => useBatchOffer('docs', 'plan.md'));
    act(() => offerBatch(panel, offer('plan.md', 't1')));
    act(() => offerBatch(panel, { ...offer('plan.md'), threads: [{ ...row('t1'), replies: 1, heading: 'Rollout' }] }));
    expect(here.result.current?.threads[0]).toMatchObject({ replies: 1, heading: 'Rollout' });
  });

  it('keeps one panel\'s offer when another panel of the same space, or file, changes or goes (Bugbot and Devin, #2804)', () => {
    const main = {}; const side = {}; const again = {};
    const plan = renderHook(() => useBatchOffer('docs', 'plan.md'));
    const notes = renderHook(() => useBatchOffer('docs', 'notes.md'));
    act(() => offerBatch(main, offer('plan.md', 't1')));
    act(() => offerBatch(side, offer('notes.md', 'n1')));
    expect(plan.result.current?.threads.map(t => t.id)).toEqual(['t1']);
    expect(notes.result.current?.threads.map(t => t.id)).toEqual(['n1']);
    act(() => offerBatch(side, null));
    expect(plan.result.current?.threads.map(t => t.id)).toEqual(['t1']);
    // The same file in two panels: the latest shows, and the other's stays once it goes.
    act(() => offerBatch(again, offer('plan.md', 't1', 't2')));
    expect(plan.result.current?.threads.map(t => t.id)).toEqual(['t1', 't2']);
    act(() => offerBatch(again, null));
    expect(plan.result.current?.threads.map(t => t.id)).toEqual(['t1']);
    // A panel that moves to another file takes its offer with it.
    act(() => offerBatch(main, offer('notes.md', 'n2')));
    expect(plan.result.current).toBeNull();
    expect(notes.result.current?.threads.map(t => t.id)).toEqual(['n2']);
  });

  it('puts every thread on offer in the message with Add N, and nothing for another file', () => {
    const batch = renderHook(() => useBatch('docs', 'plan.md'));
    act(() => offerBatch({}, { space: 'docs', path: 'plan.md', writerBox: 'box-1', threads: [row('t1'), row('t2')] }));
    act(() => addOffered('docs', 'notes.md'));
    expect(batch.result.current).toBeNull();
    act(() => addToBatch({ space: 'docs', path: 'plan.md', writerBox: 'box-1', threads: [row('t0')] }));
    act(() => addOffered('docs', 'plan.md'));
    expect(batch.result.current?.threads.map(t => t.id)).toEqual(['t0', 't1', 't2']);
    expect(batch.result.current?.writerBox).toBe('box-1');
  });

  it('numbers the first card from 1 until a composer says its quotes come first', () => {
    const first = renderHook(() => useBatchFirst('docs'));
    expect(first.result.current).toBe(1);
    act(() => setBatchFirst('docs', 3));
    expect(first.result.current).toBe(3);
    act(() => setBatchFirst('docs', 1));
    expect(first.result.current).toBe(1);
  });
});

describe('the chat beside a side panel, as a handle', () => {
  const chat = (name: string, running = false): CommentsChat => ({ name, running, ready: !running, send: async () => true });
  it('is there for that chat only, until it withdraws, and a later handle of its own stays when an older one withdraws', () => {
    const here = renderHook(() => useBesideChat('p1', 'main'));
    const other = renderHook(() => useBesideChat('p1', 'side'));
    const idle = chat('web');
    let stop = () => {};
    act(() => { stop = publishBesideChat('p1', 'main', idle); });
    expect(here.result.current).toBe(idle);
    expect(other.result.current).toBeNull();
    // Running now: the chat says so with a new handle, and the old one's withdrawal leaves it.
    const busy = chat('web', true);
    let stopBusy = () => {};
    act(() => { stopBusy = publishBesideChat('p1', 'main', busy); });
    act(() => stop());
    expect(here.result.current).toBe(busy);
    act(() => stopBusy());
    expect(here.result.current).toBeNull();
  });
});
