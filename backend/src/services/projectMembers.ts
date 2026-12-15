/**
 * A project's members (T9 team projects, `UserProjectMember`): the source of
 * truth for who may use a `UserProject`, its creator (`UserProject.userId`)
 * included as an owner row.
 *
 * Every project has its creator's owner row: `createUserProject`
 * (services/userProjects.ts) writes it with the project, and
 * `backfillOwnerMembers`, run once by the leader at start, gives one to every
 * project made before that. Until the backfill reaches a project, the reads
 * here take "no member rows" as "`userId` is the owner", so the order of deploy
 * and backfill doesn't matter, and a write here makes the creator's row first.
 *
 * This is the only writer of a team project's members, and of the
 * `SpaceMember` rows of its Project files: each change writes the member row
 * and the space's in one transaction, so the space follows the project
 * (`409 managed_by_project` on the space's own member routes). Locks, in this
 * order: the project's (`user-projects:p:<id>`), then the people's
 * (`user-projects:<userId>`, which names are chosen under), sorted, so two
 * changes can't wait on each other.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';
import { AGENT_PROCESSES_FLAG } from './agentProcessesFlag';
import { CREATOR_ROLE, lockPerson, syncCreatorMembers } from './projectMemberRows';
import { lockProject } from './projectAccess';
import {
  CHECKOUT_SELECT, createUserProject, findUserProjectForRepoSet, groupCheckouts, memberNameKeysOf, NO_REPO_PROJECT_NAME, PROJECT_SELECT,
  projectNameKey, setUserProject, uniqueProjectName, USER_PROJECT_NAME_MAX,
} from './userProjects';
import { findUserByEmail } from './userByEmail';
import { isSpaceRole, wouldRemoveLastOwner, type SpaceRole } from './spaces/spaceAccess';

export { CREATOR_ROLE, syncCreatorMembers };

type Db = Prisma.TransactionClient | typeof prisma;

export interface ProjectMember {
  userId: string;
  role: SpaceRole;
}

/** The creator's owner row for a project, as the backfill and createUserProject write it. */
export function creatorMemberData(project: { id: string; userId: string; name: string; nameKey: string }): Prisma.UserProjectMemberCreateManyInput {
  return { userProjectId: project.id, userId: project.userId, role: CREATOR_ROLE, name: project.name, nameKey: project.nameKey, addedById: project.userId };
}

/**
 * A project's members, each with their role; its creator as the one owner
 * when it has no member rows yet (the backfill hasn't reached it). Empty when
 * there is no such project.
 */
export async function projectMembers(userProjectId: string, db: Db = prisma): Promise<ProjectMember[]> {
  const project = await db.userProject.findUnique({
    where: { id: userProjectId },
    select: { userId: true, members: { select: { userId: true, role: true }, orderBy: { createdAt: 'asc' } } },
  });
  if (!project) return [];
  if (project.members.length === 0) return [{ userId: project.userId, role: CREATOR_ROLE }];
  return project.members.map(m => ({ userId: m.userId, role: m.role as SpaceRole }));
}

