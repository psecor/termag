/**
 * The orchestrator's external-task worker, as leader work: `startLeaderWork`
 * starts it and `stopLeaderWork` stops it (backend/src/index.ts). It doesn't
 * start without an engine (OPERATON_URL), and it fetches only in tenants whose
 * owner has `agent-processes-enabled` on, so with the flag off everywhere it
 * idles and calls nothing.
 */
import { prisma } from '../../../db';
import { agentProcessesEnabled } from '../../agentProcessesFlag';
import type { FlagUser } from '../../featureFlags';
import { getEngine } from '../engine';
import { SHUTDOWN_WORKER_WAIT_MS, createWorker, defaultRegistry, type AgentStepsDep, type Worker } from './loop';
import type { LockedExternalTask, OperatonClient } from '../engine';
import { AGENT_FETCH_LOCK_MS } from '../attempts';
import { agentStepsService, startAgentStepHeartbeat, stopAgentStepHeartbeat } from '../steps';
import { agentProcessesService } from '../processesPrisma';
import { cachedTenants, enabledTenants } from './tenants';

export * from './failure';
export * from './loop';
export * from '../topics';

let worker: Worker | null = null;
/** A stop under way, so a later stop (shutdown after stopLeaderWork) waits for it too. */
let stopping: Promise<void> | null = null;

const LD_USER_SELECT = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

async function readTenants(): Promise<string[]> {
  // By each process's creator, whom its steps run as (T9-6), not the project's user.
  const rows = await prisma.agentProcess.findMany({ distinct: ['tenantId', 'createdById'], select: { tenantId: true, createdById: true } });
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: LD_USER_SELECT });
  const creators = new Map<string, FlagUser>(users.map((u) => [u.id, u]));
  return enabledTenants(
    rows.map((r) => ({ tenantId: r.tenantId, creatorId: r.createdById })),
    async (id) => creators.get(id) ?? null,
    (u) => agentProcessesEnabled(u),
  );
}

/**
 * The agent.* topics to ask for: the engine takes exact names only, so every topic with an unlocked step that has
 * retries left (the engine's distinct topic names, however many tasks there are), plus every one seen before, so a
 * step that becomes ready during the long-poll is still caught by it. The fetch itself is by tenant.
 */
export function agentTopicsOf(engine: Pick<OperatonClient, 'listExternalTaskTopicNames'>): (tenantIds: readonly string[]) => Promise<string[]> {
  const seen = new Set<string>();
  return async () => {
    const waiting = await engine.listExternalTaskTopicNames({ withUnlockedTasks: true, withRetriesLeft: true });
    for (const t of waiting) if (t.startsWith('agent.')) seen.add(t);
    return [...seen].sort();
  };
}

function agentDep(engine: OperatonClient): AgentStepsDep | undefined {
  const steps = agentStepsService();
  if (!steps) return undefined;
  return { topics: agentTopicsOf(engine), lockDurationMs: AGENT_FETCH_LOCK_MS, start: (task) => steps.startStep(task) };
}

/**
 * Whether a fetched deterministic step's process can run now. A tenant is fetched whole once any creator in it is on,
 * so a step of a process whose creator left or is off is handed back here, before the sweep suspends it. A step of an
 * engine key termag has no process for is not termag's to refuse.
 */
async function processRunnable(task: LockedExternalTask): Promise<boolean> {
  const p = await prisma.agentProcess.findFirst({ where: { engineKey: task.processDefinitionKey }, select: { id: true } });
  return !p || (await agentProcessesService.stepBlocker(p.id)) === null;
}

export function startAgentProcessWorker(): void {
  const engine = getEngine();
  if (!engine || worker) return;
  worker = createWorker({ engine, registry: defaultRegistry(), agent: agentDep(engine), tenants: cachedTenants(readTenants), runnable: processRunnable });
  worker.start();
  startAgentStepHeartbeat();
}

/**
 * Stops fetching: no new fetch starts, and the one in flight finishes and what it locked still becomes attempts and
 * runs (worker/loop.ts stop), so nothing is left locked to this process. `maxWaitMs` bounds the wait (a shutdown
 * has an exit budget). The heartbeat stops with it; the next leader's starts at once and takes over every live
 * attempt from the database (attempts.ts heartbeat), and its fetch adopts rather than restarts a step whose run
 * is alive.
 */
export async function stopAgentProcessWorker(maxWaitMs: number = SHUTDOWN_WORKER_WAIT_MS): Promise<void> {
  const w = worker;
  worker = null;
  if (w) {
    const p: Promise<void> = w.stop().finally(() => { if (stopping === p) stopping = null; });
    stopping = p;
  }
  const pending = stopping;
  if (pending) await Promise.race([pending, new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs).unref())]);
  // Not when a worker started during the wait: its heartbeat is the one running now.
  if (!worker) stopAgentStepHeartbeat();
}
