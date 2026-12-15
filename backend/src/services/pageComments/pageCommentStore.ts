/**
 * The rows behind page comments (PageComment): an
 * interface, the Prisma store, and an in-memory one for tests. The routes
 * (routes/pageComments.ts) decide who may do what; this only reads and writes.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { movedCommentPath, type PageAnchor, type PageCommentRecord, type SentState } from './pageComments';

export interface NewComment {
  spaceId: string;
  path: string;
  threadId: string | null;
  anchor: PageAnchor | null;
  body: string;
  authorUserId: string;
  actorInstanceId: string | null;
}

/** A send of threads to an agent session. */
export interface SentMark {
  at: Date;
  byId: string;
  batch: string;
  projectId: string;
  workstream: string;
  name: string;
}

/** One send of threads to a session, as the send route recorded it (sentSettle.ts settles it by this). */
export interface SentBatch {
  /** The send's id, minted by the send route (`sentBatch`). */
  batch: string;
  /** Who sent it (`sentById`). */
  byId: string;
  projectId: string;
  workstream: string;
}

/** A file path, or every path under a folder (`prefix` ends in `/`). */
export type CommentTarget = { path: string } | { prefix: string };

export interface PageCommentStore {
  /**
   * Every comment on one file, oldest first: its threads, and their replies read through the thread (a reply's own
   * path is only a record; a thread's is the truth, so a reply written while its file moved still shows).
   */
  forPath(spaceId: string, path: string): Promise<PageCommentRecord[]>;
  get(id: string): Promise<PageCommentRecord | null>;
  /** A thread's first comment and its replies, oldest first, wherever its file is now. */
  threadRows(threadId: string): Promise<PageCommentRecord[]>;
  /** How many threads a file has, and replies a thread has: for the caps (pageComments.ts). */
  threadCount(spaceId: string, path: string): Promise<number>;
  replyCount(threadId: string): Promise<number>;
  /** Stores a comment; a reply whose thread is gone throws ThreadGoneError. */
  create(c: NewComment): Promise<PageCommentRecord>;
  /** Resolves a thread (`by` set, with the box whose agent did it, if one did) or reopens it (null). */
  /**
   * Resolves a comment (`by`) or reopens it (null). A thread sent to an agent changes with it, in the same statement:
   * resolved, it is `done`; reopened, it is unsent, every sent field cleared, so the next Send counts it. Together
   * (one statement, or one transaction holding the row), so a send landing between a reopen and its sent-state change
   * can't be undone by it, nor a lost race stamp `done` on a thread that is open again (Bugbot, #2614).
   */
  setResolved(id: string, by: { userId: string; at: Date; instanceId?: string | null } | null): Promise<PageCommentRecord>;
  /**
   * Marks threads sent to an agent session, `working`: only the ids among `ids` that are open threads at `path` in
   * the space and no agent is working on (one sent before and since answered goes again, to this session). The ids it
   * marked.
   */
  markSent(spaceId: string, path: string, ids: string[], mark: SentMark): Promise<string[]>;
  /** A send that didn't reach its session: its batch's threads, sent by `byId` and still `working`, are unsent again. The ids it cleared. */
  clearSent(spaceId: string, batch: string, byId: string): Promise<string[]>;
  /**
   * Moves a sent thread to `to` (null: unsent, every sent field cleared) only while its state is one of `from`, and, with
   * `batch`, only while it is still in that send (a newer send isn't answered by a reply to the old; Bugbot, #2614), in
   * one statement. Whether it did.
   */
  setSentState(threadId: string, from: readonly SentState[], to: SentState | null, batch?: string): Promise<boolean>;
  /**
   * Unsends the threads of one send still `working`: only rows in that send (`sentBatch`), by its sender
   * (`sentById`), to that session, in one statement. A newer send of a thread is another batch, so it's left alone;
   * nobody else's send is touched (sentSettle.ts). The rows it changed.
   */
  settleBatch(b: SentBatch): Promise<Array<{ id: string; spaceId: string; path: string }>>;
  /**
   * Records the turn that took a send (`sentTurnId`): only its own rows, as settleBatch picks them, still `working`
   * and bound to no turn yet, so a repeated answer never moves them (in the database, so a restart doesn't
   * lose it). How many it marked.
   */
  bindTurn(b: SentBatch, turnId: string): Promise<number>;
  /**
   * Unsends the threads a turn took and left `working`, at its end: only rows of that session bound to that turn
   * (bindTurn), in one statement, on the session and state index. The rows it changed.
   */
  settleTurn(projectId: string, workstream: string, turnId: string): Promise<Array<{ id: string; spaceId: string; path: string }>>;
  /** Removes a comment; a thread's first comment takes its replies with it. */
  remove(id: string): Promise<void>;
  /** Removes a thread only while it is still at `path`, in one statement (a move may be taking it along). Whether it did. */
  removeIfAt(id: string, path: string): Promise<boolean>;
  /** A file or a folder moved within the space: its comments move with it. How many moved. */
  move(spaceId: string, from: string, to: string): Promise<number>;
  /**
   * A file or a folder went (deleted, or moved to another space): its threads go too, and their replies with them
   * (the foreign key). Only threads are matched by path: a reply's own path is a record, and may be stale after a
   * move, so matching it could take a reply from a thread that moved away. How many threads went.
   */
  removeFor(spaceId: string, target: CommentTarget): Promise<number>;
}

