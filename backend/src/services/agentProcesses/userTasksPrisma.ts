/**
 * The production wiring of Needs-you (userTasks.ts): project roles from
 * UserProjectMember (services/projectAccess.ts), processes and records in
 * Postgres, the configured engine, and agent-processes-enabled per person.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { agentProcessesEnabled, agentProcessesEnabledOrUnknown } from '../agentProcessesFlag';
import { memberOf, nameFor, roleOf, roleSelect } from '../projectAccess';
import { spaceStore } from '../spaces/spacesRuntime';
import { getEngine } from './engine';
import { lateAnswerSink } from './lateAnswers';
import { prismaProcessSpaces } from './processesPrisma';
import { needsYou, TurnBusyError, type NeedsYouProcess, type NeedsYouStore, type Person } from './userTasks';
import { needsYouFeed } from './needsYouFeed';
import { creatorProblem, type CreatorDeps, type CreatorProblem } from './creator';
import { notifyWorkspaceChange } from '../workspaceEvents';

const PROCESS_SELECT = {
  id: true, userProjectId: true, spaceId: true, slug: true, engineKey: true, tenantId: true,
  deployedVersionId: true, suspendedAt: true, createdById: true, createdAt: true,
  space: { select: { name: true, deletedAt: true } },
} as const;

/** How long a turn waits for another replica's lock, and the most time a transaction may hold it. */
export const LOCK_WAIT_MS = 20_000;
const LOCK_HOLD_MS = 10 * 60_000;
/** The most item locks this process holds or waits for at once, each on its own database connection. */
export const LOCKED_TURNS_MAX = 2;
let lockedTurns = 0;
const lockWaiters: Array<() => void> = [];

async function inLockSlot<T>(run: () => Promise<T>): Promise<T> {
  if (lockedTurns >= LOCKED_TURNS_MAX) {
    // Waits for a slot no longer than a lock wait, so a caller isn't left hanging while its turn is still to run.
    await new Promise<void>((resolve, reject) => {
      const waiter = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        lockWaiters.splice(lockWaiters.indexOf(waiter), 1);
        reject(new TurnBusyError());
      }, LOCK_WAIT_MS);
      lockWaiters.push(waiter);
    });
  } else lockedTurns++;
  try {
    return await run();
  } finally {
    const next = lockWaiters.shift();
    if (next) next(); else lockedTurns--;
  }
}

type ProcessWithSpace = Prisma.AgentProcessGetPayload<{ select: typeof PROCESS_SELECT }>;

/** A process of a project, while its files space exists: a deleted space takes its processes with it (processes.ts `roleFor`). */
function processRow(p: ProcessWithSpace): NeedsYouProcess | null {
  const { space, ...rest } = p;
  return !space || space.deletedAt ? null : { ...rest, space: space.name };
}

function person(u: { id: string; displayName: string; googleEmail: string }): Person {
  return { id: u.id, name: u.displayName || u.googleEmail, email: u.googleEmail };
}

export const PAGE = 200;

/** Every row of a query, a page at a time in id order: Needs-you lists all of a person's projects and processes, never an arbitrary part of them. */
export async function inPages<T extends { id: string }>(page: (cursor: { cursor: { id: string }; skip: 1 } | Record<string, never>) => Promise<T[]>): Promise<T[]> {
  const all: T[] = [];
  for (;;) {
    const rows = await page(all.length ? { cursor: { id: all[all.length - 1]!.id }, skip: 1 } : {});
    all.push(...rows);
    if (rows.length < PAGE) return all;
  }
}

