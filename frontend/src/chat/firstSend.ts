// A queued message's send (chat/useQueuedMessage.ts): New session's first
// message, or anything typed before the chat was up. Shared by the chat view
// (useSdkChat's sendQueued) and New session, which hands the first message to
// the orchestrator as soon as the session exists: it goes with
// holdUntilReady, so a chat that isn't up yet holds it on the orchestrator
// (backend routes/chat.ts holdUntilReady) and sends it once the box and
// checkout are ready, whoever is still looking. Leaving the page, closing the
// tab or switching sessions loses nothing.
import { chatApi } from '../services/api';
import { adaptImagesForBackend, CHAT_PDF_TYPE, type PreparedImage } from './chatImageData';
import { chatEffortWire, chatModelWire, type ChatEffortId, type ChatEffortWire, type ChatModelId } from './composer';
import { attachmentsPhrase, finishFirstMessage, firstImages, firstMessageText, releaseFirstImages } from './firstImages';
import { queueKey } from './newChat';
import { readEffortPick } from './useChatEffort';
import { readModelPick } from './useChatModel';

const browserStore = () => (typeof localStorage !== 'undefined' ? localStorage : null);

/** An attachment as a send carries it (a PDF with its name). */
export const sentImage = (i: PreparedImage) => ({ mediaType: i.mediaType, data: i.data, ...(i.mediaType === CHAT_PDF_TYPE ? { name: i.name } : {}) });

/** The send's refusals of its attachments (backend services/chatImages.ts, chatRunner.ts): a text-only Retry can go. */
export const ATTACHMENT_REFUSALS = new Set(['images-unsupported', 'pdfs-unsupported', 'bad-image', 'bad-image-type', 'image-too-large', 'too-many-images']);

/** A queued send's failure as useQueuedMessage shows it (chat/compose.ts sendErrorText). */
export function queueRefusal(text: string) {
  // Marked, so a hand-off's refusal waits for Retry in the chat's view (chat/useQueuedMessage.ts) rather than being retried.
  return { response: { data: { error: text } }, queueRefusal: true as const };
}

/** The effort argument a send carries: the chat's choice, where the chat takes one (backend services/chatEffort.ts). */
export function effortArgs(offered: boolean, id: ChatEffortId): [] | [ChatEffortWire] {
  const wire = offered ? chatEffortWire(id) : null;
  return wire ? [wire] : [];
}

function refusalOf(err: unknown): { code: string | null; text: string } {
  const data = (err as { response?: { data?: { error?: string; code?: string } } })?.response?.data;
  return { code: data?.code ?? null, text: data?.error ?? 'Send failed' };
}

export type QueuedSendResult =
  /** Nothing left to send: attachments alone, let go on an earlier try. */
  | { kind: 'dropped' }
  | { kind: 'sent'; answer: Awaited<ReturnType<typeof chatApi.send>>; typed: string; picked: ChatModelId | null; at: ChatEffortId };

/**
 * Send the queued text for this chat: with its first images, the model and
 * effort picked for it, and its send id (the same for every try, so the
 * orchestrator and the box take it once), asking to wait for a chat that
 * isn't up yet. `offered`: whether the chat takes an effort (its history's
 * effortInput); New session sends the pick, which the server drops for a chat
 * that takes none. Throws a refusal useQueuedMessage shows, and keeps the text
 * queued for Retry.
 */
export async function sendQueuedMessage(o: { projectId: string; workstream: string; text: string; sendId?: string; offered: boolean }): Promise<QueuedSendResult> {
  const { projectId: pid, workstream: ws, text, sendId, offered } = o;
  const picked = readModelPick(`${pid}|${ws}`);
  // New session's effort, or one chosen while the message waited.
  const at = readEffortPick(`${pid}|${ws}`);
  // New session's images go with its first message (chat/firstImages.ts).
  const key = queueKey(pid, ws);
  const first = firstImages(browserStore(), key);
  // A first message of attachments alone is queued as ATTACHMENTS_ONLY and goes with no text.
  const typed = firstMessageText(browserStore(), key, text);
  // What Retry does once the attachments are let go: send the text, or, with none, drop the message.
  const retryWithout = typed ? 'Retry sends the text alone' : 'and the message has no text: Retry drops it';
  if (first.lost) {
    releaseFirstImages(browserStore(), key);
    throw queueRefusal(`this page no longer has ${attachmentsPhrase(first.lost)} (it was reloaded, or another tab took the message)${typed ? '. ' : ', '}${retryWithout}; attach them again in the composer.`);
  }
  // Nothing left to send: the message was attachments alone, and they were let go above on an earlier try.
  if (!typed && !first.images.length) {
    finishFirstMessage(browserStore(), key);
    return { kind: 'dropped' };
  }
  let answer: Awaited<ReturnType<typeof chatApi.send>>;
  try {
    // A first send that names Fireworks (the pick made in New session, or in
    // the chat's picker while it waited) re-encodes its GIF and WebP images
    // first (chat/chatImageData.ts). No pick means the backend is unknown
    // here: the images go as they are, as they always have.
    const images = await adaptImagesForBackend(first.images, chatModelWire(picked ?? '').backend);
    answer = await chatApi.send(pid, ws, typed, images.map(sentImage), picked, effortArgs(offered, at)[0] ?? null, sendId, { holdUntilReady: true });
  } catch (err) {
    // Attachments refused (the box or the viewer takes none, or one the box can't read): the text stays queued, and Retry sends it without them.
    const e = refusalOf(err);
    if (first.images.length && e.code && ATTACHMENT_REFUSALS.has(e.code)) {
      releaseFirstImages(browserStore(), key);
      throw queueRefusal(typed
        ? `${e.text.replace(/\.$/, '')}. Retry sends the text without ${attachmentsPhrase(first.images)}.`
        : `${e.text.replace(/\.$/, '')}, and the message has no text: Retry drops it.`);
    }
    throw err;
  }
  releaseFirstImages(browserStore(), key);
  // A message the person deleted while it waited answers `dropped` — the box's terminal mark for its id
  // (chat-queue-edit-v1): the copy goes, and nothing delivers, so a retry never runs deleted words
  // (Devin Review on #2618). The `dropped` result echoes nothing, as nothing will ever show it.
  if ((answer as { dropped?: unknown }).dropped === true) {
    finishFirstMessage(browserStore(), key);
    return { kind: 'dropped' };
  }
  finishFirstMessage(browserStore(), key);
  return { kind: 'sent', answer, typed, picked, at };
}

/**
 * A queued message's send from outside its chat's view (New session's and the review start's hand-off,
 * chat/useQueuedMessage.ts handOffQueued): the pick of effort goes, which the server drops for a chat that takes none,
 * and it says what its echo shows (no text for a first message of attachments alone).
 */
export async function queuedSender(pid: string, ws: string, keys: string, sendId?: string): Promise<{ shown: string }> {
  const sent = await sendQueuedMessage({ projectId: pid, workstream: ws, text: keys, sendId, offered: true });
  return { shown: sent.kind === 'sent' ? sent.typed : '' };
}
