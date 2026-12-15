/**
 * What the process page and the instance page read (plan-v2 Q15):
 *
 *   overview  the process, its deployed version's diagram, its versions, and
 *             its newest instances from the engine's history (running and
 *             ended), with the caller's role and whether they may act.
 *   instance  one instance: its version's diagram (the laid-out
 *             `versions/<n>/process.bpmn`), the steps it took from
 *             `/history/activity-instance`, its variables, each value a step
 *             gave a variable (`/history/detail`), the records
 *             delivered to it, its agent attempts and its open incidents.
 *   layout    Q3's ensureDiagram on a BPMN file the browser has, so the file
 *             view can draw a definition an agent wrote without BPMNDI.
 *
 * Who: the process's **project** members (UserProjectMember, T9-3's
 * projectAccess.ts), at any role, read; anyone else gets the same 404 as a
 * process that doesn't exist. `canAct` is model.ts's `refusal('start')` on the page role (the start route's): an
 * editor or owner, signed in as a person. A box's own credential has no
 * project role, so it reads through its grant on the project's files space, as
 * the rest of the API does. The flag gate is the same as processes.ts's.
 */
import type { RouteResult } from '../../routes/routeResult';
import type { SpaceRole } from '../spaces/spaceAccess';
import { SpaceOpError } from '../spaces/spaceFileOps';
import { ensureDiagram } from './checker/layout';
import { OperatonError, type HistoricActivityInstance, type HistoricProcessInstance, type HistoricVariableInstance, type HistoricVariableUpdate, type OperatonClient } from './engine';
import { listProcessIncidents, type ProcessIncident } from './incidents';
import { approvalDecision, BPMN_MAX_BYTES, DISABLED, isPerson, NOT_FOUND, processDir, refusal, versionPath, type ProcessCaller, type Refusal } from './model';
import type { ProcessEngine, ProcessRow, ProcessSpaces, ProcessStore, VersionRow } from './processes';

// ── Rows the pages add ───────────────────────────────────────────────────────

export interface InstanceRecordRow {
  id: string;
  kind: string;
  direction: string;
  producer: string;
  trust: string;
  keys: string[];
  summary: string;
  payload: unknown;
  receivedAt: Date;
  /** Its delivery to this instance. */
  delivery: { messageName: string; result: string; at: Date };
}

export interface InstanceAttemptRow {
  id: string;
  activityId: string;
  topic: string;
  role: string;
  roleVersion: number;
  model: string;
  effort: string;
  state: string;
  outcome: string | null;
  /** The agent's reason for its outcome (`result --why`): its words, plain text, untrusted. */
  why: string | null;
  retriesLeft: number | null;
  sessionKey: string | null;
  automationRunId: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  /**
   * The session (workstream) it ran in: its run's, or, once a later step of its keyed session took the run's link
   * (AutomationRun.workstreamId is unique), the session's, unless that session was replaced since. Null when none
   * is known (no run yet, or the worktree is gone). `archived`: the instance ended and its sessions were archived
   * (sessionArchivedAt), or the session's owner archived it; it still opens.
   */
  session: { projectId: string; workstream: string; archived: boolean } | null;
}

/** Postgres in production (processesPrisma.ts), memory in tests. */
export interface PageStore {
  /** The person's role in the project (projectAccess.ts roleOf), or null when they aren't a member. */
  projectRole(userId: string, userProjectId: string): Promise<SpaceRole | null>;
  /** The id of the space named (or with the id) `ref`, whether or not the caller has a role in it: the project role decides who sees the process. */
  spaceIdOf(ref: string): Promise<string | null>;
  /** The newest `limit` + 1 records with a delivery to this instance (one more than shown, to tell there are more), oldest first. */
  instanceRecords(processId: string, processInstanceId: string, limit: number): Promise<InstanceRecordRow[]>;
  /** The newest `limit` + 1 agent attempts of the instance, oldest first. */
  instanceAttempts(processId: string, processInstanceId: string, limit: number): Promise<InstanceAttemptRow[]>;
  /**
   * Whether the person could open this session in the chat already (sessionAccess.ts chatSessionAccess: the
   * checkout's owner, a share of it, or a joined chat member). The page links only the sessions this says yes to.
   */
  canOpenSession(userId: string, projectId: string, workstream: string): Promise<boolean>;
}

export type PageEngine = Pick<OperatonClient,
  'getHistoricProcessInstance' | 'listHistoricProcessInstances' | 'listHistoricActivityInstances'
  | 'listHistoricVariableInstances' | 'listHistoricVariableUpdates' | 'getProcessDefinitionXml' | 'listIncidents' | 'getExternalTaskErrorDetails'>;

