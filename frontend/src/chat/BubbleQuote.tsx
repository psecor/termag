// A quote in a sent message's bubble: one
// line until it's clicked, then the whole quote with a button that shows its
// source in the conversation. The conversation provides the jump
// (QuoteJumpContext); without it (a notice, a test) the quote only opens.
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { IconButton } from '@launchpad-ui/components';
import { LP_THEME } from '../launchpad/theme';
import { ensureLaunchPadSprite } from '../launchpad/sprite';
import { quoteBody, quotePreview } from './quoteReply';

/**
 * Shows a quote's source: the quote's text, the key of the message it's in (its source is before it), and the
 * source's own key when it's known (a quote in the composer remembers where it was taken).
 */
export type QuoteJump = (quote: string, from: string | null, at?: string) => void;

export const QuoteJumpContext = createContext<QuoteJump | null>(null);

/** A quote's text with its inline code drawn as code: the quote keeps markdown's backticks, which read as noise. */
export function QuoteText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`)/);
  return <>{parts.map((p, i) => (p.length > 2 && p.startsWith('`') && p.endsWith('`') ? <code key={i}>{p.slice(1, -1)}</code> : p))}</>;
}

/** `n`: the quote's number in its message, the badge the composer's card for it wore. */
export function BubbleQuote({ text, code, from, n }: { text: string; code: boolean; from: string | null; n: number }) {
  const [open, setOpen] = useState(false);
  // Whether the one-line quote is cut off (measured, and again when its width changes). Only a cut-off quote opens;
  // one that fits has nothing more to show, so it has no toggle, pointer or hover state. An open quote stays a toggle.
  const [cut, setCut] = useState(false);
  const textEl = useRef<HTMLElement>(null);
  const jump = useContext(QuoteJumpContext);
  useEffect(() => { if (jump) void ensureLaunchPadSprite(); }, [jump]);
  // More than one line of words is more than the preview shows, so it opens however short its first line is.
  const more = quoteBody(text).split('\n').filter(l => l.trim()).length > 1;
  const expandable = open || cut || more;
  useEffect(() => {
    const el = textEl.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, text, code, expandable]);
  const preview = quotePreview(text);
  const shown = code ? (open ? quoteBody(text) : preview) : <QuoteText text={open ? quoteBody(text) : preview} />;
  return (
    <div className="sdk-quote" data-open={open || undefined} data-code={code || undefined} data-expandable={expandable || undefined}>
      <span className="chat-quote-n sdk-quote-n" aria-hidden="true">{n}</span>
      {/* Hand-rolled: the text is the quote itself, one line or whole, with no control chrome; LaunchPad's buttons
          draw that chrome around a short label, and its Disclosure wants a heading and a panel. */}
      {expandable ? (
        <button type="button" ref={textEl as React.RefObject<HTMLButtonElement>} className="sdk-quote-text" aria-expanded={open} onClick={() => setOpen(o => !o)}
          aria-label={open ? undefined : `Quote ${n}: ${preview}. Show the whole quote`} title={open ? 'Show less' : undefined}>{shown}</button>
      ) : (
        <span ref={textEl} className="sdk-quote-text">{shown}</span>
      )}
      {/* Always in the grid, so showing or hiding it never changes the text's width (and so never the measure); hidden while a quote is a closed toggle. */}
      {jump && (
        <IconButton icon="arrow-up-thin" size="small" variant="minimal" className={`sdk-quote-jump ${LP_THEME}`}
          aria-label="Show it in the conversation" onPress={() => jump(text, from)} />
      )}
    </div>
  );
}
