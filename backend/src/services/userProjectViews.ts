/**
 * What GET /api/user-projects and /:id answer
 * : a person's projects, each with its repositories and its
 * checkouts on their boxes, most recently active first. A person reads the
 * projects they're a member of (services/projectAccess.ts memberOf), each with
 * their role and their own checkouts only: a teammate's checkouts and sessions
 * stay theirs. The view is pure (`userProjectView`); the reads are below it.
 */
import { prisma } from '../db';
import { findProjectForCheckout, repoDisplayName } from './userProjects';
import { memberOf, nameFor, roleOf, roleSelect } from './projectAccess';
import type { SpaceRole } from './spaces/spaceAccess';
import { iconChoiceOf, iconSrc, type IconChoice } from './projectIcons';

export interface UserProjectView {
  id: string;
  /** The caller's name for it: their member row's (a team project's member may have renamed it for themselves). */
  name: string;
  /** The caller's role in it; a personal project's creator is its owner. */
  role: SpaceRole;
  /** A team project (T9). */
  team: boolean;
  /** How many members it has: 1 for a personal project. */
  members: number;
  /**
   * Someone else added the caller and they haven't opened it since (POST …/members/me/seen): the sidebar's
   * "new" dot, with who added them (their display name; null when termag no longer knows them). Absent otherwise.
   */
  added?: { by: string | null };
  /**
   * `iconId`: its detected icon, drawn when the project's icon is
   * automatic; `iconSrc` that icon as a data: URI, for the first two repositories (the ones the icon draws).
   */
  repos: Array<{ repoKey: string; name: string; url: string; defaultBranch: string | null; iconId: string | null; iconSrc: string | null }>;
  /** What its icon is: automatic, the letters, or `imageId`'s image, inline as `src` (a data: URI). */
  icon: { choice: IconChoice; imageId: string | null; src: string | null; emoji?: string };
  archived: boolean;
  /** The newest `lastActiveAt` of its checkouts, else its `createdAt`; not stored. */
  lastActiveAt: string;
  /** Its Project files (milestone 8); null until then. */
  filesSpace: { name: string } | null;
  /**
   * New sessions without a repository that name no project join it: the person's oldest live
   * project with no repositories, as `attachCheckout` finds it (userProjects.ts findUserProjectForRepoSet's
   * empty set), usually Scratch. Its Project files hold every such session's files, so its Share files… says so.
   */
  collectsRepoless: boolean;
  checkouts: Array<{
    projectId: string;
    instanceId: string | null;
    boxName: string | null;
    boxStatus: string | null;
    /** Live workstreams. */
    sessions: number;
    archived: boolean;
  }>;
}

/** What the view reads of a project row (the select below). */
export interface UserProjectRow {
  id: string;
  name: string;
  /** Its creator, and the caller's member row (roleSelect): absent reads as the caller's own personal project. */
  userId?: string;
  teamAt?: Date | null;
  members?: ReadonlyArray<{ role: string; name: string; addedById?: string; seenAt?: Date | null }>;
  _count?: { members: number };
  archivedAt: Date | null;
  createdAt: Date;
  /** For the lookup that finds where a repo-less session goes (`collectsRepoless`). */
  repoSetKey: string;
  formerRepoSetKeys: readonly string[];
  repos: ReadonlyArray<{
    repoKey: string; url: string; defaultBranch: string | null; position: number;
    iconId?: string | null; icon?: { mimeType: string; data: Uint8Array } | null;
  }>;
  /** Its icon; absent reads as automatic. */
  iconChoice?: string | null;
  iconEmoji?: string | null;
  iconId?: string | null;
  icon?: { mimeType: string; data: Uint8Array } | null;
  /** Its Project files; one deleted since (until the sweep purges it and the key goes null) counts as none. */
  filesSpace: { name: string; deletedAt?: Date | null } | null;
  checkouts: ReadonlyArray<{
    id: string;
    instanceId: string | null;
    archived: boolean;
    lastActiveAt: Date;
    instance: { name: string; status: string } | null;
    _count: { workstreams: number };
  }>;
}

/** Its icon choice, with the chosen image inline (an image that's gone reads as automatic). */
function iconOf(row: UserProjectRow): UserProjectView['icon'] {
  const choice = iconChoiceOf({ iconChoice: row.iconChoice ?? null, iconId: row.iconId ?? null, iconEmoji: row.iconEmoji });
  return { ...choice, src: choice.choice === 'image' && row.icon ? iconSrc(row.icon) : null };
}

