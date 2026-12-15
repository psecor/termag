/**
 * The shapes of Operaton's REST API that termag
 * uses, as Operaton 2.2 sends them. Only the fields termag reads are typed;
 * the engine sends more. Dates are the engine's own strings
 * (`2026-12-08T06:58:08.606+0000`); `engineDate` makes one.
 *
 * Vocabulary is the glossary's: a process definition is one deployed version
 * of a process (key `ap_<id>`), a process instance is one run of it.
 */

/** The type names the engine accepts and sends for a variable. */
export type EngineVariableType =
  | 'String' | 'Boolean' | 'Integer' | 'Long' | 'Short' | 'Double' | 'Date' | 'Null'
  | 'Json' | 'Xml' | 'Bytes' | 'File' | 'Object';

/**
 * One variable on the wire. `Object` values are Java-serialized (base64) and
 * opaque to termag, which only passes them back; a DMN `singleResult` comes back
 * as one. termag writes structured values as `Json` (a string).
 */
export interface EngineVariable {
  value: unknown;
  type?: EngineVariableType;
  valueInfo?: Record<string, unknown>;
}
export type EngineVariables = Record<string, EngineVariable>;

/** Paging for list queries (the engine's default is every row). */
export interface Page {
  firstResult?: number;
  maxResults?: number;
}

/** A plain value `toEngineVariables` can write: objects and arrays go as `Json`. */
export type PlainValue = string | number | boolean | null | PlainValue[] | { [key: string]: PlainValue };

// ── Deployment and process definition ────────────────────────────────────────

export interface ProcessDefinition {
  id: string;                 // `<key>:<version>:<uuid>`
  key: string;
  name: string | null;
  version: number;
  versionTag: string | null;
  deploymentId: string;
  resource: string;
  suspended: boolean;
  tenantId: string | null;
  historyTimeToLive: number | null;
}

export interface DecisionDefinition {
  id: string;
  key: string;
  name: string | null;
  version: number;
  deploymentId: string;
  resource: string;
  tenantId: string | null;
}

export interface Deployment {
  id: string;
  name: string | null;
  source: string | null;
  deploymentTime: string;
  tenantId: string | null;
}

/** `POST /deployment/create`'s answer: only what changed, with `deployChangedOnly`. */
export interface DeploymentWithDefinitions extends Deployment {
  deployedProcessDefinitions: Record<string, ProcessDefinition> | null;
  deployedDecisionDefinitions: Record<string, DecisionDefinition> | null;
}

/** A file in a deployment: a `.bpmn` or `.dmn` by name. */
export interface DeploymentResource {
  name: string;
  content: string | Uint8Array;
}

export interface DeployInput {
  name: string;
  /** The project's tenant (the UserProject id); every termag deployment has one. */
  tenantId: string;
  resources: DeploymentResource[];
  /** Where it came from, shown in Cockpit (default `termag`). */
  source?: string;
  /** Redeploy only resources whose bytes changed (default true). */
  deployChangedOnly?: boolean;
}

export interface ProcessDefinitionQuery {
  key?: string;
  tenantIdIn?: string[];
  latestVersion?: boolean;
  /** Only `true` narrows: the engine ignores `suspended=false`, and `active: true` is the active-only filter. */
  suspended?: true;
  active?: true;
  deploymentId?: string;
  /** The engine needs both or neither. */
  sortBy?: 'version' | 'id' | 'key';
  sortOrder?: 'asc' | 'desc';
}

/** Which definition: by id, or the latest version of a key in a tenant. */
export type DefinitionRef = { id: string } | { key: string; tenantId: string };

// ── Process instance ─────────────────────────────────────────────────────────

export interface ProcessInstance {
  id: string;
  definitionId: string;
  definitionKey?: string;     // on start; not on GET
  businessKey: string | null;
  ended: boolean;
  suspended: boolean;
  tenantId: string | null;
}

export interface ProcessInstanceWithVariables extends ProcessInstance {
  variables: EngineVariables;
}

export interface StartInput {
  businessKey?: string;
  variables?: EngineVariables;
}

export interface ProcessInstanceQuery {
  /** Comma-joined by the client. */
  processInstanceIds?: string[];
  processDefinitionKey?: string;
  processDefinitionId?: string;
  businessKey?: string;
  tenantIdIn?: string[];
  active?: boolean;
  suspended?: boolean;
  withIncident?: boolean;
}

