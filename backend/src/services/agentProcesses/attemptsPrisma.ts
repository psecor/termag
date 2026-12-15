/**
 * Postgres for agent steps (attempts.ts): AgentProcessAttempt,
 * AgentProcessSession and the instance's records.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { ENDED_STATES, type AttemptAdditions, type AttemptRow, type AttemptState, type AttemptStore, type SessionRow, type StepProcess } from './attempts';
import { createHash } from 'node:crypto';

const BRIEF_RECORD_SELECT = { id: true, kind: true, direction: true, producer: true, trust: true, keys: true, summary: true, payload: true, receivedAt: true } as const;

const PROCESS_SELECT = { id: true, slug: true, spaceId: true, engineKey: true, tenantId: true, createdById: true, identity: true, suspendedAt: true } as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function attemptRow(r: any): AttemptRow {
  return { ...r, state: r.state as AttemptState, additions: (r.additions ?? {}) as AttemptAdditions };
}

/** Open attempts read per page (openAttempts). */
export const OPEN_PAGE = 500;

const isP2002 = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** The key an attempt's output records carry, so the instance's records include them. */
export const instanceKey = (processInstanceId: string) => `instance:${processInstanceId}`;

async function projectOfProcess(processId: string): Promise<string | null> {
  return (await prisma.agentProcess.findUnique({ where: { id: processId }, select: { userProjectId: true } }))?.userProjectId ?? null;
}

/**
 * The role files the deployed version behind an engine definition was proposed with ({ role: text }), or null when
 * that version holds none (a role's text comes only from an approved version, never from what the space holds now).
 */
export async function prismaProcessRoles(processId: string, definitionId: string): Promise<Record<string, string> | null> {
  const v = await prisma.agentProcessVersion.findFirst({ where: { processId, engineDefinitionId: definitionId }, select: { roles: true } });
  return (v?.roles ?? null) as Record<string, string> | null;
}

/** The most attempts with a reason that `whyCandidates` reads: an instance has a handful of steps. */
const WHY_CANDIDATE_ROWS = 100;

