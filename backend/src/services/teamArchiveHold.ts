/**
 * A checkout of an archived team project stays archived (T9-3): the owner's archive sweeps every member's
 * checkouts of it (routes/userProjectWrites.ts sweepArchivedTeamProject) for as long as the project is archived,
 * so one reopened on its own would be archived again under its member. Every path that brings a single checkout
 * back (a chat's reopen, Lab's PATCH and its create-with-unarchive) asks `teamArchiveHold` before it wakes a box,
 * and writes the unarchive with `unarchiveUnlessHeld`, which reads the project again under its lock (the lock the
 * sweep and an unarchive take). A plain create doesn't bring back a held checkout from another box at all
 * (services/repoCreate.ts archivedLookups): it makes a new one. After an owner unarchives the project, each
 * checkout reopens as before.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { lockProject } from './projectMemberRows';

export interface TeamArchiveHold { status: 409; error: string; code: 'team_project_archived' }

const holdFor = (name: string): TeamArchiveHold => ({
  status: 409, code: 'team_project_archived',
  error: `${name} is archived: its sessions reopen once an owner unarchives it`,
});

async function heldIn(db: Prisma.TransactionClient | typeof prisma, userProjectId: string | null): Promise<TeamArchiveHold | null> {
  if (!userProjectId) return null;
  const p = await db.userProject.findUnique({ where: { id: userProjectId }, select: { name: true, teamAt: true, archivedAt: true } });
  return p && p.teamAt && p.archivedAt ? holdFor(p.name) : null;
}

/** Why `checkoutId` can't be reopened on its own now, or null. */
export async function teamArchiveHold(checkoutId: string): Promise<TeamArchiveHold | null> {
  const c = await prisma.project.findUnique({ where: { id: checkoutId }, select: { userProjectId: true } });
  return heldIn(prisma, c?.userProjectId ?? null);
}

export interface ProjectBusy { status: 503; error: string; code: 'user_projects_unavailable' }

/**
 * The sweep holds the project's lock while one checkout's box answers (archiveMemberCheckouts), for longer than a
 * request should wait: the wait for it is bounded by `lock_timeout`, and one past it is a 503 to try again.
 */
const LOCK_WAIT_MS = 15_000;

/**
 * Bound the rest of the transaction's lock waits to `ms`. Prisma's transaction timeout doesn't interrupt a query
 * blocked on a lock (pg_advisory_xact_lock waits on), so a wait meant to give up has to say so to Postgres.
 */
export async function boundLockWait(tx: Prisma.TransactionClient, ms: number): Promise<void> {
  await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(ms))}`);
}

/** A wait for a lock that ran out: Postgres's lock_timeout (55P03) through a raw query, or the transaction's own timeout. */
export function lockWaitRanOut(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string }; message?: string };
  return e.code === 'P2028' || e.meta?.code === '55P03' || /\b55P03\b|lock timeout/i.test(e.message ?? '');
}

/**
 * `data` (with `archived: false`) written to the checkout, unless its team project is archived by then, or
 * busy past the wait for its lock.
 */
export async function unarchiveUnlessHeld(
  checkoutId: string, data: Prisma.ProjectUncheckedUpdateInput, lockWaitMs = LOCK_WAIT_MS,
): Promise<TeamArchiveHold | ProjectBusy | null> {
  // A checkout with no project has nothing to hold it.
  const first = await prisma.project.findUnique({ where: { id: checkoutId }, select: { userProjectId: true } });
  if (!first?.userProjectId) {
    await prisma.project.update({ where: { id: checkoutId }, data });
    return null;
  }
  try {
    return await prisma.$transaction(async db => {
      const c = await db.project.findUnique({ where: { id: checkoutId }, select: { userProjectId: true } });
      if (c?.userProjectId) {
        await boundLockWait(db, lockWaitMs);
        await lockProject(db, c.userProjectId);
      }
      const held = await heldIn(db, c?.userProjectId ?? null);
      if (held) return held;
      await db.project.update({ where: { id: checkoutId }, data });
      return null;
    }, { maxWait: 10_000, timeout: lockWaitMs + 10_000 });
  } catch (err) {
    if (!lockWaitRanOut(err)) throw err;
    return { status: 503, code: 'user_projects_unavailable', error: 'The project is busy archiving its sessions; try again in a moment' };
  }
}