/** One person's role in a project, or null when they aren't a member (with the same fallback). */
export async function projectRole(userProjectId: string, userId: string, db: Db = prisma): Promise<SpaceRole | null> {
  return (await projectMembers(userProjectId, db)).find(m => m.userId === userId)?.role ?? null;
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

export interface OwnerBackfill {
  /** Owner rows written. */
  created: number;
  /** Projects left without one: their creator already has another project of that name (T9-2's clash naming). */
  skipped: number;
  /** Creator rows brought back to their project's name (syncCreatorMembers). */
  synced: number;
}

/**
 * Give every personal project whose creator has no member row (one made
 * before T9-1) that owner row (name and nameKey copied, addedById the
 * creator), `batchSize` projects at a time in id order. Never a team project:
 * a creator missing from one left or was removed, and must not come back as
 * its owner on the next start (a personal project always has its creator, as
 * make personal needs them as its last member).
 * Then bring every stale creator row back to its project's name. Each batch
 * writes in one transaction holding its creators' per-person locks
 * (sorted, so two runs can't deadlock) and reads the names again under them,
 * so a rename can't fall between the read and the write. Idempotent and safe
 * beside a second process doing it: a row another process wrote meanwhile is
 * a duplicate on `(userProjectId, userId)` and skipped. Every write here and
 * in createUserProject is the creator's own, so `(userId, nameKey)` can't
 * clash today; a clash is skipped and counted, and that project keeps the fallback.
 */
export async function backfillOwnerMembers(batchSize = 500): Promise<OwnerBackfill> {
  const result: OwnerBackfill = { created: 0, skipped: 0, synced: 0 };
  let after = '';
  for (;;) {
    const ids = (await prisma.$queryRaw<{ id: string }[]>`
      SELECT p."id" FROM "user_projects" p
      WHERE p."id" > ${after}
        AND p."teamAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "user_project_members" m WHERE m."userProjectId" = p."id" AND m."userId" = p."userId")
      ORDER BY p."id" LIMIT ${batchSize}`).map(r => r.id);
    if (ids.length === 0) break;
    const { created, skipped } = await prisma.$transaction(async tx => {
      const people = await tx.userProject.findMany({ where: { id: { in: ids } }, select: { userId: true }, distinct: ['userId'] });
      for (const userId of people.map(p => p.userId).sort()) {
        await lockPerson(tx, userId);
        await syncCreatorMembers(tx, userId);
      }
      // Under the locks: the names as they are now, and only projects still without a creator row.
      const batch = await tx.$queryRaw<{ id: string; userId: string; name: string; nameKey: string }[]>`
        SELECT p."id", p."userId", p."name", p."nameKey" FROM "user_projects" p
        WHERE p."id" = ANY(${ids})
          AND p."teamAt" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "user_project_members" m WHERE m."userProjectId" = p."id" AND m."userId" = p."userId")`;
      if (batch.length === 0) return { created: 0, skipped: 0 };
      const { count } = await tx.userProjectMember.createMany({ data: batch.map(creatorMemberData), skipDuplicates: true });
      // A row a second process wrote meanwhile isn't left over; a name clash is.
      const left = await tx.userProjectMember.count({ where: { OR: batch.map(p => ({ userProjectId: p.id, userId: p.userId })) } });
      return { created: count, skipped: batch.length - left };
    }, TX_OPTIONS);
    result.created += created;
    result.skipped += skipped;
    after = ids[ids.length - 1];
    if (ids.length < batchSize) break;
  }
  // Rows written before an older process renamed their project.
  const stale = await prisma.$queryRaw<{ userId: string }[]>`
    SELECT DISTINCT p."userId" FROM "user_project_members" m JOIN "user_projects" p ON p."id" = m."userProjectId"
    WHERE m."userId" = p."userId" AND m."renamedAt" IS NULL AND (m."name" <> p."name" OR m."nameKey" <> p."nameKey")`;
  for (const { userId } of stale) {
    result.synced += await prisma.$transaction(async tx => { await lockPerson(tx, userId); return syncCreatorMembers(tx, userId); }, TX_OPTIONS);
  }
  if (result.created > 0) console.log(`[USER-PROJECTS] backfilled ${result.created} owner member row${result.created === 1 ? '' : 's'}`);
  if (result.synced > 0) console.log(`[USER-PROJECTS] brought ${result.synced} owner member row${result.synced === 1 ? '' : 's'} back to the project's name`);
  if (result.skipped > 0) console.warn(`[USER-PROJECTS] ${result.skipped} project${result.skipped === 1 ? '' : 's'} left without an owner row: the creator's name for it is taken`);
  return result;
}

// ---------------------------------------------------------------------------
// Team projects: members, leaving, converting.

/** Member changes (adding, removing, converting) are behind `agent-processes-enabled`; access never is. */
export function teamProjectsEnabled(user: FlagUser): Promise<boolean> {
  return boolVariation(AGENT_PROCESSES_FLAG, user, false);
}

export interface Refusal {
  ok: false; status: 400 | 403 | 404 | 409; code: string; error: string;
  /** A name clash: the project that holds the name, and whether it is archived. */
  projectId?: string; archived?: boolean;
}
export type Outcome<T> = ({ ok: true } & T) | Refusal;

const refuse = (status: Refusal['status'], code: string, error: string): Refusal => ({ ok: false, status, code, error });
const NOT_FOUND = refuse(404, 'user_project_not_found', 'No such project');
const NOT_TEAM = refuse(409, 'not_team_project', 'This is not a team project: make it one first');

/** What changed in the files space, for the space's own listeners (services/automations/spaceSync.ts). */
export interface MemberDeps {
  /** A person left the project's files space, or their role there changed; called after the commit, errors ignored. */
  memberChanged?: (spaceName: string, userId: string) => Promise<void>;
}

type Tx = Prisma.TransactionClient;


/** The people's per-person locks, sorted and once each, after the project's. */
async function lockPeople(tx: Tx, userIds: Iterable<string>): Promise<void> {
  for (const id of [...new Set(userIds)].sort()) await lockPerson(tx, id);
}

// ---- names ----

function withSuffix(base: string, suffix: string): string {
  return base.slice(0, USER_PROJECT_NAME_MAX - suffix.length).trimEnd() + suffix;
}

/**
 * The name a person gets for a project they join: the project's own, else
 * "<name> (team)", else that with " 2", " 3" and so on, whichever isn't one of
 * their names yet (`taken` holds `projectNameKey`s).
 */
export function memberNameFor(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(projectNameKey(base))) return base;
  return uniqueProjectName(withSuffix(base, ' (team)'), taken);
}

/** A person's name keys, for the projects they're a member of and the ones they made, but `exceptProjectId`'s. */
async function takenNamesOf(tx: Tx, userId: string, exceptProjectId?: string): Promise<Set<string>> {
  const except = exceptProjectId ? { not: exceptProjectId } : undefined;
  const [own, member] = await Promise.all([
    tx.userProject.findMany({ where: { userId, ...(except && { id: except }) }, select: { nameKey: true } }),
    tx.userProjectMember.findMany({ where: { userId, ...(except && { userProjectId: except }) }, select: { nameKey: true } }),
  ]);
  return new Set([...own, ...member].map(r => r.nameKey));
}

/** Who holds a name in a person's list (for the 409 that names it), a project other than `exceptProjectId`. */
async function nameHolder(tx: Tx, userId: string, nameKey: string, exceptProjectId: string): Promise<{ id: string; name: string; archived: boolean } | null> {
  const own = await tx.userProject.findFirst({ where: { userId, nameKey, id: { not: exceptProjectId } }, select: { id: true, name: true, archivedAt: true } });
  if (own) return { id: own.id, name: own.name, archived: own.archivedAt !== null };
  const member = await tx.userProjectMember.findFirst({
    where: { userId, nameKey, userProjectId: { not: exceptProjectId } }, select: { name: true, userProject: { select: { id: true, archivedAt: true } } },
  });
  return member ? { id: member.userProject.id, name: member.name, archived: member.userProject.archivedAt !== null } : null;
}

