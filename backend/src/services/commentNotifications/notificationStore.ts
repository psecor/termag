/**
 * The inbox's rows (`notifications`): one per recipient per group, a comment
 * thread so far. A comment's write is one statement per recipient (INSERT … ON CONFLICT), so two comments racing in
 * one thread both count. Reads keep to the rows the person can still see: a space they are a member of, not deleted.
 */
import { randomUUID } from 'crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

export interface Actor {
  userId: string;
  /** The box whose agent wrote it. */
  instanceId?: string;
}

/** The most writers a row names: "Maya Chen, Sam and your agent". */
export const ACTORS_MAX = 3;

export interface NotificationRow {
  id: string;
  userId: string;
  kind: string;
  groupKey: string;
  reason: string;
  spaceId: string | null;
  threadId: string | null;
  latestCommentId: string | null;
  actors: Actor[];
  unreadCount: number;
  lastEventAt: Date;
  readAt: Date | null;
}

export interface CommentUpsert {
  userId: string;
  spaceId: string;
  threadId: string;
  commentId: string;
  reason: 'reply' | 'new-thread';
  actor: Actor;
  at: Date;
}

export interface CleanupResult { readExpired: number; unreadExpired: number; overCap: number; unreadable: number }

/** Read rows go after 30 days, unread ones untouched for 90, and nobody keeps more than their 200 newest. */
export const READ_KEEP_MS = 30 * 86_400_000;
export const UNREAD_KEEP_MS = 90 * 86_400_000;
export const ROWS_PER_PERSON = 200;

export interface NotificationStore {
  /**
   * A comment in a thread, for one recipient. No row yet: a new unread row, count 1. An unread row: count + 1, the
   * actor first among the actors, the newest comment and time moved on, its reason kept. A read row: unread again,
   * count 1, this actor alone, this reason, and its Slack copy cleared (a new unread run gets its own).
   */
  upsertComment(u: CommentUpsert): Promise<void>;
  /** Their newest `limit` rows they can still see, unread first. */
  list(userId: string, limit: number): Promise<NotificationRow[]>;
  /** How many of the rows they can still see are unread. */
  unreadCount(userId: string): Promise<number>;
  /** Marks one of their rows read; false when it isn't theirs or was read already. */
  markRead(userId: string, id: string, at: Date): Promise<boolean>;
  /** Marks every unread row of theirs read, or only those about these threads. How many it marked. */
  markAllRead(userId: string, at: Date, threadIds?: readonly string[]): Promise<number>;
  cleanup(now: Date): Promise<CleanupResult>;
}

export function groupKeyOf(threadId: string): string {
  return `comment-thread:${threadId}`;
}

export function actorOf(userId: string, instanceId: string | null | undefined): Actor {
  return instanceId ? { userId, instanceId } : { userId };
}

function sameActor(a: Actor, b: Actor): boolean {
  return a.userId === b.userId && (a.instanceId ?? null) === (b.instanceId ?? null);
}

/** The actors with `actor` first, each once, at most ACTORS_MAX. */
export function mergeActors(actor: Actor, actors: readonly Actor[]): Actor[] {
  return [actor, ...actors.filter(a => !sameActor(a, actor))].slice(0, ACTORS_MAX);
}

export function parseActors(v: unknown): Actor[] {
  if (!Array.isArray(v)) return [];
  const out: Actor[] = [];
  for (const a of v) {
    if (!a || typeof a !== 'object') continue;
    const o = a as Record<string, unknown>;
    if (typeof o.userId !== 'string' || !o.userId) continue;
    out.push(actorOf(o.userId, typeof o.instanceId === 'string' ? o.instanceId : null));
  }
  return out.slice(0, ACTORS_MAX);
}

/** Only rows about a space they can still read: a member, the space not deleted. */
function readable(userId: string): Prisma.NotificationWhereInput {
  return { userId, OR: [{ spaceId: null }, { space: { deletedAt: null, members: { some: { userId } } } }] };
}

type Row = Prisma.NotificationGetPayload<object>;

