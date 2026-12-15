/**
 * The member-row pieces `services/userProjects.ts` needs without importing
 * `projectMembers.ts` (which imports it): the creator's role and the repair of
 * a creator row an older orchestrator's rename left behind.
 */
import { Prisma } from '@prisma/client';
import type { SpaceRole } from './spaces/spaceAccess';

/** A project's creator is its first owner. */
export const CREATOR_ROLE: SpaceRole = 'owner';

/**
 * The project's own lock (`user-projects:p:<id>`): every change to a team
 * project's members, and every write of its files space's members
 * (services/projectFiles.ts), takes it before any person's.
 */
export async function lockProject(tx: Prisma.TransactionClient, id: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-projects:p:${id}`}))`;
}

/**
 * The project record's per-person lock (services/userProjects.ts lockUser, and
 * the rename in routes/userProjectWrites.ts take the same key), so a member
 * row's name is read and written while no rename can change the project's.
 */
export async function lockPerson(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-projects:${userId}`}))`;
}

/**
 * Bring a person's creator rows that they haven't renamed back to their
 * projects' names: a rename by an older orchestrator, which doesn't know the
 * table, changes the project and not the row. Run under their lock: by
 * createUserProject before it writes a new row, so a stale row can't hold the
 * name it takes, and by the backfill. Answers how many rows it changed.
 *
 * Postgres checks the `(userId, nameKey)` index row by row, so renames that
 * trade names (one row's new name another's old one) can't land in one
 * UPDATE: the stale rows are first parked on keys no name can be (each
 * project's id after a leading space), then given their names. A row whose new name
 * another of the person's member rows holds (a team project they're in)
 * keeps its own name, or that name with " 2", " 3" when a renamed row took
 * it (every row that can take its new name takes it first), and is left
 * stale rather than failing every create of theirs.
 */
export async function syncCreatorMembers(tx: Prisma.TransactionClient, userId: string): Promise<number> {
  const stale = await tx.$queryRaw<Array<{ userProjectId: string; oldName: string; name: string; nameKey: string }>>`
    SELECT m."userProjectId", m."name" AS "oldName", p."name", p."nameKey"
    FROM "user_project_members" m JOIN "user_projects" p ON p."id" = m."userProjectId"
    WHERE m."userId" = p."userId" AND p."userId" = ${userId}
      AND m."renamedAt" IS NULL AND (m."name" <> p."name" OR m."nameKey" <> p."nameKey")
    ORDER BY m."userProjectId"`;
  if (stale.length === 0) return 0;
  const ids = stale.map(r => r.userProjectId);
  await tx.$executeRaw`
    UPDATE "user_project_members" SET "nameKey" = ${PARKED} || "userProjectId"
    WHERE "userId" = ${userId} AND "userProjectId" IN (${Prisma.join(ids)})`;
  const taken = new Set((await tx.userProjectMember.findMany({ where: { userId, userProjectId: { notIn: ids } }, select: { nameKey: true } })).map(r => r.nameKey));
  // Every row that can take its project's name takes it before any row falls
  // back, so a fallback never lands on a name another stale row is owed.
  const blocked = stale.filter(r => taken.has(r.nameKey));
  const named = stale.filter(r => !taken.has(r.nameKey)).map(r => ({ r, name: r.name }));
  for (const { name } of named) taken.add(name.trim().toLowerCase());
  for (const r of blocked) {
    const name = freeName(r.oldName, taken);
    taken.add(name.trim().toLowerCase());
    named.push({ r, name });
  }
  for (const { r, name } of named) {
    await tx.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: r.userProjectId, userId } }, data: { name, nameKey: name.trim().toLowerCase() } });
  }
  return stale.length - blocked.length;
}

/** A key no project name can be (a nameKey is trimmed, so never starts with a space): where a row waits while the others take their names. */
const PARKED = ' parked:';

/** A project name's length limit (services/userProjects.ts USER_PROJECT_NAME_MAX; it imports this module). */
const NAME_MAX = 60;

/** `name`, else it with " 2", " 3" and so on, whichever `taken` (nameKeys) doesn't hold. */
function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name.trim().toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const next = name.slice(0, NAME_MAX - suffix.length).trimEnd() + suffix;
    if (!taken.has(next.toLowerCase())) return next;
  }
}
