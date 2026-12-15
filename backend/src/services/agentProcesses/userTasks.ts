/**
 * Needs-you (plan-v2 Q13): what agent
 * processes are waiting on a person for, and the person's answers.
 *
 * An item is one of:
 *   question             an open user task (a BPMN question) for the person's project roles;
 *   needs_person         an agent step asking a person (Q6's incident);
 *   failure              a step that failed for good (retries out, asked too many times,
 *                        no checkout on a live box: Q7), or `incident` for any other engine incident;
 *   creator_unavailable  the process's creator left the project or lost the flag: it runs as
 *                        them (decisions.md), so its owners decide (T9-6 suspends it);
 *   suspended            a suspended process (a person, the steward or a cap), for a person to resume.
 *
 * Who: a question's candidate groups name the project's roles,
 * `project:<projectId>:editor` (editors and owners) or `project:<projectId>:owner`
 * (model.ts). termag resolves them from the project's members
 * (UserProjectMember, services/projectAccess.ts) and filters the engine's task
 * query by those group strings; nothing is synced into the engine. Incidents
 * go to the project's editors and owners; creator_unavailable to its owners.
 * Viewers see none of it. Every answer is checked against the person's role
 * now (not when the task opened), the item's answers and the flag, and only a
 * person answers: a box's own credential, or a CLI sign-in made on a box, is
 * refused.
 *
 * Answers:
 *   question      `choice` must be one of the task's declared answers; it goes to
 *                 `submit-form` as the variable `answer`. A `note` is free text, kept
 *                 as an `answer.note` record, never an answer.
 *   needs_person  `choice` (one of the step's choices, when it offered some) and/or
 *                 `text` (always allowed): the agent resumes with both (Q6, Q7).
 *   Too late      the task or incident is gone (its deadline took the default,
 *                 someone else answered): the answer becomes a `late-answer` record
 *                 on its instance (lateAnswers.ts), and nothing is sent to the engine.
 *                 Later steps see it as they see any record of the instance (the
 *                 brief, `show`). Only someone a question was for when it opened (its
 *                 candidate groups then, from the engine's identity-link history) who
 *                 still holds that role now may answer late. The engine completes a
 *                 task once, so an answer racing its deadline either completes it or is late.
 *
 * Routing:
 *   delegate  hands the item to one member who could answer it: only they (or a
 *             project owner) answer while it is theirs. `to: null` gives it back.
 *   forward   points one such member at it, with a note: it goes to the top of
 *             their list, and anyone who could answer still can.
 *   Both are kept on the step, a local variable `termagRouting` (the task's, or
 *   the incident's execution's); a question's delegate is also its engine assignee.
 *
 * Order (until the prioritizer agent sets priorities, decisions.md): forwarded to
 * the person first, then by priority (a task's engine priority; needs_person 100,
 * creator_unavailable 90, failure 70, suspended 60, incident 40), then by due date,
 * then oldest first.
 */
import type { RouteResult } from '../../routes/routeResult';
import type { SpaceRole } from '../spaces/spaceAccess';
import { roleAtLeast } from '../spaces/spaceAccess';
import {
  OperatonError, plainValue, toEngineVariable, toEngineVariables, type EngineVariables, type HistoricTask, type IdentityLink, type Incident,
  type OperatonClient, type PlainValue, type Task,
} from './engine';
import { creatorProblem, creatorProblemText, type CreatorDeps } from './creator';
import { chunked, definitionKeyOf, listIncidentsOf, mapLimit, parseIncidentDetails, parseIncidentMessage, type ProcessIncident } from './incidents';
import { candidateGroup, DISABLED, isPerson, parseCandidateGroup, refusal, type CandidateRole, type ProcessCaller, type Refusal } from './model';
import type { NewRecord, ProcessRow } from './processes';
import { definitionCache, type QuestionFacts } from './questions';
import { answerNeedsPerson, NotNeedsPersonError } from './worker/failure';

// ── Shapes ───────────────────────────────────────────────────────────────────

export type NeedsYouKind = 'question' | 'needs_person' | 'failure' | 'incident' | 'creator_unavailable' | 'suspended';

export interface Person { id: string; name: string; email: string | null }

export interface Forward { to: Person; by: Person; note: string; at: string; toYou: boolean }

export interface NeedsYouItem {
  /** `task:<id>`, `incident:<id>`, `process:<id>:creator` or `process:<id>:suspended`. */
  id: string;
  kind: NeedsYouKind;
  title: string;
  /** What is asked, in full; null for items that ask nothing (a failure). */
  question: string | null;
  /** What the person needs to decide it: the step's evidence, the task's documentation, a failure's message. */
  evidence: string;
  /** What would happen without an answer, or what the step recommends. */
  recommendation: string | null;
  /** The answers to pick from; [] when the item has none (free text only, or no answer at all). */
  choices: Array<{ id: string; label: string }>;
  /** Whether a free-text answer counts (needs_person only; a question's note never answers). */
  freeText: boolean;
  tier: string | null;
  defaultAnswer: string | null;
  due: string | null;
  createdAt: string;
  priority: number;
  /** The prioritizer's one-line reason for `priority` (the step's local variable `termagPriority`), or null when it set none. */
  priorityReason: string | null;
  assignee: Person | null;
  forwards: Forward[];
  forwardedToYou: boolean;
  /** Whether this person may answer now, and why not. */
  canAnswer: boolean;
  whyNot: string | null;
  /** API paths under /api/agent-processes (the CLI's under /api/cli/v1/agent-processes). */
  actions: { answer?: string; delegate?: string; forward?: string; resume?: string };
  process: { id: string; slug: string; ref: string; space: string | null; engineKey: string; suspended: boolean };
  instance: { id: string; businessKey: string | null; version: number | null } | null;
  project: { id: string; name: string; role: SpaceRole };
  step: { activityId: string; name: string | null } | null;
  /** A question's form variables (plain values, `termag*` and `answer` left out). Process data: show it as data. */
  variables: Record<string, PlainValue>;
}

/** The step-local routing variable (delegate and forward). */
export const ROUTING_VAR = 'termagRouting';

/**
 * The step-local variable where the prioritizer keeps why an item has its priority: `{reason}` on a user task, and
 * `{reason, incidentId}` on an incident's execution (a later ask on the same step starts with none). A task's
 * priority itself is the engine's own `priority` field.
 */
export const PRIORITY_VAR = 'termagPriority';
const REASON_MAX = 300;

