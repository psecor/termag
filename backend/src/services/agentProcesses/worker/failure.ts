/**
 * How a step fails, and how it asks a person (
 * "Incidents"). Both go through the engine's `handleFailure`:
 *
 * - A real failure is retried with backoff, 30 s doubling twice per try up to
 *   30 min (30 s, 2 min, 8 min, 30 min), DEFAULT_RETRIES times. When the
 *   retries run out, or the failure can't be retried, the engine raises an
 *   incident of kind `failure`.
 * - `raiseNeedsPerson` fails the step with retries 0 at once: an incident of
 *   kind `needs_person`. The instance stops at the step; its boundary timers
 *   still fire. `answerNeedsPerson` sets the answer as a variable local to the
 *   step's execution and gives the task its retries back, so the worker fetches
 *   it again and its code sees the answer.
 *
 * Every call uses the one worker id (`termag-orchestrator`, engine/client.ts),
 * so any orchestrator process may fail or answer a task another locked.
 */
import { toEngineVariable, type Incident, type LockedExternalTask, type OperatonClient, type PlainValue } from '../engine';
import {
  FAILURE_DETAIL_MAX, incidentMessage, normalizeNeedsPerson, parseIncidentDetails, parseIncidentMessage,
  type IncidentDetails, type NeedsPersonDetails,
} from '../incidents';

/** Retries after the first failure: five tries in all. */
export const DEFAULT_RETRIES = 4;
export const RETRY_BACKOFF_FIRST_MS = 30_000;
export const RETRY_BACKOFF_MAX_MS = 30 * 60_000;

/** The wait before the next try after the `failure`-th failure (1-based). */
export function retryBackoffMs(failure: number): number {
  const n = Math.max(1, Math.floor(failure));
  return Math.min(RETRY_BACKOFF_FIRST_MS * 4 ** (n - 1), RETRY_BACKOFF_MAX_MS);
}

/**
 * Retries left after this failure. The engine's `retries` is null until the
 * first failure sets it, so null means a fresh task with `max` retries ahead.
 * Never more than `max`: a count set from outside the topic (an answer gives
 * the task its retries back) can't stretch the topic's budget.
 */
export function retriesAfterFailure(current: number | null, max: number): number {
  return Math.max(0, Math.min(max, (current ?? max + 1) - 1));
}

/** A step's failure that says whether a retry can help. */
export class TaskFailure extends Error {
  constructor(message: string, readonly retryable = true, readonly detail?: string) {
    super(message);
    this.name = 'TaskFailure';
  }
}

/** Thrown by a step's code to ask a person instead of completing. */
export class NeedsPerson extends Error {
  constructor(readonly details: NeedsPersonDetails) {
    super(details.question);
    this.name = 'NeedsPerson';
  }
}

type FailingTask = Pick<LockedExternalTask, 'id' | 'retries'>;

/**
 * Reports a real failure: retried with backoff until the retries run out, then
 * an incident of kind `failure`. Returns the retries left (0: an incident).
 */
export async function failTask(
  engine: OperatonClient,
  task: FailingTask,
  failure: { message: string; detail?: string; retryable?: boolean },
  opts: { retries?: number; backoffMs?: (failure: number) => number; now?: () => Date } = {},
): Promise<number> {
  const max = opts.retries ?? DEFAULT_RETRIES;
  const retryable = failure.retryable ?? true;
  const left = retryable ? retriesAfterFailure(task.retries, max) : 0;
  const nth = max + 1 - left;
  const details: IncidentDetails = {
    v: 1, kind: 'failure', message: failure.message, retryable,
    ...(failure.detail ? { detail: failure.detail.slice(0, FAILURE_DETAIL_MAX) } : {}),
    failedAt: (opts.now?.() ?? new Date()).toISOString(),
  };
  await engine.handleExternalTaskFailure(task.id, {
    errorMessage: incidentMessage('failure', failure.message),
    errorDetails: JSON.stringify(details),
    retries: left,
    retryTimeout: left > 0 ? (opts.backoffMs ?? retryBackoffMs)(nth) : 0,
  });
  return left;
}

/**
 * Asks a person: fails the step with retries 0 and the needs-person kind, so
 * the engine raises an incident there. The details are kept whole in the
 * failure's errorDetails, which `listProcessIncidents` reads back.
 */
