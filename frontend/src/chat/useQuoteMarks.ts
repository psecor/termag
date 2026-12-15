// The composer's quotes as inline comments on the transcript:
// each quote's source span gets an accent
// tint and underline (`::highlight(quote-reply)`, never the selection's
// colour) and a numbered marker at its end that matches its card. Hovering a
// card lights its span (`quote-reply-hot`); hovering a span or marker lights
// its card; clicking either moves the cursor to that quote's reply box.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { cssHighlights, keyedSource } from './useQuoteJump';

export const REPLY_HIGHLIGHT = 'quote-reply';
export const HOT_HIGHLIGHT = 'quote-reply-hot';

/** A quote's marker: its number and where its span ends, in the transcript's own coordinates. */
export interface QuoteMark { id: string; n: number; top: number; left: number }

type Rect = { top: number; bottom: number; left: number; right: number };

/** Which quote's span a point is on, if any: the first whose line boxes hold it. */
export function quoteAt(spans: readonly { id: string; rects: readonly Rect[] }[], x: number, y: number): string | null {
  for (const s of spans) {
    if (s.rects.some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) return s.id;
  }
  return null;
}

/** Where a span's marker sits: just past the end of its last line, raised a little. */
export function markAt(rects: readonly Rect[], origin: { top: number; left: number }): { top: number; left: number } | null {
  const last = rects[rects.length - 1];
  return last ? { top: Math.round(last.top - origin.top - 7), left: Math.round(last.right - origin.left + 1) } : null;
}

const lineRects = (r: Range) => [...r.getClientRects()].filter(b => b.width > 0 && b.height > 0);

export function useQuoteMarks({ scroller, inner, quotes, hot, onHover, onPick, deps }: {
  scroller: RefObject<HTMLElement | null>;
  /** The transcript's content box, which the markers are placed in. */
  inner: RefObject<HTMLElement | null>;
  quotes: readonly { id: string; key: string; text: string }[];
  /** The quote whose span and card are lit (a card or a span under the pointer). */
  hot: string | null;
  /** The pointer is over this quote's span, or (null) none. */
  onHover: (id: string | null) => void;
  /** A click on a quote's span: its reply box takes the cursor. */
  onPick: (id: string) => void;
  /** What redraws the transcript (its items, its window). */
  deps: readonly unknown[];
}): QuoteMark[] {
  const [marks, setMarks] = useState<QuoteMark[]>([]);
  const [tick, setTick] = useState(0);
  const spans = useRef<{ id: string; range: Range }[]>([]);
  const hotRef = useRef(hot);
  hotRef.current = hot;
  const handlers = useRef({ onHover, onPick });
  handlers.current = { onHover, onPick };

  const paint = useCallback(() => {
    const css = cssHighlights();
    if (!css) return;
    const lit = spans.current.filter(s => s.id === hotRef.current).map(s => s.range);
    const rest = spans.current.filter(s => s.id !== hotRef.current).map(s => s.range);
    if (rest.length) css.highlights.set(REPLY_HIGHLIGHT, css.make(...rest)); else css.highlights.delete(REPLY_HIGHLIGHT);
    if (lit.length) css.highlights.set(HOT_HIGHLIGHT, css.make(...lit)); else css.highlights.delete(HOT_HIGHLIGHT);
  }, []);

  // Find each quote's source span again whenever the transcript or the quotes change, or the layout moves.
  useLayoutEffect(() => {
    const root = scroller.current;
    const box = inner.current;
    if (!root || !box || !quotes.length) {
      spans.current = [];
      setMarks(m => (m.length ? [] : m));
      return undefined;
    }
    spans.current = quotes.flatMap(q => {
      const found = keyedSource(root, q.text, q.key);
      return found ? [{ id: q.id, range: found.range }] : [];
    });
    const origin = box.getBoundingClientRect();
    const next = spans.current.flatMap(s => {
      const at = markAt(lineRects(s.range), origin);
      return at ? [{ id: s.id, n: quotes.findIndex(q => q.id === s.id) + 1, ...at }] : [];
    });
    setMarks(m => (JSON.stringify(m) === JSON.stringify(next) ? m : next));
    paint();
    const css = cssHighlights();
    return () => { css?.highlights.delete(REPLY_HIGHLIGHT); css?.highlights.delete(HOT_HIGHLIGHT); };
  }, [scroller, inner, quotes, tick, paint, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps

  // The hot one changes: repaint, without looking the spans up again.
  useEffect(() => { paint(); }, [hot, paint]);

  // The transcript's width changes (the side panel, the window): the markers move with their spans.
  useEffect(() => {
    const box = inner.current;
    if (!box || typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(() => setTick(t => t + 1));
    ro.observe(box);
    return () => ro.disconnect();
  }, [inner]);

  // Over a span: its card lights and the pointer says it can be clicked; a plain click (not a drag) picks it.
  useEffect(() => {
    const root = scroller.current;
    if (!root) return undefined;
    let frame = 0;
    let over: string | null = null;
    const hit = (e: MouseEvent) => quoteAt(spans.current.map(s => ({ id: s.id, rects: lineRects(s.range) })), e.clientX, e.clientY);
    const move = (e: MouseEvent) => {
      if (!spans.current.length) return;
      cancelAnimationFrame(frame);
      // Over a marker: it lights its own card (QuoteMarks), past the span's text, so leave it be.
      if (e.target instanceof Element && e.target.closest('.chat-quote-marks')) return;
      frame = requestAnimationFrame(() => {
        const id = hit(e);
        if (id === over) return;
        over = id;
        root.toggleAttribute('data-quote-over', id != null);
        handlers.current.onHover(id);
      });
    };
    // A hit still on its way would light the span again after the pointer left: it's dropped.
    const leave = () => { cancelAnimationFrame(frame); if (over) { over = null; root.removeAttribute('data-quote-over'); handlers.current.onHover(null); } };
    const click = (e: MouseEvent) => {
      if (!spans.current.length || e.button !== 0) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('a, button, input, textarea, summary')) return;
      if (!(document.getSelection()?.isCollapsed ?? true)) return;
      const id = hit(e);
      // After the click is done: a click in the transcript focuses the composer's main box (chat/transcriptFocus.ts).
      if (id) setTimeout(() => handlers.current.onPick(id), 0);
    };
    root.addEventListener('mousemove', move);
    root.addEventListener('mouseleave', leave);
    root.addEventListener('click', click);
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener('mousemove', move);
      root.removeEventListener('mouseleave', leave);
      root.removeEventListener('click', click);
      root.removeAttribute('data-quote-over');
    };
  }, [scroller]);

  return marks;
}
