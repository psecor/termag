// Inline quote-replies:
// select text in the transcript, press R, and the composer takes a quote of it
// with a reply under it. What goes out is plain markdown, `> quote` lines, a
// blank line, the reply, so every engine reads it and a raw-text surface still
// shows it readably. Nothing about a quote is stored beside the message: the
// sent bubble reads its quotes back out of the text, and a quote finds its
// source message by its text, live and from the history alike.

/** A quote is cut to this many characters, at a word, with an ellipsis. */
export const MAX_QUOTE = 1200;

/** One quote in the composer: its markdown, the message it came from, and the reply typed under it. */
export interface ComposerQuote {
  id: string;
  /** The quote as markdown: list items keep their numbers, inline code its backticks, a code block its fence. */
  text: string;
  /** The transcript item it was taken from (`data-quote-key`). */
  key: string;
  reply: string;
}

/** A quote's markdown as blockquote lines: `> ` on every line, a bare `>` for a blank one. */
export function quoteLines(text: string): string {
  return text.split('\n').map(l => (l.trim() ? `> ${l}` : '>')).join('\n');
}

/**
 * The message the composer sends: each quote, a blank line, its reply, a blank
 * line, and so on, then what was typed in the main box. The blank line after a
 * quote matters: without it markdown carries the next line into the quote.
 */
export function composeQuoted(quotes: readonly Pick<ComposerQuote, 'text' | 'reply'>[], tail: string): string {
  const parts = quotes.filter(q => q.text.trim()).map(q => {
    const quoted = quoteLines(q.text.trim());
    const reply = q.reply.trim();
    return reply ? `${quoted}\n\n${reply}` : quoted;
  });
  if (tail.trim()) parts.push(tail.trim());
  return parts.join('\n\n');
}

export type QuoteSegment =
  | { kind: 'quote'; text: string; code: boolean }
  | { kind: 'text'; text: string };

const FENCE = /^\s*(```|~~~)/;

/**
 * A sent message read back into its quotes and the text around them. A run of
 * `>` lines is one quote; a code fence typed outside a quote stays text, `>`
 * lines inside it included.
 */
export function quoteSegments(text: string): QuoteSegment[] {
  const out: { kind: 'quote' | 'text'; lines: string[] }[] = [];
  // The open fence's marker: it closes only on the same character, at least as long, with nothing after it.
  let open: string | null = null;
  for (const line of text.split('\n')) {
    const quoted = open == null && /^ {0,3}>/.test(line);
    if (!quoted) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker && open == null && !(marker[1][0] === '`' && marker[2].includes('`'))) open = marker[1];
      else if (marker && open != null && marker[1][0] === open[0] && marker[1].length >= open.length && !marker[2].trim()) open = null;
    }
    const kind = quoted ? 'quote' : 'text';
    const body = quoted ? line.replace(/^ {0,3}> ?/, '') : line;
    const last = out[out.length - 1];
    if (last?.kind === kind) last.lines.push(body);
    else out.push({ kind, lines: [body] });
  }
  const segments: QuoteSegment[] = [];
  for (const s of out) {
    const t = s.kind === 'quote' ? s.lines.join('\n').trim() : s.lines.join('\n').replace(/^\n+|\n+$/g, '');
    if (!t.trim()) continue;
    segments.push(s.kind === 'quote' ? { kind: 'quote', text: t, code: FENCE.test(t) } : { kind: 'text', text: t });
  }
  return segments;
}

/** Whether a message has a quote in it worth drawing as one. */
export function hasQuote(text: string): boolean {
  return quoteSegments(text).some(s => s.kind === 'quote');
}

/** A quote's code without its fence lines; prose as it is. */
export function quoteBody(text: string): string {
  return FENCE.test(text) ? text.replace(/^\s*(```|~~~)[^\n]*\n?/, '').replace(/\n?\s*(```|~~~)\s*$/, '') : text;
}

/** The quote on one line: its first line with words, the fence left off. */
export function quotePreview(text: string): string {
  return quoteBody(text).split('\n').map(l => l.trim()).find(Boolean) ?? '';
}

/** A selection's text cut to MAX_QUOTE at a word, and whether it was. */
export function clampQuote(text: string, max = MAX_QUOTE): { text: string; trimmed: boolean } {
  const t = text.trim();
  if (t.length <= max) return { text: t, trimmed: false };
  const cut = t.slice(0, max);
  const word = cut.replace(/\s+\S*$/, '');
  const fenced = FENCE.test(t);
  const body = (word.length > max / 2 ? word : cut).trimEnd();
  // A cut code block keeps its closing fence, so what follows it isn't code.
  return { text: fenced ? `${body}\n…\n\`\`\`` : `${body} …`, trimmed: true };
}

// ── Matching a quote to its source ──
// The transcript's text and a quote differ only in markup: the quote has list
// numbers, backticks and fences the rendered text doesn't, and a message's
// markdown has emphasis and links the quote dropped. Both sides drop markup,
// case and every space, so wrapping and list layout never matter.

