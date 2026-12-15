// The page frame: how termag shows an
// HTML page from a space with its own scripts running and comments on it,
// without the page reaching termag or the network.
//
// Two frames, both sandbox="allow-scripts" and never allow-same-origin, so
// each has an opaque origin: no termag cookies, storage, DOM or API.
//
//   outer  holds nothing but the inner frame, and no script. Its CSP is the
//          page's (a srcdoc frame inherits it), with frame-src 'none', which stops the
//          page navigating its own frame to a URL that carries data out:
//          a frame's navigations are checked against its parent's frame-src,
//          and the page can't change the outer frame's policy. (A frame's own
//          CSP can't stop it navigating itself: location, a link, a meta
//          refresh all leave. Verified in Chromium; see the doc.)
//   inner  the page, behind PAGE_CSP: its inline scripts run, and nothing
//          loads or connects anywhere (default-src 'none', no connect, no
//          remote scripts, styles, images, fonts or media, no frames, workers,
//          forms or base). The sandbox adds no popups, modals, top navigation,
//          downloads or pointer lock.
//
// The bridge (bridge.ts) runs first in the inner frame, beside the page's own
// scripts, so a page can forge anything it posts. readBridgeMessage below
// reads each message as if the page wrote it: from that one window only, a
// known type, every field checked, and nothing it carries acts on its own:
// anchors and positions, a pin pressed, Escape. The composer and every write
// are in termag's DOM.
import { bridgeScript, type BridgeTheme } from './bridge';

/** How long after termag asks for the selection's anchor a pick is taken without comment mode (PageFrame.tsx). */
export const ASKED_PICK_MS = 2000;

export const BRIDGE_TAG = 'termagPageBridge';

/** Both frames' sandbox. Never add allow-same-origin, allow-popups, allow-forms or allow-top-navigation. */
export const PAGE_FRAME_SANDBOX = 'allow-scripts';

/**
 * Both frames' permissions policy: no clipboard either way (WebKit let a sandboxed frame write it). The rest of
 * the powerful features (camera, microphone, geolocation, …) are off for a cross-origin frame unless allowed.
 */
export const FRAME_ALLOW = "clipboard-write 'none'; clipboard-read 'none'";

/** The page's own policy: scripts written into it run; nothing is fetched, connected or framed. */
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "manifest-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/**
 * The outer frame's. A srcdoc frame inherits its parent's policy on top of its own, so this must allow what the
 * page needs (its inline scripts) or they wouldn't run; it is the page's policy. The outer frame has no script of
 * its own, and the page can't reach it (another opaque origin). Its frame-src 'none' is what holds the page's
 * navigations: they are checked against the parent's frame-src.
 */
export const OUTER_CSP = PAGE_CSP;

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A colour or font from termag's theme, safe inside the bridge's CSS: no characters that could end a declaration or the style. */
export function safeCss(v: string, fallback: string): string {
  const s = v.trim();
  return s && s.length <= 200 && !/[;{}<>\\@]/.test(s) ? s : fallback;
}

export function bridgeTheme(read: (name: string) => string): BridgeTheme {
  return {
    accent: safeCss(read('--accent'), '#425eff'),
    onAccent: '#ffffff',
    // The active pin sits on the page, whatever termag's theme: dark on its white border reads on light and dark pages alike.
    ink: '#1e2024',
    surface: safeCss(read('--bg-elevated'), '#ffffff'),
    font: safeCss(read('--font-ui'), 'system-ui, sans-serif'),
  };
}

/**
 * Past a byte-order mark, whitespace and comments from `at`, left to right: each comment ends at its first `-->`
 * (an unclosed one runs to the end). Linear, so no page can make it backtrack.
 */
function skipTrivia(html: string, at: number): number {
  let i = at;
  if (i === 0 && html.charCodeAt(0) === 0xfeff) i = 1;
  for (;;) {
    while (i < html.length && /\s/.test(html[i])) i++;
    if (!html.startsWith('<!--', i)) return i;
    const close = html.indexOf('-->', i + 4);
    i = close < 0 ? html.length : close + 3;
  }
}

const HTML_SPACE = /[\t\n\f\r ]/;

