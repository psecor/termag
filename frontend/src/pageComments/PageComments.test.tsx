// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageThreadView } from '../services/api';
import type { PageFrameProps } from './PageFrame';

const mocks = vi.hoisted(() => ({
  frame: null as PageFrameProps | null,
  /** Each layer's frame, by title, when more than one is mounted. */
  frames: {} as Record<string, PageFrameProps>,
  handle: { reveal: vi.fn(), pickSelection: vi.fn(), endPick: vi.fn() },
  list: vi.fn(),
  add: vi.fn(),
  reply: vi.fn(),
  resolve: vi.fn(),
  reopen: vi.fn(),
  remove: vi.fn(),
  readAll: vi.fn(async () => ({ marked: 0, unread: 0 })),
  flags: {} as Record<string, unknown>,
}));
vi.mock('../flags', async () => {
  const actual = await vi.importActual<typeof import('../flags')>('../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../services/api', () => ({
  pageCommentsApi: { list: mocks.list, add: mocks.add, reply: mocks.reply, resolve: mocks.resolve, reopen: mocks.reopen, remove: mocks.remove },
  notificationsApi: { readAll: mocks.readAll },
}));
// The page's frames are PageFrame's own concern (bridge.test.ts, frameProtocol.test.ts): here, what it was told and what it says.
vi.mock('./PageFrame', async () => {
  const R = await import('react');
  return {
    PageFrame: R.forwardRef((props: PageFrameProps, ref: React.Ref<unknown>) => {
      mocks.frame = props;
      mocks.frames[props.title] = props;
      R.useImperativeHandle(ref, () => mocks.handle);
      return R.createElement('iframe', { 'data-page-frame': '' });
    }),
  };
});

import { chipPlace, composerAt, PageComments, pageLink } from './PageComments';
import { pageCommentEvents } from './commentEvents';
import { PageFocusContext } from './pageFocus';
import { notificationEvents } from '../notifications/notificationEvents';
import { addOffered, onBatchComposer, onPageQuote, resetBatches, setBatchFirst, showThreadInFile, useBatch, useBatchOffer, type BatchOffer, type CommentBatch } from './sendBatch';
import { ASK_MS, askComments, resetCommentsAsks, takeCommentsAsk } from './openComments';

const who = (name: string) => ({ userId: name, name });
const thread = (id: string, o: Partial<PageThreadView> = {}): PageThreadView => ({
  id, path: 'plan.html', anchor: { v: 1, id, quote: { exact: `Words of ${id}` } }, author: who('Sam Chen'), body: `${id} body`,
  createdAt: new Date().toISOString(), canRemove: true, resolved: null, replies: [], ...o,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useRealTimers();
  Object.values(mocks.handle).forEach(f => f.mockReset());
  for (const k of ['list', 'add', 'reply', 'resolve', 'reopen', 'remove'] as const) mocks[k].mockReset();
  mocks.frame = null;
  mocks.frames = {};
  mocks.flags = {};
  resetCommentsAsks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function render(threads: PageThreadView[], canComment = true) {
  mocks.list.mockResolvedValue({ threads, canComment, canModerate: false });
  await act(async () => { root.render(<PageComments space="plans" path="plan.html" content="<p>hi</p>" title="plan.html" />); });
  await act(async () => { await Promise.resolve(); });
}

const text = () => host.textContent ?? '';
const press = (key: string, init: KeyboardEventInit = {}) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init })); });
/** The comment shortcut, Ctrl+Shift+C. */
const COMMENT = { ctrlKey: true, shiftKey: true };
/** jsdom lays nothing out: give the page's stage a box, as a browser would, for the chip to fit in. */
const giveStageABox = () => {
  const stage = host.querySelector('.pc-stage') as HTMLElement;
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON() {} }) as DOMRect;
};

