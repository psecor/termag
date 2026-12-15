// The comment bridge: the one script
// termag puts into a page before the page's own markup. It runs in the page's
// sandboxed frame, with the page's own scripts, so nothing it says can be
// trusted (frameProtocol.ts reads each message as if the page wrote it), and it
// holds nothing worth stealing: anchors, positions and the theme's colours.
//
// It finds each thread's element again (the anchor's id, structural path,
// quote and fingerprint, then a fuzzy pass), draws the pins and the hover
// overlay in a closed shadow root, and turns a click or a selection into an
// anchor. The composer, the threads and every write stay in termag's own DOM.
//
// pageBridge is turned into the frame's script with Function#toString
// (bridgeScript), so it must be self-contained: no imports, no closures over
// this module, nothing but its argument and the page's globals.
// bridge.test.ts runs it from that string to keep it so.

export interface BridgeTheme {
  accent: string;
  /** Text on the accent (a pin's count). */
  onAccent: string;
  /** The active pin, and the selection chip's text. */
  ink: string;
  /** The selection chip's background. */
  surface: string;
  font: string;
}

export interface BridgeConfig {
  /** Every message's tag, both ways (frameProtocol.ts BRIDGE_TAG). */
  tag: string;
  theme: BridgeTheme;
  /** Hover overlay animation, in ms; 0 when the person asks for reduced motion. */
  motionMs: number;
}

/** What the bridge exposes for its tests; the frame never reads it. */
export interface BridgeInternals {
  anchorForElement: (el: Element, point?: { x: number; y: number }) => Record<string, unknown> | null;
  anchorForRange: (range: Range) => Record<string, unknown> | null;
  resolve: (anchor: Record<string, unknown>) => { el: Element; how: string; range?: Range } | null;
}