/**
 * The end of the tag `name` starting exactly at `at` (just past its `>`), or -1, reading its attributes as the HTML
 * tokenizer does: a value is quoted only when its first character after `=` is a quote, so a `>` inside a quoted
 * value is the value's, and an apostrophe inside an unquoted one (O'Reilly) is just a character. A tag that doesn't
 * close within 4096 characters doesn't count.
 */
function tagAt(html: string, at: number, name: string): number {
  if (!new RegExp(`^<${name}(?=[\\s/>])`, 'i').test(html.slice(at, at + name.length + 2))) return -1;
  const end = Math.min(html.length, at + 4096);
  let i = at + name.length + 1;
  const skipSpace = () => { while (i < end && (HTML_SPACE.test(html[i]) || html[i] === '/')) i++; };
  while (i < end) {
    skipSpace();
    if (i >= end) return -1;
    if (html[i] === '>') return i + 1;
    // An attribute name: up to space, =, > or /.
    while (i < end && !HTML_SPACE.test(html[i]) && html[i] !== '=' && html[i] !== '>' && html[i] !== '/') i++;
    while (i < end && HTML_SPACE.test(html[i])) i++;
    if (html[i] !== '=') continue;
    i++;
    while (i < end && HTML_SPACE.test(html[i])) i++;
    const q = html[i];
    if (q === '"' || q === "'") {
      const close = html.indexOf(q, i + 1);
      if (close < 0 || close >= end) return -1;
      i = close + 1;
    } else {
      // Unquoted: to the next space or the tag's end.
      while (i < end && !HTML_SPACE.test(html[i]) && html[i] !== '>') i++;
    }
  }
  return -1;
}

/** Where the page's doctype ends (after any leading comments and whitespace), or 0 when it has none. */
export function doctypeEnd(html: string): number {
  const end = tagAt(html, skipTrivia(html, 0), '!doctype');
  return end < 0 ? 0 : end;
}

/**
 * Where termag's policy and bridge go: just inside the page's own `<head>` when it opens with one (after the
 * doctype and an `<html>` tag), so the head keeps its attributes; else after the doctype, or at the very start.
 * Either way they come before anything the page wrote that could run or load.
 */
export function injectionPoint(html: string): number {
  const doctype = doctypeEnd(html);
  let at = skipTrivia(html, doctype);
  const htmlTag = tagAt(html, at, 'html');
  if (htmlTag > 0) at = skipTrivia(html, htmlTag);
  const head = tagAt(html, at, 'head');
  if (head > 0) return head;
  return doctype;
}

/**
 * The page as the inner frame loads it: its own markup unchanged, with the
 * policy and the bridge put first (inside its head, or after its doctype, so its
 * rendering mode and its head's attributes stay its own). A policy the page adds
 * itself only narrows this one.
 */
export function pageDocument(html: string, theme: BridgeTheme, motionMs: number): string {
  const head = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(PAGE_CSP)}">`
    + '<meta http-equiv="x-dns-prefetch-control" content="off">'
    + `<script>${bridgeScript({ tag: BRIDGE_TAG, theme, motionMs })}</script>`;
  const at = injectionPoint(html);
  return html.slice(0, at) + head + html.slice(at);
}

/** The outer frame's document: the inner frame filling it, with the page as its srcdoc. */
export function outerDocument(inner: string, title: string): string {
  return '<!doctype html><html><head>'
    + `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(OUTER_CSP)}">`
    + '<style>html,body{margin:0;height:100%;overflow:hidden;background:#fff}iframe{display:block;border:0;width:100%;height:100%}</style>'
    + `</head><body><iframe sandbox="${PAGE_FRAME_SANDBOX}" allow="${escapeAttr(FRAME_ALLOW)}" title="${escapeAttr(title)}" referrerpolicy="no-referrer" srcdoc="${escapeAttr(inner)}"></iframe></body></html>`;
}

// ---- what the bridge may say ----

export interface FrameRect { x: number; y: number; w: number; h: number }
export type AnchorHow = 'id' | 'path' | 'quote' | 'fuzzy';