// ---- loading ----

const PROJECT_LOAD = {
  id: true, userId: true, name: true, nameKey: true, teamAt: true, archivedAt: true, repoSetKey: true, filesSpaceId: true,
  filesSpace: { select: { id: true, name: true, deletedAt: true } },
  members: { select: { userId: true, role: true, name: true, nameKey: true, renamedAt: true, addedById: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
} satisfies Prisma.UserProjectSelect;

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProject>>>;

function loadProject(tx: Tx, id: string) {
  return tx.userProject.findUnique({ where: { id }, select: PROJECT_LOAD });
}

/**
 * A project nobody has a member row for yet gets its creator's, so every write
 * starts from the table. Under the project's name, else (the creator is in
 * another project by that name: the backfill skipped this one) a free one, as
 * a person joining gets: a project with members always has its creator's row.
 * The creator's lock isn't taken here (callers lock the people they change
 * after, sorted); a name taken in the moment between the read and the insert
 * fails the transaction on the unique index, and nothing is written.
 */
async function withCreatorRow(tx: Tx, project: Loaded): Promise<Loaded> {
  if (project.members.length > 0) return project;
  let row = creatorMemberData(project);
  const { count } = await tx.userProjectMember.createMany({ data: [row], skipDuplicates: true });
  if (count === 0) {
    const there = await tx.userProjectMember.findUnique({ where: { userProjectId_userId: { userProjectId: project.id, userId: project.userId } }, select: { name: true, nameKey: true } });
    if (there) row = { ...row, ...there };
    else {
      const name = memberNameFor(project.name, await takenNamesOf(tx, project.userId, project.id));
      row = { ...row, name, nameKey: projectNameKey(name) };
      await tx.userProjectMember.create({ data: row });
    }
  }
  return { ...project, members: [{ userId: project.userId, role: CREATOR_ROLE, name: row.name, nameKey: row.nameKey, renamedAt: null, addedById: project.userId, createdAt: new Date() }] };
}

const rolesOf = (project: Loaded): Map<string, SpaceRole> => new Map(project.members.map(m => [m.userId, m.role as SpaceRole]));

/** The project's live Project files, if it has one. */
const spaceOf = (project: Loaded): { id: string; name: string } | null =>
  project.filesSpace && !project.filesSpace.deletedAt ? { id: project.filesSpace.id, name: project.filesSpace.name } : null;

/** The caller's standing: 404 when they're no member (a project isn't visible to them), 403 below `min`. */
function standing(project: Loaded, actorId: string, min: 'member' | 'owner'): Refusal | null {
  const role = rolesOf(project).get(actorId);
  if (!role) return NOT_FOUND;
  if (min === 'owner' && role !== 'owner') return refuse(403, 'user_project_forbidden', 'Only a project owner can do that');
  return null;
}

// ---- the files space follows the project ----

async function spaceEvent(tx: Tx, spaceId: string, actorId: string, action: string, path: string): Promise<void> {
  await tx.spaceEvent.create({ data: { spaceId, actorUserId: actorId, action, path, note: 'managed by the project' } });
}

/** The person's role in the project's files, as the project says it. */
async function spaceUpsert(tx: Tx, spaceId: string, userId: string, role: SpaceRole, addedById: string): Promise<void> {
  await tx.spaceMember.upsert({
    where: { spaceId_userId: { spaceId, userId } },
    create: { spaceId, userId, role, addedById },
    update: { role },
  });
}

/** What leaving a space takes with it (the space store's removeMember): the person's boxes' grants and their checkouts' listings. */
async function spaceRemove(tx: Tx, spaceId: string, userId: string): Promise<void> {
  await tx.spaceBox.deleteMany({ where: { spaceId, instance: { userId } } });
  await tx.projectSpace.deleteMany({ where: { spaceId, project: { userId } } });
  await tx.spaceMember.deleteMany({ where: { spaceId, userId } });
}

/** `project`'s members onto its files space, which is made now (ensureProjectFiles) or swapped in (useExistingSpace). */
export async function writeMembersToSpace(tx: Tx, userProjectId: string, spaceId: string, actorId: string): Promise<void> {
  const members = await tx.userProjectMember.findMany({ where: { userProjectId }, select: { userId: true, role: true, addedById: true } });
  for (const m of members) await spaceUpsert(tx, spaceId, m.userId, m.role as SpaceRole, m.addedById === m.userId ? actorId : m.addedById);
}

/**
 * A team project's previous files space, once another one is swapped in (useExistingSpace): no longer the
 * project's, so nothing here would revoke it on a later removal or leave. Its project members come off it, as
 * a removal would take them, and the space stays the actor's, as its owner (useExistingSpace lets only a project
 * owner swap). Answers who came off, for the caller's mirror recheck after the commit.
 */
export async function releaseFromSpace(tx: Tx, userProjectId: string, spaceId: string, actorId: string): Promise<string[]> {
  const members = await tx.userProjectMember.findMany({ where: { userProjectId, userId: { not: actorId } }, select: { userId: true } });
  const removed: string[] = [];
  for (const m of members) {
    if ((await tx.spaceMember.count({ where: { spaceId, userId: m.userId } })) === 0) continue;
    await spaceRemove(tx, spaceId, m.userId);
    await spaceEvent(tx, spaceId, actorId, 'member.remove', m.userId);
    removed.push(m.userId);
  }
  await spaceUpsert(tx, spaceId, actorId, 'owner', actorId);
  return removed;
}

/** The project whose Project files a space is, when that project is a team's. */
export async function spaceManagedBy(spaceId: string): Promise<{ projectId: string; name: string } | null> {
  const project = await prisma.userProject.findFirst({ where: { filesSpaceId: spaceId, teamAt: { not: null } }, select: { id: true, name: true } });
  return project ? { projectId: project.id, name: project.name } : null;
}

// ---- reading ----

export interface MemberView {
  userId: string; email: string; displayName: string; role: SpaceRole;
  /** Their name for the project. */
  name: string; renamed: boolean; addedAt: string; addedById: string | null; creator: boolean;
}
export interface InviteView { id: string; email: string; role: SpaceRole; addedAt: string }
export interface MembersView {
  team: boolean; role: SpaceRole; members: MemberView[]; invites: InviteView[];
  /** A personal project's files space has people who aren't project members: making it a team project decides about them. */
  otherSpaceMembers: Array<{ userId: string; email: string; displayName: string; role: SpaceRole }>;
  /** It's Scratch, which makeTeam refuses (isScratch): from the project's own name, not the caller's name for it. */
  scratch: boolean;
}

/** Scratch collects every session with no repository: no repositories, and that name as the project's own (not a member's). */
function isScratch(project: { repoSetKey: string; nameKey: string }): boolean {
  return project.repoSetKey === '' && project.nameKey === projectNameKey(NO_REPO_PROJECT_NAME);
}

/** GET /api/user-projects/:id/members: any member's; the invites and the space's others are for owners. */
export async function membersView(userProjectId: string, callerId: string): Promise<Outcome<{ view: MembersView }>> {
  const project = await loadProject(prisma, userProjectId);
  if (!project) return NOT_FOUND;
  const rows = project.members.length > 0 ? project.members
    : [{ userId: project.userId, role: CREATOR_ROLE, name: project.name, nameKey: project.nameKey, renamedAt: null, addedById: project.userId, createdAt: new Date(0) }];
  const role = rows.find(m => m.userId === callerId)?.role as SpaceRole | undefined;
  if (!role) return NOT_FOUND;
  const people = new Map((await prisma.user.findMany({ where: { id: { in: rows.map(m => m.userId) } }, select: { id: true, googleEmail: true, displayName: true } })).map(u => [u.id, u]));
  const owner = role === 'owner';
  const invites = owner ? await prisma.userProjectInvite.findMany({ where: { userProjectId }, orderBy: { createdAt: 'asc' } }) : [];
  const space = spaceOf(project as Loaded);
  // The space's roster is for making it a team project, which only a current owner of the space may do (makeTeam):
  // a project owner whom another owner of the space took off it, or made less than an owner, doesn't read it here.
  const ownsSpace = owner && !project.teamAt && space
    ? (await prisma.spaceMember.findUnique({ where: { spaceId_userId: { spaceId: space.id, userId: callerId } }, select: { role: true } }))?.role === 'owner'
    : false;
  const others = ownsSpace && space
    ? await prisma.spaceMember.findMany({ where: { spaceId: space.id, userId: { notIn: rows.map(m => m.userId) } }, select: { userId: true, role: true, user: { select: { googleEmail: true, displayName: true } } } })
    : [];
  return {
    ok: true,
    view: {
      team: project.teamAt !== null,
      role,
      members: rows.map(m => ({
        userId: m.userId, email: people.get(m.userId)?.googleEmail ?? '', displayName: people.get(m.userId)?.displayName ?? '', role: m.role as SpaceRole,
        name: m.name, renamed: m.renamedAt !== null, addedAt: m.createdAt.toISOString(), addedById: m.addedById, creator: m.userId === project.userId,
      })),
      invites: invites.map(i => ({ id: i.id, email: i.email, role: i.role as SpaceRole, addedAt: i.createdAt.toISOString() })),
      otherSpaceMembers: others.map(o => ({ userId: o.userId, email: o.user.googleEmail, displayName: o.user.displayName, role: o.role as SpaceRole })),
      scratch: isScratch(project),
    },
  };
}

// ---- adding ----

export type AddedMember =
  | { kind: 'member'; userId: string; role: SpaceRole; name: string; changed: boolean }
  | { kind: 'invite'; id: string; email: string; role: SpaceRole };

/**
 * An owner adds someone by email, directly (no accept step): a person termag
 * knows becomes a member now, with their name for the project and, when the
 * project has Project files, their row in the space; an email it doesn't know
 * becomes an invite, claimed the first time that person lists their projects.
 * Adding a member who is one already sets their role.
 */
export async function addMember(
  userProjectId: string, actorId: string, input: { email?: unknown; role?: unknown }, deps: MemberDeps = {},
): Promise<Outcome<{ added: AddedMember }>> {
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return refuse(400, 'invalid_email', 'An email address is required');
  if (!isSpaceRole(input.role)) return refuse(400, 'invalid_role', 'role must be owner, editor or viewer');
  const role = input.role;
  const user = await findUserByEmail(email);
  const out = await prisma.$transaction(async (tx): Promise<Outcome<{ added: AddedMember; space: { id: string; name: string } | null; lowered: boolean }>> => {
    await lockProject(tx, userProjectId);
    const found = await loadProject(tx, userProjectId);
    if (!found) return NOT_FOUND;
    const project = await withCreatorRow(tx, found);
    const denied = standing(project, actorId, 'owner');
    if (denied) return denied;
    if (!project.teamAt) return NOT_TEAM;
    if (project.archivedAt) return refuse(409, 'user_project_archived', 'That project is archived');
    const space = spaceOf(project);
    if (!user) {
      const invite = await tx.userProjectInvite.upsert({
        where: { userProjectId_email: { userProjectId, email } },
        create: { userProjectId, email, role, invitedById: actorId },
        update: { role },
      });
      return { ok: true, added: { kind: 'invite', id: invite.id, email, role }, space, lowered: false };
    }
    if (user.id === actorId) return refuse(400, 'self', 'You are already a member');
    const roles = rolesOf(project);
    if (wouldRemoveLastOwner(roles, user.id, role)) return refuse(400, 'last_owner', 'A project needs at least one owner');
    await lockPeople(tx, [user.id]);
    const existing = project.members.find(m => m.userId === user.id);
    let name: string;
    if (existing) {
      name = existing.name;
      await tx.userProjectMember.update({ where: { userProjectId_userId: { userProjectId, userId: user.id } }, data: { role } });
    } else {
      name = memberNameFor(project.name, await takenNamesOf(tx, user.id));
      await tx.userProjectMember.create({ data: { userProjectId, userId: user.id, role, name, nameKey: projectNameKey(name), addedById: actorId } });
    }
    await tx.userProjectInvite.deleteMany({ where: { userProjectId, email } });
    if (space) {
      await spaceUpsert(tx, space.id, user.id, role, actorId);
      await spaceEvent(tx, space.id, actorId, existing ? 'member.role' : 'member.add', `${user.id} ${role}`);
    }
    return { ok: true, added: { kind: 'member', userId: user.id, role, name, changed: !!existing }, space, lowered: !!existing && roles.get(user.id) !== role };
  }, TX_OPTIONS);
  if (out.ok && out.space && out.lowered && out.added.kind === 'member') await deps.memberChanged?.(out.space.name, out.added.userId).catch(() => {});
  return out.ok ? { ok: true, added: out.added } : out;
}

/** An owner withdraws an invite. */
export async function removeInvite(userProjectId: string, actorId: string, inviteId: string): Promise<Outcome<unknown>> {
  return prisma.$transaction(async (tx): Promise<Outcome<unknown>> => {
    await lockProject(tx, userProjectId);
    const found = await loadProject(tx, userProjectId);
    if (!found) return NOT_FOUND;
    const denied = standing(await withCreatorRow(tx, found), actorId, 'owner');
    if (denied) return denied;
    return (await tx.userProjectInvite.deleteMany({ where: { id: inviteId, userProjectId } })).count > 0 ? { ok: true } : refuse(404, 'invite_not_found', 'No such invite');
  }, TX_OPTIONS);
}

/**
 * Each invite for the person's email becomes a member now, as an add would
 * make them (their name for it, its space row), the first time they list
 * their projects. Answers the projects they joined.
 */
export async function claimProjectInvites(userId: string): Promise<Array<{ projectId: string; name: string; addedById: string }>> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { googleEmail: true } });
  if (!user) return [];
  const email = user.googleEmail.trim().toLowerCase();
  const pending = await prisma.userProjectInvite.findMany({ where: { email }, select: { id: true, userProjectId: true } });
  const joined: Array<{ projectId: string; name: string; addedById: string }> = [];
  for (const inv of pending) {
    const done = await prisma.$transaction(async tx => {
      await lockProject(tx, inv.userProjectId);
      await lockPeople(tx, [userId]);
      // Under the project's lock, which withdrawing an invite takes too: one withdrawn or claimed since the read above grants nothing.
      const gone = await tx.userProjectInvite.findUnique({ where: { id: inv.id } });
      if (!gone) return null;
      const project = await loadProject(tx, inv.userProjectId);
      // An archived project takes nobody new (as addMember refuses it): the invite waits until it's back.
      if (project?.archivedAt) return null;
      await tx.userProjectInvite.delete({ where: { id: inv.id } });
      if (!project || !project.teamAt || project.members.some(m => m.userId === userId)) return null;
      const name = memberNameFor(project.name, await takenNamesOf(tx, userId));
      await tx.userProjectMember.create({ data: { userProjectId: project.id, userId, role: gone.role, name, nameKey: projectNameKey(name), addedById: gone.invitedById } });
      const space = spaceOf(project as Loaded);
      if (space) {
        await spaceUpsert(tx, space.id, userId, gone.role as SpaceRole, gone.invitedById);
        await spaceEvent(tx, space.id, userId, 'invite.claim', userId);
      }
      return { projectId: project.id, name, addedById: gone.invitedById };
    }, TX_OPTIONS);
    if (done) joined.push(done);
  }
  return joined;
}

