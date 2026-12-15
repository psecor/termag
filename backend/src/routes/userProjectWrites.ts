/**
 * PATCH /api/user-projects/:id and GET /api/user-projects/:id/archive-plan
 * ("Data and API" and "The
 * project's menu"): rename one of the person's projects, archive it, or bring
 * it back. routes/userProjects.ts mounts them, behind user-projects-enabled.
 *
 * - Rename changes the project's name only. Its checkouts and their directories
 *   keep theirs: moving a checkout moves its conversation folders (the gotcha
 *   `project-rename-conversations`), so a project rename never touches one.
 *   Names are unique per person, archived projects included, ignoring case.
 * - Archive takes each live checkout with all its sessions, the way each is
 *   archived today: a chat checkout (its agent runs in the chat runner) with the
 *   chat archive (routes/chats.ts archiveChatFor), its box rule unchanged; any
 *   other (made and run in Lab) with the project archive
 *   (routes/projects.ts archiveOwnedProject), which leaves its box alone, as
 *   Lab's own Archive does. Chats go first, so a box that also holds one of the
 *   project's Lab checkouts keeps running, as the plan says. The project is
 *   marked archived only once every checkout is; a checkout that won't archive
 *   (a turn that won't stop answers 409) leaves the others archived and the
 *   project live, and the answer says which and why.
 * - Unarchive brings the project back. Its checkouts stay archived and reopen
 *   one by one from Archived, as today.
 *
 * The archive plan is what the confirm dialog says before any of it runs: the
 * checkouts and sessions it takes, and per box whether it stops or keeps
 * running, worked out as the archive will do it.
 */
import { prisma } from '../db';
import { isChatRunnerProvider } from '../providers/registry';
import { archivePowerFor, type LifecycleBox } from '../services/chatLifecycle';
import { projectNameKey, USER_PROJECT_NAME_MAX } from '../services/userProjects';
import { userProjectViewFor } from '../services/userProjectViews';
import { renameForSelf, renameProject } from '../services/projectMembers';
import { boundLockWait, lockWaitRanOut } from '../services/teamArchiveHold';
import { projectFilesEnabled, useExistingSpace } from '../services/projectFiles';
import { notifyWorkspaceChange } from '../services/workspaceEvents';
import { archiveChatFor } from './chats';
import { archiveOwnedProject } from './projects';
import { lockProject, ownedProject, type Reached } from '../services/projectAccess';
import type { SpaceRole } from '../services/spaces/spaceAccess';
import type { Prisma } from '@prisma/client';
import type { RouteResult } from './routeResult';

export const USER_PROJECT_NOT_FOUND = { error: 'No such project', code: 'user_project_not_found' } as const;

// ---------------------------------------------------------------------------
// The pure rules.

/** A PATCH body: a new name, archived or not, a space for its files, or any of them (the rename first). */
export type PatchPlan =
  | { ok: true; name?: { name: string; nameKey: string }; archived?: boolean; filesSpace?: string }
  | { ok: false; error: string; field?: 'name' | 'archived' | 'filesSpace' };

export function planPatch(body: unknown): PatchPlan {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const out: PatchPlan = { ok: true };
  if ('name' in b) {
    if (typeof b.name !== 'string') return { ok: false, error: 'A project name is text', field: 'name' };
    const name = b.name.trim();
    if (!name) return { ok: false, error: 'Give the project a name', field: 'name' };
    if (name.length > USER_PROJECT_NAME_MAX) return { ok: false, error: `Keep the name to ${USER_PROJECT_NAME_MAX} characters`, field: 'name' };
    out.name = { name, nameKey: projectNameKey(name) };
  }
  if ('archived' in b) {
    if (typeof b.archived !== 'boolean') return { ok: false, error: 'archived is true or false', field: 'archived' };
    out.archived = b.archived;
  }
  // "Use an existing space for files…": one of the caller's spaces, by name.
  // On its own: it commits under its own locks, so a rename or archive refused after it would leave half a PATCH.
  if ('filesSpace' in b) {
    if (typeof b.filesSpace !== 'string' || !b.filesSpace.trim()) return { ok: false, error: 'filesSpace is a space\'s name', field: 'filesSpace' };
    if (out.name || out.archived !== undefined) return { ok: false, error: 'Send filesSpace on its own, not with a name or archived', field: 'filesSpace' };
    out.filesSpace = b.filesSpace.trim();
  }
  if (!out.name && out.archived === undefined && out.filesSpace === undefined) return { ok: false, error: 'Nothing to change: send a name, archived or filesSpace' };
  return out;
}

