/**
 * A chat started from a summary: its first message is
 * the owner's, opening with the tag line, then a line telling the agent to start from it, a blank line and the summary
 * (backend services/chatFromSummary.ts summarySeedText; keep the two in step). The transcript draws it as the chat's
 * summary card rather than as a bubble.
 *
 * Only the one message that is the seed draws as the card (seedKeyOf): the chat's first, the owner's, with the
 * backend's instruction line word for word. Anything else typed in that shape stays an ordinary bubble, so nobody can
 * hide a line of their message behind a card.
 */
export const SUMMARY_SEED_TAG = '<termag-summary/>';

/**
 * The backend's instruction line, with the owner's first name in it (summarySeedText: the first word of their display
 * name or email, so no blank and no @, up to 64 characters here). Whatever is in that slot the card shows, so the line
 * it leaves out hides nothing anyone typed (the Security Agent, #2799).
 */
const SEED_LINE = /^This chat starts from a summary of earlier work, which ([^\s@]{1,64}) read and edited before starting it\. You have none of that conversation, only this summary and the same checkout\. Read it, then reply in a line or two with the goal as you understand it and what you'd do first\. Don't change anything until someone here asks\.$/u;

/** The name a seed message's instruction line gives the agent, or null for any other message. */
export function summarySeedNameOf(text: string | null | undefined): string | null {
  if (summarySeedOf(text) == null) return null;
  return SEED_LINE.exec((text as string).split('\n')[1])?.[1] ?? null;
}

/** The summary a seed message carries, or null for any other message. */
export function summarySeedOf(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || !text.startsWith(`${SUMMARY_SEED_TAG}\n`)) return null;
  const lines = text.split('\n');
  // The tag, the agent's instruction (as the backend writes it), a blank line, then the summary.
  if (lines.length < 4 || !SEED_LINE.test(lines[1]) || lines[2] !== '') return null;
  const body = lines.slice(3).join('\n').trim();
  return body || null;
}

/**
 * The key of the transcript item that is the chat's summary seed, or null: its first user message, when that is a
 * seed with no images and the owner sent it (no sender line, as before anyone joined, or the owner's own).
 */
export function seedKeyOf(items: ReadonlyArray<{ kind: string; key?: string; text?: string; images?: unknown[]; from?: { role: string } }>): string | null {
  const first = items.find(it => it.kind === 'user');
  if (!first || first.images?.length || (first.from && first.from.role !== 'owner')) return null;
  return summarySeedOf(first.text) != null ? first.key ?? null : null;
}

/** About how many words a summary is, for the dialog's count. */
export function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}