export interface PagesDeps {
  store: ProcessStore;
  pages: PageStore;
  spaces: ProcessSpaces;
  engine: () => (ProcessEngine & PageEngine) | null;
  enabled: (userId: string) => Promise<boolean>;
}

// ── Limits ───────────────────────────────────────────────────────────────────

/** Instances on the process page, newest first. */
export const OVERVIEW_INSTANCES = 50;
/** History rows read for one instance: pages of 500. */
const PAGE = 500;
export const ACTIVITY_PAGES = 4;
/** Variables read for one instance, and records and attempts shown (the newest). */
export const VARIABLES_MAX = PAGE;
export const LIST_MAX = 200;
/** History pages read to fill the variables' cap past deleted ones. */
const VARIABLE_PAGES = 4;
/** Variable values read for one instance, oldest first: what the steps set and what the gateways saw. */
export const UPDATES_MAX = PAGE * 4;
/** A variable's or a record payload's shown text is cut here. */
export const VALUE_MAX_CHARS = 2000;

// ── Views ────────────────────────────────────────────────────────────────────

export interface InstanceSummary {
  id: string;
  businessKey: string | null;
  version: number | null;
  /** The engine's: ACTIVE, SUSPENDED, COMPLETED, EXTERNALLY_TERMINATED or INTERNALLY_TERMINATED. */
  state: HistoricProcessInstance['state'];
  startedAt: string;
  endedAt: string | null;
}

export interface StepView {
  id: string;
  activityId: string;
  activityName: string | null;
  activityType: string;
  startedAt: string;
  endedAt: string | null;
  /** Interrupted: by a boundary timer, a message, or the instance's end. */
  canceled: boolean;
}

export interface VariableView { id: string; name: string; type: string; value: string; truncated: boolean }

/** One value a variable was given: by the step `activityInstanceId`, or the process instance's id for a start value. */
export interface UpdateView { id: string; name: string; type: string; value: string; truncated: boolean; activityInstanceId: string | null; at: string }

/** Whether the caller may approve a version, and if not, why: null for a version with nothing to approve. */
export interface ApprovalView { allowed: boolean; reason: string | null }

/**
 * An instance's variables in name order, the live ones only, up to VARIABLES_MAX + 1 (the extra tells there are more).
 * Deleted variables are read past, so they don't use up the cap. They come in one request, because the engine orders
 * by name alone and a name can repeat across scopes, so rows could fall between two pages. `more` is also set when
 * the request came back full: rows past it were not read.
 */
async function liveVariables(engine: PageEngine, pid: string, tenantId: string): Promise<{ rows: HistoricVariableInstance[]; more: boolean }> {
  const window = PAGE * VARIABLE_PAGES;
  const rows = await engine.listHistoricVariableInstances({ processInstanceId: pid, tenantIdIn: [tenantId], maxResults: window + 1 });
  const live = rows.filter((v) => v.state !== 'DELETED');
  return { rows: live.slice(0, VARIABLES_MAX + 1), more: rows.length > window };
}

const ok = <T>(body: T, status = 200): RouteResult<T> => ({ status, body });
const no = (r: Refusal): RouteResult => ({ status: r.status, body: { error: r.error, code: r.code } });

function failure(err: unknown): RouteResult {
  if (err instanceof OperatonError) {
    if (err.status === 0 || err.status >= 500) return no({ status: 503, code: 'engine_unavailable', error: 'The process engine is unavailable; try again shortly' });
    return no({ status: 502, code: 'engine_refused', error: `The process engine refused ${err.op}: ${err.message}` });
  }
  if (err instanceof SpaceOpError) return no({ status: err.status, code: err.code, error: err.message });
  throw err;
}

/** A value as text for the page, cut at VALUE_MAX_CHARS. */
export function shownValue(value: unknown): { value: string; truncated: boolean } {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value) ?? String(value);
  return text.length > VALUE_MAX_CHARS ? { value: text.slice(0, VALUE_MAX_CHARS), truncated: true } : { value: text, truncated: false };
}

function variableView(v: HistoricVariableInstance): VariableView {
  return { id: v.id, name: v.name, type: v.type, ...shownValue(v.value) };
}

function updateView(u: HistoricVariableUpdate): UpdateView {
  return { id: u.id, name: u.variableName, type: u.variableType, ...shownValue(u.value), activityInstanceId: u.activityInstanceId, at: u.time };
}