// ---- role, leaving, removing ----

/** An owner changes a member's role. */
export async function setMemberRole(
  userProjectId: string, actorId: string, userId: string, newRole: unknown, deps: MemberDeps = {},
): Promise<Outcome<{ role: SpaceRole }>> {
  if (!isSpaceRole(newRole)) return refuse(400, 'invalid_role', 'role must be owner, editor or viewer');
  const role = newRole;
  const out = await prisma.$transaction(async (tx): Promise<Outcome<{ role: SpaceRole; space: { id: string; name: string } | null; before: SpaceRole }>> => {
    await lockProject(tx, userProjectId);
    const found = await loadProject(tx, userProjectId);
    if (!found) return NOT_FOUND;
    const project = await withCreatorRow(tx, found);
    const denied = standing(project, actorId, 'owner');
    if (denied) return denied;
    if (!project.teamAt) return NOT_TEAM;
    const roles = rolesOf(project);
    const before = roles.get(userId);
    if (!before) return refuse(404, 'member_not_found', 'No such member');
    if (wouldRemoveLastOwner(roles, userId, role)) return refuse(400, 'last_owner', 'A project needs at least one owner');
    await tx.userProjectMember.update({ where: { userProjectId_userId: { userProjectId, userId } }, data: { role } });
    const space = spaceOf(project);
    if (space) {
      await spaceUpsert(tx, space.id, userId, role, actorId);
      await spaceEvent(tx, space.id, actorId, 'member.role', `${userId} ${role}`);
    }
    return { ok: true, role, space, before };
  }, TX_OPTIONS);
  if (out.ok && out.space && out.before !== role) await deps.memberChanged?.(out.space.name, userId).catch(() => {});
  return out.ok ? { ok: true, role } : out;
}

