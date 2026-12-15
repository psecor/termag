/**
 * An inbox row as the browser shows it. Pure. The row keeps no text,
 * so each list reads the thread's first comment (its anchor, its path now, who started it) and the newest comment
 * (its body), and names the people and boxes.
 */
import type { NotificationRow } from './notificationStore';

/** The most of the newest comment an item carries; the browser clamps it to two lines anyway. */
export const ITEM_BODY_MAX = 300;

export interface InboxComment {
  id: string;
  path: string;
  anchor: unknown;
  body: string;
  authorUserId: string;
  actorInstanceId: string | null;
  resolvedAt: Date | null;
}

export interface InboxActorView {
  /** The person: the author, or the owner of the box whose agent wrote it (for their avatar). */
  userId: string;
  name: string;
  /** Set when the actor is a box's agent: whose box, and its name. */
  agent?: { mine: boolean; box: string | null };
}

export interface InboxItemView {
  id: string;
  reason: string;
  unread: boolean;
  /** Comments since it was last read. */
  count: number;
  at: string;
  actors: InboxActorView[];
  /** The space's name, for the link and the item's foot. */
  space: string;
  path: string;
  thread: string;
  /** Who started the thread: "Sam started a thread on your page". */
  startedBy: InboxActorView;
  /** The thread was started by the viewer or their agent: "replied in your thread". */
  yourThread: boolean;
  resolved: boolean;
  /** The anchor's quoted text, when the anchor has one. */
  quote: string | null;
  /** The newest comment, cut at ITEM_BODY_MAX, and who wrote it. */
  body: string;
  bodyBy: InboxActorView | null;
}

export interface InboxFacts {
  viewer: string;
  comments: ReadonlyMap<string, InboxComment>;
  spaceNames: ReadonlyMap<string, string>;
  person: (userId: string) => string;
  box: (instanceId: string) => string | null;
}

export function anchorQuote(anchor: unknown): string | null {
  if (!anchor || typeof anchor !== 'object') return null;
  const q = (anchor as Record<string, unknown>).quote;
  if (!q || typeof q !== 'object') return null;
  const exact = (q as Record<string, unknown>).exact;
  return typeof exact === 'string' && exact.trim() ? exact.trim() : null;
}

function cut(s: string, max: number): string {
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

function actorView(f: InboxFacts, userId: string, instanceId: string | null | undefined): InboxActorView {
  if (!instanceId) return { userId, name: f.person(userId) };
  return { userId, name: f.person(userId), agent: { mine: userId === f.viewer, box: f.box(instanceId) } };
}

/** Each row's view, in the rows' order; a row whose thread, or space, can't be read back is left out. */
export function inboxItems(rows: readonly NotificationRow[], f: InboxFacts): InboxItemView[] {
  const out: InboxItemView[] = [];
  for (const r of rows) {
    if (!r.threadId || !r.spaceId) continue;
    const thread = f.comments.get(r.threadId);
    const space = f.spaceNames.get(r.spaceId);
    if (!thread || !space) continue;
    // The newest comment, or the thread's first when that one has been removed since.
    const latest = (r.latestCommentId ? f.comments.get(r.latestCommentId) : undefined) ?? thread;
    out.push({
      id: r.id,
      reason: r.reason,
      unread: !r.readAt,
      count: r.readAt ? 0 : r.unreadCount,
      at: r.lastEventAt.toISOString(),
      actors: r.actors.map(a => actorView(f, a.userId, a.instanceId)),
      space,
      path: thread.path,
      thread: thread.id,
      startedBy: actorView(f, thread.authorUserId, thread.actorInstanceId),
      yourThread: thread.authorUserId === f.viewer,
      resolved: thread.resolvedAt !== null,
      quote: anchorQuote(thread.anchor),
      body: cut(latest.body, ITEM_BODY_MAX),
      bodyBy: actorView(f, latest.authorUserId, latest.actorInstanceId),
    });
  }
  return out;
}
