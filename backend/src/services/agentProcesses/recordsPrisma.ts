/**
 * The production wiring of records (records.ts), the message router
 * (router.ts), lookback (lookback.ts) and the CLI input (input.ts): Postgres
 * for the rows, the configured engine, agent-processes-enabled for the person,
 * and project roles from projectAccess.ts. `recordsWriter` is what input
 * adapters call: `writeRecord(recordsWriter, {...})`.
 *
 * Leader work (`startRecordRouting`): the re-offer tick every REOFFER_MS, and
 * the 180-day retention sweep every SWEEP_MS.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { agentProcessesEnabled } from '../agentProcessesFlag';
import { roleOf, roleSelect } from '../projectAccess';
import { spaceStore } from '../spaces/spacesRuntime';
import { getEngine } from './engine';
import { prismaProcessSpaces } from './processesPrisma';
import { recordInput, type InputProcess } from './input';
import { setLookbackTopicDeps } from './lookback';
import { sweepRecords, type DeliveryRow, type RecordStore, type StoredRecord } from './records';
import { messageRouter, type RoutingProcess } from './router';

const RECORD_SELECT = {
  id: true, userProjectId: true, processId: true, kind: true, direction: true, producer: true, trust: true, keys: true, entities: true,
  payload: true, summary: true, dedupeKey: true, receivedAt: true,
} as const;

const isP2002 = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

export const prismaRecordStore: RecordStore = {
  async insert(row) {
    try {
      // A record with no body is JSON null, said as Prisma.JsonNull.
      const payload = row.payload === null ? Prisma.JsonNull : (row.payload as Prisma.InputJsonValue);
      const record = await prisma.agentProcessRecord.create({ data: { ...row, payload }, select: RECORD_SELECT });
      return { record: record as StoredRecord, created: true };
    } catch (err) {
      if (!isP2002(err)) throw err;
      const record = await prisma.agentProcessRecord.findUniqueOrThrow({ where: { userProjectId_dedupeKey: { userProjectId: row.userProjectId, dedupeKey: row.dedupeKey } }, select: RECORD_SELECT });
      return { record: record as StoredRecord, created: false };
    }
  },
  async addDelivery(d) {
    await prisma.agentProcessDelivery.create({ data: { ...d, correlation: d.correlation as Prisma.InputJsonValue } });
  },
  async deliveries(recordId) {
    const rows = await prisma.agentProcessDelivery.findMany({ where: { recordId }, orderBy: { at: 'asc' } });
    return rows.map((r) => ({ ...r, correlation: (r.correlation ?? {}) as Record<string, unknown>, result: r.result as DeliveryRow['result'] }));
  },
  async heldFor(userProjectId, kind, key, processInstanceId, since) {
    const r = await prisma.agentProcessRecord.findFirst({
      where: {
        userProjectId, kind, direction: 'in', keys: { has: key }, receivedAt: { gte: since },
        deliveries: { none: { processInstanceId, result: { in: ['correlated', 'started'] } } },
      },
      // The later of two received in one millisecond (ids are time-ordered).
      orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }], select: RECORD_SELECT,
    });
    return r as StoredRecord | null;
  },
  async refusedStarts(now, limit) {
    const rows = await prisma.agentProcessDelivery.findMany({
      where: { result: 'refused', AND: [{ correlation: { path: ['retry'], equals: true } }, { correlation: { path: ['deadline'], gt: now.getTime() } }] },
      orderBy: { at: 'asc' }, take: limit, include: { record: { select: RECORD_SELECT } },
    });
    return rows.map(({ record, ...d }) => ({ record: record as StoredRecord, delivery: { ...d, correlation: (d.correlation ?? {}) as Record<string, unknown>, result: d.result as DeliveryRow['result'] } }));
  },
  async supersedeRefusedStarts(recordId, processId, beforeAttempt) {
    const rows = await prisma.agentProcessDelivery.findMany({ where: { recordId, result: 'refused' }, select: { id: true, correlation: true } });
    for (const r of rows) {
      const c = (r.correlation ?? {}) as Record<string, unknown>;
      if (c.process === processId && c.retry === true && Number(c.attempt ?? 1) < beforeAttempt) await prisma.agentProcessDelivery.update({ where: { id: r.id }, data: { correlation: { ...c, retry: false } as Prisma.InputJsonValue } });
    }
  },
  async recentWaitNames(since, limit) {
    const rows = await prisma.agentProcessRecord.findMany({ where: { receivedAt: { gte: since }, direction: 'in' }, select: { kind: true, keys: true }, take: limit + 1 });
    return rows.length > limit ? null : new Set(rows.flatMap((r) => r.keys.map((k) => `${r.kind}/${k}`)));
  },
  async lookback(userProjectId, q) {
    const or: Prisma.AgentProcessRecordWhereInput[] = [];
    if (q.keys.length) or.push({ keys: { hasSome: q.keys } });
    if (q.entities.length) or.push({ entities: { hasSome: q.entities } });
    if (!or.length) return [];
    const rows = await prisma.agentProcessRecord.findMany({
      where: { userProjectId, receivedAt: { gte: q.since }, ...(q.kinds ? { kind: { in: q.kinds } } : {}), ...(q.excludeIds ? { id: { notIn: q.excludeIds } } : {}), OR: or },
      orderBy: { receivedAt: 'desc' }, take: q.limit, select: RECORD_SELECT,
    });
    return rows as StoredRecord[];
  },
  async deleteBefore(before, limit) {
    const ids = (await prisma.agentProcessRecord.findMany({ where: { receivedAt: { lt: before } }, select: { id: true }, orderBy: { receivedAt: 'asc' }, take: limit })).map((r) => r.id);
    if (!ids.length) return 0;
    return (await prisma.agentProcessRecord.deleteMany({ where: { id: { in: ids } } })).count;
  },
};

const ROUTING_SELECT = {
  id: true, userProjectId: true, slug: true, engineKey: true, tenantId: true, createdById: true, suspendedAt: true,
  deployedVersion: { select: { engineDefinitionId: true } },
} as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const routing = (p: any): RoutingProcess => ({
  id: p.id, userProjectId: p.userProjectId, slug: p.slug, engineKey: p.engineKey, tenantId: p.tenantId, createdById: p.createdById, suspendedAt: p.suspendedAt,
  deployedDefinitionId: p.deployedVersion?.engineDefinitionId ?? null,
});

async function enabledFor(userId: string): Promise<boolean> {
  if (!getEngine()) return false;
  const user = await spaceStore.ldUser(userId);
  return user ? agentProcessesEnabled(user) : false;
}

/** The tenants with a process whose creator has the flag on. */
async function enabledTenants(): Promise<string[]> {
  const rows = await prisma.agentProcess.findMany({ where: { deployedVersionId: { not: null } }, select: { tenantId: true, createdById: true }, distinct: ['tenantId', 'createdById'] });
  const on = new Map<string, boolean>();
  const out = new Set<string>();
  for (const r of rows) {
    if (!on.has(r.createdById)) on.set(r.createdById, await enabledFor(r.createdById).catch(() => false));
    if (on.get(r.createdById)) out.add(r.tenantId);
  }
  return [...out].sort();
}