export interface Rehomed { moved: number; made: number; paused: number }

/**
 * A person's checkouts of a project they're leaving go to their own project
 * for the same repo set (found, or made with their name for it, " 2" on a
 * clash), so their sessions stay in their sidebar; their automations of the
 * project pause with `runner_left`: they run as their creator, who is no
 * longer a member. Under the caller's transaction and the person's lock.
 */
export async function rehomeLeaver(tx: Tx, userId: string, project: { id: string; name: string }): Promise<Rehomed> {
  const paused = await tx.automation.updateMany({ where: { userId, userProjectId: project.id, pausedReason: null }, data: { pausedReason: 'runner_left' } });
  const checkouts = await tx.project.findMany({ where: { userId, userProjectId: project.id }, select: CHECKOUT_SELECT });
  let moved = 0;
  let made = 0;
  if (checkouts.length > 0) {
    const mine = await tx.userProject.findMany({ where: { userId }, select: { ...PROJECT_SELECT, teamAt: true } });
    const personal = mine.filter(p => p.id !== project.id && p.teamAt === null);
    // Every name they have: a creator who leaves still holds the team project's own (UserProject's `(userId, nameKey)`).
    const taken = new Set([...mine.map(p => p.nameKey), ...await memberNameKeysOf(tx, userId)]);
    for (const group of groupCheckouts(checkouts)) {
      let target: { id: string } | null = findUserProjectForRepoSet(personal, group.repoSetKey);
      if (!target) {
        const name = uniqueProjectName(project.name, taken);
        taken.add(projectNameKey(name));
        const created = await createUserProject(tx, userId, { name, repoSetKey: group.repoSetKey, repos: group.repos }, 'checkout');
        personal.push({ ...created, teamAt: null });
        target = created;
        made++;
      }
      moved += await setUserProject(tx, group.checkoutIds, target.id, false);
    }
  }
  return { moved, made, paused: paused.count };
}