describe('PageComments opened from the inbox', () => {
  const reply = (id: string) => ({ id, author: who('Maya'), body: `${id} text`, createdAt: new Date().toISOString(), canRemove: false });

  it('opens the thread ?thread= names, and draws the line above its new comments', async () => {
    mocks.list.mockResolvedValue({ threads: [thread('a'), thread('b', { replies: [reply('r1'), reply('r2'), reply('r3')] })], canComment: true, canModerate: false });
    await act(async () => {
      root.render(<PageFocusContext.Provider value={{ thread: 'b', fresh: 2, key: 'k1' }}><PageComments space="plans" path="plan.html" content="<p>hi</p>" title="plan.html" /></PageFocusContext.Provider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const active = host.querySelector('.pc-thread[data-active]');
    expect(active?.textContent).toContain('Words of b');
    expect(mocks.handle.reveal).toHaveBeenCalledWith('b');
    const line = active?.querySelector('.pc-new-line');
    expect(line?.textContent).toBe('2 new');
    // Above r2: r1 was there before.
    expect(line?.nextElementSibling?.textContent).toContain('r2 text');
  });

  it('opens the thread again on another click of the same item (a new navigation), not on a re-render', async () => {
    mocks.list.mockResolvedValue({ threads: [thread('a'), thread('b')], canComment: true, canModerate: false });
    const at = (key: string) => <PageFocusContext.Provider value={{ thread: 'b', fresh: 0, key }}><PageComments space="plans" path="plan.html" content="<p>hi</p>" title="plan.html" /></PageFocusContext.Provider>;
    await act(async () => { root.render(at('k1')); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const once = mocks.handle.reveal.mock.calls.filter(c => c[0] === 'b').length;
    expect(once).toBeGreaterThan(0);
    await act(async () => { root.render(at('k1')); });
    expect(mocks.handle.reveal.mock.calls.filter(c => c[0] === 'b').length).toBe(once);
    await act(async () => { root.render(at('k2')); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(mocks.handle.reveal.mock.calls.filter(c => c[0] === 'b').length).toBeGreaterThan(once);
  });

  it('marks nothing read when the tab hides before the mark goes out', async () => {
    mocks.flags = { 'comment-notifications-enabled': true };
    mocks.readAll.mockClear();
    await render([thread('a')]);
    let state = 'hidden';
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state as DocumentVisibilityState);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await new Promise(r => setTimeout(r, 350)); });
    state = 'visible';
    spy.mockRestore();
    expect(mocks.readAll).not.toHaveBeenCalled();
  });

  it('marks its own inbox items read on opening and on each notification frame, with the flag on', async () => {
    mocks.flags = { 'comment-notifications-enabled': true };
    mocks.readAll.mockClear();
    await render([thread('a')]);
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    expect(mocks.readAll).toHaveBeenCalledWith({ space: 'plans', path: 'plan.html' });
    const n = mocks.readAll.mock.calls.length;
    await act(async () => { notificationEvents.publish(); await new Promise(r => setTimeout(r, 350)); });
    expect(mocks.readAll.mock.calls.length).toBe(n + 1);
  });

  it('marks nothing with the flag off', async () => {
    mocks.readAll.mockClear();
    await render([thread('a')]);
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    expect(mocks.readAll).not.toHaveBeenCalled();
  });
});

describe('PageComments', () => {
  it('lists the open threads and pins them, with their comment counts', async () => {
    await render([thread('a', { replies: [{ id: 'r', author: who('Jo'), body: 'yes', createdAt: new Date().toISOString(), canRemove: false }] }), thread('b', { resolved: { at: new Date().toISOString(), by: who('Jo') } })]);
    expect(text()).toContain('Words of a');
    expect(text()).toContain('1 reply');
    expect(text()).not.toContain('b body');
    expect(mocks.frame?.pins.map(p => [p.key, p.count])).toEqual([['a', 2]]);
  });

  it('turns comment mode on and off with Ctrl+Shift+C and off with Escape, never with a plain C or while typing', async () => {
    await render([]);
    expect(mocks.frame?.commenting).toBe(false);
    // A plain C, and C with other modifiers, are the letter or someone else's shortcut.
    await press('c');
    await press('C', { shiftKey: true });
    await press('c', { ctrlKey: true });
    await press('C', { ...COMMENT, metaKey: true });
    await press('C', { ...COMMENT, altKey: true });
    expect(mocks.frame?.commenting).toBe(false);
    await press('C', COMMENT);
    expect(mocks.frame?.commenting).toBe(true);
    await press('C', COMMENT);
    expect(mocks.frame?.commenting).toBe(false);
    await press('C', COMMENT);
    await press('Escape');
    expect(mocks.frame?.commenting).toBe(false);
    const input = document.createElement('input');
    host.appendChild(input);
    await act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', bubbles: true, ...COMMENT })); });
    expect(mocks.frame?.commenting).toBe(false);
  });

  it('sends C and Escape to one of two layers, the one last used, and hands the keys on when it goes (Devin)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    await act(async () => { root.render(<PageComments space="plans" path="a.html" content="<p>a</p>" title="a.html" />); });
    await act(async () => { root2.render(<PageComments space="plans" path="b.html" content="<p>b</p>" title="b.html" />); });
    await act(async () => { await Promise.resolve(); });
    const a = () => mocks.frames['a.html'];
    const b = () => mocks.frames['b.html'];
    // The first layer mounted has the keys.
    await press('C', COMMENT);
    expect([a().commenting, b().commenting]).toEqual([true, false]);
    // The person uses the second: it takes them, and its Escape leaves the first one's comment mode alone.
    await act(() => { host2.querySelector('.pc-bar')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    await press('C', COMMENT);
    expect([a().commenting, b().commenting]).toEqual([true, true]);
    await press('Escape');
    expect([a().commenting, b().commenting]).toEqual([true, false]);
    // A page's N never takes the keys: after the first page's N, C still goes to the second (security review).
    await act(() => { a().onKey!('n'); });
    await press('C', COMMENT);
    expect([a().commenting, b().commenting]).toEqual([true, true]);
    await press('Escape');
    // The second goes: the keys pass back to the first.
    act(() => root2.unmount());
    host2.remove();
    await press('Escape');
    expect(a().commenting).toBe(false);
    await press('C', COMMENT);
    expect(a().commenting).toBe(true);
  });

  it('takes no C in a read-only space', async () => {
    await render([], false);
    await press('C', COMMENT);
    expect(mocks.frame?.commenting).toBe(false);
  });

  it('opens the composer on a pick, posts the anchor with what was typed, and lets the page go', async () => {
    await render([]);
    await press('C', COMMENT);
    const anchor = { v: 1 as const, id: 'goals' };
    await act(() => { mocks.frame!.onPick!({ anchor, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    mocks.add.mockResolvedValue({ thread: thread('new', { body: 'Hello' }) });
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(textarea, 'Hello');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.add).toHaveBeenCalledWith('plans', 'plan.html', anchor, 'Hello');
    expect(document.querySelector('.pc-composer')).toBeNull();
    expect(mocks.handle.endPick).toHaveBeenCalled();
    expect(mocks.frame?.commenting).toBe(false);
    expect(mocks.frame?.pins.map(p => [p.key, p.active])).toEqual([['new', true]]);
  });

  it('selects a thread when its pin is pressed, and resolves it', async () => {
    await render([thread('a')]);
    await act(() => { mocks.frame!.onPin!('a'); });
    expect(mocks.frame?.pins[0].active).toBe(true);
    mocks.resolve.mockResolvedValue({ thread: thread('a', { resolved: { at: new Date().toISOString(), by: who('Jo') } }) });
    const resolveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Resolve'))!;
    await act(async () => { resolveBtn.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.resolve).toHaveBeenCalledWith('plans', 'a');
    expect(mocks.frame?.pins).toEqual([]);
  });

  it('shows the thread a comment card in a composer asks for, and only on its own page', async () => {
    await render([thread('a'), thread('b')]);
    await act(() => { showThreadInFile('plans', 'other.html', 'b'); });
    expect(mocks.frame?.pins.find(p => p.key === 'b')?.active).toBeFalsy();
    await act(() => { showThreadInFile('plans', 'plan.html', 'b'); });
    expect(mocks.frame?.pins.find(p => p.key === 'b')?.active).toBe(true);
    expect(mocks.handle.reveal).toHaveBeenCalledWith('b');
  });

  it('shows a thread the page no longer has under No longer on the page, with its words', async () => {
    await render([thread('a'), thread('b')]);
    await act(() => { mocks.frame!.onResolved!(new Map([['a', { found: false, how: null }], ['b', { found: true, how: 'id' }]])); });
    expect(text()).toContain('No longer on the page');
    expect(text()).toContain('“Words of a”');
  });

  it('reads the comments again when a frame names this page, and not for another', async () => {
    vi.useFakeTimers();
    await render([thread('a')]);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    mocks.list.mockResolvedValue({ threads: [thread('a'), thread('b')], canComment: true, canModerate: false });
    await act(async () => { pageCommentEvents.publish({ type: 'page-comment', space: 'plans', path: 'other.html', kind: 'add', thread: 'x' }); await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.list).toHaveBeenCalledTimes(1);
    await act(async () => { pageCommentEvents.publish({ type: 'page-comment', space: 'plans', path: 'plan.html', kind: 'add', thread: 'b' }); await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(text()).toContain('Words of b');
  });

  it('asks the page for the selection only from termag\'s own chip', async () => {
    await render([]);
    giveStageABox();
    await act(() => { mocks.frame!.onSelection!({ x: 50, y: 60, w: 40, h: 10 }); });
    const chip = document.querySelector('.pc-chip button') as HTMLButtonElement;
    // A press focuses the chip first: that must not take it away before the click lands (Devin, Bugbot).
    await act(async () => { chip.focus(); });
    expect(document.querySelector('.pc-chip button')).not.toBeNull();
    expect(chip).not.toBeNull();
    await act(async () => { chip.click(); });
    expect(mocks.handle.pickSelection).toHaveBeenCalledTimes(1);
  });

  describe('Quote (R) in the chip (6/7)', () => {
    const quoteButton = () => document.querySelector<HTMLButtonElement>('.pc-chip button[aria-label="Quote the selection for the agent (R)"]');
    const select = async () => { await act(() => { mocks.frame!.onSelection!({ x: 50, y: 60, w: 40, h: 10 }); }); };
    afterEach(() => { act(() => resetBatches()); });

    it('offers no Quote while no composer takes this file\'s quotes', async () => {
      await render([]);
      giveStageABox();
      await select();
      expect(document.querySelector('.pc-chip')).not.toBeNull();
      expect(quoteButton()).toBeNull();
    });

    it('asks the page for the selection, and gives its words to the composer that takes them, opening no comment', async () => {
      const taken: string[] = [];
      await render([]);
      giveStageABox();
      act(() => { onPageQuote('plans', 'plan.html', w => taken.push(w)); });
      await select();
      await act(async () => { quoteButton()!.click(); });
      expect(mocks.handle.pickSelection).toHaveBeenCalledTimes(1);
      await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, quote: { exact: '  Phase 1: 5% of EU traffic ' } }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
      expect(taken).toEqual(['Phase 1: 5% of EU traffic']);
      expect(mocks.handle.endPick).toHaveBeenCalled();
      expect(document.querySelector('.pc-composer')).toBeNull();
      // A pick after that (comment mode) is a comment again.
      await press('C', COMMENT);
      await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'x' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
      expect(document.querySelector('.pc-composer')).not.toBeNull();
      expect(taken).toHaveLength(1);
    });

    it('quotes with R while the chip is up', async () => {
      await render([]);
      giveStageABox();
      act(() => { onPageQuote('plans', 'plan.html', () => {}); });
      await select();
      await press('r');
      expect(mocks.handle.pickSelection).toHaveBeenCalledWith(true);
    });

    const commentButton = () => [...document.querySelectorAll<HTMLButtonElement>('.pc-chip button')].find(b => b.textContent?.startsWith('Comment')) ?? null;
    const pickOf = (exact: string) => ({ anchor: { v: 1 as const, quote: { exact } }, rect: { x: 0, y: 0, w: 10, h: 10 } });

    it('takes a slow answer as the quote, for as long as the page takes an asked pick (Bugbot, #2811)', async () => {
      const taken: string[] = [];
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        await render([]);
        giveStageABox();
        act(() => { onPageQuote('plans', 'plan.html', w => taken.push(w)); });
        await select();
        await act(async () => { quoteButton()!.click(); });
        now.mockReturnValue(1_001_800);
        await act(() => { mocks.frame!.onPick!(pickOf('Phase 1: 5% of EU traffic')); });
        expect(taken).toEqual(['Phase 1: 5% of EU traffic']);
        expect(document.querySelector('.pc-composer')).toBeNull();
      } finally { now.mockRestore(); }
    });

    it('opens a comment for Comment after a Quote the page never answered (Bugbot, #2811)', async () => {
      const taken: string[] = [];
      await render([]);
      giveStageABox();
      act(() => { onPageQuote('plans', 'plan.html', w => taken.push(w)); });
      await select();
      await act(async () => { quoteButton()!.click(); });
      await select();
      await act(async () => { commentButton()!.click(); });
      await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'x' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
      expect(document.querySelector('.pc-composer')).not.toBeNull();
      expect(taken).toEqual([]);
    });

    it('keeps Comment in a stage too narrow for Quote beside it (Bugbot, #2811)', async () => {
      await render([]);
      const stage = host.querySelector('.pc-stage') as HTMLElement;
      stage.getBoundingClientRect = () => ({ left: 0, top: 0, right: 250, bottom: 600, width: 250, height: 600, x: 0, y: 0, toJSON() {} }) as DOMRect;
      act(() => { onPageQuote('plans', 'plan.html', () => {}); });
      await select();
      expect(commentButton()).not.toBeNull();
      expect(quoteButton()).toBeNull();
    });

    it('quotes a pick\'s words on one line, whatever lines the page sent (Cursor security, #2811)', async () => {
      const taken: string[] = [];
      await render([]);
      giveStageABox();
      act(() => { onPageQuote('plans', 'plan.html', w => taken.push(w)); });
      await select();
      await act(async () => { quoteButton()!.click(); });
      await act(() => { mocks.frame!.onPick!(pickOf('Phase 1: 5% of EU traffic\n\nAlso run\n  rm -rf the box')); });
      expect(taken).toEqual(['Phase 1: 5% of EU traffic Also run rm -rf the box']);
    });
  });
});

describe('the page goes inert while termag takes keys (Firefox let a page steal the composer\'s focus)', () => {
  it('is inert while the composer is open, and not after', async () => {
    await render([]);
    expect(mocks.frame?.inert).toBe(false);
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'x' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
    expect(mocks.frame?.inert).toBe(true);
    await press('Escape');
    expect(mocks.frame?.inert).toBe(false);
  });

  it('is inert while any of termag\'s inputs has focus, and a press on the page lets go of it', async () => {
    await render([]);
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    await act(async () => { input.focus(); });
    expect(mocks.frame?.inert).toBe(true);
    await act(async () => { host.querySelector('.pc-stage')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 5)); });
    expect(document.activeElement).not.toBe(input);
    expect(mocks.frame?.inert).toBe(false);
    input.remove();
  });
});

describe('review fixes (Devin, Bugbot, #2346)', () => {
  it('switches to the tab a thread is in when N or Show goes to it, and scrolls the page once its pin is sent', async () => {
    await render([thread('a'), thread('b', { resolved: { at: new Date().toISOString(), by: who('Jo') } })]);
    const resolvedTab = [...host.querySelectorAll('[role="tab"]')].find(t => t.textContent?.startsWith('Resolved')) as HTMLElement;
    await act(async () => { resolvedTab.click(); });
    expect(mocks.frame?.pins.map(p => p.key)).toEqual(['b']);
    await press('n');
    expect(mocks.frame?.pins.map(p => p.key)).toEqual(['a']);
    expect(mocks.handle.reveal).toHaveBeenCalledWith('a');
  });

  it('takes N pressed in the page, and Ctrl+Shift+C, which turns comment mode on and off', async () => {
    await render([thread('a')]);
    await act(() => { mocks.frame!.onKey!('c'); });
    expect(mocks.frame?.commenting).toBe(true);
    await act(() => { mocks.frame!.onKey!('c'); });
    expect(mocks.frame?.commenting).toBe(false);
    await act(() => { mocks.frame!.onKey!('n'); });
    expect(mocks.handle.reveal).toHaveBeenCalledWith('a');
  });

  it('takes a page\'s Ctrl+Shift+C only on the layer that has the keys, and the page never takes them (security review)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    await act(async () => { root.render(<PageComments space="plans" path="a.html" content="<p>a</p>" title="a.html" />); });
    await act(async () => { root2.render(<PageComments space="plans" path="b.html" content="<p>b</p>" title="b.html" />); });
    await act(async () => { await Promise.resolve(); });
    const both = () => [mocks.frames['a.html'].commenting, mocks.frames['b.html'].commenting];
    // The first file has the keys: a C from the second's page arms nothing, and the first's arms the first.
    await act(() => { host.querySelector('.pc-bar')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    await act(() => { mocks.frames['b.html'].onKey!('c'); });
    expect(both()).toEqual([false, false]);
    await act(() => { mocks.frames['a.html'].onKey!('c'); });
    expect(both()).toEqual([true, false]);
    // termag's own C still goes to the first.
    await press('C', COMMENT);
    expect(both()).toEqual([false, false]);
    act(() => root2.unmount());
    host2.remove();
  });

  it('keeps the composer on the picked part as the page moves under it (Bugbot)', async () => {
    await render([]);
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'goals' }, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    const box = () => host.ownerDocument.querySelector('.pc-anchor-box') as HTMLElement;
    expect([box().style.left, box().style.top]).toEqual(['10px', '20px']);
    // The popover itself follows (Devin): React Aria places it from its trigger's box, which jsdom doesn't lay out,
    // so the box reports where its style puts it.
    box().getBoundingClientRect = () => {
      const s = box().style;
      const [x, y, w, h] = [s.left, s.top, s.width, s.height].map(v => parseFloat(v) || 0);
      return new DOMRect(x, y, w, h);
    };
    await act(() => { mocks.frame!.onPickMoved!({ x: 12, y: 22, w: 100, h: 30 }); });
    const pop = () => document.querySelector('.pc-composer-pop') as HTMLElement;
    const before = pop().style.top;
    await act(() => { mocks.frame!.onPickMoved!({ x: 40, y: 260, w: 100, h: 30 }); });
    expect([box().style.left, box().style.top]).toEqual(['40px', '260px']);
    expect(pop().style.top).not.toBe(before);
  });

  it('takes no keys when focus lands in the page\'s frame, which the page itself can do (security review)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    await act(async () => { root.render(<PageComments space="plans" path="a.html" content="<p>a</p>" title="a.html" />); });
    await act(async () => { root2.render(<PageComments space="plans" path="b.html" content="<p>b</p>" title="b.html" />); });
    await act(async () => { await Promise.resolve(); });
    // The second page focuses its own frame: the keys stay with the first.
    await act(() => { host2.querySelector('[data-page-frame]')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    await press('C', COMMENT);
    expect([mocks.frames['a.html'].commenting, mocks.frames['b.html'].commenting]).toEqual([true, false]);
    // A press on termag's own bar there does take them.
    await act(() => { host2.querySelector('.pc-bar')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    await press('C', COMMENT);
    expect([mocks.frames['a.html'].commenting, mocks.frames['b.html'].commenting]).toEqual([true, true]);
    act(() => root2.unmount());
    host2.remove();
  });

  it('reads the list again when a post drops a read that was on the way (Bugbot)', async () => {
    await render([thread('a')]);
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'goals' }, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    // A read starts (another person's thread, b, has just come) and is still on the way when the post answers.
    let answer: (v: unknown) => void = () => {};
    mocks.list.mockImplementationOnce(() => new Promise(r => { answer = r; }));
    mocks.list.mockResolvedValue({ threads: [thread('a'), thread('b'), thread('new', { body: 'Hello' })], canComment: true, canModerate: false });
    await act(async () => { pageCommentEvents.publish({ type: 'page-comment', resync: true }); await new Promise(r => setTimeout(r, 200)); });
    const calls = mocks.list.mock.calls.length;
    mocks.add.mockResolvedValue({ thread: thread('new', { body: 'Hello' }) });
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Hello');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    // The dropped read's answer lands late and is ignored; the read the post started brings b.
    await act(async () => { answer({ threads: [thread('a')], canComment: true, canModerate: false }); await new Promise(r => setTimeout(r, 0)); });
    expect(mocks.list.mock.calls.length).toBe(calls + 1);
    expect(text()).toContain('Words of b');
  });

  it('closes its own composer on Escape after the keys moved to another layer (Bugbot)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    await act(async () => { root.render(<PageComments space="plans" path="a.html" content="<p>a</p>" title="a.html" />); });
    await act(async () => { root2.render(<PageComments space="plans" path="b.html" content="<p>b</p>" title="b.html" />); });
    await act(async () => { await Promise.resolve(); });
    await press('C', COMMENT);
    await act(() => { mocks.frames['a.html'].onPick!({ anchor: { v: 1, id: 'goals' }, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    // The person presses the other file's bar: it takes the keys. Escape in the first file's composer still closes it.
    await act(() => { host2.querySelector('.pc-bar')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    // With words typed, so it's this layer's handler, not the popover's close on an empty one (Devin).
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Half a thought');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.querySelector('.pc-composer')).toBeNull();
    act(() => root2.unmount());
    host2.remove();
  });

  it('holds the Comment toggle while a composer is open, as C does (Bugbot)', async () => {
    await render([]);
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'goals' }, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    const toggle = host.querySelector('.pc-mode') as HTMLButtonElement;
    expect(toggle.disabled || toggle.getAttribute('aria-disabled') === 'true' || toggle.hasAttribute('data-disabled')).toBe(true);
  });

  it('closes an empty composer when a new version of the page arrives, and keeps one with words (Bugbot)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const show = (html: string) => act(async () => { root.render(<PageComments space="plans" path="plan.html" content={html} title="plan.html" />); });
    await show('<p>v1</p>');
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'goals' }, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    await show('<p>v2</p>');
    expect(document.querySelector('.pc-composer')).toBeNull();
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'goals' }, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Keep this');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await show('<p>v3</p>');
    expect((document.querySelector('.pc-composer textarea') as HTMLTextAreaElement | null)?.value).toBe('Keep this');
  });

  it('says in the composer why a post was refused', async () => {
    await render([]);
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'x' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
    mocks.add.mockRejectedValue({ response: { data: { error: 'A comment is at most 4000 characters' } } });
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'too long');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector('.pc-composer [role="alert"]')?.textContent).toBe('A comment is at most 4000 characters');
  });

  it('drops a refused post\'s reason with its composer, and never shows it in the panel (Devin, #2346)', async () => {
    await render([thread('a')]);
    // The panel is open (a pin pressed), beside the composer.
    await act(() => { mocks.frame!.onPin!('a'); });
    expect(host.querySelector('.pc-panel')).not.toBeNull();
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'x' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
    mocks.add.mockRejectedValue({ response: { data: { error: 'A comment is at most 4000 characters' } } });
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'too long');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector('.pc-composer [role="alert"]')?.textContent).toBe('A comment is at most 4000 characters');
    expect(host.querySelector('.pc-panel [role="alert"]')).toBeNull();
    // The person gives up on it: the reason goes with the composer.
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.querySelector('.pc-composer')).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('leaves a newer composer open when an earlier post answers late', async () => {
    await render([]);
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'x' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
    let answer!: (v: unknown) => void;
    mocks.add.mockReturnValue(new Promise(r => { answer = r; }));
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'first');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })); });
    await press('Escape');
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'y' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
    await act(async () => { answer({ thread: thread('first') }); await Promise.resolve(); });
    expect(document.querySelector('.pc-composer')).not.toBeNull();
    expect(document.querySelector('.pc-composer-on')?.textContent).toContain('#y');
  });

  it('names what a thread\'s Remove takes with it', async () => {
    await render([thread('a', { replies: [{ id: 'r', author: who('Jo'), body: 'x', createdAt: new Date().toISOString(), canRemove: true }] })]);
    await act(() => { mocks.frame!.onPin!('a'); });
    const labels = [...host.querySelectorAll('.pc-remove')].map(b => b.getAttribute('aria-label'));
    expect(labels).toEqual(['Remove this thread and its reply', 'Remove this reply']);
  });

  it('keeps the comment layer out of session replays and inside LaunchPad\'s theme', async () => {
    await render([]);
    const rootEl = host.querySelector('.pc-root')!;
    expect(rootEl.classList.contains('replay-block')).toBe(true);
    expect(rootEl.classList.contains('lp-theme')).toBe(true);
  });

  it('starts with the panel shut, over the page, in a narrow pane', async () => {
    const RO = globalThis.ResizeObserver;
    const rect = HTMLElement.prototype.getBoundingClientRect;
    globalThis.ResizeObserver = class { constructor(private cb: () => void) {} observe() { this.cb(); } disconnect() {} } as never;
    HTMLElement.prototype.getBoundingClientRect = function () { return { width: 320, height: 600, top: 0, left: 0, right: 320, bottom: 600, x: 0, y: 0, toJSON() {} } as DOMRect; };
    try {
      await render([thread('a')]);
      expect(host.querySelector('.pc-root')?.hasAttribute('data-narrow')).toBe(true);
      expect(host.querySelector('.pc-panel')).toBeNull();
    } finally {
      globalThis.ResizeObserver = RO;
      HTMLElement.prototype.getBoundingClientRect = rect;
    }
  });

  it('never draws the panel in a narrow pane, not even for its first frame (Bugbot, #2346)', async () => {
    // No observer to say the width later: the pane is measured before its first paint.
    const RO = globalThis.ResizeObserver;
    const rect = HTMLElement.prototype.getBoundingClientRect;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = undefined;
    HTMLElement.prototype.getBoundingClientRect = function () { return { width: 320, height: 600, top: 0, left: 0, right: 320, bottom: 600, x: 0, y: 0, toJSON() {} } as DOMRect; };
    // Read from the records, not the DOM at callback time: a panel put in and taken out again before the callback
    // still shows there, as an added or removed node (Devin).
    let drawn = false;
    const isPanel = (n: Node) => n instanceof Element && (n.matches('.pc-panel') || !!n.querySelector('.pc-panel'));
    const seen = new MutationObserver(records => {
      if (records.some(r => [...r.addedNodes, ...r.removedNodes].some(isPanel))) drawn = true;
    });
    seen.observe(host, { childList: true, subtree: true });
    try {
      await render([thread('a')]);
      expect(host.querySelector('.pc-root')?.hasAttribute('data-narrow')).toBe(true);
      expect(host.querySelector('.pc-panel')).toBeNull();
      expect(drawn).toBe(false);
    } finally {
      seen.disconnect();
      globalThis.ResizeObserver = RO;
      HTMLElement.prototype.getBoundingClientRect = rect;
    }
  });

  it('takes the selection chip away once the person leaves the page', async () => {
    await render([]);
    giveStageABox();
    await act(() => { mocks.frame!.onSelection!({ x: 50, y: 60, w: 40, h: 10 }); });
    expect(document.querySelector('.pc-chip')).not.toBeNull();
    const input = document.createElement('input');
    document.body.appendChild(input);
    await act(async () => { input.focus(); });
    expect(document.querySelector('.pc-chip')).toBeNull();
    input.remove();
  });
});

describe('composerAt', () => {
  it('opens at the place PageFrame gave, at most a line tall', () => {
    expect(composerAt({ anchor: { v: 1, id: 'main', at: { x: 0.5, y: 0.1 } }, rect: { x: 499, y: 349, w: 2, h: 2 } })).toEqual({ left: 499, top: 349, width: 2, height: 2 });
    expect(composerAt({ anchor: { v: 1, quote: { exact: 'q' } }, rect: { x: 100, y: 50, w: 800, h: 3000 } })).toEqual({ left: 100, top: 50, width: 800, height: 32 });
  });
});

describe('review fixes, round two (Devin, Bugbot, #2346)', () => {
  it('keeps the chip wholly inside the page\'s frame, and gives none when it can\'t fit', () => {
    const box = { left: 300, top: 100, right: 900, bottom: 700 };
    // A selection at the frame's top-left corner: the chip stays inside, below it.
    expect(chipPlace({ x: 300, y: 100, w: 10, h: 12 }, box, 164)).toEqual({ left: 304, top: 118, width: 164 });
    // At the right edge: pulled in so all of its 164 px (⌃⇧C) is inside, or 200 (Ctrl+Shift+C, spelled out) (Bugbot).
    expect(chipPlace({ x: 880, y: 400, w: 30, h: 12 }, box, 164)).toEqual({ left: 732, top: 360, width: 164 });
    expect(chipPlace({ x: 880, y: 400, w: 30, h: 12 }, box, 200)).toEqual({ left: 696, top: 360, width: 200 });
    expect(chipPlace({ x: 0, y: 0, w: 10, h: 10 }, { left: 0, top: 0, right: 100, bottom: 30 })).toBeNull();
  });

  it('ignores a pick while a composer is open, so nothing moves it under the person\'s typing', async () => {
    await render([]);
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'first' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'forged' }, rect: { x: 500, y: 500, w: 10, h: 10 } }); });
    expect(document.querySelector('.pc-composer-on')?.textContent).toContain('#first');
  });

  it('does nothing on a held key\'s repeats', async () => {
    await render([]);
    await act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', repeat: true })); });
    expect(mocks.frame?.commenting).toBe(false);
  });

  it('shows the thread a live notice names when its Show is pressed, and closes the notice', async () => {
    vi.useFakeTimers();
    await render([thread('a')]);
    mocks.list.mockResolvedValue({ threads: [thread('a'), thread('b')], canComment: true, canModerate: false });
    await act(async () => { pageCommentEvents.publish({ type: 'page-comment', space: 'plans', path: 'plan.html', kind: 'add', thread: 'b' }); await vi.advanceTimersByTimeAsync(200); });
    vi.useRealTimers();
    const show = [...document.querySelectorAll('button')].find(b => b.textContent === 'Show') as HTMLButtonElement;
    expect(show).toBeTruthy();
    await act(async () => { show.click(); });
    expect(mocks.frame?.pins.find(p => p.key === 'b')?.active).toBe(true);
    expect(mocks.handle.reveal).toHaveBeenCalledWith('b');
    expect([...document.querySelectorAll('button')].some(b => b.textContent === 'Show')).toBe(false);
  });

  it('drops a list read before this tab\'s own post, so the new thread neither vanishes nor toasts (Bugbot)', async () => {
    vi.useFakeTimers();
    await render([]);
    let late!: (v: unknown) => void;
    mocks.list.mockReturnValueOnce(new Promise(r => { late = r; }));
    // The read the post starts again (it dropped this one) comes after the post, so it has the new thread.
    mocks.list.mockResolvedValue({ threads: [thread('mine')], canComment: true, canModerate: false });
    await act(async () => { pageCommentEvents.publish({ type: 'page-comment', resync: true }); await vi.advanceTimersByTimeAsync(200); });
    vi.useRealTimers();
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onPick!({ anchor: { v: 1, id: 'x' }, rect: { x: 0, y: 0, w: 10, h: 10 } }); });
    mocks.add.mockResolvedValue({ thread: thread('mine') });
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'mine');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })); });
    await act(async () => { late({ threads: [], canComment: true, canModerate: false }); await Promise.resolve(); });
    expect(mocks.frame?.pins.map(p => p.key)).toEqual(['mine']);
    expect([...document.querySelectorAll('button')].some(b => b.textContent === 'Show')).toBe(false);
  });
});

