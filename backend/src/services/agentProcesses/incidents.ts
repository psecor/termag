/**
 * termag's incidents. An Operaton
 * incident is how a process instance stops at a step: the external task's
 * retries reach 0. termag raises two kinds through that one path:
 *
 *   needs_person  an agent step (any step) asks a person: a question, its
 *                 evidence and a recommendation. Never drawn in the diagram;
 *                 boundary timers on the step still fire while it is open.
 *   failure       the step failed and its retries ran out (or it can't be
 *                 retried, such as a step whose configuration is wrong).
 *
 * The kind is the incident message's prefix, `termag:<kind>: `, so a plain
 * incident list (the engine's own, Q8's poller) tells them apart without
 * another call. The details are JSON in the failure's `errorDetails`, which has
 * no length limit (the message is cut at 666 characters), read back with
 * `GET /external-task/:id/errorDetails`. Any other incident (a failed job, a
 * failure some other worker reported) is kind `other`.
 *
 * Pure except `listProcessIncidents`, which reads the engine.
 */
import type { Incident, OperatonClient } from './engine';

export const INCIDENT_KINDS = ['needs_person', 'failure', 'other'] as const;
export type IncidentKind = typeof INCIDENT_KINDS[number];

/** What an agent step asks a person (decision "Every agent step can ask a person"). */
export interface NeedsPersonDetails {
  question: string;
  /** What the step found that the person needs to decide, as text (links, findings). */
  evidence: string;
  /** What the step would do, and why. */
  recommendation: string;
  /**
   * The answers the step offers, if any (`termag process ask --choice`). A
   * person picks one, or writes their own: free text is always allowed.
   */
  choices?: string[];
}

export interface FailureDetails {
  message: string;
  /** A stack or the engine's answer, for whoever debugs it. */
  detail?: string;
  /** False when retrying can't help (the step's configuration is wrong). */
  retryable: boolean;
}

/** The JSON in `errorDetails`; `v` versions the shape. */
export type IncidentDetails =
  /** `attemptId`: the agent step attempt that asked, so a leader that stopped mid-ask can tell its ask landed. */
  | ({ v: 1; kind: 'needs_person'; raisedAt: string; attemptId?: string } & NeedsPersonDetails)
  | ({ v: 1; kind: 'failure'; failedAt: string } & FailureDetails);

/** The engine keeps 666 characters of an external task's `errorMessage`. */
export const ENGINE_MESSAGE_MAX = 666;
export const QUESTION_MAX = 2_000;
export const EVIDENCE_MAX = 16_000;
export const RECOMMENDATION_MAX = 4_000;
export const FAILURE_DETAIL_MAX = 16_000;
export const CHOICES_MAX = 10;
export const CHOICE_MAX = 200;

/** A step's choices: trimmed, non-empty, unique, at most CHOICES_MAX of CHOICE_MAX characters. */
export function normalizeChoices(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const c of v) {
    if (typeof c !== 'string') continue;
    const t = c.replace(/\s+/g, ' ').trim().slice(0, CHOICE_MAX);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= CHOICES_MAX) break;
  }
  return out;
}

const PREFIX = /^termag:(needs_person|failure): /;

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Trims and bounds a needs-person; throws when it has no question. */
export function normalizeNeedsPerson(d: NeedsPersonDetails): NeedsPersonDetails {
  const question = String(d.question ?? '').trim();
  if (!question) throw new Error('needs_person needs a question');
  const choices = normalizeChoices(d.choices);
  return {
    question: clip(question, QUESTION_MAX),
    evidence: clip(String(d.evidence ?? '').trim(), EVIDENCE_MAX),
    recommendation: clip(String(d.recommendation ?? '').trim(), RECOMMENDATION_MAX),
    ...(choices.length ? { choices } : {}),
  };
}

/** The `errorMessage` (the incident's message) for a kind: `termag:<kind>: <summary>`, within the engine's limit. */
export function incidentMessage(kind: 'needs_person' | 'failure', summary: string): string {
  const head = `termag:${kind}: `;
  const one = summary.replace(/\s+/g, ' ').trim() || kind;
  return head + clip(one, ENGINE_MESSAGE_MAX - head.length);
}

/** The kind an incident message names, and the summary after it. */
export function parseIncidentMessage(message: string | null | undefined): { kind: IncidentKind; summary: string } {
  const m = PREFIX.exec(message ?? '');
  if (!m) return { kind: 'other', summary: message ?? '' };
  return { kind: m[1] as IncidentKind, summary: (message ?? '').slice(m[0].length) };
}

/** termag's details from `errorDetails`, or null for text that isn't ours. */
export function parseIncidentDetails(text: string | null | undefined): IncidentDetails | null {
  if (!text) return null;
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.v !== 1) return null;
  if (o.kind === 'needs_person' && typeof o.question === 'string') {
    return {
      v: 1, kind: 'needs_person', question: o.question,
      evidence: typeof o.evidence === 'string' ? o.evidence : '',
      recommendation: typeof o.recommendation === 'string' ? o.recommendation : '',
      choices: normalizeChoices(o.choices),
      raisedAt: typeof o.raisedAt === 'string' ? o.raisedAt : '',
      ...(typeof o.attemptId === 'string' ? { attemptId: o.attemptId } : {}),
    };
  }
  if (o.kind === 'failure' && typeof o.message === 'string') {
    return {
      v: 1, kind: 'failure', message: o.message, retryable: o.retryable !== false,
      ...(typeof o.detail === 'string' ? { detail: o.detail } : {}),
      failedAt: typeof o.failedAt === 'string' ? o.failedAt : '',
    };
  }
  return null;
}

