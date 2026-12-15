/**
 * termag's REST client for Operaton, the Agent processes engine
 * The orchestrator is the
 * engine's only client: deployment, process definitions and instances,
 * messages, external tasks, user tasks, history and incidents all go through
 * here, over HTTP Basic as the engine's one user.
 *
 * Every call is a child span `termag.operaton.<op>` of whatever span is active
 * (a request, or the worker's `rootSpan`), with only the op and the status as
 * attributes: never a variable, a message body or the password.
 *
 * External-task calls use one worker id for every orchestrator process,
 * `termag-orchestrator` (plan v2, "Where the code still disagrees", item 4):
 * completion arrives on whichever process holds the box's socket, and the
 * engine accepts complete/extendLock/failure only from the id that locked the
 * task. The lock, not the id, keeps two attempts apart.
 *
 * Nothing here loops or polls; the worker (Q6) does.
 */

import type { OperatonConfig } from '../../../config/env';
import { withSpan } from '../../tracing/spans';
import type {
  ActivityInstance, CorrelateInput, CorrelateOutcome, CorrelationResult, DefinitionRef, Deployment,
  DeployInput, DeploymentWithDefinitions, EngineVariable, EngineVariables, EventSubscription, ExternalTask, ExternalTaskQuery,
  FailureInput, FetchAndLockInput, HistoricActivityInstance, HistoricDecisionInstance, HistoricProcessInstance,
  HistoricActivityInstanceQuery, HistoricDecisionInstanceQuery, HistoricProcessInstanceQuery, HistoricVariableInstance,
  HistoricVariableInstanceQuery, HistoricVariableUpdate, Incident, IncidentQuery, LockedExternalTask, VariableInstance, VariableInstanceQuery, Page, ProcessDefinition,
  ProcessDefinitionQuery, ProcessInstance, ProcessInstanceQuery, ProcessInstanceWithVariables, StartInput, Task,
  TaskQuery, IdentityLink, Job, JobQuery, HistoricIncident, HistoricTask, HistoricTaskQuery, HistoricIdentityLink, HistoricIdentityLinkQuery,
} from './types';

/**
 * The one external-task worker id every orchestrator process uses. Request
 * bodies set it after spreading the caller's input, so nothing a caller passes
 * can replace it.
 */
export const ENGINE_WORKER_ID = 'termag-orchestrator';

/** A request's default limit; `fetchAndLock` adds its long-poll time to it. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** A refusal or failure from the engine, or no answer at all (`status` 0). */
export class OperatonError extends Error {
  constructor(
    message: string,
    /** HTTP status; 0 when the engine never answered (network, timeout). */
    readonly status: number,
    /** The engine's exception type (`RestException`, `InvalidRequestException`, …), when it sent one. */
    readonly type: string | null,
    /** The client operation, e.g. `externalTask.complete`. */
    readonly op: string,
  ) {
    super(message);
    this.name = 'OperatonError';
  }

  get notFound(): boolean { return this.status === 404; }
}

/** Whether the engine refused a task's lock because its process instance is suspended (400 "… is suspended"). */
export const isSuspendedRefusal = (err: unknown): boolean => err instanceof OperatonError && err.status === 400 && /is suspended/i.test(err.message);

export interface OperatonClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Query = Record<string, string | number | boolean | Date | string[] | undefined>;
interface Call {
  op: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  query?: Query;
  json?: unknown;
  form?: FormData;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** The body as text, not JSON (`errorDetails` is text/plain). */
  text?: boolean;
}

// Operaton raises MismatchingMessageCorrelationException both when nothing
// matches and when several executions do (with `all` false); only the message
// tells them apart. ENGINE-13031 is the "several" case (2.2.2):
// "Cannot correlate a message with name 'x' to a single execution. 2 executions match …".
const MISMATCH = 'MismatchingMessageCorrelationException';
const NOTHING_MATCHES = 'No process definition or execution matches';
const SEVERAL_MATCH = /ENGINE-13031|to a single execution/;

/** A `Date` the way the engine writes and reads them: `2026-12-08T06:58:08.606+0000`. */
export function engineDate(d: Date): string {
  return d.toISOString().replace('Z', '+0000');
}

const seg = (s: string) => encodeURIComponent(s);

