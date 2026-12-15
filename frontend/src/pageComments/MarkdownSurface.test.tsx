// @vitest-environment jsdom
// The markdown surface (MarkdownSurface.tsx): the blocks it reads from what termag drew, a selection cut to the block
// it starts in, and, under PageComments, a thread found again with its pin and a selection made into a comment.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Markdown } from '../chat/Markdown';
import type { PageThreadView } from '../services/api';
import { mdAnchor } from './mdAnchor';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../services/api', () => ({
  pageCommentsApi: { list: mocks.list, add: vi.fn(), reply: vi.fn(), resolve: vi.fn(), reopen: vi.fn(), remove: vi.fn() },
}));

import { MarkdownComments, cutSelection, readBlocks, useMarkdownSurface } from './MarkdownSurface';

const PLAN = [
  '# Checkout v2', '', 'One-page checkout, with saved cards and Apple Pay.', '', '## Rollout', '',
  '1. 5% of EU traffic', "2. 25% of all traffic, if conversion isn't down", '',
  '```ts', 'const on = true;', '```', '', '| Risk | Owner |', '| --- | --- |', '| Quota | Maya |', '', '## Rollout', '', 'Again.',
].join('\n');

// jsdom lays nothing out: a range has no box of its own.
const box = { x: 40, y: 40, width: 120, height: 16, top: 40, left: 40, right: 160, bottom: 56, toJSON() {} } as DOMRect;
Range.prototype.getBoundingClientRect ??= () => box;
Range.prototype.getClientRects ??= () => [box] as unknown as DOMRectList;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mocks.list.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.getSelection()?.removeAllRanges(); });

async function draw(text: string) {
  await act(async () => { root.render(<Markdown text={text} marks />); });
  return readBlocks(host.querySelector('.md')!);
}

describe('readBlocks', () => {
  it('reads each block\'s tag, place, text, section and a heading\'s slug, in order', async () => {
    const blocks = await draw(PLAN);
    expect(blocks.map(b => [b.ref.tag, b.ref.path, b.ref.under, b.ref.id])).toEqual([
      ['h3', 'h3', null, 'checkout-v2'],
      ['p', 'p', 'checkout-v2', null],
      ['h4', 'h4', 'checkout-v2', 'rollout'],
      ['p', 'ol>li>p', 'rollout', null],
      ['p', 'ol>li:2>p', 'rollout', null],
      ['pre', 'div', 'rollout', null],
      ['table', 'div:2', 'rollout', null],
      // A second "Rollout": its own slug, so its section is its own.
      ['h4', 'h4:2', 'rollout', 'rollout-1'],
      ['p', 'p:2', 'rollout-1', null],
    ]);
    // A code block's language and Copy aren't its words; a table's cells read apart.
    expect(blocks[5].ref.text.trim()).toBe('const on = true;');
    expect(blocks[6].ref.text.replace(/\s+/g, ' ').trim()).toBe('Risk Owner Quota Maya');
  });

  it('leaves out a space image\'s placeholder while it loads, and reads a link that stays one', () => {
    host.innerHTML = '<div class="md"><p data-md-lines="1-1"><a class="md-img" aria-busy="true">diagram.png</a> Review this rollout.</p></div>';
    expect(readBlocks(host.querySelector('.md')!)[0].raw).toBe(' Review this rollout.');
    host.querySelector('.md-img')!.removeAttribute('aria-busy');
    expect(readBlocks(host.querySelector('.md')!)[0].raw).toBe('diagram.png Review this rollout.');
    // A missing image's note is its state, not the file's words.
    host.querySelector('.md-img')!.insertAdjacentHTML('afterend', '<span class="md-img-missing"> (missing)</span>');
    expect(readBlocks(host.querySelector('.md')!)[0].raw).toBe('diagram.png Review this rollout.');
  });
});

describe('cutSelection', () => {
  const text = (n: Node) => n.firstChild as Text;
  it('cuts a selection to the block it starts in', async () => {
    const blocks = await draw(PLAN);
    const r = document.createRange();
    r.setStart(text(blocks[1].el), blocks[1].raw.indexOf('saved'));
    r.setEnd(text(blocks[2].el), 3);
    const cut = cutSelection(blocks, r)!;
    expect(cut.block).toBe(blocks[1]);
    expect(String(cut.dom)).toBe('saved cards and Apple Pay.');
    expect(mdAnchor(cut.block.ref, cut.range)?.quote?.exact).toBe('saved cards and Apple Pay.');
  });

  it('takes a whole block selected to the start of the next, and starts in the next when it starts at a block\'s end', async () => {
    const blocks = await draw(PLAN);
    const whole = document.createRange();
    whole.setStart(blocks[4].el, 0);
    whole.setEnd(blocks[5].el, 0);
    const cut = cutSelection(blocks, whole)!;
    expect(cut.block).toBe(blocks[4]);
    expect(mdAnchor(cut.block.ref, cut.range)?.quote).toEqual({ exact: "25% of all traffic, if conversion isn't down" });
    const late = document.createRange();
    late.setStart(text(blocks[3].el), blocks[3].raw.length);
    late.setEnd(text(blocks[4].el), 3);
    expect(cutSelection(blocks, late)?.block).toBe(blocks[4]);
  });
});

