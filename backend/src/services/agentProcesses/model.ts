/**
 * Agent processes' rules that need no I/O ("Processes,
 * versions and instances"): who may do what, the version states and approval,
 * a process's slug and paths, and the BPMN a version deploys as.
 *
 * Who: a person acts by their role in the process's project (T9-6:
 * UserProjectMember, services/projectAccess.ts `roleOf`, which the project's
 * files space mirrors); a box's own credential reads by the files space's
 * access (processes.ts `roleFor`). Any member reads; creating a process, proposing a version,
 * approving one, starting an instance, suspending and resuming need an editor
 * or owner, and a person (decisions.md): a browser session, or a CLI sign-in
 * made off any box. A box's own credential, and a sign-in made on a box, which
 * every process on that box can read, act with someone's role, and never count.
 */
import { createHash } from 'node:crypto';
import { createModdle, genericAttr, OPERATON_NS } from './checker/termagProperties';
import type { SpaceRole } from '../spaces/spaceAccess';
import { roleAtLeast } from '../spaces/spaceAccess';

// ── Callers and permissions ──────────────────────────────────────────────────

/**
 * Who is calling: `browser` (a session cookie), `device` (a CLI sign-in made
 * off any box), `box-device` (a CLI sign-in made on a box) or `box` (a box's
 * own credential).
 */
export type CallerVia = 'browser' | 'device' | 'box-device' | 'box';

export interface ProcessCaller {
  userId: string;
  via: CallerVia;
  /** The box a `box` caller is, for its space access. */
  instanceId?: string | null;
}

export function isPerson(caller: ProcessCaller): boolean {
  return caller.via === 'browser' || caller.via === 'device';
}

export type Refusal = { status: number; code: string; error: string };

export type Action = 'read' | 'create' | 'propose' | 'approve' | 'start' | 'suspend' | 'resume';

/** null: allowed. `role` is the caller's role for the process: a person's in its project, a box's in its files space; null for none. */
export function refusal(action: Action, caller: ProcessCaller, role: SpaceRole | null): Refusal | null {
  if (!role) return NOT_FOUND;
  if (action === 'read') return null;
  if (!isPerson(caller)) {
    return {
      status: 403, code: 'not_a_person',
      error: caller.via === 'box'
        ? "A box's own credential can only read agent processes: creating, proposing, approving, starting, suspending and resuming need a person, from the browser or from `termag` signed in on a laptop"
        : 'This sign-in was made on a box, where every process can use it, so it can only read agent processes: do this from the browser or from `termag` signed in on a laptop',
    };
  }
  if (!roleAtLeast(role, 'editor')) {
    return { status: 403, code: 'forbidden', error: `You are a ${role} of this project; this needs an editor or owner` };
  }
  return null;
}

export const NOT_FOUND: Refusal = { status: 404, code: 'not_found', error: 'No such agent process' };
export const DISABLED: Refusal = { status: 404, code: 'agent_processes_disabled', error: 'Agent processes are not on for you' };

// ── Slugs and paths ──────────────────────────────────────────────────────────

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PROCESSES_DIR = '.termag/processes/';

export function processDir(slug: string): string {
  return `${PROCESSES_DIR}${slug}/`;
}

/** The exact bytes a version was proposed with, kept until it's approved (and after). */
export function proposalPath(slug: string, version: number): string {
  return `${processDir(slug)}proposals/${version}/process.bpmn`;
}

/** The laid-out copy of a deployed version. */
export function versionPath(slug: string, version: number): string {
  return `${processDir(slug)}versions/${version}/process.bpmn`;
}