/** How a checkout is archived: the chat archive (its agent runs in the chat runner), or Lab's project archive. */
export type CheckoutKind = 'chat' | 'lab';

export function checkoutKind(workflows: ReadonlyArray<{ type: string; provider: string | null }>): CheckoutKind {
  return workflows.some(w => w.type === 'agent' && isChatRunnerProvider(w.provider)) ? 'chat' : 'lab';
}

export interface PlanBox extends LifecycleBox { id: string; name: string }

export interface PlanCheckout {
  projectId: string;
  name: string;
  kind: CheckoutKind;
  /** Its live sessions (workstreams), worktrees included. */
  sessions: number;
  box: PlanBox | null;
}

/**
 * What the archive does to one box: `stops`, as the chat archive stops a box
 * nothing else runs on; or `keeps` running, because other sessions use it,
 * because one of the project's checkouts on it is a Lab session (the project
 * archive leaves a Lab box alone), or because the chat archive wouldn't power
 * it anyway (`detail` says why: already stopped, a self-managed host).
 */
export interface BoxFate {
  boxId: string;
  boxName: string;
  fate: 'stops' | 'keeps';
  why: 'nothing-else' | 'other-sessions' | 'lab-session' | 'not-powered';
  detail?: string;
}

/**
 * Each box's fate. `othersOn` is how many live checkouts on the box aren't the
 * project's (the chat archive counts every live project on the box but the one
 * it archives; once the project's own are archived, only these are left).
 */
export function boxFates(checkouts: readonly PlanCheckout[], othersOn: (boxId: string) => number): BoxFate[] {
  const byBox = new Map<string, { box: PlanBox; kinds: Set<CheckoutKind> }>();
  for (const c of checkouts) {
    if (!c.box) continue;
    const got = byBox.get(c.box.id);
    if (got) got.kinds.add(c.kind);
    else byBox.set(c.box.id, { box: c.box, kinds: new Set([c.kind]) });
  }
  return [...byBox.values()].map(({ box, kinds }): BoxFate => {
    const base = { boxId: box.id, boxName: box.name };
    // The chat archive runs first, while the Lab checkout is still live: it counts as another project on the box.
    if (kinds.has('lab')) return { ...base, fate: 'keeps', why: 'lab-session' };
    if (othersOn(box.id) > 0) return { ...base, fate: 'keeps', why: 'other-sessions' };
    const power = archivePowerFor(box, 0);
    return power.action === 'stop'
      ? { ...base, fate: 'stops', why: 'nothing-else' }
      : { ...base, fate: 'keeps', why: 'not-powered', detail: power.reason };
  }).sort((a, b) => a.boxName.localeCompare(b.boxName));
}

// ---------------------------------------------------------------------------
// The database half.

const BOX_SELECT = { id: true, name: true, kind: true, status: true } as const;

/** The project's live checkouts, chats first (the order the archive takes them). */
async function liveCheckouts(userId: string, userProjectId: string, db: Pick<Prisma.TransactionClient, 'project'> = prisma): Promise<PlanCheckout[]> {
  const rows = await db.project.findMany({
    where: { userId, userProjectId, archived: false },
    select: {
      id: true, name: true,
      instance: { select: BOX_SELECT },
      workflows: { select: { type: true, provider: true } },
      _count: { select: { workstreams: { where: { archived: false } } } },
    },
    orderBy: { name: 'asc' },
  });
  const checkouts = rows.map((r): PlanCheckout => ({
    projectId: r.id, name: r.name, kind: checkoutKind(r.workflows), sessions: r._count.workstreams, box: r.instance,
  }));
  return [...checkouts.filter(c => c.kind === 'chat'), ...checkouts.filter(c => c.kind === 'lab')];
}

