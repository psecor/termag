// @vitest-environment jsdom
// PageComments over a surface other than the HTML page frame (surface.ts): what it's told, and what it does with
// what the surface says.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageThreadView } from '../services/api';
import type { CommentSurface, CommentSurfaceProps } from './surface';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  handle: { reveal: vi.fn(), pickSelection: vi.fn(), endPick: vi.fn() },
  props: null as CommentSurfaceProps | null,
}));
vi.mock('../services/api', () => ({
  pageCommentsApi: { list: mocks.list, add: vi.fn(), reply: vi.fn(), resolve: vi.fn(), reopen: vi.fn(), remove: vi.fn() },
}));
// Never drawn here: a given surface replaces it.
vi.mock('./PageFrame', () => ({ PageFrame: () => { throw new Error('the page frame was drawn'); } }));

import { PageComments } from './PageComments';

const thread = (id: string): PageThreadView => ({
  id, path: 'notes.md', anchor: { v: 1, quote: { exact: `Words of ${id}` } }, author: { userId: 'sam', name: 'Sam Chen' }, body: `${id} body`,
  createdAt: new Date().toISOString(), canRemove: true, resolved: null, replies: [],
});

/** A surface that draws a div and keeps what it was told. */
const surface: CommentSurface = {
  framed: false,
  render: (props, ref) => {
    mocks.props = props;
    if (typeof ref === 'function') ref(mocks.handle); else if (ref) (ref as React.RefObject<unknown>).current = mocks.handle;
    return <div className="test-surface" />;
  },
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mocks.list.mockReset();
  Object.values(mocks.handle).forEach(f => f.mockReset());
  mocks.props = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function render(threads: PageThreadView[], content = '# Notes') {
  mocks.list.mockResolvedValue({ threads, canComment: true, canModerate: false });
  await act(async () => { root.render(<PageComments space="plans" path="notes.md" content={content} title="notes.md" surface={surface} />); });
  await act(async () => { await Promise.resolve(); });
}

describe('PageComments over a given surface', () => {
  it('draws the surface, not the page frame, and gives it the threads\' pins', async () => {
    await render([thread('a'), thread('b')]);
    expect(host.querySelector('.test-surface')).not.toBeNull();
    expect(host.querySelector('iframe')).toBeNull();
    expect(mocks.props?.pins.map(p => p.key)).toEqual(['a', 'b']);
  });

  it('opens the composer on what the surface picked, and lets it go when the composer closes', async () => {
    await render([]);
    await act(() => { mocks.props!.onPick!({ anchor: { v: 1, quote: { exact: 'saved cards' } }, rect: { x: 10, y: 10, w: 40, h: 12 } }); });
    expect(document.body.textContent).toContain('On “saved cards”');
    await act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.body.textContent).not.toContain('On “saved cards”');
    expect(mocks.handle.endPick).toHaveBeenCalled();
  });

  it('keeps an unframed surface\'s selection chip when focus moves (no page script can post a selection)', async () => {
    await render([]);
    const stage = host.querySelector('.pc-stage') as HTMLElement;
    stage.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON() {} }) as DOMRect;
    await act(() => { mocks.props!.onSelection!({ x: 50, y: 60, w: 40, h: 10 }); });
    const other = document.createElement('button');
    document.body.appendChild(other);
    await act(async () => { other.focus(); await new Promise(r => setTimeout(r, 0)); });
    const chip = document.querySelector('.pc-chip button') as HTMLButtonElement | null;
    expect(chip).not.toBeNull();
    await act(async () => { chip!.click(); });
    expect(mocks.handle.pickSelection).toHaveBeenCalledTimes(1);
    other.remove();
  });
});

describe('PageComments over a selection-first surface (a Markdown file)', () => {
  const md: CommentSurface = { ...surface, selectionFirst: true };
  async function renderMd(threads: PageThreadView[]) {
    mocks.list.mockResolvedValue({ threads, canComment: true, canModerate: false });
    await act(async () => { root.render(<PageComments space="plans" path="notes.md" content="# Notes" title="notes.md" surface={md} />); });
    await act(async () => { await Promise.resolve(); });
  }
  const press = async () => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true })); });
  };

  it('has no comment mode: no Comment toggle, a hint to select text instead', async () => {
    await renderMd([]);
    expect(host.querySelector('.pc-mode')).toBeNull();
    expect(host.querySelector('.pc-select-hint')?.textContent).toContain('Select text to comment');
    expect(host.textContent).toContain('No comments yet. Select some text to comment.');
    expect(mocks.props?.commenting).toBe(false);
  });

  it('Ctrl+Shift+C comments on the selection, and with nothing selected only says to select text', async () => {
    await renderMd([]);
    // The surface is asked for what's selected now (live), whether or not the pill shows.
    mocks.handle.pickSelection.mockReturnValueOnce(false);
    await press();
    expect(mocks.handle.pickSelection).toHaveBeenLastCalledWith(true);
    expect(mocks.props?.commenting).toBe(false);
    expect(document.body.textContent).toContain('Select text to comment');
    // The notice has no thread to show.
    expect([...document.querySelectorAll('.pc-toast button')].map(b => b.textContent)).not.toContain('Show');
    // Words still selected with the pill hidden (a resize hid it): the shortcut still comments on them.
    const notices = document.querySelectorAll('.pc-toast').length;
    mocks.handle.pickSelection.mockReturnValueOnce(true);
    await press();
    expect(mocks.handle.pickSelection).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('.pc-toast')).toHaveLength(notices);
  });

  it('says Edited for a thread found again by likeness, and lists the gone under the file\'s heading', async () => {
    await renderMd([thread('a'), thread('b')]);
    await act(() => { mocks.props!.onResolved!(new Map([['a', { found: true, how: 'fuzzy' }], ['b', { found: false, how: null }]])); });
    expect(host.querySelectorAll('.pc-edited')).toHaveLength(1);
    expect(host.querySelector('.pc-gone-head')?.textContent).toBe('No longer in the file');
  });
});
