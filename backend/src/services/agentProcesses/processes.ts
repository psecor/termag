/**
 * Agent processes: create, propose and approve a version, deploy, start an
 * instance, suspend and resume (plan-v2 Q5,
 * "Processes, versions and instances"). Each operation answers a RouteResult,
 * so the browser's /api/agent-processes and the CLI's /api/cli/v1/agent-processes
 * (routes/agentProcesses.ts) share every word of it. Who may do what is
 * model.ts's; the store, the space and the engine are deps, so the tests run it
 * in memory (processes.test.ts) and against a real Operaton
 * (processes.integration.test.ts).
 *
 * A version's life (hand-written, Q5's only path to the engine):
 *   propose  the person names a BPMN file in the space. The orchestrator gives
 *            its process the engine key, keeps the exact bytes under
 *            proposals/<n>/, runs the checker with the process's topics, and
 *            stores the version: awaiting-approval, or checked (failed).
 *   approve  without `confirm`, the checker result and the element diff
 *            against the deployed version; with it, the person who proposed it
 *            approves (their confirming the diff is the approval). The bytes
 *            must still be the proposed ones and still pass the checker.
 *   deploy   on approval: lays out the diagram (Q3's ensureDiagram), deploys it
 *            into the project's tenant, writes the laid-out copy to
 *            versions/<n>/ (Q4's system writer), and makes it the version new
 *            instances start on. Running instances stay on their version.
 *
 * Who (T9-6): a person acts by their role in the process's project
 * (UserProjectMember, services/projectAccess.ts), not in its files space; a
 * box's own credential reads by its files-space access. A process runs as its
 * creator (`createdById`), so while they have left the project or the flag is
 * off for them nothing new reaches the engine (409 `creator_unavailable`), and
 * `suspendUnrunnable` (the leader's heartbeat) suspends it for its owners to
 * decide (creator.ts).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { RouteResult } from '../../routes/routeResult';
import type { SpaceRole } from '../spaces/spaceAccess';
import { SpaceOpError } from '../spaces/spaceFileOps';
import { normalizeFilePath, SpacePathError } from '../spaces/spacePaths';
import { checkBpmn, formatViolations, type CheckResult } from './checker/check';
import { creatorProblem, creatorProblemText, type CreatorProblem } from './creator';
import { ensureDiagram } from './checker/layout';
import { OperatonError, toEngineVariables, type OperatonClient, type PlainValue, type ProcessInstance } from './engine';
import type { DashboardAccess } from './dashboard/data';
import { listProcessIncidents, type ProcessIncident } from './incidents';
import {
  approvalDecision, BPMN_MAX_BYTES, DISABLED, elementDiff, engineKeyOf, NOT_FOUND, normalizeBpmn, processDir,
  proposalPath, refusal, sha256, SLUG_RE, versionPath, type Action, type ElementDiff, type ProcessCaller, type Refusal,
  type VersionSource, type VersionState,
} from './model';
import { processTopics, roleOfFile, ROLE_MAX_BYTES, ROLES_DIR, type TopicRegistry } from './topics';

// ── Rows ─────────────────────────────────────────────────────────────────────

export interface ProcessRow {
  id: string;
  userProjectId: string;
  spaceId: string;
  slug: string;
  engineKey: string;
  tenantId: string;
  deployedVersionId: string | null;
  suspendedAt: Date | null;
  createdById: string;
  createdAt: Date;
}

export interface CheckerJson {
  ok: boolean;
  violations: CheckResult['violations'];
  notes: string[];
  /** The process id the author wrote, before it became the engine key. */
  authoredId?: string | null;
}

export interface VersionRow {
  id: string;
  processId: string;
  version: number;
  source: string;
  requestedById: string | null;
  summary: string;
  bpmnSha: string;
  bpmnSpaceVersionId: string;
  /** The role files as proposed ({ role: text }); null on a version with none kept. */
  roles: Record<string, string> | null;
  checker: CheckerJson;
  state: string;
  approvedById: string | null;
  approvedAt: Date | null;
  engineDeploymentId: string | null;
  engineDefinitionId: string | null;
  engineVersion: number | null;
  createdAt: Date;
}