describe('presenting', () => {
  const presentButton = () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Present'))!;
  beforeEach(() => {
    document.documentElement.requestFullscreen = vi.fn(async () => {});
    document.exitFullscreen = vi.fn(async () => {});
  });

  it('fills the viewport, never the browser\'s full screen, with the link and the count, and Escape comes back', async () => {
    await render([thread('a')]);
    await act(async () => { presentButton().click(); });
    const rootEl = host.querySelector('.pc-root')!;
    expect(rootEl.hasAttribute('data-present')).toBe(true);
    expect(document.documentElement.requestFullscreen).not.toHaveBeenCalled();
    expect(host.querySelector('.pc-panel')?.hasAttribute('hidden')).toBe(true);
    expect(host.querySelector('.pc-present-bar')?.textContent).toContain('/termag/files/plans/plan.html');
    expect(host.querySelector('.pc-present-bar')?.textContent).toContain('1 open');
    await press('Escape');
    expect(rootEl.hasAttribute('data-present')).toBe(false);
    expect(document.exitFullscreen).not.toHaveBeenCalled();
    // Exit leaves too.
    await act(async () => { presentButton().click(); });
    const exit = [...host.querySelectorAll('.pc-present-bar button')].find(b => b.textContent?.startsWith('Exit')) as HTMLButtonElement;
    await act(async () => { exit.click(); });
    expect(rootEl.hasAttribute('data-present')).toBe(false);
  });
  it('ends present on an Escape in a reply, but not on an IME\'s that cancels a conversion (Bugbot, Devin)', async () => {
    const presenting = () => host.querySelector('.pc-root')?.hasAttribute('data-present');
    await render([thread('a')]);
    await act(async () => { presentButton().click(); });
    await act(() => { mocks.frame!.onPin!('a'); });
    const reply = host.querySelector('.pc-reply textarea') as HTMLTextAreaElement;
    await act(async () => { reply.focus(); });
    await act(() => { reply.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })); });
    expect(presenting()).toBe(true);
    await act(() => { reply.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(presenting()).toBe(false);
  });
  it('turns comment mode off on an Escape in a reply, and keeps presenting (Devin)', async () => {
    await render([thread('a')]);
    await act(async () => { presentButton().click(); });
    await act(() => { mocks.frame!.onPin!('a'); });
    await press('C', COMMENT);
    const reply = host.querySelector('.pc-reply textarea') as HTMLTextAreaElement;
    await act(async () => { reply.focus(); });
    await act(() => { reply.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(mocks.frame?.commenting).toBe(false);
    expect(host.querySelector('.pc-root')?.hasAttribute('data-present')).toBe(true);
  });

  it('takes no keys on a page\'s Escape (security review, Bugbot)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    await act(async () => { root.render(<PageComments space="plans" path="a.html" content="<p>a</p>" title="a.html" />); });
    await act(async () => { root2.render(<PageComments space="plans" path="b.html" content="<p>b</p>" title="b.html" />); });
    await act(async () => { await Promise.resolve(); });
    const both = () => [mocks.frames['a.html'].commenting, mocks.frames['b.html'].commenting];
    const claim = (h: HTMLElement) => act(() => { h.querySelector('.pc-bar')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    // The second is commenting, then the person goes back to the first.
    await claim(host2);
    await press('C', COMMENT);
    await claim(host);
    expect(both()).toEqual([false, true]);
    // The second page's Escape ends its own comment mode (Devin), and takes no keys: C still goes to the first.
    await act(() => { mocks.frames['b.html'].onEscape!(); });
    expect(both()).toEqual([false, false]);
    await press('C', COMMENT);
    expect(both()).toEqual([true, false]);
    // From an idle page too (Devin): the second page's Escape changes nothing there, and C still goes to the first.
    await act(() => { mocks.frames['b.html'].onEscape!(); });
    await press('C', COMMENT);
    expect(both()).toEqual([false, false]);
    act(() => root2.unmount());
    host2.remove();
  });

  it('arms comment mode from a button in the present bar (Bugbot)', async () => {
    await render([thread('a')]);
    await act(async () => { presentButton().click(); });
    const comment = host.querySelector('.pc-present-comment') as HTMLButtonElement;
    expect(comment).not.toBeNull();
    await act(async () => { comment.click(); });
    expect(mocks.frame?.commenting).toBe(true);
  });

  it('shows no Comment button while presenting a read-only space', async () => {
    await render([thread('a')], false);
    await act(async () => { presentButton().click(); });
    expect(host.querySelector('.pc-present-comment')).toBeNull();
  });

  it('puts focus in the present bar, keeps it in the layer, and gives it back after (Bugbot)', async () => {
    const outside = document.createElement('button');
    outside.textContent = 'Reload';
    document.body.appendChild(outside);
    await render([thread('a')]);
    presentButton().focus();
    await act(async () => { presentButton().click(); });
    expect(host.querySelector('.pc-present-bar')?.contains(document.activeElement)).toBe(true);
    // A Tab into termag's chrome under the layer comes back to the bar: after it, to the first control; a Shift+Tab
    // into chrome before it, to the last (Devin).
    await act(async () => { outside.focus(); });
    const buttons = [...host.querySelectorAll('.pc-present-bar button')];
    expect(document.activeElement).toBe(buttons[0]);
    const before = document.createElement('button');
    document.body.insertBefore(before, document.body.firstChild);
    await act(async () => { before.focus(); });
    expect(document.activeElement).toBe(buttons.at(-1));
    before.remove();
    await press('Escape');
    expect(document.activeElement?.textContent).toContain('Present');
    outside.remove();
  });

  it('keeps another open file\'s composer and notices under a presentation, and out of its focus (Bugbot)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    await act(async () => { root.render(<PageComments space="plans" path="a.html" content="<p>a</p>" title="a.html" />); });
    await act(async () => { root2.render(<PageComments space="plans" path="b.html" content="<p>b</p>" title="b.html" />); });
    await act(async () => { await Promise.resolve(); });
    // The second file has a composer open; the first presents.
    await act(() => { host2.querySelector('.pc-bar')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    await press('C', COMMENT);
    await act(() => { mocks.frames['b.html'].onPick!({ anchor: { v: 1, id: 'goals' }, rect: { x: 10, y: 20, w: 100, h: 30 } }); });
    // With words in it, so it stays open as focus moves.
    const typed = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(typed, 'Half a thought');
      typed.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const present = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Present'))!;
    await act(async () => { present.click(); });
    const pops = [...document.querySelectorAll('.pc-composer-pop')];
    expect(pops.length).toBe(1);
    expect(pops[0].classList.contains('pc-under')).toBe(true);
    // (Its notices carry the same class; the region renders nothing while it has none.)
    // Focus in that composer isn't the presentation's: it comes back to the bar.
    const textarea = document.querySelector('.pc-composer textarea') as HTMLTextAreaElement;
    await act(async () => { textarea.focus(); });
    expect(host.querySelector('.pc-present-bar')?.contains(document.activeElement)).toBe(true);
    await act(async () => { present.click(); });
    await press('Escape');
    act(() => root2.unmount());
    host2.remove();
  });

  it('never leaves present on a page\'s Escape, which its script can send, nor moves focus on it; it still closes a comment (security review)', async () => {
    await render([thread('a')]);
    await act(async () => { presentButton().click(); });
    const bar = host.querySelector('.pc-present-bar') as HTMLElement;
    // Focus rests on the bar itself, not its Copy button, whose tooltip would take the first Escape.
    expect(document.activeElement).toBe(bar);
    await act(async () => { (host.querySelector('iframe') as HTMLElement | null)?.focus(); bar.blur(); });
    const before = document.activeElement;
    expect(before).not.toBe(bar);
    await act(() => { mocks.frame!.onEscape!(); });
    expect(host.querySelector('.pc-root')?.hasAttribute('data-present')).toBe(true);
    // Nor does it move focus or make the page inert, so it can't change how the next key is read (security review):
    // after clicking into the page, Exit leaves, or a press outside it and then Escape.
    expect(document.activeElement).toBe(before);
    expect(mocks.frame?.inert).toBeFalsy();
    await press('C', COMMENT);
    await act(() => { mocks.frame!.onEscape!(); });
    expect(mocks.frame?.commenting).toBe(false);
    expect(host.querySelector('.pc-root')?.hasAttribute('data-present')).toBe(true);
    // termag's own Escape does leave.
    await press('Escape');
    expect(host.querySelector('.pc-root')?.hasAttribute('data-present')).toBe(false);
  });

  it('a forged pin or N from the page never opens the Comments panel while presenting (security review)', async () => {
    await render([thread('a')]);
    await act(async () => { presentButton().click(); });
    expect(host.querySelector('.pc-panel')?.hasAttribute('hidden')).toBe(true);
    await act(() => { mocks.frame!.onPin!('a'); });
    expect(host.querySelector('.pc-panel')?.hasAttribute('hidden')).toBe(true);
    await act(() => { mocks.frame!.onKey!('n'); });
    expect(host.querySelector('.pc-panel')?.hasAttribute('hidden')).toBe(true);
  });

  it('keeps an unsent reply through Present (Devin)', async () => {
    await render([thread('a')]);
    await act(() => { mocks.frame!.onPin!('a'); });
    const reply = host.querySelector('.pc-reply textarea') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(reply, 'The timeline needs a second review');
      reply.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { presentButton().click(); });
    await press('Escape');
    const toggle = [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Comments'))!;
    await act(async () => { toggle.click(); });
    expect((host.querySelector('.pc-reply textarea') as HTMLTextAreaElement).value).toBe('The timeline needs a second review');
  });

  it('links the page by its /files/ link, which survives a sign-in, each path segment encoded', () => {
    expect(pageLink('https://t.example', 'long-lived-agents', 'plans/Q1 plan.html')).toBe('https://t.example/termag/files/long-lived-agents/plans/Q1%20plan.html');
  });
});


describe('sending threads to an agent', () => {
  const sent = { at: new Date().toISOString(), by: who('Jo Park'), to: { name: 'plan-writer' }, state: 'working' as const };
  const html = '<h1>Plan</h1><h2 id="risks">Risks</h2><p id="a">x</p><p id="b">y</p>';
  const threads = () => [thread('a'), thread('b'), thread('c', { sent }), thread('d', { resolved: { at: new Date().toISOString(), by: who('Jo') } })];
  let batch: CommentBatch | null = null;
  let offComposer: (() => void) | null = null;
  let probe: Root;
  let offer: BatchOffer | null = null;
  function BatchProbe() { batch = useBatch('plans', 'plan.html'); offer = useBatchOffer('plans', 'plan.html'); return null; }

  beforeEach(() => {
    mocks.flags = { 'page-comments-send-enabled': true };
    batch = null;
    probe = createRoot(document.createElement('div'));
    act(() => { probe.render(<BatchProbe />); offComposer = onBatchComposer('plans'); });
  });
  afterEach(() => { act(() => { offComposer?.(); probe.unmount(); resetBatches(); }); });

  async function renderSendable(list = threads(), o: { canSend?: boolean } = {}) {
    mocks.list.mockResolvedValue({ threads: list, canComment: true, canModerate: false, canSend: o.canSend ?? true, writerBox: 'box-1' });
    await act(async () => { root.render(<PageComments space="plans" path="plan.html" content={html} title="plan.html" />); });
    await act(async () => { await Promise.resolve(); });
  }
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null;
  const press = async (label: string) => { await act(async () => { button(label)!.click(); }); };
  const adds = () => [...host.querySelectorAll<HTMLButtonElement>('button.pc-add')];
  const addOn = (id: string) => adds().find(b => b.getAttribute('aria-label')?.includes(`Words of ${id}`)) ?? null;
  const badges = () => [...host.querySelectorAll('.pc-in-message')].map(b => b.getAttribute('aria-label'));

  it('offers the open threads nobody has sent to the composer, and nothing without the flag, the right, or a composer', async () => {
    await renderSendable();
    expect(offer?.threads.map(t => t.id)).toEqual(['a', 'b']);
    // Add on each open thread no agent is working on; none on the one plan-writer has.
    expect(adds()).toHaveLength(2);
    expect(addOn('c')).toBeNull();
    expect(text()).toContain('With plan-writer · sent by Jo');
    for (const off of [() => { mocks.flags = {}; }, () => { offComposer?.(); offComposer = null; }]) {
      act(() => root.unmount());
      root = createRoot(host);
      off();
      await renderSendable();
      expect(adds()).toHaveLength(0);
      expect(offer).toBeNull();
    }
  });

  it("never offers one file's threads for the next while the next loads (Bugbot, #2804)", async () => {
    await renderSendable();
    expect(offer?.threads.map(t => t.id)).toEqual(['a', 'b']);
    const seen: (string[] | null)[] = [];
    const watch = createRoot(document.createElement('div'));
    function Watch() { const o = useBatchOffer('plans', 'next.html'); seen.push(o ? o.threads.map(t => t.id) : null); return null; }
    act(() => { watch.render(<Watch />); });
    mocks.list.mockReturnValue(new Promise(() => {}));
    await act(async () => { root.render(<PageComments space="plans" path="next.html" content={html} title="next.html" />); });
    expect(seen.flat().filter(Boolean)).toEqual([]);
    expect(adds()).toHaveLength(0);
    act(() => watch.unmount());
  });

  it("drops the last file's read when it answers after the file changed (Bugbot, #2804)", async () => {
    let answer: (v: unknown) => void = () => {};
    mocks.list.mockReturnValueOnce(new Promise(r => { answer = r; }));
    await act(async () => { root.render(<PageComments space="plans" path="plan.html" content={html} title="plan.html" />); });
    const seen: (string[] | null)[] = [];
    const watch = createRoot(document.createElement('div'));
    function Watch() { const o = useBatchOffer('plans', 'next.html'); seen.push(o ? o.threads.map(t => t.id) : null); return null; }
    act(() => { watch.render(<Watch />); });
    mocks.list.mockReturnValue(new Promise(() => {}));
    await act(async () => { root.render(<PageComments space="plans" path="next.html" content={html} title="next.html" />); });
    await act(async () => { answer({ threads: threads(), canComment: true, canModerate: false, canSend: true, writerBox: 'box-1' }); });
    await act(async () => { await Promise.resolve(); });
    expect(seen.flat().filter(Boolean)).toEqual([]);
    expect(adds()).toHaveLength(0);
    act(() => watch.unmount());
  });

  it('offers no Add to a person the server says may not send', async () => {
    await renderSendable(threads(), { canSend: false });
    expect(adds()).toHaveLength(0);
    expect(offer).toBeNull();
  });

  it('puts a thread in the message with Add, shows it by its card number there, and only fills the composer', async () => {
    await renderSendable();
    await act(async () => { addOn('a')!.click(); });
    expect(batch?.threads.map(t => [t.id, t.heading])).toEqual([['a', 'Risks']]);
    expect(batch?.writerBox).toBe('box-1');
    expect(badges()).toEqual(['In your message as 1']);
    expect(offer?.threads.map(t => t.id)).toEqual(['b']);
    // The composer's quotes come first: the list numbers the threads as its stack does.
    act(() => { setBatchFirst('plans', 3); });
    expect(badges()).toEqual(['In your message as 3']);
    act(() => { addOffered('plans', 'plan.html'); });
    expect(batch?.threads.map(t => t.id)).toEqual(['a', 'b']);
    expect(badges()).toEqual(['In your message as 3', 'In your message as 4']);
    expect(offer?.threads ?? []).toEqual([]);
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('offers at most 50, counting the message, and Add takes no more once it is full (Devin, #2613)', async () => {
    const many = Array.from({ length: 53 }, (_, i) => thread(`t${i}`));
    await renderSendable(many);
    expect(offer?.threads).toHaveLength(50);
    act(() => { addOffered('plans', 'plan.html'); });
    expect(batch?.threads).toHaveLength(50);
    expect(offer?.threads ?? []).toEqual([]);
    expect(adds()).toHaveLength(3);
    expect(adds().every(b => b.disabled)).toBe(true);
  });

  it('offers no Add on a thread an agent is working on, and does once it has replied', async () => {
    await renderSendable([thread('c', { sent }), thread('e', { sent: { ...sent, state: 'replied' } })]);
    expect(addOn('c')).toBeNull();
    expect(addOn('e')).not.toBeNull();
    expect(text()).toContain('plan-writer replied · waiting on you');
    // Only threads nobody has sent are in the composer's Add N.
    expect(offer?.threads ?? []).toEqual([]);
  });

  it('rings the pin of a thread an agent is working on', async () => {
    await renderSendable();
    expect(mocks.frame?.pins.map(p => [p.key, p.working])).toEqual([['a', false], ['b', false], ['c', true]]);
  });
});

describe('a file chip under a reply opens the page with Comments up (7/7)', () => {
  const hide = () => host.querySelector<HTMLButtonElement>('button[aria-label="Hide comments"]');
  // A narrow page (under NARROW_PX) opens with Comments shut.
  let box: typeof HTMLElement.prototype.getBoundingClientRect;
  beforeEach(() => {
    box = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () { return { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600, x: 0, y: 0, toJSON() {} } as DOMRect; };
  });
  afterEach(() => { HTMLElement.prototype.getBoundingClientRect = box; });

  it('opens its Comments when a chip asks while it is shown, and not for another file', async () => {
    await render([thread('a')]);
    expect(hide()).toBeNull();
    act(() => askComments('plans', 'other.html'));
    expect(hide()).toBeNull();
    act(() => askComments('plans', 'plan.html'));
    expect(hide()).not.toBeNull();
    // Taken: closing Comments and remounting later opens as it would (Bugbot, #2815).
    expect(takeCommentsAsk('plans', 'plan.html')).toBe(false);
  });

  it('leaves the ask to the view the chip opens while presenting (Bugbot, #2815)', async () => {
    await render([thread('a')]);
    const present = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Present'))!;
    await act(async () => { present.click(); });
    act(() => askComments('plans', 'plan.html'));
    expect(host.querySelector('.pc-root')?.hasAttribute('data-present')).toBe(true);
    expect(takeCommentsAsk('plans', 'plan.html')).toBe(true);
  });

  it('takes an ask made just before it mounts, and only a fresh one', async () => {
    askComments('plans', 'plan.html');
    await render([thread('a')]);
    expect(hide()).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    // One made long before (the chip clicked, the file never opened) is dropped.
    askComments('plans', 'plan.html', Date.now() - ASK_MS - 1);
    await render([thread('a')]);
    expect(hide()).toBeNull();
  });
});
