/**
 * Agent steps (plan-v2 Q7): an
 * external task on `agent.<role>` becomes an attempt, and the attempt a run of
 * the process's hidden automation (Automation.kind 'process', backing.ts),
 * which is a chat turn on the box.
 *
 *   fetch     the worker (worker/loop.ts) locks the task for a short while
 *             (AGENT_FETCH_LOCK_MS) and hands it to `startStep`. A step whose
 *             attempt is still alive (another leader started it) is adopted,
 *             never started twice.
 *   start     the attempt row (a lease token, hashed), the session the step
 *             runs in (below), the brief (brief.ts), and a pending run that the
 *             scheduler's admit (maxConcurrentRuns, the per-box cap) starts.
 *   heartbeat leader work every HEARTBEAT_MS: `extendLock` on each live
 *             attempt's task, from the database, so a new leader takes over
 *             the old one's attempts at once; a run that ended with no result
 *             fails its step (also on `runFinished`, at once).
 *   tools     `termag process show|set|link|result|ask` (routes/cliAgentProcesses.ts),
 *             each with the attempt's id and lease, from the box its run is on.
 *             `result` completes the task with a declared outcome (and its reason, why.ts); `ask` raises
 *             Q6's needs_person incident (at most MAX_ASKS per step).
 *
 * Sessions: steps of one instance with the same `termag.sessionKey` run as
 * turns of one termag session (AgentProcessSession, unique per instance and
 * key); a step with none gets a fresh one, except that a step resuming after
 * a person's answer goes back to the session it asked from. A keyed session
 * whose box (or workstream) is gone is replaced: the next step starts a new
 * session with a summary of the old one, the session row records it, and so
 * does the instance's `termagSessions` variable.
 *
 * Identity (decisions.md): runs act as the process's creator, on their box,
 * as asks do. `RunPath.ensureAutomation` is the seam for B2's service
 * identities (AgentProcess.identity).
 *
 * Bookkeeping: an attempt is a state machine (MOVES below). Every write
 * to its state, lease, lock time, run or outcome is one `move`: a conditional update on the state the caller read
 * and the attempt's lease, so of two racing writers exactly one wins, and the loser does nothing more.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readTermagFromExtensionProperties } from './checker/termagProperties';
import {
  OperatonError, isSuspendedRefusal, fromEngineVariables, toEngineVariable, toEngineVariables,
  type ExternalTask, type LockedExternalTask, type OperatonClient, type PlainValue,
} from './engine';
import { allowedOutcomes, buildStepBrief, type BriefRecord, type PreviousWhy } from './brief';
import { WHY_REQUIRED_OUTCOMES, checkWhy } from './why';
import { normalizeChoices, parseIncidentDetails } from './incidents';
import { LOOKBACK_DEFAULT_DAYS } from './lookback';
import { INSTANCE_RECORD_VARS, parseKey } from './records';

const recordView = (x: BriefRecord) => ({
  id: x.id, kind: x.kind, direction: x.direction, producer: x.producer, trust: x.trust, keys: x.keys,
  summary: x.summary, receivedAt: x.receivedAt.toISOString(), payload: x.payload,
});
import { NEEDS_PERSON_ANSWER_VAR, failTask, raiseNeedsPerson, readNeedsPersonAnswer, type NeedsPersonAnswer } from './worker/failure';
import type { RouteResult } from '../../routes/routeResult';

// ── Tuning ───────────────────────────────────────────────────────────────────

/** The lock a fetch takes: short, so a step a dead leader locked waits at most this long. */
export const AGENT_FETCH_LOCK_MS = 60_000;
/** The lock an attempt holds while its run is alive, renewed by the heartbeat. */
export const AGENT_LOCK_MS = 5 * 60_000;
/**
 * How long a step handed back unrun, because its process is suspended or can't run as its creator, stays locked when
 * the engine still hands its tasks out (termag marked the process suspended, the engine's suspension isn't finished):
 * unlocked, the next fetch would take it at once and hand it back again. The worker holds its steps back the same way.
 */
export const HANDED_BACK_LOCK_MS = 30_000;
export const HEARTBEAT_MS = 30_000;
/** A needs_person per step at most this many times; the next ask is a `failure` incident (decisions.md). */
export const MAX_ASKS = 3;
/** Retries after the first failure, as Q6's. */
export const AGENT_RETRIES = 4;
/** An attempt that has had no run this long (its leader died between the row and the run) is lost. */
export const NO_RUN_LOST_MS = 2 * 60_000;
/** Instances whose sessions one archive sweep looks at (archiveEnded). */
export const ARCHIVE_SWEEP_INSTANCES = 50;
const VAR_NAME_RE = /^[a-z][A-Za-z0-9_]{0,63}$/;
const VARS_MAX_BYTES = 32 * 1024;
const VARS_MAX = 50;
const URL_MAX = 2000;
const TEXT_MAX = 8000;

/**
 * starting   the row is made and the lock renewed; its brief and run aren't yet
 * deferred   its brief is stored on the row, waiting for its session (no run yet)
 * running    its run is linked
 * completing a `result` claimed it; the engine's complete is in flight
 * asking     an `ask` claimed it; the engine's needs_person is in flight
 * completed, asked, failed, lost: ended. An ended attempt has no lease and no stored brief.
 */
export type AttemptState = 'starting' | 'deferred' | 'running' | 'completing' | 'asking' | 'completed' | 'asked' | 'failed' | 'lost';
/** The engine's task is the attempt's: the heartbeat renews its lock. */
export const LIVE_STATES: readonly AttemptState[] = ['starting', 'deferred', 'running'];
/** A tool claimed it and the engine call is in flight: nothing else acts on it. */
export const CLAIMED_STATES: readonly AttemptState[] = ['completing', 'asking'];
export const ENDED_STATES: readonly AttemptState[] = ['completed', 'asked', 'failed', 'lost'];
const isEnded = (s: AttemptState) => ENDED_STATES.includes(s);

/**
 * Every transition: the states it may leave, the state it enters (null: the same one). The engine call each makes,
 * and what happens when that call fails, are at each move's call.
 */
export const MOVES = {
  /** Its run is waiting for its session: the brief, lease and all, is kept on the row. Again from deferred: what it waits for changed. */
  defer: { from: ['starting', 'deferred'], to: 'deferred' },
  /** Its run is made: linked, and the stored brief goes (the run has it). */
  link: { from: ['starting', 'deferred'], to: 'running' },
  /** The engine renewed the lock (extendLock): the new lock time. */
  renew: { from: ['starting', 'deferred', 'running'], to: null },
  claimResult: { from: ['running'], to: 'completing' },
  completed: { from: ['completing'], to: 'completed' },
  claimAsk: { from: ['running'], to: 'asking' },
  asked: { from: ['asking'], to: 'asked' },
  /** The engine call a claim made failed without an answer (not gone): the attempt runs on, and the tool may be called again. */
  release: { from: ['completing', 'asking'], to: 'running' },
  /** termag fails the step in the engine (handleFailure with retries). */
  fail: { from: ['starting', 'deferred', 'running'], to: 'failed' },
  /** Its run ended with no result and the engine handed the step out again: that fetch is the retry, no engine call. */
  supersede: { from: ['running'], to: 'failed' },
  /** The engine's lock is gone (the step ended, the lock lapsed, or a claim's leader stopped before the engine answered). */
  lose: { from: ['starting', 'deferred', 'running', 'completing', 'asking'], to: 'lost' },
} as const satisfies Record<string, { from: readonly AttemptState[]; to: AttemptState | null }>;
export type MoveName = keyof typeof MOVES;

/** What a move writes beside the state (attemptsPrisma.ts, attemptsTestkit.ts). */
export type AttemptPatch = Partial<Pick<AttemptRow, 'outcome' | 'why' | 'automationRunId' | 'lockUntil' | 'additions' | 'resultAt' | 'finishedAt' | 'leaseToken'>>;

// ── Rows ─────────────────────────────────────────────────────────────────────

/** An attempt's reason, as the store offers it for the next step's brief (whyCandidates). */
export interface WhyCandidate extends Omit<PreviousWhy, 'finishedAt'> {
  resultAt: Date | null;
  externalTaskId: string;
  state: 'completing' | 'completed';
}

export interface StepProcess {
  id: string;
  slug: string;
  spaceId: string;
  engineKey: string;
  tenantId: string;
  createdById: string;
  identity: string;
  suspendedAt: Date | null;
}