export const prismaNeedsYouStore: NeedsYouStore = {
  async projectsOf(userId) {
    const rows = await inPages((cursor) => prisma.userProject.findMany({
      where: { AND: [memberOf(userId, 'editor'), { archivedAt: null }] },
      select: { id: true, name: true, ...roleSelect(userId) },
      orderBy: { id: 'asc' }, take: PAGE, ...cursor,
    }));
    return rows.flatMap((r) => {
      const role = roleOf(r, userId);
      return role ? [{ id: r.id, name: nameFor(r), role }] : [];
    });
  },
  async roleIn(userId, projectId) {
    const row = await prisma.userProject.findUnique({ where: { id: projectId }, select: roleSelect(userId) });
    return row ? roleOf(row, userId) : null;
  },
  spaceRole: (caller, spaceId) => prismaProcessSpaces.role(caller, spaceId),
  async processesOf(projectIds) {
    if (!projectIds.length) return [];
    const rows = await inPages((cursor) => prisma.agentProcess.findMany({
      where: { userProjectId: { in: projectIds } }, select: PROCESS_SELECT, orderBy: { id: 'asc' }, take: PAGE, ...cursor,
    }));
    return rows.flatMap((r) => processRow(r) ?? []);
  },
  async processByEngineKey(engineKey) {
    const p = await prisma.agentProcess.findUnique({ where: { engineKey }, select: PROCESS_SELECT });
    return p ? processRow(p) : null;
  },
  async versionsOf(definitionIds) {
    if (!definitionIds.length) return new Map();
    const rows = await prisma.agentProcessVersion.findMany({ where: { engineDefinitionId: { in: definitionIds } }, select: { engineDefinitionId: true, version: true } });
    return new Map(rows.map((r) => [r.engineDefinitionId!, r.version]));
  },

  async people(ids) {
    if (!ids.length) return new Map();
    const rows = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, googleEmail: true } });
    return new Map(rows.map((u) => [u.id, person(u)]));
  },
  async findPerson(ref) {
    const u = await prisma.user.findFirst({
      where: ref.includes('@') ? { googleEmail: { equals: ref, mode: 'insensitive' } } : { id: ref },
      select: { id: true, displayName: true, googleEmail: true },
    });
    return u ? person(u) : null;
  },
  async lastSuspension(processId) {
    const r = await prisma.agentProcessRecord.findFirst({
      where: { processId, kind: 'process.suspended' }, orderBy: { receivedAt: 'desc' }, select: { payload: true, receivedAt: true },
    });
    if (!r) return null;
    const p = (r.payload ?? {}) as Record<string, unknown>;
    return { reason: typeof p.reason === 'string' ? p.reason : '', actor: typeof p.by === 'string' ? p.by : 'unknown', at: r.receivedAt.toISOString() };
  },
  // A transaction holds the advisory lock (released when it ends) while `run` talks to the engine. At most
  // LOCKED_TURNS_MAX hold or wait for a lock in this process, so they can't take the connection pool (each turn's own
  // reads need one too); a turn that can't get the lock within LOCK_WAIT_MS is a TurnBusyError. The transaction's own
  // timeout is far past a turn (each engine call has its own deadline), so it never ends one that is still writing.
  withLock(key, run) {
    return inLockSlot(() => {
      // Once the turn has started, what it throws is its own: the change may be made already, so it isn't a busy refusal.
      let started = false;
      return prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_WAIT_MS}ms'`);
        try {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
        } catch (err) {
          if (/lock timeout|55P03/.test(err instanceof Error ? err.message : String(err))) throw new TurnBusyError();
          throw err;
        }
        started = true;
        return run();
      }, { maxWait: LOCK_WAIT_MS, timeout: LOCK_HOLD_MS }).catch((err) => {
        // No connection for the transaction within maxWait: busy, like a lock that wasn't free in time.
        if (!started && err instanceof Error && /Unable to start a transaction in the given time|Timed out fetching a new connection/.test(err.message)) throw new TurnBusyError();
        throw err;
      });
    });
  },
  async addRecord(record) {
    // A record belongs to the process's project; the process is its provenance.
    const { userProjectId } = await prisma.agentProcess.findUniqueOrThrow({ where: { id: record.processId }, select: { userProjectId: true } });
    try {
      const r = await prisma.agentProcessRecord.create({
        data: { ...record, userProjectId, entities: [], payload: record.payload as Prisma.InputJsonValue },
        select: { id: true },
      });
      return r.id;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return 'duplicate';
      throw err;
    }
  },
};

/** The flag read gave no answer (no person record, or the flag source not started, closing or erroring): neither on nor off. */
export class FlagUnknown extends Error {}

/** The API's read of agent-processes-enabled for a person: off when it can't be read (the request fails closed, never with a 500). */
async function enabledFor(userId: string): Promise<boolean> {
  const user = await spaceStore.ldUser(userId);
  return user ? agentProcessesEnabled(user) : false;
}