describe('useMarkdownSurface', () => {
  it('gives a thread\'s block\'s source lines and heading, for a send', async () => {
    let surface: ReturnType<typeof useMarkdownSurface> | null = null;
    function Probe() {
      surface = useMarkdownSurface(PLAN, <Markdown text={PLAN} marks />);
      return <>{surface.render({ commenting: false, pins: [] }, null)}</>;
    }
    await act(async () => { root.render(<Probe />); });
    const blocks = readBlocks(host.querySelector('.md')!);
    const on = mdAnchor(blocks[4].ref)!;
    expect(surface!.placeOf!(on)).toEqual({ lines: '8-8', kind: 'list item' });
    expect(surface!.headingOf!(on)).toBe('Rollout');
    expect(surface!.placeOf!({ v: 1, quote: { exact: 'nowhere' }, fp: { tag: 'p' } })).toBeNull();
  });

  it('says where a thread is as the file is drawn now: a list item edited into a paragraph, on its new line', async () => {
    const edited = PLAN.replace("2. 25% of all traffic, if conversion isn't down", "\n25% of all traffic, if conversion isn't down");
    let surface: ReturnType<typeof useMarkdownSurface> | null = null;
    function Probe({ text }: { text: string }) {
      surface = useMarkdownSurface(text, <Markdown text={text} marks />);
      return <>{surface.render({ commenting: false, pins: [] }, null)}</>;
    }
    await act(async () => { root.render(<Probe text={PLAN} />); });
    const on = mdAnchor(readBlocks(host.querySelector('.md')!)[4].ref)!;
    await act(async () => { root.render(<Probe text={edited} />); });
    expect(surface!.placeOf!(on)).toEqual({ lines: '9-9', kind: 'paragraph' });
  });
});