/** What an attempt keeps beside its columns (AgentProcessAttempt.additions). */
export interface AttemptAdditions {
  executionId: string;
  definitionId: string;
  outcomes: string[];
  /** Variables `termag process set` gave, applied when the step completes. */
  sets?: Record<string, PlainValue>;
  /** The question `termag process ask` raised, when the attempt ended with one. */
  ask?: { question: string; evidence: string; recommendation: string; choices: string[] };
  /** Why it ended, when it didn't complete. */
  ended?: string;
  /** The workstream a deferred run continues (a keyed session whose last turn was still live). */
  continueWorkstreamId?: string | null;
  /** Deferred behind another step of its session whose run has no workstream yet: it continues that one's. */
  waitsForSession?: boolean;
  /** Its keyed session's `replacements` when it began: its run speaks for the session only while that is still the session's. */
  sessionGeneration?: number;
  /** The replaced session's summary, for a deferred run's brief. */
  brief?: string;
}

export interface AttemptRow {
  id: string;
  processId: string;
  processInstanceId: string;
  businessKey: string | null;
  externalTaskId: string;
  activityId: string;
  topic: string;
  role: string;
  sessionKey: string | null;
  sessionId: string | null;
  automationRunId: string | null;
  agentAttemptId: string | null;
  /** sha256 of the lease the brief hands the agent; null once the attempt has ended. */
  leaseToken: string | null;
  lockUntil: Date;
  state: AttemptState;
  outcome: string | null;
  /** The agent's reason for its outcome (`result --why`, why.ts); null when it gave none. */
  why: string | null;
  additions: AttemptAdditions;
  /** When the result was claimed (`claimResult`); cleared if the claim is released. Orders reasons; unlike `finishedAt` it is not rewritten by `completed`. */
  resultAt: Date | null;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface SessionRow {
  id: string;
  processId: string;
  processInstanceId: string;
  sessionKey: string;
  workstreamId: string | null;
  projectId: string;
  instanceId: string;
  replacedAt: Date | null;
  replacedReason: string | null;
  replacedWorkstreamId: string | null;
  replacedInstanceId: string | null;
  replacements: number;
}

export interface NewAttempt {
  processId: string;
  processInstanceId: string;
  businessKey: string | null;
  externalTaskId: string;
  activityId: string;
  topic: string;
  role: string;
  sessionKey: string | null;
  sessionId: string | null;
  leaseToken: string;
  lockUntil: Date;
  additions: AttemptAdditions;
}

/** Postgres in production (attemptsPrisma.ts), memory in tests (attemptsTestkit.ts). */
export interface AttemptStore {
  processByEngineKey(engineKey: string): Promise<StepProcess | null>;
  process(id: string): Promise<StepProcess | null>;
  attempt(id: string): Promise<AttemptRow | null>;
  attemptByRun(runId: string): Promise<AttemptRow | null>;
  /** Every attempt of one external task, oldest first. */
  attemptsOfTask(externalTaskId: string): Promise<AttemptRow[]>;
  /** Attempts that haven't ended (live and claimed), oldest first. */
  openAttempts(): Promise<AttemptRow[]>;
  /** A new attempt, `starting`. */
  createAttempt(a: NewAttempt): Promise<AttemptRow>;
  /**
   * The only write to an attempt's state (attempts.ts `move`): one conditional update, applied only while the attempt
   * is still in `from` with the lease `lease`; true when it was. `to` null keeps the state.
   */
  transition(id: string, from: AttemptState, lease: string, to: AttemptState | null, patch: AttemptPatch): Promise<boolean>;
  /** The run ledger's attempt for it, once known (never its state). */
  noteLedgerAttempt(id: string, agentAttemptId: string): Promise<void>;
  /**
   * One variable added to a running attempt's sets, read and written as one step so parallel sets all land; kept
   * only if the merged sets still `fit`. `over`: the attempt isn't running.
   */
  addSet(id: string, name: string, value: PlainValue, fits: (sets: Record<string, PlainValue>) => boolean): Promise<'set' | 'over' | 'too_much'>;
  session(processInstanceId: string, key: string): Promise<SessionRow | null>;
  /** Insert, or the row another step made first (the pair is unique). */
  createSession(s: Pick<SessionRow, 'processId' | 'processInstanceId' | 'sessionKey' | 'projectId' | 'instanceId'>): Promise<SessionRow>;
  updateSession(id: string, patch: Partial<Omit<SessionRow, 'id' | 'processId' | 'processInstanceId' | 'sessionKey'>>): Promise<SessionRow>;
  /**
   * The reasons (`result --why`) the next step may be given: the instance's newest completed attempt that gave one,
   * and every attempt with one still `completing` (the engine may have taken its result before its `completed`
   * write; whether it did is for the caller to ask the engine).
   */
  whyCandidates(processInstanceId: string): Promise<WhyCandidate[]>;
  /** Attempts that ran in a session, oldest first (for a replacement's summary). */
  attemptsOfSession(sessionId: string): Promise<AttemptRow[]>;
  /**
   * The instance's records (of the process's project), oldest first: deliveries to it, what its attempts sent out, and
   * `received`, the ones the engine says reached it (INSTANCE_RECORD_VARS), whose delivery may not be stored yet.
   */
  recordsOf(processId: string, processInstanceId: string, limit: number, received?: string[]): Promise<BriefRecord[]>;
  /**
   * Lookback (lookback.ts): the records of the process's project with any of these keys since `since`, newest first,
   * but none of the instance's own (delivered to it, written by its steps, or among `ids`).
   */
  relatedRecords?(processId: string, keys: string[], since: Date, limit: number, not: { processInstanceId: string; ids: string[] }): Promise<BriefRecord[]>;
  addOutputRecord(r: { processId: string; processInstanceId: string; attemptId: string; url: string; summary: string }): Promise<{ id: string; created: boolean }>;
  /**
   * Instances with an attempt whose sessions aren't archived yet, by id, after `after` (a sweep's cursor: the
   * instances still running stay unmarked, so a sweep that always began at the start would never pass them).
   */
  instancesToArchive(limit: number, after: string | null): Promise<string[]>;
  /** An instance's attempts' runs and its keyed sessions' workstreams: every session its steps ran in. */
  instanceSessions(processInstanceId: string): Promise<{ runIds: string[]; workstreamIds: string[] }>;
  /** Its attempts' sessions are archived (AgentProcessAttempt.sessionArchivedAt). */
  markInstanceArchived(processInstanceId: string, at: Date): Promise<void>;
}

/** The run a step's attempt rides on, as the automation run path has it. */
export interface StepRun {
  id: string;
  state: string;
  reason: string | null;
  summary: string | null;
  workstreamId: string | null;
  instanceId: string | null;
}

/** The automation run path, as agent steps use it (backing.ts in production). */
export interface RunPath {
  /** The process's hidden automation, made on first use, and the checkout and box its runs land on. Throws a RunPathError. */
  ensureAutomation(p: StepProcess): Promise<{ automationId: string; projectId: string; instanceId: string }>;
  /**
   * A pending `process` run with this brief. With `continueWorkstreamId`, the run is the next turn of that
   * workstream's chat: 'busy' while the run that holds it is still live (the caller retries on the heartbeat).
   */
  createRun(input: { automationId: string; brief: string; continueWorkstreamId: string | null }): Promise<{ runId: string } | 'busy'>;
  /** Ask the scheduler to decide the run now (admit, then start); never throws. */
  kick(runId: string): void;
  run(runId: string): Promise<StepRun | null>;
  /** Whether a session's workstream can take another turn: it exists, isn't archived, and its box isn't gone. */
  sessionAlive(s: { workstreamId: string; projectId: string; instanceId: string }): Promise<'alive' | 'box_gone' | 'session_gone'>;
  /** The run's workstream's checkout (project) and box, once it has one. */
  workstreamPlace(workstreamId: string): Promise<{ projectId: string; instanceId: string | null } | null>;
  /** The run ledger's attempt (agent_attempts) for a workstream's latest turns, if any. */
  ledgerAttempt(workstreamId: string): Promise<string | null>;
  /** Interrupt a live run whose step is gone (a boundary timer fired, the instance was cancelled). */
  interrupt(runId: string, why: string): Promise<void>;
  /** Take the lease out of the run's stored brief once its attempt is over (the row keeps the rest). */
  scrubBrief(runId: string): Promise<void>;
  /**
   * Archive a session's workstream once its instance has ended: stopped (a live run on it is interrupted) and
   * hidden (the Archived fold), never deleted; its transcript follows normal retention. True when it changed.
   */
  archiveWorkstream(workstreamId: string, why: string): Promise<boolean>;
}

/**
 * Whether a process step's pending run may start (the scheduler's admit asks before it starts one, admit.ts
 * `stepOver`): only while its attempt is `running`. A run whose attempt ended (the step's lock was lost, the instance
 * ended) never starts, whatever the heartbeat has got round to.
 */
export async function stepRunMayStart(store: Pick<AttemptStore, 'attemptByRun' | 'process'>, runId: string): Promise<boolean> {
  const a = await store.attemptByRun(runId);
  if (!a) return true;
  if (a.state !== 'running') return false;
  // A run still queued when its process was suspended (by anyone) never starts: it ends, and its step is handed back
  // for the resume (settleRun). A turn already going when a person suspended it keeps going.
  const p = await store.process(a.processId);
  return !p?.suspendedAt;
}

/**
 * The run path can't take the step. `exact`: the message is the incident's whole reason, for a person to act on
 * (a missing checkout), not a cause behind "could not reach the process's run path".
 */
export class RunPathError extends Error {
  constructor(message: string, readonly retryable = true, readonly exact = false) {
    super(message);
    this.name = 'RunPathError';
  }
}

export type StepEngine = Pick<OperatonClient,
  'extendExternalTaskLock' | 'completeExternalTask' | 'handleExternalTaskFailure' | 'getExternalTask' | 'getExternalTaskErrorDetails'
  | 'externalTaskCompleted'
  | 'getProcessInstanceVariables' | 'getActivityInstances' | 'setProcessInstanceVariable' | 'unlockExternalTask'
  | 'getHistoricProcessInstance'>;

export interface AgentStepDeps {
  engine: StepEngine;
  store: AttemptStore;
  runs: RunPath;
  /** The role file `roles/<role>.md` as the step's deployed version (`definitionId`) was proposed with it, or null. */
  roleText(p: StepProcess, role: string, definitionId: string): Promise<string | null>;
  /** The element's `<documentation>` in the deployed definition. */
  documentation(definitionId: string, activityId: string): Promise<string | null>;
  /** The process's name for the brief (`<space>:<slug>`). */
  processName(p: StepProcess): Promise<string>;
  /** agent-processes-enabled for the process's creator, with the box acting. */
  enabled(userId: string, instanceId: string | null): Promise<boolean>;
  /**
   * Why a step of the process can't run now (T9-6, creator.ts): its creator left or lost the flag (the process is
   * suspended for its owners to decide), or it is suspended already, whoever suspended it; null when it can.
   * Asked before a step makes its run, so no run starts as someone who left or lost the flag, or in a suspension.
   */
  creatorUnavailable?(p: StepProcess): Promise<string | null>;
  now?: () => Date;
  log?: (line: string) => void;
  token?: () => string;
  nonce?: () => string;
  retryBackoffMs?: (failure: number) => number;
}

/** Who calls a tool: the bearer's user and, for a box's own credential or a sign-in made on one, its box. */
export interface ToolCaller {
  userId: string;
  boxId: string | null;
}

export function leaseHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const ok = <T>(body: T, status = 200): RouteResult<T> => ({ status, body });
const no = (status: number, code: string, error: string): RouteResult => ({ status, body: { error, code } });

/**
 * The step's task or its lock is really gone: no such task (404), or the engine says another worker (or none) holds
 * the lock (400 "… locked by worker …", what Operaton answers once a lock lapsed). Any other 400 (a variable it
 * refused) or a 5xx is an error, not a lost lock: the attempt keeps running.
 */
export const isGone = (err: unknown) => err instanceof OperatonError
  && (err.status === 404 || (err.status === 400 && /locked by worker|does not exist/i.test(err.message)));

// ── The service ──────────────────────────────────────────────────────────────

export function agentSteps(deps: AgentStepDeps) {
  const { engine, store, runs } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(`[AGENT-PROCESSES] ${line}`));
  const newToken = deps.token ?? (() => randomBytes(24).toString('base64url'));
  const newNonce = deps.nonce ?? (() => randomBytes(8).toString('hex'));