/** The feed's read: throws FlagUnknown when it can't be read, so an outage isn't taken for "off" (and pushed as a change). */
export async function feedEnabledFor(userId: string): Promise<boolean> {
  const user = await spaceStore.ldUser(userId);
  const on = user ? await agentProcessesEnabledOrUnknown(user) : null;
  if (on === null) throw new FlagUnknown();
  return on;
}

const feedCreatorDeps: CreatorDeps = { roleIn: (userId, projectId) => prismaNeedsYouStore.roleIn(userId, projectId), enabled: feedEnabledFor };

let connectedPeople: () => ReadonlySet<string> = () => new Set();

/** Needs-you's live updates (needsYouFeed.ts): the people of a project whose items moved hear `needs-you` on their status sockets. */
export const needsYouLive = needsYouFeed({
  engine: getEngine,
  async processes() {
    // Only processes whose files space exists (as `processRow`): a deleted space's items leave Needs-you, so the feed sees them go.
    const rows = await inPages((cursor) => prisma.agentProcess.findMany({
      where: { space: { deletedAt: null } },
      select: { id: true, engineKey: true, tenantId: true, spaceId: true, userProjectId: true, createdById: true, suspendedAt: true }, orderBy: { id: 'asc' }, take: PAGE, ...cursor,
    }));
    // T9-6's check, once per creator and project (several processes often share both).
    // `undefined` when the flag can't be read: the feed keeps the process's last known state.
    const problems = new Map<string, Promise<CreatorProblem | null | undefined>>();
    const problemOf = (r: { createdById: string; userProjectId: string }) => {
      const key = `${r.createdById}\0${r.userProjectId}`;
      let p = problems.get(key);
      if (!p) { p = creatorProblem(feedCreatorDeps, r).catch((err) => { if (err instanceof FlagUnknown) return undefined; throw err; }); problems.set(key, p); }
      return p;
    };
    return Promise.all(rows.map(async (r) => ({
      id: r.id, engineKey: r.engineKey, tenantId: r.tenantId, spaceId: r.spaceId, suspended: !!r.suspendedAt, creatorProblem: await problemOf(r),
    })));
  },
  async peopleOf(projectIds) {
    if (!projectIds.length) return new Map();
    const rows = await prisma.userProject.findMany({
      where: { id: { in: projectIds } },
      select: { id: true, userId: true, members: { where: { role: { in: ['editor', 'owner'] } }, select: { userId: true } }, _count: { select: { members: true } } },
    });
    // A project with no member rows yet is its creator's (projectAccess.ts).
    return new Map(rows.map((r) => [r.id, r._count.members === 0 ? [r.userId] : r.members.map((m) => m.userId)]));
  },
  reads: async (userId, spaceId) => (await prismaProcessSpaces.role({ userId, via: 'browser' }, spaceId)) !== null,
  readable: (userId) => needsYouService.readableSpaces({ userId, via: 'browser' }),
  connected: () => connectedPeople(),
  notify: (userId) => notifyWorkspaceChange(userId, 'needs-you'),
});

/**
 * A person's status socket opened on this process: remember which spaces' items their Needs-you can show now, so
 * losing one later earns the one clearing push here even when another process served their list.
 */
export async function noteNeedsYouReader(userId: string): Promise<void> {
  try {
    needsYouLive.saw(userId, await needsYouService.readableSpaces({ userId, via: 'browser' }));
  } catch (err) {
    console.log(`[AGENT-PROCESSES] needs-you reader ${userId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Start watching the engine for Needs-you changes, telling the people `connected` names (index.ts: its status sockets' users). */
export function startNeedsYouFeed(connected: () => ReadonlySet<string>): void {
  connectedPeople = connected;
  needsYouLive.start();
}

export const needsYouService = needsYou({
  store: prismaNeedsYouStore,
  engine: getEngine,
  enabled: enabledFor,
  lateAnswers: lateAnswerSink({ store: prismaNeedsYouStore }),
  changed: (projectId, spaceId) => needsYouLive.changed(projectId, spaceId),
  served: (userId, spaces) => needsYouLive.saw(userId, spaces),
});