async function othersOnBoxes(checkouts: readonly PlanCheckout[]): Promise<Map<string, number>> {
  const boxIds = [...new Set(checkouts.flatMap(c => (c.box ? [c.box.id] : [])))];
  if (boxIds.length === 0) return new Map();
  const totals = await prisma.project.groupBy({
    by: ['instanceId'],
    where: { instanceId: { in: boxIds }, archived: false, id: { notIn: checkouts.map(c => c.projectId) } },
    _count: true,
  });
  return new Map(totals.flatMap(t => (t.instanceId ? [[t.instanceId, t._count] as const] : [])));
}

/** The project as the caller may change it, or the 404 or 403 to answer (services/projectAccess.ts). */
async function reached(userId: string, id: string, minRole: SpaceRole): Promise<{ ok: true; project: Reached } | { ok: false; result: RouteResult }> {
  const reach = await ownedProject(userId, id, minRole);
  return reach.ok ? reach : { ok: false, result: { status: reach.status, body: { error: reach.error, code: reach.code } } };
}

/** How many live sessions the project's other members have in it: a team project's archive archives them too. */
async function otherMembersSessions(userId: string, userProjectId: string): Promise<number> {
  return prisma.workstream.count({ where: { archived: false, project: { userProjectId, archived: false, userId: { not: userId } } } });
}

/**
 * GET /api/user-projects/:id/archive-plan: what archiving would take, and each box's fate. An owner's: only an owner
 * archives. `otherSessions` is the other members' live sessions in it, which the archive also archives (their boxes
 * keep running, so `boxes` is only the owner's).
 */
export async function archivePlanFor(user: Express.User, id: string): Promise<RouteResult> {
  const reach = await reached(user.id, id, 'owner');
  if (!reach.ok) return reach.result;
  const project = { ...reach.project, name: reach.project.myName };
  const checkouts = await liveCheckouts(user.id, id);
  const others = await othersOnBoxes(checkouts);
  return {
    status: 200,
    body: {
      id: project.id,
      name: project.name,
      archived: project.archivedAt !== null,
      sessions: checkouts.reduce((n, c) => n + c.sessions, 0),
      otherSessions: await otherMembersSessions(user.id, id),
      checkouts: checkouts.map(c => ({ projectId: c.projectId, name: c.name, kind: c.kind, sessions: c.sessions, boxName: c.box?.name ?? null })),
      boxes: boxFates(checkouts, boxId => others.get(boxId) ?? 0),
    },
  };
}

/** A box the archive stopped, or tried to: the chat archive's own answer. */
interface BoxReport { boxId: string; boxName: string; action: 'stop'; status?: string | null; error?: string }

/**
 * Archive the person's checkouts. `powerBox: false` leaves every box running (the chat archive's mode for it): the
 * sweep of a team project's other members archives theirs that way, since their boxes aren't the archiving owner's.
 */
async function archiveCheckouts(user: Express.User, checkouts: readonly PlanCheckout[], opts: { powerBox?: boolean } = {}) {
  const archived: Array<{ projectId: string; name: string }> = [];
  const failed: Array<{ projectId: string; name: string; status: number; error: string }> = [];
  const boxes: BoxReport[] = [];
  for (const c of checkouts) {
    const result = c.kind === 'chat' ? await archiveChatFor(user, c.projectId, opts) : await archiveOwnedProject(user, c.projectId);
    if (result.status !== 200) {
      const error = (result.body as { error?: string } | null)?.error ?? 'It would not archive';
      failed.push({ projectId: c.projectId, name: c.name, status: result.status, error });
      continue;
    }
    archived.push({ projectId: c.projectId, name: c.name });
    const box = (result.body as { box?: { action?: string | null; status?: string | null; error?: string } } | null)?.box;
    if (c.box && box?.action === 'stop') {
      boxes.push({ boxId: c.box.id, boxName: c.box.name, action: 'stop', ...(box.error ? { error: box.error } : { status: box.status ?? null }) });
    }
  }
  return { archived, failed, boxes };
}

