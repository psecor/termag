/**
 * The external-task worker: leader
 * work that long-polls the engine's fetchAndLock for the registered topics,
 * in the tenants whose owner has `agent-processes-enabled` on, and runs each
 * locked step inline.
 *
 * - One worker id, `termag-orchestrator` (engine/client.ts), for every
 *   process. Two processes running this loop (a takeover's overlap) can't run
 *   one step twice: the engine's lock is what stops them, not the id.
 * - The registry's topics run inline. `agent.*` steps are fetched only when
 *   `agent` is given (Q7): each is handed to the agent steps' start
 *   (../attempts.ts), which turns it into a run on the box and returns; the
 *   step completes later, from the agent's `termag process result`.
 * - A step's code returns → `complete`; throws → `failTask` (retries with
 *   backoff, then an incident), or `raiseNeedsPerson` for a `NeedsPerson`.
 * - No tenant on: it idles. The engine unreachable (`OperatonError.status`
 *   0) or any other error: it backs off, 1 s doubling to 60 s.
 */
import { rootSpan } from '../../tracing/spans';
import {
  OperatonError, isSuspendedRefusal, fromEngineVariables, toEngineVariables,
  type LockedExternalTask, type OperatonClient, type PlainValue,
} from '../engine';
import { CHECK_TOPICS } from './check';
import {
  DEFAULT_RETRIES, NEEDS_PERSON_ANSWER_VAR, NeedsPerson, TaskFailure, failTask, raiseNeedsPerson, readNeedsPersonAnswer,
} from './failure';
import { normalizeNeedsPerson } from '../incidents';
import { OP_TOPICS } from './op';
import { lookbackTopic } from '../lookback';
import { TopicRegistry, topicFamily, type TopicHandler } from '../topics';
import { readTermagFromExtensionProperties } from '../checker/termagProperties';
import type { FetchTopic } from '../engine';
import { INSTANCE_RECORD_VARS } from '../records';

export const FETCH_MAX_TASKS = 10;
/**
 * The long-poll: the engine holds a fetch this long when nothing is ready.
 * Short, because closing the connection doesn't cancel the engine's poll: a
 * shutdown waits this long for the poll in flight, so that a step it locks is
 * handled, and the wait has to fit the process's exit budget
 * (SHUTDOWN_WORKER_WAIT_MS).
 */
export const FETCH_ASYNC_RESPONSE_MS = 3_000;
/** How long a step whose process can't run now stays locked, before the engine offers it again. */
export const HELD_BACK_LOCK_MS = 30_000;
/** The longest a shutdown waits for the worker, inside index.ts's 5 s forced exit. */
export const SHUTDOWN_WORKER_WAIT_MS = 4_000;
/** How long to wait before asking again when no tenant has the flag on. */
export const IDLE_MS = 15_000;
export const ERROR_BACKOFF_FIRST_MS = 1_000;
export const ERROR_BACKOFF_MAX_MS = 60_000;

/** op.noop, op.log, op.set-vars and check.always. */
export function defaultRegistry(): TopicRegistry {
  return new TopicRegistry([...OP_TOPICS, lookbackTopic(), ...CHECK_TOPICS]);
}

/** Agent steps (../attempts.ts, ../steps.ts): which agent.* topics to ask for, and what to do with one. */
export interface AgentStepsDep {
  /** The agent.* topics waiting in these tenants (and ones seen before). */
  topics(tenantIds: readonly string[]): Promise<string[]>;
  /** The fetch's lock: short, renewed once the attempt's run is made. */
  lockDurationMs: number;
  /** Turn the locked task into an attempt and a run; returns once it is started (or adopted). */
  start(task: LockedExternalTask): Promise<void>;
}

export interface WorkerDeps {
  engine: OperatonClient;
  registry: TopicRegistry;
  /** Agent steps; without it no agent.* topic is fetched. */
  agent?: AgentStepsDep;
  /** The tenants (UserProject ids) to fetch in: those with a process whose creator has the flag on. */
  tenants: () => Promise<readonly string[]>;
  /**
   * Whether a fetched deterministic step's process can run now (its creator is on and a member); a step it says no
   * to goes back to the engine unrun. A tenant is fetched whole, so another creator's process can be in it.
   */
  runnable?: (task: LockedExternalTask) => Promise<boolean>;
  log?: (line: string) => void;
  maxTasks?: number;
  asyncResponseTimeoutMs?: number;
  idleMs?: number;
  /** A step's retry wait after its n-th failure (default 30 s → 30 min). */
  retryBackoffMs?: (failure: number) => number;
  /** Waits; resolves early when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface Worker {
  start(): void;
  /**
   * Stops after the fetch in flight: it lets the long-poll return (at most
   * `asyncResponseTimeoutMs`) and runs what it locked. Aborting it instead
   * (`abort`) is faster but leaves the engine holding the request until its
   * timeout: a step that becomes ready meanwhile is locked for a worker that
   * is gone, and waits out its lock (DEFAULT_LOCK_MS) before anyone runs it.
   */
  stop(opts?: { abort?: boolean }): Promise<void>;
  /** One fetch and its steps; the number of steps it locked. For tests and the loop. */
  tick(signal: AbortSignal): Promise<number>;
  running(): boolean;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const t = setTimeout(done, ms);
    t.unref?.();
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
}

