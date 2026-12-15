// The page comment threads a composer carries to an agent (
// page-comments-send-enabled), and the send behind them. Two composers carry them: the file's own under its page in the
// main pane (FileChat.tsx), and a side panel's under the file it shows (PanelComposer.tsx), which sends to the
// conversation beside it through that chat's handle (useBesideChatHandle). The
// Comments panel (PageComments.tsx) puts the threads in the batch store (pageComments/sendBatch.ts); the composer shows
// them as cards in its quote stack (QuoteReply.tsx CommentCards), and its Send marks them sent to its session
// (POST /:space/comments/send) and sends their message, after the quotes and what's typed in the box.
import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';
import { canComposeIn } from '../../chat/fileChat';
import type { SendMode } from '../../chat/heldMessages';
import { FLAGS, useFlag } from '../../flags';
import { addOffered, batchPlaces, batchSending, dropFromBatch, dropSent, publishBesideChat, setBatchError, setBatchFirst, setBatchSending, useBatchError, useBatchSending, showThreadInFile, useBatchOffer, usePanelFileBeside, type CommentBatch, type CommentsChat } from '../../pageComments/sendBatch';
import { chatApi, pageCommentsApi } from '../../services/api';
import { useSimpleDataIfAny } from './simpleData';
import type { SdkChat } from './useSdkChat';
import type { CommentCardsProps } from './QuoteReply';

/**
 * A composer's comments (SdkComposer `card`): the cards in its quote stack, what went wrong, the box's prompt, and what
 * Enter sends. `send` takes the message's lead (the quotes and their replies, then what's typed, chat/quoteReply.ts
 * composeQuoted) and the box's own text, which a send that didn't reach the chat puts back. `busy` while the threads
 * are being marked: the box's quotes can't change under it.
 */
export type ComposerCard = {
  comments: CommentCardsProps; error: string | null; busy: boolean; prompt: string;
  send: (lead: string, mode?: SendMode, box?: string) => Promise<boolean>;
};

/** The file's open threads a composer may add with its "Add N" (SdkComposer `offer`, QuoteReply.tsx CommentOffer). */
export type ComposerOffer = { count: number; inMessage: number; onAdd: () => void };

/** The session a batch goes to, as POST /:space/comments/send names it. */
export type CardTarget = { projectId: string; workstream: string; name: string };

/** What a refused send of comments says (POST /:space/comments/send's errors). */
const BATCH_REFUSALS: Record<string, string> = {
  nothing_to_send: 'These threads were resolved or sent meanwhile. Leave them out, or pick again.',
  session_not_found: 'That session can\'t take your message. Pick another in To.',
  comments_send_disabled: 'Sending comments to an agent is off.',
  forbidden: 'Only editors can send comments to an agent.',
};

/**
 * What a refused POST /:space/comments/send says. Threads taken meanwhile (`partly_taken`: the server marked none) leave
 * the card first; the note stays as it is (Devin, Bugbot, #2613). `beside`: sent from a conversation beside a side
 * panel, which has no To: menu, so another session is the file's own composer's to pick (Open in main panel).
 */
export function batchRefusal(err: unknown, space: string, beside = false): string {
  // The API's machine code is `code`; `error` is its sentence for people (Bugbot, #2613).
  const data = (err as { response?: { data?: { code?: unknown; skipped?: unknown } } })?.response?.data;
  if (data?.code === 'partly_taken' && Array.isArray(data.skipped)) {
    const gone = data.skipped.filter((id): id is string => typeof id === 'string');
    for (const id of gone) dropFromBatch(space, id);
    const n = gone.length;
    return `${n === 1 ? '1 of these was' : `${n} of these were`} sent, resolved or removed meanwhile, so ${n === 1 ? "it's" : "they're"} left out. Send again for the rest.`;
  }
  if (beside && data?.code === 'session_not_found') return 'This chat can\'t take your message. Open the file in the main panel to pick another session.';
  return BATCH_REFUSALS[typeof data?.code === 'string' ? data.code : ''] ?? 'Could not send the comments. Try again.';
}

/**
 * A session's useSdkChat as a comments send needs it (sendBatch.ts CommentsChat). Its `send` stays the same across
 * renders and reaches the chat as it is when called; the handle changes only when its name, running or ready does.
 * The composer's own card sends as that composer (its box empties); `aside`, a composer elsewhere (a side panel's)
 * sends past it, leaving its draft and attachments alone (useSdkChat sendAside).
 */
