// A quote's way back to its source: the
// newest message before the quote's own bubble whose text holds it. Drawn,
// it scrolls to the middle and its span lights up for a moment; in the chat's
// history but not drawn (above the transcript's window), the window opens to
// it first; not in what's loaded at all, a note says so.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ChatGroup, ChatItem } from './sdkChat';
import type { QuoteJump } from './BubbleQuote';
import { QUOTE_KEY_ATTR, quoteRange, quoteSource } from './quoteReply';

/** The CSS highlight a jump lights its span with (chat.css `::highlight(quote-jump)`). */
export const JUMP_HIGHLIGHT = 'quote-jump';
const JUMP_MS = 2400;
const NOTE_MS = 4000;

type Highlights = { set(name: string, h: unknown): void; delete(name: string): void };

/** The page's CSS highlights, where the browser has them (not jsdom, nor an older Safari). */
export function cssHighlights(): { highlights: Highlights; make: (...r: Range[]) => unknown } | null {
  const css = (globalThis as { CSS?: { highlights?: Highlights } }).CSS;
  const H = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  return css?.highlights && H ? { highlights: css.highlights, make: (...r) => new H(...r) } : null;
}

/** The drawn item with this key, if it holds the quote. */
export function keyedSource(root: Element, quote: string, key: string): { item: Element; range: Range } | null {
  const item = root.querySelector(`[${QUOTE_KEY_ATTR}="${CSS.escape(key)}"]`);
  const range = item ? quoteRange(item, quote) : null;
  return item && range ? { item, range } : null;
}

/** Where a quote is: the drawn item before `from` (in document order) that holds it, newest first. */
export function drawnSource(root: Element, quote: string, from: string | null): { item: Element; range: Range } | null {
  const all = [...root.querySelectorAll(`[${QUOTE_KEY_ATTR}]`)];
  const own = from ? all.findIndex(el => el.getAttribute(QUOTE_KEY_ATTR) === from) : -1;
  const before = own >= 0 ? all.slice(0, own) : all;
  for (let i = before.length - 1; i >= 0; i--) {
    const range = quoteRange(before[i], quote);
    if (range) return { item: before[i], range };
  }
  return null;
}

export function useQuoteJump({ chatKey, scroller, items, groups, reveal, release }: {
  /** The conversation: a note or a reveal on its way belongs to it alone. */
  chatKey: string;
  scroller: RefObject<HTMLElement | null>;
  items: readonly ChatItem[];
  groups: readonly ChatGroup[];
  /** Opens the transcript's window to the group at this index, when it's above what's drawn. */
  reveal: (groupIndex: number) => void;
  /** Stops the transcript following new output (useFollowBottom release), so a jump up stays where it went. */
  release: () => void;
}): { jump: QuoteJump | null; note: string | null } {
  const [note, setNote] = useState<string | null>(null);
  // A reveal on its way, and the chat it was asked in: it never jumps in another one.
  const pending = useRef<{ quote: string; from: string | null; at?: string; chat: string } | null>(null);
  const timers = useRef<{ light?: ReturnType<typeof setTimeout>; note?: ReturnType<typeof setTimeout> }>({});
  useEffect(() => () => { clearTimeout(timers.current.light); clearTimeout(timers.current.note); }, []);
  useEffect(() => { pending.current = null; clearTimeout(timers.current.note); setNote(null); }, [chatKey]);

  // With the source's key (`at`), only that message will do; else the newest drawn one holding the quote.
  const show = useCallback((quote: string, from: string | null, at?: string): boolean => {
    const root = scroller.current;
    const found = root ? (at ? keyedSource(root, quote, at) : drawnSource(root, quote, from)) : null;
    if (!found) return false;
    const target = found.range.startContainer.parentElement ?? found.item;
    // At once, not smoothly: a smooth scroll's first steps are still near the bottom, where following resumes.
    release();
    target.scrollIntoView?.({ block: 'center' });
    const css = cssHighlights();
    if (css) {
      css.highlights.set(JUMP_HIGHLIGHT, css.make(found.range));
      clearTimeout(timers.current.light);
      timers.current.light = setTimeout(() => css.highlights.delete(JUMP_HIGHLIGHT), JUMP_MS);
    }
    return true;
  }, [scroller, release]);

  const say = useCallback((text: string) => {
    setNote(text);
    clearTimeout(timers.current.note);
    timers.current.note = setTimeout(() => setNote(null), NOTE_MS);
  }, []);

  const jump = useCallback<QuoteJump>((quote, from, at) => {
    // A known source still in the history is revealed, never swapped for another message saying the same.
    const known = at && items.some(it => it.key === at) ? at : undefined;
    if (show(quote, from, known)) return;
    const key = known ?? quoteSource(items.filter(it => it.kind === 'text' || it.kind === 'user').map(it => ({ key: it.key, text: 'text' in it ? it.text : undefined, mine: it.kind === 'user' })), quote, from);
    const group = key ? groups.findIndex(g => (g.kind === 'reply' ? g.items.some(it => it.key === key) : g.item.key === key)) : -1;
    if (group < 0) { say("Couldn't find that message: it's earlier than what's loaded here, or was compacted away."); return; }
    pending.current = { quote, from, at: key ?? undefined, chat: chatKey };
    reveal(group);
  }, [show, items, groups, reveal, say, chatKey]);

  // Once the window has opened to the source, the jump goes on.
  useLayoutEffect(() => {
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    // The layout effect runs before the chat-change reset (an effect): a reveal asked in the last chat stops here.
    if (p.chat !== chatKey) return;
    if (!show(p.quote, p.from, p.at)) say("Couldn't find that message in the conversation.");
  });

  return { jump, note };
}