export function createWorker(deps: WorkerDeps): Worker {
  const log = deps.log ?? ((line: string) => console.log(`[AGENT-PROCESSES] ${line}`));
  const sleep = deps.sleep ?? abortableSleep;
  let controller: AbortController | null = null;
  let stopping: { stopped: boolean } | null = null;
  let loop: Promise<void> | null = null;
  let restartAfter = false;

  async function runStep(handler: TopicHandler, task: LockedExternalTask): Promise<void> {
    const variables = fromEngineVariables(task.variables ?? {});
    // The answer is for the task it was given to: a variable that outlives its step is no answer for the next one.
    const given = readNeedsPersonAnswer(variables[NEEDS_PERSON_ANSWER_VAR]);
    const answer = given && given.taskId === task.id ? given : null;
    delete variables[NEEDS_PERSON_ANSWER_VAR];
    const step = `${task.topicName} ${task.processInstanceId}/${task.activityId} (task ${task.id})`;
    let result: Awaited<ReturnType<TopicHandler['run']>>;
    try {
      // termag.* settings through the checker's reader (Q3); op.* reads its own few plain properties as well.
      const termag = readTermagFromExtensionProperties(task.topicName, task.extensionProperties);
      result = await handler.run({ task, variables, properties: task.extensionProperties ?? {}, termag, answer, log });
    } catch (err) {
      let invalid: string | null = null;
      if (err instanceof NeedsPerson) {
        try { normalizeNeedsPerson(err.details); } catch (bad) { invalid = (bad as Error).message; }
        if (invalid === null) {
          await raiseNeedsPerson(deps.engine, task, err.details);
          log(`${step}: needs a person`);
          return;
        }
      }
      // A needs-person with no question is the step's bug: no retry fixes it.
      const failure = invalid !== null ? { message: invalid, retryable: false }
        : err instanceof TaskFailure
        ? { message: err.message, retryable: err.retryable, detail: err.detail }
        : { message: (err as Error)?.message ?? String(err), detail: (err as Error)?.stack };
      const left = await failTask(deps.engine, task, failure, { retries: handler.retries ?? DEFAULT_RETRIES, backoffMs: deps.retryBackoffMs });
      log(`${step}: failed (${left} retries left): ${failure.message}`);
      return;
    }
    await deps.engine.completeExternalTask(task.id, {
      variables: toEngineVariables((result?.variables ?? {}) as Record<string, PlainValue>),
      localVariables: toEngineVariables((result?.localVariables ?? {}) as Record<string, PlainValue>),
    });
  }

  async function handleAgent(task: LockedExternalTask): Promise<void> {
    try {
      await deps.agent!.start(task);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      log(`${task.topicName} ${task.processInstanceId}/${task.activityId} (task ${task.id}): could not start: ${message}`);
      await failTask(deps.engine, task, { message: `could not start the agent step: ${message}`, detail: (err as Error)?.stack }, { backoffMs: deps.retryBackoffMs })
        .catch((e) => log(`${task.topicName} task ${task.id}: ${(e as Error).message}`));
    }
  }

  /**
   * A step that doesn't run now stays locked for HELD_BACK_LOCK_MS rather than going back at once: the engine would
   * offer it to the very next fetch, and steps of a process that can't run would fill every fetch while other
   * tenants' wait. It is fetched again when the lock lapses, by which time the process runs or is suspended. When
   * the engine refuses the lock (it has suspended the process: 400 "is suspended"), the step is unlocked instead: the
   * engine doesn't hand out a suspended step, and hands it out at once on resume rather than once its lock lapses.
   */
  async function holdBack(task: LockedExternalTask, why: string): Promise<void> {
    log(`holding ${task.topicName} task ${task.id} back for ${HELD_BACK_LOCK_MS / 1000} s: ${why}`);
    try {
      await deps.engine.extendExternalTaskLock(task.id, HELD_BACK_LOCK_MS);
    } catch (err) {
      // Any other failure leaves the step locked: its lock lapses by itself, and unlocking on a transient error would
      // hand it to the next fetch, or release a lock a later fetch took.
      if (isSuspendedRefusal(err)) await deps.engine.unlockExternalTask(task.id).catch(() => {});
    }
  }

  /** What became of a fetched step: `unknown` when whether its process can run couldn't be told. */
  type Handled = void | { unknown: string };

  async function handle(task: LockedExternalTask): Promise<Handled> {
    if (deps.agent && topicFamily(task.topicName) === 'agent') return handleAgent(task);
    const handler = deps.registry.get(task.topicName);
    if (!handler) {
      // Only registered topics are fetched; hand back anything else at once.
      log(`unlocking ${task.topicName} task ${task.id}: no handler`);
      await deps.engine.unlockExternalTask(task.id).catch(() => {});
      return;
    }
    if (deps.runnable) {
      let runnable: boolean;
      try {
        runnable = await deps.runnable(task);
      } catch (err) {
        // Not known: the step goes back to the engine at once, for the next fetch to ask again; a fetch with any step
        // that couldn't be told makes the loop back off (tick), so a failing check never spins the worker.
        const message = (err as Error)?.message ?? String(err);
        log(`unlocking ${task.topicName} task ${task.id}: could not tell whether its process can run: ${message}`);
        await deps.engine.unlockExternalTask(task.id).catch(() => {});
        return { unknown: message };
      }
      if (!runnable) return holdBack(task, "its process can't run now");
    }
    try {
      await runStep(handler, task);
    } catch (err) {
      // The lock expired, or the step ended under us (a boundary timer fired): the engine says 404 or 500.
      log(`${task.topicName} task ${task.id}: ${(err as Error).message}`);
    }
  }

  /** A wait that `stop` ends early. */
  let wake: (() => void) | null = null;
  async function pause(ms: number, signal: AbortSignal, state: { stopped: boolean }): Promise<void> {
    if (state.stopped) return;
    const w = new AbortController();
    wake = () => w.abort();
    try { await sleep(ms, AbortSignal.any([signal, w.signal])); } finally { wake = null; }
  }

  async function tick(signal: AbortSignal): Promise<number> {
    const tenants = await deps.tenants();
    // Stopped while it read them: a fetch now would lock steps for a worker that is leaving.
    if (signal.aborted || stopping?.stopped) return -1;
    if (tenants.length === 0) return -1;
    const topics: FetchTopic[] = deps.registry.fetchTopics(tenants, [NEEDS_PERSON_ANSWER_VAR]);
    if (deps.agent) {
      for (const topicName of await deps.agent.topics(tenants)) {
        if (topicFamily(topicName) !== 'agent') continue;
        topics.push({ topicName, lockDuration: deps.agent.lockDurationMs, tenantIdIn: [...tenants], variables: [NEEDS_PERSON_ANSWER_VAR, ...INSTANCE_RECORD_VARS], includeExtensionProperties: true });
      }
    }
    if (topics.length === 0) return -1;
    const tasks = await deps.engine.fetchAndLock({
      topics, maxTasks: deps.maxTasks ?? FETCH_MAX_TASKS,
      asyncResponseTimeout: deps.asyncResponseTimeoutMs ?? FETCH_ASYNC_RESPONSE_MS,
    }, signal);
    if (tasks.length > 0) {
      const handled = await rootSpan('termag.agent_processes.steps', { 'termag.agent_processes.steps': tasks.length }, () =>
        Promise.all(tasks.map(handle)));
      // A step went back unknown (unlocked): fetching again at once would get it straight back. Once the rest of the
      // fetch is handled, the loop backs off as on an error.
      const unknown = handled.find((h): h is { unknown: string } => !!h);
      if (unknown) throw new Error(`a fetched step could not be told runnable: ${unknown.unknown}`);
    }
    return tasks.length;
  }

  async function run(signal: AbortSignal, state: { stopped: boolean }): Promise<void> {
    let errors = 0;
    while (!signal.aborted && !state.stopped) {
      try {
        const n = await tick(signal);
        errors = 0;
        if (n < 0) await pause(deps.idleMs ?? IDLE_MS, signal, state);
      } catch (err) {
        if (signal.aborted || state.stopped) break;
        errors++;
        const wait = Math.min(ERROR_BACKOFF_FIRST_MS * 2 ** (errors - 1), ERROR_BACKOFF_MAX_MS);
        const why = err instanceof OperatonError && err.status === 0 ? 'engine unreachable' : 'fetch failed';
        if (errors === 1 || errors % 10 === 0) log(`${why} (${errors}x), retrying in ${wait} ms: ${(err as Error).message}`);
        await pause(wait, signal, state);
      }
    }
  }

  const api: Worker = {
    tick,
    running: () => loop !== null,
    start() {
      if (loop) {
        // Started again while a stop finishes its fetch: run again once it has.
        if (stopping?.stopped) restartAfter = true;
        return;
      }
      controller = new AbortController();
      stopping = { stopped: false };
      loop = run(controller.signal, stopping).finally(() => {
        controller = null; stopping = null; loop = null;
        if (restartAfter) { restartAfter = false; api.start(); }
      });
    },
    async stop(opts = {}) {
      restartAfter = false;
      const l = loop;
      if (stopping) stopping.stopped = true;
      // Idle and error waits end now; a fetch in flight is aborted only when asked.
      if (opts.abort) controller?.abort();
      else wake?.();
      await l;
    },
  };
  return api;
}
