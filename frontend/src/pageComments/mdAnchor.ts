// Anchors on a space's Markdown file, and finding each again after the file is edited (
// "Markdown files"). Pure: the markdown surface reads the file's blocks from what termag drew (chat/Markdown.tsx
// with `marks`) and hands them here as MdBlockRef, in reading order.
//
// A comment is on a whole block or on words inside one. Its anchor is today's (PageAnchor): `path` the block's place
// among the rendered blocks, `id` a heading's slug, `quote` the block's text (whole) or the selected words with up to
// 32 characters each side (a passage), `fp` the block's tag and first 120 characters, and `under` the slug of the
// heading before it: its section. On every load each thread is found again, in order:
//
// 1. Exact: its words, in a block of the same tag. For a whole block they are the block's text; for a passage,
//    words inside one. Copies are told apart by the text around the words, then the section, then the place.
// 2. Edited (a whole block only): a block of the same tag in its section whose text is at least 60% alike, the
//    closest first; else the only block of that tag in its section, or the one at its old place there. When no
//    heading has its section's slug any more (the heading was renamed or removed), the closest alike block of its
//    tag anywhere in the file, and nothing less alike.
// 3. Otherwise it's no longer in the file. A passage whose words went is never moved onto other words.
import type { AnchorHow, PageAnchor } from './frameProtocol';

/** One block of the drawn file, as the markdown surface reads it. */
export interface MdBlockRef {
  /** The element's tag: h3…h6, p, div (a code block or a table), and so on. */
  tag: string;
  /** Its place among the drawn blocks: tag[:n] steps from the file's root, joined by `>` (n only past the first). */
  path: string;
  /** Its text as shown. */
  text: string;
  /** The slug of the heading before it (for a heading, the one before that), null before the first. */
  under: string | null;
  /** A heading's own slug, unique in the file; null for anything else. */
  id: string | null;
}

/** Where a thread was found: the block, how, and for words inside it, where they are in its normalized text. */
export interface MdFound {
  index: number;
  how: Extract<AnchorHow, 'quote' | 'fuzzy'>;
  /** The words, as offsets into `normalize(block.text).text`; absent for a whole block. */
  range?: { start: number; end: number };
}

const QUOTE_MAX = 500;
const CONTEXT = 32;
const FP_MAX = 120;
/** How alike an edited whole block's text must be (bigram Dice) to be taken for the commented one. */
const ALIKE = 0.6;

/**
 * `raw` with each run of whitespace one space and the ends trimmed, as a person reads it, and for each character of
 * the result the index of the character it came from in `raw`.
 */
export function normalize(raw: string): { text: string; map: number[] } {
  let text = '';
  const map: number[] = [];
  let space = false;
  for (let i = 0; i < raw.length; i++) {
    if (/\s/.test(raw[i])) { space = text.length > 0; continue; }
    if (space) { text += ' '; map.push(i - 1); space = false; }
    text += raw[i];
    map.push(i);
  }
  return { text, map };
}

/** GitHub's heading slug: lower case, spaces as hyphens, punctuation out. */
export function slug(text: string): string {
  return normalize(text).text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

/**
 * Unique slugs for the headings among `texts`, in order: a repeat gets -1, -2… as on GitHub, past any a heading's own
 * text already took (a second "Notes" after a "Notes 1" is notes-2), so no two sections share one (Bugbot).
 */
export function uniqueSlugs(texts: readonly string[]): string[] {
  const used = new Set<string>();
  const next = new Map<string, number>();
  return texts.map(t => {
    const base = slug(t) || 'section';
    let s = base;
    for (let n = next.get(base) ?? 0; used.has(s); ) s = `${base}-${++n}`;
    if (s !== base) next.set(base, Number(s.slice(base.length + 1)));
    used.add(s);
    return s;
  });
}

/**
 * The anchor for a comment on `block`: the whole block when `range` is absent or covers all its text, else the words
 * at `range` (offsets into its normalized text), cut to what the server keeps.
 */
export function mdAnchor(block: MdBlockRef, range?: { start: number; end: number }): PageAnchor | null {
  const { text } = normalize(block.text);
  if (!text) return null;
  const whole = !range || (range.start <= 0 && range.end >= text.length);
  const fp = { tag: block.tag, text: text.slice(0, FP_MAX) };
  const base: PageAnchor = { v: 1, path: block.path, fp, ...(block.under ? { under: block.under } : {}), ...(block.id ? { id: block.id } : {}) };
  if (whole) return { ...base, quote: { exact: text.slice(0, QUOTE_MAX) } };
  const start = Math.max(0, range.start);
  const end = Math.min(text.length, range.end);
  // Spaces at the ends of a selection aren't words.
  const words = text.slice(start, end);
  const lead = words.length - words.trimStart().length;
  const exact = words.trim().slice(0, QUOTE_MAX);
  if (!exact) return null;
  const at = start + lead;
  const prefix = text.slice(Math.max(0, at - CONTEXT), at);
  const suffix = text.slice(at + exact.length, at + exact.length + CONTEXT);
  return { ...base, quote: { exact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) } };
}