function rowOf(r: Row): NotificationRow {
  return {
    id: r.id, userId: r.userId, kind: r.kind, groupKey: r.groupKey, reason: r.reason, spaceId: r.spaceId,
    threadId: r.threadId, latestCommentId: r.latestCommentId, actors: parseActors(r.actors),
    unreadCount: r.unreadCount, lastEventAt: r.lastEventAt, readAt: r.readAt,
  };
}

export function prismaNotificationStore(prisma: PrismaClient): NotificationStore {
  return {
    async upsertComment(u) {
      const actors = JSON.stringify([u.actor]);
      // The column is a timestamp without a zone, which Prisma reads as UTC: a Date passed raw would be cast in the
      // session's zone instead, so it goes in as UTC explicitly (as tokenUsageSampler.ts does).
      // The actors merge in SQL, as mergeActors does: the new one first, each once (jsonb compares objects by
      // value), the first ACTORS_MAX kept.
      await prisma.$executeRaw`
        INSERT INTO "notifications"
          ("id", "userId", "kind", "groupKey", "reason", "spaceId", "threadId", "latestCommentId", "actors", "unreadCount", "lastEventAt")
        VALUES (${randomUUID()}, ${u.userId}, 'comment', ${groupKeyOf(u.threadId)}, ${u.reason}, ${u.spaceId}, ${u.threadId},
          ${u.commentId}, ${actors}::jsonb, 1, (${u.at.toISOString()}::timestamptz AT TIME ZONE 'UTC'))
        ON CONFLICT ("userId", "groupKey") DO UPDATE SET
          "unreadCount" = CASE WHEN "notifications"."readAt" IS NULL THEN "notifications"."unreadCount" + 1 ELSE 1 END,
          "actors" = CASE WHEN "notifications"."readAt" IS NULL THEN (
            SELECT COALESCE(jsonb_agg(d.e ORDER BY d.o), '[]'::jsonb) FROM (
              SELECT f.e, f.o FROM (
                SELECT t.e, t.o, row_number() OVER (PARTITION BY t.e ORDER BY t.o) AS n
                FROM jsonb_array_elements(EXCLUDED."actors" || "notifications"."actors") WITH ORDINALITY AS t(e, o)
              ) f WHERE f.n = 1 ORDER BY f.o LIMIT ${ACTORS_MAX}
            ) d
          ) ELSE EXCLUDED."actors" END,
          "reason" = CASE WHEN "notifications"."readAt" IS NULL THEN "notifications"."reason" ELSE EXCLUDED."reason" END,
          "latestCommentId" = CASE WHEN EXCLUDED."lastEventAt" >= "notifications"."lastEventAt" OR "notifications"."latestCommentId" IS NULL
            THEN EXCLUDED."latestCommentId" ELSE "notifications"."latestCommentId" END,
          "lastEventAt" = GREATEST(EXCLUDED."lastEventAt", "notifications"."lastEventAt"),
          "spaceId" = EXCLUDED."spaceId",
          "threadId" = EXCLUDED."threadId",
          "slackSentAt" = CASE WHEN "notifications"."readAt" IS NULL THEN "notifications"."slackSentAt" ELSE NULL END,
          "readAt" = NULL`;
    },

    async list(userId, limit) {
      // Unread first, newest first; then the newest read rows in what room is left.
      const unread = await prisma.notification.findMany({
        where: { ...readable(userId), readAt: null }, orderBy: [{ lastEventAt: 'desc' }, { id: 'asc' }], take: limit,
      });
      const read = unread.length >= limit ? [] : await prisma.notification.findMany({
        where: { ...readable(userId), readAt: { not: null } }, orderBy: [{ lastEventAt: 'desc' }, { id: 'asc' }], take: limit - unread.length,
      });
      return [...unread, ...read].map(rowOf);
    },

    unreadCount: userId => prisma.notification.count({ where: { ...readable(userId), readAt: null } }),

    async markRead(userId, id, at) {
      return (await prisma.notification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: at } })).count > 0;
    },

    async markAllRead(userId, at, threadIds) {
      if (threadIds && threadIds.length === 0) return 0;
      return (await prisma.notification.updateMany({
        where: { userId, readAt: null, ...(threadIds ? { threadId: { in: [...threadIds] } } : {}) },
        data: { readAt: at },
      })).count;
    },

    async cleanup(now) {
      const readExpired = (await prisma.notification.deleteMany({ where: { readAt: { lt: new Date(now.getTime() - READ_KEEP_MS) } } })).count;
      const unreadExpired = (await prisma.notification.deleteMany({
        where: { readAt: null, lastEventAt: { lt: new Date(now.getTime() - UNREAD_KEEP_MS) } },
      })).count;
      const overCap = await prisma.$executeRaw`
        DELETE FROM "notifications" n USING (
          SELECT r."id" FROM (
            SELECT "id", row_number() OVER (PARTITION BY "userId" ORDER BY "lastEventAt" DESC, "id") AS k FROM "notifications"
          ) r WHERE r.k > ${ROWS_PER_PERSON}
        ) x WHERE n."id" = x."id"`;
      // The list hides these already; this is housekeeping.
      const unreadable = await prisma.$executeRaw`
        DELETE FROM "notifications" n WHERE n."spaceId" IS NOT NULL AND (
          NOT EXISTS (SELECT 1 FROM "space_members" m WHERE m."spaceId" = n."spaceId" AND m."userId" = n."userId")
          OR EXISTS (SELECT 1 FROM "spaces" s WHERE s."id" = n."spaceId" AND s."deletedAt" IS NOT NULL)
        )`;
      return { readExpired, unreadExpired, overCap, unreadable };
    },
  };
}