export function engineKeyOf(processId: string): string {
  return `ap_${processId}`;
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export const BPMN_MAX_BYTES = 1024 * 1024;

// ── Versions ─────────────────────────────────────────────────────────────────

/**
 * draft | checked | awaiting-approval | approved | rejected | deployed | superseded.
 * A hand-written proposal that passes the checker is `awaiting-approval`; one
 * that fails is `checked` (its checker result says why) and can never be
 * approved. `approved` is the step between a person's yes and the deploy: a
 * failed deploy leaves it there, and approving again retries the deploy.
 */
export type VersionState = 'draft' | 'checked' | 'awaiting-approval' | 'approved' | 'rejected' | 'deployed' | 'superseded';

/** Where a version came from. Agent proposals (`agent-proposal`, `interview`) approve through `ap_version_approval` (Q19). */
export type VersionSource = 'hand-written' | 'person-request' | 'agent-proposal' | 'interview';

/** Sources the person who asked confirms directly: their yes is the approval. */
export const DIRECT_APPROVAL_SOURCES: readonly VersionSource[] = ['hand-written', 'person-request'];

export interface VersionFacts {
  version: number;
  source: string;
  state: string;
  requestedById: string | null;
  approvedById: string | null;
  checkerOk: boolean;
}

export type ApprovalDecision =
  | { kind: 'approve' }
  /** Already approved by this person and not yet deployed: deploy again. */
  | { kind: 'retry-deploy' }
  | { kind: 'already-deployed' }
  | ({ kind: 'refuse' } & Refusal);

/**
 * Whether `userId` may approve this version now. Only the direct path exists
 * in Q5: the person who asked for a hand-written (or person-requested) version
 * confirms its diff. An agent's proposal waits for its approval task (Q19),
 * which approves through the same deploy. Nothing deploys unapproved or with
 * a checker violation.
 */
export function approvalDecision(v: VersionFacts, userId: string, deployedVersion: number | null): ApprovalDecision {
  if (v.state === 'deployed') return { kind: 'already-deployed' };
  // Before the retry: an older version left approved by a failed deploy must never replace a newer deployed one.
  if (deployedVersion !== null && v.version < deployedVersion) {
    return refuse(409, 'superseded', `Version ${deployedVersion} is already deployed; propose a new version instead`);
  }
  if (v.state === 'approved' && v.approvedById === userId) {
    return v.checkerOk ? { kind: 'retry-deploy' } : refuse(409, 'checker_failed', `Version ${v.version} no longer passes the checker`);
  }
  if (v.state === 'checked' || !v.checkerOk) {
    return refuse(409, 'checker_failed', `Version ${v.version} fails the checker, so it can't be approved; fix it and propose again`);
  }
  if (v.state !== 'awaiting-approval') {
    return refuse(409, 'not_awaiting_approval', `Version ${v.version} is ${v.state}, not awaiting approval`);
  }
  if (!(DIRECT_APPROVAL_SOURCES as readonly string[]).includes(v.source)) {
    // The seam for Q19: an agent's proposal is approved through its ap_version_approval user task.
    return refuse(409, 'needs_approval_task', `Version ${v.version} is an agent's proposal: it is approved through its approval task in Needs-you`);
  }
  if (v.requestedById !== userId) {
    return refuse(403, 'not_requester', `Only the person who proposed version ${v.version} can confirm it`);
  }
  return { kind: 'approve' };
}

function refuse(status: number, code: string, error: string): ApprovalDecision {
  return { kind: 'refuse', status, code, error };
}

// ── The BPMN a version deploys as ────────────────────────────────────────────

/** The engine keeps history this long when the definition doesn't say (records are kept 180 days too). */
export const DEFAULT_HISTORY_TTL = 'P180D';

export interface NormalizedBpmn {
  xml: string;
  /** The process id the author wrote, before it became the engine key. */
  authoredId: string | null;
}

/**
 * The definition as termag stores, checks and deploys it: its one process's id
 * becomes the process's engine key (references follow, since moddle writes
 * them from the element), and a missing `operaton:historyTimeToLive` becomes
 * 180 days, which Operaton requires. Throws on XML that doesn't parse or has
 * no single process; the checker reports those, so the caller checks the
 * original first.
 */
export async function normalizeBpmn(xml: string, engineKey: string, opts: { projectId?: string } = {}): Promise<NormalizedBpmn> {
  const moddle = createModdle();
  const { rootElement: defs } = await moddle.fromXML(xml);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const procs = ((defs as any).rootElements ?? []).filter((e: any) => e.$type === 'bpmn:Process');
  if (procs.length !== 1) throw new Error(`a definition has exactly one process (found ${procs.length})`);
  const proc = procs[0];
  const authoredId = typeof proc.id === 'string' ? proc.id : null;
  proc.id = engineKey;
  if (!genericAttr(proc, 'operaton:historyTimeToLive')) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = defs as any;
    if (!Object.entries(d.$attrs).some(([k, v]) => k.startsWith('xmlns:') && v === OPERATON_NS)) d.$attrs['xmlns:operaton'] = OPERATON_NS;
    const prefix = Object.entries(d.$attrs).find(([k, v]) => k.startsWith('xmlns:') && v === OPERATON_NS)![0].slice('xmlns:'.length);
    proc.$attrs[`${prefix}:historyTimeToLive`] = DEFAULT_HISTORY_TTL;
  }
  if (opts.projectId) projectCandidateGroups(defs, proc, opts.projectId);
  const { xml: out } = await moddle.toXML(defs, { format: true });
  return { xml: out, authoredId };
}

