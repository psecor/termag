/**
 * A new shared chat from a summary: the parts the
 * routes (routes/chatFromSummary.ts) and their tests share. The browser's copy of the seed's shape is
 * frontend/src/chat/summarySeed.ts; keep the two in step.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { sessionSecret, sessionSecrets } from './secrets';

/** The box's summary (agent/chat-summary.js), on a box that announces it. */
export const CHAT_SUMMARY_CAPABILITY = 'chat-summary-v1';
/** The owner's steer, as the box caps it (chat-summary.js MAX_FOCUS). */
export const MAX_SUMMARY_FOCUS = 1000;
/** The summary the owner starts the chat with, as the box caps what it writes (chat-summary.js MAX_SUMMARY). */
export const MAX_SUMMARY = 16_000;
/** The new chat's name, as a session title is shown. */
export const MAX_SUMMARY_TITLE = 80;
/** The box's call has two minutes (chat-summary.js TIMEOUT_MS); the request a few seconds more. */
export const SUMMARY_RPC_TIMEOUT_MS = 125_000;

/** The seed message's first line: the browser draws a message that opens with it as the chat's summary card. */
export const SUMMARY_SEED_TAG = '<termag-summary/>';

const SEED_SEND_CONTEXT = 'termag-summary-seed:v1';

/**
 * The seed's send id (routes/chat.ts chatSendId's shape): signed for its chat with the session secret, so a held seed's
 * delivery knows the message is the from-summary route's own and keeps its `<termag-summary/>` tag
 * (isSummarySeedSendId), while every other held message, whoever sent it, has the tag defused. Nobody can make one
 * without the secret.
 */
export function summarySeedSendId(workstreamId: string, secret: string = sessionSecret()): string {
  return `seed-${createHmac('sha256', secret).update(`${SEED_SEND_CONTEXT}:${workstreamId}`).digest('hex').slice(0, 48)}`;
}

/** Whether a held message's send id is its chat's seed's (summarySeedSendId), under any session secret still read. */
export function isSummarySeedSendId(workstreamId: string, sendId: unknown): boolean {
  if (typeof sendId !== 'string' || !sendId.startsWith('seed-')) return false;
  const got = Buffer.from(sendId);
  return sessionSecrets().some(secret => {
    const want = Buffer.from(summarySeedSendId(workstreamId, secret));
    return want.length === got.length && timingSafeEqual(want, got);
  });
}

/** The steer as the box may take it: trimmed text up to the cap, '' for none, null for anything else. */
export function summaryFocusOf(raw: unknown): string | null {
  if (raw == null) return '';
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return t.length <= MAX_SUMMARY_FOCUS ? t : null;
}

/** The summary as the owner sends it: non-empty text up to the cap, else null. */
export function summaryTextOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return t && t.length <= MAX_SUMMARY ? t : null;
}

/** The new chat's name: one line up to the cap, else null (the route falls back on the source's title). */
export function summaryTitleOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, MAX_SUMMARY_TITLE) : null;
}

/** The seed's name slot, as the browser reads it (summarySeed.ts SEED_LINE): one word, no blank or @, 1 to 64 characters. */
export const MAX_SEED_NAME = 64;

/**
 * The owner's name as the seed says it: the first word of their display name, else of their email, cut to the slot's
 * 64 characters (counted as the browser's /u pattern counts them), so the browser still draws the seed as its card
 * (Bugbot, #2799). A name that starts with a blank gives its first real word, not an empty one.
 */
export function seedNameOf(displayName: string | null | undefined, email: string | null | undefined): string {
  for (const raw of [displayName, email]) {
    const word = (raw ?? '').trim().split(/[\s@]/)[0];
    if (word) return Array.from(word).slice(0, MAX_SEED_NAME).join('');
  }
  return 'Owner';
}

/**
 * The owner's first message in the new chat: the tag line, what the agent is to do with it, and the summary. It is
 * the owner's own turn, so the agent starts from the summary, everyone in the chat sees it, and nothing of the
 * original chat goes over besides it.
 */
export function summarySeedText(ownerFirstName: string, summary: string): string {
  return [
    SUMMARY_SEED_TAG,
    `This chat starts from a summary of earlier work, which ${ownerFirstName} read and edited before starting it. You have none of that conversation, only this summary and the same checkout. Read it, then reply in a line or two with the goal as you understand it and what you'd do first. Don't change anything until someone here asks.`,
    '',
    summary.split(SUMMARY_SEED_TAG).join(''),
  ].join('\n');
}

/** What the box's refusal of a summary says, as the route answers it, or null for a fault of its own. */
export function summaryRefusal(message: string): { status: number; body: { error: string; code: string } } | null {
  const m = /^(nothing-to-summarize|summary-unsupported|summary-busy|summary-failed):\s*(.*)$/.exec(message);
  if (!m) return null;
  const [, code, text] = m;
  const error = code === 'nothing-to-summarize' ? 'This chat has nothing to summarize yet.'
    : code === 'summary-busy' ? 'A summary of this chat is already being written.'
      : code === 'summary-failed' ? "The summary didn't come back. Try again."
        : text.charAt(0).toUpperCase() + text.slice(1);
  return { status: code === 'summary-failed' ? 502 : 409, body: { error, code } };
}