/** One incident as termag's API answers it. */
export interface ProcessIncident {
  id: string;
  /** The definition (version) the instance runs. */
  processDefinitionId: string;
  tenantId: string | null;
  kind: IncidentKind;
  /** The message after its `termag:<kind>: ` prefix (the engine's whole message for `other`). */
  message: string;
  processInstanceId: string;
  activityId: string;
  /** The step's execution, where an answer is set. */
  executionId: string;
  /** For a failed external task, its id; null for other incident types. */
  externalTaskId: string | null;
  /** The engine's incident type, e.g. `failedExternalTask`. */
  incidentType: string;
  createdAt: string;
  needsPerson: (Required<NeedsPersonDetails> & { raisedAt: string }) | null;
  failure: (FailureDetails & { failedAt: string }) | null;
}

/** Joins an engine incident with the details read from its task. */
export function toProcessIncident(i: Incident, detailsText: string | null): ProcessIncident {
  const { kind, summary } = parseIncidentMessage(i.incidentMessage);
  const details = kind === 'other' ? null : parseIncidentDetails(detailsText);
  const externalTaskId = i.incidentType === 'failedExternalTask' ? i.configuration : null;
  return {
    id: i.id, processDefinitionId: i.processDefinitionId, tenantId: i.tenantId, kind, message: summary,
    processInstanceId: i.processInstanceId, activityId: i.activityId, executionId: i.executionId,
    externalTaskId, incidentType: i.incidentType, createdAt: i.incidentTimestamp,
    needsPerson: details?.kind === 'needs_person' && kind === 'needs_person'
      ? { question: details.question, evidence: details.evidence, recommendation: details.recommendation, choices: details.choices ?? [], raisedAt: details.raisedAt }
      : null,
    failure: details?.kind === 'failure' && kind === 'failure'
      ? { message: details.message, retryable: details.retryable, failedAt: details.failedAt, ...(details.detail ? { detail: details.detail } : {}) }
      : null,
  };
}

/** The most incidents one list returns (newest first). */
export const INCIDENTS_LIST_MAX = 100;

/** A definition id's key: Operaton's ids are `<key>:<version>:<uuid>`. */
export function definitionKeyOf(processDefinitionId: string): string {
  return processDefinitionId.split(':')[0] ?? processDefinitionId;
}

/**
 * The open incidents of several processes at once (Needs-you), newest first,
 * at most INCIDENTS_LIST_MAX, with termag's details for its own kinds.
 */
export async function listIncidentsOf(
  engine: Pick<OperatonClient, 'listIncidents' | 'getExternalTaskErrorDetails'>,
  processes: ReadonlyArray<{ engineKey: string; tenantId: string }>,
): Promise<ProcessIncident[]> {
  // The engine takes the keys and tenants in one GET's query string, so a long list goes in chunks: the URL stays short
  // however many processes a person has. Each chunk is sorted by the engine, so the newest INCIDENTS_LIST_MAX overall
  // are among the chunks' newest.
  const found = (await Promise.all(chunked(processes, INCIDENT_QUERY_PROCESSES).map((chunk) => engine.listIncidents({
    processDefinitionKeyIn: [...new Set(chunk.map((p) => p.engineKey))],
    tenantIdIn: [...new Set(chunk.map((p) => p.tenantId))],
    sortBy: 'incidentTimestamp', sortOrder: 'desc', maxResults: INCIDENTS_LIST_MAX,
  })))).flat();
  found.sort((a, b) => b.incidentTimestamp.localeCompare(a.incidentTimestamp));
  return mapLimit(found.slice(0, INCIDENTS_LIST_MAX), INCIDENT_DETAILS_CONCURRENCY, (i) => withDetails(engine, i));
}

/** How many processes one incident query names (its keys and tenants are in the URL). */
export const INCIDENT_QUERY_PROCESSES = 25;

/** `items` in runs of at most `size`. */
export function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The open incidents of one process (every version of its key, in its tenant),
 * newest first, with termag's details for its own kinds.
 */
export async function listProcessIncidents(
  engine: OperatonClient,
  process: { engineKey: string; tenantId: string },
  opts: { processInstanceId?: string } = {},
): Promise<ProcessIncident[]> {
  const incidents = await engine.listIncidents({
    processDefinitionKeyIn: [process.engineKey], tenantIdIn: [process.tenantId],
    ...(opts.processInstanceId ? { processInstanceId: opts.processInstanceId } : {}),
    // Sorted by the engine, so the page of 100 is the newest 100.
    sortBy: 'incidentTimestamp', sortOrder: 'desc', maxResults: INCIDENTS_LIST_MAX,
  });
  // A task deleted since (a timer fired) reads as no details (getExternalTaskErrorDetails gives null).
  // Any other failure fails the list: the route answers it 503, not as an incident without its details.
  return mapLimit(incidents, INCIDENT_DETAILS_CONCURRENCY, (i) => withDetails(engine, i));
}

/** An incident with the details read from its task. */
async function withDetails(engine: Pick<OperatonClient, 'getExternalTaskErrorDetails'>, i: Incident): Promise<ProcessIncident> {
  const { kind } = parseIncidentMessage(i.incidentMessage);
  const taskId = i.incidentType === 'failedExternalTask' ? i.configuration : null;
  const text = kind !== 'other' && taskId ? await engine.getExternalTaskErrorDetails(taskId) : null;
  return toProcessIncident(i, text);
}

/** How many incidents' details are read from the engine at once. */
export const INCIDENT_DETAILS_CONCURRENCY = 8;

/** Runs `fn` over `items`, `limit` at a time, keeping the order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}