export function useCommentsChat(s: SdkChat, name: string, aside = false): CommentsChat {
  const now = useRef(s);
  now.current = s;
  const running = !!s.chat.running;
  const ready = !!s.ready && s.queued == null && !s.boxSendQueues;
  const send = useCallback((mode: SendMode | undefined, text: string, id: string) => (aside ? now.current.sendAside(text, id) : now.current.send(mode, text, id)), [aside]);
  return useMemo(() => ({ name, running, ready, send }), [name, running, ready, send]);
}

/**
 * Another of your sessions as a comments send needs it, for a composer that isn't that session's own (a side panel's
 * To:, PanelComposer.tsx): no useSdkChat on it (#2745), but the chat API's send under the batch's id, as useSdkChat's
 * deliver makes it. It goes as Queue (`delivery: 'queue'`): the box keeps it for a turn of its
 * own and never puts it into one already open, whatever this browser knows of that session (a turn waiting on an
 * approval or a question, or still running background tasks, shows as idle in the sidebar): Devin, Bugbot, Cursor
 * security, #2808. So the batch starts its own turn, and its id settles that one. The sidebar line saying it's working
 * holds the batch here too, as at the session's own composer. A chat that isn't up refuses it (409 setup, 503 offline),
 * and a turn the box says never started (`notStarted`) didn't take it: either way the marks come back
 * (useCommentsCard). A box that's stopped or gone holds it as any send. Null without a session.
 */
export function useSessionCommentsChat(t: { projectId: string; workstream: string; name: string; glyph: string } | null): CommentsChat | null {
  const projectId = t?.projectId ?? null;
  const workstream = t?.workstream ?? null;
  const name = t?.name ?? '';
  const running = t?.glyph === 'working';
  const send = useCallback(async (_mode: SendMode | undefined, text: string, id: string) => {
    if (!projectId || !workstream) return false;
    try {
      const r = await chatApi.send(projectId, workstream, text, [], undefined, undefined, id, { delivery: 'queue' });
      return r.notStarted !== true;
    } catch {
      return false;
    }
  }, [projectId, workstream]);
  return useMemo(() => (projectId && workstream ? { name, running, ready: true, send } : null), [projectId, workstream, name, running, send]);
}

/** The box a card's composer has: where it puts the focus when the card comes, and the text a failed send puts back. */
export type CardBox = { composer: RefObject<HTMLTextAreaElement | null>; setText: (text: string) => void };

/**
 * The card for `batch` in a session's composer, sent through `chat` (that session's useCommentsChat), its text in
 * `box`, or none without a batch. Send marks
 * the threads sent to `to` and gets their message (POST /:space/comments/send), then sends it after the message's lead
 * (the quotes and their replies, then what's typed), in the sender's own words. A send that doesn't go takes the mark
 * back (/unsend) and leaves the cards, the quotes and the box as they were. `seeded`: the composer came with a line already saying why a send didn't go (FileChat.tsx's New
 * session), which the card it came with doesn't clear.
 */
