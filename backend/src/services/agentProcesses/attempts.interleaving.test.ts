/**
 * Agent steps under random interleavings: a seeded generator drives
 * the steps service, the in-memory store and run path (attemptsTestkit.ts) and a model of the engine's external
 * tasks through random orders of what can happen to a step, some of them at once:
 *
 *   fetch (several tasks at once, a lapsed lock's task again; parallel steps of one session or of two), the agent's
 *   `result` and `ask` (a `set` landing beside the result, the write after the engine's answer failing, a leader
 *   stopping between its claim and the engine call), a turn's end (late, and retried), a run whose launch fails, a lock that lapses, an extendLock that fails, a slot that frees (a pending run starts), a box
 *   that goes, a person's retry or answer, an instance cancelled and its sessions archived, a leader restart, the
 *   heartbeat, and the clock.
 *
 * After every event, and once everything has drained, it checks:
 *
 *   one-live-run       at most one live run per attempt, and one live attempt per task;
 *   engine-once        a task is completed at most once; at the end, each attempt that completed or asked made exactly
 *                      one complete or needs_person call (for a task whose instance was cancelled, the
 *                      last ask may end lost: a complete the history keeps), no failure
 *                      call landed on a task without a failed attempt, and
 *                      a completed attempt keeps the variables its complete carried, which hold every `set` that
 *                      answered the agent OK;
 *   right-run          a turn's end finishes only its own run; a result or ask lands only on the attempt whose run sent it;
 *   no-start-after-end no run is made for a step whose task is gone, and no run starts once its attempt has ended;
 *   lease-cleared      an ended attempt has no lease token and no stored brief, and its run's brief no longer has the lease;
 *   drains             at the end no attempt is live, and every task is completed, gone, or in an incident;
 *   sessions           a keyed session never goes back to the workstream it replaced, and the instance's
 *                      termagSessions variable names every session that was replaced.
 *
 * A failure prints the seed and the events up to it. FUZZ_SEEDS=<n> runs more seeds; FUZZ_SEED=<n> runs one and prints
 * its events, with the service's log lines too under FUZZ_LOG=1, and the whole trace rather than its last 12 under FUZZ_FULL=1.
 */
import { describe, expect, it } from 'vitest';
import { OperatonError, toEngineVariables, type LockedExternalTask } from './engine';
import { AGENT_FETCH_LOCK_MS, AGENT_LOCK_MS, HEARTBEAT_MS, NO_RUN_LOST_MS, agentSteps, stepRunMayStart, type AgentSteps, type AttemptRow, type StepEngine } from './attempts';
import { fakeRunPath, memoryAttemptStore, toolArgs, type FakeRun } from './attemptsTestkit';
import { NEEDS_PERSON_ANSWER_VAR } from './worker/failure';
import { lockedTask } from './worker/testkit';
import { turnEnd as whoseTurn } from '../automations/turnOwners';

/** mulberry32: small, seeded, good enough to pick events. */
function prng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, chance: (p: number) => next() < p, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]): T | undefined => (xs.length ? xs[Math.floor(next() * xs.length)] : undefined) };
}

const ENDED = new Set(['completed', 'asked', 'failed', 'lost']);
const LIVE_RUN = new Set(['pending', 'running']);
const STEPS_PER_INSTANCE = 2;

interface ModelTask {
  id: string;
  pi: string;
  idx: number;
  activityId: string;
  sessionKey: string | null;
  state: 'open' | 'done' | 'incident' | 'deleted';
  incident: 'failure' | 'needs_person' | null;
  retries: number | null;
  lockedUntil: number;
  answer: Record<string, unknown> | null;
  completes: number;
  /** The variables its complete carried. */
  completedWith?: Record<string, unknown>;
  /** The last failure's errorDetails; the engine keeps them through a person's answer or retry. */
  errorDetails?: string;
  raises: number;
  failures: number;
}

