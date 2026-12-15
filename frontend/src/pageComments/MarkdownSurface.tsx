// A space's Markdown file as a comment surface (surface.ts). termag draws the
// file itself (chat/Markdown.tsx with `marks`), so there is no frame: this reads the drawn blocks from the DOM, turns
// the person's selection into a block's anchor (mdAnchor.ts), finds each thread again (findMd), and draws its pins in
// the right margin and its words with the CSS Custom Highlight API. There is no comment mode: a comment starts from a
// selection, cut to the block it starts in.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { FramePin, FrameRect, PageAnchor } from './frameProtocol';
import { PageComments } from './PageComments';
import { findMd, mdAnchor, normalize, uniqueSlugs, type MdBlockRef } from './mdAnchor';
import type { CommentSurface, CommentSurfaceHandle, CommentSurfaceProps, MdKind } from './surface';

/** Lists and quotes hold blocks; their own words are their items' and paragraphs'. */
const CONTAINERS = new Set(['UL', 'OL', 'BLOCKQUOTE']);
const HEADING = /^h[1-6]$/;

/** One drawn block: what the anchor reads, and where its words are in the DOM. */
interface Drawn {
  ref: MdBlockRef;
  el: Element;
  /** Its own text nodes in order, each with where it starts in the block's raw text. */
  segs: Array<{ node: Text; start: number }>;
  raw: string;
}

/** The marked element whose words `node` is: the nearest block that isn't a container. */
function ownerOf(node: Node, root: Element): Element | null {
  for (let el = node instanceof Element ? node : node.parentElement; el && el !== root; el = el.parentElement) {
    if (el.hasAttribute('data-md-lines') && !CONTAINERS.has(el.tagName)) return el;
  }
  return null;
}

/** The anchor's tag for a block: a code block and a table are `div`s in the DOM, named for what they are. */
function tagOf(el: Element): string {
  if (el.classList.contains('md-pre')) return 'pre';
  if (el.classList.contains('md-table')) return 'table';
  return el.tagName.toLowerCase();
}

/** Its place among the drawn blocks: tag[:n] steps from the file's root (n only past the first of its tag). */
function pathOf(el: Element, root: Element): string {
  const steps: string[] = [];
  for (let cur: Element | null = el; cur && cur !== root; cur = cur.parentElement) {
    let n = 1;
    for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === cur.tagName) n++;
    const tag = cur.tagName.toLowerCase();
    steps.unshift(n > 1 ? `${tag}:${n}` : tag);
  }
  return steps.join('>');
}

/** The file's blocks, in reading order, with their text as shown (a code block's head and buttons left out). */
export function readBlocks(root: Element): Drawn[] {
  const els = [...root.querySelectorAll('[data-md-lines]')].filter(el => !CONTAINERS.has(el.tagName));
  const byEl = new Map<Element, Drawn>();
  const drawn: Drawn[] = [];
  for (const el of els) {
    const d: Drawn = { ref: { tag: tagOf(el), path: pathOf(el, root), text: '', under: null, id: null }, el, segs: [], raw: '' };
    byEl.set(el, d);
    drawn.push(d);
  }
  const walk = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let lastCell: Element | null = null;
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    const parent = n.parentElement;
    // A space image's link text is a placeholder only while it loads (SpaceMarkdownImage.tsx marks it busy): it goes
    // when the image shows. A link that stays one (an outside image, a file that isn't an image) is read as shown, but
    // not its "(missing)" note, which is the image's state, not the file's words.
    if (!parent || parent.closest('.md-pre-head, button:not(.md-compose), .pc-md-pins, .md-img[aria-busy], .md-img-missing')) continue;
    const owner = ownerOf(n, root);
    const d = owner ? byEl.get(owner) : undefined;
    if (!d) continue;
    // A table's cells read apart, as a person reads them.
    const cell = parent.closest('td, th');
    if (cell !== lastCell && d.raw && !/\s$/.test(d.raw)) d.raw += ' ';
    lastCell = cell;
    d.segs.push({ node: n, start: d.raw.length });
    d.raw += n.data;
  }
  const kept = drawn.filter(d => normalize(d.raw).text);
  const slugs = uniqueSlugs(kept.filter(d => HEADING.test(d.ref.tag)).map(d => d.raw));
  let h = 0;
  let under: string | null = null;
  for (const d of kept) {
    d.ref.text = d.raw;
    d.ref.under = under;
    if (HEADING.test(d.ref.tag)) { d.ref.id = slugs[h]; under = slugs[h++]; }
  }
  return kept;
}

