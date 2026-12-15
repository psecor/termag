/**
 * A project's sessions moved out of an earlier space into its Project files,
 * the database side of POST /api/spaces/:space/sessions/move-to (routes/spaces.ts,
 * which also copies the space's memory).
 *
 * A session's space is its workstream's `spaceId` (services/chatSpace.ts): its
 * header chip, its space memory, where its attachments go, and its Group by
 * Space group. Copy into Project files and Use as Project files move files
 * only, so a project's earlier sessions stayed on the old space. This re-points
 * them, and only them:
 *
 * - the caller's own sessions (the checkout's `Project.userId`), never anyone
 *   else's in a shared space;
 * - whose checkout belongs to this project (`Project.userProjectId`); other
 *   projects' sessions, and ones with no project, stay;
 * - not an automation's runs: those belong to the automation's space, which
 *   doesn't move.
 *
 * `spaceFixedAt` stays as it was: the chat's space is still decided, now as
 * the project's files. Re-running moves nothing twice (the write only takes
 * rows still in the source space).
 *
 * Grants. A moved session's box needs the target space to load its memory
 * (chatSpaceFor `reachable`). The target is the project's Project files, which
 * the box already gets by the existing path (services/projectFiles.ts
 * grantFilesToBox: on a capable agent's hello, at a session's start and before
 * each chat turn). This grants it now, by that same path, to each moved
 * session's box whose agent is connected; a box that isn't gets it on its next
 * hello. A box whose agent doesn't announce project-files-v1 gets nothing, as
 * for any session started in Project files.
 */
import { prisma } from '../db';
import { memberOf } from './projectAccess';
import type { FlagUser } from './featureFlags';
import { grantFilesToBox } from './projectFiles';
import { notifyWorkspaceChange } from './workspaceEvents';

/** What a move would leave behind in the source, by why. */
export interface SessionsStaying {
  /** The caller's sessions of other projects, or of none. */
  otherProjects: number;
  /** Runs of the space's automations. */
  automationRuns: number;
  /** Other people's sessions in the space. */
  otherPeople: number;
}

export interface SessionMoveCount { sessions: number; stay: SessionsStaying }