export const prismaAttemptStore: AttemptStore = {
  async processByEngineKey(engineKey) {
    return prisma.agentProcess.findUnique({ where: { engineKey }, select: PROCESS_SELECT }) as Promise<StepProcess | null>;
  },
  async process(id) {
    return prisma.agentProcess.findUnique({ where: { id }, select: PROCESS_SELECT }) as Promise<StepProcess | null>;
  },
  async attempt(id) {
    const r = await prisma.agentProcessAttempt.findUnique({ where: { id } });
    return r ? attemptRow(r) : null;
  },
  async attemptByRun(runId) {
    const r = await prisma.agentProcessAttempt.findUnique({ where: { automationRunId: runId } });
    return r ? attemptRow(r) : null;
  },
  async attemptsOfTask(externalTaskId) {
    return (await prisma.agentProcessAttempt.findMany({ where: { externalTaskId }, orderBy: { startedAt: 'asc' } })).map(attemptRow);
  },
  async openAttempts() {
    // Every one, a page at a time: the heartbeat renews them all, so none past the first page waits for older ones to end.
    // Each page starts after the last row's (startedAt, id) rather than at a cursor row, so a row that ends or is
    // removed between two pages doesn't end the listing.
    const out: AttemptRow[] = [];
    let after: { startedAt: Date; id: string } | undefined;
    for (;;) {
      const page = await prisma.agentProcessAttempt.findMany({
        where: {
          state: { notIn: [...ENDED_STATES] },
          ...(after ? { OR: [{ startedAt: { gt: after.startedAt } }, { startedAt: after.startedAt, id: { gt: after.id } }] } : {}),
        },
        orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], take: OPEN_PAGE,
      });
      out.push(...page.map(attemptRow));
      if (page.length < OPEN_PAGE) return out;
      const last = page[page.length - 1]!;
      after = { startedAt: last.startedAt, id: last.id };
    }
  },
  async createAttempt(a) {
    const r = await prisma.agentProcessAttempt.create({
      data: {
        processId: a.processId, processInstanceId: a.processInstanceId, businessKey: a.businessKey, externalTaskId: a.externalTaskId,
        activityId: a.activityId, topic: a.topic, role: a.role, roleVersion: 1, model: 'default', effort: 'default',
        sessionKey: a.sessionKey, sessionId: a.sessionId, leaseToken: a.leaseToken, lockUntil: a.lockUntil, state: 'starting',
        additions: a.additions as unknown as Prisma.InputJsonValue,
      },
    });
    return attemptRow(r);
  },
  async transition(id, from, lease, to, patch) {
    const { additions, ...rest } = patch;
    const r = await prisma.agentProcessAttempt.updateMany({
      where: { id, state: from, leaseToken: lease },
      data: { ...rest, ...(to ? { state: to } : {}), ...(additions !== undefined ? { additions: JSON.parse(JSON.stringify(additions)) as Prisma.InputJsonValue } : {}) },
    });
    return r.count > 0;
  },
  async noteLedgerAttempt(id, agentAttemptId) {
    await prisma.agentProcessAttempt.updateMany({ where: { id, agentAttemptId: null }, data: { agentAttemptId } });
  },
  async addSet(id, name, value, fits) {
    return prisma.$transaction(async (tx) => {
      // The row lock holds a parallel set's read until this one commits, so each merges with the other's write.
      const [row] = await tx.$queryRaw<{ state: string; additions: AttemptAdditions | null }[]>`SELECT state, additions FROM agent_process_attempts WHERE id = ${id} FOR UPDATE`;
      if (!row || row.state !== 'running') return 'over' as const;
      const additions = row.additions ?? ({} as AttemptAdditions);
      const sets = { ...(additions.sets ?? {}), [name]: value };
      if (!fits(sets)) return 'too_much' as const;
      await tx.agentProcessAttempt.update({ where: { id }, data: { additions: JSON.parse(JSON.stringify({ ...additions, sets })) as Prisma.InputJsonValue } });
      return 'set' as const;
    });
  },
  async session(processInstanceId, key) {
    return prisma.agentProcessSession.findUnique({ where: { processInstanceId_sessionKey: { processInstanceId, sessionKey: key } } }) as Promise<SessionRow | null>;
  },
  async createSession(s) {
    try {
      return await prisma.agentProcessSession.create({ data: s }) as SessionRow;
    } catch (err) {
      if (!isP2002(err)) throw err;
      return await prisma.agentProcessSession.findUniqueOrThrow({ where: { processInstanceId_sessionKey: { processInstanceId: s.processInstanceId, sessionKey: s.sessionKey } } }) as SessionRow;
    }
  },
  async updateSession(id, patch) {
    return prisma.agentProcessSession.update({ where: { id }, data: patch }) as Promise<SessionRow>;
  },
  async whyCandidates(processInstanceId) {
    const select = { activityId: true, role: true, outcome: true, why: true, resultAt: true, externalTaskId: true, state: true } as const;
    // One read, so a claim's `completed` write can't land between two and leave it out of both: the newest
    // completed reason first (the rows are newest first) and every claimed one among them.
    const rows = await prisma.agentProcessAttempt.findMany({
      where: { processInstanceId, state: { in: ['completed', 'completing'] }, why: { not: null } },
      orderBy: [{ resultAt: { sort: 'desc', nulls: 'last' } }, { startedAt: 'desc' }],
      take: WHY_CANDIDATE_ROWS,
      select,
    });
    const done = rows.find((r) => r.state === 'completed');
    return rows.filter((r) => r.state === 'completing' || r === done).map((r) => ({ ...r, why: r.why!, state: r.state as 'completing' | 'completed' }));
  },
  async attemptsOfSession(sessionId) {
    return (await prisma.agentProcessAttempt.findMany({ where: { sessionId }, orderBy: { startedAt: 'asc' } })).map(attemptRow);
  },
  // Records belong to the process's project: an instance's own are the ones delivered to it (whichever process they
  // came in through) and the links its steps wrote.
  async recordsOf(processId, processInstanceId, limit, received = []) {
    const userProjectId = await projectOfProcess(processId);
    if (!userProjectId) return [];
    const rows = await prisma.agentProcessRecord.findMany({
      where: { userProjectId, OR: [{ deliveries: { some: { processInstanceId } } }, { keys: { has: instanceKey(processInstanceId) } }] },
      orderBy: { receivedAt: 'desc' }, take: limit,
      select: BRIEF_RECORD_SELECT,
    });
    // The ones that just reached it are always in, however many newer ones it has.
    const missing = received.filter((id) => !rows.some((r) => r.id === id));
    if (missing.length) rows.push(...await prisma.agentProcessRecord.findMany({ where: { userProjectId, id: { in: missing } }, select: BRIEF_RECORD_SELECT }));
    return rows.sort((x, y) => x.receivedAt.getTime() - y.receivedAt.getTime());
  },
  async relatedRecords(processId, keys, since, limit, not) {
    const userProjectId = await projectOfProcess(processId);
    if (!userProjectId || !keys.length) return [];
    return prisma.agentProcessRecord.findMany({
      where: {
        userProjectId, receivedAt: { gte: since }, keys: { hasSome: keys },
        NOT: [{ deliveries: { some: { processInstanceId: not.processInstanceId } } }, { keys: { has: instanceKey(not.processInstanceId) } }, { id: { in: not.ids } }],
      },
      orderBy: { receivedAt: 'desc' }, take: limit, select: BRIEF_RECORD_SELECT,
    });
  },
  async addOutputRecord(r) {
    const dedupeKey = `link:${r.attemptId}:${createHash('sha256').update(r.url).digest('hex').slice(0, 32)}`;
    const userProjectId = await projectOfProcess(r.processId);
    if (!userProjectId) throw new Error(`no process ${r.processId}`);
    try {
      const row = await prisma.agentProcessRecord.create({
        data: {
          userProjectId, processId: r.processId, kind: 'link', direction: 'out', producer: `attempt:${r.attemptId}`, trust: 'agent',
          keys: [instanceKey(r.processInstanceId), r.url], entities: [], payload: { url: r.url }, summary: r.summary, dedupeKey,
        },
        select: { id: true },
      });
      return { id: row.id, created: true };
    } catch (err) {
      if (!isP2002(err)) throw err;
      const row = await prisma.agentProcessRecord.findUniqueOrThrow({ where: { userProjectId_dedupeKey: { userProjectId, dedupeKey } }, select: { id: true } });
      return { id: row.id, created: false };
    }
  },
  async instancesToArchive(limit, after) {
    const rows = await prisma.agentProcessAttempt.groupBy({
      by: ['processInstanceId'], where: { sessionArchivedAt: null, ...(after ? { processInstanceId: { gt: after } } : {}) },
      orderBy: { processInstanceId: 'asc' }, take: limit,
    });
    return rows.map((r) => r.processInstanceId);
  },
  async instanceSessions(processInstanceId) {
    const [attempts, sessions] = await Promise.all([
      prisma.agentProcessAttempt.findMany({ where: { processInstanceId, automationRunId: { not: null } }, select: { automationRunId: true } }),
      prisma.agentProcessSession.findMany({ where: { processInstanceId, workstreamId: { not: null } }, select: { workstreamId: true } }),
    ]);
    return { runIds: attempts.map((a) => a.automationRunId!), workstreamIds: sessions.map((x) => x.workstreamId!) };
  },
  async markInstanceArchived(processInstanceId, at) {
    await prisma.agentProcessAttempt.updateMany({ where: { processInstanceId, sessionArchivedAt: null }, data: { sessionArchivedAt: at } });
  },
};