describe('MarkdownComments', () => {
  const thread = (id: string, anchor: PageThreadView['anchor']): PageThreadView => ({
    id, path: 'plan.md', anchor, author: { userId: 'sam', name: 'Sam Chen' }, body: `${id} body`,
    createdAt: new Date().toISOString(), canRemove: true, resolved: null, replies: [],
  });

  async function open(threads: PageThreadView[]) {
    mocks.list.mockResolvedValue({ threads, canComment: true, canModerate: false });
    await act(async () => {
      root.render(<MarkdownComments space="plans" path="plan.md" title="plan.md" text={PLAN}><Markdown text={PLAN} marks /></MarkdownComments>);
    });
    await act(async () => { await Promise.resolve(); });
  }

  it('pins each thread found again, and lists the rest as no longer in the file', async () => {
    const blocks = await draw(PLAN);
    const on = mdAnchor(blocks[4].ref)!;
    await open([thread('a', on), thread('b', { v: 1, path: 'p', quote: { exact: 'words nobody wrote' }, fp: { tag: 'p' } })]);
    expect([...host.querySelectorAll('.pc-md-pin')].map(p => p.getAttribute('aria-label'))).toEqual(['Comment thread, 1 comment']);
    expect(host.querySelector('.pc-gone-head')?.textContent).toBe('No longer in the file');
  });

  it('makes the selection a comment: the pick opens the composer on its words', async () => {
    await open([]);
    const p = [...host.querySelectorAll('.pc-md-doc p')].find(el => el.textContent?.includes('Apple Pay'))!;
    const r = document.createRange();
    r.setStart(p.firstChild!, p.textContent!.indexOf('saved'));
    r.setEnd(p.firstChild!, p.textContent!.length);
    await act(async () => { document.getSelection()!.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true })); });
    expect(document.body.textContent).toContain('On “saved cards and Apple Pay.”');
    // With the composer open the file takes no presses, as an HTML page's frame doesn't.
    expect(host.querySelector('.pc-md-doc')?.hasAttribute('inert')).toBe(true);
  });

  it('reads the blocks again when an image link settles as a link (only its busy mark goes)', async () => {
    await open([]);
    const p = [...host.querySelectorAll('.pc-md-doc p')].find(el => el.textContent?.includes('Apple Pay'))!;
    // As the file drew it: the link marked busy while it loads, then read again once settled.
    await act(async () => {
      p.insertAdjacentHTML('afterbegin', '<a class="md-img" aria-busy="true">diagram.png</a> ');
      await new Promise(res => requestAnimationFrame(() => res(null)));
    });
    const link = p.querySelector('.md-img')!;
    await act(async () => {
      link.removeAttribute('aria-busy');
      await new Promise(res => requestAnimationFrame(() => res(null)));
    });
    const r = document.createRange();
    r.selectNodeContents(link);
    await act(async () => { document.getSelection()!.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true })); });
    expect(document.body.textContent).toContain('On “diagram.png”');
  });

  it('reads the blocks again when what\'s drawn changes under the same text (an image showing in place of its link)', async () => {
    await open([]);
    const p = [...host.querySelectorAll('.pc-md-doc p')].find(el => el.textContent?.includes('Apple Pay'))!;
    const fresh = document.createTextNode('One-page checkout, with saved cards and Apple Pay.');
    await act(async () => {
      p.replaceChild(fresh, p.firstChild!);
      await new Promise(r => requestAnimationFrame(() => r(null)));
    });
    const r = document.createRange();
    r.setStart(fresh, fresh.data.indexOf('saved'));
    r.setEnd(fresh, fresh.data.length);
    await act(async () => { document.getSelection()!.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true })); });
    expect(document.body.textContent).toContain('On “saved cards and Apple Pay.”');
  });

  it('keeps the open composer\'s words marked on the file\'s new text when it\'s read again', async () => {
    // jsdom has no Custom Highlight API: a stand-in that keeps the ranges.
    const highlights = new Map<string, Set<Range>>();
    vi.stubGlobal('Highlight', class extends Set<Range> {});
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: globalThis.CSS?.escape ?? ((v: string) => v), highlights });
    try {
      await open([]);
      const p = [...host.querySelectorAll('.pc-md-doc p')].find(el => el.textContent?.includes('Apple Pay'))!;
      const r = document.createRange();
      r.setStart(p.firstChild!, p.textContent!.indexOf('saved'));
      r.setEnd(p.firstChild!, p.textContent!.length);
      await act(async () => { document.getSelection()!.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true })); });
      const fresh = document.createTextNode(p.textContent!);
      await act(async () => {
        p.replaceChild(fresh, p.firstChild!);
        await new Promise(res => requestAnimationFrame(() => res(null)));
      });
      const marked = [...highlights.get('pc-md-pick')!];
      expect(marked).toHaveLength(1);
      expect(marked[0].startContainer).toBe(fresh);
      expect(String(marked[0])).toBe('saved cards and Apple Pay.');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('paints only the block\'s own words: not a missing image\'s note between them', async () => {
    const highlights = new Map<string, Set<Range>>();
    vi.stubGlobal('Highlight', class extends Set<Range> {});
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: globalThis.CSS?.escape ?? ((v: string) => v), highlights });
    try {
      await open([]);
      const p = [...host.querySelectorAll('.pc-md-doc p')].find(el => el.textContent?.includes('Apple Pay'))!;
      await act(async () => {
        p.insertAdjacentHTML('afterbegin', '<a class="md-img">diagram.png</a><span class="md-img-missing"> (missing)</span> ');
        await new Promise(res => requestAnimationFrame(() => res(null)));
      });
      const r = document.createRange();
      r.selectNodeContents(p);
      await act(async () => { document.getSelection()!.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true })); });
      const painted = [...highlights.get('pc-md-pick')!].map(String).join('');
      expect(painted).toContain('diagram.png');
      expect(painted).toContain('Apple Pay');
      expect(painted).not.toContain('missing');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a file drawn again under the same text', () => {
  it('still takes a selection when the drawn file remounts (sending to a new session does)', async () => {
    mocks.list.mockResolvedValue({ threads: [], canComment: true, canModerate: false });
    const draw = async (key: string) => {
      await act(async () => {
        root.render(<MarkdownComments space="plans" path="plan.md" title="plan.md" text={PLAN}><Markdown key={key} text={PLAN} marks /></MarkdownComments>);
      });
      await act(async () => { await new Promise(res => requestAnimationFrame(() => res(null))); });
    };
    await draw('a');
    await draw('b');
    const p = [...host.querySelectorAll('.pc-md-doc p')].find(el => el.textContent?.includes('Apple Pay'))!;
    const r = document.createRange();
    r.setStart(p.firstChild!, p.textContent!.indexOf('saved'));
    r.setEnd(p.firstChild!, p.textContent!.length);
    await act(async () => { document.getSelection()!.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true })); });
    expect(document.body.textContent).toContain('On “saved cards and Apple Pay.”');
  });
});