export function useCommentsCard(chat: CommentsChat, box: CardBox, { space, path, batch, to, beside = false, seeded = false, live = true }: {
  space: string; path: string; batch: CommentBatch | null; to: CardTarget; beside?: boolean; seeded?: boolean;
  /** This composer takes the file's threads: its offer (Add N) shows only then. */
  live?: boolean;
}): { card: ComposerCard | undefined; offer: ComposerOffer | undefined; setError: (error: string | null) => void } {
  const { composer, setText } = box;
  // Its send on its way and why one didn't go are the batch's (sendBatch.ts), so a card mounted again shows both.
  const toKey = `${to.projectId}\u0000${to.workstream}`;
  const error = useBatchError(space, path, toKey);
  const setError = useCallback((e: string | null) => setBatchError(space, path, toKey, e), [space, path, toKey]);
  const onFirst = useCallback((n: number) => setBatchFirst(space, n), [space]);
  const busy = useBatchSending(space, path);
  // The card came, or grew: what went wrong before is old news, and the box is for its note, in view. One that shrank
  // (a ×, or threads a send left out) keeps the line saying why, and so does one coming into view with its batch (a tab
  // shown again): a batch that's new has no line, as the line goes with the batch (sendBatch.ts).
  const shown = useRef(seeded ? batch?.threads.length ?? 0 : 0);
  useEffect(() => {
    const n = batch?.threads.length ?? 0;
    const had = shown.current;
    shown.current = n;
    if (!batch || n <= had) return;
    if (had > 0) setError(null);
    requestAnimationFrame(() => { composer.current?.focus({ preventScroll: true }); composer.current?.scrollIntoView?.({ block: 'nearest' }); });
  }, [batch?.threads.length, composer]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = async (typed: string, mode?: SendMode, kept = typed): Promise<boolean> => {
    if (!batch || batchSending(space, path)) return false;
    // A batch starts a turn of its own, never one already running: Queue would keep it in this browser, where it can
    // be removed or lost with the tab, and Steer would put it into a turn that began without it. Either way its threads
    // would stay marked sent with nothing settling them (Devin, #2613, #2614).
    if (chat.running) {
      setError(`${to.name} is still working. Send these once it's done.`);
      return false;
    }
    // Nor into the pre-ready queue: it joins what is waiting there into one line, so the batch's lead would land
    // mid-line and the turn's threads would never settle (Devin, #2614). Not ready, a message already waiting, or a
    // stopped box whose send waits in the queue for it to start: the batch waits. One the orchestrator holds and starts
    // goes as its own message (Bugbot, Devin, #2614).
    if (!chat.ready) {
      setError(`${to.name} isn't ready for these yet. Send them once it's ready.`);
      return false;
    }
    setBatchSending(space, path, true);
    setError(null);
    // The threads this send takes: what the batch holds when it ends may be more, or another page's (dropSent).
    const ids = batch.threads.map(t => t.id);
    try {
      // On a Markdown file, each block's source lines and kind too, as the file is drawn now.
      const { headings, lines, kinds } = batchPlaces(batch);
      let r: Awaited<ReturnType<typeof pageCommentsApi.send>>;
      try {
        r = await pageCommentsApi.send(space, path, ids,
          { projectId: to.projectId, workstream: to.workstream, name: to.name }, headings, lines, kinds);
      } catch (err) {
        setError(batchRefusal(err, space, beside));
        return false;
      }
      const note = typed.trim();
      const composed = note ? `${note}\n\n${r.message}` : r.message;
      // As a send whose id is the batch's: the orchestrator follows it to the turn that takes it by that id, and settles
      // that batch at the turn's end (backend sentSettle.ts), never by the message's text (Cursor security, #2614).
      const went = await chat.send(mode, composed, r.batch);
      if (!went) {
        void pageCommentsApi.unsend(space, r.batch).catch(() => {});
        // The chat's own composer says why for a send of its own; a panel's (`beside`) goes past it, so says it here.
        if (beside) setError(`Couldn't send to ${to.name}. Try again.`);
        setText(kept);
        return false;
      }
      dropSent(space, path, ids);
      return true;
    } finally {
      setBatchSending(space, path, false);
    }
  };
  const card = batch ? {
    // As with quotes, the box is for what goes with them.
    prompt: 'Anything else…',
    send,
    busy,
    error,
    comments: { threads: batch.threads, onRemove: (id: string) => dropFromBatch(space, id), onShow: (id: string) => showThreadInFile(space, path, id), onFirst },
  } : undefined;
  // What the Comments panel offers to add, only while this composer takes the file's threads (`live`).
  const offered = useBatchOffer(space, path);
  const offer = live && offered?.threads.length
    ? { count: offered.threads.length, inMessage: batch?.threads.length ?? 0, onAdd: () => addOffered(space, path) }
    : undefined;
  return { card, offer, setError };
}

/**
 * The conversation beside a side panel showing a file publishes its send there (sendBatch.ts publishBesideChat), for
 * the panel's own composer (PanelComposer.tsx) to send that file's comments through, to this chat. Only under
 * page-comments-send-enabled, and for the space's owners and editors (chat/fileChat.ts canComposeIn), as under a file
 * in the main pane. It sends past this chat's composer, whose draft and attachments stay as they are (useSdkChat
 * sendAside). The panel's composer is the one that takes the batch.
 */
export function useBesideChatHandle(s: SdkChat, to: CardTarget): void {
  const sendOn = useFlag(FLAGS.pageCommentsSend, false);
  const file = usePanelFileBeside(to.projectId, to.workstream);
  const spaces = useSimpleDataIfAny()?.spaces;
  const live = sendOn && !!file && spaces?.loaded === true && canComposeIn(spaces.spaces, file.space);
  const aside = useCommentsChat(s, to.name, true);
  useEffect(() => (live ? publishBesideChat(to.projectId, to.workstream, aside) : undefined), [live, to.projectId, to.workstream, aside]);
}