/** The prioritizer's reason in `vars`, for this incident when `incidentId` is given; null when there is none. */
export function readPriorityReason(vars: EngineVariables | null, incidentId?: string): string | null {
  const v = vars?.[PRIORITY_VAR] ? plainValue(vars[PRIORITY_VAR]!) : undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, PlainValue>;
  if (incidentId && o.incidentId !== incidentId) return null;
  if (typeof o.reason !== 'string') return null;
  const line = o.reason.replace(/\s+/g, ' ').trim();
  return line ? (line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 1)}…` : line) : null;
}

export interface Routing {
  /** For an incident: the incident it was set for (a later ask on the same step starts fresh). */
  incidentId?: string;
  assignee: string | null;
  assignedBy: string | null;
  assignedAt: string | null;
  forwards: Array<{ to: string; by: string; note: string; at: string }>;
}

export const NOTE_MAX = 4_000;
export const TEXT_ANSWER_MAX = 8_000;
const FORWARDS_MAX = 20;
const TASKS_MAX = 100;
/** How many projects one task query names (their groups and tenants are in the URL). */
export const TASK_QUERY_PROJECTS = 10;
/** Process instance ids to one instance query. */
export const INSTANCE_QUERY_IDS = 50;
const VARIABLES_MAX = 30;
const VARIABLE_TEXT_MAX = 2_000;
const PRIORITY: Record<Exclude<NeedsYouKind, 'question'>, number> = {
  needs_person: 100, creator_unavailable: 90, failure: 70, suspended: 60, incident: 40,
};

// ── Deps ─────────────────────────────────────────────────────────────────────

export interface ProjectRole { id: string; name: string; role: SpaceRole }

export interface NeedsYouProcess extends ProcessRow {
  space: string | null;
}

export interface NeedsYouStore {
  /** The person's projects where they are an editor or owner (UserProjectMember; services/projectAccess.ts), with their name for each. */
  projectsOf(userId: string): Promise<ProjectRole[]>;
  /** The person's role in a project now, or null when they aren't a member. */
  roleIn(userId: string, projectId: string): Promise<SpaceRole | null>;
  /** The caller's role in a files space (the read-only cap applied), or null for none: processes.ts's gate on a process's files. */
  spaceRole(caller: ProcessCaller, spaceId: string): Promise<SpaceRole | null>;
  /** The processes of these projects. */
  processesOf(projectIds: string[]): Promise<NeedsYouProcess[]>;
  processByEngineKey(engineKey: string): Promise<NeedsYouProcess | null>;
  /** termag's version number of each deployed definition id. */
  versionsOf(definitionIds: string[]): Promise<Map<string, number>>;
  people(ids: string[]): Promise<Map<string, Person>>;
  /** A person by their id or email. */
  findPerson(ref: string): Promise<Person | null>;
  /** The reason the last suspension gave (its `process.suspended` record). */
  lastSuspension(processId: string): Promise<{ reason: string; actor: string; at: string } | null>;
  /** 'duplicate' when (processId, dedupeKey) exists. */
  addRecord(record: NewRecord): Promise<string | 'duplicate'>;
  /**
   * Run `run` while holding `key` across every orchestrator process (a database advisory lock), so two replicas'
   * changes to one item go one after another. Without it, only this process's are ordered.
   */
  withLock?<T>(key: string, run: () => Promise<T>): Promise<T>;
}

export type NeedsYouEngine = Pick<OperatonClient,
  | 'listTasks' | 'getTask' | 'getTaskIdentityLinks' | 'getTaskFormVariables' | 'getTaskLocalVariables' | 'setTaskLocalVariable'
  | 'setTaskAssignee' | 'submitTaskForm' | 'listHistoricTasks' | 'listHistoricIdentityLinks' | 'listIncidents' | 'getIncident' | 'listHistoricIncidents'
  | 'getExternalTaskErrorDetails' | 'getExecutionLocalVariables' | 'setExecutionLocalVariable' | 'setExternalTaskRetries'
  | 'getProcessDefinitionXml' | 'listProcessInstances' | 'listJobs'>;

/** A late answer, for its record. */
export interface LateAnswer {
  process: NeedsYouProcess;
  kind: 'question' | 'needs_person';
  /** The task's id, or the incident's. */
  itemId: string;
  activityId: string;
  stepName: string | null;
  /** What it asked: the question's name, or the step's question. */
  question: string | null;
  processInstanceId: string;
  choice: string | null;
  text: string | null;
  note: string | null;
  answeredBy: string;
  answeredAt: string;
  /** When and how the item ended (the engine's delete reason: `completed`, `deleted`, …). */
  endedAt: string | null;
  ended: string | null;
}

export interface LateAnswerResult {
  recordId: string;
}

/**
 * Where a late answer goes: a `late-answer` record on its instance.
 * `lateAnswers.ts` is the one used until records get their own entry point (Q9's `writeRecord`).
 */
export interface LateAnswerSink {
  record(a: LateAnswer): Promise<LateAnswerResult | 'duplicate'>;
}

export interface NeedsYouDeps {
  store: NeedsYouStore;
  engine: () => NeedsYouEngine | null;
  /** agent-processes-enabled for this person (`user` context). */
  enabled: (userId: string) => Promise<boolean>;
  lateAnswers: LateAnswerSink;
  /** A project's Needs-you changed through this service (an answer, a delegation, a forward): its people's lists re-read (needsYouFeed.ts). */
  changed?: (projectId: string, spaceId: string) => void;
  /** The list served a person items of these projects (needsYouFeed.ts keeps them to clear their page if they lose the files-space read). */
  served?: (userId: string, spaces: Array<{ projectId: string; spaceId: string }>) => void;
  now?: () => Date;
  log?: (line: string) => void;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const ok = <T>(body: T, status = 200): RouteResult<T> => ({ status, body });
const no = (r: Refusal, extra: Record<string, unknown> = {}): RouteResult => ({ status: r.status, body: { error: r.error, code: r.code, ...extra } });

const NOT_FOUND: Refusal = { status: 404, code: 'not_found', error: 'Nothing like that is waiting on you' };
const NOT_A_CANDIDATE: Refusal = { status: 403, code: 'not_a_candidate', error: "This question isn't for any of the project's roles, so no one in termag can answer it" };
/** A task's candidate links are logged in the transaction that opens it; this allows for the clock between its start time and theirs. */
const OPENED_SLACK_MS = 1_000;
const ENGINE_UNAVAILABLE: Refusal = { status: 503, code: 'engine_unavailable', error: 'The process engine is unavailable; try again shortly' };

function notAPerson(caller: ProcessCaller): Refusal {
  return {
    status: 403, code: 'not_a_person',
    error: caller.via === 'box'
      ? "A box's own credential can't answer for a person: answer from the browser or from `termag` signed in on a laptop"
      : 'This sign-in was made on a box, where every process can use it, so it can only read: answer from the browser or from `termag` signed in on a laptop',
  };
}

/** Another change to the same item held its lock past the wait: the person tries again. */
export class TurnBusyError extends Error {
  constructor() { super('Another change to this item is in progress'); }
}

function failure(err: unknown): RouteResult {
  if (err instanceof TurnBusyError) return no({ status: 503, code: 'busy', error: 'Another change to this item is in progress; try again in a moment' });
  if (err instanceof OperatonError) {
    if (err.status === 0 || err.status >= 500) return no(ENGINE_UNAVAILABLE);
    return no({ status: 502, code: 'engine_refused', error: `The process engine refused ${err.op}: ${err.message}` });
  }
  throw err;
}

function str(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

function readRouting(vars: EngineVariables | null, incidentId?: string): Routing {
  const v = vars?.[ROUTING_VAR] ? plainValue(vars[ROUTING_VAR]!) : undefined;
  const empty: Routing = { assignee: null, assignedBy: null, assignedAt: null, forwards: [] };
  if (!v || typeof v !== 'object' || Array.isArray(v)) return empty;
  const o = v as Record<string, PlainValue>;
  if (incidentId && o.incidentId !== incidentId) return empty;
  const forwards = Array.isArray(o.forwards) ? o.forwards.flatMap((f) => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return [];
    const x = f as Record<string, PlainValue>;
    return typeof x.to === 'string' && typeof x.by === 'string'
      ? [{ to: x.to, by: x.by, note: typeof x.note === 'string' ? x.note : '', at: typeof x.at === 'string' ? x.at : '' }] : [];
  }) : [];
  return {
    ...(incidentId ? { incidentId } : {}),
    assignee: typeof o.assignee === 'string' ? o.assignee : null,
    assignedBy: typeof o.assignedBy === 'string' ? o.assignedBy : null,
    assignedAt: typeof o.assignedAt === 'string' ? o.assignedAt : null,
    forwards,
  };
}

/** The role a question's candidate groups need in its project: editor when any group is the editors', owner when only the owners'; null when none is this project's. */
export function neededRole(links: IdentityLink[] | null, projectId: string): CandidateRole | null {
  const roles = (links ?? []).filter((l) => l.type === 'candidate' && l.groupId)
    .map((l) => parseCandidateGroup(l.groupId!)).filter((g) => g && g.projectId === projectId).map((g) => g!.role);
  if (roles.includes('editor')) return 'editor';
  return roles.includes('owner') ? 'owner' : null;
}

/** The groups a person with `role` in a project answers for. */
export function groupsFor(projectId: string, role: SpaceRole): string[] {
  if (role === 'owner') return [candidateGroup(projectId, 'editor'), candidateGroup(projectId, 'owner')];
  return role === 'editor' ? [candidateGroup(projectId, 'editor')] : [];
}

function plainVariables(vars: EngineVariables | null): Record<string, PlainValue> {
  const out: Record<string, PlainValue> = {};
  for (const [k, v] of Object.entries(vars ?? {})) {
    if (k === 'answer' || k.startsWith('termag')) continue;
    if (Object.keys(out).length >= VARIABLES_MAX) break;
    const p = plainValue(v);
    if (p === undefined) continue;
    out[k] = typeof p === 'string' && p.length > VARIABLE_TEXT_MAX ? `${p.slice(0, VARIABLE_TEXT_MAX - 1)}…` : p;
  }
  return out;
}

function byOrder() {
  return (a: NeedsYouItem, b: NeedsYouItem) =>
    Number(b.forwardedToYou) - Number(a.forwardedToYou)
    || b.priority - a.priority
    || (a.due ?? '￿').localeCompare(b.due ?? '￿')
    || a.createdAt.localeCompare(b.createdAt)
    || a.id.localeCompare(b.id);
}

const isGone = (err: unknown) => err instanceof OperatonError && (err.notFound || err.status === 404 || /cannot find task|task is null|no task|not found/i.test(err.message));
const isConflict = (err: unknown) => err instanceof OperatonError && (err.type === 'OptimisticLockingException' || /OptimisticLocking|was updated by another transaction/i.test(err.message));

// ── The service ──────────────────────────────────────────────────────────────

export function needsYou(deps: NeedsYouDeps) {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(`[AGENT-PROCESSES] ${line}`));
  const { store } = deps;
  const changed = (p: NeedsYouProcess) => {
    try { deps.changed?.(p.tenantId, p.spaceId); } catch (err) { log(`needs-you change push failed: ${err instanceof Error ? err.message : String(err)}`); }
  };
  const creatorDeps: CreatorDeps = { roleIn: (userId, projectId) => store.roleIn(userId, projectId), enabled: (userId) => deps.enabled(userId) };
  let factsOf: ReturnType<typeof definitionCache> | null = null;
  let factsEngine: NeedsYouEngine | null = null;

  function facts(engine: NeedsYouEngine, definitionId: string) {
    if (!factsOf || factsEngine !== engine) {
      factsEngine = engine;
      factsOf = definitionCache((id) => engine.getProcessDefinitionXml({ id }));
    }
    return factsOf(definitionId);
  }

  async function question(engine: NeedsYouEngine, definitionId: string, activityId: string): Promise<QuestionFacts | null> {
    return (await facts(engine, definitionId))?.questions.get(activityId) ?? null;
  }

  /** When the step's deadline (an interrupting boundary timer) fires, or null when it has none. */
  async function deadlineOf(engine: NeedsYouEngine, definitionId: string, activityId: string, processInstanceId: string): Promise<string | null> {
    const timers = (await facts(engine, definitionId))?.deadlines.get(activityId) ?? [];
    const due = (await Promise.all(timers.map((t) => engine.listJobs({ processInstanceId, activityId: t, timers: true, maxResults: 5 }))))
      .flat().map((j) => j.dueDate).filter((d): d is string => !!d).sort();
    return due[0] ?? null;
  }

  /** The flag and engine gate; a box's own credential is refused even reading (Needs-you is a person's). */
  async function gate(caller: ProcessCaller): Promise<{ engine: NeedsYouEngine } | { refused: RouteResult }> {
    const engine = deps.engine();
    if (!engine || !(await deps.enabled(caller.userId))) return { refused: no(DISABLED) };
    if (caller.via === 'box') return { refused: no(notAPerson(caller)) };
    return { engine };
  }

  function processRef(p: NeedsYouProcess): string {
    return p.space ? `${p.space}:${p.slug}` : p.id;
  }

  function processView(p: NeedsYouProcess): NeedsYouItem['process'] {
    return { id: p.id, slug: p.slug, ref: processRef(p), space: p.space, engineKey: p.engineKey, suspended: !!p.suspendedAt };
  }

  // ── The list ───────────────────────────────────────────────────────────────

  async function list(caller: ProcessCaller): Promise<RouteResult> {
    const g = await gate(caller);
    if ('refused' in g) return g.refused;
    const { engine } = g;
    try {
      const items = await itemsFor(engine, caller);
      return ok({ items, count: items.length, answerable: items.filter((i) => i.canAnswer).length });
    } catch (err) {
      return failure(err);
    }
  }

  /** All the open user tasks for the person's projects' groups , a few projects and TASKS_MAX rows to a query so the engine's URL and replies stay small. */
  async function openTasks(engine: NeedsYouEngine, projects: ProjectRole[]): Promise<Task[]> {
    const pageOf = async (chunk: ProjectRole[]): Promise<Task[]> => {
      const all: Task[] = [];
      for (;;) {
        const page = await engine.listTasks({
          candidateGroups: chunk.flatMap((p) => groupsFor(p.id, p.role)), includeAssignedTasks: true, tenantIdIn: chunk.map((p) => p.id),
          sortBy: 'created', sortOrder: 'asc', firstResult: all.length, maxResults: TASKS_MAX,
        });
        all.push(...page);
        if (page.length < TASKS_MAX) break;
      }
      return all;
    };
    return (await Promise.all(chunked(projects, TASK_QUERY_PROJECTS).map(pageOf))).flat();
  }

  /** The files spaces of the person's projects they can read (as the list does): what their Needs-you page can show. */
  async function readableSpaces(caller: ProcessCaller): Promise<Array<{ projectId: string; spaceId: string }>> {
    const projects = (await store.projectsOf(caller.userId)).filter((p) => roleAtLeast(p.role, 'editor'));
    if (!projects.length) return [];
    const ids = new Set(projects.map((p) => p.id));
    const inProjects = (await store.processesOf([...ids])).filter((p) => ids.has(p.tenantId));
    const spaces = new Map(inProjects.map((p) => [`${p.tenantId}\0${p.spaceId}`, p]));
    const readable = await Promise.all([...spaces.values()].map((p) => reads(caller, p)));
    return [...spaces.values()].filter((_, i) => readable[i]).map((p) => ({ projectId: p.tenantId, spaceId: p.spaceId }));
  }

  async function itemsFor(engine: NeedsYouEngine, caller: ProcessCaller): Promise<NeedsYouItem[]> {
    const userId = caller.userId;
    const projects = (await store.projectsOf(userId)).filter((p) => roleAtLeast(p.role, 'editor'));
    if (!projects.length) return [];
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const inProjects = (await store.processesOf(projects.map((p) => p.id))).filter((p) => projectById.has(p.tenantId));
    const readable = await Promise.all(inProjects.map((p) => reads(caller, p)));
    const processes = inProjects.filter((_, i) => readable[i]);
    deps.served?.(userId, processes.map((p) => ({ projectId: p.tenantId, spaceId: p.spaceId })));
    const byKey = new Map(processes.map((p) => [p.engineKey, p]));

    const [allTasks, incidents] = await Promise.all([
      processes.length ? openTasks(engine, projects) : Promise.resolve([] as Task[]),
      listIncidentsOf(engine, processes),
    ]);
    const known = allTasks.filter((t) => byKey.get(definitionKeyOf(t.processDefinitionId))?.tenantId === t.tenantId);
    // The TASKS_MAX listed are the ones forwarded or delegated to the person first, then the soonest by the due a person
    // sees: the task's, or else its step's deadline timer.
    const dueOf = new Map<string, string | null>();
    const localOf = new Map<string, EngineVariables | null>();
    await mapLimit(known, 8, async (t) => {
      const [due, local] = await Promise.all([
        t.due ? Promise.resolve(t.due) : deadlineOf(engine, t.processDefinitionId, t.taskDefinitionKey, t.processInstanceId),
        engine.getTaskLocalVariables(t.id),
      ]);
      dueOf.set(t.id, due);
      localOf.set(t.id, local);
    });
    const toCaller = (t: Task): boolean => {
      const r = readRouting(localOf.get(t.id) ?? null);
      return (t.assignee ?? r.assignee) === userId || r.forwards.some((f) => f.to === userId);
    };
    const dueMs = (t: Task): number => { const d = dueOf.get(t.id); return d ? Date.parse(d) : Number.POSITIVE_INFINITY; };
    const tasks = known.sort((a, b) => Number(toCaller(b)) - Number(toCaller(a)) || dueMs(a) - dueMs(b)).slice(0, TASKS_MAX);

    const instanceIds = [...new Set([...tasks.map((t) => t.processInstanceId), ...incidents.map((i) => i.processInstanceId)])];
    // A few ids to a query, so the engine's URL stays short however many items there are.
    const instances = (await Promise.all(chunked(instanceIds, INSTANCE_QUERY_IDS).map((ids) => engine.listProcessInstances({ processInstanceIds: ids, maxResults: ids.length })))).flat();
    const businessKeys = new Map(instances.map((i) => [i.id, i.businessKey ?? null]));
    const versions = await store.versionsOf([...new Set([...tasks.map((t) => t.processDefinitionId), ...incidents.map((i) => i.processDefinitionId)])]);

    const routed: Array<{ item: NeedsYouItem; routing: Routing }> = [];

    for (const t of tasks) {
      const p = byKey.get(definitionKeyOf(t.processDefinitionId));
      const project = p ? projectById.get(p.tenantId) : undefined;
      if (!p || !project || t.tenantId !== p.tenantId) continue;
      const local = localOf.get(t.id) ?? null;
      const [links, form, q] = await Promise.all([
        engine.getTaskIdentityLinks(t.id), engine.getTaskFormVariables(t.id),
        question(engine, t.processDefinitionId, t.taskDefinitionKey),
      ]);
      const due = dueOf.get(t.id) ?? null;
      const need = neededRole(links, p.tenantId);
      if (!need || !roleAtLeast(project.role, need)) continue;
      const routing = readRouting(local);
      routing.assignee = t.assignee ?? routing.assignee;
      const choices = (q?.choices ?? []).map((id) => ({ id, label: q?.labels[id] ?? id }));
      const def = q?.defaultAnswer ?? null;
      routed.push({
        routing,
        item: {
          id: `task:${t.id}`, kind: 'question', title: t.name ?? q?.name ?? t.taskDefinitionKey,
          question: t.name ?? q?.name ?? t.taskDefinitionKey,
          evidence: t.description ?? '',
          recommendation: q?.tier === '3' && def
            ? `If no one answers${due ? ` by ${due}` : ''}, it takes "${q.labels[def] ?? def}".`
            : q?.tier === '4' ? 'It waits for an answer, and escalates while it waits.' : null,
          choices, freeText: false, tier: q?.tier ?? null, defaultAnswer: def,
          due, createdAt: t.created, priority: t.priority, priorityReason: readPriorityReason(local),
          assignee: null, forwards: [], forwardedToYou: false, canAnswer: false, whyNot: null,
          actions: { answer: `/tasks/${t.id}/answer`, delegate: `/tasks/${t.id}/delegate`, forward: `/tasks/${t.id}/forward` },
          process: processView(p),
          instance: { id: t.processInstanceId, businessKey: businessKeys.get(t.processInstanceId) ?? null, version: versions.get(t.processDefinitionId) ?? null },
          project: { id: project.id, name: project.name, role: project.role },
          step: { activityId: t.taskDefinitionKey, name: t.name ?? q?.name ?? null },
          variables: plainVariables(form),
        },
      });
      if (!choices.length) routed[routed.length - 1]!.item.whyNot = 'This question declares no answers, so termag cannot answer it';
    }

    for (const i of incidents) {
      const p = byKey.get(definitionKeyOf(i.processDefinitionId));
      const project = p ? projectById.get(p.tenantId) : undefined;
      if (!p || !project) continue;
      const [local, due] = await Promise.all([
        engine.getExecutionLocalVariables(i.executionId),
        i.kind === 'needs_person' ? deadlineOf(engine, i.processDefinitionId, i.activityId, i.processInstanceId) : Promise.resolve(null),
      ]);
      const item = incidentItem(i, p, project, businessKeys.get(i.processInstanceId) ?? null, versions.get(i.processDefinitionId) ?? null);
      routed.push({ routing: readRouting(local, i.id), item: { ...item, due, priorityReason: readPriorityReason(local, i.id) } });
    }

    const items: NeedsYouItem[] = [];
    const people = await store.people([...new Set(routed.flatMap(({ routing: r }) => [r.assignee, ...r.forwards.flatMap((f) => [f.to, f.by])].filter((x): x is string => !!x)))]);
    const person = (id: string): Person => people.get(id) ?? { id, name: id, email: null };
    for (const { item, routing } of routed) {
      item.assignee = routing.assignee ? person(routing.assignee) : null;
      item.forwards = routing.forwards.map((f) => ({ to: person(f.to), by: person(f.by), note: f.note, at: f.at, toYou: f.to === userId }));
      item.forwardedToYou = routing.forwards.some((f) => f.to === userId);
      const answerable = item.kind === 'question' || item.kind === 'needs_person';
      if (answerable && !item.whyNot) {
        const theirs = routing.assignee && routing.assignee !== userId && item.project.role !== 'owner';
        item.canAnswer = isPerson(caller) && !theirs;
        item.whyNot = theirs ? `Delegated to ${person(routing.assignee!).name}` : !isPerson(caller) ? notAPerson(caller).error : null;
      }
      items.push(item);
    }

    // The processes themselves: a creator who can't run them, and suspensions.
    for (const p of processes) {
      const project = projectById.get(p.tenantId)!;
      // T9-6's check, the one its suspension makes, so the item and the suspension agree.
      // Read for an editor too when it's suspended: the resume is refused for everyone while the creator can't run it.
      const problem = project.role === 'owner' || p.suspendedAt ? await creatorProblem(creatorDeps, p) : null;
      if (problem && project.role === 'owner') {
        const creator = (await store.people([p.createdById])).get(p.createdById);
        items.push(processItem(p, project, 'creator_unavailable', {
          title: `${processRef(p)} can't run as ${creator?.name ?? 'its creator'}`,
          evidence: creatorProblemText(problem, creator?.name ?? 'its creator'),
          recommendation: problem === 'left_project'
            ? 'Add them back to the project, or make a copy of your own and retire this one. It can be resumed once they can run it.'
            : 'Turn agent processes on for them, or make a copy of your own and retire this one. It can be resumed once they can run it.',
        }));
      } else if (p.suspendedAt) {
        const why = await store.lastSuspension(p.id);
        items.push(processItem(p, project, 'suspended', {
          title: `${processRef(p)} is suspended`,
          evidence: suspendedEvidence(p, why, problem ? creatorProblemText(problem, (await store.people([p.createdById])).get(p.createdById)?.name ?? 'its creator') : null),
          recommendation: problem
            ? 'A project owner decides what happens next: the suspension stays until a person resumes it, once its creator can run it. No new instances start, and running ones wait at their next step.'
            : 'Look at why, then resume it: no new instances start, and running ones wait at their next step until then.',
        }, !problem));
      }
    }
    return items.sort(byOrder());
  }

  /** What the suspension says, and the creator's problem when it isn't already the reason given. */
  function suspendedEvidence(p: NeedsYouProcess, why: { actor: string; at: string; reason: string } | null, creatorText: string | null): string {
    const said = why ? `Suspended by ${why.actor} at ${why.at}${why.reason ? `: ${why.reason}` : ''}` : `Suspended at ${p.suspendedAt!.toISOString()}`;
    return creatorText && !said.includes(creatorText) ? `${said}. ${creatorText}` : said;
  }

  function incidentItem(i: ProcessIncident, p: NeedsYouProcess, project: ProjectRole, businessKey: string | null, version: number | null): NeedsYouItem {
    const base = {
      due: null, createdAt: i.createdAt, priorityReason: null, assignee: null, forwards: [], forwardedToYou: false, canAnswer: false, whyNot: null as string | null,
      tier: null, defaultAnswer: null, variables: {},
      process: processView(p),
      instance: { id: i.processInstanceId, businessKey, version },
      project: { id: project.id, name: project.name, role: project.role },
      step: { activityId: i.activityId, name: null },
    };
    if (i.kind === 'needs_person') {
      const np = i.needsPerson;
      return {
        ...base, id: `incident:${i.id}`, kind: 'needs_person', title: np?.question ?? i.message, question: np?.question ?? i.message,
        evidence: np?.evidence ?? '', recommendation: np?.recommendation || null,
        choices: (np?.choices ?? []).map((c) => ({ id: c, label: c })), freeText: true, priority: PRIORITY.needs_person,
        actions: { answer: `/incidents/${i.id}/answer`, delegate: `/incidents/${i.id}/delegate`, forward: `/incidents/${i.id}/forward` },
      };
    }
    const failed = i.kind === 'failure';
    return {
      ...base, id: `incident:${i.id}`, kind: failed ? 'failure' : 'incident',
      title: failed ? `A step failed: ${i.failure?.message ?? i.message}` : `The engine stopped a step: ${i.message}`,
      question: null,
      evidence: [i.failure?.message ?? i.message, i.failure?.detail].filter(Boolean).join('\n\n'),
      recommendation: failed && i.failure?.retryable === false
        ? "Retrying won't help until the step's configuration or its inputs change."
        : 'Fix the cause, then retry the step.',
      choices: [], freeText: false, priority: failed ? PRIORITY.failure : PRIORITY.incident,
      actions: { delegate: `/incidents/${i.id}/delegate`, forward: `/incidents/${i.id}/forward` },
    };
  }

  function processItem(p: NeedsYouProcess, project: ProjectRole, kind: 'creator_unavailable' | 'suspended', text: { title: string; evidence: string; recommendation: string }, canResume = true): NeedsYouItem {
    return {
      id: `process:${p.id}:${kind === 'suspended' ? 'suspended' : 'creator'}`, kind, title: text.title, question: null,
      evidence: text.evidence, recommendation: text.recommendation, choices: [], freeText: false, tier: null, defaultAnswer: null,
      due: null, createdAt: (p.suspendedAt ?? p.createdAt).toISOString(), priority: PRIORITY[kind], priorityReason: null,
      assignee: null, forwards: [], forwardedToYou: false, canAnswer: false, whyNot: null,
      // Resume only once the creator can run it again: before then the resume is refused (processes.ts `creatorRefusal`).
      // By id: a space ref is the creator's name for the space, which another owner may not resolve.
      actions: kind === 'suspended' && canResume ? { resume: `/${encodeURIComponent(p.id)}/resume` } : {},
      process: processView(p), instance: null, project: { id: project.id, name: project.name, role: project.role }, step: null, variables: {},
    };
  }

  /** Whether the files space lets the caller read: a personal project's owner can take a member off the space while the member keeps the project row. */
  async function reads(caller: ProcessCaller, p: NeedsYouProcess): Promise<boolean> {
    return refusal('read', caller, await store.spaceRole(caller, p.spaceId)) === null;
  }

  // ── Who may act on one item ────────────────────────────────────────────────

  type Target =
    | { kind: 'task'; task: Task; p: NeedsYouProcess; role: SpaceRole; need: CandidateRole; routing: Routing }
    | { kind: 'incident'; incident: Incident; p: NeedsYouProcess; role: SpaceRole; need: CandidateRole; routing: Routing };

  /** The item, and the caller's leave to act on it now; null target: it's gone (a late answer, maybe). */
  async function reach(engine: NeedsYouEngine, caller: ProcessCaller, kind: 'task' | 'incident', id: string): Promise<{ target: Target } | { gone: true } | { refused: RouteResult }> {
    if (!isPerson(caller)) return { refused: no(notAPerson(caller)) };
    if (kind === 'task') {
      const task = await engine.getTask(id);
      if (!task) return { gone: true };
      const p = await store.processByEngineKey(definitionKeyOf(task.processDefinitionId));
      if (!p || task.tenantId !== p.tenantId) return { refused: no(NOT_FOUND) };
      const role = await store.roleIn(caller.userId, p.tenantId);
      if (!role || !(await reads(caller, p))) return { refused: no(NOT_FOUND) };
      const need = neededRole(await engine.getTaskIdentityLinks(id), p.tenantId);
      if (!need) return { refused: no(NOT_A_CANDIDATE) };
      if (!roleAtLeast(role, need)) return { refused: no(forbidden(role, need)) };
      const routing = readRouting(await engine.getTaskLocalVariables(id));
      routing.assignee = task.assignee ?? routing.assignee;
      return { target: { kind, task, p, role, need, routing } };
    }
    const incident = await engine.getIncident(id);
    if (!incident) return { gone: true };
    const p = await store.processByEngineKey(definitionKeyOf(incident.processDefinitionId));
    if (!p || incident.tenantId !== p.tenantId) return { refused: no(NOT_FOUND) };
    const role = await store.roleIn(caller.userId, p.tenantId);
    if (!role || !(await reads(caller, p))) return { refused: no(NOT_FOUND) };
    if (!roleAtLeast(role, 'editor')) return { refused: no(forbidden(role, 'editor')) };
    const routing = readRouting(await engine.getExecutionLocalVariables(incident.executionId), incident.id);
    return { target: { kind, incident, p, role, need: 'editor', routing } };
  }

  function forbidden(role: SpaceRole, need: CandidateRole): Refusal {
    return { status: 403, code: 'forbidden', error: `You are ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role} of this project; this needs ${need === 'owner' ? 'an owner' : 'an editor or owner'}` };
  }

  function delegatedAway(t: Target, userId: string): Refusal | null {
    if (!t.routing.assignee || t.routing.assignee === userId || t.role === 'owner') return null;
    return { status: 403, code: 'delegated', error: 'This is delegated to someone else: they answer it, or a project owner does' };
  }

  // ── Answer ─────────────────────────────────────────────────────────────────

  async function answer(caller: ProcessCaller, kind: 'task' | 'incident', id: string, body: Record<string, unknown>): Promise<RouteResult> {
    const g = await gate(caller);
    if ('refused' in g) return g.refused;
    const { engine } = g;
    const choice = typeof body.choice === 'string' ? body.choice.trim() : null;
    const text = str(body.text, TEXT_ANSWER_MAX);
    const note = str(body.note, NOTE_MAX);
    if (body.choice !== undefined && body.choice !== null && typeof body.choice !== 'string') return no({ status: 400, code: 'invalid_request', error: 'choice is a string' });
    try {
      // An answer takes the item's routing turn, so it is checked against the
      // routing a delegation in this process has just written, and a second
      // answer finds the item answered and is kept as a late one.
      return await inRoutingTurn(`${kind}:${id}`, async () => {
        const r = await reach(engine, caller, kind, id);
        if ('refused' in r) return r.refused;
        if ('gone' in r) return late(engine, caller, kind, id, { choice, text, note });
        const t = r.target;
        const away = delegatedAway(t, caller.userId);
        if (away) return no(away);
        return t.kind === 'task' ? answerTask(engine, caller, t, { choice, text, note }) : answerIncident(engine, caller, t, { choice, text, note });
      });
    } catch (err) {
      return failure(err);
    }
  }

  async function answerTask(engine: NeedsYouEngine, caller: ProcessCaller, t: Extract<Target, { kind: 'task' }>, a: { choice: string | null; text: string | null; note: string | null }): Promise<RouteResult> {
    const q = await question(engine, t.task.processDefinitionId, t.task.taskDefinitionKey);
    const choices = q?.choices ?? [];
    if (a.text && !a.choice) return no({ status: 400, code: 'free_text_not_an_answer', error: `A question is answered by one of its answers (${choices.join(', ')}); free text goes in a note` }, { choices });
    if (!a.choice || !choices.includes(a.choice)) {
      return no({ status: 400, code: 'undeclared_choice', error: choices.length ? `Answer with one of: ${choices.join(', ')}` : 'This question declares no answers, so termag cannot answer it' }, { choices });
    }
    const at = now().toISOString();
    try {
      await engine.submitTaskForm(t.task.id, toEngineVariables({ answer: a.choice, termagAnsweredBy: caller.userId, termagAnsweredAt: at }));
    } catch (err) {
      // The deadline (or another person) got there first: the engine completes a task once.
      if ((isGone(err) || isConflict(err)) && !(await engine.getTask(t.task.id).catch(() => t.task))) return late(engine, caller, 'task', t.task.id, a);
      throw err;
    }
    log(`${t.p.engineKey}: ${caller.userId} answered task ${t.task.id} (${t.task.taskDefinitionKey}) with ${a.choice}`);
    changed(t.p);
    const noteId = a.note ? await noteRecord(t.p, caller.userId, { itemId: t.task.id, activityId: t.task.taskDefinitionKey, processInstanceId: t.task.processInstanceId, note: a.note, at }) : null;
    return ok({ answered: true, late: false, choice: a.choice, taskId: t.task.id, processInstanceId: t.task.processInstanceId, noteRecordId: noteId });
  }

  async function answerIncident(engine: NeedsYouEngine, caller: ProcessCaller, t: Extract<Target, { kind: 'incident' }>, a: { choice: string | null; text: string | null; note: string | null }): Promise<RouteResult> {
    const { kind } = parseIncidentMessage(t.incident.incidentMessage);
    if (kind !== 'needs_person') return no({ status: 409, code: 'not_a_question', error: "This incident doesn't ask anything: fix its cause and retry the step" });
    const raw = t.incident.configuration ? await engine.getExternalTaskErrorDetails(t.incident.configuration) : null;
    // Details gone along with the incident: it was answered or timed out while this was submitted.
    if (!raw && t.incident.configuration && !(await engine.getIncident(t.incident.id))) return late(engine, caller, 'incident', t.incident.id, a);
    const details = parseIncidentDetails(raw);
    const choices = details?.kind === 'needs_person' ? details.choices ?? [] : [];
    if (a.choice && !choices.includes(a.choice)) {
      return no({ status: 400, code: 'undeclared_choice', error: choices.length ? `Answer with one of: ${choices.join(', ')}, or in your own words (text)` : 'This step offered no choices: answer in your own words (text)' }, { choices });
    }
    if (!a.choice && !a.text) return no({ status: 400, code: 'no_answer', error: choices.length ? `Pick one of: ${choices.join(', ')}, or answer in your own words (text)` : 'Answer in your own words (text)' }, { choices });
    const value: PlainValue = { choice: a.choice, text: a.text };
    try {
      await answerNeedsPerson(engine as unknown as OperatonClient, t.incident, value, { answeredBy: caller.userId, now });
    } catch (err) {
      if (err instanceof NotNeedsPersonError) return no({ status: 409, code: 'not_a_question', error: err.message });
      if (isGone(err) && !(await engine.getIncident(t.incident.id).catch(() => t.incident))) return late(engine, caller, 'incident', t.incident.id, a);
      throw err;
    }
    log(`${t.p.engineKey}: ${caller.userId} answered incident ${t.incident.id} (${t.incident.activityId})`);
    changed(t.p);
    const at = now().toISOString();
    const noteId = a.note ? await noteRecord(t.p, caller.userId, { itemId: t.incident.id, activityId: t.incident.activityId, processInstanceId: t.incident.processInstanceId, note: a.note, at }) : null;
    return ok({ answered: true, late: false, choice: a.choice, text: a.text, incidentId: t.incident.id, processInstanceId: t.incident.processInstanceId, noteRecordId: noteId });
  }

  async function noteRecord(p: NeedsYouProcess, userId: string, n: { itemId: string; activityId: string; processInstanceId: string; note: string; at: string }): Promise<string | null> {
    const id = await store.addRecord({
      processId: p.id, kind: 'answer.note', direction: 'in', producer: `person:${userId}`, trust: 'person',
      keys: [`instance:${n.processInstanceId}`, `step:${n.activityId}`],
      payload: { itemId: n.itemId, activityId: n.activityId, processInstanceId: n.processInstanceId, note: n.note, by: userId, at: n.at },
      summary: `A note with an answer to ${n.activityId}`, dedupeKey: `answer.note:${n.itemId}:${userId}:${n.at}`,
    });
    return id === 'duplicate' ? null : id;
  }

  /** The item ended before the answer: a late-answer record, and the follow-up. */
  async function late(engine: NeedsYouEngine, caller: ProcessCaller, kind: 'task' | 'incident', id: string, a: { choice: string | null; text: string | null; note: string | null }): Promise<RouteResult> {
    let ended: { processDefinitionId: string; tenantId: string | null; activityId: string; name: string | null; question: string | null; processInstanceId: string; startTime: string | null; endTime: string | null; reason: string | null; configuration?: string | null } | null = null;
    if (kind === 'task') {
      const h: HistoricTask | undefined = (await engine.listHistoricTasks({ taskId: id, maxResults: 1 }))[0];
      if (h) ended = { processDefinitionId: h.processDefinitionId, tenantId: h.tenantId, activityId: h.taskDefinitionKey, name: h.name, question: h.name, processInstanceId: h.processInstanceId, startTime: h.startTime, endTime: h.endTime, reason: h.deleteReason };
    } else {
      const h = (await engine.listHistoricIncidents({ incidentId: id, maxResults: 1 }))[0];
      const m = h ? parseIncidentMessage(h.incidentMessage) : null;
      if (h && m?.kind === 'needs_person') {
        ended = { processDefinitionId: h.processDefinitionId, tenantId: h.tenantId, activityId: h.activityId, name: null, question: m.summary || null, processInstanceId: h.processInstanceId, startTime: null, endTime: h.endTime, reason: h.resolved ? 'resolved' : h.deleted ? 'deleted' : null, configuration: h.configuration };
      }
    }
    if (!ended) return no(NOT_FOUND);
    const p = await store.processByEngineKey(definitionKeyOf(ended.processDefinitionId));
    if (!p || ended.tenantId !== p.tenantId) return no(NOT_FOUND);
    const role = await store.roleIn(caller.userId, p.tenantId);
    if (!role || !(await reads(caller, p))) return no(NOT_FOUND);
    // Who it was for when it opened: a question's candidate groups then (the engine's identity-link history); a needs-person's editors and owners.
    const need = kind === 'task' ? neededRole(await openingGroups(engine, id, ended.startTime), p.tenantId) : 'editor';
    if (!need) return no(NOT_A_CANDIDATE);
    if (!roleAtLeast(role, need)) return no(forbidden(role, need));
    if (kind === 'task') {
      const choices = (await question(engine, ended.processDefinitionId, ended.activityId))?.choices ?? [];
      if (!a.choice || !choices.includes(a.choice)) return no({ status: 400, code: 'undeclared_choice', error: `Answer with one of: ${choices.join(', ')}` }, { choices });
    } else {
      // As on time, a choice is one the step offered. Once the step has ended its offered choices are usually gone with it:
      // the answer is then kept as the person gave it, which a record can be (it drives nothing). The external task keeps
      // only its last failure's details, so details raised after this ask ended belong to a later ask and don't count.
      const raw = ended.configuration ? await engine.getExternalTaskErrorDetails(ended.configuration) : null;
      const parsed = parseIncidentDetails(raw);
      const raisedAt = parsed?.kind === 'needs_person' ? Date.parse(parsed.raisedAt) : NaN;
      const endedAt = ended.endTime ? Date.parse(ended.endTime) : NaN;
      const details = parsed && Number.isFinite(raisedAt) && (!Number.isFinite(endedAt) || raisedAt <= endedAt) ? parsed : null;
      const choices = details?.kind === 'needs_person' ? details.choices ?? [] : [];
      if (details && a.choice && !choices.includes(a.choice)) {
        return no({ status: 400, code: 'undeclared_choice', error: choices.length ? `Answer with one of: ${choices.join(', ')}, or in your own words (text)` : 'This step offered no choices: answer in your own words (text)' }, { choices });
      }
      if (!a.choice && !a.text) return no({ status: 400, code: 'no_answer', error: 'Answer with a choice or in your own words (text)' });
    }
    const r = await deps.lateAnswers.record({
      process: p, kind: kind === 'task' ? 'question' : 'needs_person', itemId: id, activityId: ended.activityId, stepName: ended.name, question: ended.question,
      processInstanceId: ended.processInstanceId, choice: a.choice, text: a.text, note: a.note,
      answeredBy: caller.userId, answeredAt: now().toISOString(), endedAt: ended.endTime, ended: ended.reason,
    });
    if (r === 'duplicate') return no({ status: 409, code: 'late_answer_recorded', error: 'Your late answer to this is already recorded' });
    log(`${p.engineKey}: late answer from ${caller.userId} to ${kind} ${id}: record ${r.recordId}`);
    return ok({ answered: false, late: true, recordId: r.recordId, endedAt: ended.endTime, ended: ended.reason }, 202);
  }

  /**
   * The candidate groups a task had when it opened: the engine logs each
   * identity link it adds, and keeps the log after the task ends. Links added
   * after the task opened don't count.
   */
  async function openingGroups(engine: NeedsYouEngine, taskId: string, openedAt: string | null): Promise<IdentityLink[]> {
    const entries = await engine.listHistoricIdentityLinks({ taskId, type: 'candidate', maxResults: 50 });
    const until = openedAt ? Date.parse(openedAt) + OPENED_SLACK_MS : Infinity;
    const groups = new Set<string>();
    for (const l of entries) {
      if (!l.groupId || Date.parse(l.time) > until) continue;
      if (l.operationType === 'add') groups.add(l.groupId);
      else if (l.operationType === 'delete') groups.delete(l.groupId);
    }
    return [...groups].map((groupId) => ({ userId: null, groupId, type: 'candidate' }));
  }

  // ── Delegate and forward ───────────────────────────────────────────────────

  /** A member who could answer the item: a person with the role it needs in its project, the files space's read access, and the flag. */
  async function candidate(ref: unknown, t: Target): Promise<{ person: Person } | { refused: RouteResult }> {
    if (typeof ref !== 'string' || !ref.trim()) return { refused: no({ status: 400, code: 'invalid_request', error: 'to: name a person by their email or id' }) };
    const person = await store.findPerson(ref.trim());
    const role = person ? await store.roleIn(person.id, t.p.tenantId) : null;
    if (!person || !role || !roleAtLeast(role, t.need) || !(await reads({ userId: person.id, via: 'browser' }, t.p)) || !(await deps.enabled(person.id))) {
      return { refused: no({ status: 400, code: 'not_a_candidate', error: `${ref.trim()} can't answer this: it needs ${t.need === 'owner' ? 'an owner' : 'an editor or owner'} of the project with agent processes on` }) };
    }
    return { person };
  }

  /**
   * Routing is one engine variable, written whole, and an agent's answer is
   * another, and the engine has no compare-and-set for either. Changes to one
   * item are run one after another, each re-reading the item inside its turn,
   * so none overwrites another's: in this process by a queue, and across
   * orchestrator processes by the store's lock (`withLock`).
   */
  const routingTurns = new Map<string, Promise<unknown>>();
  async function inRoutingTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const before = routingTurns.get(key) ?? Promise.resolve();
    const locked = () => (store.withLock ? store.withLock(`needs-you:${key}`, run) : run());
    const mine = before.catch(() => undefined).then(locked);
    routingTurns.set(key, mine);
    try { return await mine; } finally { if (routingTurns.get(key) === mine) routingTurns.delete(key); }
  }

  async function currentRouting(engine: NeedsYouEngine, t: Target): Promise<Routing> {
    if (t.kind === 'task') {
      const routing = readRouting(await engine.getTaskLocalVariables(t.task.id));
      routing.assignee = (await engine.getTask(t.task.id))?.assignee ?? routing.assignee;
      return routing;
    }
    return readRouting(await engine.getExecutionLocalVariables(t.incident.executionId), t.incident.id);
  }

  async function saveRouting(engine: NeedsYouEngine, t: Target, routing: Routing): Promise<void> {
    const value = { ...routing } as unknown as PlainValue;
    if (t.kind === 'task') await engine.setTaskLocalVariable(t.task.id, ROUTING_VAR, toEngineVariable(value));
    else await engine.setExecutionLocalVariable(t.incident.executionId, ROUTING_VAR, toEngineVariable({ ...routing, incidentId: t.incident.id } as unknown as PlainValue));
  }

  async function delegate(caller: ProcessCaller, kind: 'task' | 'incident', id: string, body: Record<string, unknown>): Promise<RouteResult> {
    const g = await gate(caller);
    if ('refused' in g) return g.refused;
    const { engine } = g;
    try {
      const r = await reach(engine, caller, kind, id);
      if ('refused' in r) return r.refused;
      if ('gone' in r) return no({ status: 409, code: 'gone', error: 'This was already answered, or its deadline passed' });
      const reached = r.target;
      let to: Person | null = null;
      if (body.to !== null) {
        const c = await candidate(body.to, reached);
        if ('refused' in c) return c.refused;
        to = c.person;
      }
      const t = reached;
      const refused = await inRoutingTurn(`${kind}:${id}`, async () => {
        const fresh = { ...t, routing: await currentRouting(engine, t) } as Target;
        const away = delegatedAway(fresh, caller.userId);
        if (away) return away;
        const at = now().toISOString();
        const routing: Routing = { ...fresh.routing, assignee: to?.id ?? null, assignedBy: to ? caller.userId : null, assignedAt: to ? at : null };
        if (t.kind === 'task') await engine.setTaskAssignee(t.task.id, to?.id ?? null);
        await saveRouting(engine, t, routing);
        return null;
      });
      if (refused) return no(refused);
      changed(t.p);
      log(`${t.p.engineKey}: ${caller.userId} ${to ? `delegated ${kind} ${id} to ${to.id}` : `gave back ${kind} ${id}`}`);
      return ok({ delegated: !!to, assignee: to });
    } catch (err) {
      if (isGone(err)) return no({ status: 409, code: 'gone', error: 'This was already answered, or its deadline passed' });
      return failure(err);
    }
  }

  async function forward(caller: ProcessCaller, kind: 'task' | 'incident', id: string, body: Record<string, unknown>): Promise<RouteResult> {
    const g = await gate(caller);
    if ('refused' in g) return g.refused;
    const { engine } = g;
    try {
      const r = await reach(engine, caller, kind, id);
      if ('refused' in r) return r.refused;
      if ('gone' in r) return no({ status: 409, code: 'gone', error: 'This was already answered, or its deadline passed' });
      const t = r.target;
      const c = await candidate(body.to, t);
      if ('refused' in c) return c.refused;
      if (c.person.id === caller.userId) return no({ status: 400, code: 'invalid_request', error: "You can't forward something to yourself" });
      const note = str(body.note, NOTE_MAX) ?? '';
      const tooMany = await inRoutingTurn(`${kind}:${id}`, async () => {
        const fresh = await currentRouting(engine, t);
        if (fresh.forwards.length >= FORWARDS_MAX) return true;
        await saveRouting(engine, t, { ...fresh, forwards: [...fresh.forwards, { to: c.person.id, by: caller.userId, note, at: now().toISOString() }] });
        return false;
      });
      if (tooMany) return no({ status: 409, code: 'too_many_forwards', error: `This has been forwarded ${FORWARDS_MAX} times already` });
      changed(t.p);
      log(`${t.p.engineKey}: ${caller.userId} forwarded ${kind} ${id} to ${c.person.id}`);
      return ok({ forwarded: true, to: c.person });
    } catch (err) {
      if (isGone(err)) return no({ status: 409, code: 'gone', error: 'This was already answered, or its deadline passed' });
      return failure(err);
    }
  }

  return { list, answer, delegate, forward, itemsFor, readableSpaces };
}

export type NeedsYou = ReturnType<typeof needsYou>;