/**
 * Whether an anchor is on a whole block: its quote is its fingerprint's text and more, from the block's start, with
 * no text on either side. A passage always keeps the text around it, so one that starts where its block starts
 * still has a suffix, unless it runs to the block's end, which makes it the whole block (Bugbot).
 */
export function isWhole(a: PageAnchor): boolean {
  const exact = a.quote?.exact;
  const fp = a.fp?.text;
  return !!exact && !!fp && !a.quote?.prefix && !a.quote?.suffix && exact.startsWith(fp);
}

/** Bigram Dice similarity of two texts, 0 to 1. */
export function alike(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) { const g = x.slice(i, i + 2); grams.set(g, (grams.get(g) ?? 0) + 1); }
  let both = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) { both++; grams.set(g, n - 1); }
  }
  return (2 * both) / (x.length - 1 + y.length - 1);
}

/** Where `exact` is in `text`, every place. */
function places(text: string, exact: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(exact); i >= 0 && out.length < 50; i = text.indexOf(exact, i + 1)) out.push(i);
  return out;
}

/** How well the text around words at `at` agrees with the quote's: one point a side, whole or as far as it goes. */
function contextScore(text: string, at: number, q: NonNullable<PageAnchor['quote']>): number {
  let s = 0;
  if (q.prefix) {
    const before = text.slice(Math.max(0, at - q.prefix.length), at);
    if (before === q.prefix) s++;
  } else if (at === 0) s++;
  const end = at + q.exact.length;
  if (q.suffix) {
    if (text.slice(end, end + q.suffix.length) === q.suffix) s++;
  } else if (end === text.length) s++;
  return s;
}

/** The block of `blocks` the anchor is on now, how it was found, and where its words are; null when it's gone. */
export function findMd(anchor: PageAnchor, blocks: readonly MdBlockRef[]): MdFound | null {
  const q = anchor.quote;
  if (!q?.exact) return null;
  const tag = anchor.fp?.tag;
  const norm = blocks.map(b => normalize(b.text).text);
  const whole = isWhole(anchor);
  const sameSection = (b: MdBlockRef) => (b.under ?? null) === (anchor.under ?? null);
  // A tie-break between copies: the section, then the old place, then the first.
  const bonus = (i: number) => (sameSection(blocks[i]) ? 2 : 0) + (blocks[i].path === anchor.path ? 1 : 0) + (anchor.id && blocks[i].id === anchor.id ? 1 : 0);

  // 1. Exact.
  let best: { i: number; at: number; score: number } | null = null;
  for (let i = 0; i < blocks.length; i++) {
    if (tag && blocks[i].tag !== tag) continue;
    const t = norm[i];
    if (whole) {
      if (t.slice(0, QUOTE_MAX) !== q.exact) continue;
      const score = bonus(i);
      if (!best || score > best.score) best = { i, at: 0, score };
      continue;
    }
    for (const at of places(t, q.exact)) {
      const score = contextScore(t, at, q) * 4 + bonus(i);
      if (!best || score > best.score) best = { i, at, score };
    }
  }
  if (best) return whole ? { index: best.i, how: 'quote' } : { index: best.i, how: 'quote', range: { start: best.at, end: best.at + q.exact.length } };
  if (!whole) return null;

  // 2. Edited: a whole block of the same tag in its section, or in the file when its section's heading has gone.
  const ofTag = blocks.map((b, i) => i).filter(i => !tag || blocks[i].tag === tag);
  const sectionGone = !!anchor.under && !blocks.some(b => b.under === anchor.under || b.id === anchor.under);
  const section = sectionGone ? ofTag : ofTag.filter(i => sameSection(blocks[i]));
  if (!section.length) return null;
  // All of the quote the anchor kept (up to 500 characters), so a change past the first 120 still tells blocks
  // that share an opening apart (Bugbot).
  let close: { i: number; score: number } | null = null;
  for (const i of section) {
    const score = alike(q.exact, norm[i].slice(0, QUOTE_MAX));
    if (score >= ALIKE && (!close || score > close.score)) close = { i, score };
  }
  if (close) return { index: close.i, how: 'fuzzy' };
  if (sectionGone) return null;
  if (section.length === 1) return { index: section[0], how: 'fuzzy' };
  const placed = section.find(i => blocks[i].path === anchor.path);
  return placed === undefined ? null : { index: placed, how: 'fuzzy' };
}