/** The bytes as text, or null when they aren't UTF-8 or hold a NUL (which a JSON column can't keep). */
function decodeText(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

/** Whether two sets of role files hold the same text. */
export function sameRoles(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

export interface NewVersion {
  processId: string;
  version: number;
  source: VersionSource;
  requestedById: string | null;
  summary: string;
  bpmnSha: string;
  bpmnSpaceVersionId: string;
  roles: Record<string, string>;
  checker: CheckerJson;
  state: VersionState;
}

export interface NewRecord {
  processId: string;
  kind: string;
  direction: 'in' | 'out';
  producer: string;
  trust: string;
  keys: string[];
  payload: Record<string, PlainValue>;
  summary: string;
  dedupeKey: string;
}

/** Postgres in production (processesPrisma.ts), memory in tests. */
export interface ProcessStore {
  /** The project whose files space this is (UserProject.filesSpaceId), or null. */
  projectOfSpace(spaceId: string): Promise<{ id: string; userId: string } | null>;
  /** The person's role in the project (T9-3's `roleOf`), or null when they aren't a member. */
  roleIn(userId: string, projectId: string): Promise<SpaceRole | null>;
  /** Every process that isn't suspended, for the creator sweep (`suspendUnrunnable`). */
  /** The creator sweep's processes: those not suspended, and those whose last suspension the engine refused part-way. */
  processesToSweep(): Promise<ProcessRow[]>;
  /**
   * The process's last suspension when the engine never confirmed it: a record with `complete: false`, or none that
   * says it finished (a leader stopped between marking it and the engine). `by` is null when no record names who.
   * Null when the last record is a finished suspension.
   */
  incompleteSuspension(processId: string): Promise<{ by: string | null; reason: string } | null>;
  createProcess(row: Omit<ProcessRow, 'deployedVersionId' | 'suspendedAt' | 'createdAt'>): Promise<ProcessRow | 'slug_taken'>;
  process(id: string): Promise<ProcessRow | null>;
  processBySlug(spaceId: string, slug: string): Promise<ProcessRow | null>;
  /** Processes in these spaces, newest first. */
  processesIn(spaceIds: string[]): Promise<ProcessRow[]>;
  versions(processId: string): Promise<VersionRow[]>;
  version(processId: string, version: number): Promise<VersionRow | null>;
  /** 'taken' when (processId, version) exists: someone proposed at the same time. */
  createVersion(v: NewVersion): Promise<VersionRow | 'taken'>;
  updateVersion(id: string, patch: Partial<Pick<VersionRow, 'state' | 'checker' | 'approvedById' | 'approvedAt'>>): Promise<VersionRow>;
  /** A `checked` version that passes now becomes `awaiting-approval`; null when it is no longer `checked`, or a newer version is deployed by the time of the write. */
  recheckVersion(id: string, checker: CheckerJson, roles: Record<string, string>): Promise<VersionRow | null>;
  /** In one transaction: this version deployed with its engine ids, the one before superseded, the process pointing at it. */
  markDeployed(processId: string, versionId: string, engine: { deploymentId: string; definitionId: string; version: number }): Promise<void>;
  setSuspended(processId: string, at: Date | null): Promise<void>;
  /** A record and its one delivery (a manual start, or a suspension's note); answers the record's id. */
  addRecord(record: NewRecord, delivery?: { messageName: string; result: string; processInstanceId: string | null }): Promise<string>;
  setDelivery(recordId: string, result: string, processInstanceId: string | null): Promise<void>;
}

/** The process's space, as the orchestrator reads and writes it. */
export interface ProcessSpaces {
  /** The caller's role in the space (after the read-only cap), or null for none. */
  role(caller: ProcessCaller, spaceId: string): Promise<SpaceRole | null>;
  /** The space with this id or name, when the caller has a role in it. */
  find(caller: ProcessCaller, ref: string): Promise<{ id: string; name: string } | null>;
  /** Every space the caller has a role in. */
  spacesOf(caller: ProcessCaller): Promise<string[]>;
  name(spaceId: string): Promise<string | null>;
  /** At most `maxBytes + 1` bytes of the file, or null when there is none. */
  read(spaceId: string, path: string, maxBytes: number): Promise<Buffer | null>;
  /** File names directly under a directory (no prefix). */
  list(spaceId: string, dir: string): Promise<string[]>;
  /** writeSpaceFileAsSystem: a SpaceOpError on refusal (412 `changed` for a failed condition). */
  write(spaceId: string, path: string, bytes: Buffer, opts: { note: string; contentType: string; mustBeNew?: boolean }): Promise<{ versionId: string | null; etag: string | null }>;
}

export type ProcessEngine = Pick<OperatonClient,
  'deploy' | 'listDeployments' | 'listProcessDefinitions' | 'startProcessInstance' | 'setProcessSuspended'
  | 'listProcessInstances' | 'listIncidents' | 'getExternalTaskErrorDetails' | 'getProcessDefinitionXml'>;

export interface ProcessesDeps {
  store: ProcessStore;
  spaces: ProcessSpaces;
  /** The configured engine, or null (then nothing is on). */
  engine: () => ProcessEngine | null;
  /** agent-processes-enabled for this person (`user` context), false without an engine. */
  enabled: (userId: string) => Promise<boolean>;
  /** `enabled`, but null when the flag service couldn't answer: the creator check suspends only on a confirmed off. */
  enabledOrUnknown?: (userId: string) => Promise<boolean | null>;
  registry: TopicRegistry;
  /** A person's name, for the reasons people read (a creator who left); the id when unknown. */
  personName?: (userId: string) => Promise<string | null>;
  now?: () => Date;
  log?: (line: string) => void;
}

// ── Who suspends ─────────────────────────────────────────────────────────────

/**
 * Who suspends a process. A person from the API; later the steward (its tools
 * can suspend, with a written reason, and never resume) and the orchestrator's
 * hard caps (Q22), through `suspendProcess` directly.
 */
export type SuspendActor =
  | { kind: 'person'; userId: string }
  | { kind: 'steward'; attemptId: string }
  | { kind: 'cap'; cap: string }
  /** termag itself, when the process can't run as its creator any more (T9-6, creator.ts). */
  | { kind: 'creator'; problem: CreatorProblem }
  /** The creator sweep, finishing a suspension the engine refused part-way, as whoever made it (`by`, an actorName). */
  | { kind: 'again'; by: string };

/** Only a person resumes (decisions.md): there is deliberately no other kind. */
export type ResumeActor = { kind: 'person'; userId: string };

function actorName(a: SuspendActor): string {
  return a.kind === 'person' ? `person:${a.userId}` : a.kind === 'steward' ? `steward:${a.attemptId}` : a.kind === 'cap' ? `cap:${a.cap}` : a.kind === 'creator' ? `creator:${a.problem}` : a.by;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const ok = <T>(body: T, status = 200): RouteResult<T> => ({ status, body });
const no = (r: Refusal, extra: Record<string, unknown> = {}): RouteResult => ({ status: r.status, body: { error: r.error, code: r.code, ...extra } });

const ENGINE_UNAVAILABLE: Refusal = { status: 503, code: 'engine_unavailable', error: 'The process engine is unavailable; try again shortly' };

/** An engine or space failure as an answer; anything else is rethrown (a 500). */
function failure(err: unknown): RouteResult {
  if (err instanceof OperatonError) {
    if (err.status === 0 || err.status >= 500) return no(ENGINE_UNAVAILABLE);
    return no({ status: 502, code: 'engine_refused', error: `The process engine refused ${err.op}: ${err.message}` });
  }
  if (err instanceof SpaceOpError) return no({ status: err.status, code: err.code, error: err.message });
  throw err;
}

/** A fresh cuid-shaped id: the process's own, which its engine key is made from before the row exists. */
function newProcessId(): string {
  return `c${randomBytes(15).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '0')}`.slice(0, 25);
}

const SUMMARY_MAX = 2000;
/** How many version numbers propose tries past ones whose proposals/<n>/ file already exists. */
const PROPOSE_TRIES = 5;
const BUSINESS_KEY_RE = /^[^\s\u0000-\u001f][^\u0000-\u001f]{0,199}$/;
const VARIABLES_MAX_BYTES = 32 * 1024;
const VARIABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Variables termag sets itself; a manual start can't. */
const RESERVED_VARIABLES = /^termag/;

export interface ProcessView {
  id: string;
  space: string | null;
  slug: string;
  engineKey: string;
  dir: string;
  deployedVersion: number | null;
  suspended: boolean;
  suspendedAt: string | null;
  createdAt: string;
}

export interface VersionView {
  version: number;
  source: string;
  state: string;
  summary: string;
  requestedById: string | null;
  approvedById: string | null;
  approvedAt: string | null;
  checker: CheckerJson;
  /** Each role file the version was proposed with, by its sha256: the text its steps are told. */
  roles: Record<string, string>;
  proposalPath: string;
  path: string | null;
  engineDefinitionId: string | null;
  engineVersion: number | null;
  createdAt: string;
}

// ── The service ──────────────────────────────────────────────────────────────

export function agentProcesses(deps: ProcessesDeps) {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(`[AGENT-PROCESSES] ${line}`));
  const { store, spaces } = deps;

  async function view(p: ProcessRow): Promise<ProcessView> {
    const deployed = p.deployedVersionId ? (await store.versions(p.id)).find((v) => v.id === p.deployedVersionId) : null;
    return {
      id: p.id, space: await spaces.name(p.spaceId), slug: p.slug, engineKey: p.engineKey, dir: processDir(p.slug),
      deployedVersion: deployed?.version ?? null,
      suspended: !!p.suspendedAt, suspendedAt: p.suspendedAt?.toISOString() ?? null, createdAt: p.createdAt.toISOString(),
    };
  }

  function versionView(p: ProcessRow, v: VersionRow): VersionView {
    return {
      version: v.version, source: v.source, state: v.state, summary: v.summary,
      requestedById: v.requestedById, approvedById: v.approvedById, approvedAt: v.approvedAt?.toISOString() ?? null,
      checker: v.checker, roles: Object.fromEntries(Object.entries(v.roles ?? {}).map(([k, t]) => [k, sha256(Buffer.from(t))])),
      proposalPath: proposalPath(p.slug, v.version),
      path: v.state === 'deployed' || v.state === 'superseded' ? versionPath(p.slug, v.version) : null,
      engineDefinitionId: v.engineDefinitionId, engineVersion: v.engineVersion, createdAt: v.createdAt.toISOString(),
    };
  }

  /** The flag gate every route starts with: off (or no engine) is 404 `agent_processes_disabled`. */
  async function gate(caller: ProcessCaller): Promise<Refusal | null> {
    if (!deps.engine() || !(await deps.enabled(caller.userId))) return DISABLED;
    return null;
  }

  /** `ref` is a process id, or `<space>:<slug>`. */
  async function resolve(caller: ProcessCaller, ref: string): Promise<ProcessRow | null> {
    const at = ref.lastIndexOf(':');
    if (at <= 0) return store.process(ref);
    const space = await spaces.find(caller, ref.slice(0, at));
    return space ? store.processBySlug(space.id, ref.slice(at + 1)) : null;
  }

  /**
   * The caller's role for a process's project: a person's project role (T9-3), which projectMembers.ts mirrors to
   * the files space but which is the one that counts; a box's own credential, its files-space access (it only reads).
   */
  async function roleFor(caller: ProcessCaller, at: { userProjectId: string; spaceId: string }): Promise<SpaceRole | null> {
    if (caller.via === 'box') return spaces.role(caller, at.spaceId);
    // The project's members, while its files space exists: a deleted space takes its processes with it, as a space role did.
    if ((await spaces.name(at.spaceId)) === null) return null;
    // And while the files space lets them read (the pages' gate too, pages.ts): the process's files are the space's,
    // and a personal project's owners can take a member off it while the member keeps the project row. What they may
    // do is still their project role's.
    if (refusal('read', caller, await spaces.role(caller, at.spaceId)) !== null) return null;
    return store.roleIn(caller.userId, at.userProjectId);
  }

  const creatorDeps = { roleIn: (userId: string, projectId: string) => store.roleIn(userId, projectId), enabled: deps.enabledOrUnknown ?? deps.enabled };

  /** Why the process can't run as its creator, as the 409 a person gets for anything that would reach the engine. */
  async function creatorRefusal(p: ProcessRow): Promise<Refusal | null> {
    const problem = await creatorProblem(creatorDeps, p);
    if (!problem) return null;
    return { status: 409, code: 'creator_unavailable', error: creatorProblemText(problem, await nameOf(p.createdById)) };
  }

  async function nameOf(userId: string): Promise<string> {
    return (await deps.personName?.(userId).catch(() => null)) ?? userId;
  }

  /** The process and the caller's leave to act on it, or the refusal. */
  async function load(caller: ProcessCaller, ref: string, action: Action): Promise<{ p: ProcessRow } | { refused: RouteResult }> {
    const off = await gate(caller);
    if (off) return { refused: no(off) };
    const p = await resolve(caller, ref);
    const role = p ? await roleFor(caller, p) : null;
    const r = refusal(action, caller, p ? role : null);
    if (r || !p) return { refused: no(r ?? NOT_FOUND) };
    if (action !== 'read' && action !== 'suspend' && action !== 'resume') {
      // What reaches the engine runs in the project's tenant.
      const project = await store.projectOfSpace(p.spaceId);
      if (!project || project.id !== p.tenantId) return { refused: no(NOT_FOUND) };
    }
    if (action !== 'read' && action !== 'suspend') {
      // It runs as its creator (T9-6): nothing new while they can't run it, and a resume would only be suspended again.
      const refused = await creatorRefusal(p);
      if (refused) return { refused: no(refused) };
    }
    return { p };
  }

  /** The process's role files as they are now: what a version proposed now is pinned to. */
  async function rolesOf(p: ProcessRow): Promise<Record<string, string>> {
    const dir = `${processDir(p.slug)}${ROLES_DIR}`;
    const out: Record<string, string> = {};
    for (const f of await spaces.list(p.spaceId, dir)) {
      const role = roleOfFile(f);
      if (!role) continue;
      const bytes = await spaces.read(p.spaceId, `${dir}${role}.md`, ROLE_MAX_BYTES);
      // Text only: a file that isn't UTF-8, or holds a NUL (a UTF-16 file does), can't be stored with the version, so
      // it isn't a role until it is saved as text; a diagram that needs it fails the checker as one with no file.
      const text = bytes ? decodeText(bytes) : null;
      if (text !== null) out[role] = text;
    }
    return out;
  }

  /** `roles`: the role files the version is pinned to, which are the topics its steps can have. */
  async function check(p: ProcessRow, xml: string, authoredId: string | null, roles: Record<string, string>): Promise<CheckerJson> {
    const r = await checkBpmn(xml, { knownTopics: processTopics(deps.registry, Object.keys(roles)), processName: p.slug });
    return { ok: r.ok, violations: r.violations, notes: r.notes, authoredId };
  }

  function checkerText(c: CheckerJson, label: string): string {
    return formatViolations({ ok: c.ok, violations: c.violations, notes: c.notes, stats: { questions: 0, waits: 0, agentSteps: 0, doneStates: 0, hasDiagram: false } }, label)
      .replace(/ \(0 questions, 0 waits, 0 agent steps, 0 done state\(s\)\)/, '');
  }

  async function readProposal(p: ProcessRow, v: VersionRow): Promise<string | null> {
    const bytes = await spaces.read(p.spaceId, proposalPath(p.slug, v.version), BPMN_MAX_BYTES);
    if (!bytes || bytes.length > BPMN_MAX_BYTES || sha256(bytes) !== v.bpmnSha) return null;
    return bytes.toString('utf8');
  }

  /**
   * What `xml` changes against the deployed version: the kept proposal, or when that file is gone or
   * changed, the definition the engine holds. Null when the deployed version can't be read at all, so
   * the caller never shows an empty baseline as "everything is new".
   */
  async function diffAgainstDeployed(p: ProcessRow, xml: string): Promise<{ against: number | null; diff: ElementDiff } | null> {
    const deployed = p.deployedVersionId ? (await store.versions(p.id)).find((x) => x.id === p.deployedVersionId) ?? null : null;
    if (!deployed) return { against: null, diff: await elementDiff(null, xml) };
    let before = await readProposal(p, deployed);
    if (before === null && deployed.engineDefinitionId) {
      try { before = (await deps.engine()?.getProcessDefinitionXml({ id: deployed.engineDefinitionId })) ?? null; } catch { before = null; }
    }
    if (before === null) return null;
    return { against: deployed.version, diff: await elementDiff(before, xml) };
  }

  function baselineUnavailable(p: ProcessRow): RouteResult {
    return no({ status: 409, code: 'baseline_unavailable', error: `${p.slug}'s deployed version can't be read, so what a new version changes can't be shown; try again when the engine and the project files are reachable` });
  }

  /** One at a time per process within this orchestrator: deploys, suspends and resumes each read and write its state. */
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(processId: string, fn: () => Promise<T>): Promise<T> {
    const run = (turns.get(processId) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    turns.set(processId, tail);
    void tail.then(() => { if (turns.get(processId) === tail) turns.delete(processId); });
    return run;
  }

  // ── status, list, show ─────────────────────────────────────────────────────

  /** What the UI and CLI ask before showing anything: the flag and an engine, judged here, never by the browser flag. */
  async function status(caller: ProcessCaller): Promise<RouteResult> {
    return ok({ enabled: !(await gate(caller)) });
  }

  async function list(caller: ProcessCaller, query: { space?: string }): Promise<RouteResult> {
    const off = await gate(caller);
    if (off) return no(off);
    let spaceIds: string[];
    if (query.space) {
      const space = await spaces.find(caller, query.space);
      if (!space) return no({ status: 404, code: 'not_found', error: `No space ${query.space}` });
      spaceIds = [space.id];
    } else {
      spaceIds = await spaces.spacesOf(caller);
    }
    const rows = await store.processesIn(spaceIds);
    // The spaces are where to look; the project role is who may see (T9-6).
    const mine = (await Promise.all(rows.map(async (p) => (refusal('read', caller, await roleFor(caller, p)) ? null : p)))).filter((p): p is ProcessRow => !!p);
    return ok({ processes: await Promise.all(mine.map(view)) });
  }

  async function show(caller: ProcessCaller, ref: string): Promise<RouteResult> {
    const l = await load(caller, ref, 'read');
    if ('refused' in l) return l.refused;
    const versions = await store.versions(l.p.id);
    return ok({ process: await view(l.p), versions: versions.map((v) => versionView(l.p, v)) });
  }

  // ── create ─────────────────────────────────────────────────────────────────

  async function create(caller: ProcessCaller, body: { space?: unknown; slug?: unknown }): Promise<RouteResult> {
    const off = await gate(caller);
    if (off) return no(off);
    if (typeof body.space !== 'string' || !body.space) return no({ status: 400, code: 'invalid_request', error: 'space is required: the project files space the process lives in' });
    if (typeof body.slug !== 'string' || !SLUG_RE.test(body.slug)) {
      return no({ status: 400, code: 'invalid_request', error: 'slug must be 1-40 lowercase letters, digits and dashes, starting with a letter or digit' });
    }
    const space = await spaces.find(caller, body.space);
    const project = space ? await store.projectOfSpace(space.id) : null;
    if (space && !project && await spaces.role(caller, space.id)) {
      return no({ status: 409, code: 'not_project_space', error: `${space.name} is not a project's files space; a process lives in its project's space` });
    }
    const r = refusal('create', caller, space && project ? await roleFor(caller, { userProjectId: project.id, spaceId: space.id }) : null);
    if (r || !space || !project) return no(r ?? { status: 404, code: 'not_found', error: `No space ${body.space}` });
    // It runs as its creator, the caller, whose flag the gate read: the project owner's doesn't matter (T9-6).
    const id = newProcessId();
    const created = await store.createProcess({
      id, userProjectId: project.id, spaceId: space.id, slug: body.slug, engineKey: engineKeyOf(id), tenantId: project.id, createdById: caller.userId,
    });
    if (created === 'slug_taken') return no({ status: 409, code: 'slug_taken', error: `${space.name} already has a process ${body.slug}` });
    try {
      await spaces.write(space.id, `${processDir(created.slug)}README.md`, Buffer.from(readme(created.slug)), {
        note: `agent process ${created.slug} created`, contentType: 'text/markdown', mustBeNew: true,
      });
    } catch (err) {
      // The folder note is a courtesy: the process exists without it, so no failure here undoes the create.
      log(`process ${created.id}: README not written (${err instanceof SpaceOpError ? err.code : (err as Error).message})`);
    }
    log(`process ${created.id} created in space ${space.id} as ${created.slug} by ${caller.userId}`);
    return ok({ process: await view(created) }, 201);
  }

  // ── propose ────────────────────────────────────────────────────────────────

  async function propose(caller: ProcessCaller, ref: string, body: { path?: unknown; summary?: unknown }): Promise<RouteResult> {
    const l = await load(caller, ref, 'propose');
    if ('refused' in l) return l.refused;
    const { p } = l;
    let path: string;
    try {
      path = normalizeFilePath(body.path);
    } catch (err) {
      if (err instanceof SpacePathError) return no({ status: 400, code: 'invalid_request', error: `path: ${err.message}` });
      throw err;
    }
    const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, SUMMARY_MAX) : '';
    const bytes = await spaces.read(p.spaceId, path, BPMN_MAX_BYTES);
    if (!bytes) return no({ status: 404, code: 'no_file', error: `No file ${path} in the process's space` });
    if (bytes.length > BPMN_MAX_BYTES) return no({ status: 413, code: 'file_too_large', error: `A definition is at most ${BPMN_MAX_BYTES} bytes` });
    const original = bytes.toString('utf8');

    let normalized: string;
    let authoredId: string | null;
    try {
      ({ xml: normalized, authoredId } = await normalizeBpmn(original, p.engineKey, { projectId: p.tenantId }));
    } catch {
      // It doesn't parse, or has no single process: the checker says which, and nothing is stored.
      const checker = await check(p, original, null, await rolesOf(p));
      return { status: 422, body: { error: 'The definition fails the checker', code: 'checker_failed', checker, checkerText: checkerText(checker, path) } };
    }
    const sha = sha256(normalized);
    const versions = await store.versions(p.id);
    const roles = await rolesOf(p);
    const deployedNow = p.deployedVersionId ? versions.find((x) => x.id === p.deployedVersionId)?.version ?? 0 : 0;
    // The same diagram with other role text is a version of its own, unless the one found was never approvable (it
    // is judged again below, with these roles). One older than the deployed version can't be approved again, so a
    // proposal that matches it is a new version: that is how an earlier definition is deployed again.
    const same = versions.find((v) => v.version >= deployedNow && v.bpmnSha === sha && v.state !== 'rejected' && (v.state === 'checked' || sameRoles(v.roles ?? {}, roles)));
    const checker = await check(p, normalized, authoredId, roles);
    if (same) {
      // A version that failed the checker is judged again: a role file may have been added since.
      if (same.state === 'checked' && checker.ok && same.version > deployedNow) {
        const base = await diffAgainstDeployed(p, normalized);
        if (!base) return baselineUnavailable(p);
        const rechecked = await store.recheckVersion(same.id, checker, roles);
        if (!rechecked) return no({ status: 409, code: 'unchanged', error: `This is version ${same.version}'s definition (changed meanwhile); look at it again` }, { version: same.version });
        return ok({
          process: await view(p), version: versionView(p, rechecked), from: path, diff: base.diff, against: base.against,
          checkerText: checkerText(checker, `version ${rechecked.version}`),
        });
      }
      return no({ status: 409, code: 'unchanged', error: `This is version ${same.version}'s definition (${same.state})` }, { version: same.version });
    }
    const base = await diffAgainstDeployed(p, normalized);
    if (!base) return baselineUnavailable(p);
    // A proposals/<n>/ file with no version row is left by a propose whose insert failed: skip its number.
    // A concurrent proposer is the same case, and the unique (processId, version) settles that one.
    let n = Math.max(0, ...versions.map((v) => v.version)) + 1;
    let put: { versionId: string | null; etag: string | null } | null = null;
    for (let tries = 0; !put; tries++, n++) {
      try {
        put = await spaces.write(p.spaceId, proposalPath(p.slug, n), Buffer.from(normalized), {
          note: `agent process ${p.slug}: version ${n} proposed`, contentType: 'application/xml', mustBeNew: true,
        });
      } catch (err) {
        if (!(err instanceof SpaceOpError && err.status === 412)) return failure(err);
        if (tries >= PROPOSE_TRIES - 1) return no({ status: 409, code: 'version_taken', error: `Versions up to ${n} were proposed at the same time; propose again` });
      }
      if (put) break;
    }
    const created = await store.createVersion({
      processId: p.id, version: n, source: 'hand-written', requestedById: caller.userId, summary,
      bpmnSha: sha, bpmnSpaceVersionId: put.versionId ?? put.etag ?? '', roles, checker,
      state: checker.ok ? 'awaiting-approval' : 'checked',
    });
    if (created === 'taken') return no({ status: 409, code: 'version_taken', error: `Version ${n} was proposed at the same time; propose again` });
    const { against, diff } = base;
    log(`process ${p.id}: version ${n} proposed by ${caller.userId}, checker ${checker.ok ? 'ok' : `${checker.violations.length} violation(s)`}`);
    return ok({
      process: await view(p), version: versionView(p, created), from: path, diff, against,
      checkerText: checkerText(checker, `version ${n}`),
    }, 201);
  }

  // ── approve and deploy ─────────────────────────────────────────────────────

  async function approve(caller: ProcessCaller, ref: string, versionRaw: string, body: { confirm?: unknown }): Promise<RouteResult> {
    const n = Number(versionRaw);
    if (!Number.isInteger(n) || n < 1) return no({ status: 400, code: 'invalid_request', error: 'version must be a positive integer' });
    const l = await load(caller, ref, 'approve');
    if ('refused' in l) return l.refused;
    let p = l.p;
    let v = await store.version(p.id, n);
    if (!v) return no({ status: 404, code: 'not_found', error: `No version ${n}` });
    const deployedVersion = p.deployedVersionId ? (await store.versions(p.id)).find((x) => x.id === p.deployedVersionId)?.version ?? null : null;
    const decision = approvalDecision({ ...v, checkerOk: v.checker.ok }, caller.userId, deployedVersion);
    if (decision.kind === 'refuse') return no(decision);
    if (decision.kind === 'already-deployed') return ok({ process: await view(p), version: versionView(p, v), deployed: true, already: true });

    const xml = await readProposal(p, v);
    if (xml === null) {
      return no({ status: 409, code: 'changed', error: `${proposalPath(p.slug, n)} is gone or no longer holds what was proposed; propose again` });
    }
    // Checked again now, against the role files the version is pinned to.
    const checker = await check(p, xml, v.checker.authoredId ?? null, v.roles ?? {});
    if (!checker.ok) {
      // Only a confirmed approval records the failure; a preview leaves the version as proposed.
      if (body.confirm === true) v = await store.updateVersion(v.id, { checker, state: 'checked' });
      return { status: 409, body: { error: `Version ${n} no longer passes the checker`, code: 'checker_failed', checker, checkerText: checkerText(checker, `version ${n}`) } };
    }
    const base = await diffAgainstDeployed(p, xml);
    if (!base) return baselineUnavailable(p);
    const { against, diff } = base;
    if (body.confirm !== true) {
      // The preview: what the person confirms with --approve.
      // `bpmn` is the proposal laid out as deploy lays it out, so the process page draws what would deploy; null,
      // with `bpmnError`, when the layout fails (the page says so rather than showing the XML).
      let bpmn: string | null = null;
      let bpmnError: string | null = null;
      try {
        bpmn = (await ensureDiagram(xml)).xml;
      } catch (err) {
        bpmnError = (err as Error).message;
      }
      return ok({ process: await view(p), version: versionView(p, v), diff, against, checkerText: checkerText(checker, `version ${n}`), bpmn, bpmnError, confirmed: false });
    }
    if (decision.kind === 'approve') v = await store.updateVersion(v.id, { state: 'approved', approvedById: caller.userId, approvedAt: now(), checker });
    log(`process ${p.id}: version ${n} approved by ${caller.userId}`);
    try {
      if ((await deploy(p, v, xml)) === 'superseded') {
        return no({ status: 409, code: 'superseded', error: `A newer version is deployed; version ${n} was not deployed` });
      }
    } catch (err) {
      log(`process ${p.id}: version ${n} deploy failed: ${(err as Error).message}`);
      return failure(err);
    }
    p = (await store.process(p.id))!;
    v = (await store.version(p.id, n))!;
    return ok({ process: await view(p), version: versionView(p, v), diff, against, confirmed: true, deployed: true });
  }

  /**
   * Deploys an approved version. Safe to repeat after a failure part-way: the
   * deployment is found again by its name, and the laid-out copy, once
   * written, is kept.
   */
  function deploy(p: ProcessRow, v: VersionRow, xml: string): Promise<'deployed' | 'superseded'> {
    return inTurn(p.id, () => deployNow(p, v, xml));
  }

  async function deployNow(p: ProcessRow, v: VersionRow, xml: string): Promise<'deployed' | 'superseded'> {
    if (v.state !== 'approved' || !v.approvedById) throw new Error(`version ${v.version} is not approved`); // never deploy unapproved
    // An older version never reaches the engine after a newer one is deployed: the engine's latest would be the older.
    const current = (await store.process(p.id))?.deployedVersionId;
    if (current && (await store.versions(p.id)).some((x) => x.id === current && x.version > v.version)) {
      await store.updateVersion(v.id, { state: 'superseded' });
      return 'superseded';
    }
    const engine = deps.engine();
    if (!engine) throw new OperatonError('no engine configured', 0, null, 'deployment.create');
    const laid = (await ensureDiagram(xml)).xml;
    const name = `${p.engineKey}-v${v.version}`;
    const [existing] = await engine.listDeployments({ tenantIdIn: [p.tenantId], name });
    let deploymentId: string;
    let definition: { id: string; version: number } | undefined;
    if (existing) {
      deploymentId = existing.id;
      definition = (await engine.listProcessDefinitions({ deploymentId, tenantIdIn: [p.tenantId] }))[0];
    } else {
      const d = await engine.deploy({
        name, tenantId: p.tenantId, source: 'termag', deployChangedOnly: false,
        resources: [{ name: `${p.engineKey}.bpmn`, content: laid }],
      });
      deploymentId = d.id;
      definition = Object.values(d.deployedProcessDefinitions ?? {})[0];
    }
    if (!definition) throw new Error(`deployment ${deploymentId} has no process definition`);
    // A new definition starts active; a suspended process keeps every version suspended. Read after the
    // deploy: a suspend recorded before it lists this version, and one recorded after it is seen here.
    if ((await store.process(p.id))?.suspendedAt) await engine.setProcessSuspended(p.engineKey, p.tenantId, true);
    try {
      await spaces.write(p.spaceId, versionPath(p.slug, v.version), Buffer.from(laid), {
        note: `agent process ${p.slug}: version ${v.version} deployed`, contentType: 'application/xml', mustBeNew: true,
      });
    } catch (err) {
      // 412: an earlier try wrote it. The copy is immutable once written.
      if (!(err instanceof SpaceOpError && err.status === 412)) throw err;
    }
    await store.markDeployed(p.id, v.id, { deploymentId, definitionId: definition.id, version: definition.version });
    log(`process ${p.id}: version ${v.version} deployed as ${definition.id}`);
    return (await store.version(p.id, v.version))?.state === 'superseded' ? 'superseded' : 'deployed';
  }

  // ── instances ──────────────────────────────────────────────────────────────

  async function start(caller: ProcessCaller, ref: string, body: { businessKey?: unknown; variables?: unknown }): Promise<RouteResult> {
    const l = await load(caller, ref, 'start');
    if ('refused' in l) return l.refused;
    const { p } = l;
    if (p.suspendedAt) return no({ status: 409, code: 'suspended', error: `${p.slug} is suspended; a person resumes it first` });
    const deployed = p.deployedVersionId ? (await store.versions(p.id)).find((v) => v.id === p.deployedVersionId) : null;
    if (!deployed?.engineDefinitionId) return no({ status: 409, code: 'not_deployed', error: `${p.slug} has no deployed version yet` });
    const businessKey = body.businessKey === undefined || body.businessKey === null ? null : body.businessKey;
    if (businessKey !== null && (typeof businessKey !== 'string' || !BUSINESS_KEY_RE.test(businessKey))) {
      return no({ status: 400, code: 'invalid_request', error: 'businessKey must be one line, at most 200 characters' });
    }
    const vars = body.variables ?? {};
    if (typeof vars !== 'object' || vars === null || Array.isArray(vars)) return no({ status: 400, code: 'invalid_request', error: 'variables must be an object' });
    for (const k of Object.keys(vars)) {
      if (!VARIABLE_NAME_RE.test(k) || RESERVED_VARIABLES.test(k)) return no({ status: 400, code: 'invalid_request', error: `variable name ${JSON.stringify(k)} isn't allowed` });
    }
    if (Buffer.byteLength(JSON.stringify(vars)) > VARIABLES_MAX_BYTES) return no({ status: 413, code: 'invalid_request', error: `variables are at most ${VARIABLES_MAX_BYTES} bytes of JSON` });
    const variables = vars as Record<string, PlainValue>;

    // The manual start is a record (C03): who started it and with what, before the engine hears of it.
    const recordId = await store.addRecord({
      processId: p.id, kind: 'manual', direction: 'in', producer: `person:${caller.userId}`, trust: 'person',
      keys: businessKey ? [businessKey] : [], payload: { businessKey, variables }, summary: 'Started by hand',
      dedupeKey: `manual:${randomUUID()}`,
    }, { messageName: '(manual start)', result: 'refused', processInstanceId: null });
    let instance: ProcessInstance;
    try {
      const engine = deps.engine();
      if (!engine) return no(DISABLED);
      instance = await engine.startProcessInstance({ id: deployed.engineDefinitionId }, {
        businessKey: businessKey ?? undefined,
        variables: toEngineVariables({ ...variables, termagRecordId: recordId, termagStartedBy: caller.userId }),
      });
    } catch (err) {
      return failure(err);
    }
    await store.setDelivery(recordId, 'started', instance.id);
    log(`process ${p.id}: instance ${instance.id} started by ${caller.userId} on version ${deployed.version}`);
    return ok({ instance: { id: instance.id, businessKey: instance.businessKey, version: deployed.version, definitionId: instance.definitionId, suspended: instance.suspended }, recordId }, 201);
  }

  async function instances(caller: ProcessCaller, ref: string): Promise<RouteResult> {
    const l = await load(caller, ref, 'read');
    if ('refused' in l) return l.refused;
    const { p } = l;
    const engine = deps.engine();
    if (!engine) return no(DISABLED);
    const byDefinition = new Map((await store.versions(p.id)).filter((v) => v.engineDefinitionId).map((v) => [v.engineDefinitionId!, v.version]));
    let rows: ProcessInstance[];
    try {
      rows = await engine.listProcessInstances({ processDefinitionKey: p.engineKey, tenantIdIn: [p.tenantId], maxResults: 200 });
    } catch (err) {
      return failure(err);
    }
    return ok({
      instances: rows.map((i) => ({ id: i.id, businessKey: i.businessKey, version: byDefinition.get(i.definitionId) ?? null, definitionId: i.definitionId, suspended: i.suspended })),
    });
  }

  async function incidents(caller: ProcessCaller, ref: string, query: { instance?: string }): Promise<RouteResult> {
    const l = await load(caller, ref, 'read');
    if ('refused' in l) return l.refused;
    const engine = deps.engine();
    if (!engine) return no(DISABLED);
    try {
      const list: ProcessIncident[] = await listProcessIncidents(engine as OperatonClient, l.p, { processInstanceId: query.instance });
      return ok({ incidents: list });
    } catch (err) {
      return failure(err);
    }
  }

  // ── suspend and resume ─────────────────────────────────────────────────────

  async function suspendRoute(caller: ProcessCaller, ref: string, body: { reason?: unknown }): Promise<RouteResult> {
    const l = await load(caller, ref, 'suspend');
    if ('refused' in l) return l.refused;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    try {
      const p = await suspendProcess(l.p, { kind: 'person', userId: caller.userId }, reason);
      return ok({ process: await view(p) });
    } catch (err) {
      return failure(err);
    }
  }

  async function resumeRoute(caller: ProcessCaller, ref: string): Promise<RouteResult> {
    const l = await load(caller, ref, 'resume');
    if ('refused' in l) return l.refused;
    try {
      const p = await resumeProcess(l.p, { kind: 'person', userId: caller.userId });
      return ok({ process: await view(p) });
    } catch (err) {
      return failure(err);
    }
  }

  /**
   * Suspends the process: its definition (every version) and its running
   * instances, so nothing new starts and running ones stop at their next
   * step. Reversible and lossless. For a person (the API), and later the
   * steward and the hard caps (Q22), which call this directly with their own
   * actor and a reason. Recorded before the engine is told, so a deploy that
   * finishes meanwhile suspends its own version. It fails closed: if the engine
   * refuses part-way, some versions may already be suspended, so the process
   * stays marked suspended (no new starts), a `process.suspended` record with
   * `complete: false` says so, and the error goes back to the caller. Suspending
   * again finishes it; resuming undoes it.
   */
  function suspendProcess(p: ProcessRow, actor: SuspendActor, reason: string): Promise<ProcessRow> {
    return inTurn(p.id, () => suspendNow(p, actor, reason));
  }

  async function suspendNow(given: ProcessRow, actor: SuspendActor, reason: string): Promise<ProcessRow> {
    const engine = deps.engine();
    if (!engine) throw new OperatonError('no engine configured', 0, null, 'processDefinition.suspend');
    const p = (await store.process(given.id)) ?? given;
    // Recorded first: a deploy that finishes after this reads it and suspends its own version (deploy below).
    const at = p.suspendedAt ?? now();
    await store.setSuspended(p.id, at);
    try {
      // Whatever versions the engine holds, whether or not termag finished recording a deploy of them.
      await engine.setProcessSuspended(p.engineKey, p.tenantId, true, { includeProcessInstances: true });
    } catch (err) {
      await noteSuspension(p, 'suspended', actorName(actor), reason, { complete: false, error: err instanceof Error ? err.message.slice(0, 500) : String(err) });
      throw err;
    }
    await noteSuspension(p, 'suspended', actorName(actor), reason, { complete: true });
    log(`process ${p.id}: suspended by ${actorName(actor)}${reason ? `: ${reason}` : ''}`);
    return { ...p, suspendedAt: at };
  }

  /**
   * Why a step of the process can't run now, for the step path to ask before a run (steps.ts): the creator's problem
   * (suspending the process for it), or `suspended` when the process is suspended, whoever suspended it; null when
   * it can run. Asked in the process's turn, so a suspend in flight is waited for and seen.
   */
  async function stepBlocker(processId: string): Promise<CreatorProblem | 'suspended' | null> {
    const o = await inspectCreator(processId);
    if (o.failed) log(`process ${processId}: suspending for its creator failed: ${o.failed.message}`);
    return o.problem ?? (o.suspended ? 'suspended' : null);
  }

  /**
   * Suspends the process if it can't run as its creator, as the sweep does, and finishes a suspension the engine
   * refused part-way, as whoever made it and with their reason, whether or not the creator can run the process now:
   * it is marked suspended, so the engine must be too, until a person resumes it. Read, decided and answered in the
   * process's turn, as a suspend or resume runs: never on a state one in flight is changing. When the engine refuses,
   * the process stays marked suspended (suspendNow fails closed), the next sweep finishes it, and `failed` says why.
   */
  function inspectCreator(processId: string): Promise<{ problem: CreatorProblem | null; suspended: boolean; failed?: Error }> {
    return inTurn(processId, async () => {
      const p = await store.process(processId);
      if (!p) return { problem: null, suspended: false };
      const problem = await creatorProblem(creatorDeps, p);
      const suspend = async (actor: SuspendActor, reason: string) => {
        try {
          await suspendNow(p, actor, reason);
          return undefined;
        } catch (err) {
          return err instanceof Error ? err : new Error(String(err));
        }
      };
      if (p.suspendedAt) {
        const left = await store.incompleteSuspension(p.id);
        const failed = left
          ? left.by
            ? await suspend({ kind: 'again', by: left.by }, left.reason)
            : problem
              ? await suspend({ kind: 'creator', problem }, creatorProblemText(problem, await nameOf(p.createdById)))
              : await suspend({ kind: 'again', by: 'termag:interrupted' }, 'a suspension that was interrupted before the engine confirmed it')
          : undefined;
        return { problem, suspended: true, failed };
      }
      if (!problem) return { problem: null, suspended: false };
      const failed = await suspend({ kind: 'creator', problem }, creatorProblemText(problem, await nameOf(p.createdById)));
      return { problem, suspended: true, failed };
    });
  }

  /**
   * The leader's sweep: every process not suspended whose creator can't run it is suspended, and a suspension the
   * engine refused part-way is tried again. Answers which it suspended, and why.
   */
  async function suspendUnrunnable(): Promise<Array<{ id: string; problem: CreatorProblem }>> {
    const out: Array<{ id: string; problem: CreatorProblem }> = [];
    for (const p of await store.processesToSweep()) {
      try {
        const { problem, failed } = await inspectCreator(p.id);
        if (failed) log(`process ${p.id}: suspending for its creator failed: ${failed.message}`);
        else if (problem) out.push({ id: p.id, problem });
      } catch (err) {
        log(`process ${p.id}: suspending for its creator failed: ${(err as Error).message}`);
      }
    }
    return out;
  }

  /** Resumes the definition and its instances. Only a person: the type has no other actor. */
  async function resumeProcess(p: ProcessRow, actor: ResumeActor): Promise<ProcessRow> {
    if (actor.kind !== 'person') throw new Error('only a person resumes a process');
    return inTurn(p.id, () => resumeNow(p, actor));
  }

  async function resumeNow(p: ProcessRow, actor: ResumeActor): Promise<ProcessRow> {
    const engine = deps.engine();
    if (!engine) throw new OperatonError('no engine configured', 0, null, 'processDefinition.suspend');
    await engine.setProcessSuspended(p.engineKey, p.tenantId, false, { includeProcessInstances: true });
    await store.setSuspended(p.id, null);
    await noteSuspension(p, 'resumed', actorName(actor), '');
    log(`process ${p.id}: resumed by ${actorName(actor)}`);
    return { ...p, suspendedAt: null };
  }

  /** Who suspended or resumed, and why, kept as a record of the process (no delivery: nothing goes to the engine). */
  async function noteSuspension(p: ProcessRow, kind: 'suspended' | 'resumed', by: string, reason: string, extra: Record<string, PlainValue> = {}): Promise<void> {
    const incomplete = extra.complete === false ? ' (incomplete: the engine refused part-way)' : '';
    await store.addRecord({
      processId: p.id, kind: `process.${kind}`, direction: 'in', producer: by, trust: by.startsWith('person:') ? 'person' : 'termag',
      keys: [], payload: { by, reason, ...extra }, summary: `${reason ? `${kind}: ${reason}` : kind}${incomplete}`, dedupeKey: `${kind}:${randomUUID()}`,
    });
  }

  /**
   * What a dashboard file may show (dashboard/data.ts): the same flag gate and
   * `read` check as the routes, for the file and for each process it names.
   */
  const dashboardAccess: DashboardAccess = {
    async gate(caller) {
      const off = await gate(caller);
      return off ? no(off) : null;
    },
    async file(caller, spaceRef, path, maxBytes) {
      let normalized: string;
      try { normalized = normalizeFilePath(path); } catch (err) { if (err instanceof SpacePathError) return null; throw err; }
      const space = await spaces.find(caller, spaceRef);
      if (!space || refusal('read', caller, await spaces.role(caller, space.id))) return null;
      const bytes = await spaces.read(space.id, normalized, maxBytes);
      if (!bytes || bytes.length > maxBytes) return null;
      return { spaceId: space.id, text: bytes.toString('utf8') };
    },
    async process(caller, ref, homeSpaceId) {
      // A bare slug names a process in the file's own space; an id is tried first.
      const p = (await resolve(caller, ref)) ?? (ref.includes(':') ? null : await store.processBySlug(homeSpaceId, ref));
      if (!p || refusal('read', caller, await roleFor(caller, p))) return null;
      const versions: Record<string, number> = {};
      for (const v of await store.versions(p.id)) if (v.engineDefinitionId) versions[v.engineDefinitionId] = v.version;
      return {
        id: p.id, slug: p.slug, label: `${(await spaces.name(p.spaceId)) ?? p.spaceId}:${p.slug}`,
        engineKey: p.engineKey, tenantId: p.tenantId, deployed: !!p.deployedVersionId, versions,
      };
    },
  };

  return {
    dashboardAccess,
    status, list, show, create, propose, approve, start, instances, incidents,
    suspend: suspendRoute, resume: resumeRoute,
    /** For the steward and the hard caps (Q22), and Q19's approval task: no route, no role check. */
    suspendProcess, resumeProcess, deploy,
    /** T9-6: the step path's check before a run, and the heartbeat's sweep (creator.ts). */
    stepBlocker, suspendUnrunnable,
  };
}

export type AgentProcesses = ReturnType<typeof agentProcesses>;

function readme(slug: string): string {
  return `# Agent process ${slug}

termag keeps this process's documents here:

- \`roles/<role>.md\`: the roles its agent steps (\`agent.<role>\`) run as.
- \`proposals/<n>/process.bpmn\`: each proposed version, exactly as checked and approved.
- \`versions/<n>/process.bpmn\`: each deployed version, laid out. Instances started on a version stay on it.

Propose a new version with \`termag process propose <space>:${slug} <path>\`; nothing runs until a person approves it.
`;
}