/** Where a boundary point is in a block's raw text: the characters of its own text before it. */
function rawAt(d: Drawn, node: Node, offset: number): number {
  const before = d.el.ownerDocument.createRange();
  before.setStart(d.el, 0);
  try { before.setEnd(node, offset); } catch { return 0; }
  let at = 0;
  for (const s of d.segs) {
    if (s.node === node) return s.start + Math.min(offset, s.node.length);
    if (!before.intersectsNode(s.node)) break;
    at = s.start + s.node.length;
  }
  return at;
}

/** The DOM point at a raw index of a block. */
function pointAt(d: Drawn, raw: number): { node: Text; offset: number } | null {
  let last: Drawn['segs'][number] | null = null;
  for (const s of d.segs) {
    if (raw < s.start) return { node: s.node, offset: 0 };
    if (raw <= s.start + s.node.length) return { node: s.node, offset: raw - s.start };
    last = s;
  }
  return last ? { node: last.node, offset: last.node.length } : null;
}

/** Offsets into the normalized text for raw offsets: the first character at or past each. */
function toNorm(map: readonly number[], raw: number): number {
  const i = map.findIndex(m => m >= raw);
  return i < 0 ? map.length : i;
}

/**
 * A DOM range over normalized offsets of a block's text, or all of it: from its first word to its last, so a code
 * block's head and buttons and a details block's body (none of them its text) aren't marked with it.
 */
function rangeOf(d: Drawn, range?: { start: number; end: number }): Range | null {
  const r = d.el.ownerDocument.createRange();
  if (!range) {
    const first = d.segs[0];
    const last = d.segs[d.segs.length - 1];
    if (!first || !last) return null;
    r.setStart(first.node, 0);
    r.setEnd(last.node, last.node.length);
    return r;
  }
  const { map } = normalize(d.raw);
  if (range.end <= range.start || !map.length) return null;
  const a = pointAt(d, map[range.start]);
  const b = pointAt(d, map[Math.min(range.end, map.length) - 1] + 1);
  if (!a || !b) return null;
  r.setStart(a.node, a.offset);
  r.setEnd(b.node, b.offset);
  return r;
}

/**
 * A selection, cut to the block it starts in (the mock's pick): the block, the words' normalized offsets and their
 * DOM range. A selection that starts at the very end of a block starts in the next one it reaches.
 */
export function cutSelection(blocks: readonly Drawn[], sel: Range): { block: Drawn; range: { start: number; end: number }; dom: Range } | null {
  for (const d of blocks) {
    if (!sel.intersectsNode(d.el)) continue;
    const startsIn = d.el.contains(sel.startContainer);
    const rawStart = startsIn ? rawAt(d, sel.startContainer, sel.startOffset) : 0;
    const rawEnd = d.el.contains(sel.endContainer) ? rawAt(d, sel.endContainer, sel.endOffset) : d.raw.length;
    const { text, map } = normalize(d.raw);
    const start = toNorm(map, rawStart);
    const end = toNorm(map, rawEnd);
    if (!text.slice(start, end).trim()) continue;
    const dom = rangeOf(d, { start, end });
    if (dom) return { block: d, range: { start, end }, dom };
  }
  return null;
}