const FILE = 'file';

/** A reply's thread was removed before the reply could be stored. */
export class ThreadGoneError extends Error {
  constructor() { super('That thread was removed'); }
}

function record(row: Omit<PageCommentRecord, 'anchor'> & { anchor: Prisma.JsonValue | null }): PageCommentRecord {
  return { ...row, anchor: row.anchor ?? null };
}

const UNSENT = {
  sentAt: null, sentById: null, sentBatch: null, sentToProjectId: null, sentToWorkstream: null, sentToName: null, sentState: null,
  sentTurnId: null,
} as const;

export function prismaPageCommentStore(prisma: PrismaClient): PageCommentStore {
  return {
    async forPath(spaceId, path) {
      const rows = await prisma.pageComment.findMany({
        where: { spaceId, targetKind: FILE, OR: [{ threadId: null, path }, { thread: { is: { path } } }] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return rows.map(record);
    },
    async get(id) {
      const row = await prisma.pageComment.findUnique({ where: { id } });
      return row ? record(row) : null;
    },
    async threadRows(threadId) {
      const rows = await prisma.pageComment.findMany({ where: { OR: [{ id: threadId, threadId: null }, { threadId }] }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      return rows.map(record);
    },
    threadCount: (spaceId, path) => prisma.pageComment.count({ where: { spaceId, targetKind: FILE, path, threadId: null } }),
    replyCount: threadId => prisma.pageComment.count({ where: { threadId } }),
    async create(c) {
      const row = await prisma.pageComment.create({
        data: {
          spaceId: c.spaceId, targetKind: FILE, path: c.path, threadId: c.threadId,
          anchor: c.anchor === null ? undefined : (c.anchor as unknown as Prisma.InputJsonValue),
          body: c.body, authorUserId: c.authorUserId, actorInstanceId: c.actorInstanceId,
        },
      }).catch(err => {
        // A reply whose thread was removed between the route's read and this insert (the foreign key).
        if (c.threadId && (err as { code?: string }).code === 'P2003') throw new ThreadGoneError();
        throw err;
      });
      return record(row);
    },
    async setResolved(id, by) {
      if (!by) {
        const row = await prisma.pageComment.update({ where: { id }, data: { resolvedAt: null, resolvedById: null, resolvedByInstanceId: null, ...UNSENT } });
        return record(row);
      }
      // A sent thread is done once resolved; one never sent stays so. One transaction: the first update holds the row,
      // so a send or a reopen waits for both writes, and sees the thread resolved and done.
      const [, , row] = await prisma.$transaction([
        prisma.pageComment.update({ where: { id }, data: { resolvedAt: by.at, resolvedById: by.userId, resolvedByInstanceId: by.instanceId ?? null } }),
        prisma.pageComment.updateMany({ where: { id, sentState: { not: null } }, data: { sentState: 'done' } }),
        prisma.pageComment.findUniqueOrThrow({ where: { id } }),
      ]);
      return record(row);
    },
    // One UPDATE … RETURNING each, so the ids answered are the rows this statement changed: a resolve or a re-send
    // landing between a read and the update can't be reported as done (Devin, #2601).
    async markSent(spaceId, path, ids, mark) {
      if (!ids.length) return [];
      const rows = await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE "page_comments" SET "sentAt" = ${mark.at}, "sentById" = ${mark.byId}, "sentBatch" = ${mark.batch},
          "sentToProjectId" = ${mark.projectId}, "sentToWorkstream" = ${mark.workstream}, "sentToName" = ${mark.name},
          "sentState" = 'working', "sentTurnId" = NULL
        WHERE "id" = ANY(${ids}::text[]) AND "spaceId" = ${spaceId} AND "targetKind" = ${FILE} AND "path" = ${path}
          AND "threadId" IS NULL AND "resolvedAt" IS NULL
          -- One an agent is working on stays its: a second send (another editor's, from a card picked before) skips it
          -- rather than taking it over (Devin, #2613). A replied one may go again.
          AND ("sentState" IS NULL OR "sentState" <> 'working')
        RETURNING "id"`;
      const marked = new Set(rows.map(r => r.id));
      return ids.filter(id => marked.has(id));
    },
    async clearSent(spaceId, batch, byId) {
      const rows = await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE "page_comments" SET "sentAt" = NULL, "sentById" = NULL, "sentBatch" = NULL, "sentToProjectId" = NULL,
          "sentToWorkstream" = NULL, "sentToName" = NULL, "sentState" = NULL, "sentTurnId" = NULL
        WHERE "spaceId" = ${spaceId} AND "threadId" IS NULL AND "sentBatch" = ${batch} AND "sentById" = ${byId}
          AND "sentState" = 'working'
        RETURNING "id"`;
      return rows.map(r => r.id).sort();
    },
    async setSentState(threadId, from, to, batch) {
      const data = to === null ? UNSENT : { sentState: to };
      const r = await prisma.pageComment.updateMany({ where: { id: threadId, threadId: null, sentState: { in: [...from] }, ...(batch ? { sentBatch: batch } : {}) }, data });
      return r.count > 0;
    },
    // On the (sentToProjectId, sentToWorkstream, sentState) index, as settleBatch and settleTurn.
    async bindTurn(b, turnId) {
      return prisma.$executeRaw`
        UPDATE "page_comments" SET "sentTurnId" = ${turnId}
        WHERE "sentToProjectId" = ${b.projectId} AND "sentToWorkstream" = ${b.workstream} AND "sentState" = 'working'
          AND "sentBatch" = ${b.batch} AND "sentById" = ${b.byId} AND "threadId" IS NULL AND "sentTurnId" IS NULL`;
    },
    async settleTurn(projectId, workstream, turnId) {
      return prisma.$queryRaw<Array<{ id: string; spaceId: string; path: string }>>`
        UPDATE "page_comments" SET "sentAt" = NULL, "sentById" = NULL, "sentBatch" = NULL, "sentToProjectId" = NULL,
          "sentToWorkstream" = NULL, "sentToName" = NULL, "sentState" = NULL, "sentTurnId" = NULL
        WHERE "sentToProjectId" = ${projectId} AND "sentToWorkstream" = ${workstream} AND "sentState" = 'working'
          AND "sentTurnId" = ${turnId} AND "threadId" IS NULL
        RETURNING "id", "spaceId", "path"`;
    },
    async settleBatch(b) {
      return prisma.$queryRaw<Array<{ id: string; spaceId: string; path: string }>>`
        UPDATE "page_comments" SET "sentAt" = NULL, "sentById" = NULL, "sentBatch" = NULL, "sentToProjectId" = NULL,
          "sentToWorkstream" = NULL, "sentToName" = NULL, "sentState" = NULL, "sentTurnId" = NULL
        WHERE "sentToProjectId" = ${b.projectId} AND "sentToWorkstream" = ${b.workstream} AND "sentState" = 'working'
          AND "sentBatch" = ${b.batch} AND "sentById" = ${b.byId} AND "threadId" IS NULL
        RETURNING "id", "spaceId", "path"`;
    },
    async remove(id) {
      await prisma.pageComment.deleteMany({ where: { id } });
    },
    async removeIfAt(id, path) {
      return (await prisma.pageComment.deleteMany({ where: { id, path, threadId: null } })).count > 0;
    },
    async move(spaceId, from, to) {
      if (!from.endsWith('/')) {
        return (await prisma.pageComment.updateMany({ where: { spaceId, targetKind: FILE, path: from }, data: { path: to } })).count;
      }
      // A folder: every path under it keeps its rest. starts_with, not LIKE, so a path's % or _ is only itself;
      // char_length in SQL, since a JS length counts UTF-16 units and substr counts characters.
      return prisma.$executeRaw`
        UPDATE "page_comments" SET "path" = ${to} || substr("path", char_length(${from}::text) + 1)
        WHERE "spaceId" = ${spaceId} AND "targetKind" = ${FILE} AND starts_with("path", ${from})`;
    },
    async removeFor(spaceId, target) {
      if ('path' in target) return (await prisma.pageComment.deleteMany({ where: { spaceId, targetKind: FILE, threadId: null, path: target.path } })).count;
      // starts_with, not Prisma's startsWith (a LIKE that would read the folder's _ or % as wildcards).
      return prisma.$executeRaw`
        DELETE FROM "page_comments"
        WHERE "spaceId" = ${spaceId} AND "targetKind" = ${FILE} AND "threadId" IS NULL AND starts_with("path", ${target.prefix})`;
    },
  };
}

/** The same rules in memory, for the route tests. */
export class MemoryPageCommentStore implements PageCommentStore {
  rows: PageCommentRecord[] = [];
  private seq = 0;
  private clock = Date.parse('2026-11-24T12:00:00Z');

  async forPath(spaceId: string, path: string) {
    const threads = new Set(this.rows.filter(r => r.spaceId === spaceId && r.threadId === null && r.path === path).map(r => r.id));
    return this.rows.filter(r => threads.has(r.threadId === null ? r.id : r.threadId)).map(r => ({ ...r }));
  }
  async get(id: string) {
    const r = this.rows.find(x => x.id === id);
    return r ? { ...r } : null;
  }
  async threadRows(threadId: string) {
    return this.rows.filter(r => (r.id === threadId && r.threadId === null) || r.threadId === threadId).map(r => ({ ...r }));
  }
  async threadCount(spaceId: string, path: string) {
    return this.rows.filter(r => r.spaceId === spaceId && r.path === path && r.threadId === null).length;
  }
  async replyCount(threadId: string) {
    return this.rows.filter(r => r.threadId === threadId).length;
  }
  async create(c: NewComment) {
    if (c.threadId && !this.rows.some(x => x.id === c.threadId)) throw new ThreadGoneError();
    const r: PageCommentRecord = {
      id: `c${++this.seq}`, spaceId: c.spaceId, targetKind: FILE, path: c.path, threadId: c.threadId, anchor: c.anchor,
      body: c.body, authorUserId: c.authorUserId, actorInstanceId: c.actorInstanceId,
      createdAt: new Date(this.clock += 1000), resolvedAt: null, resolvedById: null, resolvedByInstanceId: null, ...UNSENT,
    };
    this.rows.push(r);
    return { ...r };
  }
  async setResolved(id: string, by: { userId: string; at: Date; instanceId?: string | null } | null) {
    const r = this.rows.find(x => x.id === id);
    if (!r) throw new Error('no such comment');
    r.resolvedAt = by?.at ?? null;
    r.resolvedById = by?.userId ?? null;
    r.resolvedByInstanceId = by?.instanceId ?? null;
    if (!by) Object.assign(r, UNSENT);
    else if (r.sentState) r.sentState = 'done';
    return { ...r };
  }
  async markSent(spaceId: string, path: string, ids: string[], mark: SentMark) {
    const out: string[] = [];
    for (const r of this.rows) {
      if (!ids.includes(r.id) || r.spaceId !== spaceId || r.path !== path || r.threadId !== null || r.resolvedAt) continue;
      Object.assign(r, {
        sentAt: mark.at, sentById: mark.byId, sentBatch: mark.batch, sentToProjectId: mark.projectId,
        sentToWorkstream: mark.workstream, sentToName: mark.name, sentState: 'working', sentTurnId: null,
      });
      out.push(r.id);
    }
    return out;
  }
  async clearSent(spaceId: string, batch: string, byId: string) {
    const out: string[] = [];
    for (const r of this.rows) {
      if (r.spaceId !== spaceId || r.threadId !== null || r.sentBatch !== batch || r.sentById !== byId || r.sentState !== 'working') continue;
      Object.assign(r, UNSENT);
      out.push(r.id);
    }
    return out;
  }
  async setSentState(threadId: string, from: readonly SentState[], to: SentState | null, batch?: string) {
    const r = this.rows.find(x => x.id === threadId && x.threadId === null);
    if (!r || !r.sentState || !from.includes(r.sentState as SentState) || (batch && r.sentBatch !== batch)) return false;
    if (to === null) Object.assign(r, UNSENT); else r.sentState = to;
    return true;
  }
  /** Its own rows (settleBatch's), still working. */
  private ofBatch(b: SentBatch) {
    return this.rows.filter(r => r.threadId === null && r.sentState === 'working' && r.sentBatch === b.batch && r.sentById === b.byId
      && r.sentToProjectId === b.projectId && r.sentToWorkstream === b.workstream);
  }
  async bindTurn(b: SentBatch, turnId: string) {
    const rows = this.ofBatch(b).filter(r => r.sentTurnId === null);
    for (const r of rows) r.sentTurnId = turnId;
    return rows.length;
  }
  async settleTurn(projectId: string, workstream: string, turnId: string) {
    const out: Array<{ id: string; spaceId: string; path: string }> = [];
    for (const r of this.rows) {
      if (r.threadId !== null || r.sentState !== 'working' || r.sentTurnId !== turnId || r.sentToProjectId !== projectId || r.sentToWorkstream !== workstream) continue;
      Object.assign(r, UNSENT);
      out.push({ id: r.id, spaceId: r.spaceId, path: r.path });
    }
    return out;
  }
  async settleBatch(b: SentBatch) {
    const out: Array<{ id: string; spaceId: string; path: string }> = [];
    for (const r of this.rows) {
      if (r.threadId !== null || r.sentState !== 'working' || r.sentBatch !== b.batch || r.sentById !== b.byId
        || r.sentToProjectId !== b.projectId || r.sentToWorkstream !== b.workstream) continue;
      Object.assign(r, UNSENT);
      out.push({ id: r.id, spaceId: r.spaceId, path: r.path });
    }
    return out;
  }
  async remove(id: string) {
    this.rows = this.rows.filter(r => r.id !== id && r.threadId !== id);
  }
  async removeIfAt(id: string, path: string) {
    const r = this.rows.find(x => x.id === id && x.threadId === null && x.path === path);
    if (!r) return false;
    await this.remove(id);
    return true;
  }
  async move(spaceId: string, from: string, to: string) {
    let n = 0;
    for (const r of this.rows) {
      if (r.spaceId !== spaceId) continue;
      const next = movedCommentPath(r.path, from, to);
      if (next !== null) { r.path = next; n++; }
    }
    return n;
  }
  async removeFor(spaceId: string, target: CommentTarget) {
    const gone = new Set(this.rows.filter(r => r.spaceId === spaceId && r.threadId === null
      && ('path' in target ? r.path === target.path : r.path.startsWith(target.prefix))).map(r => r.id));
    this.rows = this.rows.filter(r => !gone.has(r.id) && !(r.threadId && gone.has(r.threadId)));
    return gone.size;
  }
}