  const label = (a: Pick<AttemptRow, 'topic' | 'processInstanceId' | 'activityId' | 'id'>) => `${a.topic} ${a.processInstanceId}/${a.activityId} (attempt ${a.id})`;
  const lockFromNow = () => new Date(now().getTime() + AGENT_LOCK_MS);

  /**
   * The one transition function: `a` as the caller read it moves by `name`, only if it is still in that state with
   * that lease (store.transition). Ending moves also clear the lease and the stored brief, record why, and take the
   * attempt off its run (`over`). Returns the attempt as written, or null when another writer moved it first.
   */
  async function move(a: AttemptRow, name: MoveName, patch: AttemptPatch = {}, opts: { why?: string; stopTurn?: string } = {}): Promise<AttemptRow | null> {
    const m = MOVES[name];
    if (!a.leaseToken || !(m.from as readonly AttemptState[]).includes(a.state)) return null;
    const to: AttemptState = m.to ?? a.state;
    let write: AttemptPatch = patch;
    if (isEnded(to)) {
      const { brief: _brief, ...rest } = patch.additions ?? a.additions;
      write = { ...patch, leaseToken: null, finishedAt: now(), additions: { ...rest, ...(opts.why ? { ended: opts.why } : {}) } as AttemptAdditions };
    }
    if (!(await store.transition(a.id, a.state, a.leaseToken, m.to, write))) return null;
    const next: AttemptRow = { ...a, ...write, state: to };
    if (isEnded(to)) await over(next, opts);
    return next;
  }

  /**
   * An attempt that ended, on its run's side: a run that hasn't started never starts (it would carry a step that is
   * over), a turn still running stops too when the step is gone under it (`stopTurn`: it holds a slot, and the engine
   * hands the step out again), and the run's stored brief stops carrying the lease. Never throws.
   */
  async function over(a: Pick<AttemptRow, 'automationRunId'>, opts: { stopTurn?: string } = {}): Promise<void> {
    if (!a.automationRunId) return;
    const run = await runs.run(a.automationRunId).catch(() => null);
    if (run?.state === 'pending' || (opts.stopTurn && run?.state === 'running')) await runs.interrupt(a.automationRunId, opts.stopTurn ?? 'its process step is over').catch(() => {});
    await runs.scrubBrief(a.automationRunId).catch(() => {});
  }

  /** `fail`: the attempt, then the step in the engine (retries with backoff, then a failure incident). */
  async function failStep(a: AttemptRow, why: string, retryable: boolean): Promise<boolean> {
    if (!(await move(a, 'fail', {}, { why }))) return false;
    try {
      const task = await engine.getExternalTask(a.externalTaskId);
      if (!task) { log(`${label(a)}: failed (${why}); its task is gone`); return true; }
      const left = await failTask(engine as unknown as OperatonClient, { id: a.externalTaskId, retries: task.retries }, { message: why, retryable }, { retries: AGENT_RETRIES, backoffMs: deps.retryBackoffMs });
      log(`${label(a)}: failed (${left} retries left): ${why}`);
    } catch (err) {
      // Gone: the engine already moved on. Any other error: the lock lapses and the engine hands the step out again.
      if (!isGone(err)) throw err;
      log(`${label(a)}: failed (${why}); the engine no longer has its lock: ${(err as Error).message}`);
    }
    return true;
  }

  /** extendLock, then `renew`; the step gone: `lose` (stopping its turn). The attempt as renewed, 'lost', or null (another writer moved it). */
  async function renewLock(a: AttemptRow): Promise<AttemptRow | 'lost' | null> {
    try {
      await engine.extendExternalTaskLock(a.externalTaskId, AGENT_LOCK_MS);
    } catch (err) {
      if (!isGone(err)) throw err;
      // The step ended under the attempt (a boundary timer fired, the instance was cancelled or suspended).
      if (!(await move(a, 'lose', {}, { why: `its step is gone: ${(err as Error).message}`, stopTurn: 'the process step is gone' }))) return null;
      log(`${label(a)}: lost: ${(err as Error).message}`);
      return 'lost';
    }
    return move(a, 'renew', { lockUntil: lockFromNow() });
  }