export type BridgeMessage =
  | { type: 'ready' }
  | { type: 'resolved'; results: Array<{ key: string; found: boolean; how: AnchorHow | null }> }
  | { type: 'pick'; anchor: PageAnchor; rect: FrameRect; point?: { x: number; y: number } }
  | { type: 'selection'; rect: FrameRect | null }
  | { type: 'moved'; rect: FrameRect }
  | { type: 'pin'; key: string }
  | { type: 'escape' }
  | { type: 'key'; key: 'c' | 'n'; editing: boolean };

/** An anchor as the server takes it (backend services/pageComments/pageComments.ts parseAnchor). */
export interface PageAnchor {
  v: 1;
  id?: string;
  path?: string;
  quote?: { exact: string; prefix?: string; suffix?: string };
  /** The quote's words as a person reads them (a row's cells apart): the thread's name, only beside a quote. */
  label?: string;
  fp?: { tag: string; cls?: string[]; text?: string; kids?: number };
  at?: { x: number; y: number };
  /** On a Markdown file: the slug of the heading before its block, the section it's in (mdAnchor.ts). */
  under?: string;
}

const HOWS = new Set<AnchorHow>(['id', 'path', 'quote', 'fuzzy']);
const TAG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const STEP_RE = /^[a-z][a-z0-9-]{0,31}(:[1-9][0-9]{0,4})?$/;

/** The most a label holds: the quote's 500 characters, with the spaces and ' · ' that set its parts apart. */
export const LABEL_MAX = 600;

/**
 * Whether a label is only the quote as a person reads it: the same characters once spaces and ' · ' are taken out of
 * both (backend services/pageComments/pageComments.ts keeps the same rule). A label naming other words is never kept
 * nor shown, so the name a person confirms is the quote that termag keeps and the agent is sent (security review,
 * #2613).
 */
export function labelFits(label: string, exact: string): boolean {
  const key = (s: string) => s.replace(/[\s\u00b7]+/g, '');
  return key(label) !== '' && key(label) === key(exact);
}

function capped(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined;
}

/**
 * An anchor the frame proposes, kept only when it passes the server's rules
 * (the server checks again): known fields, each typed and sized. Null otherwise.
 */
export function readAnchor(v: unknown): PageAnchor | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const a: PageAnchor = { v: 1 };
  const id = capped(o.id, 200);
  if (id && !/\s/.test(id)) a.id = id;
  const path = capped(o.path, 1000);
  if (path) {
    const steps = path.split('>');
    if (steps.length > 64 || !steps.every(s => STEP_RE.test(s))) return null;
    a.path = path;
  }
  if (o.quote && typeof o.quote === 'object') {
    const q = o.quote as Record<string, unknown>;
    const exact = capped(q.exact, 500);
    if (exact) {
      a.quote = { exact };
      const prefix = capped(q.prefix, 64);
      const suffix = capped(q.suffix, 64);
      if (prefix) a.quote.prefix = prefix;
      if (suffix) a.quote.suffix = suffix;
      const label = capped(o.label, LABEL_MAX);
      if (label && labelFits(label, exact)) a.label = label;
    }
  }
  if (o.fp && typeof o.fp === 'object') {
    const f = o.fp as Record<string, unknown>;
    if (typeof f.tag !== 'string' || !TAG_RE.test(f.tag)) return null;
    a.fp = { tag: f.tag };
    if (Array.isArray(f.cls)) {
      const cls = f.cls.slice(0, 16).map(c => capped(c, 64)).filter((c): c is string => !!c);
      if (cls.length) a.fp.cls = cls;
    }
    const text = capped(f.text, 160);
    if (text) a.fp.text = text;
    if (Number.isSafeInteger(f.kids) && (f.kids as number) >= 0 && (f.kids as number) <= 100000) a.fp.kids = f.kids as number;
  }
  if (o.at && typeof o.at === 'object') {
    const at = o.at as Record<string, unknown>;
    const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
    if (ok(at.x) && ok(at.y)) a.at = { x: at.x, y: at.y };
  }
  if (!a.id && !a.path && !a.quote) return null;
  // UTF-8 bytes, as the server counts (parseAnchor's Buffer.byteLength), not UTF-16 units.
  return new TextEncoder().encode(JSON.stringify(a)).length <= 4096 ? a : null;
}

