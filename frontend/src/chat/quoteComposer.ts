// The composer's quote-replies: the quotes
// a person has taken from the transcript, each with the reply typed under it,
// kept per chat beside its draft (chat/useHandedDraft.ts) so switching
// sessions or reloading keeps them. They become one markdown message only on
// send (chat/quoteReply.ts composeQuoted).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ComposerQuote } from './quoteReply';

export const QUOTES_PREFIX = 'termag.chat.quotes.';

type QuoteStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): QuoteStorage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function isQuote(q: unknown): q is ComposerQuote {
  const v = q as Partial<ComposerQuote> | null;
  return !!v && typeof v.id === 'string' && typeof v.text === 'string' && typeof v.key === 'string' && typeof v.reply === 'string';
}

export function readQuotes(store: QuoteStorage | null, chatKey: string): ComposerQuote[] {
  try {
    const raw = store?.getItem(QUOTES_PREFIX + chatKey);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter(isQuote) : [];
  } catch { return []; }
}

export function writeQuotes(store: QuoteStorage | null, chatKey: string, quotes: readonly ComposerQuote[]): void {
  try {
    if (quotes.length) store?.setItem(QUOTES_PREFIX + chatKey, JSON.stringify(quotes));
    else store?.removeItem(QUOTES_PREFIX + chatKey);
  } catch { /* full or blocked: the quotes live only in this view */ }
}

/** A quote of the same span from the same message as one already there. */
export function sameQuote(quotes: readonly ComposerQuote[], q: { key: string; text: string }): ComposerQuote | null {
  return quotes.find(x => x.key === q.key && x.text === q.text) ?? null;
}

// The composers showing each chat's quotes now, so quotes put back into a chat's draft from elsewhere (a send that
// failed after its composer went, and the chat was opened again) show in the one open on it, rather than being lost
// to its next edit (Bugbot and Devin, #2803).
const showing = new Map<string, Set<() => void>>();
function reshow(chatKey: string) { for (const fn of showing.get(chatKey) ?? []) fn(); }

let seq = 0;
const newId = () => `q${Date.now().toString(36)}${(seq++).toString(36)}`;

export interface QuoteReplies {
  quotes: readonly ComposerQuote[];
  /** Adds a quote (or finds the same one already there) and returns its id. */
  add: (q: { key: string; text: string }) => string;
  remove: (id: string) => void;
  setReply: (id: string, reply: string) => void;
  /** Takes every quote out (a send), returning them so a failed send can put them back. */
  take: () => ComposerQuote[];
  restore: (quotes: ComposerQuote[]) => void;
  /**
   * Removes the quotes `sent` from chat `from`'s draft, wherever it shows by now, each only as it was sent: a send
   * that kept them there until the chat took it, so a reload mid-send still has them, and a reply edited meanwhile (in
   * another tab) stays (PanelComposer.tsx; Devin, #2811). As the panel's typed draft is (clearSentPanelDraft).
   */
  drop: (from: string, sent: readonly ComposerQuote[]) => void;
  /** The quote whose reply box takes the focus next (one just added, or picked in the transcript), until `focused`. */
  focusId: string | null;
  focused: () => void;
  /** Moves the cursor to a quote's reply box (a click on its span or marker in the transcript). */
  focus: (id: string) => void;
}

/**
 * `otherTabs`: the quotes follow this browser's other tabs too (a send or sign-out there empties them here), as a side
 * panel's draft does (chat/panelDrafts.ts), which these quotes are kept with (PanelComposer.tsx; Bugbot, #2811).
 */