  /**
   * Gives a step back to the engine unrun, for a person's resume. The engine refuses a suspended task's lock (and
   * then it is unlocked: a suspended task isn't handed out, and a resume hands it out at once); one it still hands out
   * is held for HANDED_BACK_LOCK_MS instead, so it isn't fetched straight back. Never throws.
   */
  async function handBack(externalTaskId: string): Promise<void> {
    try {
      await engine.extendExternalTaskLock(externalTaskId, HANDED_BACK_LOCK_MS);
    } catch (err) {
      if (isSuspendedRefusal(err)) await engine.unlockExternalTask(externalTaskId).catch(() => {});
    }
  }

  /**
   * Start a deferred step's run: a step queued behind its session's live turn, or behind another step of its session
   * whose run has no workstream yet. Its lock is renewed first, so a step that is gone (its instance ended) never
   * starts and its stored lease goes with it.
   */
  async function startDeferred(d: AttemptRow): Promise<void> {
    // Before its lock is renewed: a suspended process's step (or one its creator can't run, which suspends it) goes
    // back to the engine unrun, so the engine hands it out again once a person resumes the process (T9-6). Holding it
    // would renew a lock the suspension refuses, and lose it.
    const held = await store.process(d.processId);
    const why = held && (held.suspendedAt ? 'suspended' : await deps.creatorUnavailable?.(held));
    if (why) {
      if (await move(d, 'lose', {}, { why: `not run: its process is suspended (${why}); it runs again on resume` })) {
        await handBack(d.externalTaskId);
        log(`${label(d)}: handed back unrun, its process is suspended (${why})`);
      }
      return;
    }
    const renewed = await renewLock(d);
    if (!renewed || renewed === 'lost') return;
    let a: AttemptRow | null = renewed;
    if (a.sessionKey) {
      // Its session was replaced while it waited, behind the old workstream's turn or for the session's first one: its
      // brief continues a session that is gone, or it would begin in the old generation, which never records its
      // workstream. Handed back, so the next fetch briefs it for the session as it is now.
      const s = await store.session(a.processInstanceId, a.sessionKey);
      if (s && (!ofThisSession(a, s) || (a.additions.continueWorkstreamId && s.workstreamId !== a.additions.continueWorkstreamId))) {
        if (await move(a, 'lose', {}, { why: 'its session was replaced while it waited' })) await engine.unlockExternalTask(a.externalTaskId).catch(() => {});
        return;
      }
    }
    if (a.additions.waitsForSession && a.sessionId && a.sessionKey) {
      const session = await store.session(a.processInstanceId, a.sessionKey);
      let additions: AttemptAdditions;
      if (session?.workstreamId) additions = { ...a.additions, continueWorkstreamId: session.workstreamId, waitsForSession: false };
      else if (await sessionBusy(a.sessionId, a)) return;
      else additions = { ...a.additions, waitsForSession: false };
      a = await move(a, 'defer', { additions });
      if (!a) return;
    }
    const process = await store.process(a.processId);
    if (!process) return;
    let automationId: string;
    try {
      automationId = (await runs.ensureAutomation(process)).automationId;
    } catch (err) {
      // As a first start: the step fails in the engine (retries, then an incident), instead of being renewed forever.
      // Not once another start of it has linked a run (it is `running` then, and the move doesn't apply).
      const e = err instanceof RunPathError ? err : new RunPathError((err as Error).message);
      if (!(await failStep(a, e.exact ? e.message : `could not reach the process's run path: ${e.message}`, e.retryable))) {
        log(`${label(a)}: another start gave it a run while its run path refused (${e.message}); it runs`);
      }
      return;
    }
    await ensureRun(a, automationId, a.additions.brief!);
  }

  /**
   * Whether another step of the session holds it: it hasn't ended and its run is live, or it has no run yet. Of the
   * steps waiting for the session (`waitsForSession`), only one older than `asker` holds it, so the oldest waiter goes
   * first and waiters never wait on each other. `asker` null: a step not yet written, newer than every one.
   */
  async function sessionBusy(sessionId: string, asker: AttemptRow | null): Promise<boolean> {
    const older = (x: AttemptRow) => !asker || x.startedAt.getTime() < asker.startedAt.getTime() || (x.startedAt.getTime() === asker.startedAt.getTime() && x.id < asker.id);
    for (const x of await store.attemptsOfSession(sessionId)) {
      if (x.id === asker?.id || isEnded(x.state)) continue;
      if (x.state === 'deferred' && x.additions.waitsForSession && !older(x)) continue;
      if (!x.automationRunId) return true;
      const run = await runs.run(x.automationRunId);
      if (run && (run.state === 'pending' || run.state === 'running')) return true;
    }
    return false;
  }

  // Steps of one session are started one at a time (a fetch hands several to startStep at once), so the second
  // sees the first's run and waits for it instead of starting a session of its own.
  const sessionLocks = new Map<string, Promise<void>>();
  function withSessionLock(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = sessionLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const held = next.catch(() => {});
    sessionLocks.set(key, held);
    void held.then(() => { if (sessionLocks.get(key) === held) sessionLocks.delete(key); });
    return next;
  }

  async function linkLedger(a: AttemptRow, run: StepRun | null): Promise<void> {
    if (a.agentAttemptId || !run?.workstreamId) return;
    const ledger = await runs.ledgerAttempt(run.workstreamId).catch(() => null);
    if (ledger) await store.noteLedgerAttempt(a.id, ledger);
  }

  /** A step began in the session as it is now, not before its last replacement. */
  const ofThisSession = (a: AttemptRow, s: SessionRow) => (a.additions.sessionGeneration ?? 0) === s.replacements;

  /**
   * The keyed session follows its run's workstream once the run has one (the first step's, or a replacement's). A
   * step that began before the session's last replacement never moves it back to the workstream it replaced.
   */
  async function syncSession(a: AttemptRow, run: StepRun | null): Promise<void> {
    if (!a.sessionId || !a.sessionKey || !run?.workstreamId) return;
    const s = await store.session(a.processInstanceId, a.sessionKey);
    if (!s || s.workstreamId === run.workstreamId || !ofThisSession(a, s)) return;
    const place = await runs.workstreamPlace(run.workstreamId);
    await store.updateSession(s.id, { workstreamId: run.workstreamId, ...(place ? { projectId: place.projectId, instanceId: place.instanceId ?? s.instanceId } : {}) });
  }

  /** A run for a starting or deferred attempt: made and linked (`link`), or `defer`red while its session's last turn is live. */
  async function ensureRun(a: AttemptRow, automationId: string, brief: string): Promise<'started' | 'deferred' | 'moved'> {
    const made = await runs.createRun({ automationId, brief, continueWorkstreamId: a.additions.continueWorkstreamId ?? null });
    if (made === 'busy') return (await move(a, 'defer', { additions: { ...a.additions, brief } })) ? 'deferred' : 'moved';
    const { brief: _brief, ...additions } = a.additions;
    if (!(await move(a, 'link', { automationRunId: made.runId, additions: additions as AttemptAdditions }))) {
      // Another start of this step linked its run first, or the attempt ended: this run never starts, and its brief
      // stops carrying the lease.
      await runs.interrupt(made.runId, 'another start of this step made its run, or the step is over').catch(() => {});
      await runs.scrubBrief(made.runId).catch(() => {});
      return 'moved';
    }
    runs.kick(made.runId);
    return 'started';
  }

  async function startStep(task: LockedExternalTask): Promise<void> {
    const key = readTermagFromExtensionProperties(task.topicName, task.extensionProperties).sessionKey;
    return key ? withSessionLock(`${task.processInstanceId}\0${key}`, () => startStepNow(task)) : startStepNow(task);
  }