const dropped = /[\s*_`~]/;

/** A message's markdown or a quote, as matchable text. */
export function matchText(md: string): string {
  return md
    .split('\n')
    .filter(l => !FENCE.test(l))
    .map(l => l.replace(/^\s*(?:>\s?)*/, '').replace(/^\s*(?:#{1,6}\s+|\d+[.)]\s+|[-*+]\s+)/, ''))
    .join('\n')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s*…\s*$/, '')
    .split('')
    .filter(c => !dropped.test(c))
    .join('')
    .toLowerCase();
}

/** A message without the quotes it carries: a reply's quote is not a source (the message it quoted is). */
export function ownWords(text: string): string {
  return quoteSegments(text).filter(s => s.kind === 'text').map(s => s.text).join('\n');
}

/**
 * The newest item whose text holds the quote, among those before `before`
 * (the bubble the quote is in), or any when it is null. `mine`: a message the
 * person sent, whose quotes are an earlier reply's, not a source.
 */
export function quoteSource(items: readonly { key: string; text?: string; mine?: boolean }[], quote: string, before: string | null): string | null {
  const needle = matchText(quote);
  if (!needle) return null;
  let end = items.length;
  if (before) { const i = items.findIndex(it => it.key === before); if (i >= 0) end = i; }
  for (let i = end - 1; i >= 0; i--) {
    const t = items[i].text;
    // A person's message is matched on its own words; the agent's own blockquotes are its words.
    if (t && matchText(items[i].mine ? ownWords(t) : t).includes(needle)) return items[i].key;
  }
  return null;
}

// ── The DOM: a selection to a quote, and a quote back to a range ──

/** The attribute a quotable transcript item carries: its item key. */
export const QUOTE_KEY_ATTR = 'data-quote-key';

/** A transcript code block (Markdown.tsx PlainCodeBlock) and its header (the language and Copy): chrome, not text. */
const BLOCK = '.md-pre';
const CHROME = '.md-pre-head';
/** A bubble's drawn quote (BubbleQuote): the text of an earlier message, not this one's own. */
const QUOTED = '.sdk-quote';

function inline(node: Node): string {
  let s = '';
  node.childNodes.forEach(n => {
    if (n.nodeType === Node.TEXT_NODE) s += n.textContent ?? '';
    else if (n.nodeName === 'BR') s += '\n';
    else if (n.nodeName === 'CODE') s += `\`${n.textContent ?? ''}\``;
    else s += inline(n);
  });
  return s;
}

const INLINE = new Set(['A', 'B', 'CODE', 'EM', 'I', 'S', 'SPAN', 'STRONG', 'DEL', 'MARK', 'SUB', 'SUP', 'KBD', 'BR']);

/** A list item's marker in a quote: its number from the source list (numberItems), else a bullet. */
function itemNumber(li: Element): string {
  const n = li.getAttribute('data-quote-n');
  return n ? `${n}. ` : '- ';
}

/** A cloned selection (`range.cloneContents()`) as markdown, block by block. */
export function fragmentMarkdown(frag: DocumentFragment | Element): string {
  const out: string[] = [];
  let run = '';
  let lastWasItem = false;
  const flush = () => { if (run.trim()) out.push(run.trim()); run = ''; };
  frag.childNodes.forEach(n => {
    if (n.nodeType === Node.TEXT_NODE && !(n.textContent ?? '').trim()) { run += n.textContent; return; }
    if (n.nodeType === Node.TEXT_NODE || INLINE.has(n.nodeName)) {
      lastWasItem = false;
      run += n.nodeType === Node.TEXT_NODE ? n.textContent : n.nodeName === 'CODE' ? `\`${n.textContent ?? ''}\`` : n.nodeName === 'BR' ? '\n' : inline(n);
      return;
    }
    flush();
    const el = n as Element;
    if (el.matches?.(CHROME)) { lastWasItem = false; return; }
    if (el.tagName === 'LI') {
      const line = itemNumber(el) + fragmentMarkdown(el).replace(/\n+/g, ' ').trim();
      if (lastWasItem) out[out.length - 1] += `\n${line}`; else out.push(line);
      lastWasItem = true;
      return;
    }
    lastWasItem = false;
    if (el.tagName === 'OL' || el.tagName === 'UL') {
      const lines = [...el.children].filter(li => li.tagName === 'LI').map(li => itemNumber(li) + fragmentMarkdown(li).replace(/\n+/g, ' ').trim());
      if (lines.length) out.push(lines.join('\n'));
    } else if (el.tagName === 'PRE') {
      out.push(codeBlock(el.textContent ?? '', languageOf(el)));
    } else if (el.tagName === 'BLOCKQUOTE') {
      const inner = fragmentMarkdown(el);
      if (inner) out.push(inner);
    } else {
      const inner = fragmentMarkdown(el);
      if (inner) out.push(inner);
    }
  });
  flush();
  return out.join('\n\n');
}