export function pageBridge(cfg: BridgeConfig, win: Window & typeof globalThis = window): BridgeInternals {
  const doc = win.document;
  const TAG = cfg.tag;
  const MAX_TEXT_SCAN = 2_000_000;
  const MAX_FUZZY = 3000;
  const SKIP_TEXT = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, TEXTAREA: 0 } as Record<string, number>;

  // ---- posting to termag (the frame's parent's parent: the outer frame only holds this one) ----
  const target = (() => { try { return win.parent && win.parent.parent; } catch { return null; } })();
  function post(type: string, body: Record<string, unknown> = {}) {
    try { target && target.postMessage(Object.assign({ [TAG]: 1, type }, body), '*'); } catch { /* no termag */ }
  }

  // ---- text and structure ----
  function norm(s: string | null | undefined): string {
    return (s || '').replace(/\s+/g, ' ').trim();
  }
  function textOf(el: Element): string {
    return norm(el.textContent);
  }
  function tagOf(el: Element): string {
    return el.tagName.toLowerCase();
  }
  function bodyOf(): Element | null {
    return doc.body;
  }
  function pathOf(el: Element): string | null {
    const body = bodyOf();
    if (!body || el === body || !body.contains(el)) return null;
    const steps: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== body && steps.length < 64) {
      const tag = tagOf(cur);
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(tag)) return null;
      let n = 1;
      for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === cur.tagName) n++;
      steps.unshift(`${tag}:${n}`);
      cur = cur.parentElement;
    }
    return cur === body ? steps.join('>') : null;
  }
  function walkPath(path: string): Element | null {
    let cur: Element | null = bodyOf();
    for (const step of path.split('>')) {
      if (!cur) return null;
      const [tag, nth] = step.split(':');
      let want = nth ? Number(nth) : 1;
      let found: Element | null = null;
      for (let c = cur.firstElementChild; c; c = c.nextElementSibling) {
        if (tagOf(c) === tag && --want === 0) { found = c; break; }
      }
      cur = found;
    }
    return cur;
  }
  function uniqueId(el: Element): string | null {
    const id = el.id;
    if (!id || id.length > 200 || /\s/.test(id)) return null;
    let n = 0;
    doc.querySelectorAll('[id]').forEach(e => { if (e.id === id) n++; });
    return n === 1 ? id : null;
  }
  function fingerprint(el: Element) {
    const cls: string[] = [];
    el.classList.forEach(c => { if (cls.length < 16 && c.length <= 64) cls.push(c); });
    const fp: Record<string, unknown> = { tag: tagOf(el), kids: el.children.length };
    if (cls.length) fp.cls = cls;
    const t = textOf(el).slice(0, 120);
    if (t) fp.text = t;
    return fp;
  }
  /**
   * Up to `n` characters of the page's text just before (or after) a point, whitespace collapsed: the text the
   * resolver reads (the index), without a script's, a style's or termag's own, so a quote's surroundings match where
   * findQuote scores them (Bugbot).
   */
  function around(node: Node, offset: number, side: 'before' | 'after', n: number, ix: TextIndex): string {
    const body = bodyOf();
    if (!body) return '';
    const r = doc.createRange();
    try {
      if (side === 'before') { r.setStart(body, 0); r.setEnd(node, offset); } else { r.setStart(node, offset); r.setEnd(body, body.childNodes.length); }
    } catch { return ''; }
    const s = rangeText(r, ix).replace(/\s+/g, ' ');
    return side === 'before' ? s.slice(-n) : s.slice(0, n);
  }
  /**
   * A range's words as a person reads them: what rangeText gives, with a space where one box (a block, a flex item)
   * ends and the next starts, and ` · ` between table cells and list items. textContent runs a row's cells together
   * ('Phase 1EU customers5%'). Only the thread's name in the list; the quote keeps the resolver's text.
   */
  function readableText(range: Range, ix: TextIndex, max = 1200): string {
    const boxes = new Map<Element, boolean>();
    const isBox = (e: Element) => {
      let v = boxes.get(e);
      if (v === undefined) {
        const d = win.getComputedStyle(e).display;
        v = d !== 'inline' && d !== 'contents' && d !== '';
        boxes.set(e, v);
      }
      return v;
    };
    const boxOf = (n: Text) => {
      for (let p = n.parentElement; p; p = p.parentElement) if (isBox(p)) return p;
      return null;
    };
    let out = '';
    let last: Text | null = null;
    for (const n of ix.nodes) {
      if (out.length > max * 2) break;
      if (!range.intersectsNode(n)) continue;
      const from = n === range.startContainer ? range.startOffset : 0;
      const to = n === range.endContainer ? range.endOffset : n.data.length;
      const s = n.data.slice(from, to);
      if (!s.trim()) { out += s; continue; }
      if (last && boxOf(last) !== boxOf(n)) {
        const cellA = last.parentElement?.closest('td, th, li');
        const cellB = n.parentElement?.closest('td, th, li');
        out += cellA && cellB && cellA !== cellB ? ' · ' : ' ';
      }
      out += s;
      last = n;
    }
    return norm(out).slice(0, max);
  }
  /**
   * The label, when it reads differently from the quote (a row, a card of blocks); else none, the quote serves. Cut
   * where the quote is cut, so it holds exactly the quote's words with only spaces and ' · ' added: what termag
   * (frameProtocol.ts labelFits) and the server keep, so a label can't name other words than the quote (security
   * review, #2613).
   */
  function labelFor(range: Range, exact: string, ix: TextIndex): string | null {
    const sep = /[\s\u00b7]/;
    const want = exact.replace(/[\s\u00b7]+/g, '').length;
    const full = readableText(range, ix);
    let i = 0;
    for (let n = 0; i < full.length && n < want; i++) if (!sep.test(full[i])) n++;
    const label = full.slice(0, i).trim();
    if (!label || label === exact || label.length > 600) return null;
    return label.replace(/[\s\u00b7]+/g, '') === exact.replace(/[\s\u00b7]+/g, '') ? label : null;
  }
  /** An anchor with its label, unless the label would take it past what termag and the server take (4 KiB). */
  function withLabel(a: Record<string, unknown>, label: string | null) {
    if (!label) return;
    const bytes = new TextEncoder().encode(JSON.stringify({ ...a, label })).length;
    if (bytes <= 4096) a.label = label;
  }
  function anchorBase(el: Element) {
    const a: Record<string, unknown> = { v: 1 };
    const id = uniqueId(el);
    if (id) a.id = id;
    const path = pathOf(el);
    if (path) a.path = path;
    a.fp = fingerprint(el);
    return a;
  }

  /** The anchor for an element: its id, path and fingerprint, its text as the quote, and where in it the pin goes. */
  function anchorForElement(el: Element, point?: { x: number; y: number }): Record<string, unknown> | null {
    const body = bodyOf();
    if (!body || el === body || el === doc.documentElement || !body.contains(el)) return null;
    const a = anchorBase(el);
    const exact = textOf(el).slice(0, 200);
    if (exact) {
      const q: Record<string, string> = { exact };
      const ix = textIndex();
      const before = around(el, 0, 'before', 32, ix);
      const after = around(el, el.childNodes.length, 'after', 32, ix);
      if (before.trim()) q.prefix = before;
      if (after.trim()) q.suffix = after;
      a.quote = q;
      const r = doc.createRange();
      r.selectNodeContents(el);
      withLabel(a, labelFor(r, exact, ix));
    }
    if (point) {
      const r = el.getBoundingClientRect();
      // Each axis with a size keeps the click's offset along it; one with none (a straight SVG line's height) is 0.
      // So a pin on a long line, clipped at the frame's edge, sits where the click was, not at a hidden end.
      const along = (p: number, start: number, size: number) => (size > 0 ? Math.min(1, Math.max(0, (p - start) / size)) : 0);
      if (r.width > 0 || r.height > 0) a.at = { x: along(point.x, r.left, r.width), y: along(point.y, r.top, r.height) };
    }
    return a.id || a.path || a.quote ? a : null;
  }

  /** The anchor for a selection: the element around it, and its text as the quote with what comes before and after. */
  /** A range's words as the resolver reads the page: without a script's, a style's or termag's own text. */
  function rangeText(range: Range, ix: TextIndex = textIndex()): string {
    const parts: string[] = [];
    for (const n of ix.nodes) {
      if (!range.intersectsNode(n)) continue;
      const from = n === range.startContainer ? range.startOffset : 0;
      const to = n === range.endContainer ? range.endOffset : n.data.length;
      parts.push(n.data.slice(from, to));
    }
    return parts.join('');
  }
  function anchorForRange(range: Range): Record<string, unknown> | null {
    const ix = textIndex();
    const exact = norm(rangeText(range, ix)).slice(0, 500);
    if (!exact) return null;
    let el: Node | null = range.commonAncestorContainer;
    if (el.nodeType !== 1) el = el.parentElement;
    if (!el || !(el as Element).tagName) return null;
    const body = bodyOf();
    if (el === doc.documentElement) el = body;
    if (!el) return null;
    const a = el === body ? { v: 1 } as Record<string, unknown> : anchorBase(el as Element);
    const q: Record<string, string> = { exact };
    const before = around(range.startContainer, range.startOffset, 'before', 32, ix);
    const after = around(range.endContainer, range.endOffset, 'after', 32, ix);
    if (before.trim()) q.prefix = before;
    if (after.trim()) q.suffix = after;
    a.quote = q;
    withLabel(a, labelFor(range, exact, ix));
    return a;
  }

  // ---- finding an anchor again ----
  function bigrams(s: string): Map<string, number> {
    const m = new Map<string, number>();
    const t = s.toLowerCase();
    for (let i = 0; i < t.length - 1; i++) { const g = t.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); }
    return m;
  }
  /** Sørensen-Dice over character pairs: 1 for the same text, 0 for nothing in common. */
  function dice(a: string, b: string): number {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const x = bigrams(a.slice(0, 200));
    const y = bigrams(b.slice(0, 200));
    let both = 0, nx = 0, ny = 0;
    x.forEach((c, g) => { nx += c; both += Math.min(c, y.get(g) || 0); });
    y.forEach(c => { ny += c; });
    return (2 * both) / (nx + ny);
  }
  function str(v: unknown): string | null {
    return typeof v === 'string' && v ? v : null;
  }
  function fpOf(anchor: Record<string, unknown>): { tag: string | null; cls: string[]; text: string | null; kids: number | null } {
    const f = (anchor.fp && typeof anchor.fp === 'object' ? anchor.fp : {}) as Record<string, unknown>;
    return {
      tag: str(f.tag),
      cls: Array.isArray(f.cls) ? f.cls.filter((c): c is string => typeof c === 'string') : [],
      text: str(f.text),
      kids: typeof f.kids === 'number' ? f.kids : null,
    };
  }
  function quoteOf(anchor: Record<string, unknown>): { exact: string; prefix: string; suffix: string } | null {
    const q = (anchor.quote && typeof anchor.quote === 'object' ? anchor.quote : null) as Record<string, unknown> | null;
    const exact = q && str(q.exact);
    return exact ? { exact, prefix: str(q!.prefix) || '', suffix: str(q!.suffix) || '' } : null;
  }
  /** How much an element still looks like the fingerprint: 0 to 1. */
  function likeness(el: Element, fp: ReturnType<typeof fpOf>, quote: ReturnType<typeof quoteOf>, path: string | null): number {
    if (fp.tag && tagOf(el) !== fp.tag) return 0;
    const text = textOf(el);
    const t = fp.text ? dice(fp.text, text.slice(0, 120)) : 0;
    const q = quote ? dice(quote.exact.slice(0, 200), text.slice(0, 200)) : t;
    let cls = 0;
    if (fp.cls.length) {
      let both = 0;
      fp.cls.forEach(c => { if (el.classList.contains(c)) both++; });
      cls = both / Math.max(fp.cls.length, el.classList.length);
    } else cls = el.classList.length ? 0.5 : 1;
    const kids = fp.kids === null ? 0.5 : 1 - Math.abs(fp.kids - el.children.length) / Math.max(fp.kids, el.children.length, 1);
    const same = path && pathOf(el) === path ? 1 : 0;
    return 0.45 * t + 0.25 * q + 0.15 * cls + 0.1 * kids + 0.05 * same;
  }

  interface TextIndex { text: string; nodes: Text[]; starts: number[] }
  interface QuoteHit { range: Range; pre: boolean; suf: boolean }
  function textIndex(): TextIndex {
    const body = bodyOf();
    const out: TextIndex = { text: '', nodes: [], starts: [] };
    if (!body) return out;
    const walker = doc.createTreeWalker(body, 4 /* SHOW_TEXT */, {
      acceptNode: (n: Node) => {
        for (let p = n.parentElement; p && p !== body; p = p.parentElement) {
          if (SKIP_TEXT[p.tagName] || p === host) return 2; /* FILTER_REJECT */
        }
        return 1; /* FILTER_ACCEPT */
      },
    });
    const parts: string[] = [];
    let len = 0;
    for (let n = walker.nextNode() as Text | null; n && len < MAX_TEXT_SCAN; n = walker.nextNode() as Text | null) {
      out.nodes.push(n);
      out.starts.push(len);
      parts.push(n.data);
      len += n.data.length;
    }
    out.text = parts.join('');
    return out;
  }
  function pointAt(ix: TextIndex, offset: number): { node: Text; offset: number } | null {
    let lo = 0, hi = ix.starts.length - 1;
    if (hi < 0) return null;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ix.starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return { node: ix.nodes[lo], offset: Math.min(offset - ix.starts[lo], ix.nodes[lo].data.length) };
  }
  /**
   * The quote in the page's text, whitespace-insensitive; of several, the one whose surroundings match best. `pre` and
   * `suf` say whether the text on each side of it still reads as saved (a side saved empty agrees only where it's
   * still empty), so a caller can weigh the match against others.
   */
  function findQuote(quote: NonNullable<ReturnType<typeof quoteOf>>, ix: TextIndex, within?: Element): QuoteHit | null {
    const words = quote.exact.split(' ').filter(Boolean).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!words.length) return null;
    let re: RegExp;
    try { re = new RegExp(words.join('\\s+'), 'g'); } catch { return null; }
    // Inside one element: only the stretch of the page's text its own nodes hold (they're contiguous), so a match
    // must lie wholly inside it and earlier copies elsewhere don't spend its budget (Bugbot, Devin).
    let lo = 0;
    let hi = ix.text.length;
    if (within) {
      let first = -1, last = -1;
      for (let i = 0; i < ix.nodes.length; i++) if (within.contains(ix.nodes[i])) { if (first < 0) first = i; last = i; }
      if (first < 0) return null;
      lo = ix.starts[first];
      hi = ix.starts[last] + ix.nodes[last].data.length;
    }
    const hay = lo === 0 && hi === ix.text.length ? ix.text : ix.text.slice(lo, hi);
    let best: { start: number; end: number; score: number; pre: boolean; suf: boolean } | null = null;
    let m: RegExpExecArray | null;
    let seen = 0;
    const side = (saved: string | undefined, found: string) => (saved ? dice(norm(saved), found) : 0.5);
    const agrees = (saved: string | undefined, found: string, d: number) => (saved ? d >= 0.6 : !found);
    while ((m = re.exec(hay)) && seen++ < 200) {
      const start = lo + m.index;
      const end = start + m[0].length;
      const before = norm(ix.text.slice(Math.max(0, start - 64), start)).slice(-32);
      const after = norm(ix.text.slice(end, end + 64)).slice(0, 32);
      const p = side(quote.prefix, before);
      const q = side(quote.suffix, after);
      if (!best || p + q > best.score) best = { start, end, score: p + q, pre: agrees(quote.prefix, before, p), suf: agrees(quote.suffix, after, q) };
      if (m[0].length === 0) re.lastIndex++;
    }
    if (!best) return null;
    const s = pointAt(ix, best.start);
    const e = pointAt(ix, best.end);
    if (!s || !e) return null;
    const r = doc.createRange();
    try { r.setStart(s.node, s.offset); r.setEnd(e.node, e.offset); } catch { return null; }
    return { range: r, pre: best.pre, suf: best.suf };
  }
  function elementOfRange(r: Range, tag: string | null): Element | null {
    let el: Node | null = r.commonAncestorContainer;
    if (el.nodeType !== 1) el = el.parentElement;
    if (!el) return null;
    if (tag) {
      let cur: Element | null = el as Element;
      for (let i = 0; cur && i < 8; i++, cur = cur.parentElement) if (tagOf(cur) === tag) return cur;
    }
    return el as Element;
  }
  /**
   * The element a passage is pinned to and picked as: its common ancestor, or, when that's the body or the document
   * (a passage across two top-level sections, or one starting in the body's bare text), the element holding the
   * first of its words that sit in an element: not the body, and never a script, style, template or an element the
   * passage only passes over (a <br>, an empty one). Never the whole page; null when no element holds any of it.
   */
  function pinElement(r: Range, tag: string | null): Element | null {
    const page = (e: Element | null) => !e || e === bodyOf() || e === doc.documentElement;
    const el = elementOfRange(r, tag);
    if (!page(el)) return el;
    const walker = doc.createTreeWalker(bodyOf() || doc.documentElement, 4 /* NodeFilter.SHOW_TEXT */);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const holder = n.parentElement;
      if (page(holder) || !r.intersectsNode(n) || !(n as Text).data.trim()) continue;
      if (holder!.closest('script,style,template,noscript') || holder === host || host.contains(holder)) continue;
      return holder;
    }
    return null;
  }

  /**
   * Where an anchor is now: by its id (the same tag), its path (the same tag and
   * still like its text), its quote, then the element most like its
   * fingerprint. Null when nothing is close enough: the thread is then "No
   * longer on the page".
   */
  function resolve(anchor: Record<string, unknown>, ix?: TextIndex): { el: Element; how: string; range?: Range } | null {
    const fp = fpOf(anchor);
    const quote = quoteOf(anchor);
    const id = str(anchor.id);
    const path = str(anchor.path);
    const body = bodyOf();
    if (!body) return null;
    const usable = (el: Element | null): el is Element => !!el && el !== body && body.contains(el) && !(host.contains(el));
    let index = ix;
    const text = () => (index ??= textIndex());
    const byId = id ? doc.getElementById(id) : null;
    const idHit = usable(byId) && (!fp.tag || tagOf(byId) === fp.tag) ? byId : null;
    const byPath = path ? walkPath(path) : null;
    // The element at the path, of the same tag: where to look for the words first. Where it still reads like the
    // fingerprint, the words in it are the comment's. Where it doesn't (or there's no fingerprint: a chip pick), the
    // path may name another element now, so its copy of the words counts only if the text on one side of them still
    // reads as saved. An introduction added before the words leaves what follows them, so they stay rather than go to
    // another copy whose opening matches better; a paragraph inserted above, repeating the words, takes the path but
    // neither side, so the original keeps them (Devin, both). A copy elsewhere that agrees on both sides doesn't
    // outrank one side at the path: with identical cards, the next one has the commented card's surroundings and
    // text exactly, and only the path tells them apart (Devin).
    const pathTagged = usable(byPath) && (!fp.tag || tagOf(byPath) === fp.tag) ? byPath : null;
    const vouched = !!pathTagged && !!fp.text && dice(fp.text, textOf(pathTagged).slice(0, 120)) >= 0.6;
    const pathHit = pathTagged && (!fp.text || vouched) ? pathTagged : null;
    const sides = (h: QuoteHit | null) => (h ? Number(h.pre) + Number(h.suf) : 0);
    // With a quote, the words are the authority: an id or path counts only where its element holds them whole (so of
    // two cards with the same words, the one named), then the words wherever they are. Once the words are gone, an
    // id or path alone is evidence only for a comment on a whole element (its quote is that element's own text, as
    // its fingerprint's is: a heading rewritten under the same id). A passage's, or a chip pick's, which has no
    // fingerprint, isn't: a deleted paragraph's path names the next one now. It goes to the fingerprint pass below,
    // else to "No longer on the page" (Devin, security review).
    // A whole element's fingerprint text is termag's, not the page's: the frame keeps its quote's first 120 characters
    // there (frameProtocol.ts pickedAnchor), so the path's text check and the likeness pass compare against the words
    // the person saw. The id alone takes no text check, so a heading rewritten under its id keeps its thread (comments
    // survive edits). What that leaves: a page that forges a pick naming an id of its own moves
    // that comment there once the quoted words are gone from it (security review, #2346).
    const wholeElement = !quote || (!!fp.text && norm(quote.exact).startsWith(norm(fp.text)));
    if (quote) {
      const named = idHit && findQuote(quote, text(), idHit);
      if (idHit && named) return { el: idHit, how: 'id', range: named.range };
      const atPath = pathTagged && findQuote(quote, text(), pathTagged);
      if (pathTagged && atPath && (vouched || sides(atPath) > 0)) return { el: pathTagged, how: 'path', range: atPath.range };
      const anywhere = findQuote(quote, text());
      const el = anywhere && pinElement(anywhere.range, fp.tag);
      if (anywhere && usable(el)) return { el, how: 'quote', range: anywhere.range };
    }
    if (wholeElement) {
      if (idHit) return { el: idHit, how: 'id' };
      if (pathHit) return { el: pathHit, how: 'path' };
    }
    if (fp.tag) {
      const all = body.getElementsByTagName(fp.tag);
      let best: Element | null = null;
      let bestScore = 0;
      for (let i = 0; i < all.length && i < MAX_FUZZY; i++) {
        const el = all[i];
        if (!usable(el)) continue;
        const s = likeness(el, fp, quote, path);
        if (s > bestScore) { bestScore = s; best = el; }
      }
      if (best && bestScore >= 0.5) return { el: best, how: 'fuzzy' };
    }
    return null;
  }

  // ---- the layer: a closed shadow root no page CSS or script reaches into ----
  const host = doc.createElement('termag-comment-layer');
  host.setAttribute('style', 'all:initial!important;position:absolute!important;left:0!important;top:0!important;width:0!important;height:0!important;'
    + 'overflow:visible!important;z-index:2147483647!important;pointer-events:none!important;display:block!important;contain:none!important');
  const root = host.attachShadow({ mode: 'closed' });
  const t = cfg.theme;
  const ms = Math.max(0, Math.min(400, cfg.motionMs | 0));
  // A pin's tip (its bottom-left corner, the 3px one) is this far in from its left edge, at its bottom: the point it marks.
  const PIN_TIP_X = 4;
  const PIN_H = 24;
  const style = doc.createElement('style');
  // The overlay is termag's drop overlay, solid: the accent border, radius and tint (chat.css .chat-drop-overlay).
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .ov { position: absolute; left: 0; top: 0; width: 0; height: 0; pointer-events: none; opacity: 0;
      border: 2px solid ${t.accent}; border-radius: 8px; background: color-mix(in srgb, ${t.accent} 10%, transparent);
      transition: transform ${ms}ms cubic-bezier(.2,.7,.2,1), width ${ms}ms cubic-bezier(.2,.7,.2,1), height ${ms}ms cubic-bezier(.2,.7,.2,1), opacity 90ms linear;
      will-change: transform, width, height; contain: strict; }
    .ov.on { opacity: 1; }
    .ov.picked { background: color-mix(in srgb, ${t.accent} 16%, transparent); }
    .pin { position: absolute; left: 0; top: 0; pointer-events: auto; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
      min-width: 24px; height: 24px; padding: 0 7px; border-radius: 12px 12px 12px 3px; border: 2px solid #fff;
      background: ${t.accent}; color: ${t.onAccent}; font: 700 11.5px/1 ${t.font}; box-shadow: 0 2px 8px rgba(0,0,0,.28);
      transform-origin: ${PIN_TIP_X}px 100%; transition: scale 120ms ease-out; user-select: none; }
    /* A pin is placed by left and top (placePins), never a transform: the scale property applies outside transform,
       so it would scale a placing translate too and throw the pin down and right of the cursor. Its
       transform-origin is its tip, the point it marks, so a hover or a pop grows it there and it never moves. */
    .pin:hover { scale: 1.08; }
    .pin:focus-visible { outline: 2px solid ${t.ink}; outline-offset: 2px; }
    .pin.resolved { background: #8a8f98; }
    .pin.active { background: ${t.ink}; color: #fff; }
    .pin.fresh { animation: pop 600ms ease-out 2; }
    .pin.working { box-shadow: 0 0 0 3px color-mix(in srgb, ${t.accent} 40%, transparent), 0 2px 8px rgba(0,0,0,.28); }
    @keyframes pop { 40% { scale: 1.35; } }
    .hl { position: absolute; pointer-events: none; border-radius: 2px; background: color-mix(in srgb, ${t.accent} 26%, transparent); }
    @media (prefers-reduced-motion: reduce) { .ov, .pin { transition: none; } .pin.fresh { animation: none; } }
  `;
  root.appendChild(style);
  const overlay = doc.createElement('div');
  overlay.className = 'ov';
  root.appendChild(overlay);
  const pinLayer = doc.createElement('div');
  root.appendChild(pinLayer);
  const hlLayer = doc.createElement('div');
  root.appendChild(hlLayer);
  function mount() {
    if (!host.isConnected) doc.documentElement.appendChild(host);
  }
  mount();

  // ---- state from termag ----
  interface Pin { key: string; anchor: Record<string, unknown>; count: number; resolved: boolean; active: boolean; fresh: boolean; working?: boolean }
  let pins: Pin[] = [];
  let found = new Map<string, { el: Element; how: string; range?: Range }>();
  const pinEls = new Map<string, HTMLElement>();
  let commenting = false;
  let picked: Element | null = null;
  let lastReport = '';

  /** Termag's coordinates for a viewport rect: the host sits at the document's origin, so the difference is all it takes. */
  function local(r: DOMRect) {
    const h = host.getBoundingClientRect();
    return { x: r.left - h.left, y: r.top - h.top, w: r.width, h: r.height };
  }

  function placeOverlay(el: Element | null) {
    if (!el) { overlay.classList.remove('on'); return; }
    const r = local(el.getBoundingClientRect());
    const pad = 3;
    overlay.style.transform = `translate3d(${r.x - pad}px, ${r.y - pad}px, 0)`;
    overlay.style.width = `${r.w + pad * 2}px`;
    overlay.style.height = `${r.h + pad * 2}px`;
    overlay.classList.add('on');
  }

  function placePins() {
    const seen = new Set<string>();
    hlLayer.textContent = '';
    for (const p of pins) {
      const hit = found.get(p.key);
      if (!hit) continue;
      seen.add(p.key);
      let el = pinEls.get(p.key);
      if (!el) {
        el = doc.createElement('div');
        el.className = 'pin';
        el.setAttribute('role', 'button');
        el.tabIndex = 0;
        const key = p.key;
        el.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); post('pin', { key }); }, true);
        // A pin is pressed from the keyboard too (Tab to it, Enter or Space).
        el.addEventListener('keydown', e => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault(); e.stopPropagation(); post('pin', { key });
        }, true);
        pinLayer.appendChild(el);
        pinEls.set(p.key, el);
      }
      el.textContent = String(p.count);
      el.setAttribute('aria-label', `Comment thread, ${p.count} ${p.count === 1 ? 'comment' : 'comments'}${p.resolved ? ', resolved' : ''}${p.working === true ? ', with an agent' : ''}`);
      el.className = `pin${p.resolved ? ' resolved' : ''}${p.active ? ' active' : ''}${p.fresh ? ' fresh' : ''}${p.working === true ? ' working' : ''}`;
      const r = local(hit.el.getBoundingClientRect());
      const at = p.anchor.at as { x?: unknown; y?: unknown } | undefined;
      const ax = at && typeof at.x === 'number' ? at.x : 1;
      const ay = at && typeof at.y === 'number' ? at.y : 0;
      const x = r.x + Math.min(r.w, Math.max(0, r.w * ax)) - PIN_TIP_X;
      const y = r.y + Math.min(r.h, Math.max(0, r.h * ay)) - PIN_H;
      // left and top, not transform: see .pin's style.
      el.style.left = `${Math.max(0, x)}px`;
      el.style.top = `${Math.max(0, y)}px`;
      if (p.active && hit.range) {
        const rects = hit.range.getClientRects();
        for (let i = 0; i < rects.length && i < 40; i++) {
          const q = local(rects[i]);
          const d = doc.createElement('div');
          d.className = 'hl';
          d.style.cssText = `left:${q.x}px;top:${q.y}px;width:${q.w}px;height:${q.h}px`;
          hlLayer.appendChild(d);
        }
      }
    }
    pinEls.forEach((el, key) => { if (!seen.has(key)) { el.remove(); pinEls.delete(key); } });
  }

  function resolveAll() {
    const ix = pins.some(p => p.anchor.quote) ? textIndex() : undefined;
    const next = new Map<string, { el: Element; how: string; range?: Range }>();
    const results: Array<{ key: string; found: boolean; how: string | null }> = [];
    for (const p of pins) {
      let hit: ReturnType<typeof resolve> = null;
      try { hit = resolve(p.anchor, ix); } catch { hit = null; }
      if (hit) next.set(p.key, hit);
      results.push({ key: p.key, found: !!hit, how: hit ? hit.how : null });
    }
    found = next;
    placePins();
    const report = JSON.stringify(results);
    if (report !== lastReport) { lastReport = report; post('resolved', { results }); }
  }

  // Layout changes move pins; DOM changes (a page that renders itself, an edit reloading) can move anchors.
  let frame = 0;
  function schedule(what: 'place' | 'resolve') {
    if (what === 'resolve') pendingResolve = true;
    if (frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      mount();
      if (pendingResolve) { pendingResolve = false; resolveAll(); } else placePins();
      if (picked) { placeOverlay(picked); reportMoved(); }
    });
  }
  let pendingResolve = false;
  let mutateTimer = 0;
  try {
    new win.MutationObserver(records => {
      if (records.every(r => host.contains(r.target) || r.target === host)) return;
      win.clearTimeout(mutateTimer);
      mutateTimer = win.setTimeout(() => schedule('resolve'), 200);
    }).observe(doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['id', 'class'] });
  } catch { /* no observer */ }
  win.addEventListener('resize', () => schedule('place'));
  // A scroll inside the page (an overflow box) moves its elements under the host; the document's own scroll moves both.
  // The document's own scroll moves the picked part under termag's composer, which lives outside the page.
  doc.addEventListener('scroll', e => { if (e.target !== doc) schedule('place'); else reportMoved(); }, { capture: true, passive: true });
  try { new win.ResizeObserver(() => schedule('place')).observe(doc.documentElement); } catch { /* none */ }

  // ---- hover and pick, while termag is in comment mode ----
  let hoverEl: Element | null = null;
  let hoverFrame = 0;
  let pendingHover: Element | null = null;
  function commentable(el: EventTarget | null): Element | null {
    if (!el || !(el as Element).tagName) return null;
    const e = el as Element;
    if (e === host || host.contains(e)) return null;
    if (e === doc.documentElement || e === doc.body) return null;
    return e;
  }
  doc.addEventListener('pointermove', e => {
    if (!commenting || picked) return;
    pendingHover = commentable(e.target);
    if (hoverFrame) return;
    hoverFrame = win.requestAnimationFrame(() => {
      hoverFrame = 0;
      if (pendingHover === hoverEl) return;
      hoverEl = pendingHover;
      placeOverlay(hoverEl);
    });
  }, { capture: true, passive: true });
  doc.addEventListener('pointerleave', () => { if (commenting && !picked) { hoverEl = null; placeOverlay(null); } }, true);

  function selectionRange(): Range | null {
    // A frame that has gone (its timer fired after it was removed) has no selection.
    const sel = typeof win.getSelection === 'function' ? win.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const r = sel.getRangeAt(0);
    return norm(r.toString()) ? r : null;
  }
  /** The first line of a selection that is in view, for where termag opens its composer. */
  function visibleLine(range: Range): DOMRect | null {
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r.bottom > 0 && r.top < win.innerHeight && r.right > 0 && r.left < win.innerWidth && r.width > 0) return r;
    }
    return rects.length ? rects[0] : null;
  }
  // How termag keeps its composer on the picked part as the page moves under it (a reflow, a resize, a scroll): a
  // passage's visible line, measured again (its words may wrap elsewhere while its element stays put), or the place
  // at the same offset from the picked element. Sent whole each time, never as a change, so nothing drifts.
  let track: { range: Range } | { ox: number; oy: number; w: number; h: number } | null = null;
  let lastPlace = '';
  let movedFrame = 0;
  let settleTimer = 0;
  function trackedPlace(): { x: number; y: number; w: number; h: number } | null {
    if (!picked || !track) return null;
    try {
      if ('range' in track) {
        const r = visibleLine(track.range);
        return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      }
      const b = picked.getBoundingClientRect();
      return { x: b.left + track.ox, y: b.top + track.oy, w: track.w, h: track.h };
    } catch { return null; }
  }
  function reportMoved() {
    if (!picked || movedFrame) return;
    movedFrame = win.requestAnimationFrame(() => {
      movedFrame = 0;
      const p = trackedPlace();
      if (!p) return;
      const key = [p.x, p.y, p.w, p.h].map(n => Math.round(n)).join(',');
      if (key === lastPlace) return;
      lastPlace = key;
      post('moved', { rect: p });
      // Once more, a second after the last move: termag may have dropped one in a burst (its budget is per second),
      // and this one, in the next second, puts the composer where the part came to rest (Devin).
      win.clearTimeout(settleTimer);
      settleTimer = win.setTimeout(() => { const q = trackedPlace(); if (q) post('moved', { rect: q }); }, 1000);
    });
  }
  function sendPick(anchor: Record<string, unknown> | null, el: Element | null, place?: DOMRect | null, point?: { x: number; y: number }, range?: Range) {
    if (!anchor || !el) return;
    picked = el;
    placeOverlay(el);
    // The element is what's highlighted. Where termag puts the composer: the click's own point when there is one
    // (a stroke can take a click inside the frame while its line's box is outside it), else the selection's line.
    const r = place || el.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    const at = point ? { x: point.x - 1, y: point.y - 1, w: 2, h: 2 } : { x: r.left, y: r.top, w: r.width, h: r.height };
    track = range ? { range: range.cloneRange() } : { ox: at.x - b.left, oy: at.y - b.top, w: at.w, h: at.h };
    lastPlace = [at.x, at.y, at.w, at.h].map(n => Math.round(n)).join(',');
    post('pick', { anchor, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, ...(point ? { point } : {}) });
  }
  // While commenting, a click picks what it lands on and does nothing else: no link, button or page handler runs.
  const swallow = (e: Event) => {
    if (!commenting) return;
    const el = commentable(e.target);
    if (!el && e.target !== doc.body) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  win.addEventListener('click', e => {
    if (!commenting) return;
    swallow(e);
    if (picked) return;
    const range = selectionRange();
    if (range) { const a = anchorForRange(range); sendPick(a, a ? pinElement(range, null) : null, visibleLine(range), undefined, range); return; }
    const el = commentable(e.target);
    // The anchor keeps the click's offset in the element (for its pin); the pick also carries the click's point, where
    // termag opens the composer. A click from the keyboard (Enter on a button: no clicks counted) has no pointer, so
    // it has neither, and the composer opens by the element.
    const point = e.detail > 0 ? { x: e.clientX, y: e.clientY } : undefined;
    if (el) sendPick(anchorForElement(el, point), el, null, point);
  }, true);
  for (const type of ['auxclick', 'dblclick', 'submit', 'contextmenu']) win.addEventListener(type, swallow, true);

  // ---- links into the page itself ----
  // The page's document is about:srcdoc, but its base URL is termag's (a srcdoc frame inherits its parent's), so a
  // link to "#step-3" resolves to termag's URL plus a fragment: a navigation to another document, which the outer
  // frame's frame-src 'none' blocks (the browser's "This content is blocked" page). A click on a link into the page
  // itself goes instead to the same fragment of the document's own URL: a fragment navigation, which fetches nothing,
  // so the browser scrolls, sets :target and fires hashchange as it would ("#" and "#top" to the top, an id, then an
  // <a name>). It replaces the history entry, so termag's Back still leaves the file. Every other link is left alone,
  // and stays blocked.
  //
  // This acts as the link's default action, so after the page's own handlers, and on the link as they leave it (a
  // handler may change its href). A page that handles the click itself (preventDefault: its own smooth scroll, a
  // router) keeps it. The capture listener only notes the click; a listener of that click's own, added at the end of
  // each node's listeners on its path, acts at the last node the event reaches (the window, or where a page's
  // handler stopped it), unless the page has prevented it by then. Comment mode's capture (above) stops the click
  // before it gets here.
  const XLINK = 'http://www.w3.org/1999/xlink';
  function hrefOf(el: Element): string | null {
    return el.getAttribute('href') ?? el.getAttributeNS(XLINK, 'href');
  }
  /**
   * Whether a click on this element inside a link is the element's, not the link's. Measured in Chromium and WebKit:
   * a checkbox, radio, file or color input, a details' summary, a label with a control and
   * a form's submit or reset keep the click; a button or input with no form to submit, a label with no control, a
   * text field and a select leave it to the link, which the browser follows (Bugbot, twice).
   */
  function keepsClick(el: Element): boolean {
    const name = el.localName;
    if (name === 'input') {
      const type = ((el as HTMLInputElement).type || '').toLowerCase();
      if (/^(checkbox|radio|file|color)$/.test(type)) return true;
      return /^(submit|reset|image)$/.test(type) && !!(el as HTMLInputElement).form;
    }
    if (name === 'button') {
      const type = ((el as HTMLButtonElement).type || 'submit').toLowerCase();
      return (type === 'submit' || type === 'reset') && !!(el as HTMLButtonElement).form;
    }
    if (name === 'label') return !!(el as HTMLLabelElement).control;
    if (name === 'summary') return !!el.parentElement && el.parentElement.localName === 'details';
    return false;
  }
  /** The link a click activates, as the browser picks it: the first element on its path that takes the click. */
  function activatedLink(path: EventTarget[]): Element | null {
    for (const n of path) {
      const el = n as Element;
      if (!el || el.nodeType !== 1) continue;
      const name = el.localName;
      if (name === 'a' || name === 'area') { if (hrefOf(el) !== null) return el; continue; }
      if (keepsClick(el)) return null;
    }
    return null;
  }
  /** The fragment a link into this page goes to ('' for a bare "#"), or null for any other link. */
  function samePageFragment(link: Element): string | null {
    const raw = hrefOf(link);
    // A link the page's handler removed is still followed (measured), so it still goes to its fragment (Devin).
    if (raw === null || link.hasAttribute('download')) return null;
    // Its own target, else, for an HTML link, the first <base target> (base-uri 'none' bars a base href, not a
    // target: Bugbot). Chromium follows an SVG link in its frame whatever the base says (Devin).
    let target = link.getAttribute('target');
    if (target === null && link.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      const b = doc.querySelector('base[target]');
      target = b ? b.getAttribute('target') : null;
    }
    const tgt = (target || '').trim().toLowerCase();
    if (tgt && tgt !== '_self') return null;
    let url: string;
    let base: string;
    try { url = new URL(raw, doc.baseURI).href; base = new URL(doc.baseURI).href; } catch { return null; }
    const hash = url.indexOf('#');
    if (hash < 0) return null;
    const cut = base.indexOf('#');
    return url.slice(0, hash) === (cut < 0 ? base : base.slice(0, cut)) ? url.slice(hash + 1) : null;
  }
  /** The fragment navigation: the document's own URL (about:srcdoc), so nothing is fetched and the browser scrolls. */
  function goToFragment(frag: string) {
    try { win.location.replace(`${win.location.href.split('#')[0]}#${frag}`); } catch { /* stays put: never the blocked page */ }
  }
  win.addEventListener('click', e => {
    if (commenting || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const path = (typeof e.composedPath === 'function' ? e.composedPath() : [e.target, win]).filter(Boolean) as EventTarget[];
    const link = activatedLink(path);
    if (!link) return;
    // This click's own listener, so a click a page's handler dispatches meanwhile (a menu's close button) has its own
    // and leaves this one's alone (Devin).
    let done = false;
    const finish = () => { if (done) return; done = true; for (const n of path) n.removeEventListener('click', late); };
    const late = (ev: Event) => {
      if (done || ev !== e) return;
      if (ev.defaultPrevented) { finish(); return; }
      // Not the last node yet: a later one acts, unless a handler here stopped the event (then this is the last).
      if (ev.currentTarget !== win && !ev.cancelBubble) return;
      finish();
      // Read now, as the page's handlers left the link (Devin): its href may point elsewhere since the capture.
      const frag = samePageFragment(link);
      if (frag === null) return;
      ev.preventDefault();
      goToFragment(frag);
    };
    for (const n of path) n.addEventListener('click', late);
    // Gone once the dispatch is over, even where the page stopped the event before any of them ran.
    win.setTimeout(finish, 0);
  }, true);

  // Outside comment mode, a selection is offered to termag, which shows its own Comment chip over the frame.
  let selTimer = 0;
  doc.addEventListener('selectionchange', () => {
    win.clearTimeout(selTimer);
    selTimer = win.setTimeout(() => {
      if (commenting) return;
      const r = selectionRange();
      if (!r) { post('selection', { rect: null }); return; }
      const b = r.getBoundingClientRect();
      post('selection', { rect: { x: b.left, y: b.top, w: b.width, h: b.height } });
    }, 120);
  });

  win.addEventListener('keydown', e => {
    // Escape always goes to termag (it may be presenting): kept from the page only while termag is commenting.
    // One step per press, as termag's own handler: a held key's repeats go nowhere (Bugbot).
    // An IME's Escape that cancels a conversion is the field's: never passed on, nor kept from it (Devin).
    if (e.key === 'Escape' && (e.isComposing || e.keyCode === 229)) return;
    if (e.key === 'Escape') { if (commenting || picked) e.preventDefault(); if (!e.repeat) post('escape'); return; }
    // termag's shortcuts, pressed in the page: a keydown in this frame never reaches termag's document, so they're
    // passed on, with whether a field of the page had focus (termag does nothing then) and nothing else.
    // Ctrl+Shift+C turns comment mode on or off (a plain C is the page's: it types), N moves to the next thread.
    // A page's script can forge either; a forged one only does that, and nothing posts until the person sends.
    if (e.repeat || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    const key = k === 'c' && e.ctrlKey && e.shiftKey ? 'c' : k === 'n' && !e.ctrlKey ? 'n' : null;
    if (key) post('key', { key, editing: editable(e) });
  }, true);
  /** Whether a key went to a field: an input, textarea, select or editable text, one in an open shadow root included. */
  function editable(e: Event): boolean {
    const t = ((typeof e.composedPath === 'function' && e.composedPath()[0]) || e.target) as HTMLElement | null;
    if (!t || !t.tagName) return false;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return true;
    if (typeof t.isContentEditable === 'boolean') return t.isContentEditable;
    // isContentEditable, spelled out, where a browser (or jsdom) doesn't have it: the nearest valid value, any case
    // (an invalid one inherits, Devin).
    for (let el: Element | null = t; el; el = el.parentElement) {
      const v = el.getAttribute('contenteditable')?.toLowerCase();
      if (v === '' || v === 'true' || v === 'plaintext-only') return true;
      if (v === 'false') return false;
    }
    return false;
  }

  // ---- messages from termag: only its own window (the outer frame's parent) is listened to ----
  win.addEventListener('message', e => {
    if (e.source !== target) return;
    const m = e.data as Record<string, unknown> | null;
    if (!m || typeof m !== 'object' || m[TAG] !== 1) return;
    if (m.type === 'mode') {
      commenting = m.commenting === true;
      picked = null;
      hoverEl = null;
      placeOverlay(null);
      doc.documentElement.style.cursor = commenting ? 'crosshair' : '';
    } else if (m.type === 'pins' && Array.isArray(m.pins)) {
      pins = (m.pins as Pin[]).filter(p => p && typeof p.key === 'string' && p.anchor && typeof p.anchor === 'object').slice(0, 1000);
      resolveAll();
    } else if (m.type === 'reveal' && typeof m.key === 'string') {
      const hit = found.get(m.key);
      if (hit) hit.el.scrollIntoView({ block: 'center', behavior: ms ? 'smooth' : 'auto' });
    } else if (m.type === 'pickSelection') {
      const range = selectionRange();
      const a = range && anchorForRange(range);
      if (range && a) sendPick(a, pinElement(range, null), visibleLine(range), undefined, range);
    }
  });

  post('ready');
  return { anchorForElement, anchorForRange, resolve: a => resolve(a) };
}

/**
 * The frame's script: pageBridge as text, called with `cfg`. Neither may hold
 * `</script` or `<!--`, which would end or change the script element.
 */
export function bridgeScript(cfg: BridgeConfig): string {
  return `(${pageBridge.toString()})(${JSON.stringify(cfg)});`
    .replace(/<\/(script)/gi, '<\\/$1')
    .replace(/<!--/g, '<\\!--');
}