  /**
   * A fetched task whose attempt hasn't ended (another leader started it, or its lock lapsed while its run lives):
   * adopted (extendLock, `renew`), never started twice. True when adopted; false when this fetch starts a new
   * attempt (the old one's run ended with no result: `supersede`; or its claim's leader stopped: `lose`).
   */
  async function adopt(task: LockedExternalTask, live: AttemptRow, step: string): Promise<boolean> {
    if (CLAIMED_STATES.includes(live.state)) {
      // A claim holds the lock while the engine call is in flight; past its lock, the leader that claimed it stopped.
      if (live.lockUntil.getTime() > now().getTime()) { log(`${step}: attempt ${live.id} is ${live.state}; this fetch starts nothing`); return true; }
      // The engine hands the step out again: the claim's call never took (lost), or its ask was answered (asked).
      // Either way this fetch starts the next attempt. An engine error leaves the claim for the heartbeat, and this fetch's lock lapses: failing the fetch would
      // spend a retry of a step that may have completed.
      const settled = await settleClaim(live).catch((err: Error) => { log(`${step}: attempt ${live.id} is ${live.state} past its lock; settling it failed: ${err.message}`); return 'unsettled' as const; });
      return settled !== 'lost' && settled !== 'asked';
    }
    const run = live.automationRunId ? await runs.run(live.automationRunId) : null;
    if (live.state !== 'running' || (run && (run.state === 'pending' || run.state === 'running'))) {
      await engine.extendExternalTaskLock(task.id, AGENT_LOCK_MS);
      await move(live, 'renew', { lockUntil: lockFromNow() });
      log(`${step}: adopted attempt ${live.id}, whose run is still ${run?.state ?? 'being made'}`);
      return true;
    }
    // Its run ended without a result and nobody failed it yet: this fetch is the retry's. Something else (settleRun)
    // may have failed it meanwhile and told the engine; then this fetch isn't the retry's.
    if (!(await move(live, 'supersede', {}, { why: `its run ended (${run?.state ?? 'gone'}) with no result` }))) {
      log(`${step}: attempt ${live.id} was already settled; this fetch starts nothing`);
      return true;
    }
    return false;
  }

  async function startStepNow(task: LockedExternalTask): Promise<void> {
    const attrs = readTermagFromExtensionProperties(task.topicName, task.extensionProperties);
    const role = attrs.role ?? task.topicName.slice('agent.'.length);
    const step = `${task.topicName} ${task.processInstanceId}/${task.activityId} (task ${task.id})`;
    const process = await store.processByEngineKey(task.processDefinitionKey);
    const failNow = async (why: string, retryable: boolean) => {
      const left = await failTask(engine as unknown as OperatonClient, task, { message: why, retryable }, { retries: AGENT_RETRIES, backoffMs: deps.retryBackoffMs });
      log(`${step}: failed (${left} retries left): ${why}`);
    };
    if (!process) return failNow(`no termag process has the engine key ${task.processDefinitionKey}`, false);
    if (process.suspendedAt) {
      // The engine stops fetching a suspended definition's tasks; one fetched in the same moment goes back.
      await handBack(task.id);
      return;
    }
    const unavailable = await deps.creatorUnavailable?.(process);
    if (unavailable) {
      // Suspended now (or already): the step waits, unrun, for a person to resume the process (T9-6).
      await handBack(task.id);
      log(`${step}: not run (${unavailable}); the process is suspended`);
      return;
    }

    let prior = await store.attemptsOfTask(task.id);
    const live = prior.find((x) => !isEnded(x.state));
    if (live) {
      if (await adopt(task, live, step)) return;
      // adopt ended it (an answered ask is `asked` now): the session to resume and the asks used count it.
      prior = await store.attemptsOfTask(task.id);
    }

    const variables = fromEngineVariables(task.variables ?? {});
    // The answer is for the task it was given to: an execution can carry it on to a later step, which it doesn't answer.
    const given = readNeedsPersonAnswer(variables[NEEDS_PERSON_ANSWER_VAR]);
    const answer = given && given.taskId === task.id ? given : null;
    const asked = prior.filter((x) => x.state === 'asked');

    let automation;
    try {
      automation = await runs.ensureAutomation(process);
    } catch (err) {
      const e = err instanceof RunPathError ? err : new RunPathError((err as Error).message);
      return failNow(e.exact ? e.message : `could not reach the process's run path: ${e.message}`, e.retryable);
    }

    // The session: the key's, the one an answered question came from, or a fresh one.
    let session: SessionRow | null = null;
    let continueWorkstreamId: string | null = null;
    let replaced: { reason: string; summary: string } | null = null;
    let waitsForSession = false;
    if (attrs.sessionKey) {
      session = await store.session(task.processInstanceId, attrs.sessionKey)
        ?? await store.createSession({ processId: process.id, processInstanceId: task.processInstanceId, sessionKey: attrs.sessionKey, projectId: automation.projectId, instanceId: automation.instanceId });
      if (!session.workstreamId) {
        // Its last step's run may have its workstream without the heartbeat having copied it yet (a step that
        // completes in seconds): read it off that run, so the next step never starts a second session. Never one from
        // before the session's last replacement.
        const s = session;
        const earlier = (await store.attemptsOfSession(s.id)).reverse().find((x) => x.automationRunId && ofThisSession(x, s));
        const ws = earlier?.automationRunId ? (await runs.run(earlier.automationRunId))?.workstreamId : null;
        if (ws) session = await store.updateSession(session.id, { workstreamId: ws });
      }
      if (session.workstreamId) {
        const alive = await runs.sessionAlive({ workstreamId: session.workstreamId, projectId: session.projectId, instanceId: session.instanceId });
        if (alive === 'alive') continueWorkstreamId = session.workstreamId;
        else {
          replaced = { reason: alive, summary: await summaryOfSession(session) };
          session = await store.updateSession(session.id, {
            replacedAt: now(), replacedReason: alive, replacedWorkstreamId: session.workstreamId, replacedInstanceId: session.instanceId,
            replacements: session.replacements + 1, workstreamId: null, projectId: automation.projectId, instanceId: automation.instanceId,
          });
          await withSessionLock(`${task.processInstanceId}\0termagSessions`, () => noteReplacement(task.processInstanceId, session!)).catch((err) => log(`${step}: could not record the session's replacement on the instance: ${(err as Error).message}`));
          log(`${step}: session ${attrs.sessionKey} replaced (${alive}); the new one starts with the old one's summary`);
        }
      } else if (await sessionBusy(session.id, null)) {
        // Another step of the session has a run with no workstream yet: this one waits to be its next turn.
        waitsForSession = true;
      }
    } else if (answer) {
      // The step resumes in the session it asked from.
      const from = asked[asked.length - 1];
      const run = from?.automationRunId ? await runs.run(from.automationRunId) : null;
      if (run?.workstreamId) {
        const place = await runs.workstreamPlace(run.workstreamId);
        const alive = place?.instanceId ? await runs.sessionAlive({ workstreamId: run.workstreamId, projectId: place.projectId, instanceId: place.instanceId }) : 'session_gone';
        if (alive === 'alive') continueWorkstreamId = run.workstreamId;
      }
    }

    const token = newToken();
    const additions: AttemptAdditions = {
      executionId: task.executionId, definitionId: task.processDefinitionId, outcomes: attrs.outcomes ?? [], continueWorkstreamId,
      ...(waitsForSession ? { waitsForSession } : {}), ...(session ? { sessionGeneration: session.replacements } : {}),
    };
    let attempt: AttemptRow;
    try {
      // The fetch's lock is short; the attempt's is renewed by the heartbeat while it lives. Gone: no attempt.
      await engine.extendExternalTaskLock(task.id, AGENT_LOCK_MS);
      attempt = await store.createAttempt({
        processId: process.id, processInstanceId: task.processInstanceId, businessKey: task.businessKey, externalTaskId: task.id,
        activityId: task.activityId, topic: task.topicName, role, sessionKey: attrs.sessionKey ?? null, sessionId: session?.id ?? null,
        leaseToken: leaseHash(token), lockUntil: lockFromNow(), additions,
      });
    } catch (err) {
      if (isGone(err)) { log(`${step}: gone before its attempt began: ${(err as Error).message}`); return; }
      throw err;
    }
    try {
      const receivedIds = INSTANCE_RECORD_VARS.map((v) => variables[v]).filter((x): x is string => typeof x === 'string');
      const [roleText, documentation, name, records, previous] = await Promise.all([
        deps.roleText(process, role, task.processDefinitionId).catch(() => null),
        deps.documentation(task.processDefinitionId, task.activityId).catch(() => null),
        deps.processName(process).catch(() => process.slug),
        store.recordsOf(process.id, task.processInstanceId, 50, receivedIds),
        previousWhy(task.processInstanceId).catch(() => null),
      ]);
      const brief = buildStepBrief({
        processName: name, processInstanceId: task.processInstanceId, businessKey: task.businessKey, activityId: task.activityId,
        topic: task.topicName, role, attemptId: attempt.id, lease: token, roleText, documentation, outcomes: attrs.outcomes ?? [],
        records, previous, pinnedRecordIds: receivedIds, nonce: newNonce(), asks: { used: asked.length, max: MAX_ASKS }, replaced, continuing: continueWorkstreamId !== null || waitsForSession,
        answer: answer ? { question: answer.question, answer: answer.answer, answeredBy: answer.answeredBy } : null,
      });
      const started = waitsForSession
        ? ((await move(attempt, 'defer', { additions: { ...attempt.additions, brief } })) ? 'deferred' as const : 'moved' as const)
        : await ensureRun(attempt, automation.automationId, brief);
      log(`${step}: attempt ${attempt.id} ${started === 'started' ? 'started' : started === 'deferred' ? 'waits for its session' : 'moved on before its run was made'}${attrs.sessionKey ? ` (session ${attrs.sessionKey}${continueWorkstreamId ? ', continued' : ', new'})` : continueWorkstreamId ? ' (resumes in its session)' : ''}`);
    } catch (err) {
      const fresh = await store.attempt(attempt.id).catch(() => null);
      if (fresh) await failStep(fresh, `could not start the step's run: ${(err as Error).message}`, true);
    }
  }