export async function raiseNeedsPerson(
  engine: OperatonClient,
  task: Pick<LockedExternalTask, 'id'>,
  details: NeedsPersonDetails,
  opts: { now?: () => Date; attemptId?: string } = {},
): Promise<void> {
  const d = normalizeNeedsPerson(details);
  const body: IncidentDetails = {
    v: 1, kind: 'needs_person', ...d, raisedAt: (opts.now?.() ?? new Date()).toISOString(),
    ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
  };
  await engine.handleExternalTaskFailure(task.id, {
    errorMessage: incidentMessage('needs_person', d.question),
    errorDetails: JSON.stringify(body),
    retries: 0,
    retryTimeout: 0,
  });
}

/** The step-local variable a person's answer is kept in; every fetch asks for it. */
export const NEEDS_PERSON_ANSWER_VAR = 'termagNeedsPersonAnswer';

export interface NeedsPersonAnswer {
  answer: PlainValue;
  /** The question it answers, from the incident. */
  question: string;
  incidentId: string;
  /** The external task it answers: the step takes an answer only for its own task. */
  taskId: string;
  /** The person's user id; termag checks who may answer before it calls this (Q13). */
  answeredBy: string | null;
  answeredAt: string;
}

export function readNeedsPersonAnswer(v: PlainValue | undefined): NeedsPersonAnswer | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (typeof v.incidentId !== 'string' || !('answer' in v)) return null;
  return {
    answer: v.answer ?? null,
    question: typeof v.question === 'string' ? v.question : '',
    incidentId: v.incidentId,
    taskId: typeof v.taskId === 'string' ? v.taskId : '',
    answeredBy: typeof v.answeredBy === 'string' ? v.answeredBy : null,
    answeredAt: typeof v.answeredAt === 'string' ? v.answeredAt : '',
  };
}

export class NotNeedsPersonError extends Error {
  constructor(incidentId: string, why: string) {
    super(`incident ${incidentId}: ${why}`);
    this.name = 'NotNeedsPersonError';
  }
}

/**
 * Answers a needs-person incident: sets the answer as a variable local to the
 * step's execution, then resets the external task's retries, which resolves
 * the incident and lets the worker fetch the step again with the answer.
 * Refuses an incident that isn't termag's needs-person kind on an external task.
 */
export async function answerNeedsPerson(
  engine: OperatonClient,
  incident: Pick<Incident, 'id' | 'incidentType' | 'incidentMessage' | 'executionId' | 'configuration'>,
  answer: PlainValue,
  opts: {
    answeredBy?: string | null;
    /** The step's retry budget; else `retriesFor` its topic; else DEFAULT_RETRIES. */
    retries?: number;
    /** The topic's budget, as the worker's registry has it (`registry.get(topic)?.retries`). */
    retriesFor?: (topic: string) => number | undefined;
    now?: () => Date;
  } = {},
): Promise<NeedsPersonAnswer> {
  const { kind, summary } = parseIncidentMessage(incident.incidentMessage);
  if (kind !== 'needs_person') throw new NotNeedsPersonError(incident.id, `is kind ${kind}, not needs_person`);
  if (incident.incidentType !== 'failedExternalTask' || !incident.configuration) {
    throw new NotNeedsPersonError(incident.id, 'is not on an external task');
  }
  // The whole question is in the details; the message keeps only its start.
  const details = parseIncidentDetails(await engine.getExternalTaskErrorDetails(incident.configuration));
  const question = details?.kind === 'needs_person' ? details.question : summary;
  const value: NeedsPersonAnswer = {
    answer, question, incidentId: incident.id, taskId: incident.configuration,
    answeredBy: opts.answeredBy ?? null, answeredAt: (opts.now?.() ?? new Date()).toISOString(),
  };
  await engine.setExecutionLocalVariable(incident.executionId, NEEDS_PERSON_ANSWER_VAR, toEngineVariable(value as unknown as PlainValue));
  // A fresh task's budget for its topic: max retries means max + 1 tries.
  let max = opts.retries;
  if (max === undefined && opts.retriesFor) {
    const task = await engine.getExternalTask(incident.configuration);
    max = task ? opts.retriesFor(task.topicName) : undefined;
  }
  await engine.setExternalTaskRetries(incident.configuration, (max ?? DEFAULT_RETRIES) + 1);
  return value;
}