export function useQuoteReplies(chatKey: string, opts: { otherTabs?: boolean } = {}): QuoteReplies {
  const otherTabs = opts.otherTabs === true;
  const [quotes, setQuotesState] = useState<ComposerQuote[]>(() => readQuotes(storage(), chatKey));
  const [focusId, setFocusId] = useState<string | null>(null);
  const now = useRef(quotes);
  now.current = quotes;
  // Quotes belong to the conversation they were taken from.
  const shownFor = useRef(chatKey);
  useEffect(() => {
    if (shownFor.current === chatKey) return;
    shownFor.current = chatKey;
    setQuotesState(readQuotes(storage(), chatKey));
  }, [chatKey]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const fn = () => { const q = readQuotes(storage(), chatKey); now.current = q; setQuotesState(q); };
    let fns = showing.get(chatKey);
    if (!fns) showing.set(chatKey, (fns = new Set()));
    fns.add(fn);
    const onStorage = (e: StorageEvent) => { if (e.key == null || e.key === QUOTES_PREFIX + chatKey) fn(); };
    if (otherTabs && typeof window !== 'undefined') window.addEventListener('storage', onStorage);
    return () => {
      alive.current = false;
      fns.delete(fn);
      if (!fns.size) showing.delete(chatKey);
      if (otherTabs && typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
    };
  }, [chatKey, otherTabs]);
  const set = useCallback((next: ComposerQuote[]) => {
    now.current = next;
    writeQuotes(storage(), shownFor.current, next);
    setQuotesState(next);
  }, []);
  const add = useCallback((q: { key: string; text: string }) => {
    const same = sameQuote(now.current, q);
    const id = same?.id ?? newId();
    if (!same) set([...now.current, { id, key: q.key, text: q.text, reply: '' }]);
    setFocusId(id);
    return id;
  }, [set]);
  const remove = useCallback((id: string) => set(now.current.filter(q => q.id !== id)), [set]);
  const setReply = useCallback((id: string, reply: string) => set(now.current.map(q => (q.id === id ? { ...q, reply } : q))), [set]);
  // Which conversation each taken quote came from, so a send that fails after a switch (or after the composer has gone)
  // puts its quotes back in their own conversation's draft, never the one showing now (Devin, #2800).
  const takenFrom = useRef(new Map<string, string>());
  const take = useCallback(() => {
    const all = now.current;
    for (const q of all) takenFrom.current.set(q.id, shownFor.current);
    set([]);
    return all;
  }, [set]);
  // A composer that has gone puts them all back through the draft, as one showing another chat does.
  const restore = useCallback((back: ComposerQuote[]) => {
    const isHere = (from: string) => alive.current && from === shownFor.current;
    const here = back.filter(q => isHere(takenFrom.current.get(q.id) ?? shownFor.current));
    const away = new Map<string, ComposerQuote[]>();
    for (const q of back) {
      const from = takenFrom.current.get(q.id) ?? shownFor.current;
      takenFrom.current.delete(q.id);
      if (!isHere(from)) away.set(from, [...(away.get(from) ?? []), q]);
    }
    for (const [from, qs] of away) {
      const store = storage();
      const there = readQuotes(store, from);
      writeQuotes(store, from, [...qs, ...there.filter(q => !qs.some(b => b.id === q.id))]);
      reshow(from);
    }
    if (here.length) set([...here, ...now.current.filter(q => !here.some(b => b.id === q.id))]);
  }, [set]);
  const drop = useCallback((from: string, sent: readonly ComposerQuote[]) => {
    const gone = (q: ComposerQuote) => sent.some(x => x.id === q.id && x.text === q.text && x.reply === q.reply);
    if (alive.current && from === shownFor.current) { set(now.current.filter(q => !gone(q))); return; }
    const store = storage();
    writeQuotes(store, from, readQuotes(store, from).filter(q => !gone(q)));
    reshow(from);
  }, [set]);
  const focused = useCallback(() => setFocusId(null), []);
  const focus = useCallback((id: string) => setFocusId(id), []);
  return { quotes, add, remove, setReply, take, restore, drop, focusId, focused, focus };
}

/** What a key does in a quote's reply box (QuoteCards). */
export type ReplyKey = 'send' | 'to-main' | 'remove' | 'prev' | 'next' | null;

/**
 * A key in a reply box: Enter sends the whole message, as everywhere in the
 * composer (chat/compose.ts isSendKey); Shift+Enter is a newline, except on an
 * empty line, where it moves on to the main box; Backspace in an empty reply
 * removes its quote; ↑ at the very start and ↓ at the very end move between
 * the replies. Null: the textarea's own.
 */
export function replyKey(
  e: { key: string; shiftKey: boolean; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean },
  box: { value: string; selectionStart: number; selectionEnd: number },
  first: boolean,
): ReplyKey {
  if (e.isComposing) return null;
  const { value, selectionStart: start, selectionEnd: end } = box;
  const caret = start === end;
  if (e.key === 'Enter' && !e.shiftKey) return 'send';
  if (e.key === 'Enter' && e.shiftKey && !e.altKey && caret && emptyLineAt(value, start)) return 'to-main';
  if (e.key === 'Backspace' && value === '') return 'remove';
  if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return null;
  if (e.key === 'ArrowUp' && caret && start === 0 && !first) return 'prev';
  if (e.key === 'ArrowDown' && caret && start === value.length) return 'next';
  return null;
}

/** Whether the line the caret is on has nothing on it. */
export function emptyLineAt(value: string, caret: number): boolean {
  const from = value.lastIndexOf('\n', caret - 1) + 1;
  const to = value.indexOf('\n', caret);
  return value.slice(from, to < 0 ? value.length : to).trim() === '';
}

/** A reply as it is left when Shift+Enter on its empty last line moves on: without that line. */
export function withoutTrailingEmptyLine(value: string): string {
  return value.replace(/\n[ \t]*$/, '');
}

/**
 * Whether a send that didn't go gives its quotes back to the composer. The
 * composer is given the whole message before the send (SdkComposer
 * sendQuoted), so it still holds it when the send was refused, or has it put
 * back after a failed one; empty or anything else, the message left (Queue
 * holds it, quotes and all), and quotes put back would go twice.
 */
export function quotesComeBack(left: string, composed: string): boolean {
  return left.trim() !== '' && left.trim() === composed.trim();
}
