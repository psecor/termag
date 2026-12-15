/**
 * Who hears about a comment. Pure, and the one place the rule
 * lives, so a change to it (a page's author in place of its space's owners, say) is a change here.
 *
 * - A reply: everyone who has written in the thread, its first comment or a reply, a person or their agent.
 * - A new thread: the owners of the page's space (`SpaceMember.role = 'owner'`).
 * - Never the author of a comment they typed. A comment a box token wrote (`actorInstanceId` set) is the agent's,
 *   not its owner's own, so its owner hears it like anyone else.
 *
 * Owners don't hear replies in threads they aren't in, and resolve, reopen and remove notify nobody.
 */

export type CommentReason = 'reply' | 'new-thread';

export interface CommentWriteFacts {
  reason: CommentReason;
  /** The comment's person: its author, or the owner of the box whose agent wrote it. */
  authorUserId: string;
  /** Set when a box token wrote it. */
  actorInstanceId: string | null;
  /** The people behind every comment already in the thread, the new one included or not. A reply's only. */
  threadWriters: readonly string[];
  /** The space's owners. A new thread's only. */
  spaceOwners: readonly string[];
}

export function commentRecipients(f: CommentWriteFacts): string[] {
  const out = new Set(f.reason === 'reply' ? f.threadWriters : f.spaceOwners);
  if (!f.actorInstanceId) out.delete(f.authorUserId);
  return [...out];
}