/** One project's view: repositories in order, checkouts most recently active first. `repolessId`: the project repo-less sessions join, if any. */
export function userProjectView(
  row: UserProjectRow, repolessId: string | null = null, callerId?: string, adders: ReadonlyMap<string, string> = new Map(),
): UserProjectView {
  const access = row.userId !== undefined && row.members && row._count && callerId !== undefined
    ? { userId: row.userId, members: row.members, _count: row._count } : null;
  const checkouts = [...row.checkouts].sort((a, b) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime() || (a.id < b.id ? -1 : 1));
  const lastActive = checkouts[0]?.lastActiveAt ?? row.createdAt;
  return {
    id: row.id,
    name: access ? nameFor({ ...access, name: row.name }) : row.name,
    role: (access && callerId !== undefined ? roleOf(access, callerId) : null) ?? 'owner',
    team: (row.teamAt ?? null) !== null,
    members: Math.max(1, row._count?.members ?? 1),
    ...(addedBySomeoneElse(row, callerId) ? { added: { by: adders.get(row.members![0].addedById!) ?? null } } : {}),
    repos: [...row.repos].sort((a, b) => a.position - b.position)
      .map((r, i) => ({
        repoKey: r.repoKey, name: repoDisplayName(r.url), url: r.url, defaultBranch: r.defaultBranch, iconId: r.iconId ?? null,
        // Only the first two: the icon draws one, or two split on the diagonal, and every byte here is in the list.
        iconSrc: i < 2 && r.icon ? iconSrc(r.icon) : null,
      })),
    icon: iconOf(row),
    archived: row.archivedAt !== null,
    lastActiveAt: lastActive.toISOString(),
    filesSpace: row.filesSpace && !row.filesSpace.deletedAt ? { name: row.filesSpace.name } : null,
    collectsRepoless: row.id === repolessId,
    checkouts: checkouts.map(c => ({
      projectId: c.id,
      instanceId: c.instanceId,
      boxName: c.instance?.name ?? null,
      boxStatus: c.instance?.status ?? null,
      sessions: c._count.workstreams,
      archived: c.archived,
    })),
  };
}

/** The caller's member row says someone else added them to a team project, and they haven't opened it since. */
function addedBySomeoneElse(row: UserProjectRow, callerId: string | undefined): boolean {
  const mine = row.members?.[0];
  return !!row.teamAt && !!mine?.addedById && callerId !== undefined && mine.addedById !== callerId && !mine.seenAt;
}

/** Who added the caller to each of `rows` they haven't opened yet: display names by user id. */
async function addersOf(rows: readonly UserProjectRow[], callerId: string): Promise<Map<string, string>> {
  const ids = [...new Set(rows.filter(r => addedBySomeoneElse(r, callerId)).map(r => r.members![0].addedById!))];
  if (ids.length === 0) return new Map();
  return new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true } })).map(u => [u.id, u.displayName]));
}

/** A person's projects, most recently active first (ties: newest made first). */
export function sortUserProjectViews(views: UserProjectView[]): UserProjectView[] {
  return views.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt) || (a.id < b.id ? 1 : -1));
}

const selectFor = (userId: string) => ({
  id: true, name: true, archivedAt: true, createdAt: true, repoSetKey: true, formerRepoSetKeys: true, iconChoice: true, iconId: true, iconEmoji: true,
  teamAt: true, ...roleSelect(userId),
  icon: { select: { mimeType: true, data: true } },
  repos: { select: { repoKey: true, url: true, defaultBranch: true, position: true, iconId: true, icon: { select: { mimeType: true, data: true } } } },
  filesSpace: { select: { name: true, deletedAt: true } },
  // The caller's own checkouts only: a team project's other members' are theirs (§6, "a member sees their own checkouts").
  checkouts: {
    where: { userId },
    select: {
      id: true, instanceId: true, archived: true, lastActiveAt: true,
      instance: { select: { name: true, status: true } },
      _count: { select: { workstreams: { where: { archived: false } } } },
    },
  },
}) as const;

/** For the repo-less lookup: a team project, or one the caller didn't make, comes after their personal ones (findProjectForCheckout). */
const lookupOf = (userId: string) => <R extends { userId: string; teamAt: Date | null }>(r: R) => ({ ...r, team: r.teamAt !== null || r.userId !== userId });

/** GET /api/user-projects: every project the caller is a member of, archived ones included. */
export async function listUserProjectViews(userId: string): Promise<UserProjectView[]> {
  const rows = await prisma.userProject.findMany({ where: memberOf(userId), select: selectFor(userId) });
  const repoless = findProjectForCheckout(rows.map(lookupOf(userId)), '')?.id ?? null;
  const adders = await addersOf(rows, userId);
  return sortUserProjectViews(rows.map(r => userProjectView(r, repoless, userId, adders)));
}

/** GET /api/user-projects/:id: a project the caller is a member of, or null when they aren't. */
export async function userProjectViewFor(userId: string, id: string): Promise<UserProjectView | null> {
  const row = await prisma.userProject.findFirst({ where: { AND: [{ id }, memberOf(userId)] }, select: selectFor(userId) });
  if (!row) return null;
  // Only a project with no repositories can be the one, so only then read the others it competes with.
  const repoless = row.repoSetKey === '' && row.archivedAt === null
    ? findProjectForCheckout((await prisma.userProject.findMany({
      where: { AND: [{ repoSetKey: '', archivedAt: null }, memberOf(userId)] },
      select: { id: true, repoSetKey: true, formerRepoSetKeys: true, archivedAt: true, createdAt: true, userId: true, teamAt: true },
    })).map(lookupOf(userId)), '')?.id ?? null
    : null;
  return userProjectView(row, repoless, userId, await addersOf([row], userId));
}
