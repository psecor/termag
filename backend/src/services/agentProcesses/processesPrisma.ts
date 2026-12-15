/**
 * The production wiring of agent processes (processes.ts): Postgres for the
 * rows, the spaces runtime for roles and files (reads and writes as `system`,
 * after processes.ts has checked the caller's role), the configured engine,
 * and agent-processes-enabled for the person (`user` context).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { agentProcessesEnabled, agentProcessesEnabledOrUnknown } from '../agentProcessesFlag';
import { roleOf, roleSelect } from '../projectAccess';
import type { SpaceCaller } from '../spaces/spaceAccess';
import { spaceFileOps } from '../spaces/spaceFileOps';
import { objectKey, pathOfKey } from '../spaces/spacePaths';
import { spaceObjects, spaceStore, writeSpaceFileAsSystem, notifySpaceFileChange } from '../spaces/spacesRuntime';
import { getEngine } from './engine';
import type { ProcessCaller } from './model';
import { agentProcessPages, type PageStore } from './pages';
import { agentProcesses, type CheckerJson, type ProcessRow, type ProcessSpaces, type ProcessStore, type VersionRow } from './processes';
import { ownedProject } from '../projectAccess';
import { chatSessionAccess } from '../chatMemberAccess';
import { SessionAccessError } from '../sessionAccess';
import { defaultRegistry } from './worker/loop';

const SYSTEM = { kind: 'system', task: 'agent-processes' } as const;

function spaceCaller(c: ProcessCaller): SpaceCaller {
  // A sign-in made on a box is still its person's sign-in for reading; only `box` is the box itself.
  return c.via === 'box' && c.instanceId ? { kind: 'box', userId: c.userId, instanceId: c.instanceId } : { kind: 'user', userId: c.userId };
}

const PROCESS_SELECT = {
  id: true, userProjectId: true, spaceId: true, slug: true, engineKey: true, tenantId: true,
  deployedVersionId: true, suspendedAt: true, createdById: true, createdAt: true,
} as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function versionRow(v: any): VersionRow {
  return { ...v, checker: v.checker as CheckerJson, roles: (v.roles ?? null) as Record<string, string> | null };
}

function uniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

export const prismaProcessStore: ProcessStore = {
  async projectOfSpace(spaceId) {
    return prisma.userProject.findUnique({ where: { filesSpaceId: spaceId }, select: { id: true, userId: true } });
  },
  async roleIn(userId, projectId) {
    const row = await prisma.userProject.findUnique({ where: { id: projectId }, select: roleSelect(userId) });
    return row ? roleOf(row, userId) : null;
  },
  async processesToSweep() {
    const rows = await prisma.agentProcess.findMany({ orderBy: { id: 'asc' }, select: PROCESS_SELECT });
    const out = [];
    for (const p of rows) if (!p.suspendedAt || await prismaProcessStore.incompleteSuspension(p.id)) out.push(p);
    return out;
  },
  async incompleteSuspension(processId) {
    const last = await prisma.agentProcessRecord.findFirst({
      where: { processId, kind: { in: ['process.suspended', 'process.resumed'] } }, orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }], select: { kind: true, producer: true, payload: true },
    });
    const payload = last?.payload as { by?: unknown; reason?: unknown; complete?: unknown } | null;
    if (last?.kind !== 'process.suspended') return { by: null, reason: '' };
    if (payload?.complete === true) return null;
    return { by: String(payload?.by ?? last.producer), reason: typeof payload?.reason === 'string' ? payload.reason : '' };
  },
  async createProcess(row) {
    try {
      return await prisma.agentProcess.create({ data: row, select: PROCESS_SELECT });
    } catch (err) {
      if (uniqueViolation(err)) return 'slug_taken';
      throw err;
    }
  },
  process: (id) => prisma.agentProcess.findUnique({ where: { id }, select: PROCESS_SELECT }),
  processBySlug: (spaceId, slug) => prisma.agentProcess.findUnique({ where: { spaceId_slug: { spaceId, slug } }, select: PROCESS_SELECT }),
  processesIn: (spaceIds) => prisma.agentProcess.findMany({ where: { spaceId: { in: spaceIds } }, orderBy: { createdAt: 'desc' }, select: PROCESS_SELECT, take: 200 }),
  async versions(processId) {
    return (await prisma.agentProcessVersion.findMany({ where: { processId }, orderBy: { version: 'asc' } })).map(versionRow);
  },
  async version(processId, version) {
    const v = await prisma.agentProcessVersion.findUnique({ where: { processId_version: { processId, version } } });
    return v ? versionRow(v) : null;
  },
  async createVersion(v) {
    try {
      return versionRow(await prisma.agentProcessVersion.create({ data: { ...v, checker: v.checker as unknown as Prisma.InputJsonValue, roles: v.roles as Prisma.InputJsonValue } }));
    } catch (err) {
      if (uniqueViolation(err)) return 'taken';
      throw err;
    }
  },
  async updateVersion(id, patch) {
    const { checker, ...rest } = patch;
    return versionRow(await prisma.agentProcessVersion.update({
      where: { id }, data: { ...rest, ...(checker ? { checker: checker as unknown as Prisma.InputJsonValue } : {}) },
    }));
  },
  async recheckVersion(id, checker, roles) {
    // One statement, so a deploy landing meanwhile is seen by the write itself: no newer version may be deployed.
    const { version } = await prisma.agentProcessVersion.findUniqueOrThrow({ where: { id }, select: { version: true } });
    const moved = await prisma.agentProcessVersion.updateMany({
      where: { id, state: 'checked', NOT: { process: { deployedVersion: { version: { gt: version } } } } },
      data: { state: 'awaiting-approval', checker: checker as unknown as Prisma.InputJsonValue, roles: roles as Prisma.InputJsonValue },
    });
    return moved.count === 0 ? null : versionRow(await prisma.agentProcessVersion.findUniqueOrThrow({ where: { id } }));
  },
  async markDeployed(processId, versionId, engine) {
    // Compare-and-set on the deployed pointer: of two approvals finishing together, the newer version wins whatever the order.
    for (let tries = 0; ; tries++) {
      const done = await prisma.$transaction(async (tx) => {
        const p = await tx.agentProcess.findUniqueOrThrow({ where: { id: processId }, select: { deployedVersionId: true } });
        const current = p.deployedVersionId && p.deployedVersionId !== versionId
          ? await tx.agentProcessVersion.findUniqueOrThrow({ where: { id: p.deployedVersionId }, select: { version: true } })
          : null;
        const mine = await tx.agentProcessVersion.findUniqueOrThrow({ where: { id: versionId }, select: { version: true } });
        const older = current !== null && current.version > mine.version;
        const ids = { engineDeploymentId: engine.deploymentId, engineDefinitionId: engine.definitionId, engineVersion: engine.version };
        if (older) {
          await tx.agentProcessVersion.update({ where: { id: versionId }, data: { state: 'superseded', ...ids } });
          return true;
        }
        const moved = await tx.agentProcess.updateMany({ where: { id: processId, deployedVersionId: p.deployedVersionId }, data: { deployedVersionId: versionId } });
        if (moved.count === 0) return false; // another approval moved it since the read
        if (p.deployedVersionId && p.deployedVersionId !== versionId) {
          await tx.agentProcessVersion.update({ where: { id: p.deployedVersionId }, data: { state: 'superseded' } });
        }
        await tx.agentProcessVersion.update({ where: { id: versionId }, data: { state: 'deployed', ...ids } });
        return true;
      });
      if (done) return;
      if (tries >= 4) throw new Error(`process ${processId}: the deployed version kept changing`);
    }
  },
  async setSuspended(processId, at) {
    await prisma.agentProcess.update({ where: { id: processId }, data: { suspendedAt: at } });
  },
  async addRecord(record, delivery) {
    // A record belongs to the process's project; the process is its provenance.
    const { userProjectId } = await prisma.agentProcess.findUniqueOrThrow({ where: { id: record.processId }, select: { userProjectId: true } });
    const r = await prisma.agentProcessRecord.create({
      data: {
        ...record, userProjectId, entities: [], payload: record.payload as Prisma.InputJsonValue,
        ...(delivery ? { deliveries: { create: { messageName: delivery.messageName, correlation: {}, result: delivery.result, processInstanceId: delivery.processInstanceId } } } : {}),
      },
      select: { id: true },
    });
    return r.id;
  },
  async setDelivery(recordId, result, processInstanceId) {
    await prisma.agentProcessDelivery.updateMany({ where: { recordId }, data: { result, processInstanceId } });
  },
};

const ops = spaceFileOps({ store: spaceStore, objects: spaceObjects, onFileChange: notifySpaceFileChange });

export const prismaProcessSpaces: ProcessSpaces = {
  async role(caller, spaceId) {
    const space = await spaceStore.findSpace(spaceId);
    if (!space || space.id !== spaceId) return null;
    return (await ops.accessFor(spaceCaller(caller), space))?.role ?? null;
  },
  async find(caller, ref) {
    const space = await spaceStore.findSpace(ref);
    if (!space || !(await ops.accessFor(spaceCaller(caller), space))) return null;
    return { id: space.id, name: space.name };
  },
  async spacesOf(caller) {
    const mine = (await spaceStore.spacesOfUser(caller.userId)).map((s) => s.space);
    if (caller.via !== 'box') return mine.map((s) => s.id);
    const out: string[] = [];
    for (const s of mine) if (await ops.accessFor(spaceCaller(caller), s)) out.push(s.id);
    return out;
  },
  async name(spaceId) {
    const space = await spaceStore.findSpace(spaceId);
    return space && space.id === spaceId ? space.name : null;
  },
  async read(spaceId, path, maxBytes) {
    return (await spaceObjects(SYSTEM)).read(objectKey(spaceId, path), maxBytes);
  },
  async list(spaceId, dir) {
    const listed = await (await spaceObjects(SYSTEM)).list(objectKey(spaceId, dir), { delimiter: true });
    return listed.files.map((f) => pathOfKey(spaceId, f.key)).filter((p): p is string => !!p).map((p) => p.slice(dir.length));
  },
  async write(spaceId, path, bytes, opts) {
    const r = await writeSpaceFileAsSystem(spaceId, path, bytes, {
      note: opts.note, contentType: opts.contentType, condition: opts.mustBeNew ? { ifNoneMatch: '*' } : null, task: 'agent-processes',
    });
    return { versionId: r.versionId, etag: r.etag };
  },
};

async function enabledFor(userId: string): Promise<boolean> {
  const user = await spaceStore.ldUser(userId);
  return user ? agentProcessesEnabled(user) : false;
}

async function enabledOrUnknownFor(userId: string): Promise<boolean | null> {
  const user = await spaceStore.ldUser(userId);
  return user ? agentProcessesEnabledOrUnknown(user) : false;
}

export const agentProcessesService = agentProcesses({
  store: prismaProcessStore,
  spaces: prismaProcessSpaces,
  engine: getEngine,
  enabled: enabledFor,
  enabledOrUnknown: enabledOrUnknownFor,
  registry: defaultRegistry(),
  personName: async (userId) => {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, googleEmail: true } });
    return u ? (u.displayName || u.googleEmail) : null;
  },
});

/** The pages' reads (pages.ts): the project role by membership, and an instance's records and attempts. */
export const prismaPageStore: PageStore = {
  async spaceIdOf(ref) { return (await spaceStore.findSpace(ref))?.id ?? null; },
  async projectRole(userId, userProjectId) {
    const reach = await ownedProject(userId, userProjectId, 'viewer');
    return reach.ok ? reach.project.role : null;
  },
  async instanceRecords(processId, processInstanceId, limit) {
    const rows = await prisma.agentProcessDelivery.findMany({
      where: { processInstanceId, record: { processId } },
      orderBy: { at: 'desc' }, take: limit + 1,
      select: {
        messageName: true, result: true, at: true,
        record: { select: { id: true, kind: true, direction: true, producer: true, trust: true, keys: true, summary: true, payload: true, receivedAt: true } },
      },
    });
    return rows.reverse().map(({ record, ...delivery }) => ({ ...record, delivery }));
  },
  async instanceAttempts(processId, processInstanceId, limit) {
    const rows = (await prisma.agentProcessAttempt.findMany({
      where: { processId, processInstanceId },
      orderBy: { startedAt: 'desc' }, take: limit + 1,
      select: {
        id: true, activityId: true, topic: true, role: true, roleVersion: true, model: true, effort: true, state: true,
        outcome: true, why: true, retriesLeft: true, sessionKey: true, automationRunId: true, startedAt: true, finishedAt: true,
        sessionArchivedAt: true, additions: true, externalTaskId: true,
        automationRun: { select: { workstreamId: true } },
        session: { select: { workstreamId: true, replacements: true, replacedWorkstreamId: true } },
      },
    })).reverse();
    // A step resuming after its ask continues the asking run's workstream (additions.continueWorkstreamId) and takes
    // the run's link from it: an attempt that asked has the session its task's next attempt continued.
    const continued = (a: { additions: Prisma.JsonValue }) => (a.additions as { continueWorkstreamId?: string | null } | null)?.continueWorkstreamId ?? null;
    const wsOf = rows.map((r, n) => {
      const own = attemptWorkstream(r);
      if (own || !r.automationRun || r.state !== 'asked') return own;
      const resumed = rows.slice(n + 1).find((x) => x.externalTaskId === r.externalTaskId);
      return resumed ? continued(resumed) : null;
    });
    const ids = [...new Set(wsOf.filter((x): x is string => !!x))];
    const found = ids.length ? await prisma.workstream.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, projectId: true, explorerArchivedAt: true } }) : [];
    const byId = new Map(found.map((w) => [w.id, w]));
    return rows.map(({ sessionArchivedAt, additions: _additions, automationRun: _run, session: _session, externalTaskId: _task, ...r }, n) => {
      const ws = wsOf[n] ? byId.get(wsOf[n]!) : undefined;
      return { ...r, session: ws ? { projectId: ws.projectId, workstream: ws.name, archived: !!sessionArchivedAt || !!ws.explorerArchivedAt } : null };
    });
  },
  async canOpenSession(userId, projectId, workstream) {
    try {
      (await chatSessionAccess(userId, projectId))('agent', workstream);
      return true;
    } catch (err) {
      if (err instanceof SessionAccessError) return false;
      throw err;
    }
  },
};

/**
 * The workstream an attempt ran in (pages.ts InstanceAttemptRow.session): its run's while the run holds it; else, for a
 * keyed session's step whose run passed the link on to a later turn, the session's workstream of the generation it
 * began in (the current one, or the one its last replacement replaced); else none.
 */
function attemptWorkstream(r: {
  additions: Prisma.JsonValue; automationRun: { workstreamId: string | null } | null;
  session: { workstreamId: string | null; replacements: number; replacedWorkstreamId: string | null } | null;
}): string | null {
  if (r.automationRun?.workstreamId) return r.automationRun.workstreamId;
  if (!r.automationRun || !r.session) return null;
  const began = (r.additions as { sessionGeneration?: number } | null)?.sessionGeneration ?? 0;
  if (began === r.session.replacements) return r.session.workstreamId;
  if (began === r.session.replacements - 1) return r.session.replacedWorkstreamId;
  return null;
}

export const agentProcessPagesService = agentProcessPages({
  store: prismaProcessStore,
  pages: prismaPageStore,
  spaces: prismaProcessSpaces,
  engine: getEngine,
  enabled: enabledFor,
});

export type { ProcessRow };