function rectOf(r: DOMRect): FrameRect {
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/**
 * The highlights every markdown surface shares (the API's names are the page's, so two open files add to the same
 * ones): open threads' words, the active thread's, resolved ones', and the part a composer is open on.
 */
type Mark = 'pc-md' | 'pc-md-active' | 'pc-md-resolved' | 'pc-md-pick';
function highlight(name: Mark): Highlight | null {
  // Not in every browser (nor jsdom): the pins still show where each thread is.
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') return null;
  let h = CSS.highlights.get(name);
  if (!h) { h = new Highlight(); CSS.highlights.set(name, h); }
  return h;
}

/**
 * What a highlight paints for a range of a block: a piece per text node of the block's own words, so text it leaves
 * out between them (an image's "(missing)" note, a button) isn't painted with them.
 */
function piecesOf(d: Drawn, dom: Range): Range[] {
  const out: Range[] = [];
  for (const s of d.segs) {
    if (!dom.intersectsNode(s.node)) continue;
    const start = s.node === dom.startContainer ? dom.startOffset : 0;
    const end = s.node === dom.endContainer ? dom.endOffset : s.node.length;
    if (end <= start) continue;
    const r = d.el.ownerDocument.createRange();
    r.setStart(s.node, start);
    r.setEnd(s.node, end);
    out.push(r);
  }
  return out;
}

/** The kind of block it is as drawn now (a list item's words are its `p`), for the agent's message. */
export function kindOf(ref: MdBlockRef): MdKind {
  const steps = ref.path.split('>').map(s => s.split(':')[0]);
  if (HEADING.test(ref.tag)) return 'heading';
  if (ref.tag === 'pre') return 'code block';
  if (ref.tag === 'table') return 'table';
  if (ref.tag === 'details') return 'details block';
  if (ref.tag === 'li' || steps.includes('li')) return 'list item';
  if (steps.includes('blockquote')) return 'quote';
  return 'paragraph';
}

/** Shared between the surface's object (headingOf) and what it draws. */
interface Store { blocks: Drawn[] }

interface ViewProps extends CommentSurfaceProps {
  doc: ReactNode;
  text: string;
  store: Store;
}

interface Placed { pin: FramePin; top: number; nth: number }

const MarkdownView = forwardRef<CommentSurfaceHandle, ViewProps>(function MarkdownView(
  { doc, text, store, pins, onResolved, onPick, onSelection, onPickMoved, onPin, inert }, ref,
) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<HTMLDivElement>(null);
  const [version, setVersion] = useState(0);
  const [placed, setPlaced] = useState<Placed[]>([]);
  const found = useRef(new Map<string, { block: Drawn; dom: Range }>());
  // The part a composer is open on: its words, and its anchor to find them again by when the file is read again.
  const pick = useRef<Range | null>(null);
  const pickAnchor = useRef<PageAnchor | null>(null);
  const pickMarks = useRef<Range[]>([]);
  const markPick = useCallback((block: Drawn | null, dom: Range | null) => {
    for (const r of pickMarks.current) highlight('pc-md-pick')?.delete(r);
    pickMarks.current = block && dom ? piecesOf(block, dom) : [];
    for (const r of pickMarks.current) highlight('pc-md-pick')?.add(r);
  }, []);
  // The last selection in the file: a press on termag's chip can collapse the live one before it lands.
  const lastSel = useRef<Range | null>(null);
  const dragging = useRef(false);
  const inertRef = useRef(inert);
  inertRef.current = inert;
  // A new function each time PageComments draws: held here, so finding the pick again runs only on a new read.
  const pickMoved = useRef(onPickMoved);
  pickMoved.current = onPickMoved;

  // The blocks, read again whenever the file's text changes (a live edit draws a new document), and when what's drawn
  // changes under the same text: an image loading in place of its link, a code block's Copy saying Copied, or the whole
  // file drawn again (sending to a new session remounts it). So the watch is on this surface's own box, which stays,
  // and the file's root is found again each time; the pins drawn there are this surface's, not the file's.
  useLayoutEffect(() => {
    const host = docRef.current;
    const read = () => {
      const root = host?.querySelector('.md');
      store.blocks = root ? readBlocks(root) : [];
      setVersion(v => v + 1);
    };
    read();
    if (!host || typeof MutationObserver === 'undefined') return;
    const pinsOnly = (r: MutationRecord) => {
      const el = r.target instanceof Element ? r.target : r.target.parentElement;
      return !!el?.closest('.pc-md-pins');
    };
    let frame = 0;
    const mo = new MutationObserver(records => {
      if (frame || records.every(pinsOnly)) return;
      frame = requestAnimationFrame(() => { frame = 0; read(); });
    });
    // aria-busy too: an image that settles as a plain link only loses it, and its text joins the block.
    mo.observe(host, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-busy'] });
    return () => { mo.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [text, store]);

  // Each thread found again: its pin's place, its words marked, and PageComments told.
  const place = useCallback(() => {
    const box = docRef.current?.getBoundingClientRect();
    if (!box) return;
    const perBlock = new Map<Element, number>();
    const out: Placed[] = [];
    for (const pin of pins) {
      const f = found.current.get(pin.key);
      if (!f) continue;
      const nth = perBlock.get(f.block.el) ?? 0;
      perBlock.set(f.block.el, nth + 1);
      out.push({ pin, top: f.block.el.getBoundingClientRect().top - box.top, nth });
    }
    setPlaced(out);
  }, [pins]);
  useLayoutEffect(() => {
    const results = new Map<string, { found: boolean; how: 'quote' | 'fuzzy' | null }>();
    const next = new Map<string, { block: Drawn; dom: Range }>();
    for (const pin of pins) {
      const hit = findMd(pin.anchor, store.blocks.map(b => b.ref));
      const block = hit ? store.blocks[hit.index] : undefined;
      const dom = block ? rangeOf(block, hit!.range) : null;
      if (block && dom) next.set(pin.key, { block, dom });
      results.set(pin.key, { found: !!(block && dom), how: block && dom ? hit!.how : null });
    }
    found.current = next;
    onResolved?.(results);
    place();
    const marks: Array<[Mark, Range]> = [];
    for (const pin of pins) {
      const f = next.get(pin.key);
      if (!f) continue;
      const name: Mark = pin.active ? 'pc-md-active' : pin.resolved ? 'pc-md-resolved' : 'pc-md';
      for (const piece of piecesOf(f.block, f.dom)) marks.push([name, piece]);
    }
    for (const [name, r] of marks) highlight(name)?.add(r);
    return () => { for (const [name, r] of marks) highlight(name)?.delete(r); };
  }, [pins, version, store, onResolved, place]);

  const current = useCallback((): Range | null => {
    const s = document.getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) return null;
    const r = s.getRangeAt(0);
    // Only a selection that starts in the file: one from termag's chrome into it isn't a comment on it.
    return docRef.current?.contains(r.startContainer) ? r : null;
  }, []);
  const report = useCallback(() => {
    if (dragging.current) return;
    // While termag's composer or a field of its own has focus the file takes no presses, and offers no pill.
    if (inertRef.current) { onSelection?.(null); return; }
    const r = current();
    const cut = r ? cutSelection(store.blocks, r) : null;
    if (cut) lastSel.current = r!.cloneRange();
    onSelection?.(cut ? rectOf(cut.dom.getBoundingClientRect()) : null);
  }, [current, onSelection, store]);
  useEffect(() => {
    const up = () => { if (dragging.current) { dragging.current = false; report(); } };
    document.addEventListener('selectionchange', report);
    window.addEventListener('pointerup', up);
    return () => { document.removeEventListener('selectionchange', report); window.removeEventListener('pointerup', up); };
  }, [report]);
  // The open composer's words, found again when the blocks are read again (a live reload, an image showing): its
  // highlight and the composer follow the file's new text, not the old.
  useLayoutEffect(() => {
    const was = pick.current;
    const anchor = pickAnchor.current;
    // A DOM range follows its nodes' removal (it collapses onto their parent), so it can't say it went stale: the words
    // are found again each time.
    if (!was || !anchor) return;
    const hit = findMd(anchor, store.blocks.map(b => b.ref));
    const block = hit ? store.blocks[hit.index] : undefined;
    const dom = block ? rangeOf(block, hit!.range) : null;
    if (!dom) return;
    const same = dom.startContainer === was.startContainer && dom.startOffset === was.startOffset
      && dom.endContainer === was.endContainer && dom.endOffset === was.endOffset;
    if (same) return;
    markPick(block!, dom);
    pick.current = dom;
    pickMoved.current?.(rectOf(dom.getClientRects()[0] ?? dom.getBoundingClientRect()));
  }, [version, store, markPick]);

  // Pins follow the layout: an image loading, the pane resizing. So does the selection's pill: a resize (the comments
  // panel opening) hides it, and it comes back over the words still selected.
  useEffect(() => {
    const el = docRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { place(); if (current()) report(); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [place, current, report]);

  // Scrolling moves the selection's chip and the open composer with the words.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const moved = () => {
      if (pick.current) onPickMoved?.(rectOf(pick.current.getClientRects()[0] ?? pick.current.getBoundingClientRect()));
      else if (current()) report();
    };
    el.addEventListener('scroll', moved, { passive: true });
    return () => el.removeEventListener('scroll', moved);
  }, [current, report, onPickMoved]);

  const endPick = useCallback(() => {
    markPick(null, null);
    pick.current = null;
    pickAnchor.current = null;
  }, [markPick]);
  useEffect(() => endPick, [endPick]);

  useImperativeHandle(ref, () => ({
    reveal: key => found.current.get(key)?.block.el.scrollIntoView({ block: 'center', behavior: 'smooth' }),
    pickSelection: live => {
      // The pill falls back to the last selection (a press on it can collapse the live one); the shortcut takes only
      // what's selected now.
      const r = current() ?? (live ? null : lastSel.current);
      const cut = r ? cutSelection(store.blocks, r) : null;
      if (!cut) return false;
      const anchor: PageAnchor | null = mdAnchor(cut.block.ref, cut.range);
      if (!anchor) return false;
      endPick();
      pick.current = cut.dom;
      pickAnchor.current = anchor;
      markPick(cut.block, cut.dom);
      document.getSelection()?.removeAllRanges();
      lastSel.current = null;
      // The composer opens at the words' first line.
      onPick?.({ anchor, rect: rectOf(cut.dom.getClientRects()[0] ?? cut.dom.getBoundingClientRect()) });
      return true;
    },
    endPick,
  }), [current, store, onPick, endPick]);

  return (
    <div className="pc-md-scroll chat-transcript" ref={scrollRef}>
      <div className="chat-transcript-inner fv" data-kind="markdown">
        <div className="pc-md-doc" ref={docRef} inert={inert || undefined} onPointerDown={() => { dragging.current = true; lastSel.current = null; }}>
          {doc}
          <div className="pc-md-pins">
            {placed.map(({ pin, top, nth }) => (
              // termag's own pin, as the bridge draws one in a page: LaunchPad has no badge that's a button in a margin.
              <button key={pin.key} type="button" className="pc-md-pin" style={{ top, '--pc-nth': nth } as CSSProperties}
                data-active={pin.active || undefined} data-resolved={pin.resolved || undefined}
                data-fresh={pin.fresh || undefined} data-working={pin.working || undefined}
                aria-label={`Comment thread, ${pin.count === 1 ? '1 comment' : `${pin.count} comments`}${pin.resolved ? ', resolved' : ''}`}
                onClick={() => onPin?.(pin.key)}>{pin.count}</button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
});

/**
 * The surface for a Markdown file whose drawn form is `doc` (the file's text drawn with chat/Markdown.tsx and
 * `marks`). `text` is the file's text: a new one is a new version, and its blocks are read again.
 */
export function useMarkdownSurface(text: string, doc: ReactNode): CommentSurface {
  const store = useRef<Store>({ blocks: [] }).current;
  return useMemo<CommentSurface>(() => ({
    framed: false,
    selectionFirst: true,
    render: (props, ref) => <MarkdownView ref={ref} doc={doc} text={text} store={store} {...props} />,
    headingOf: anchor => {
      if (!anchor) return null;
      const hit = findMd(anchor, store.blocks.map(b => b.ref));
      if (!hit) return null;
      for (let i = hit.index; i >= 0; i--) if (HEADING.test(store.blocks[i].ref.tag)) return normalize(store.blocks[i].raw).text;
      return null;
    },
    placeOf: anchor => {
      const hit = anchor ? findMd(anchor, store.blocks.map(b => b.ref)) : null;
      if (!hit) return null;
      const block = store.blocks[hit.index];
      const lines = block.el.getAttribute('data-md-lines');
      return { lines: lines && /^\d+-\d+$/.test(lines) ? lines : null, kind: kindOf(block.ref) };
    },
  }), [text, doc, store]);
}

/** Comments on a Markdown file: its drawn form (`children`, with `marks`) under termag's comment layer. */
export function MarkdownComments({ space, path, title, text, children }: { space: string; path: string; title: string; text: string; children: ReactNode }) {
  const surface = useMarkdownSurface(text, children);
  return <PageComments space={space} path={path} title={title} content={text} surface={surface} />;
}
