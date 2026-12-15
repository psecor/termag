// What a chat member was writing when they lost the chat, kept so a member who is removed gets those words back on
// the removed view (pages/chat/ChatRemoved.tsx). Copied when this tab sees them lose the chat, and as they leave it.
// In memory, for the tab's life, and kept per account: the draft store (chat/useHandedDraft.ts) is per chat, so
// reading it on the removed view could show what another account in this browser wrote (Devin, #2692).
//
// Known limit: their held messages (sent, waiting on the box) aren't given back. The server drops them with the
// removal, and telling one that went in from one the removal took, from the browser, kept
// finding races (a read that straddles the removal, repeats of the same words). A follow-up can have the server say.
import { readDraft, storage } from './useHandedDraft';

const drafts = new Map<string, string>();
const keyOf = (userId: string, chatKey: string) => `${userId}|${chatKey}`;

/**
 * The member's composer draft as it is now, for the removed view: copied while it is still their draft on screen
 * (when this tab sees them lose the chat, and as they leave it), and cleared once it's empty (sent, or wiped).
 */
export function keepDraftAtLoss(userId: string, chatKey: string): void {
  const d = readDraft(storage(), chatKey).trim();
  if (d) drafts.set(keyOf(userId, chatKey), d);
  else drafts.delete(keyOf(userId, chatKey));
}

/** What this person was writing here when they lost the chat (their draft), or nothing. */
export function unsentIn(userId: string, chatKey: string): string[] {
  const draft = drafts.get(keyOf(userId, chatKey));
  return draft ? [draft] : [];
}

/** For tests. */
export function resetUnsent(): void { drafts.clear(); }