/** One world: the engine's tasks, the store, the run path, the steps service, and what the checks look at. */
function world(seed: number) {
  const r = prng(seed);
  let clock = Date.parse('2026-12-09T10:00:00Z');
  const tasks = new Map<string, ModelTask>();
  const instances = new Map<string, { state: 'ACTIVE' | 'COMPLETED' | 'EXTERNALLY_TERMINATED'; key: string | null; fork: (string | null)[] | null }>();
  const trace: string[] = [];
  const violations = new Map<string, string>();
  const violate = (kind: string, detail: string) => { if (!violations.has(kind)) violations.set(kind, `${detail} (after: ${trace.slice(process.env.FUZZ_FULL ? 0 : -12).join(' → ')})`); };
  let flaky = 0; // the chance an engine call fails with a 500 before it does anything
  let ni = 0;

  const err500 = (op: string) => new OperatonError(`operaton ${op}: 500 down`, 500, 'RestException', op);
  const gone = (op: string, why: string) => new OperatonError(`operaton ${op}: ${why}`, why.includes('locked') ? 400 : 404, 'RestException', op);
  /** A call that needs the task's lock: Operaton has one worker id for every leader, so any live lock is ours. */
  const locked = (op: string, id: string): ModelTask => {
    if (flaky && r.chance(flaky)) throw err500(op);
    const t = tasks.get(id);
    if (!t || t.state === 'deleted' || t.state === 'done') throw gone(op, `External task ${id} does not exist`);
    if (t.state !== 'open' || t.lockedUntil <= clock) throw gone(op, `External task ${id} is not locked by worker termag-orchestrator`);
    return t;
  };
  // An instance is two steps in a row; some fork first into parallel steps (of one session, or of two) that join.
  const next = (t: ModelTask) => {
    if ([...tasks.values()].some((x) => x.pi === t.pi && x.idx === t.idx && x.state !== 'done')) return;
    if (t.idx + 1 < STEPS_PER_INSTANCE) addTask(t.pi, t.idx + 1);
    else instances.get(t.pi)!.state = 'COMPLETED';
  };

  const engine = {
    async extendExternalTaskLock(id: string, ms: number) { locked('extendLock', id).lockedUntil = clock + ms; },
    async completeExternalTask(id: string, input?: { variables?: Record<string, { value?: unknown }> }) { const t = locked('complete', id); t.state = 'done'; t.completes++; t.completedWith = Object.fromEntries(Object.entries(input?.variables ?? {}).map(([k, v]) => [k, v.value])); next(t); },
    async handleExternalTaskFailure(id: string, input: { retries: number; retryTimeout?: number; errorDetails?: string }) {
      const t = locked('failure', id);
      const needsPerson = (input.errorDetails ?? '').includes('"needs_person"');
      if (needsPerson) t.raises++; else t.failures++;
      t.errorDetails = input.errorDetails;
      t.retries = input.retries;
      t.lockedUntil = 0;
      if (input.retries === 0) { t.state = 'incident'; t.incident = needsPerson ? 'needs_person' : 'failure'; }
    },
    async externalTaskCompleted(id: string) {
      if (flaky && r.chance(flaky)) throw err500('externalTaskCompleted');
      return (tasks.get(id)?.completes ?? 0) > 0;
    },
    async getExternalTaskErrorDetails(id: string) {
      if (flaky && r.chance(flaky)) throw err500('getExternalTaskErrorDetails');
      const t = tasks.get(id);
      return t && (t.state === 'open' || t.state === 'incident') ? t.errorDetails ?? null : null;
    },
    async unlockExternalTask(id: string) { const t = tasks.get(id); if (t && t.state === 'open') t.lockedUntil = 0; },
    async getExternalTask(id: string) {
      if (flaky && r.chance(flaky)) throw err500('getExternalTask');
      const t = tasks.get(id);
      return t && (t.state === 'open' || t.state === 'incident') ? { id, retries: t.retries } : null;
    },
    async getProcessInstanceVariables(pi: string) { return { ...(vars.get(pi) ?? {}) }; },
    async setProcessInstanceVariable(pi: string, name: string, value: unknown) { await Promise.resolve(); vars.set(pi, { ...(vars.get(pi) ?? {}), [name]: value }); },
    async getActivityInstances() { return null; },
    async getHistoricProcessInstance(pi: string) { const i = instances.get(pi); return i ? { id: pi, state: i.state } : null; },
  } as unknown as StepEngine;

  const vars = new Map<string, Record<string, unknown>>();
  const addTask = (pi: string, idx: number) => {
    const i = instances.get(pi)!;
    const branches = idx === 0 && i.fork ? i.fork : [i.key];
    branches.forEach((key, b) => {
      const id = `task_${pi}_${idx}${branches.length > 1 ? 'abc'[b] : ''}`;
      tasks.set(id, { id, pi, idx, activityId: `step${idx}${branches.length > 1 ? 'abc'[b] : ''}`, sessionKey: key, state: 'open', incident: null, retries: null, lockedUntil: 0, answer: null, completes: 0, raises: 0, failures: 0 });
    });
  };
  const addInstance = () => {
    const pi = `pi_${++ni}`;
    const key = r.chance(0.6) ? 'main' : null;
    instances.set(pi, { state: 'ACTIVE', key, fork: r.chance(0.3) ? r.pick([['main', 'main'], ['main', 'main', 'main'], ['a', 'b']])! : null });
    addTask(pi, 0);
  };

  const mem = memoryAttemptStore({ now: () => clock });
  /** Per attempt, the sets whose answer told the agent they were saved. */
  const setsTaken = new Map<string, Record<string, unknown>>();
  // The DB write after a tool's engine call fails (the next one only), as a lost connection would.
  const faults = { finalWrite: false };
  const transition = mem.store.transition.bind(mem.store);
  mem.store.transition = async (id, from, lease, to, patch) => {
    if (faults.finalWrite && (to === 'completed' || to === 'asked')) { faults.finalWrite = false; throw new Error('db down after the engine answered'); }
    return transition(id, from, lease, to, patch);
  };
  mem.processes.set('p1', { id: 'p1', slug: 'x', spaceId: 's1', engineKey: 'ap_x', tenantId: 't_1', createdById: 'owner', identity: 'owner', suspendedAt: null });
  const fake = fakeRunPath();
  let boxes = 1;

  // ── The scheduler and the relay, as the steps service sees them ──────────────────────────────────────────────
  // A pending process run starts only if the scheduler's admit lets it (admit.ts stepOver).
  const startRun = async (run: FakeRun) => {
    if (run.state !== 'pending') return;
    if (!(await stepRunMayStart(mem.store, run.id))) { await fake.runs.interrupt(run.id, 'its step is over'); return; }
    const a = await mem.store.attemptByRun(run.id);
    if (a && ENDED.has(a.state)) violate('no-start-after-end', `run ${run.id} started for attempt ${a.id}, which is ${a.state}`);
    fake.start(run);
    turns.push({ turnId: `turn_${run.id}`, runId: run.id, workstreamId: run.workstreamId! });
  };
  const slotsFull = { now: false };
  // Work the run path set off without waiting (a kick, a run's end): the checks wait for it to settle first.
  const background = new Set<Promise<unknown>>();
  const later = (p: Promise<unknown>) => { const q = p.catch(() => {}).finally(() => background.delete(q)); background.add(q); };
  const settle = async () => { while (background.size) await Promise.allSettled([...background]); };
  fake.onKick = (run) => { if (!slotsFull.now) later(startRun(run)); };
  // The relay's turns: each run's brief turn, by id, and the run it began for (AutomationRun.turnId: a row, so it
  // outlives a restart). A turn's end goes to the workstream's running run, through complete.ts's decision of whose
  // turn it is.
  const turns: { turnId: string; runId: string; workstreamId: string }[] = [];
  const turnEnd = (turnId: string, state: string) => {
    const t = turns.find((x) => x.turnId === turnId)!;
    const current = [...fake.all.values()].find((x) => x.workstreamId === t.workstreamId && x.state === 'running');
    if (!current) return;
    if (whoseTurn(t.runId, current.id) !== 'finish') return;
    if (current.id !== t.runId) violate('right-run', `the end of turn ${turnId} (run ${t.runId}) finished run ${current.id}`);
    fake.end(current.id, state);
  };

  let steps: AgentSteps;
  const make = () => agentSteps({
    engine, store: mem.store, runs: fake.runs,
    roleText: async () => 'Role', documentation: async () => null, processName: async () => 'files:x', enabled: async () => true,
    now: () => new Date(clock), log: (line) => { if (process.env.FUZZ_LOG) trace.push(`  [${line}]`); }, retryBackoffMs: () => 0,
  });
  steps = make();
  fake.onEnd = (runId) => later(steps.settleRun(runId));

  // ── Events ────────────────────────────────────────────────────────────────────────────────────────────────
  const openTasks = () => [...tasks.values()].filter((t) => t.state === 'open' && t.lockedUntil <= clock && t.retries !== 0);
  const liveRuns = (state?: string) => [...fake.all.values()].filter((x) => (state ? x.state === state : LIVE_RUN.has(x.state)));
  const fetchTask = (t: ModelTask): LockedExternalTask => {
    t.lockedUntil = clock + AGENT_FETCH_LOCK_MS;
    return lockedTask({
      id: t.id, topicName: 'agent.echo', processDefinitionKey: 'ap_x', processInstanceId: t.pi, activityId: t.activityId, executionId: `exec_${t.id}`,
      retries: t.retries, variables: t.answer ? toEngineVariables({ [NEEDS_PERSON_ANSWER_VAR]: t.answer as never }) : {},
      extensionProperties: { 'termag.outcomes': 'fix,skip', ...(t.sessionKey ? { 'termag.sessionKey': t.sessionKey } : {}) },
    });
  };
  const caller = (run: FakeRun) => ({ userId: 'owner', boxId: run.instanceId });
  const agentCall = async (run: FakeRun, tool: 'result' | 'ask') => {
    let args: { attemptId: string; lease: string };
    try { args = toolArgs(run.brief); } catch { return; }
    const res = tool === 'result'
      ? await steps.result(caller(run), args.attemptId, args.lease, { outcome: r.pick(['fix', 'skip'])! })
      : await steps.ask(caller(run), args.attemptId, args.lease, { question: 'which?' });
    if (res.status === 200) {
      const a = await mem.store.attempt(args.attemptId);
      if (a?.automationRunId !== run.id) violate('right-run', `a ${tool} from run ${run.id} landed on attempt ${args.attemptId}, whose run is ${a?.automationRunId}`);
    }
  };

  type Event = [name: string, weight: number, run: () => Promise<void>];
  const events: Event[] = [
    ['instance', 2, async () => { if (instances.size < 6) addInstance(); }],
    ['fetch', 6, async () => {
      const batch = openTasks().filter(() => r.chance(0.7)).slice(0, 3);
      if (batch.length) trace.push(`fetch(${batch.map((t) => t.id).join(',')})`);
      await Promise.all(batch.map((t) => steps.startStep(fetchTask(t)).catch((err) => { trace.push(`startStep(${t.id}) threw ${(err as Error).message}`); })));
    }],
    ['result', 5, async () => { const run = r.pick(liveRuns('running')); if (run) { trace.push(`result(${run.id})`); await agentCall(run, 'result'); } }],
    ['ask', 2, async () => { const run = r.pick(liveRuns('running')); if (run) { trace.push(`ask(${run.id})`); await agentCall(run, 'ask'); } }],
    ['finalWriteFails', 2, async () => {
      // The engine takes the agent's result or ask, and the write after it fails.
      const run = r.pick(liveRuns('running'));
      if (!run) return;
      faults.finalWrite = true;
      const tool = r.chance(0.6) ? 'result' : 'ask';
      trace.push(`finalWriteFails(${tool}, ${run.id})`);
      await agentCall(run, tool).catch(() => {});
      faults.finalWrite = false;
    }],
    ['stopAfterClaim', 1, async () => {
      // A leader claims a result or an ask and stops before its engine call: only the claim is written.
      const run = r.pick(liveRuns('running'));
      if (!run) return;
      let args: { attemptId: string; lease: string };
      try { args = toolArgs(run.brief); } catch { return; }
      const a = mem.attempts.get(args.attemptId);
      if (!a || a.state !== 'running') return;
      const to = r.chance(0.5) ? 'completing' : 'asking';
      trace.push(`stopAfterClaim(${to}, ${run.id})`);
      await mem.store.transition(a.id, 'running', a.leaseToken, to, to === 'completing' ? { outcome: 'fix' } : {});
    }],
    ['set+result', 2, async () => {
      // A `set` and the `result` at once: the set may land between the result's read of the attempt and its claim.
      const run = r.pick(liveRuns('running'));
      if (!run) return;
      let args: { attemptId: string; lease: string };
      try { args = toolArgs(run.brief); } catch { return; }
      trace.push(`set+result(${run.id})`);
      const value = `https://x/${run.id}`;
      const setting = steps.set(caller(run), args.attemptId, args.lease, { name: 'prUrl', value }).then((res) => {
        // The agent was told its variable is saved: the step must complete with it, or not complete.
        if (res.status === 200) setsTaken.set(args.attemptId, { ...(setsTaken.get(args.attemptId) ?? {}), prUrl: value });
      });
      // The result starts a few microtasks behind, so the set lands before its read, between its read and its claim, or after.
      const ticks = r.int(8);
      const resulting = (async () => { for (let i = 0; i < ticks; i++) await Promise.resolve(); return agentCall(run, 'result'); })();
      await Promise.allSettled([setting, resulting]);
    }],
    ['result+turnEnd', 2, async () => {
      // The agent's result and its turn's end at once (the turn ends as the tool returns).
      const run = r.pick(liveRuns('running'));
      if (run) { trace.push(`result+turnEnd(${run.id})`); await Promise.allSettled([agentCall(run, 'result'), Promise.resolve().then(() => turnEnd(`turn_${run.id}`, 'done'))]); }
    }],
    ['turnEnd', 5, async () => {
      const t = r.chance(0.7) ? turns.find((x) => fake.all.get(x.runId)?.state === 'running') : r.pick(turns);
      if (t) { trace.push(`turnEnd(${t.turnId})`); turnEnd(t.turnId, r.pick(['done', 'done', 'failed'])!); }
    }],
    ['lockLapse', 2, async () => { const t = r.pick([...tasks.values()].filter((x) => x.state === 'open' && x.lockedUntil > clock)); if (t) { trace.push(`lapse(${t.id})`); t.lockedUntil = clock; } }],
    ['flaky', 2, async () => { flaky = flaky ? 0 : 0.3; trace.push(`flaky(${flaky})`); }],
    ['slotsFull', 2, async () => { slotsFull.now = !slotsFull.now; trace.push(`slotsFull(${slotsFull.now})`); }],
    ['launchFails', 1, async () => { const run = r.pick(liveRuns('pending')); if (run) { trace.push(`launchFails(${run.id})`); fake.end(run.id, 'failed'); } }],
    ['slotFreed', 3, async () => { const run = r.pick(liveRuns('pending')); if (run) { trace.push(`slotFreed(${run.id})`); await startRun(run); } }],
    ['boxGone', 1, async () => {
      const box = fake.place.instanceId;
      trace.push(`boxGone(${box})`);
      for (const w of fake.workstreams.values()) if (w.instanceId === box) w.gone = 'box_gone';
      fake.place = { projectId: `proj_${++boxes}`, instanceId: `box_${boxes}` };
      for (const run of liveRuns('running')) if (run.instanceId === box) fake.end(run.id, 'failed');
    }],
    ['retry', 1, async () => {
      const t = r.pick([...tasks.values()].filter((x) => x.state === 'incident' && x.incident === 'failure'));
      if (t) { trace.push(`retry(${t.id})`); Object.assign(t, { state: 'open', incident: null, retries: 1 }); }
    }],
    ['answer', 2, async () => {
      const t = r.pick([...tasks.values()].filter((x) => x.state === 'incident' && x.incident === 'needs_person'));
      if (t) {
        trace.push(`answer(${t.id})`);
        Object.assign(t, { state: 'open', incident: null, retries: 1, answer: { answer: 'fix', question: 'which?', incidentId: `inc_${t.id}`, taskId: t.id, answeredBy: 'owner', answeredAt: new Date(clock).toISOString() } });
      }
    }],
    ['cancel', 1, async () => {
      const pi = r.pick([...instances.entries()].filter(([, i]) => i.state === 'ACTIVE').map(([k]) => k));
      if (!pi) return;
      trace.push(`cancel(${pi})`);
      instances.get(pi)!.state = 'EXTERNALLY_TERMINATED';
      for (const t of tasks.values()) if (t.pi === pi && t.state !== 'done') t.state = 'deleted';
    }],
    ['archive', 2, async () => { trace.push('archive'); await steps.archiveEnded().catch(() => {}); }],
    ['restart', 1, async () => {
      // A new leader, and a new orchestrator process for the relay: nothing in memory survives.
      trace.push('restart');
      steps = make();
    }],
    ['heartbeat', 5, async () => { trace.push('heartbeat'); await steps.heartbeat(); }],
    ['heartbeat+result', 2, async () => {
      const run = r.pick(liveRuns('running'));
      trace.push(`heartbeat+result(${run?.id ?? '-'})`);
      await Promise.allSettled([steps.heartbeat(), run ? agentCall(run, 'result') : Promise.resolve()]);
    }],
    ['clock', 3, async () => { clock += r.pick([HEARTBEAT_MS, AGENT_FETCH_LOCK_MS, NO_RUN_LOST_MS + 1, AGENT_LOCK_MS + 1])!; trace.push('clock'); }],
  ];
  const total = events.reduce((s, e) => s + e[1], 0);
  const pickEvent = () => {
    let x = r.next() * total;
    for (const e of events) { x -= e[1]; if (x < 0) return e; }
    return events[0];
  };

  // ── Invariants ────────────────────────────────────────────────────────────────────────────────────────────
  const runsOf = (a: AttemptRow) => [...fake.all.values()].filter((x) => x.brief.includes(`--attempt ${a.id} `));
  const leaseIn = (brief: string) => /--lease (\S+)/.exec(brief)?.[1];
  // Runs made, with the task state at the moment they were made (no-start-after-end).
  const createRun = fake.runs.createRun.bind(fake.runs);
  fake.runs.createRun = async (input) => {
    const m = /--attempt (\S+) /.exec(input.brief);
    const a = m ? await mem.store.attempt(m[1]) : null;
    const t = a ? tasks.get(a.externalTaskId) : null;
    if (t && (t.state === 'deleted' || t.state === 'done')) violate('no-start-after-end', `a run was made for attempt ${a!.id}, whose task is ${t.state}`);
    return createRun(input);
  };

  const check = async () => {
    await settle();
    const all = [...mem.attempts.values()];
    const liveByTask = new Map<string, number>();
    for (const a of all) {
      if (!ENDED.has(a.state)) liveByTask.set(a.externalTaskId, (liveByTask.get(a.externalTaskId) ?? 0) + 1);
      const live = runsOf(a).filter((x) => LIVE_RUN.has(x.state));
      if (live.length > 1) violate('one-live-run', `attempt ${a.id} has ${live.length} live runs`);
      if (ENDED.has(a.state)) {
        if (a.leaseToken) violate('lease-cleared', `attempt ${a.id} is ${a.state} and still has its lease token`);
        if (a.additions.brief) violate('lease-cleared', `attempt ${a.id} is ${a.state} and still stores its brief`);
        for (const x of runsOf(a)) {
          const lease = leaseIn(x.brief);
          if (lease && lease !== '(ended)') violate('lease-cleared', `attempt ${a.id} is ${a.state} and its run ${x.id} (${x.state}, ${x.interrupted ?? 'not interrupted'}; its run is ${a.automationRunId}) still has the lease in its brief`);
        }
      }
    }
    for (const [t, n] of liveByTask) if (n > 1) violate('one-live-run', `task ${t} has ${n} live attempts`);
    for (const x of mem.sessions.values()) {
      if (x.workstreamId && x.workstreamId === x.replacedWorkstreamId) violate('sessions-rewind', `session ${x.sessionKey} of ${x.processInstanceId} went back to the workstream it replaced, ${x.workstreamId}`);
    }
    for (const t of tasks.values()) if (t.completes > 1) violate('engine-once', `task ${t.id} completed ${t.completes} times`);
  };

  const finalCheck = async () => {
    for (const [id, taken] of setsTaken) {
      const a = mem.attempts.get(id);
      const t = a && tasks.get(a.externalTaskId);
      if (a?.state !== 'completed' || !t?.completedWith) continue;
      for (const [k, v] of Object.entries(taken)) if (t.completedWith[k] !== v) violate('engine-once', `attempt ${id} took set ${k}=${String(v)}, and its task completed with ${JSON.stringify(t.completedWith)}`);
    }
    const all = [...mem.attempts.values()];
    for (const t of tasks.values()) {
      const of = all.filter((a) => a.externalTaskId === t.id);
      const completed = of.filter((a) => a.state === 'completed').length;
      const asked = of.filter((a) => a.state === 'asked').length;
      const failed = of.filter((a) => a.state === 'failed').length;
      if (t.completes !== completed) violate('engine-once', `task ${t.id}: ${t.completes} complete calls, ${completed} completed attempts`);
      if (t.state === 'deleted') {
        // Its instance was cancelled: the engine no longer has the task, so it can't say whether it took a claimed
        // ask, and that last ask may end lost.
        if (asked > t.raises || t.raises > asked + 1) violate('engine-once', `cancelled task ${t.id}: ${t.raises} needs_person calls, ${asked} asked attempts`);
      } else if (t.raises !== asked) violate('engine-once', `task ${t.id}: ${t.raises} needs_person calls, ${asked} asked attempts`);
      if (t.failures > failed) violate('engine-once', `task ${t.id}: ${t.failures} failure calls, ${failed} failed attempts`);
      const done = of.find((a) => a.state === 'completed');
      if (done && t.completedWith) {
        const kept = JSON.stringify({ ...(done.additions.sets ?? {}), outcome: done.outcome });
        const sent = JSON.stringify(t.completedWith);
        if (JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(kept)).sort())) !== JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(sent)).sort()))) violate('engine-once', `task ${t.id} completed with ${sent}, and its attempt keeps ${kept}`);
      }
      if (t.state === 'open') violate('drains', `task ${t.id} is still open (locked until ${t.lockedUntil - clock}ms from now) with attempts ${of.map((a) => `${a.state} (${a.additions.ended ?? ''})`).join(', ')}; retries ${t.retries}, ${t.failures} failure calls`);
    }
    for (const a of all) if (!ENDED.has(a.state)) violate('drains', `attempt ${a.id} is still ${a.state}`);
    for (const x of mem.sessions.values()) {
      if (!x.replacements) continue;
      const noted = (vars.get(x.processInstanceId)?.termagSessions as { value?: string } | undefined)?.value ?? '';
      if (!noted.includes(`"${x.sessionKey}"`)) violate('sessions-noted', `session ${x.sessionKey} of ${x.processInstanceId} was replaced, and termagSessions doesn't say so: ${noted || '(none)'}`);
    }
  };

  /** No more chaos: let every step finish (results, answers, turn-ends, heartbeats, fetches) and see what is left. */
  const drain = async () => {
    flaky = 0;
    slotsFull.now = false;
    for (let round = 0; round < 60; round++) {
      for (const run of liveRuns('pending')) await startRun(run);
      for (const run of liveRuns('running')) { await agentCall(run, 'result'); turnEnd(`turn_${run.id}`, 'done'); }
      for (const t of tasks.values()) if (t.state === 'incident' && t.incident === 'needs_person') Object.assign(t, { state: 'open', incident: null, retries: 1, answer: { answer: 'fix', question: 'which?', incidentId: `inc_${t.id}`, taskId: t.id, answeredBy: 'owner', answeredAt: '' } });
      clock += HEARTBEAT_MS;
      await steps.heartbeat();
      await Promise.all(openTasks().map((t) => steps.startStep(fetchTask(t)).catch((err) => { trace.push(`startStep(${t.id}) threw ${(err as Error).message}`); })));
      await check();
      if (round > 5 && !liveRuns().length && [...tasks.values()].every((t) => t.state !== 'open') && [...mem.attempts.values()].every((a) => ENDED.has(a.state))) break;
    }
    await steps.archiveEnded();
    await finalCheck();
  };

  return {
    violations, trace,
    async run(n: number) {
      addInstance();
      for (let i = 0; i < n; i++) {
        const e = pickEvent();
        try { await e[2](); } catch (err) { trace.push(`${e[0]} threw ${(err as Error).message}`); }
        await check();
      }
      await drain();
    },
  };
}

describe('agent steps under random interleavings', () => {
  const seeds = Number(process.env.FUZZ_SEEDS ?? 300);
  it(`keeps its invariants over ${seeds} seeded runs`, async () => {
    const found = new Map<string, { seed: number; detail: string }>();
    const only = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : null;
    for (let seed = only ?? 1; seed <= (only ?? seeds); seed++) {
      const w = world(seed);
      await w.run(120);
      if (only) console.log(w.trace.join('\n'));
      for (const [kind, detail] of w.violations) if (!found.has(kind)) found.set(kind, { seed, detail });
    }
    const report = [...found].map(([kind, { seed, detail }]) => `${kind} (seed ${seed}): ${detail}`);
    expect(report).toEqual([]);
  }, 120_000);
});