/**
 * PATCH /api/user-projects/:id: `{ name?, archived?, filesSpace? }` → 200 the
 * project's view (with `archive`, what an archive did); 400
 * user_project_invalid; 404 when the caller isn't a member, 403 when they
 * aren't an owner (each change is an owner's: the name, archive and
 * `filesSpace`; a member names it for themselves with PATCH …/members/me); 409
 * user_project_name_taken (with the clash's `projectId` and `archived`); 409
 * user_project_archive_incomplete when a checkout wouldn't archive (the
 * project stays live; `archive.failed` says which and why). `filesSpace`
 * (under project-files-enabled, else 404 project_files_disabled) is a space
 * the caller owns to use as the project's files: 404 space_not_found, 403
 * space_not_owned, 409 space_in_use when it's already a project's files or
 * someone's My files (services/projectFiles.ts useExistingSpace). It comes on
 * its own (400 with a name or archived), so a refusal changes nothing.
 */
export async function patchUserProjectFor(user: Express.User, id: string, body: unknown): Promise<RouteResult> {
  const plan = planPatch(body);
  if (!plan.ok) {
    const { ok: _ok, ...why } = plan;
    return { status: 400, body: { ...why, code: 'user_project_invalid' } };
  }
  const reach = await reached(user.id, id, 'owner');
  if (!reach.ok) return reach.result;
  const project = reach.project;

  if (plan.filesSpace !== undefined) {
    if (!await projectFilesEnabled(user)) return { status: 404, body: { error: 'Project files are not on for you', code: 'project_files_disabled' } };
    const used = await useExistingSpace(user, { kind: 'project', userProjectId: id }, plan.filesSpace);
    if (!used.ok) return { status: used.status, body: { error: used.error, code: used.code } };
  }

  // The name the caller sees is their own (their member row's, maybe suffixed or set for themselves):
  // sent back unchanged, it renames nothing, rather than making their name everyone's. The project's own
  // name, from someone whose name for it differs ("Termag (team)"), becomes theirs (as PATCH …/members/me),
  // or answers why not.
  if (plan.name && plan.name.name === project.name && project.myName !== project.name) {
    const own = await renameForSelf(id, user.id, plan.name.name);
    if (!own.ok) {
      const { ok: _ok, status, ...why } = own;
      // A clash is the name field's, as renameUserProject's is, so the rename dialog marks it there.
      return { status, body: why.code === 'user_project_name_taken' ? { ...why, field: 'name' } : why };
    }
  } else if (plan.name && plan.name.name !== project.name && plan.name.name !== project.myName) {
    const renamed = await renameUserProject(user.id, project, plan.name);
    if (renamed) return renamed;
  }

  let archive: Awaited<ReturnType<typeof archiveCheckouts>> | null = null;
  if (plan.archived === true && project.archivedAt === null) {
    archive = await archiveCheckouts(user, await liveCheckouts(user.id, id));
    // What's live now decides, not what this request managed: another archive running at the
    // same moment may have taken a checkout this one was refused (already archived), and a
    // session started meanwhile keeps the project live. Read and marked under the project's lock
    // and then the per-person lock a new checkout attaches under (services/userProjects.ts
    // attachCheckout), so none of the caller's can join between the read and the mark. A team
    // project's other members' checkouts are archived right after the mark, off this request
    // (sweepArchivedTeamProject): their lock, their workspace told, their boxes left running.
    // A create in flight for this project that attaches after the mark brings the project back
    // (services/userProjects.ts attachCheckout), so its session is never left in an archived one.
    let left: PlanCheckout[];
    try {
      left = await prisma.$transaction(async tx => {
        await lockProject(tx, id);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-projects:${user.id}`}))`;
        const live = await liveCheckouts(user.id, id, tx);
        if (live.length === 0) await tx.userProject.update({ where: { id }, data: { archivedAt: new Date() } });
        return live;
      }, LOCKED_TX);
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2028') throw err;
      // The checkouts are archived (and maybe their boxes stopped); only the project's mark waited
      // too long on the lock. It stays live: the same PATCH again marks it.
      notifyWorkspaceChange(user.id, 'projects');
      const view = await userProjectViewFor(user.id, id);
      return {
        status: 503,
        body: { ...(view ?? {}), archive, code: 'user_projects_unavailable', error: 'Its sessions are archived, but the project is busy; archive it again to finish' },
      };
    }
    if (left.length === 0 && project.teamAt !== null) {
      void sweepArchivedTeamProject(id).catch(err => console.warn(`[USER-PROJECTS] ${id}: archiving members' checkouts failed: ${(err as Error).message}`));
    }
    const why = new Map(archive.failed.map(f => [f.projectId, f]));
    archive.failed = left.map(c => why.get(c.projectId) ?? { projectId: c.projectId, name: c.name, status: 409, error: 'It started while the project was archiving' });
  } else if (plan.archived === false && project.archivedAt !== null) {
    // Under the project's lock, so a sweep archiving members' checkouts (archiveMemberCheckouts) stops before its next one.
    // That sweep holds it while one checkout's box answers: a wait past UNARCHIVE_LOCK_WAIT is a 503, and the same PATCH again finishes it.
    try {
      await prisma.$transaction(async tx => {
        await boundLockWait(tx, UNARCHIVE_LOCK_WAIT.ms);
        await lockProject(tx, id);
        await tx.userProject.update({ where: { id }, data: { archivedAt: null } });
      }, { ...LOCKED_TX, timeout: Math.max(LOCKED_TX.timeout, UNARCHIVE_LOCK_WAIT.ms + 10_000) });
    } catch (err) {
      if (!lockWaitRanOut(err)) throw err;
      return { status: 503, body: { code: 'user_projects_unavailable', error: 'The project is busy archiving its sessions; unarchive it again in a moment' } };
    }
  }
  // The person's other tabs re-read their projects (the sidebar's groups, the header's name, its files).
  if (plan.name || plan.archived !== undefined || plan.filesSpace !== undefined) notifyWorkspaceChange(user.id, 'projects');

  const view = await userProjectViewFor(user.id, id);
  if (!view) return { status: 404, body: USER_PROJECT_NOT_FOUND };
  if (archive && archive.failed.length > 0) {
    const left = archive.failed.map(f => f.name).join(', ');
    return {
      status: 409,
      body: { ...view, archive, code: 'user_project_archive_incomplete', error: `${left} didn't archive, so ${view.name} stays live` },
    };
  }
  return { status: 200, body: archive ? { ...view, archive } : view };
}