function languageOf(pre: Element): string {
  const code = pre.querySelector('code');
  const cls = `${code?.className ?? ''} ${pre.className}`;
  // The transcript's code block names its language in its header (Markdown.tsx PlainCodeBlock); `code` is its unnamed one.
  const head = pre.closest(BLOCK)?.querySelector(`${CHROME} > span`)?.textContent?.trim();
  return /\blanguage-([\w+-]+)/.exec(cls)?.[1] ?? pre.getAttribute('data-lang') ?? (head && head !== 'code' ? head : '');
}

function codeBlock(code: string, lang: string): string {
  return `\`\`\`${lang}\n${code.replace(/^\s*\n/, '').replace(/\s+$/, '')}\n\`\`\``;
}

/** The quotable item a node sits in, inside `root`. */
export function quotableOf(node: Node | null, root: Element): Element | null {
  const el = node && (node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement);
  const item = el?.closest(`[${QUOTE_KEY_ATTR}]`) ?? null;
  return item && root.contains(item) ? item : null;
}

/**
 * The selection as a quote: the part of it inside the one quotable item it
 * starts in (a selection across messages keeps the first message's part), as
 * markdown, cut to MAX_QUOTE. Null when there's nothing quotable selected.
 */
export function selectionQuote(sel: Selection | null, root: Element): { text: string; key: string; range: Range; trimmed: boolean } | null {
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0).cloneRange();
  const item = quotableOf(range.startContainer, root) ?? quotableOf(range.endContainer, root);
  if (!item) return null;
  if (!item.contains(range.startContainer)) range.setStart(item, 0);
  if (!item.contains(range.endContainer)) range.setEnd(item, item.childNodes.length);
  if (!range.toString().trim()) return null;
  const common = range.commonAncestorContainer;
  const pre = (common.nodeType === Node.ELEMENT_NODE ? common as Element : common.parentElement)?.closest('pre');
  const md = pre && item.contains(pre)
    ? codeBlock(range.toString(), languageOf(pre))
    : fragmentMarkdown(numberItems(range.cloneContents(), range));
  if (!md.trim()) return null;
  const { text, trimmed } = clampQuote(md);
  return { text, key: item.getAttribute(QUOTE_KEY_ATTR) ?? '', range, trimmed };
}

/**
 * A cloned fragment's list items have lost their lists, and a partial list's
 * clone starts counting again: each numbered item gets its source number
 * (`data-quote-n`), matched by order, since a clone keeps its source's.
 */
function numberItems(frag: DocumentFragment, range: Range): DocumentFragment {
  const common = range.commonAncestorContainer;
  const host = common.nodeType === Node.ELEMENT_NODE ? common as Element : common.parentElement;
  if (!host) return frag;
  const scope = host.closest('ol')?.parentElement ?? host;
  const source = [...scope.querySelectorAll('li')].filter(li => range.intersectsNode(li));
  const cloned = [...frag.querySelectorAll('li')];
  if (source.length !== cloned.length) return frag;
  cloned.forEach((li, i) => {
    const from = source[i];
    const ol = from.parentElement;
    if (ol?.tagName !== 'OL') return;
    const n = (Number(ol.getAttribute('start')) || 1) + [...ol.children].indexOf(from);
    li.setAttribute('data-quote-n', String(n));
  });
  return frag;
}

/** Text as quoteRange compares it: every character matchText keeps, lowercased, without its markup stripped. */
function plainText(text: string): string {
  return text.split('').filter(c => !dropped.test(c)).join('').toLowerCase();
}

/**
 * Where a quote's text is inside an item, as a range, for the highlight: the
 * item's text and the quote matched as matchText does, mapped back to nodes.
 * A code block's header and a bubble's drawn quotes aren't the item's text.
 * The quote is tried without its markup (a quote of the agent's markdown),
 * then as it is (a person's bubble shows their markdown as typed).
 */
export function quoteRange(item: Element, quote: string): Range | null {
  const needles = [...new Set([matchText(quote), plainText(quote)])].filter(Boolean);
  if (!needles.length) return null;
  const doc = item.ownerDocument;
  const walker = doc.createTreeWalker(item, NodeFilter.SHOW_TEXT, {
    acceptNode: n => (n.parentElement?.closest(`${CHROME}, ${QUOTED}`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let hay = '';
  const at: { node: Text; offset: number }[] = [];
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const t = n.data;
    for (let i = 0; i < t.length; i++) {
      if (dropped.test(t[i])) continue;
      // Lowercasing can lengthen a character (İ is two): each one it makes maps back to the same place.
      for (const c of t[i].toLowerCase()) { hay += c; at.push({ node: n, offset: i }); }
    }
  }
  for (const needle of needles) {
    const i = hay.indexOf(needle);
    if (i < 0) continue;
    const first = at[i], last = at[i + needle.length - 1];
    const r = doc.createRange();
    r.setStart(first.node, first.offset);
    r.setEnd(last.node, last.offset + 1);
    return r;
  }
  return null;
}
