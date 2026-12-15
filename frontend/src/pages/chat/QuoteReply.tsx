// Quote-replies in the SDK chat: the Reply
// chip a transcript selection offers (chat/useQuoteSelection.ts), and the
// composer's quotes, one line each with × on it and the reply box under it
// (chat/quoteComposer.ts). The stack is capped at about four quotes' height and
// scrolls inside itself, so the transcript stays in view. Page comment threads
// on their way to an agent are
// cards in the same stack, numbered after the quotes and shaped like them: the
// words on the page a thread is on, then the comment itself where a quote has
// its reply.
import React, { useEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { quotePreview, type ComposerQuote } from '../../chat/quoteReply';
import { QuoteText } from '../../chat/BubbleQuote';
import { replyKey, withoutTrailingEmptyLine, type QuoteReplies } from '../../chat/quoteComposer';
import type { PendingQuote } from '../../chat/useQuoteSelection';
import type { QuoteMark } from '../../chat/useQuoteMarks';
import type { BatchThread } from '../../pageComments/sendBatch';

const CHIP_GAP = 6;
const CHIP_HEIGHT = 32;

/** Where the floating chip goes: above the selection's first line, centred on it; below it when there's no room above. */
export function chipPlace(p: PendingQuote, viewport: { width: number }): { top: number; left: number } {
  const above = p.first.top - CHIP_HEIGHT - CHIP_GAP;
  const top = above >= 8 ? above : p.box.bottom + CHIP_GAP;
  const left = Math.min(Math.max((p.box.left + p.box.right) / 2, 48), viewport.width - 48);
  return { top, left };
}

export function QuoteChip({ pending, docked, onQuote }: { pending: PendingQuote | null; docked: boolean; onQuote: () => void }) {
  if (!pending) return null;
  const place = docked ? null : chipPlace(pending, { width: window.innerWidth });
  const chip = (
    // Pressing the chip must not take the selection away first (its quote is read from it).
    <div className={`${LP_THEME} chat-quote-chip`} data-docked={docked || undefined}
      style={place ? { top: place.top, left: place.left } : undefined}
      onMouseDown={e => e.preventDefault()} onPointerDown={e => e.preventDefault()}>
      <Button size="small" variant={docked ? 'primary' : 'default'} onPress={onQuote} aria-label="Reply to the selection (R)">
        {docked ? 'Reply to selection' : <>Reply <kbd className="chat-quote-kbd" aria-hidden="true">R</kbd></>}
      </Button>
    </div>
  );
  return docked ? chip : createPortal(chip, document.body);
}

function grow(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

/**
 * Each open quote's marker, at the end of its span in the transcript: its card's number, lit with it, and a
 * button (Enter or a click) that moves the cursor to its reply box. Hand-rolled: a numbered pin over text,
 * which no LaunchPad control is.
 */
export function QuoteMarks({ marks, hot, onHover, onPick }: { marks: readonly QuoteMark[]; hot: string | null; onHover: (id: string | null) => void; onPick: (id: string) => void }) {
  if (!marks.length) return null;
  return (
    <div className="chat-quote-marks">
      {marks.map(m => (
        <button key={m.id} type="button" className="chat-quote-mark" data-hot={m.id === hot || undefined} style={{ top: m.top, left: m.left }}
          aria-label={`Quote ${m.n}: reply to it`} title="Reply to this quote"
          onClick={() => onPick(m.id)} onMouseEnter={() => onHover(m.id)} onMouseLeave={() => onHover(null)}>{m.n}</button>
      ))}
    </div>
  );
}

/** Page comment threads in a composer (page-comments-send-enabled): the cards, and what × and a click on one do. */
export interface CommentCardsProps {
  threads: readonly BatchThread[];
  /** × on a card: the thread leaves the message. */
  onRemove: (id: string) => void;
  /** A click on a card's top line: its thread shows in the file's Comments panel. */
  onShow: (id: string) => void;
  /** The number the first card has, so the Comments list numbers the threads as the stack does. */
  onFirst?: (first: number) => void;
}

/**
 * The composer's way to put a file's open threads in the message: how many the Comments panel offers, and Add
 * for all of them, beside the composer's Send. One line above the stack.
 */
export function CommentOffer({ count, inMessage, onAdd, disabled = false }: { count: number; inMessage: number; onAdd: () => void; disabled?: boolean }) {
  useEffect(() => { if (count) void ensureLaunchPadSprite(); }, [count]);
  if (!count) return null;
  const what = count === 1 ? '1 open comment' : `${count} open comments`;
  return (
    <div className={`${LP_THEME} chat-comment-offer`}>
      <Icon name="chat-bubble-outline" size="small" className="chat-quote-kind" />
      <span className="chat-comment-offer-text">{inMessage ? `${what} not in it` : what}</span>
      <Button size="small" variant="minimal" isDisabled={disabled} onPress={onAdd}>{`Add ${count}`}</Button>
    </div>
  );
}

/**
 * A comment card for each thread, numbered from `first`: its top line is the words on the page it's on (as a quote's
 * is the words quoted), with × on it, and under it the comment itself, who wrote it and what, with its replies' count.
 * Nothing on it is typed in: what the sender says to the agent goes in the composer's own box. Hand-rolled top line,
 * as a quote's is: the line itself is the button, with no control chrome.
 */
function CommentCardItems({ comments, first, total, disabled }: { comments: CommentCardsProps; first: number; total: number; disabled: boolean }) {
  return <>{comments.threads.map((t, i) => {
    const n = first + i;
    return (
      <div key={t.id} className="chat-quote chat-quote-comment" role="listitem" data-thread-id={t.id}>
        <div className="chat-quote-line">
          <span className="chat-quote-n" aria-hidden="true">{n}</span>
          <button type="button" className="chat-quote-text" onClick={() => comments.onShow(t.id)} title="Show it in the file"
            aria-label={`Comment ${n} of ${total}: ${t.label}. Show it in the file`}>
            <Icon name="chat-bubble-outline" size="small" className="chat-quote-kind" /><span className="chat-quote-words">{t.label}</span>
          </button>
          <IconButton icon="cancel" size="small" variant="minimal" className={`${LP_THEME} chat-quote-remove`} aria-label={`Remove comment ${n}`}
            isDisabled={disabled} onPress={() => comments.onRemove(t.id)} />
        </div>
        <div className="chat-quote-said">
          <span className="chat-quote-who">{t.who}</span>
          <span className="chat-quote-body">{t.body}</span>
          {t.replies > 0 && <span className="chat-quote-more">{t.replies === 1 ? '+1 reply' : `+${t.replies} replies`}</span>}
        </div>
      </div>
    );
  })}</>;
}

/** Comment cards alone, in the stack quotes would share: a composer that takes no quotes (FileChat.tsx's New session). */
export function CommentCards({ comments, disabled = false }: { comments: CommentCardsProps; disabled?: boolean }) {
  useEffect(() => { if (comments.threads.length) void ensureLaunchPadSprite(); }, [comments.threads.length]);
  const { onFirst } = comments;
  useEffect(() => { onFirst?.(1); }, [onFirst]);
  if (!comments.threads.length) return null;
  return (
    <div className="chat-quotes" role="list" aria-label="Comments in your message">
      <CommentCardItems comments={comments} first={1} total={comments.threads.length} disabled={disabled} />
    </div>
  );
}

export function QuoteCards({ replies, onJump, onSend, main, disabled = false, lockRemove = false, hot = null, onHover, comments }: {
  replies: QuoteReplies;
  /** Page comment threads in the message, numbered after the quotes. */
  comments?: CommentCardsProps;
  /** The quote whose card is lit: its span is under the pointer. */
  hot?: string | null;
  /** The pointer is over this card (its span lights), or (null) none. */
  onHover?: (id: string | null) => void;
  /** The composer can't send now (its own box is disabled): neither can the replies. */
  disabled?: boolean;
  /**
   * The quotes are on their way (a side panel's send, PanelComposer.tsx): × waits too. Not `disabled`, which a chat
   * that can't send now also sets (a people-only draft, a comments card up): there × still takes a quote out
   * (Devin, Bugbot, #2811).
   */
  lockRemove?: boolean;
  /**
   * A click on a quote's line shows it in the conversation. Without it (a side panel's quotes of the page beside it,
   * PanelComposer.tsx), the line is no control and shows its words whole, as they'll go (Bugbot, Cursor security, #2811).
   */
  onJump?: (q: ComposerQuote) => void;
  onSend: () => void;
  /** The composer's main box, which Shift+Enter on an empty line and ↓ from the last reply move to. */
  main: RefObject<HTMLTextAreaElement | null>;
}) {
  const list = useRef<HTMLDivElement>(null);
  const { quotes, focusId, focused } = replies;
  const threads = comments?.threads.length ?? 0;
  useEffect(() => { if (quotes.length || threads) void ensureLaunchPadSprite(); }, [quotes.length, threads]);
  const onFirst = comments?.onFirst;
  useEffect(() => { onFirst?.(quotes.length + 1); }, [onFirst, quotes.length]);
  const boxes = () => [...(list.current?.querySelectorAll<HTMLTextAreaElement>('.chat-quote-reply') ?? [])];
  // The card holding `el` shown whole inside the capped stack, with a little room, however it got the focus. A card
  // taller than the stack can't show whole: on an edit its reply's end (where typing goes) stays in view instead.
  const reveal = (el: Element | null, editing = false) => {
    const stack = list.current;
    const card = el?.closest('.chat-quote');
    if (!stack || !card || !el) return;
    const room = 16;
    const s = stack.getBoundingClientRect(), c = card.getBoundingClientRect();
    if (editing && c.height > s.height - 2 * room) {
      const end = el.getBoundingClientRect().bottom;
      if (end > s.bottom - room) stack.scrollTop += end - (s.bottom - room);
      return;
    }
    if (c.top < s.top + room) stack.scrollTop -= s.top + room - c.top;
    else if (c.bottom > s.bottom - room) stack.scrollTop += Math.min(c.bottom - (s.bottom - room), c.top - (s.top + room));
  };
  // Whether there's more of the stack above or below what shows: its edges fade (chat.css).
  const edges = () => {
    const stack = list.current;
    if (!stack) return;
    stack.toggleAttribute('data-more-above', stack.scrollTop > 1);
    stack.toggleAttribute('data-more-below', stack.scrollTop + stack.clientHeight < stack.scrollHeight - 1);
  };
  const focusBox = (i: number, at: 'start' | 'end') => {
    const box = boxes()[i];
    if (!box) { main.current?.focus(); return; }
    box.focus();
    const n = at === 'start' ? 0 : box.value.length;
    box.setSelectionRange(n, n);
    reveal(box);
  };
  useEffect(() => {
    if (!focusId) return;
    const i = quotes.findIndex(q => q.id === focusId);
    if (i >= 0) {
      focusBox(i, 'end');
      // A brief pulse says which card took the cursor.
      const card = list.current?.querySelectorAll<HTMLElement>('.chat-quote')[i];
      if (card) { card.removeAttribute('data-pulse'); void card.offsetWidth; card.setAttribute('data-pulse', ''); setTimeout(() => card.removeAttribute('data-pulse'), 900); }
    }
    focused();
  });
  useEffect(() => { boxes().forEach(grow); edges(); });
  if (!quotes.length && !threads) return null;
  const removeAt = (i: number) => {
    replies.remove(quotes[i].id);
    // The reply above it takes the focus, else the next (now at its place), else the main box.
    requestAnimationFrame(() => (i > 0 ? focusBox(i - 1, 'end') : quotes.length > 1 ? focusBox(0, 'start') : main.current?.focus()));
  };
  return (
    <div className="chat-quotes" role="list" aria-label={threads ? (quotes.length ? 'Quotes and comments in your message' : 'Comments in your message') : 'Quotes in your message'} ref={list} onScroll={edges}>
      {quotes.map((q, i) => {
        const preview = quotePreview(q.text);
        const code = /^\s*(```|~~~)/.test(q.text);
        return (
          <div key={q.id} className="chat-quote" role="listitem" data-quote-id={q.id} data-code={code || undefined} data-hot={q.id === hot || undefined}
            onMouseEnter={() => onHover?.(q.id)} onMouseLeave={() => onHover?.(null)}>
            <div className="chat-quote-line">
              <span className="chat-quote-n" aria-hidden="true">{i + 1}</span>
              {/* Hand-rolled: the button is the quoted line itself, with no control chrome (see BubbleQuote). */}
              {onJump ? (
                <button type="button" className="chat-quote-text" onClick={() => onJump(q)} title="Show it in the conversation"
                  aria-label={`Quote ${i + 1} of ${quotes.length}: ${preview}. Show it in the conversation`}>{code ? preview : <QuoteText text={preview} />}</button>
              ) : (
                <span className="chat-quote-text" data-whole="" aria-label={`Quote ${i + 1} of ${quotes.length}: ${q.text}`}>{q.text}</span>
              )}
              <IconButton icon="cancel" size="small" variant="minimal" className={`${LP_THEME} chat-quote-remove`} aria-label={`Remove quote ${i + 1}`}
                isDisabled={lockRemove} onPress={() => removeAt(i)} />
            </div>
            {/* Hand-rolled, as the composer's own message box is: both are borderless parts of one surface, and the
                keys here read the caret (replyKey), which LaunchPad's TextArea leaves to the native field anyway. */}
            <textarea className="chat-quote-reply" rows={1} value={q.reply} placeholder="Reply…" aria-label={`Your reply to quote ${i + 1}`} disabled={disabled}
              onFocus={e => reveal(e.currentTarget)}
              onChange={e => { replies.setReply(q.id, e.target.value); grow(e.target); reveal(e.target, true); }}
              onKeyDown={e => {
                const box = e.currentTarget;
                const act = replyKey({ key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing },
                  { value: box.value, selectionStart: box.selectionStart, selectionEnd: box.selectionEnd }, i === 0);
                if (!act) return;
                e.preventDefault();
                if (act === 'send') { if (!disabled) onSend(); }
                else if (act === 'to-main') { replies.setReply(q.id, withoutTrailingEmptyLine(box.value)); main.current?.focus(); }
                else if (act === 'remove') removeAt(i);
                else if (act === 'prev') focusBox(i - 1, 'end');
                else focusBox(i + 1, 'start');
              }} />
          </div>
        );
      })}
      {comments && <CommentCardItems comments={comments} first={quotes.length + 1} total={quotes.length + threads} disabled={disabled} />}
    </div>
  );
}