/** The same rules in memory, for the route and notifier tests. `canRead` stands in for the membership join. */
export class MemoryNotificationStore implements NotificationStore {
  rows: NotificationRow[] = [];
  slackSent = new Map<string, Date | null>();
  constructor(public canRead: (userId: string, spaceId: string) => boolean = () => true) {}

  private visible(userId: string): NotificationRow[] {
    return this.rows.filter(r => r.userId === userId && (!r.spaceId || this.canRead(userId, r.spaceId)));
  }

  async upsertComment(u: CommentUpsert): Promise<void> {
    const key = groupKeyOf(u.threadId);
    const r = this.rows.find(x => x.userId === u.userId && x.groupKey === key);
    if (!r) {
      this.rows.push({
        id: randomUUID(), userId: u.userId, kind: 'comment', groupKey: key, reason: u.reason, spaceId: u.spaceId,
        threadId: u.threadId, latestCommentId: u.commentId, actors: [u.actor], unreadCount: 1, lastEventAt: u.at, readAt: null,
      });
      return;
    }
    if (r.readAt) {
      Object.assign(r, { unreadCount: 1, actors: [u.actor], reason: u.reason, readAt: null });
      this.slackSent.delete(r.id);
    } else {
      r.unreadCount++;
      r.actors = mergeActors(u.actor, r.actors);
    }
    if (u.at >= r.lastEventAt || !r.latestCommentId) r.latestCommentId = u.commentId;
    if (u.at > r.lastEventAt) r.lastEventAt = u.at;
    r.spaceId = u.spaceId;
  }

  async list(userId: string, limit: number): Promise<NotificationRow[]> {
    const rows = this.visible(userId).sort((a, b) => b.lastEventAt.getTime() - a.lastEventAt.getTime());
    return [...rows.filter(r => !r.readAt), ...rows.filter(r => r.readAt)].slice(0, limit).map(r => ({ ...r, actors: [...r.actors] }));
  }

  async unreadCount(userId: string): Promise<number> {
    return this.visible(userId).filter(r => !r.readAt).length;
  }

  async markRead(userId: string, id: string, at: Date): Promise<boolean> {
    const r = this.rows.find(x => x.id === id && x.userId === userId && !x.readAt);
    if (!r) return false;
    r.readAt = at;
    return true;
  }

  async markAllRead(userId: string, at: Date, threadIds?: readonly string[]): Promise<number> {
    let n = 0;
    for (const r of this.rows) {
      if (r.userId !== userId || r.readAt) continue;
      if (threadIds && (!r.threadId || !threadIds.includes(r.threadId))) continue;
      r.readAt = at;
      n++;
    }
    return n;
  }

  async cleanup(): Promise<CleanupResult> {
    return { readExpired: 0, unreadExpired: 0, overCap: 0, unreadable: 0 };
  }
}