/** The database a move reads and writes; Prisma's client in production, a fake in tests. */
export interface SessionMoveDb {
  userProject: { findFirst(args: unknown): Promise<unknown> };
  workstream: {
    count(args: unknown): Promise<number>;
    findMany(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
}

/** The sessions a move takes: the caller's own, of this project, in `fromSpaceId`, not an automation's run. */
export function movableWhere(userId: string, userProjectId: string, fromSpaceId: string) {
  return { spaceId: fromSpaceId, automationRun: { is: null }, project: { userId, userProjectId } };
}

/**
 * The project and its live Project files' id (null with none), when the caller is one of its editors or owners
 * (services/projectAccess.ts); null otherwise. A move takes only their own sessions (movableWhere).
 */
export async function projectOf(userId: string, userProjectId: string, db: SessionMoveDb = prisma as unknown as SessionMoveDb): Promise<{ id: string; name: string; filesSpaceId: string | null } | null> {
  const row = await db.userProject.findFirst({
    where: { AND: [{ id: userProjectId }, memberOf(userId, 'editor')] },
    select: { id: true, name: true, filesSpace: { select: { id: true, deletedAt: true } } },
  }) as { id: string; name: string; filesSpace: { id: string; deletedAt: Date | null } | null } | null;
  if (!row) return null;
  return { id: row.id, name: row.name, filesSpaceId: row.filesSpace && !row.filesSpace.deletedAt ? row.filesSpace.id : null };
}

/** How many sessions a move takes, and how many stay and why. */
export async function countSessionMove(userId: string, userProjectId: string, fromSpaceId: string, db: SessionMoveDb = prisma as unknown as SessionMoveDb): Promise<SessionMoveCount> {
  const [sessions, otherProjects, automationRuns, otherPeople] = await Promise.all([
    db.workstream.count({ where: movableWhere(userId, userProjectId, fromSpaceId) }),
    db.workstream.count({
      where: {
        spaceId: fromSpaceId, automationRun: { is: null },
        project: { userId, OR: [{ userProjectId: null }, { userProjectId: { not: userProjectId } }] },
      },
    }),
    db.workstream.count({ where: { spaceId: fromSpaceId, automationRun: { isNot: null }, project: { userId } } }),
    db.workstream.count({ where: { spaceId: fromSpaceId, project: { userId: { not: userId } } } }),
  ]);
  return { sessions, stay: { otherProjects, automationRuns, otherPeople } };
}

type MovedRow = { id: string; project: { instance: { id: string; name: string; kind: string; userId: string | null } | null } };

/**
 * Re-points the movable sessions to `toSpaceId`, then grants it to their
 * connected boxes (`grant`, grantNow in production). Returns how many moved.
 */
export async function moveSessions(
  user: FlagUser & { id: string }, userProjectId: string, fromSpaceId: string, toSpaceId: string,
  opts: { db?: SessionMoveDb; grant?: (user: FlagUser & { id: string }, boxes: MovedRow['project']['instance'][], userProjectId: string) => Promise<void> } = {},
): Promise<number> {
  const db = opts.db ?? prisma as unknown as SessionMoveDb;
  // Only while `toSpaceId` is still the project's Project files, checked in the write itself: a Use as that lands
  // between the route's check and this moves nothing into the space it replaced (Devin, #2047).
  const base = movableWhere(user.id, userProjectId, fromSpaceId);
  const where = { ...base, project: { ...base.project, userProject: { is: { filesSpaceId: toSpaceId } } } };
  // Which boxes to grant: read before the write, which then takes only rows still in the source.
  const rows = await db.workstream.findMany({
    where, select: { id: true, project: { select: { instance: { select: { id: true, name: true, kind: true, userId: true } } } } },
  }) as MovedRow[];
  if (rows.length === 0) return 0;
  const { count } = await db.workstream.updateMany({ where: { ...where, id: { in: rows.map(r => r.id) } }, data: { spaceId: toSpaceId } });
  if (count > 0) {
    notifyWorkspaceChange(user.id, 'projects');
    const boxes = [...new Map(rows.flatMap(r => (r.project.instance ? [[r.project.instance.id, r.project.instance] as const] : []))).values()];
    await (opts.grant ?? grantNow)(user, boxes, userProjectId).catch(err => console.warn(`[PROJECT-FILES] ${userProjectId}: grants after a session move: ${(err as Error).message}`));
  }
  return count;
}

/** The project's files on each of `boxes` whose agent is connected, by the grant path every session takes (grantFilesToBox). */
async function grantNow(user: FlagUser & { id: string }, boxes: MovedRow['project']['instance'][], userProjectId: string): Promise<void> {
  const { instanceAgentTransport } = await import('./agentRegistry');
  for (const box of boxes) {
    if (!box || box.userId !== user.id) continue;
    const agent = instanceAgentTransport(box.id);
    // Not connected: its next hello grants it (grantOnHello, for every project with a live checkout there).
    if (!agent?.helloReceived) continue;
    await grantFilesToBox(user, box, agent.capabilities, [userProjectId]);
  }
}

/** The person as the flags and grants read them, or null. */
export async function moverOf(userId: string): Promise<(FlagUser & { id: string }) | null> {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true },
  });
}

/** sessions/move-to's database side (routes/spaces.ts SpaceSessionMoves), as the calling person. */
export const prismaSessionMoves = {
  project: (userId: string, userProjectId: string) => projectOf(userId, userProjectId),
  count: (userId: string, userProjectId: string, fromSpaceId: string) => countSessionMove(userId, userProjectId, fromSpaceId),
  move: async (userId: string, userProjectId: string, fromSpaceId: string, toSpaceId: string) => {
    const user = await moverOf(userId);
    return user ? moveSessions(user, userProjectId, fromSpaceId, toSpaceId) : 0;
  },
};
