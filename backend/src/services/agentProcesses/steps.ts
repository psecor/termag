/**
 * The production wiring of agent steps (attempts.ts): Postgres, the
 * automation run path (backing.ts), the process's space for its roles, the
 * deployed definition for each element's `<documentation>`, and the heartbeat
 * as leader work beside the worker (worker/index.ts).
 *
 * The run-finished listener is every process's, not the leader's: a run ends
 * on whichever orchestrator holds its box's socket, and every engine call uses
 * the one worker id, so any of them may fail the step.
 */
import { agentProcessesEnabled } from '../agentProcessesFlag';
import { onRunFinished } from '../automations/runFinished';
import { spaceStore } from '../spaces/spacesRuntime';
import { prisma } from '../../db';
import { createModdle } from './checker/termagProperties';
import { getEngine, type OperatonClient } from './engine';
import { agentSteps, HEARTBEAT_MS, type AgentSteps, type StepEngine } from './attempts';
import { prismaAttemptStore } from './attemptsPrisma';
import { prismaRunPath } from './backing';
import { processDir } from './model';
import { agentProcessesService, prismaProcessSpaces } from './processesPrisma';
import { prismaProcessRoles } from './attemptsPrisma';

const DOC_CACHE_MAX = 100;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type El = any;

/** Every element's `<documentation>` in one definition's XML, by id. */
export async function documentationById(xml: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const { rootElement } = await createModdle().fromXML(xml);
  const walk = (el: El) => {
    if (!el || typeof el !== 'object') return;
    if (typeof el.id === 'string' && Array.isArray(el.documentation)) {
      const text = el.documentation.map((d: El) => (typeof d?.text === 'string' ? d.text : '')).filter(Boolean).join('\n\n');
      if (text) out.set(el.id, text);
    }
    for (const k of ['rootElements', 'flowElements']) for (const c of el[k] ?? []) walk(c);
  };
  walk(rootElement);
  return out;
}

/** A definition is immutable once deployed, so its documentation is read once per id. */
function documentationReader(engine: () => OperatonClient | null) {
  const cache = new Map<string, Promise<Map<string, string>>>();
  return async (definitionId: string, activityId: string): Promise<string | null> => {
    let docs = cache.get(definitionId);
    if (!docs) {
      const e = engine();
      if (!e) return null;
      docs = e.getProcessDefinitionXml({ id: definitionId }).then((xml) => (xml ? documentationById(xml) : new Map()));
      docs.catch(() => cache.delete(definitionId));
      cache.set(definitionId, docs);
      if (cache.size > DOC_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    }
    return (await docs).get(activityId) ?? null;
  };
}

async function enabledFor(userId: string, instanceId: string | null): Promise<boolean> {
  const user = await spaceStore.ldUser(userId);
  if (!user) return false;
  const box = instanceId ? await prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }) : null;
  return agentProcessesEnabled(user, box);
}

let service: AgentSteps | null = null;

/** The steps service, or null with no engine configured (then nothing about agent steps is on). */
export function agentStepsService(): AgentSteps | null {
  const engine = getEngine();
  if (!engine) return null;
  if (!service) {
    service = agentSteps({
      engine: engine as unknown as StepEngine,
      store: prismaAttemptStore,
      runs: prismaRunPath,
      roleText: async (p, role, definitionId) => (await prismaProcessRoles(p.id, definitionId))?.[role] ?? null,
      documentation: documentationReader(getEngine),
      processName: async (p) => `${(await prismaProcessSpaces.name(p.spaceId)) ?? p.spaceId}:${p.slug}`,
      enabled: enabledFor,
      // It runs as its creator (T9-6): one who left the project or lost the flag gets no run, and the process suspends.
      creatorUnavailable: (p) => agentProcessesService.stepBlocker(p.id),
    });
  }
  return service;
}

let listening = false;

/** Every process: a step's run that ended without `result` or `ask` fails its step at once. */
export function startAgentStepCompletion(): void {
  if (listening) return;
  listening = true;
  onRunFinished((_automationId, runId) => {
    const s = runId ? agentStepsService() : null;
    if (!s || !runId) return;
    void s.settleRun(runId).catch((err) => console.warn(`[AGENT-PROCESSES] settling run ${runId} failed: ${(err as Error).message}`));
  });
}

let timer: NodeJS.Timeout | null = null;
let beating = false;
let beats = 0;

/**
 * Leader work: renew live attempts' locks, start deferred runs, settle ended ones; every other beat, archive
 * ended instances' sessions, and on the beats between, suspend every process whose creator can't run it (T9-6:
 * left its project, or lost the flag), so a removal mid-run stops it within a minute even with no step fetched.
 */
export function startAgentStepHeartbeat(): void {
  if (timer || !agentStepsService()) return;
  const beat = () => {
    const s = agentStepsService();
    if (!s || beating) return;
    beating = true;
    // Every other beat, the sessions of instances that ended are archived (stopped and hidden).
    const sweep = beats++ % 2 === 0;
    void s.heartbeat()
      .catch((err) => console.warn(`[AGENT-PROCESSES] heartbeat failed: ${(err as Error).message}`))
      .then(() => (sweep ? s.archiveEnded() : null))
      .catch((err) => console.warn(`[AGENT-PROCESSES] archiving ended instances' sessions failed: ${(err as Error).message}`))
      .then(() => (sweep ? null : agentProcessesService.suspendUnrunnable()))
      .then((done) => { for (const d of done ?? []) console.log(`[AGENT-PROCESSES] process ${d.id} suspended: its creator can't run it (${d.problem})`); })
      .catch((err) => console.warn(`[AGENT-PROCESSES] suspending processes whose creator can't run them failed: ${(err as Error).message}`))
      .finally(() => { beating = false; });
  };
  // At once: a leader that just took over renews the old one's attempts before their locks lapse.
  beat();
  timer = setInterval(beat, HEARTBEAT_MS);
  timer.unref?.();
}

export function stopAgentStepHeartbeat(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