/** Where the tokens are: `GET /process-instance/{id}/activity-instances`. */
export interface ActivityInstance {
  id: string;
  parentActivityInstanceId: string | null;
  activityId: string;
  activityType: string;
  activityName: string | null;
  processInstanceId: string;
  processDefinitionId: string;
  childActivityInstances: ActivityInstance[];
  childTransitionInstances: unknown[];
  executionIds: string[];
  incidentIds: string[];
}

// ── Message ──────────────────────────────────────────────────────────────────

export interface CorrelateInput {
  messageName: string;
  /** Required unless `processInstanceId` is set; the engine refuses both together (ENGINE-13028). */
  tenantId?: string;
  /** Deliver to this instance only (its wait for `messageName`). */
  processInstanceId?: string;
  businessKey?: string;
  /** Variable equality the waiting execution must match. */
  correlationKeys?: EngineVariables;
  /** Set on the instance that receives the message. */
  processVariables?: EngineVariables;
  /** Correlate every match, not exactly one (two waits on one key). */
  all?: boolean;
}

export interface CorrelationResult {
  resultType: 'Execution' | 'ProcessDefinition';
  execution: { id: string; processInstanceId: string; ended: boolean; tenantId: string | null } | null;
  processInstance: ProcessInstance | null;
}

/**
 * The engine refuses a message nothing waits for (it buffers none), so
 * `no-match` is an expected answer, not an error: the caller holds the record
 * and re-offers it when a wait opens. With `all`, where the engine answers
 * an empty list instead of refusing, the client reports that as `no-match` too.
 *
 * `ambiguous` is the other refusal under the same exception: more than one
 * execution matched and `all` was false. Holding the record would never
 * deliver it, so the caller narrows the correlation or sends it with `all`.
 */
export type CorrelateOutcome =
  | { kind: 'correlated'; results: CorrelationResult[] }
  | { kind: 'no-match'; message: string }
  | { kind: 'ambiguous'; message: string };

/** An open wait: `GET /event-subscription?eventType=message`. */
export interface EventSubscription {
  id: string;
  eventType: 'message' | 'signal' | 'compensate' | 'conditional';
  eventName: string;
  executionId: string;
  processInstanceId: string;
  activityId: string;
  tenantId: string | null;
  createdDate: string;
}

// ── External task ────────────────────────────────────────────────────────────

export interface FetchTopic {
  topicName: string;
  /** How long the lock (the attempt's lease) lasts, ms. */
  lockDuration: number;
  tenantIdIn?: string[];
  /** Only these variables (default: all). */
  variables?: string[];
  processDefinitionKeyIn?: string[];
  /** Include the element's `operaton:properties`. */
  includeExtensionProperties?: boolean;
}

export interface FetchAndLockInput {
  topics: FetchTopic[];
  maxTasks: number;
  /** Long-poll: hold the request up to this long (ms) when nothing is ready. */
  asyncResponseTimeout?: number;
  usePriority?: boolean;
}

export interface LockedExternalTask {
  id: string;
  topicName: string;
  workerId: string;
  activityId: string;
  activityInstanceId: string;
  executionId: string;
  processInstanceId: string;
  processDefinitionId: string;
  processDefinitionKey: string;
  businessKey: string | null;
  tenantId: string | null;
  lockExpirationTime: string;
  createTime: string;
  /** null until the first failure sets them. */
  retries: number | null;
  errorMessage: string | null;
  priority: number;
  variables: EngineVariables;
  extensionProperties: Record<string, string>;
}

export interface ExternalTask {
  id: string;
  topicName: string;
  workerId: string | null;
  activityId: string;
  activityInstanceId: string;
  executionId: string;
  processInstanceId: string;
  processDefinitionId: string;
  processDefinitionKey: string;
  businessKey: string | null;
  tenantId: string | null;
  lockExpirationTime: string | null;
  retries: number | null;
  errorMessage: string | null;
  suspended: boolean;
  priority: number;
}

export interface ExternalTaskQuery {
  topicName?: string;
  processInstanceId?: string;
  activityId?: string;
  tenantIdIn?: string[];
  locked?: boolean;
  /** Only tasks no worker holds. (`locked=false` is not a filter in the engine's REST.) */
  notLocked?: boolean;
  active?: boolean;
  withRetriesLeft?: boolean;
  noRetriesLeft?: boolean;
}