function definitionPath(ref: DefinitionRef): string {
  return 'id' in ref
    ? `/process-definition/${seg(ref.id)}`
    : `/process-definition/key/${seg(ref.key)}/tenant-id/${seg(ref.tenantId)}`;
}

function queryString(q: Query | undefined): string {
  if (!q) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) { if (v.length) p.set(k, v.join(',')); continue; }
    p.set(k, v instanceof Date ? engineDate(v) : String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

function sorted<Q extends { order?: 'asc' | 'desc' }>(q: Q, sortBy: string): Query {
  const { order, ...rest } = q;
  return { ...(rest as Query), sortBy, sortOrder: order ?? 'asc' };
}

/** Definitions read per page when suspending or resuming every version of a process. */
const SUSPEND_PAGE = 500;

export class OperatonClient {
  private readonly auth: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: OperatonConfig, opts: OperatonClientOptions = {}) {
    this.auth = `Basic ${Buffer.from(`${config.user}:${config.password}`).toString('base64')}`;
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The engine's version, e.g. `2.2.2`; also the cheapest authenticated check. */
  async version(): Promise<string> {
    return (await this.call<{ version: string }>({ op: 'version', method: 'GET', path: '/version' })).version;
  }

  // ── Deployment ─────────────────────────────────────────────────────────────

  /** `POST /deployment/create`, always into a tenant. */
  deploy(input: DeployInput): Promise<DeploymentWithDefinitions> {
    const form = new FormData();
    form.set('deployment-name', input.name);
    form.set('deployment-source', input.source ?? 'termag');
    form.set('tenant-id', input.tenantId);
    form.set('deploy-changed-only', String(input.deployChangedOnly ?? true));
    for (const r of input.resources) {
      const bytes = typeof r.content === 'string' ? new TextEncoder().encode(r.content) : r.content;
      form.set(r.name, new Blob([bytes], { type: 'application/octet-stream' }), r.name);
    }
    return this.call({ op: 'deployment.create', method: 'POST', path: '/deployment/create', form });
  }

  getDeployment(id: string): Promise<Deployment | null> {
    return this.orNull(this.call({ op: 'deployment.get', method: 'GET', path: `/deployment/${seg(id)}` }));
  }

  listDeployments(q: { tenantIdIn?: string[]; name?: string; source?: string } & Page = {}): Promise<Deployment[]> {
    return this.call({ op: 'deployment.list', method: 'GET', path: '/deployment', query: { ...q } });
  }

  /** With `cascade`, its instances and history go too (tests and teardown only). */
  async deleteDeployment(id: string, opts: { cascade?: boolean } = {}): Promise<void> {
    await this.call({ op: 'deployment.delete', method: 'DELETE', path: `/deployment/${seg(id)}`, query: { cascade: opts.cascade } });
  }

  // ── Process definition ─────────────────────────────────────────────────────

  listProcessDefinitions(q: ProcessDefinitionQuery & Page = {}): Promise<ProcessDefinition[]> {
    return this.call({ op: 'processDefinition.list', method: 'GET', path: '/process-definition', query: { ...q } });
  }

  /** By id, or the latest version of a key in a tenant. */
  getProcessDefinition(ref: DefinitionRef): Promise<ProcessDefinition | null> {
    return this.orNull(this.call({ op: 'processDefinition.get', method: 'GET', path: definitionPath(ref) }));
  }

  async getProcessDefinitionXml(ref: DefinitionRef): Promise<string | null> {
    const r = await this.orNull(this.call<{ bpmn20Xml: string }>({ op: 'processDefinition.xml', method: 'GET', path: `${definitionPath(ref)}/xml` }));
    return r?.bpmn20Xml ?? null;
  }

  /** Starts an instance and returns it with its variables (after the first wait state). */
  startProcessInstance(ref: DefinitionRef, input: StartInput = {}): Promise<ProcessInstanceWithVariables> {
    return this.call({
      op: 'processDefinition.start', method: 'POST', path: `${definitionPath(ref)}/start`,
      json: { businessKey: input.businessKey, variables: input.variables ?? {}, withVariablesInReturn: true },
    });
  }

  /**
   * Suspends or resumes the LATEST version of a process in its tenant, and (by
   * default) its instances: timers, jobs and fetches stop. Only the latest: the
   * engine's by-key form leaves older versions, and the instances still on
   * them, running. To stop a whole process use
   * setProcessSuspended. The engine needs the tenant: by key alone it matches
   * only definitions with no tenant.
   */
  async setProcessDefinitionSuspended(key: string, tenantId: string, suspended: boolean, opts: { includeProcessInstances?: boolean } = {}): Promise<void> {
    await this.call({
      op: 'processDefinition.suspend', method: 'PUT', path: `/process-definition/key/${seg(key)}/tenant-id/${seg(tenantId)}/suspended`,
      json: { suspended, includeProcessInstances: opts.includeProcessInstances ?? true },
    });
  }

  /** One definition version by id, and (by default) its instances. */
  async setProcessDefinitionSuspendedById(id: string, suspended: boolean, opts: { includeProcessInstances?: boolean } = {}): Promise<void> {
    await this.call({
      op: 'processDefinition.suspendById', method: 'PUT', path: `/process-definition/${seg(id)}/suspended`,
      json: { suspended, includeProcessInstances: opts.includeProcessInstances ?? true },
    });
  }

  /**
   * Every version of a process in its tenant, and (by default) every instance
   * on any of them: one call per version, so repeat it after a failure part-way.
   * It lists the versions not yet in the wanted state until there are none, so
   * a version deployed while it runs is set too. Answers how many it set.
   */
  async setProcessSuspended(key: string, tenantId: string, suspended: boolean, opts: { includeProcessInstances?: boolean } = {}): Promise<number> {
    const done = new Set<string>();
    for (;;) {
      // Always from the start: a version set drops out of the filter. Only `true` filters: the engine
      // ignores `suspended=false`, so a suspend asks for the active ones and a resume for the suspended ones.
      const pending = suspended ? { active: true as const } : { suspended: true as const };
      const defs = await this.listProcessDefinitions({ key, tenantIdIn: [tenantId], ...pending, sortBy: 'version', sortOrder: 'asc', maxResults: SUSPEND_PAGE });
      if (defs.length === 0) return done.size;
      const fresh = defs.filter((d) => !done.has(d.id));
      if (fresh.length === 0) throw new OperatonError(`operaton processDefinition.suspendById: ${defs.length} version(s) did not change state`, 500, null, 'processDefinition.suspendById');
      for (const d of fresh) { await this.setProcessDefinitionSuspendedById(d.id, suspended, opts); done.add(d.id); }
    }
  }

  // ── Process instance ───────────────────────────────────────────────────────

  /** A running (or suspended) instance; null once it has ended: read history then. */
  getProcessInstance(id: string): Promise<ProcessInstance | null> {
    return this.orNull(this.call({ op: 'processInstance.get', method: 'GET', path: `/process-instance/${seg(id)}` }));
  }

  listProcessInstances(q: ProcessInstanceQuery & Page = {}): Promise<ProcessInstance[]> {
    return this.call({ op: 'processInstance.list', method: 'GET', path: '/process-instance', query: { ...q } });
  }

  /** Serialized values stay serialized (`Object` is opaque base64). */
  getProcessInstanceVariables(id: string): Promise<EngineVariables | null> {
    return this.orNull(this.call({
      op: 'processInstance.variables', method: 'GET', path: `/process-instance/${seg(id)}/variables`,
      query: { deserializeValues: false },
    }));
  }

  /** `PUT /process-instance/{id}/variables/{name}`: one process variable. */
  async setProcessInstanceVariable(id: string, name: string, variable: EngineVariable): Promise<void> {
    await this.call({ op: 'processInstance.variable.set', method: 'PUT', path: `/process-instance/${seg(id)}/variables/${seg(name)}`, json: variable });
  }

  getActivityInstances(id: string): Promise<ActivityInstance | null> {
    return this.orNull(this.call({ op: 'processInstance.activities', method: 'GET', path: `/process-instance/${seg(id)}/activity-instances` }));
  }

  async deleteProcessInstance(id: string, opts: { skipCustomListeners?: boolean } = {}): Promise<void> {
    await this.call({
      op: 'processInstance.delete', method: 'DELETE', path: `/process-instance/${seg(id)}`,
      query: { skipCustomListeners: opts.skipCustomListeners ?? true },
    });
  }

  // ── Message ────────────────────────────────────────────────────────────────

  /**
   * Delivers a message to the instance (or start event) waiting for it:
   * `no-match` when none is (a refusal, or with `all` an empty list),
   * `ambiguous` when several are and `all` is false.
   * Any other refusal under the same exception throws: it's neither, so
   * holding the record and retrying it would be wrong.
   */
  async correlateMessage(input: CorrelateInput): Promise<CorrelateOutcome> {
    try {
      const results = await this.call<CorrelationResult[]>({
        op: 'message.correlate', method: 'POST', path: '/message',
        json: {
          messageName: input.messageName, businessKey: input.businessKey,
          ...(input.processInstanceId ? { processInstanceId: input.processInstanceId } : { tenantId: input.tenantId }),
          correlationKeys: input.correlationKeys, processVariables: input.processVariables,
          all: input.all ?? false, resultEnabled: true, variablesInResultEnabled: false,
        },
      });
      // With `all` the engine refuses nothing: no waiting execution is an empty list.
      if (results.length === 0) return { kind: 'no-match', message: `no execution waits for ${input.messageName}` };
      return { kind: 'correlated', results };
    } catch (err) {
      if (err instanceof OperatonError && err.status === 400 && err.message.includes(MISMATCH)) {
        if (err.message.includes(NOTHING_MATCHES)) return { kind: 'no-match', message: err.message };
        if (SEVERAL_MATCH.test(err.message)) return { kind: 'ambiguous', message: err.message };
      }
      throw err;
    }
  }

  /** Open waits for messages, for re-offering held records. */
  listMessageSubscriptions(q: { eventName?: string; processInstanceId?: string; tenantIdIn?: string[] } & Page = {}): Promise<EventSubscription[]> {
    return this.call({ op: 'eventSubscription.list', method: 'GET', path: '/event-subscription', query: { ...q, eventType: 'message' } });
  }

  // ── External task ──────────────────────────────────────────────────────────

  /**
   * Locks up to `maxTasks` tasks for `termag-orchestrator`. With
   * `asyncResponseTimeout` it long-polls; the request's own limit is that plus
   * the default timeout. Abort with `signal` to stop the worker.
   */
  fetchAndLock(input: FetchAndLockInput, signal?: AbortSignal): Promise<LockedExternalTask[]> {
    return this.call({
      op: 'externalTask.fetchAndLock', method: 'POST', path: '/external-task/fetchAndLock',
      json: { ...input, workerId: ENGINE_WORKER_ID },
      signal, timeoutMs: (input.asyncResponseTimeout ?? 0) + this.timeoutMs,
    });
  }

  async completeExternalTask(id: string, input: { variables?: EngineVariables; localVariables?: EngineVariables } = {}): Promise<void> {
    await this.call({ op: 'externalTask.complete', method: 'POST', path: `/external-task/${seg(id)}/complete`, json: { ...input, workerId: ENGINE_WORKER_ID } });
  }

  /** The retry policy: `retries` left and when to retry. At 0 the engine raises an incident. */
  async handleExternalTaskFailure(id: string, input: FailureInput): Promise<void> {
    await this.call({ op: 'externalTask.failure', method: 'POST', path: `/external-task/${seg(id)}/failure`, json: { ...input, workerId: ENGINE_WORKER_ID } });
  }

  /** A business error a boundary error event in the model catches. */
  async handleExternalTaskBpmnError(id: string, input: { errorCode: string; errorMessage?: string; variables?: EngineVariables }): Promise<void> {
    await this.call({ op: 'externalTask.bpmnError', method: 'POST', path: `/external-task/${seg(id)}/bpmnError`, json: { ...input, workerId: ENGINE_WORKER_ID } });
  }

  /** The lease's heartbeat: the lock now ends `newDuration` ms from now. */
  async extendExternalTaskLock(id: string, newDuration: number): Promise<void> {
    await this.call({ op: 'externalTask.extendLock', method: 'POST', path: `/external-task/${seg(id)}/extendLock`, json: { workerId: ENGINE_WORKER_ID, newDuration } });
  }

  async unlockExternalTask(id: string): Promise<void> {
    await this.call({ op: 'externalTask.unlock', method: 'POST', path: `/external-task/${seg(id)}/unlock` });
  }

  /** Sets retries again, which resolves the task's incident. */
  async setExternalTaskRetries(id: string, retries: number): Promise<void> {
    await this.call({ op: 'externalTask.retries', method: 'PUT', path: `/external-task/${seg(id)}/retries`, json: { retries } });
  }

  /**
   * The `errorDetails` of the task's last failure, as text: unlimited, where
   * `errorMessage` (and so the incident's message) is cut at 666 characters.
   * Null for an unknown task; empty when the failure gave none.
   */
  async getExternalTaskErrorDetails(id: string): Promise<string | null> {
    try {
      return await this.orNull(this.call<string>({ op: 'externalTask.errorDetails', method: 'GET', path: `/external-task/${seg(id)}/errorDetails`, text: true }));
    } catch (err) {
      // Unlike GET /external-task/:id (404), this endpoint answers a missing task with 500 NullValueException.
      if (err instanceof OperatonError && err.status === 500 && err.type === 'NullValueException') return null;
      throw err;
    }
  }

  /**
   * Whether the history has this external task completed: a task leaves the runtime when it is completed, and also
   * when a boundary event or a cancel removes it, so only its log tells the two apart. The log needs history level
   * full (operaton/configuration/production.yml).
   */
  async externalTaskCompleted(id: string): Promise<boolean> {
    const { count } = await this.call<{ count: number }>({
      op: 'history.externalTaskLog.count', method: 'GET', path: '/history/external-task-log/count', query: { externalTaskId: id, successLog: true },
    });
    return count > 0;
  }

  getExternalTask(id: string): Promise<ExternalTask | null> {
    return this.orNull(this.call({ op: 'externalTask.get', method: 'GET', path: `/external-task/${seg(id)}` }));
  }

  listExternalTasks(q: ExternalTaskQuery & Page = {}): Promise<ExternalTask[]> {
    return this.call({ op: 'externalTask.list', method: 'GET', path: '/external-task', query: { ...q } });
  }

  /**
   * `GET /external-task/topic-names`: the distinct topics that have tasks, whatever their number (the engine
   * filters by lock and retries only; it takes no tenant, so a caller fetching by tenant still gets only its own).
   */
  listExternalTaskTopicNames(q: { withLockedTasks?: boolean; withUnlockedTasks?: boolean; withRetriesLeft?: boolean } = {}): Promise<string[]> {
    return this.call({ op: 'externalTask.topicNames', method: 'GET', path: '/external-task/topic-names', query: { ...q } });
  }

  // ── Execution ──────────────────────────────────────────────────────────────

  /**
   * Sets one variable on an execution itself, not its parents: for an external
   * task's execution, a variable of that step only, gone when the step ends.
   */
  getExecutionLocalVariables(executionId: string): Promise<EngineVariables | null> {
    return this.orNull(this.call({ op: 'execution.localVariables', method: 'GET', path: `/execution/${seg(executionId)}/localVariables`, query: { deserializeValues: false } }));
  }

  async setExecutionLocalVariable(executionId: string, name: string, variable: EngineVariable): Promise<void> {
    await this.call({ op: 'execution.localVariable.set', method: 'PUT', path: `/execution/${seg(executionId)}/localVariables/${seg(name)}`, json: variable });
  }

  // ── User task ──────────────────────────────────────────────────────────────

  listTasks(q: TaskQuery & Page = {}): Promise<Task[]> {
    return this.call({ op: 'task.list', method: 'GET', path: '/task', query: { ...q } });
  }

  getTask(id: string): Promise<Task | null> {
    return this.orNull(this.call({ op: 'task.get', method: 'GET', path: `/task/${seg(id)}` }));
  }

  getTaskFormVariables(id: string): Promise<EngineVariables | null> {
    return this.orNull(this.call({ op: 'task.formVariables', method: 'GET', path: `/task/${seg(id)}/form-variables`, query: { deserializeValues: false } }));
  }

  /** Who the task is for: its candidate groups and users, and its assignee. */
  getTaskIdentityLinks(id: string): Promise<IdentityLink[] | null> {
    return this.orNull(this.call({ op: 'task.identityLinks', method: 'GET', path: `/task/${seg(id)}/identity-links` }));
  }

  /** Assigns the task to one user (null: nobody). termag checks who may before it calls this. */
  async setTaskAssignee(id: string, userId: string | null): Promise<void> {
    await this.call({ op: 'task.assignee', method: 'POST', path: `/task/${seg(id)}/assignee`, json: { userId } });
  }

  getTaskLocalVariables(id: string): Promise<EngineVariables | null> {
    return this.orNull(this.call({ op: 'task.localVariables', method: 'GET', path: `/task/${seg(id)}/localVariables`, query: { deserializeValues: false } }));
  }

  /** A variable of the task only, gone with it. */
  async setTaskLocalVariable(id: string, name: string, variable: EngineVariable): Promise<void> {
    await this.call({ op: 'task.localVariable.set', method: 'PUT', path: `/task/${seg(id)}/localVariables/${seg(name)}`, json: variable });
  }

  /** Answers a user task. termag checks who may answer before it calls this. */
  async submitTaskForm(id: string, variables: EngineVariables): Promise<void> {
    await this.call({ op: 'task.submitForm', method: 'POST', path: `/task/${seg(id)}/submit-form`, json: { variables } });
  }

  // ── History ────────────────────────────────────────────────────────────────

  /** User tasks, open and ended: what a late answer was for. */
  listHistoricTasks(q: HistoricTaskQuery & Page = {}): Promise<HistoricTask[]> {
    return this.call({ op: 'history.task.list', method: 'GET', path: '/history/task', query: { ...q } });
  }

  /** A task's identity-link changes, oldest first: who it was for when it opened, after it ends. */
  listHistoricIdentityLinks(q: HistoricIdentityLinkQuery & Page = {}): Promise<HistoricIdentityLink[]> {
    return this.call({ op: 'history.identityLinkLog.list', method: 'GET', path: '/history/identity-link-log', query: { ...q, sortBy: 'time', sortOrder: 'asc' } });
  }

  getHistoricProcessInstance(id: string): Promise<HistoricProcessInstance | null> {
    return this.orNull(this.call({ op: 'history.processInstance.get', method: 'GET', path: `/history/process-instance/${seg(id)}` }));
  }

  listHistoricProcessInstances(q: HistoricProcessInstanceQuery & Page = {}): Promise<HistoricProcessInstance[]> {
    // This endpoint names the business key filter differently.
    const { businessKey, byEndTime, ...rest } = q;
    return this.call({
      op: 'history.processInstance.list', method: 'GET', path: '/history/process-instance',
      query: { ...sorted(rest, byEndTime ? 'endTime' : 'startTime'), processInstanceBusinessKey: businessKey },
    });
  }

  /**
   * Every step, including ones a deadline interrupted (`canceled`), in the
   * order they happened (`occurrence`: steps in one millisecond keep their order).
   */
  listHistoricActivityInstances(q: HistoricActivityInstanceQuery & Page = {}): Promise<HistoricActivityInstance[]> {
    const { byEndTime, ...rest } = q;
    return this.call({ op: 'history.activityInstance.list', method: 'GET', path: '/history/activity-instance', query: sorted(rest, byEndTime ? 'endTime' : 'occurrence') });
  }

  /** Ordered by name, so a page is the same page on every read. */
  listHistoricVariableInstances(q: HistoricVariableInstanceQuery & Page = {}): Promise<HistoricVariableInstance[]> {
    return this.call({ op: 'history.variableInstance.list', method: 'GET', path: '/history/variable-instance', query: { ...sorted({ ...q, order: 'asc' as const }, 'variableName'), deserializeValues: false } });
  }

  /**
   * Every value a variable was given, oldest first. `activityInstanceId` is the step that set it, or the process
   * instance's id for a value it started with.
   */
  listHistoricVariableUpdates(q: HistoricVariableInstanceQuery & Page = {}): Promise<HistoricVariableUpdate[]> {
    return this.call({ op: 'history.detail.list', method: 'GET', path: '/history/detail', query: { ...sorted({ ...q, order: 'asc' as const }, 'time'), variableUpdates: true, deserializeValues: false } });
  }

  /** Which DMN rule fired, per evaluation. */
  listHistoricDecisionInstances(q: HistoricDecisionInstanceQuery & Page = {}): Promise<HistoricDecisionInstance[]> {
    return this.call({ op: 'history.decisionInstance.list', method: 'GET', path: '/history/decision-instance', query: sorted(q, 'evaluationTime') });
  }

  // ── Incident ───────────────────────────────────────────────────────────────

  /**
   * Live variables (task- and execution-local ones too), unparsed. One name has many rows, so they are ordered by the
   * activity instance each belongs to and then the name (a POST query, the only way to sort by two keys): a page is the
   * same page on every read, and paging past one misses none.
   */
  listVariableInstances(q: VariableInstanceQuery & Page = {}): Promise<VariableInstance[]> {
    const { firstResult, maxResults, ...criteria } = q;
    return this.call({
      op: 'variableInstance.list', method: 'POST', path: '/variable-instance', query: { firstResult, maxResults, deserializeValues: false },
      json: { ...criteria, sorting: [{ sortBy: 'activityInstanceId', sortOrder: 'asc' }, { sortBy: 'variableName', sortOrder: 'asc' }] },
    });
  }

  listIncidents(q: IncidentQuery & Page = {}): Promise<Incident[]> {
    return this.call({ op: 'incident.list', method: 'GET', path: '/incident', query: { ...q } });
  }

  /** Jobs, e.g. a step's boundary timers (`timers`, `activityId`): when its deadline falls. */
  listJobs(q: JobQuery & Page = {}): Promise<Job[]> {
    return this.call({ op: 'job.list', method: 'GET', path: '/job', query: { ...q } });
  }

  /** Incidents open and ended: what a late answer to a needs-person was for. */
  listHistoricIncidents(q: { incidentId?: string; processInstanceId?: string; tenantIdIn?: string[] } & Page = {}): Promise<HistoricIncident[]> {
    return this.call({ op: 'history.incident.list', method: 'GET', path: '/history/incident', query: { ...q } });
  }

  getIncident(id: string): Promise<Incident | null> {
    return this.orNull(this.call({ op: 'incident.get', method: 'GET', path: `/incident/${seg(id)}` }));
  }

  // ── Transport ──────────────────────────────────────────────────────────────

  private async orNull<T>(p: Promise<T>): Promise<T | null> {
    try { return await p; } catch (err) {
      if (err instanceof OperatonError && err.notFound) return null;
      throw err;
    }
  }

  private call<T>(c: Call): Promise<T> {
    return withSpan(`termag.operaton.${c.op}`, { 'termag.operaton.op': c.op }, async (span) => {
      const headers: Record<string, string> = { authorization: this.auth, accept: c.text ? 'text/plain, application/json' : 'application/json' };
      if (c.json !== undefined) headers['content-type'] = 'application/json';
      const deadline = AbortSignal.timeout(c.timeoutMs ?? this.timeoutMs);
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.config.restUrl}${c.path}${queryString(c.query)}`, {
          method: c.method, headers, redirect: 'error',
          body: c.form ?? (c.json !== undefined ? JSON.stringify(c.json) : undefined),
          signal: c.signal ? AbortSignal.any([c.signal, deadline]) : deadline,
        });
      } catch (err) {
        throw this.noAnswer(c, deadline, err);
      }
      span.setAttribute('http.response.status_code', res.status);
      // The body streams after the headers, so the deadline, the caller's
      // signal or a dropped connection can still end it here.
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        throw this.noAnswer(c, deadline, err);
      }
      if (!res.ok) {
        let type: string | null = null;
        let message = text.slice(0, 500);
        try {
          const body = JSON.parse(text) as { type?: string; message?: string };
          type = body.type ?? null;
          message = body.message ?? message;
        } catch { /* not JSON: keep the text */ }
        if (res.status === 401) message = 'unauthorized (check OPERATON_REST_PASSWORD)';
        throw new OperatonError(`operaton ${c.op}: ${res.status} ${message}`, res.status, type, c.op);
      }
      if (c.text) return text as T;
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        // A proxy in front of the engine can answer 2xx with a page of its own.
        throw new OperatonError(`operaton ${c.op}: ${res.status} answer is not JSON`, res.status, null, c.op);
      }
    });
  }

  /** No usable answer (network, timeout, abort, a body cut off): status 0. */
  private noAnswer(c: Call, deadline: AbortSignal, err: unknown): OperatonError {
    const why = deadline.aborted ? 'timed out' : c.signal?.aborted ? 'aborted' : (err as Error).message;
    return new OperatonError(`operaton ${c.op}: ${why}`, 0, null, c.op);
  }
}