/** As services/userProjects.ts's own TX_OPTIONS: a write waits out a backfill holding the lock. */
const LOCKED_TX = { maxWait: 10_000, timeout: 30_000 };
/** How long an unarchive waits for the archive sweep's hold on the project's lock (a test shortens it). */
export const UNARCHIVE_LOCK_WAIT = { ms: 15_000 };

/**
 * Rename (services/projectMembers.ts renameProject): the project's name and each
 * member's name for it that they haven't renamed themselves, under the project's
 * lock and then the people's (services/userProjects.ts lockUser's key), so a
 * backfill choosing a name at the same moment can't take it. A clash answers
 * 409; a lock held past the transaction's limit, 503; null when renamed.
 */
async function renameUserProject(userId: string, project: Reached, next: { name: string; nameKey: string }): Promise<RouteResult | null> {
  const id = project.id;
  // The name is checked against the creator's: theirs is the project's own name (other members get a suffix).
  // Only the creator hears which of their projects clashes (its id, name and archive, for the field's "open it"): another
  // owner is told the name they typed is taken, nothing of a project they may not be in.
  const own = project.userId === userId;
  const taken = (clash: { id: string; name: string; archived: boolean }): RouteResult => ({
    status: 409,
    body: own
      ? { error: `You already have a project called ${clash.name}`, code: 'user_project_name_taken', field: 'name', projectId: clash.id, archived: clash.archived }
      : { error: `The project's creator already has a project called ${next.name}`, code: 'user_project_name_taken', field: 'name' },
  });
  try {
    const renamed = await renameProject(id, next);
    return renamed.ok ? null : taken(renamed.taken);
  } catch (err) {
    const code = (err as { code?: string }).code;
    // P2028: the transaction gave up waiting (a long backfill held the lock): nothing changed.
    if (code === 'P2028') return { status: 503, body: { error: 'Your projects are busy; try again', code: 'user_projects_unavailable' } };
    if (code !== 'P2002') throw err;
    const clash = await prisma.userProject.findFirst({ where: { userId: project.userId, nameKey: next.nameKey }, select: { id: true, name: true, archivedAt: true } });
    return taken(clash ? { id: clash.id, name: clash.name, archived: clash.archivedAt !== null } : { id: '', name: next.name, archived: false });
  }
}