export interface FailureInput {
  errorMessage: string;
  errorDetails?: string;
  /** What's left; 0 raises an incident. */
  retries: number;
  /** When the task can be fetched again, ms. */
  retryTimeout: number;
}

// ── User task ────────────────────────────────────────────────────────────────

export interface Task {
  id: string;
  name: string | null;
  taskDefinitionKey: string;  // the user task's element id
  processInstanceId: string;
  processDefinitionId: string;
  executionId: string;
  assignee: string | null;
  created: string;
  due: string | null;
  followUp: string | null;
  priority: number;
  description: string | null;
  formKey: string | null;
  tenantId: string | null;
  suspended: boolean;
}

export interface TaskQuery {
  processInstanceId?: string;
  processDefinitionKey?: string;
  taskDefinitionKey?: string;
  candidateGroup?: string;
  /** Tasks with a candidate group among these (the engine's comma list). */
  candidateGroups?: string[];
  /** With a candidate-group filter, also tasks someone is assigned (the engine leaves them out by default). */
  includeAssignedTasks?: boolean;
  tenantIdIn?: string[];
  sortBy?: 'dueDate' | 'created' | 'priority';
  sortOrder?: 'asc' | 'desc';
}

/** Who a user task is for: a candidate group or user, or its assignee. */
export interface IdentityLink {
  userId: string | null;
  groupId: string | null;
  type: 'candidate' | 'assignee' | 'owner' | string;
}

export interface HistoricTask {
  id: string;
  name: string | null;
  taskDefinitionKey: string;
  processInstanceId: string;
  processDefinitionId: string;
  processDefinitionKey: string;
  executionId: string;
  assignee: string | null;
  startTime: string;
  endTime: string | null;
  /** `completed`, `deleted` (a boundary timer cancelled it), … */
  deleteReason: string | null;
  tenantId: string | null;
}

export interface HistoricTaskQuery {
  taskId?: string;
  processInstanceId?: string;
  tenantIdIn?: string[];
}

/** One change to a task's identity links, as the engine logged it (`/history/identity-link-log`; history level full). */
export interface HistoricIdentityLink {
  id: string;
  time: string;
  /** `candidate`, `assignee`, `owner`, … */
  type: string;
  userId: string | null;
  groupId: string | null;
  taskId: string | null;
  /** `add` or `delete`. */
  operationType: string;
  tenantId: string | null;
}

export interface HistoricIdentityLinkQuery {
  taskId?: string;
  type?: string;
}

// ── History ──────────────────────────────────────────────────────────────────

export interface HistoricProcessInstance {
  id: string;
  businessKey: string | null;
  processDefinitionId: string;
  processDefinitionKey: string;
  processDefinitionVersion: number;
  startTime: string;
  endTime: string | null;
  durationInMillis: number | null;
  startActivityId: string | null;
  deleteReason: string | null;
  tenantId: string | null;
  state: 'ACTIVE' | 'SUSPENDED' | 'COMPLETED' | 'EXTERNALLY_TERMINATED' | 'INTERNALLY_TERMINATED';
}

export interface HistoricActivityInstance {
  id: string;
  parentActivityInstanceId: string | null;
  activityId: string;
  activityName: string | null;
  activityType: string;
  processInstanceId: string;
  processDefinitionId: string;
  executionId: string;
  taskId: string | null;
  assignee: string | null;
  startTime: string;
  endTime: string | null;
  durationInMillis: number | null;
  /** Interrupted, e.g. by a deadline timer. */
  canceled: boolean;
  completeScope: boolean;
  tenantId: string | null;
}

export interface HistoricVariableInstance {
  id: string;
  name: string;
  type: EngineVariableType;
  value: unknown;
  valueInfo: Record<string, unknown>;
  processInstanceId: string;
  activityInstanceId: string | null;
  createTime: string;
  state: 'CREATED' | 'DELETED';
  tenantId: string | null;
}

