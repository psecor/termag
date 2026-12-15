/**
 * A comment write becoming inbox rows. The comment routes call it once
 * the comment is stored and its SpaceEvent recorded, a new thread or a reply, never awaited: it never fails the
 * write. Each recipient (recipients.ts) who can still read the space, has comment-notifications-enabled and has at
 * least one of their switches on gets one upsert, then one live frame on their status sockets.
 */
import { commentRecipients, type CommentReason, type CommentWriteFacts } from './recipients';
import { actorOf, type NotificationStore } from './notificationStore';
import type { SpaceRole } from '../spaces/spaceAccess';

export interface WrittenComment {
  id: string;
  spaceId: string;
  /** The thread's first comment for a reply; null on a new thread's own first comment. */
  threadId: string | null;
  authorUserId: string;
  actorInstanceId: string | null;
  createdAt: Date;
}

export interface CommentNotifierDeps {
  store: NotificationStore;
  /** The people behind each comment in the thread, its first one included. */
  threadWriters: (threadId: string) => Promise<string[]>;
  /** The space's members and their roles, or null when it's gone or deleted. */
  members: (spaceId: string) => Promise<ReadonlyMap<string, SpaceRole> | null>;
  /** comment-notifications-enabled for the person, and at least one of their comment switches on. */
  wants: (userId: string) => Promise<boolean>;
  /** Tells every process to send the person a live frame. */
  publish: (userId: string) => void;
  /** The rule, swappable in tests. */
  recipients?: (f: CommentWriteFacts) => string[];
}

export function commentNotifier(deps: CommentNotifierDeps) {
  const rule = deps.recipients ?? commentRecipients;
  /** The people it wrote a row for. */
  return async function notifyCommentWrite(c: WrittenComment): Promise<string[]> {
    const reason: CommentReason = c.threadId ? 'reply' : 'new-thread';
    const threadId = c.threadId ?? c.id;
    const members = await deps.members(c.spaceId);
    if (!members) return [];
    const owners = [...members].filter(([, role]) => role === 'owner').map(([userId]) => userId);
    const writers = reason === 'reply' ? await deps.threadWriters(threadId) : [];
    const candidates = rule({ reason, authorUserId: c.authorUserId, actorInstanceId: c.actorInstanceId, threadWriters: writers, spaceOwners: owners });
    const notified: string[] = [];
    for (const userId of candidates) {
      // Only people who can read the space now: a former member's thread replies stay unheard.
      if (!members.has(userId)) continue;
      if (!await deps.wants(userId).catch(() => false)) continue;
      try {
        await deps.store.upsertComment({
          userId, spaceId: c.spaceId, threadId, commentId: c.id, reason,
          actor: actorOf(c.authorUserId, c.actorInstanceId), at: c.createdAt,
        });
      } catch (err) {
        // One person's row failing costs only their notification.
        console.warn(`[NOTIFICATIONS] row for ${userId} on thread ${threadId} failed: ${(err as Error).message}`);
        continue;
      }
      deps.publish(userId);
      notified.push(userId);
    }
    return notified;
  };
}