// ── Message start names ──────────────────────────────────────────────────────

/**
 * A message start event's name carries its process: `<process>/<record kind>`
 * (decisions.md). A record of that kind starts every deployed process in the
 * project that starts on it, and the names stay unique in the tenant, as
 * Operaton requires. `<process>` is the process's slug (unique in its project's
 * files space).
 */
export function startMessageName(processSlug: string, kind: string): string {
  return `${processSlug}/${kind}`;
}

/** The record kind of a late answer (userTasks.ts). */
export const LATE_ANSWER_KIND = 'late-answer';

// ── Who answers a user task ──────────────────────────────────────────────────

/**
 * A user task's candidate groups name the project's roles that answer it:
 * `project:<projectId>:editor` (its editors and owners) or
 * `project:<projectId>:owner` (its owners). termag resolves them from the
 * project's members (UserProjectMember) when it lists and answers tasks;
 * nothing is synced into the engine.
 */
export const CANDIDATE_ROLES = ['editor', 'owner'] as const;
export type CandidateRole = typeof CANDIDATE_ROLES[number];

export function candidateGroup(projectId: string, role: CandidateRole): string {
  return `project:${projectId}:${role}`;
}

/** The project and role a candidate group names, or null for a group that isn't one of termag's. */
export function parseCandidateGroup(group: string): { projectId: string; role: CandidateRole } | null {
  const m = /^project:([A-Za-z0-9_-]{1,64}):(editor|owner)$/.exec(group);
  return m ? { projectId: m[1]!, role: m[2] as CandidateRole } : null;
}

/**
 * An author writes `editor` or `owner` (or `editors`, `owners`; nothing is `editor`) in a
 * user task's `operaton:candidateGroups`; the deployed definition names this
 * project's groups. Groups already in the project form are kept, and any
 * other group is left as written: no one in termag answers it (Q17's checker
 * refuses it).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function projectCandidateGroups(defs: any, proc: any, projectId: string): void {
  const prefix = operatonPrefix(defs);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walk = (els: any[]) => {
    for (const el of els ?? []) {
      if (el.$type === 'bpmn:SubProcess') walk(el.flowElements);
      if (el.$type !== 'bpmn:UserTask') continue;
      el.$attrs ??= {};
      const key = Object.keys(el.$attrs).find((k) => k.endsWith(':candidateGroups') && defs.$attrs[`xmlns:${k.split(':')[0]}`] === OPERATON_NS)
        ?? `${prefix}:candidateGroups`;
      const written = typeof el.$attrs[key] === 'string' ? (el.$attrs[key] as string) : '';
      const groups = written.split(',').map((g) => g.trim()).filter(Boolean);
      const out = (groups.length ? groups : ['editor']).map((g) => {
        const role = g.replace(/s$/, '');
        return (CANDIDATE_ROLES as readonly string[]).includes(role) ? candidateGroup(projectId, role as CandidateRole) : g;
      });
      el.$attrs[key] = [...new Set(out)].join(',');
    }
  };
  walk(proc.flowElements);
}

/** The prefix the definitions bind to Operaton's namespace, declaring `operaton` when none does. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function operatonPrefix(d: any): string {
  if (!Object.entries(d.$attrs).some(([k, v]) => k.startsWith('xmlns:') && v === OPERATON_NS)) d.$attrs['xmlns:operaton'] = OPERATON_NS;
  return Object.entries(d.$attrs).find(([k, v]) => k.startsWith('xmlns:') && v === OPERATON_NS)![0].slice('xmlns:'.length);
}

/** The process and record kind a message start name names, or null for a name that isn't in that form. */
export function parseStartMessageName(name: string): { process: string; kind: string } | null {
  const m = /^([a-z0-9][a-z0-9-]{0,39})\/([a-z][a-z0-9-]{0,39})$/.exec(name);
  return m ? { process: m[1]!, kind: m[2]! } : null;
}

// ── Element diff ─────────────────────────────────────────────────────────────

