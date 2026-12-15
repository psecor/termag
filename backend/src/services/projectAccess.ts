/**
 * Who may reach a project (the team-projects design §6). A person's role in a
 * project is their `UserProjectMember` row's. A project with no member rows at
 * all is its creator's (`UserProject.userId`), as owner: the owner backfill
 * hasn't reached it yet. A creator with no row in a project that has rows has
 * left it, and has no role.
 *
 * Every check of a project by its id goes through `ownedProject`, and every
 * list of a person's projects through `memberOf`, so a member reaches a team
 * project wherever its creator could, at their role. A person who isn't a
 * member gets 404 (a project's name doesn't leak); a member below the role a
 * write needs gets 403.
 *
 * A leaf: services/userProjects.ts, projectFiles.ts, projectMembers.ts and the
 * routes import it, and it imports only the database and the space roles.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { roleAtLeast, SPACE_ROLES, type SpaceRole } from './spaces/spaceAccess';

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * The projects a person can reach, at `minRole` or above: the ones with their
 * member row, and the ones they made that have no rows yet (as owner).
 */
export function memberOf(userId: string, minRole: SpaceRole = 'viewer'): Prisma.UserProjectWhereInput {
  const roles = SPACE_ROLES.filter(r => roleAtLeast(r, minRole));
  const mine = minRole === 'viewer' ? { userId } : { userId, role: { in: [...roles] } };
  return { OR: [{ members: { some: mine } }, { userId, members: { none: {} } }] };
}

/** What a project row needs selected for `roleOf` to say the person's role. */
export function roleSelect(userId: string) {
  return {
    userId: true,
    members: { where: { userId }, select: { role: true, name: true, addedById: true, seenAt: true } },
    _count: { select: { members: true } },
  } satisfies Prisma.UserProjectSelect;
}

export interface RoleRow {
  userId: string;
  members: ReadonlyArray<{ role: string; name: string }>;
  _count: { members: number };
}

/** The person's role in a project read with `roleSelect(userId)`, or null when they aren't a member. */
export function roleOf(row: RoleRow, userId: string): SpaceRole | null {
  const mine = row.members[0];
  if (mine) return mine.role as SpaceRole;
  return row._count.members === 0 && row.userId === userId ? 'owner' : null;
}

/** The name the person sees for a project: their member row's, else the project's. */
export function nameFor(row: RoleRow & { name: string }): string {
  return row.members[0]?.name ?? row.name;
}

/** The project-wide lock: every write to a project's members, repositories or settings takes it before any person's. */
export { lockProject } from './projectMemberRows';

export interface Reached {
  id: string;
  /** The creator, whose project it is in their own list and whose processes run it. */
  userId: string;
  /** The project's name, and the caller's name for it. */
  name: string; nameKey: string; myName: string;
  archivedAt: Date | null;
  teamAt: Date | null;
  filesSpaceId: string | null;
  repoSetKey: string;
  formerRepoSetKeys: string[];
  role: SpaceRole;
}

export type Reach =
  | { ok: true; project: Reached }
  | { ok: false; status: 404 | 403; code: string; error: string };

export const PROJECT_NOT_FOUND = { ok: false, status: 404, code: 'user_project_not_found', error: 'No such project' } as const;

const ROLE_WORD: Record<SpaceRole, string> = { viewer: 'member', editor: 'editor', owner: 'owner' };

/**
 * The project `id` as `userId` may use it, at `minRole` or above: 404 when it
 * doesn't exist or they aren't a member, 403 when their role is below.
 */
export async function ownedProject(userId: string, id: string, minRole: SpaceRole, db: Db = prisma): Promise<Reach> {
  const row = await db.userProject.findUnique({
    where: { id },
    select: {
      id: true, name: true, nameKey: true, archivedAt: true, teamAt: true, filesSpaceId: true, repoSetKey: true, formerRepoSetKeys: true,
      ...roleSelect(userId),
    },
  });
  const role = row ? roleOf(row, userId) : null;
  if (!row || !role) return PROJECT_NOT_FOUND;
  if (!roleAtLeast(role, minRole)) {
    return { ok: false, status: 403, code: 'user_project_forbidden', error: `Only a project ${ROLE_WORD[minRole]} can do that` };
  }
  const { members: _m, _count: _c, ...project } = row;
  return { ok: true, project: { ...project, myName: nameFor(row), role } };
}