  /**
   * The reason the next step is given: the newest of the instance's completed attempts' and of the claimed ones the
   * engine has taken, by when their result was made. A claim the engine hasn't taken may still be released, and its
   * reason with it, so it isn't given; one the engine can't be asked about holds back every older reason too.
   */
  async function previousWhy(processInstanceId: string): Promise<PreviousWhy | null> {
    let best: { w: PreviousWhy; at: number } | null = null;
    // The newest claim whose state the engine couldn't say: nothing older than it is given, since it may be the last step's.
    let unknownAt = -1;
    for (const c of await store.whyCandidates(processInstanceId)) {
      const at = c.resultAt?.getTime() ?? 0;
      if (c.state === 'completing') {
        const taken = await engine.externalTaskCompleted(c.externalTaskId).catch(() => null);
        if (taken === null) unknownAt = Math.max(unknownAt, at);
        if (!taken) continue;
      }
      if (!best || at > best.at) best = { w: { activityId: c.activityId, role: c.role, outcome: c.outcome, why: c.why, finishedAt: c.resultAt }, at };
    }
    return best && best.at >= unknownAt ? best.w : null;
  }

  async function summaryOfSession(s: SessionRow): Promise<string> {
    const lines: string[] = [];
    for (const a of await store.attemptsOfSession(s.id)) {
      const run = a.automationRunId ? await runs.run(a.automationRunId) : null;
      lines.push(`${a.activityId} (${a.role}): ${a.state}${a.outcome ? ` with ${a.outcome}` : ''}${run?.summary ? `: ${run.summary}` : ''}`);
    }
    return lines.length ? lines.join('\n') : 'No earlier step reported anything.';
  }

  /**
   * The replacement, on the instance too: `termagSessions` maps each replaced key to its last replacement. A read,
   * then a write of the whole map: one instance's are made one at a time (its lock), so none drops another's key.
   */
  async function noteReplacement(processInstanceId: string, s: SessionRow): Promise<void> {
    const vars = await engine.getProcessInstanceVariables(processInstanceId);
    const current = vars?.termagSessions ? fromEngineVariables({ termagSessions: vars.termagSessions }).termagSessions : null;
    const map = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
    map[s.sessionKey] = {
      replacements: s.replacements, replacedAt: s.replacedAt?.toISOString() ?? null, reason: s.replacedReason,
      replacedWorkstreamId: s.replacedWorkstreamId, replacedInstanceId: s.replacedInstanceId,
    };
    await engine.setProcessInstanceVariable(processInstanceId, 'termagSessions', toEngineVariable(map as PlainValue));
  }

  /** A step whose run ended without `result` or `ask`: retried, then an incident. Idempotent. */
  async function settleRun(runId: string): Promise<void> {
    const a = await store.attemptByRun(runId);
    if (!a) return;
    const run = await runs.run(runId);
    // A step deferred behind this run's turn (the next step of its session) starts now, not at the next heartbeat.
    await syncSession(a, run).catch(() => {});
    if (run && run.state !== 'pending' && run.state !== 'running') {
      for (const d of await store.openAttempts()) {
        if (d.state !== 'deferred') continue;
        const behindThisTurn = !!run.workstreamId && d.additions.continueWorkstreamId === run.workstreamId;
        const behindThisSession = !!d.additions.waitsForSession && !!a.sessionId && d.sessionId === a.sessionId;
        if (behindThisTurn || behindThisSession) await startDeferred(d).catch((err) => log(`${label(d)}: could not start: ${(err as Error).message}`));
      }
    }
    await linkLedger(a, run).catch(() => {});
    if (a.state !== 'running' || (run && (run.state === 'pending' || run.state === 'running'))) return;
    // A run that ended while its process can't run (its creator can't, or it is suspended, whoever suspended it and
    // whether or not its creator is back) hands the step back to run again on resume: the engine refuses a suspended
    // task's failure as "is suspended", and a failure would spend a retry or open an incident.
    const held = await store.process(a.processId);
    // A run the scheduler skipped as `step_over` never started its step, whatever the process's state now: a resume
    // before this settlement doesn't make it a failed attempt.
    const neverStarted = run?.state === 'skipped' && run.reason === 'step_over';
    const blocker = neverStarted ? 'suspended' : held && (held.suspendedAt ? 'suspended' : await deps.creatorUnavailable?.(held));
    if (blocker) {
      const reason = blocker === 'suspended' ? 'its process is suspended' : `its process can't run as its creator (${blocker})`;
      if (await move(a, 'lose', {}, { why: reason, stopTurn: reason })) {
        await handBack(a.externalTaskId);
        log(`${label(a)}: handed back, ${reason}; it runs again on resume`);
      }
      return;
    }
    const why = run ? `the agent's run ended (${run.state}${run.reason ? `: ${run.reason}` : ''}) without a result` : "the agent's run is gone";
    await failStep(a, why, true);
  }

  /**
   * A claim whose lock has passed: its leader stopped, or its last write failed, around the engine call. The engine
   * says how it went: a `completing` step completed when the history has its task completed (a task a deadline or a
   * cancel removed is gone too); an `asking` one asked when its task's last failure is this attempt's ask; anything
   * else is `lose`. A task gone either way stops its turn. Null when another writer moved it first; an engine error
   * leaves it for the next beat.
   */
  async function settleClaim(a: AttemptRow): Promise<'completed' | 'asked' | 'lost' | null> {
    const task = await engine.getExternalTask(a.externalTaskId);
    // Its turn may still run (the tool's answer was an error), and the step is over either way.
    const stopTurn = 'its process step is over';
    // A gone task was completed, or removed by a deadline or a cancel: only the history's log of it says which.
    if (a.state === 'completing' && !task && (await engine.externalTaskCompleted(a.externalTaskId))) {
      return (await move(a, 'completed', {}, { stopTurn })) ? 'completed' : null;
    }
    // The engine keeps the last failure's details until the task ends, through a person's answer: an ask it took
    // names this attempt there, whether the incident still stands or was answered since.
    if (a.state === 'asking' && task) {
      const details = parseIncidentDetails(await engine.getExternalTaskErrorDetails(a.externalTaskId));
      if (details?.kind === 'needs_person' && details.attemptId === a.id) return (await move(a, 'asked', {}, { stopTurn })) ? 'asked' : null;
    }
    // A claim the engine never took has no result: its outcome and reason go with it.
    return (await move(a, 'lose', { outcome: null, why: null, resultAt: null }, { why: 'its leader stopped before the engine answered its claim', stopTurn: "the process step's lock is gone" })) ? 'lost' : null;
  }