function stepView(a: HistoricActivityInstance): StepView {
  return {
    id: a.id, activityId: a.activityId, activityName: a.activityName, activityType: a.activityType,
    startedAt: a.startTime, endedAt: a.endTime, canceled: a.canceled,
  };
}

// ── The service ──────────────────────────────────────────────────────────────

export function agentProcessPages(deps: PagesDeps) {
  const { store, pages, spaces } = deps;

  async function gate(caller: ProcessCaller): Promise<Refusal | null> {
    if (!deps.engine() || !(await deps.enabled(caller.userId))) return DISABLED;
    return null;
  }

  /**
   * The caller's role for the pages: a person's project role, or a box's grant on the files space. A person also
   * needs a read role on the files space, the gate on the process's files (as processes.ts's load has it): on a
   * personal project its owners can take a member off the space, and the member keeps the project row.
   */
  async function roleFor(caller: ProcessCaller, p: ProcessRow): Promise<SpaceRole | null> {
    const spaceRole = await spaces.role(caller, p.spaceId);
    if (caller.via === 'box') return spaceRole;
    if (refusal('read', caller, spaceRole) !== null) return null;
    return pages.projectRole(caller.userId, p.userProjectId);
  }

  /**
   * Whether Start instance is offered: the caller's page role allows `start`, as the shared start route checks it
   * (processes.ts roleFor: a person's project role, once the files space lets them read).
   */
  async function canStart(caller: ProcessCaller, _p: ProcessRow, role: SpaceRole): Promise<boolean> {
    return refusal('start', caller, role) === null;
  }

  /** A process id, or `<space>:<slug>` (the space found as the caller sees it). */
  async function resolve(caller: ProcessCaller, ref: string): Promise<ProcessRow | null> {
    const at = ref.lastIndexOf(':');
    if (at <= 0) return store.process(ref);
    // A person is found by their project role, not by a grant on the files space; a box has only its grant.
    const spaceId = caller.via === 'box' ? (await spaces.find(caller, ref.slice(0, at)))?.id ?? null : await pages.spaceIdOf(ref.slice(0, at));
    return spaceId ? store.processBySlug(spaceId, ref.slice(at + 1)) : null;
  }

  async function load(caller: ProcessCaller, ref: string): Promise<{ p: ProcessRow; role: SpaceRole; versions: VersionRow[] } | { refused: RouteResult }> {
    const off = await gate(caller);
    if (off) return { refused: no(off) };
    const p = await resolve(caller, ref);
    const role = p ? await roleFor(caller, p) : null;
    if (!p || !role) return { refused: no(NOT_FOUND) };
    return { p, role, versions: await store.versions(p.id) };
  }

  function versionOf(versions: VersionRow[], definitionId: string): VersionRow | null {
    return versions.find((v) => v.engineDefinitionId === definitionId) ?? null;
  }

  function processView(p: ProcessRow, versions: VersionRow[], space: string | null) {
    const deployed = versions.find((v) => v.id === p.deployedVersionId) ?? null;
    return {
      id: p.id, space, slug: p.slug, engineKey: p.engineKey, dir: processDir(p.slug),
      deployedVersion: deployed?.version ?? null, suspended: !!p.suspendedAt,
      suspendedAt: p.suspendedAt?.toISOString() ?? null, createdById: p.createdById, createdAt: p.createdAt.toISOString(),
    };
  }

  /**
   * A proposal that waits for approval (or was approved, and its deploy never finished) while a newer version is
   * deployed can never deploy: the approve route refuses it as superseded. The page shows it so. Its stored state is
   * Q5's, which supersedes only the version that was deployed before.
   */
  function outrun(p: ProcessRow, v: VersionRow, versions: VersionRow[]): boolean {
    if (v.state !== 'awaiting-approval' && v.state !== 'approved') return false;
    const deployed = versions.find((x) => x.id === p.deployedVersionId);
    return !!deployed && v.version < deployed.version;
  }

  function versionView(p: ProcessRow, v: VersionRow, approval: ApprovalView | null = null, superseded = false) {
    const deployedOnce = v.state === 'deployed' || v.state === 'superseded';
    return {
      approval,
      version: v.version, source: v.source, state: superseded ? 'superseded' : v.state, summary: v.summary,
      requestedById: v.requestedById, approvedById: v.approvedById, approvedAt: v.approvedAt?.toISOString() ?? null,
      checkerOk: v.checker.ok, violations: v.checker.violations.length,
      path: deployedOnce ? versionPath(p.slug, v.version) : null, createdAt: v.createdAt.toISOString(),
    };
  }

  function summary(i: HistoricProcessInstance, versions: VersionRow[]): InstanceSummary {
    return {
      id: i.id, businessKey: i.businessKey, version: versionOf(versions, i.processDefinitionId)?.version ?? null,
      state: i.state, startedAt: i.startTime, endedAt: i.endTime,
    };
  }

  async function overview(caller: ProcessCaller, ref: string): Promise<RouteResult> {
    const l = await load(caller, ref);
    if ('refused' in l) return l.refused;
    const { p, role, versions } = l;
    const engine = deps.engine();
    if (!engine) return no(DISABLED);
    let rows: HistoricProcessInstance[];
    try {
      rows = await engine.listHistoricProcessInstances({
        processDefinitionKey: p.engineKey, tenantIdIn: [p.tenantId], order: 'desc', maxResults: OVERVIEW_INSTANCES,
      });
    } catch (err) {
      return failure(err);
    }
    const deployed = versions.find((v) => v.id === p.deployedVersionId) ?? null;
    const spaceRole = await spaces.role(caller, p.spaceId);
    let bpmn: string | null = null;
    try {
      bpmn = deployed?.engineDefinitionId ? await diagramOf(deployed.engineDefinitionId, engine) : null;
    } catch (err) {
      return failure(err);
    }
    return ok({
      process: processView(p, versions, await spaces.name(p.spaceId)),
      bpmn,
      versions: [...versions].reverse().map((v) => outrun(p, v, versions)
        ? versionView(p, v, null, true)
        : versionView(p, v, approvalOf(caller, p, v, versions, role, spaceRole))),
      instances: rows.map((i) => summary(i, versions)),
      role, canAct: await canStart(caller, p, role),
    });
  }

  /**
   * Whether the caller may approve `v`, as the approve route decides it: `approve` on the page role and on the files
   * space role, then model.ts's approvalDecision. Null for a version that isn't awaiting approval (or approved by
   * the caller and not yet deployed, which approving again deploys).
   */
  function approvalOf(caller: ProcessCaller, p: ProcessRow, v: VersionRow, versions: VersionRow[], role: SpaceRole, spaceRole: SpaceRole | null): ApprovalView | null {
    const retry = v.state === 'approved' && v.approvedById === caller.userId;
    if (v.state !== 'awaiting-approval' && !retry) return null;
    const refused = refusal('approve', caller, role) ?? refusal('approve', caller, spaceRole);
    if (refused) return { allowed: false, reason: refused.error };
    const deployedVersion = versions.find((x) => x.id === p.deployedVersionId)?.version ?? null;
    const decision = approvalDecision({ ...v, checkerOk: v.checker.ok }, caller.userId, deployedVersion);
    return decision.kind === 'refuse' ? { allowed: false, reason: decision.error } : { allowed: true, reason: null };
  }

  /**
   * The version's diagram: the engine's XML, which is what runs. Deploy gave it the laid-out definition, so it
   * draws without a layout; the copy in the files space is that file too, but anyone who can write there can change it.
   */
  async function diagramOf(definitionId: string, engine: PageEngine): Promise<string | null> {
    return engine.getProcessDefinitionXml({ id: definitionId });
  }

  async function instance(caller: ProcessCaller, ref: string, pid: string): Promise<RouteResult> {
    const l = await load(caller, ref);
    if ('refused' in l) return l.refused;
    const { p, role, versions } = l;
    const engine = deps.engine();
    if (!engine) return no(DISABLED);
    try {
      const hi = await engine.getHistoricProcessInstance(pid);
      // Another process's instance, or another tenant's, is as missing as one that doesn't exist.
      if (!hi || hi.processDefinitionKey !== p.engineKey || hi.tenantId !== p.tenantId) {
        return no({ status: 404, code: 'instance_not_found', error: 'No such instance of this process' });
      }
      const steps: HistoricActivityInstance[] = [];
      let more = false;
      for (let page = 0; page < ACTIVITY_PAGES; page++) {
        const rows = await engine.listHistoricActivityInstances({ processInstanceId: pid, tenantIdIn: [p.tenantId], firstResult: page * PAGE, maxResults: PAGE });
        steps.push(...rows);
        more = rows.length === PAGE;
        if (!more) break;
      }
      if (more) {
        // Past the cap, the open steps (where the instance is now) still come, so the current marker isn't lost.
        const open = await engine.listHistoricActivityInstances({ processInstanceId: pid, tenantIdIn: [p.tenantId], unfinished: true, maxResults: PAGE });
        const have = new Set(steps.map((s) => s.id));
        steps.push(...open.filter((s) => !have.has(s.id)));
      }
      const [{ rows: variableRows, more: variablesUnread }, updateRows, incidents, recordRows, attemptRows] = await Promise.all([
        liveVariables(engine, pid, p.tenantId),
        engine.listHistoricVariableUpdates({ processInstanceId: pid, tenantIdIn: [p.tenantId], maxResults: UPDATES_MAX + 1 }),
        hi.endTime ? Promise.resolve([] as ProcessIncident[]) : listProcessIncidents(engine as OperatonClient, p, { processInstanceId: pid }),
        pages.instanceRecords(p.id, pid, LIST_MAX),
        pages.instanceAttempts(p.id, pid, LIST_MAX),
      ]);
      const variables = variableRows.slice(0, VARIABLES_MAX);
      const newest = <T,>(rows: T[]) => rows.slice(Math.max(0, rows.length - LIST_MAX));
      const records = newest(recordRows);
      const attempts = newest(attemptRows);
      const bpmn = await diagramOf(hi.processDefinitionId, engine);
      return ok({
        process: processView(p, versions, await spaces.name(p.spaceId)),
        instance: summary(hi, versions),
        bpmn,
        steps: steps.map(stepView),
        stepsTruncated: more,
        /**
         * What the tabs leave out: variables past the first VARIABLES_MAX, the oldest records and attempts past the
         * newest LIST_MAX, and variable values past the first UPDATES_MAX.
         */
        truncated: {
          variables: variablesUnread || variableRows.length > VARIABLES_MAX, records: recordRows.length > LIST_MAX,
          attempts: attemptRows.length > LIST_MAX, updates: updateRows.length > UPDATES_MAX,
        },
        updates: updateRows.slice(0, UPDATES_MAX).map(updateView),
        variables: variables.map(variableView).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
        records: records.map((r) => ({
          id: r.id, kind: r.kind, direction: r.direction, producer: r.producer, trust: r.trust, keys: r.keys, summary: r.summary,
          payload: shownValue(r.payload), receivedAt: r.receivedAt.toISOString(),
          delivery: { messageName: r.delivery.messageName, result: r.delivery.result, at: r.delivery.at.toISOString() },
        })),
        attempts: await attemptViews(caller, attempts),
        incidents,
        role, canAct: await canStart(caller, p, role),
      });
    } catch (err) {
      return failure(err);
    }
  }

  /**
   * The attempts as the page shows them: each one's session only for a person who could already open it there
   * (a box's credential reads the page through its space grant, which opens no chat). One check per session.
   */
  async function attemptViews(caller: ProcessCaller, attempts: InstanceAttemptRow[]) {
    const opens = new Map<string, Promise<boolean>>();
    const mayOpen = (s: NonNullable<InstanceAttemptRow['session']>) => {
      const key = `${s.projectId}\0${s.workstream}`;
      if (!opens.has(key)) opens.set(key, isPerson(caller) ? pages.canOpenSession(caller.userId, s.projectId, s.workstream).catch(() => false) : Promise.resolve(false));
      return opens.get(key)!;
    };
    return Promise.all(attempts.map(async (a) => ({
      ...a, startedAt: a.startedAt.toISOString(), finishedAt: a.finishedAt?.toISOString() ?? null,
      session: a.session && (await mayOpen(a.session)) ? a.session : null,
    })));
  }

  /** A BPMN file laid out for drawing; only the flag gate, since the caller sends text they already have. */
  async function layout(caller: ProcessCaller, body: { xml?: unknown }): Promise<RouteResult> {
    const off = await gate(caller);
    if (off) return no(off);
    if (typeof body.xml !== 'string' || !body.xml) return no({ status: 400, code: 'invalid_request', error: 'xml is required' });
    if (Buffer.byteLength(body.xml) > BPMN_MAX_BYTES) return no({ status: 413, code: 'too_large', error: `A definition is at most ${BPMN_MAX_BYTES} bytes` });
    try {
      const r = await ensureDiagram(body.xml);
      return ok({ xml: r.xml, diagram: r.diagram });
    } catch (err) {
      return no({ status: 422, code: 'bad_bpmn', error: `Couldn't lay this definition out: ${(err as Error).message}` });
    }
  }

  return { overview, instance, layout };
}

export type AgentProcessPages = ReturnType<typeof agentProcessPages>;