/**
 * A member leaves (`userId` is the caller's own) or an owner removes one. The
 * last owner can't go. In one transaction: their member row, their row in the
 * project's files space (with the grants of their boxes and the listings of
 * their checkouts), and `rehomeLeaver`.
 */
export async function removeMember(
  userProjectId: string, actorId: string, userId: string, deps: MemberDeps = {},
): Promise<Outcome<{ left: boolean; rehomed: Rehomed }>> {
  const leaving = actorId === userId;
  const out = await prisma.$transaction(async (tx): Promise<Outcome<{ left: boolean; rehomed: Rehomed; space: { id: string; name: string } | null }>> => {
    await lockProject(tx, userProjectId);
    const found = await loadProject(tx, userProjectId);
    if (!found) return NOT_FOUND;
    const project = await withCreatorRow(tx, found);
    const denied = standing(project, actorId, leaving ? 'member' : 'owner');
    if (denied) return denied;
    if (!project.teamAt) return NOT_TEAM;
    const roles = rolesOf(project);
    if (!roles.has(userId)) return refuse(404, 'member_not_found', 'No such member');
    if (wouldRemoveLastOwner(roles, userId, null)) return refuse(400, 'last_owner', 'A project needs at least one owner; make someone else an owner first');
    await lockPeople(tx, [userId]);
    await tx.userProjectMember.delete({ where: { userProjectId_userId: { userProjectId, userId } } });
    const space = spaceOf(project);
    if (space) {
      await spaceRemove(tx, space.id, userId);
      await spaceEvent(tx, space.id, actorId, leaving ? 'member.leave' : 'member.remove', userId);
    }
    const theirName = project.members.find(m => m.userId === userId)?.name ?? project.name;
    return { ok: true, left: leaving, rehomed: await rehomeLeaver(tx, userId, { id: project.id, name: theirName }), space };
  }, TX_OPTIONS);
  if (out.ok && out.space) await deps.memberChanged?.(out.space.name, userId).catch(() => {});
  return out.ok ? { ok: true, left: out.left, rehomed: out.rehomed } : out;
}

// ---- names ----

function cleanName(value: unknown): { ok: true; name: string } | Refusal {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) return refuse(400, 'user_project_invalid', 'Give the project a name');
  if (name.length > USER_PROJECT_NAME_MAX) return refuse(400, 'user_project_invalid', `A project's name is at most ${USER_PROJECT_NAME_MAX} characters`);
  return { ok: true, name };
}

/**
 * POST …/members/me/seen: the caller opened a team project someone else added
 * them to, so it's no longer new to them (the sidebar's dot). Idempotent; 404
 * for a project they aren't in.
 */
export async function markSeen(userProjectId: string, userId: string): Promise<Outcome<Record<never, never>>> {
  const seen = await prisma.userProjectMember.updateMany({ where: { userProjectId, userId, seenAt: null }, data: { seenAt: new Date() } });
  if (seen.count > 0) return { ok: true };
  return (await prisma.userProjectMember.count({ where: { userProjectId, userId } })) > 0 ? { ok: true } : NOT_FOUND;
}