function readRect(v: unknown): FrameRect | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? Math.max(-1e6, Math.min(1e6, x)) : null);
  const x = n(r.x), y = n(r.y), w = n(r.w), h = n(r.h);
  return x === null || y === null || w === null || h === null ? null : { x, y, w: Math.max(0, w), h: Math.max(0, h) };
}

/**
 * A message from the bridge, or null. `keys` are the pins termag sent: a
 * result or a press naming any other key is dropped.
 */
export function readBridgeMessage(data: unknown, keys: ReadonlySet<string>): BridgeMessage | null {
  if (!data || typeof data !== 'object') return null;
  const m = data as Record<string, unknown>;
  if (m[BRIDGE_TAG] !== 1) return null;
  switch (m.type) {
    case 'ready': return { type: 'ready' };
    case 'escape': return { type: 'escape' };
    case 'moved': {
      // Where the open pick's place is now (the page reflowed or scrolled): a rect, as a pick's.
      const rect = readRect(m.rect);
      return rect ? { type: 'moved', rect } : null;
    }
    // c (Ctrl+Shift+C) or n, and whether a field of the page had focus: nothing else. Forgeable: a forged c only turns
    // comment mode on or off, and nothing posts until the person writes and sends.
    case 'key': return (m.key === 'c' || m.key === 'n') && typeof m.editing === 'boolean' ? { type: 'key', key: m.key, editing: m.editing } : null;
    case 'pin': return typeof m.key === 'string' && keys.has(m.key) ? { type: 'pin', key: m.key } : null;
    case 'selection': {
      if (m.rect === null) return { type: 'selection', rect: null };
      const rect = readRect(m.rect);
      return rect ? { type: 'selection', rect } : null;
    }
    case 'pick': {
      const anchor = readAnchor(m.anchor);
      const rect = readRect(m.rect);
      if (!anchor || !rect) return null;
      // A click's point, when it has one: kept only if it's a pair of finite numbers, as a rect's corners are.
      const pt = m.point && typeof m.point === 'object' ? readRect({ ...(m.point as object), w: 0, h: 0 }) : null;
      return pt ? { type: 'pick', anchor, rect, point: { x: pt.x, y: pt.y } } : { type: 'pick', anchor, rect };
    }
    case 'resolved': {
      if (!Array.isArray(m.results)) return null;
      const results: Array<{ key: string; found: boolean; how: AnchorHow | null }> = [];
      for (const r of m.results.slice(0, 1000)) {
        if (!r || typeof r !== 'object') continue;
        const o = r as Record<string, unknown>;
        if (typeof o.key !== 'string' || !keys.has(o.key) || typeof o.found !== 'boolean') continue;
        results.push({ key: o.key, found: o.found, how: o.found && HOWS.has(o.how as AnchorHow) ? o.how as AnchorHow : null });
      }
      return { type: 'resolved', results };
    }
    default: return null;
  }
}

/** A pin as termag sends it to the bridge: the thread's key, its anchor, how many comments, and how to draw it. */
export interface FramePin {
  key: string;
  anchor: PageAnchor;
  count: number;
  resolved: boolean;
  active: boolean;
  fresh: boolean;
  /** Sent to an agent and being worked on: the pin wears a ring. */
  working?: boolean;
}

/** Messages to the bridge. They carry no comment text: a page has no need of it. */
export type ToBridge =
  | { type: 'mode'; commenting: boolean }
  | { type: 'pins'; pins: FramePin[] }
  | { type: 'reveal'; key: string }
  | { type: 'pickSelection' };

export function toBridge(m: ToBridge): Record<string, unknown> {
  return { [BRIDGE_TAG]: 1, ...m };
}

/** The most bridge messages a second; more are dropped unread, before anything looks inside them (a page can flood them). */
export const MESSAGES_PER_SECOND = 120;
/**
 * How often termag acts on each kind a second, after that: a page can post as fast as it likes, but a flood of
 * picks, pins or escapes must not turn into as many state changes. `resolved` and `selection` are coalesced to
 * the latest per animation frame instead.
 */
export const ACTS_PER_SECOND: Readonly<Record<string, number>> = { ready: 2, pick: 4, pin: 8, escape: 4, key: 6 };