export interface ElementDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/**
 * What a version adds, removes or changes against another, by id: what a
 * person confirms with `--approve` until the diagram diff (Q18) draws it.
 * Every element counts, with everything that changes what runs: its
 * attributes, extension elements (all `operaton:*`, not only termag's
 * properties: input/output mappings, forms, fields), documentation,
 * conditions, timers and flows. So do the definition's other root elements
 * (messages, errors, signals), by their ids, and the process's own
 * attributes and documentation, as `(process)`. A gateway also counts the
 * order of its outgoing flows, which decides which branch wins. Only layout
 * (DI) doesn't.
 */
export async function elementDiff(beforeXml: string | null, afterXml: string): Promise<ElementDiff> {
  const before = beforeXml ? await signatures(beforeXml) : new Map<string, string>();
  const after = await signatures(afterXml);
  const added: string[] = [], removed: string[] = [], changed: string[] = [];
  for (const [id, sig] of after) {
    const old = before.get(id);
    if (old === undefined) added.push(id);
    else if (old !== sig) changed.push(id);
  }
  for (const id of before.keys()) if (!after.has(id)) removed.push(id);
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

/** The pseudo-id the process's own attributes and documentation are compared under. */
export const PROCESS_ENTRY = '(process)';

async function signatures(xml: string): Promise<Map<string, string>> {
  const { rootElement: defs } = await createModdle().fromXML(xml);
  const out = new Map<string, string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const root of (defs as any).rootElements ?? []) {
    if (root.$type !== 'bpmn:Process') { out.set(String(root.id), JSON.stringify(shape(root, 0, []))); continue; }
    out.set(PROCESS_ENTRY, JSON.stringify(shape(root, 0, ['flowElements', 'id'])));
    const flows = (root.flowElements ?? []) as Array<{ $type: string; id?: unknown; sourceRef?: { id?: unknown } }>;
    for (const el of flows) {
      const sig = shape(el, 0, []) as Record<string, unknown>;
      // A gateway takes the first matching flow in the order they are written, so that order is part of what it does.
      if (el.$type === 'bpmn:ExclusiveGateway' || el.$type === 'bpmn:InclusiveGateway') {
        sig.$flowOrder = flows.filter((f) => f.$type === 'bpmn:SequenceFlow' && f.sourceRef === el).map((f) => String(f.id));
      }
      out.set(String(el.id), JSON.stringify(sig));
    }
  }
  return out;
}

/** Keys that are links back or layout, not what runs: the incoming/outgoing lists repeat the flows' own refs. */
const SKIP_KEYS = new Set(['di', 'incoming', 'outgoing']);

/**
 * An element as plain data, for comparing. A property moddle's descriptor
 * marks as a reference (`sourceRef`, `attachedToRef`, `messageRef`, …) becomes
 * the id it points at; everything the element owns is followed, ids or not
 * (documentation, conditions, timer definitions, extension elements).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function shape(v: any, depth: number, skip: readonly string[]): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (depth > 16) return '…';
  if (Array.isArray(v)) return v.map((x) => shape(x, depth + 1, []));
  const o: Record<string, unknown> = {};
  if (v.$type) o.$type = v.$type;
  const props = v.$descriptor?.propertiesByName ?? {};
  // moddle keeps references off the element's own keys, so take the descriptor's properties too.
  const keys = new Set(Object.keys(v));
  for (const d of v.$descriptor?.properties ?? []) if (v[d.name] !== undefined) keys.add(d.name);
  for (const k of [...keys].sort()) {
    if (k.startsWith('$') || SKIP_KEYS.has(k) || (depth === 0 && skip.includes(k))) continue;
    if (props[k]?.isReference) {
      const ref = (x: { id?: unknown } | null | undefined) => (x && typeof x === 'object' ? `#${String(x.id)}` : x);
      o[k] = Array.isArray(v[k]) ? v[k].map(ref) : ref(v[k]);
    } else {
      o[k] = shape(v[k], depth + 1, []);
    }
  }
  if (v.$attrs) for (const k of Object.keys(v.$attrs).sort()) if (!k.startsWith('xmlns')) o[`@${k}`] = v.$attrs[k];
  // Extension elements moddle has no schema for (operaton:*) keep their content here.
  if (Array.isArray(v.$children)) o.$children = v.$children.map((x: unknown) => shape(x, depth + 1, []));
  if (v.$body !== undefined) o.$body = v.$body;
  return o;
}