/** PATCH …/members/me `{ name }`: a member's own name for the project, which an owner's rename then leaves alone. */
export async function renameForSelf(userProjectId: string, userId: string, value: unknown): Promise<Outcome<{ name: string }>> {
  const clean = cleanName(value);
  if (!clean.ok) return clean;
  const { name } = clean;
  const nameKey = projectNameKey(name);
  return prisma.$transaction(async (tx): Promise<Outcome<{ name: string }>> => {
    await lockProject(tx, userProjectId);
    const found = await loadProject(tx, userProjectId);
    if (!found) return NOT_FOUND;
    const project = await withCreatorRow(tx, found);
    const denied = standing(project, userId, 'member');
    if (denied) return denied;
    await lockPeople(tx, [userId]);
    const holder = await nameHolder(tx, userId, nameKey, userProjectId);
    if (holder) return { ...refuse(409, 'user_project_name_taken', `You already have a project called ${holder.name}`), projectId: holder.id, archived: holder.archived };
    // Back to the project's own name: they follow an owner's renames again.
    const follows = name === project.name;
    await tx.userProjectMember.update({
      where: { userProjectId_userId: { userProjectId, userId } },
      data: { name, nameKey, renamedAt: follows ? null : new Date() },
    });
    return { ok: true, name };
  }, TX_OPTIONS);
}

/**
 * The project's own rename (an owner's): the project's name, and each
 * member's name for it unless they renamed it themselves, which on a clash
 * with their other names gets the " (team)" suffix. Refused with the holder
 * when the creator already has the name for another project (UserProject's
 * `(userId, nameKey)` is the creator's list).
 */
export async function renameProject(
  userProjectId: string, next: { name: string; nameKey: string },
): Promise<{ ok: true } | { ok: false; taken: { id: string; name: string; archived: boolean } }> {
  return prisma.$transaction(async tx => {
    await lockProject(tx, userProjectId);
    const project = await tx.userProject.findUnique({ where: { id: userProjectId }, select: { userId: true, members: { select: { userId: true, renamedAt: true } } } });
    if (!project) return { ok: true as const };
    const people = [project.userId, ...project.members.map(m => m.userId)];
    await lockPeople(tx, people);
    // A creator row an older orchestrator's rename left behind would hold a name none of their projects has now.
    for (const person of new Set(people)) await syncCreatorMembers(tx, person);
    const holder = await nameHolder(tx, project.userId, next.nameKey, userProjectId);
    if (holder) return { ok: false as const, taken: holder };
    await tx.userProject.update({ where: { id: userProjectId }, data: { name: next.name, nameKey: next.nameKey } });
    for (const m of project.members) {
      if (m.renamedAt) continue;
      const name = m.userId === project.userId ? next.name : memberNameFor(next.name, await takenNamesOf(tx, m.userId, userProjectId));
      await tx.userProjectMember.update({ where: { userProjectId_userId: { userProjectId, userId: m.userId } }, data: { name, nameKey: projectNameKey(name) } });
    }
    return { ok: true as const };
  }, TX_OPTIONS);
}

// ---- converting ----

/**
 * "Make this a team project" (an owner's): sets `teamAt`. A Project files
 * space that has people who aren't project members brings them in with the
 * same role (`keep`: their user ids, all by default; the others leave the
 * space; `joined` says who came in, whose sidebars the route tells), and its pending invites become project invites, so the space follows
 * the project from then on. The creator's owner row exists (the backfill, or
 * made now). Not for the project with no repository (Scratch).
 */