/**
 * A team project an owner archived archives the project for everyone, and only
 * the owner's own checkouts then. Every other member's live checkouts of it are
 * archived straight after, off the owner's request, as the archive does them
 * but leaving their boxes running (only the owner's own may stop), then read
 * again under the project's lock and that member's
 * own (services/userProjects.ts attachCheckout's), with `projects` pushed to
 * their workspace. Three ways start it: the owner's archive
 * (`sweepArchivedTeamProject`, which tries a checkout that won't archive again
 * a few times), the leader's sweep every ten minutes
 * (`startArchivedTeamCheckoutSweep`, which also covers a restart between
 * tries), and the member's own project list (`archiveLeftCheckouts`), so a
 * checkout never stays live because its member never opens termag again.
 */

/** Who still has live checkouts of an archived team project (that one, or any; that person's, or anyone's). */
async function membersLeft(only: { userProjectId?: string; userId?: string } = {}): Promise<Array<{ userId: string; userProjectId: string }>> {
  const { userProjectId, userId } = only;
  const rows = await prisma.project.findMany({
    where: {
      archived: false,
      ...(userId ? { userId } : {}),
      userProject: { is: { archivedAt: { not: null }, teamAt: { not: null }, ...(userProjectId ? { id: userProjectId } : {}) } },
    },
    select: { userId: true, userProjectId: true },
    distinct: ['userId', 'userProjectId'],
    orderBy: [{ userProjectId: 'asc' }, { userId: 'asc' }],
  });
  return rows.flatMap(r => (r.userProjectId ? [{ userId: r.userId, userProjectId: r.userProjectId }] : []));
}

/** How long one checkout's archive may hold the project's lock: it waits on the checkout's box. */
const SWEEP_CHECKOUT_TX = { maxWait: 10_000, timeout: 120_000 };

/**
 * Archive one member's live checkouts of an archived team project, each under
 * the project's lock and only while the project is still archived: an
 * unarchive (PATCH, or an owner's pick in attachCheckout) takes the same lock,
 * so it lands between two checkouts and the sweep stops there. Answers how
 * many it archived and how many are still live (one that won't archive, or
 * one that attached while it ran), read under the project's lock and theirs;
 * none are counted once the project is live again.
 */