  /** One heartbeat over the attempts that haven't ended: renew locks, start deferred runs, settle ended ones. */
  async function heartbeat(): Promise<{ extended: number; settled: number; lost: number }> {
    const out = { extended: 0, settled: 0, lost: 0 };
    for (const a of await store.openAttempts()) {
      try {
        if (CLAIMED_STATES.includes(a.state)) {
          // A tool's engine call is in flight; past its lock, the leader that claimed it stopped before the answer.
          if (a.lockUntil.getTime() <= now().getTime() && (await settleClaim(a)) === 'lost') out.lost++;
          continue;
        }
        if (a.state === 'deferred') { await startDeferred(a); continue; }
        if (a.state === 'starting' && now().getTime() - a.startedAt.getTime() > NO_RUN_LOST_MS) {
          // Its leader died between the row and the run: nothing runs it; the next fetch is the retry.
          if (await move(a, 'lose', {}, { why: 'no run was made for it' })) {
            await engine.unlockExternalTask(a.externalTaskId).catch(() => {});
            out.lost++;
          }
          continue;
        }
        if (a.state === 'running') {
          const run = a.automationRunId ? await runs.run(a.automationRunId) : null;
          if (!run || (run.state !== 'pending' && run.state !== 'running')) {
            await settleRun(a.automationRunId!);
            out.settled++;
            continue;
          }
          await syncSession(a, run).catch(() => {});
        }
        // A process that can't run as its creator stops its live runs too, not only its next steps: a suspended
        // task's lock is refused as "is suspended", which isn't gone, so renewing alone would leave the run going on
        // the creator's box. A process a person suspended keeps its live runs; they stop at their next step.
        const held = await store.process(a.processId);
        const why = held && (await deps.creatorUnavailable?.(held));
        if (why && why !== 'suspended') {
          if (await move(a, 'lose', {}, { why: `its process can't run as its creator (${why})`, stopTurn: `its process can't run as its creator (${why})` })) {
            await handBack(a.externalTaskId);
            log(`${label(a)}: stopped, its process can't run as its creator (${why}); it runs again on resume`);
            out.lost++;
          }
          continue;
        }
        // Every beat: a new leader's first beat renews what the old one held (no in-memory state needed).
        const renewed = await renewLock(a);
        if (renewed === 'lost') out.lost++;
        else if (renewed) out.extended++;
      } catch (err) {
        log(`${label(a)}: heartbeat failed: ${(err as Error).message}`);
      }
    }
    return out;
  }

  /**
   * Archive the sessions of instances that ended (completed, cancelled or terminated): each workstream its steps
   * ran in is stopped and hidden, not deleted. Leader work, beside the heartbeat; the engine's history says which
   * ended (no history row: deleted, or cleaned up, so ended too).
   */
  // Where the next sweep picks up: past the instances the last one looked at, back to the start once it reaches the end.
  let archiveCursor: string | null = null;

  async function archiveEnded(): Promise<{ instances: number; workstreams: number }> {
    const out = { instances: 0, workstreams: 0 };
    const batch = await store.instancesToArchive(ARCHIVE_SWEEP_INSTANCES, archiveCursor);
    archiveCursor = batch.length < ARCHIVE_SWEEP_INSTANCES ? null : batch[batch.length - 1];
    for (const pi of batch) {
      try {
        const h = await engine.getHistoricProcessInstance(pi);
        if (h && (h.state === 'ACTIVE' || h.state === 'SUSPENDED')) continue;
        const why = `its process instance ${h ? h.state.toLowerCase().replace(/_/g, ' ') : 'is gone'}`;
        const { runIds, workstreamIds } = await store.instanceSessions(pi);
        const all = new Set(workstreamIds);
        for (const id of runIds) {
          let run = await runs.run(id);
          // A step's run still waiting for a slot has no workstream yet: stop it, or it would start after the
          // instance is gone, in a session no sweep comes back to. Read it again in case it started meanwhile.
          if (run && !run.workstreamId && (run.state === 'pending' || run.state === 'running')) {
            await runs.interrupt(id, why);
            run = await runs.run(id);
          }
          if (run?.workstreamId) all.add(run.workstreamId);
        }
        for (const ws of all) if (await runs.archiveWorkstream(ws, why)) out.workstreams++;
        await store.markInstanceArchived(pi, now());
        out.instances++;
        if (all.size) log(`instance ${pi}: archived ${all.size} session(s), ${why}`);
      } catch (err) {
        log(`instance ${pi}: could not archive its sessions: ${(err as Error).message}`);
      }
    }
    return out;
  }

  // ── The agent's tools ──────────────────────────────────────────────────────

  type Authed = { a: AttemptRow; process: StepProcess; run: StepRun | null };

  const overMessage = (a: AttemptRow) => a.state === 'completed' ? `This step already completed with ${a.outcome}`
    : a.state === 'asked' ? 'This step is waiting for a person\'s answer; end your turn'
    : CLAIMED_STATES.includes(a.state) ? `This step is ${a.state === 'completing' ? 'completing' : 'asking a person'} already`
    : `This attempt is over (${a.state}): its step's lock was lost or it failed`;

  /** The attempt, if this caller with this lease may act on it; else the refusal. */
  async function authorize(caller: ToolCaller, attemptId: string, lease: string | undefined, opts: { live?: boolean } = { live: true }): Promise<Authed | RouteResult> {
    const notFound = no(404, 'not_found', 'No such attempt');
    const a = await store.attempt(attemptId);
    if (!a) return notFound;
    const process = await store.process(a.processId);
    if (!process) return notFound;
    const run = a.automationRunId ? await runs.run(a.automationRunId) : null;
    // The run's own box, as its owner: the identity runs act with (backing.ts). Another box, or another user, gets nothing.
    const fromItsBox = caller.userId === process.createdById && !!caller.boxId && caller.boxId === run?.instanceId;
    // An ended attempt has no lease left: its own box hears that it is over, anyone else that the lease isn't its.
    if (!a.leaseToken) return fromItsBox ? no(409, 'attempt_over', overMessage(a)) : no(403, 'bad_lease', "That lease isn't this attempt's");
    if (!lease || !sameHash(a.leaseToken, leaseHash(lease))) return no(403, 'bad_lease', "That lease isn't this attempt's");
    if (!fromItsBox) return no(403, 'not_this_box', "Only the box this attempt's run is on can act on it");
    if (!(await deps.enabled(process.createdById, caller.boxId))) return no(404, 'agent_processes_disabled', 'Agent processes are not on for you');
    if (process.suspendedAt && opts.live) return no(409, 'suspended', 'The process is suspended; the step will run again when a person resumes it');
    if (opts.live && a.state !== 'running') return no(409, 'attempt_over', overMessage(a));
    return { a, process, run };
  }

  async function show(caller: ToolCaller, attemptId: string, lease: string | undefined): Promise<RouteResult> {
    const r = await authorize(caller, attemptId, lease, { live: false });
    if ('status' in r) return r;
    const { a } = r;
    // The client answers null only for a 404 (the instance ended); an engine error leaves the instance unknown,
    // never ended.
    const unknown = Symbol('unknown');
    const [vars, tree] = await Promise.all([
      engine.getProcessInstanceVariables(a.processInstanceId).catch((err) => { log(`${label(a)}: show could not read the variables: ${(err as Error).message}`); return unknown; }),
      engine.getActivityInstances(a.processInstanceId).catch((err) => { log(`${label(a)}: show could not read the instance: ${(err as Error).message}`); return unknown; }),
    ]);
    const engineDown = tree === unknown;
    const varsDown = vars === unknown;
    const plain = varsDown ? null : fromEngineVariables((vars as Record<string, never> | null) ?? {});
    const variables = plain ? Object.fromEntries(Object.entries(plain).filter(([k]) => !k.startsWith('termag'))) : null;
    // The records the engine set on the instance (its start, the last to reach it) are listed however many newer it has.
    const received = INSTANCE_RECORD_VARS.map((v) => plain?.[v]).filter((x): x is string => typeof x === 'string');
    const records = await store.recordsOf(a.processId, a.processInstanceId, 50, received);
    // The instance's own records are left out by the store (delivered to it, written by it, or set on it).
    const ids = [...records.map((x) => x.id), ...received].filter((x): x is string => typeof x === 'string');
    const keys = [...new Set(records.filter((x) => x.kind !== 'link').flatMap((x) => x.keys ?? []).filter((k) => parseKey(k)))];
    const related = keys.length && store.relatedRecords
      ? await store.relatedRecords(a.processId, keys, new Date(now().getTime() - LOOKBACK_DEFAULT_DAYS * 86_400_000), 20, { processInstanceId: a.processInstanceId, ids })
      : [];
    const previous = await previousWhy(a.processInstanceId).catch(() => null);
    const current: string[] = [];
    const walk = (n: { activityId?: string; activityType?: string; childActivityInstances?: unknown[] } | null | undefined) => {
      if (!n) return;
      if (n.activityId && n.activityType !== 'processDefinition') current.push(n.activityId);
      for (const c of n.childActivityInstances ?? []) walk(c as typeof n);
    };
    if (!engineDown) walk(tree as never);
    return ok({
      attempt: { id: a.id, state: a.state, outcome: a.outcome, why: a.why, activityId: a.activityId, topic: a.topic, role: a.role, sessionKey: a.sessionKey, outcomes: allowedOutcomes(a.additions.outcomes), sets: a.additions.sets ?? {} },
      instance: { id: a.processInstanceId, businessKey: a.businessKey, ended: engineDown ? null : tree === null, currentActivities: current, variables, ...(engineDown ? { unavailable: 'the process engine did not answer' } : {}), ...(varsDown ? { variablesUnavailable: 'the process engine did not answer' } : {}) },
      records: records.map(recordView),
      // Lookback: other records about what this instance's records are about (the same sha, PR, advisory).
      related: related.map(recordView),
      // The reason the instance's newest completed step gave for its outcome: the agent's words, data like a record.
      previous: previous ? { ...previous, finishedAt: previous.finishedAt?.toISOString() ?? null } : null,
    });
  }