export async function makeTeam(userProjectId: string, actorId: string, keep?: unknown, deps: MemberDeps = {}): Promise<Outcome<{ members: number; invited: number; removed: number; joined: string[] }>> {
  if (keep !== undefined && !(Array.isArray(keep) && keep.every(k => typeof k === 'string'))) return refuse(400, 'invalid_keep', 'keep must be a list of user ids');
  const kept = keep === undefined ? null : new Set(keep as string[]);
  const out = await prisma.$transaction(async (tx): Promise<Outcome<{ members: number; invited: number; removed: number; space: { id: string; name: string } | null; gone: string[]; joined: string[] }>> => {
    await lockProject(tx, userProjectId);
    const found = await loadProject(tx, userProjectId);
    if (!found) return NOT_FOUND;
    const project = await withCreatorRow(tx, found);
    const denied = standing(project, actorId, 'owner');
    if (denied) return denied;
    if (project.teamAt) return refuse(409, 'already_team', 'This is a team project already');
    if (project.archivedAt) return refuse(409, 'user_project_archived', 'That project is archived');
    if (isScratch(project)) {
      return refuse(409, 'scratch_project', `${NO_REPO_PROJECT_NAME} collects every session with no repository: it can't be a team project`);
    }
    const space = spaceOf(project);
    // The space's row lock, as the space's own member writes take it (spaceStorePrisma.ts lockUnmanaged): one that
    // passed the route's managed check waits for this, then sees the team project and is refused.
    if (space) await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${space.id} FOR UPDATE`;
    // Its Project files decide who stays in them: only someone who owns them now. An owner of the project whom
    // another owner of the space took off it (or made a viewer) can't convert their way back in.
    if (space) {
      const mine = await tx.spaceMember.findUnique({ where: { spaceId_userId: { spaceId: space.id, userId: actorId } }, select: { role: true } });
      if (mine?.role !== 'owner') return refuse(403, 'files_space_forbidden', `Only an owner of ${space.name}, its Project files, can make it a team project`);
    }
    const gone: string[] = [];
    const joined: string[] = [];
    let members = project.members.length;
    let invited = 0;
    if (space) {
      const roles = rolesOf(project);
      const extra = await tx.spaceMember.findMany({ where: { spaceId: space.id, userId: { notIn: [...roles.keys()] } }, select: { userId: true, role: true, addedById: true } });
      await lockPeople(tx, extra.map(e => e.userId));
      for (const e of extra) {
        if (kept && !kept.has(e.userId)) {
          await spaceRemove(tx, space.id, e.userId);
          gone.push(e.userId);
          continue;
        }
        const name = memberNameFor(project.name, await takenNamesOf(tx, e.userId));
        await tx.userProjectMember.create({ data: { userProjectId, userId: e.userId, role: e.role, name, nameKey: projectNameKey(name), addedById: actorId } });
        joined.push(e.userId);
        members++;
      }
      // Pending space invites follow the project too: claimed into the space alone, they'd be drift.
      for (const inv of await tx.spaceInvite.findMany({ where: { spaceId: space.id } })) {
        await tx.userProjectInvite.upsert({
          where: { userProjectId_email: { userProjectId, email: inv.email } },
          create: { userProjectId, email: inv.email, role: inv.role, invitedById: actorId }, update: { role: inv.role },
        });
        await tx.spaceInvite.delete({ where: { id: inv.id } });
        invited++;
      }
      await writeMembersToSpace(tx, userProjectId, space.id, actorId);
      await spaceEvent(tx, space.id, actorId, 'space.managed', userProjectId);
    }
    await tx.userProject.update({ where: { id: userProjectId }, data: { teamAt: new Date() } });
    return { ok: true, members, invited, removed: gone.length, space, gone, joined };
  }, TX_OPTIONS);
  if (out.ok && out.space) for (const id of out.gone) await deps.memberChanged?.(out.space.name, id).catch(() => {});
  return out.ok ? { ok: true, members: out.members, invited: out.invited, removed: out.removed, joined: out.joined } : out;
}

/**
 * "Make personal" (an owner's, when they are the last member: the others left
 * or were removed first, so nothing is copied or moved): clears `teamAt` and
 * withdraws pending invites. Checkouts, automations and Project files stay as
 * they are.
 *
 * That last owner must be the creator. A personal project is its creator's
 * (`UserProject.userId`): `ensureUserProjects` and `attachCheckout` find a
 * person's projects by it, its name is unique among theirs, and its processes
 * and automations run as them. Made personal for anyone else, it would take the
 * creator's new checkouts though they are not a member, and stay out of the
 * last owner's own projects. So it refuses with `creator_left`.
 */
export async function makePersonal(userProjectId: string, actorId: string): Promise<Outcome<{ invitesWithdrawn: number }>> {
  return prisma.$transaction(async (tx): Promise<Outcome<{ invitesWithdrawn: number }>> => {
    await lockProject(tx, userProjectId);
    const found = await loadProject(tx, userProjectId);
    if (!found) return NOT_FOUND;
    const project = await withCreatorRow(tx, found);
    const denied = standing(project, actorId, 'owner');
    if (denied) return denied;
    if (!project.teamAt) return NOT_TEAM;
    if (project.members.length > 1) return refuse(409, 'team_has_members', 'Remove the other members first: a project can be made personal only when you are its last member');
    if (project.userId !== actorId) return refuse(409, 'creator_left', 'Only the person who made the project can make it personal');
    const invites = await tx.userProjectInvite.deleteMany({ where: { userProjectId } });
    await tx.userProject.update({ where: { id: userProjectId }, data: { teamAt: null } });
    return { ok: true, invitesWithdrawn: invites.count };
  }, TX_OPTIONS);
}

// ---- drift ----

export interface Drift {
  userProjectId: string; spaceId: string;
  /** In the project, not in its space. */
  missing: string[];
  /** In the space, not in the project. */
  extra: string[];
  /** Another role in the space than in the project. */
  roles: string[];
}

/**
 * Compare each team project's members with its files space's (log only, no
 * repair): a raw write that went around `services/projectMembers.ts` shows
 * up here. Answers the projects that differ.
 */
export async function reconcile(): Promise<Drift[]> {
  const projects = await prisma.userProject.findMany({
    where: { teamAt: { not: null }, filesSpaceId: { not: null }, filesSpace: { deletedAt: null } },
    select: { id: true, filesSpaceId: true, members: { select: { userId: true, role: true } }, filesSpace: { select: { members: { select: { userId: true, role: true } } } } },
  });
  const drift: Drift[] = [];
  for (const p of projects) {
    const inSpace = new Map((p.filesSpace?.members ?? []).map(m => [m.userId, m.role]));
    const inProject = new Map(p.members.map(m => [m.userId, m.role]));
    const missing = [...inProject.keys()].filter(id => !inSpace.has(id));
    const extra = [...inSpace.keys()].filter(id => !inProject.has(id));
    const roles = [...inProject].filter(([id, role]) => inSpace.has(id) && inSpace.get(id) !== role).map(([id]) => id);
    if (missing.length || extra.length || roles.length) {
      drift.push({ userProjectId: p.id, spaceId: p.filesSpaceId!, missing, extra, roles });
      console.warn(`[USER-PROJECTS] ${p.id}: its files space ${p.filesSpaceId} differs from its members: missing ${missing.join(',') || '-'}, extra ${extra.join(',') || '-'}, roles ${roles.join(',') || '-'}`);
    }
  }
  return drift;
}