async function archiveMemberCheckouts(user: Express.User, userProjectId: string): Promise<{ archived: number; left: number }> {
  const done: Awaited<ReturnType<typeof archiveCheckouts>> = { archived: [], failed: [], boxes: [] };
  for (const c of await liveCheckouts(user.id, userProjectId)) {
    const step = await prisma.$transaction(async tx => {
      await lockProject(tx, userProjectId);
      const project = await tx.userProject.findUnique({ where: { id: userProjectId }, select: { archivedAt: true } });
      if (!project?.archivedAt) return null;
      const still = await tx.project.count({ where: { id: c.projectId, userId: user.id, userProjectId, archived: false } });
      // Never their box: the chat archive leaves it running (powerBox: false), and Lab's leaves a box alone.
      return still ? archiveCheckouts(user, [c], { powerBox: false }) : { archived: [], failed: [], boxes: [] };
    }, SWEEP_CHECKOUT_TX);
    if (!step) {
      if (done.archived.length > 0) notifyWorkspaceChange(user.id, 'projects');
      return { archived: done.archived.length, left: 0 };
    }
    done.archived.push(...step.archived);
    done.failed.push(...step.failed);
  }
  const left = await prisma.$transaction(async tx => {
    await lockProject(tx, userProjectId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-projects:${user.id}`}))`;
    const project = await tx.userProject.findUnique({ where: { id: userProjectId }, select: { archivedAt: true } });
    return project?.archivedAt ? (await liveCheckouts(user.id, userProjectId, tx)).length : 0;
  }, LOCKED_TX);
  if (done.archived.length > 0) notifyWorkspaceChange(user.id, 'projects');
  for (const f of done.failed) {
    console.warn(`[USER-PROJECTS] ${user.id}: checkout ${f.projectId} of archived team project ${userProjectId} would not archive (${f.status}): ${f.error}`);
  }
  return { archived: done.archived.length, left };
}

/** Each member's checkouts listed by `membersLeft`, one member at a time. Answers how many it archived and how many members still have some live. */
async function archiveMembersLeft(left: ReadonlyArray<{ userId: string; userProjectId: string }>): Promise<{ archived: number; left: number }> {
  let archived = 0;
  let still = 0;
  for (const m of left) {
    const user = await prisma.user.findUnique({ where: { id: m.userId } });
    if (!user) continue;
    try {
      const got = await archiveMemberCheckouts(user as Express.User, m.userProjectId);
      archived += got.archived;
      if (got.left > 0) still++;
    } catch (err) {
      still++;
      console.warn(`[USER-PROJECTS] ${m.userId}: archiving checkouts of archived team project ${m.userProjectId} failed: ${(err as Error).message}`);
    }
  }
  return { archived, left: still };
}

/** How long the owner's archive waits before each try again: then the leader's sweep takes over. */
export const ARCHIVE_RETRY_MS = [30_000, 120_000, 600_000];

/**
 * After an owner archived team project `userProjectId`: archive every other
 * member's live checkouts of it, trying again after each of `retryMs` while
 * any are left. Run off the request (`void`); answers how many it archived.
 */
export async function sweepArchivedTeamProject(userProjectId: string, retryMs: readonly number[] = ARCHIVE_RETRY_MS): Promise<number> {
  let archived = 0;
  for (let attempt = 0; ; attempt++) {
    const left = await membersLeft({ userProjectId });
    if (left.length === 0) return archived;
    const got = await archiveMembersLeft(left);
    archived += got.archived;
    if (got.left === 0 || attempt >= retryMs.length) return archived;
    await new Promise(resolve => setTimeout(resolve, retryMs[attempt]).unref());
  }
}

/** The leader's sweep: every member's live checkouts of every archived team project. Answers how many it archived. */
export async function sweepArchivedTeamCheckouts(): Promise<number> {
  return (await archiveMembersLeft(await membersLeft())).archived;
}

const ARCHIVED_TEAM_SWEEP_MS = 10 * 60_000;
let archivedTeamTimer: NodeJS.Timeout | null = null;
let archivedTeamRunning = false;

/** Leader work: `sweepArchivedTeamCheckouts` at start and every ten minutes, one run at a time. */
export function startArchivedTeamCheckoutSweep(intervalMs = ARCHIVED_TEAM_SWEEP_MS): void {
  if (archivedTeamTimer) return;
  const tick = () => {
    if (archivedTeamRunning) return;
    archivedTeamRunning = true;
    sweepArchivedTeamCheckouts()
      .then(n => { if (n > 0) console.log(`[USER-PROJECTS] archived ${n} member checkout(s) of archived team projects`); })
      .catch(err => console.error('[USER-PROJECTS] archived team checkout sweep failed:', err))
      .finally(() => { archivedTeamRunning = false; });
  };
  archivedTeamTimer = setInterval(tick, intervalMs);
  archivedTeamTimer.unref();
  tick();
}

export function stopArchivedTeamCheckoutSweep(): void {
  if (archivedTeamTimer) clearInterval(archivedTeamTimer);
  archivedTeamTimer = null;
}

/** The member's own share of the sweep, on their project list: a backstop to the two above. Answers how many it archived. */
export async function archiveLeftCheckouts(user: Express.User): Promise<number> {
  const left = await membersLeft({ userId: user.id });
  let archived = 0;
  for (const m of left) archived += (await archiveMemberCheckouts(user, m.userProjectId)).archived;
  return archived;
}
