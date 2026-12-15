// The transcript's side of quote-replies:
// a selection inside one quotable message offers the Reply chip, and R (with
// no modifier, outside any text field or dialog) or the chip quotes it. Esc
// closes the chip, in the capture phase, before the composer's Esc-to-stop
// (useSdkChat) sees it, so closing the chip never stops a turn; an Esc for a
// modal, a field or a widget (⌘K's palette) is left to it.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { selectionQuote } from './quoteReply';

export interface PendingQuote {
  text: string;
  key: string;
  /** Where the selection is on screen, for the chip: its first line's box and the whole selection's. */
  first: { top: number; bottom: number; left: number; right: number };
  box: { top: number; bottom: number; left: number; right: number };
}

/** Whether a key press is the quote shortcut: R alone (Shift allowed), not a held key's repeat. */
export function isQuoteKey(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'repeat' | 'isComposing'>): boolean {
  return e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && !e.isComposing;
}

const TYPING = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
/** Widgets whose own keys include letters (typeahead): a key pressed in one is theirs. */
const WIDGET = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="menubar"], [role="listbox"], [role="combobox"], [role="grid"], [role="tree"], [role="tablist"]';
const MODAL = '[role="dialog"][aria-modal="true"], [role="alertdialog"], dialog[open]';

/**
 * Whether a key belongs to where it was pressed: a field or a widget with its
 * own letter keys, or anything while a modal dialog is open. A listbox merely
 * on the page (a generative-UI SelectList in the transcript) leaves R alone.
 */
export function keyIsTaken(target: EventTarget | null, doc: Document): boolean {
  const el = target instanceof Element ? target : null;
  if (el && (el.closest(TYPING) || (el as HTMLElement).isContentEditable || el.closest(WIDGET))) return true;
  return doc.querySelector(MODAL) != null;
}

function rectOf(r: DOMRect | DOMRectReadOnly) { return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; }

export function useQuoteSelection({ root, onQuote }: {
  root: RefObject<HTMLElement | null>;
  onQuote: (q: { text: string; key: string }) => void;
}): { pending: PendingQuote | null; quote: () => void; dismiss: () => void } {
  const [pending, setPending] = useState<PendingQuote | null>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const quoteRef = useRef(onQuote);
  quoteRef.current = onQuote;

  const read = useCallback((): PendingQuote | null => {
    const el = root.current;
    if (!el) return null;
    const q = selectionQuote(document.getSelection(), el);
    if (!q) return null;
    const rects = [...q.range.getClientRects()].filter(r => r.width > 0);
    const box = q.range.getBoundingClientRect();
    return { text: q.text, key: q.key, first: rectOf(rects[0] ?? box), box: rectOf(box) };
  }, [root]);

  const dismiss = useCallback(() => {
    document.getSelection()?.removeAllRanges();
    setPending(null);
  }, []);

  const quote = useCallback(() => {
    // What's selected now, else what the chip was offered for (a press can collapse the selection first).
    const q = read() ?? pendingRef.current;
    if (!q) return;
    document.getSelection()?.removeAllRanges();
    setPending(null);
    quoteRef.current({ text: q.text, key: q.key });
  }, [read]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => { clearTimeout(timer); timer = setTimeout(() => setPending(read()), 80); };
    const onKey = (e: KeyboardEvent) => {
      // Only Esc meant for the page: a modal (⌘K), a field or a widget open over it gets its own Esc first.
      if (e.key === 'Escape' && pendingRef.current && !e.isComposing && !keyIsTaken(e.target, document)) {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
        return;
      }
      if (!isQuoteKey(e) || keyIsTaken(e.target, document)) return;
      if (!read()) return;
      e.preventDefault();
      e.stopPropagation();
      quote();
    };
    const el = root.current;
    document.addEventListener('selectionchange', update);
    window.addEventListener('keydown', onKey, true);
    el?.addEventListener('scroll', update, { passive: true });
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('keydown', onKey, true);
      el?.removeEventListener('scroll', update);
    };
  }, [read, quote, dismiss, root]);

  return { pending, quote, dismiss };
}