/** The budget for one page's messages: `admit` before reading one at all, `act` before acting on its kind. */
export function messageGate(now: () => number = () => Date.now(), perSecond = MESSAGES_PER_SECOND, acts = ACTS_PER_SECOND) {
  let second = -1;
  let count = 0;
  let kinds: Record<string, number> = {};
  const tick = () => {
    const s = Math.floor(now() / 1000);
    if (s !== second) { second = s; count = 0; kinds = {}; }
  };
  return {
    admit(): boolean { tick(); return ++count <= perSecond; },
    act(type: string): boolean {
      tick();
      const cap = acts[type];
      if (cap === undefined) return true;
      kinds[type] = (kinds[type] ?? 0) + 1;
      return kinds[type] <= cap;
    },
  };
}

export interface ViewBox { left: number; top: number; right: number; bottom: number }

/** One axis of a rect cut to [lo, hi]: its overlap, or null. A side of no size (a line) is kept where it lies inside. */
function clampAxis(start: number, size: number, lo: number, hi: number): [number, number] | null {
  if (size <= 0) return start >= lo && start <= hi ? [start, 0] : null;
  const s = Math.max(start, lo);
  const e = Math.min(start + size, hi);
  return e > s ? [s, e - s] : null;
}

/**
 * A rect cut to a box (the page frame's), or null when nothing of it is inside: a page can't place termag's chip
 * outside its own frame. A line with no height (SVG text, some line boxes) or no width is kept where it lies inside
 * the box, so its pick still opens the composer (Bugbot).
 */
export function clampRect(r: FrameRect, box: ViewBox): FrameRect | null {
  const x = clampAxis(r.x, r.w, box.left, box.right);
  const y = clampAxis(r.y, r.h, box.top, box.bottom);
  return x && y ? { x: x[0], y: y[0], w: x[1], h: y[1] } : null;
}

const normText = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * What termag keeps of a pick, which the page may have forged whole (security review, #2346). The id and path stay:
 * they say which of several copies of the words it is, and keep a comment on its element when the element's text is
 * rewritten (comments survive edits). Everything else is the quote the composer shows, or comes
 * from it.
 *
 * - The chip's pick is a passage: it must have its words, and keeps only them with the id and path.
 * - A comment-mode pick of a whole element (no quote, or a quote that is its element's own text, which is how the
 *   resolver tells them apart): its fingerprint's text is the quote's first 120 characters, as the bridge makes it,
 *   never the page's own; its tag, classes and child count stay, for the likeness pass. The pin's place in it (`at`)
 *   is the click's point in the element's box, which is where termag opens the composer, never the page's own `at`.
 * - A comment-mode pick of a passage keeps its element's fingerprint, which the likeness pass needs to find an edited
 *   passage again (it can't come from the quote), and has no `at`.
 */
export function pickedAnchor(
  anchor: PageAnchor,
  via: 'chip' | 'comment',
  rect: FrameRect,
  point?: { x: number; y: number },
): PageAnchor | null {
  const q = anchor.quote;
  const kept: PageAnchor = { v: 1, ...(anchor.id ? { id: anchor.id } : {}), ...(anchor.path ? { path: anchor.path } : {}), ...(q ? { quote: q } : {}), ...(q && anchor.label ? { label: anchor.label } : {}) };
  if (via === 'chip') return q ? kept : null;
  const fp = anchor.fp;
  const whole = !q || (!!fp?.text && normText(q.exact).startsWith(normText(fp.text)));
  if (fp && !whole) kept.fp = fp;
  else if (fp) {
    kept.fp = { tag: fp.tag, ...(fp.cls ? { cls: fp.cls } : {}), ...(fp.kids !== undefined ? { kids: fp.kids } : {}) };
    const text = q && normText(q.exact).slice(0, 120);
    if (text) kept.fp.text = text;
  }
  if (whole && point && (rect.w > 0 || rect.h > 0)) {
    // As the bridge measures it: the offset along each side with a size, 0 along one with none.
    const along = (p: number, start: number, size: number) => (size > 0 ? Math.min(1, Math.max(0, (p - start) / size)) : 0);
    kept.at = { x: along(point.x, rect.x, rect.w), y: along(point.y, rect.y, rect.h) };
  }
  return kept;
}