/** One value a variable was given (`/history/detail` with variableUpdates). */
export interface HistoricVariableUpdate {
  id: string;
  type: 'variableUpdate';
  variableName: string;
  variableInstanceId: string;
  variableType: EngineVariableType;
  value: unknown;
  processInstanceId: string;
  /** The step that set it; the process instance's id for a value the instance started with. */
  activityInstanceId: string | null;
  time: string;
  revision: number;
  tenantId: string | null;
}

export interface HistoricDecisionInstance {
  id: string;
  decisionDefinitionKey: string;
  processInstanceId: string | null;
  activityId: string | null;
  evaluationTime: string;
  tenantId: string | null;
}

/**
 * History filters. Each history endpoint takes its own set, and the engine
 * ignores a parameter it doesn't know (it filters nothing and says nothing),
 * so each query here lists only what its endpoint honours.
 */
interface TimeWindow {
  startedAfter?: Date;
  finishedAfter?: Date;
  /** By start time, oldest first (default) or newest first. */
  order?: 'asc' | 'desc';
}

export interface HistoricProcessInstanceQuery extends TimeWindow {
  /** Only instances still running (or suspended); `finished`, only ended ones. */
  unfinished?: boolean;
  finished?: boolean;
  /** Sort by end time rather than start time: for the instances that ended most recently. */
  byEndTime?: boolean;
  processInstanceId?: string;
  processDefinitionKey?: string;
  businessKey?: string;
  tenantIdIn?: string[];
}

/** No `processDefinitionKey`: this endpoint ignores it. */
export interface HistoricActivityInstanceQuery extends TimeWindow {
  /** Only steps still open (where an instance is now); `finished`, only ended ones. */
  unfinished?: boolean;
  finished?: boolean;
  /** Sort by end time rather than by occurrence (start order): for paging through steps by when they ended. */
  byEndTime?: boolean;
  processInstanceId?: string;
  processDefinitionId?: string;
  /** One kind of step: `noneEndEvent`, `userTask`, … */
  activityType?: string;
  tenantIdIn?: string[];
}

export interface HistoricVariableInstanceQuery {
  processInstanceId?: string;
  /** Comma-joined by the client. */
  processInstanceIdIn?: string[];
  variableName?: string;
  processDefinitionKey?: string;
  tenantIdIn?: string[];
}

export interface HistoricDecisionInstanceQuery {
  processInstanceId?: string;
  tenantIdIn?: string[];
  /** By evaluation time. */
  order?: 'asc' | 'desc';
}

// ── Incident ─────────────────────────────────────────────────────────────────

export interface Incident {
  id: string;
  incidentType: 'failedExternalTask' | 'failedJob' | string;
  incidentTimestamp: string;
  incidentMessage: string | null;
  processInstanceId: string;
  processDefinitionId: string;
  executionId: string;
  activityId: string;
  /** For `failedExternalTask`, the external task's id. */
  configuration: string | null;
  tenantId: string | null;
  annotation: string | null;
}

/** A job, such as a boundary timer waiting to fire. */
export interface Job {
  id: string;
  processInstanceId: string | null;
  executionId: string | null;
  processDefinitionId: string | null;
  dueDate: string | null;
  retries: number;
  suspended: boolean;
  tenantId: string | null;
}

export interface JobQuery {
  processInstanceId?: string;
  /** The timer's own element, e.g. a boundary event's id. */
  activityId?: string;
  timers?: boolean;
  tenantIdIn?: string[];
}

export interface HistoricIncident {
  id: string;
  incidentType: string;
  incidentMessage: string | null;
  processInstanceId: string;
  processDefinitionId: string;
  processDefinitionKey: string;
  executionId: string;
  activityId: string;
  configuration: string | null;
  tenantId: string | null;
  createTime: string;
  endTime: string | null;
  open: boolean;
  resolved: boolean;
  deleted: boolean;
}

export interface VariableInstanceQuery {
  variableName?: string;
  tenantIdIn?: string[];
}

export interface VariableInstance {
  id: string;
  name: string;
  value: unknown;
  processInstanceId: string | null;
  executionId: string | null;
  taskId: string | null;
  tenantId: string | null;
}

export interface IncidentQuery {
  processInstanceId?: string;
  processDefinitionKeyIn?: string[];
  tenantIdIn?: string[];
  incidentType?: string;
  /** Needed with `maxResults`, or the engine pages an unordered list. */
  sortBy?: 'incidentTimestamp';
  sortOrder?: 'asc' | 'desc';
}