export const recordRouter = messageRouter({
  engine: getEngine,
  store: prismaRecordStore,
  async processesByEngineKey(engineKeys) {
    if (!engineKeys.length) return [];
    return (await prisma.agentProcess.findMany({ where: { engineKey: { in: engineKeys } }, select: ROUTING_SELECT })).map(routing);
  },
  async processesInProject(userProjectId) {
    return (await prisma.agentProcess.findMany({ where: { userProjectId, deployedVersionId: { not: null } }, select: ROUTING_SELECT })).map(routing);
  },
  enabled: enabledFor,
  tenants: enabledTenants,
});

/** What an input adapter passes to `writeRecord`. */
export const recordsWriter = { store: prismaRecordStore, router: recordRouter };

const INPUT_SELECT = { id: true, slug: true, spaceId: true, userProjectId: true } as const;

async function resolveProcess(ref: string): Promise<InputProcess | null> {
  const at = ref.lastIndexOf(':');
  if (at <= 0) return prisma.agentProcess.findUnique({ where: { id: ref }, select: INPUT_SELECT });
  // The space by id or name, with no access check: the project role decides, and a non-member gets the same 404.
  const space = await spaceStore.findSpace(ref.slice(0, at));
  return space ? prisma.agentProcess.findUnique({ where: { spaceId_slug: { spaceId: space.id, slug: ref.slice(at + 1) } }, select: INPUT_SELECT }) : null;
}

export const recordInputService = recordInput({
  ...recordsWriter,
  enabled: enabledFor,
  resolve: resolveProcess,
  async roleIn(userId, userProjectId) {
    const row = await prisma.userProject.findUnique({ where: { id: userProjectId }, select: roleSelect(userId) });
    return row ? roleOf(row, userId) : null;
  },
  spaceRoleOf: (caller, spaceId) => prismaProcessSpaces.role(caller, spaceId),
});

// ── Leader work ─────────────────────────────────────────────────────────────

export const REOFFER_MS = 5_000;
export const SWEEP_MS = 60 * 60_000;
let reofferTimer: NodeJS.Timeout | null = null;
let sweepTimer: NodeJS.Timeout | null = null;
let reoffering = false;

/** The re-offer tick and the retention sweep. Nothing without an engine; the tick itself skips tenants whose owner is off. */
export function startRecordRouting(): void {
  const engine = getEngine();
  if (!engine || reofferTimer) return;
  setLookbackTopicDeps({
    store: prismaRecordStore, engine,
    async projectOf(engineKey) {
      return (await prisma.agentProcess.findUnique({ where: { engineKey }, select: { userProjectId: true } }))?.userProjectId ?? null;
    },
  });
  reofferTimer = setInterval(() => {
    if (reoffering) return;
    reoffering = true;
    recordRouter.reoffer()
      .then((r) => { if (r.delivered) console.log(`[AGENT-PROCESSES] re-offer: ${r.delivered} held record(s) delivered to ${r.waits} new wait(s)`); })
      .catch((err) => console.error('[AGENT-PROCESSES] re-offer failed:', (err as Error).message))
      .finally(() => { reoffering = false; });
  }, REOFFER_MS);
  reofferTimer.unref();
  const sweep = () => sweepRecords(prismaRecordStore, new Date())
    .then((n) => { if (n) console.log(`[AGENT-PROCESSES] retention: deleted ${n} record(s) older than 180 days`); })
    .catch((err) => console.error('[AGENT-PROCESSES] record retention sweep failed:', (err as Error).message));
  sweepTimer = setInterval(sweep, SWEEP_MS);
  sweepTimer.unref();
  void sweep();
}

export function stopRecordRouting(): void {
  if (reofferTimer) clearInterval(reofferTimer);
  if (sweepTimer) clearInterval(sweepTimer);
  reofferTimer = sweepTimer = null;
  setLookbackTopicDeps(null);
}