  async function set(caller: ToolCaller, attemptId: string, lease: string | undefined, body: Record<string, unknown>): Promise<RouteResult> {
    const r = await authorize(caller, attemptId, lease);
    if ('status' in r) return r;
    const name = typeof body.name === 'string' ? body.name : '';
    if (!VAR_NAME_RE.test(name) || name.startsWith('termag') || name === 'outcome') {
      return no(400, 'bad_name', 'A variable name is a letter then up to 63 letters, digits and underscores, lowercase first; `outcome` and termag* are termag\'s');
    }
    if (!('value' in body)) return no(400, 'bad_value', 'Give the value as JSON');
    const value = body.value as PlainValue;
    try { toEngineVariable(value); } catch (err) { return no(400, 'bad_value', (err as Error).message); }
    // Merged with the attempt's sets as they are at the write, not as authorize read them: parallel sets all land.
    const fits = (sets: Record<string, PlainValue>) => Object.keys(sets).length <= VARS_MAX && Buffer.byteLength(JSON.stringify(sets)) <= VARS_MAX_BYTES;
    const added = await store.addSet(r.a.id, name, value, fits);
    if (added === 'too_much') return no(413, 'too_much', `At most ${VARS_MAX} variables and ${VARS_MAX_BYTES / 1024} KiB per step`);
    if (added === 'over') return no(409, 'attempt_over', 'This attempt is over');
    return ok({ set: name, applied: 'when the step completes' });
  }

  async function link(caller: ToolCaller, attemptId: string, lease: string | undefined, body: Record<string, unknown>): Promise<RouteResult> {
    const r = await authorize(caller, attemptId, lease);
    if ('status' in r) return r;
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    let parsed: URL | null = null;
    try { parsed = new URL(url); } catch { /* below */ }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || url.length > URL_MAX) return no(400, 'bad_url', 'Give an http(s) URL');
    const summary = typeof body.summary === 'string' ? body.summary.slice(0, 500) : `${r.a.activityId}: ${url}`;
    const rec = await store.addOutputRecord({ processId: r.a.processId, processInstanceId: r.a.processInstanceId, attemptId: r.a.id, url, summary });
    return ok({ record: rec.id, created: rec.created });
  }

  async function result(caller: ToolCaller, attemptId: string, lease: string | undefined, body: Record<string, unknown>): Promise<RouteResult> {
    const r = await authorize(caller, attemptId, lease);
    if ('status' in r) return r;
    const { a } = r;
    const outcome = typeof body.outcome === 'string' ? body.outcome.trim() : '';
    const allowed = allowedOutcomes(a.additions.outcomes);
    if (!allowed.includes(outcome)) return no(422, 'undeclared_outcome', `${outcome || '(none)'} is not one of this step's outcomes: ${allowed.join(', ')}`);
    // A step that chooses between outcomes says why (why.ts); one with a single way on may. The CLI that has --why
    // always sends the field (empty without it); a result with none comes from a CLI older than --why, which can't
    // give one, so it is taken with no reason rather than refused on every outcome.
    const legacyCli = body.why === undefined;
    if (legacyCli && (a.additions.outcomes ?? []).length >= WHY_REQUIRED_OUTCOMES) log(`${label(a)}: result without a why field (a termag CLI older than --why); kept with no reason`);
    const checked = legacyCli ? { ok: true as const, why: null } : checkWhy(body.why, a.additions.outcomes ?? []);
    if (!checked.ok) return no(checked.code === 'why_too_long' ? 413 : 422, checked.code, checked.error);
    const why = checked.why;
    // Claimed first, so a second `result`, an `ask` or the heartbeat can't act on it too.
    // resultAt orders the next step's reasons by when results were made; finishedAt is set only when the attempt ends.
    const claimed = await move(a, 'claimResult', { outcome, why, resultAt: now() });
    if (!claimed) return no(409, 'attempt_over', 'This attempt is over');
    try {
      // Read again once claimed: a `set` only lands on a running attempt, so every one that returned is in this read,
      // and the completed attempt keeps them.
      const fresh = await store.attempt(a.id);
      if (fresh) claimed.additions = fresh.additions;
      const sets = claimed.additions.sets ?? {};
      await engine.completeExternalTask(a.externalTaskId, { variables: toEngineVariables({ ...sets, outcome }) });
    } catch (err) {
      if (isGone(err)) {
        await move(claimed, 'lose', { outcome: null, why: null, resultAt: null }, { why: `complete refused: ${(err as Error).message}`, stopTurn: "the process step's lock is gone" });
        return no(409, 'lock_lost', "The step's lock is gone (it timed out, or the step ended); the result wasn't kept");
      }
      await move(claimed, 'release', { outcome: null, why: null, resultAt: null });
      throw err;
    }
    if (!(await move(claimed, 'completed'))) log(`${label(a)}: completed with ${outcome} in the engine, but its attempt had moved on`);
    else log(`${label(a)}: completed with ${outcome}`);
    await syncSession(a, r.run).catch(() => {});
    await linkLedger(a, r.run).catch(() => {});
    return ok({ completed: outcome, ...(why ? { why } : {}) });
  }

  async function ask(caller: ToolCaller, attemptId: string, lease: string | undefined, body: Record<string, unknown>): Promise<RouteResult> {
    const r = await authorize(caller, attemptId, lease);
    if ('status' in r) return r;
    const { a } = r;
    const text = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim().slice(0, TEXT_MAX) : '');
    const question = text('question');
    if (!question) return no(400, 'no_question', 'Give the question: --question <text>');
    const choices = normalizeChoices(body.choices);
    const details = { question, evidence: text('evidence'), recommendation: text('recommendation'), choices };
    const used = (await store.attemptsOfTask(a.externalTaskId)).filter((x) => x.state === 'asked').length;
    if (used >= MAX_ASKS) {
      // decisions.md: a fourth ask leaves the incident open as a `failure` (the steward's "same step failing" signal).
      const why = `asked a person more than ${MAX_ASKS} times; the last question: ${question}`;
      await failStep({ ...a, additions: { ...a.additions, ask: details } }, why, false);
      return no(409, 'ask_cap', `This step has asked ${MAX_ASKS} times already, so it is failed for a person to look at. End your turn.`);
    }
    const claimed = await move(a, 'claimAsk', { additions: { ...a.additions, ask: details } });
    if (!claimed) return no(409, 'attempt_over', 'This attempt is over');
    try {
      await raiseNeedsPerson(engine as unknown as OperatonClient, { id: a.externalTaskId }, details, { attemptId: a.id });
    } catch (err) {
      if (isGone(err)) {
        await move(claimed, 'lose', {}, { why: `needs_person refused: ${(err as Error).message}`, stopTurn: "the process step's lock is gone" });
        return no(409, 'lock_lost', "The step's lock is gone; the question wasn't asked");
      }
      await move(claimed, 'release', { additions: a.additions });
      throw err;
    }
    if (!(await move(claimed, 'asked'))) log(`${label(a)}: asked a person in the engine, but its attempt had moved on`);
    else log(`${label(a)}: asked a person (${used + 1} of ${MAX_ASKS})`);
    await linkLedger(a, r.run).catch(() => {});
    return ok({ asked: true, asks: { used: used + 1, max: MAX_ASKS } });
  }

  return { startStep, settleRun, heartbeat, archiveEnded, show, set, link, result, ask, authorize };
}

export type AgentSteps = ReturnType<typeof agentSteps>;

/** The answer a refetched step carries (for tests). */
export type { NeedsPersonAnswer, ExternalTask };
