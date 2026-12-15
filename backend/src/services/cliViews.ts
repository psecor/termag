/**
 * The JSON the `termag` CLI reads (routes/cliApi.ts). This is a contract with
 * shipped clients: add fields, never rename or remove them.
 *
 * Pure: rows in, views out. Agent connectivity and live status are passed in.
 */
import type { LifecycleView } from './boxLifecyclePolicy';
import type { DiskGrowState } from './boxDisk';
import { diskFullHint, type DiskFullHint } from './boxDiskFull';
import { resizeView, type ResizeEventRow, type ResizeView } from './boxResizePolicy';
import { isValidBoxName } from './boxNames';
import { cliSessionValidity, type CliSessionTimes } from './cliAuth';
import { projectDirUnder, resolveProjectRoot } from './projectPaths';
import { needsBoxRelaunch, toSetupStatus } from './projectSetup';
import type { CreatedFor } from '../routes/cliLifecycle';

export type BoxState =
  | 'provisioning' | 'running' | 'stopping' | 'stopped' | 'hibernating' | 'hibernated' | 'starting'
  | 'failed' | 'awaiting-agent' | 'unknown';

/** Instance.status in the PRD's vocabulary: a ready box is a running one. */
export function boxState(status: string): BoxState {
  switch (status) {
    case 'ready': return 'running';
    case 'provisioning':
    case 'stopping':
    case 'stopped':
    case 'hibernating':
    case 'hibernated':
    case 'starting':
    case 'failed':
    case 'awaiting-agent':
      return status;
    default: return 'unknown';
  }
}

// The PRD's naming rule. Older boxes may predate it; the CLI warns on those.
export function isAddressableName(name: string): boolean {
  return isValidBoxName(name);
}

/** The column holds only what routes/cliLifecycle.ts parseCreatedFor accepts; anything else reads as null. */
function createdFor(v: string | null | undefined): CreatedFor | null {
  return v === 'ask' ? 'ask' : null;
}

export interface BoxRow {
  id: string;
  name: string;
  kind: string;
  flavor: string;
  status: string;
  provisioningError: string | null;
  ec2InstanceId: string | null;
  region: string | null;
  hostUnixUser: string | null;
  createdAt: Date;
  readyAt: Date | null;
  /** Instance.setupEnabled; rows read before it existed have setup on. */
  setupEnabled?: boolean;
  /** Every live project on the box; `label` names one termag manages ("space orchestrator for <space>"). */
  projects: Array<{ id: string; name: string; label?: string }>;
  size?: string | null;
  instanceType?: string | null;
  /** The box's latest `resize` row in box_events (services/boxEvents.ts), when it has one. */
  resizeEvent?: ResizeEventRow | null;
  diskGiB?: number | null;
  /** Its unfinished or running disk grow (boxDisk.ts diskGrowState, from its latest `disk-grow` row), when it has one. */
  diskGrow?: DiskGrowState | null;
  /** The agent's last host sample of the home's disk, and the last update's report (boxDiskFull.ts reads them). */
  diskUsedPct?: number | null;
  lastUpdateOutcome?: string | null;
  lastUpdateDetail?: string | null;
  /** The connected agent's commit date, from its hello; null when it isn't connected or didn't say. */
  agentCommitAt?: Date | null;
  createdFor?: string | null;
  lifecycle?: LifecycleView | null;
  /** Whether a project on the box (archived ones included) is shared; left out where the caller didn't read it. */
  shared?: boolean;
}

export interface CliBox {
  id: string;
  name: string;
  addressable: boolean;
  kind: string;
  flavor: string;
  state: BoxState;
  status: string;
  agentConnected: boolean;
  error: string | null;
  ec2InstanceId: string | null;
  region: string | null;
  hostUnixUser: string | null;
  createdAt: string;
  readyAt: string | null;
  /** Whether termag sets the box up; false for one it only manages. */
  setupEnabled: boolean;
  /**
   * Every live project on the box, the space orchestrator's included and
   * labelled: `termag box rm` names them all before archiving them
   * (projectKind.ts inProjectLists: confirmations never hide one).
   */
  projects: Array<{ id: string; name: string; label?: string }>;
  /** small, medium or large (services/boxSize.ts); null for a box launched as the configured type, or external. */
  size: string | null;
  /** The EC2 type it launched as (or was resized to); null for older and external boxes. */
  instanceType: string | null;
  /** Its current or last resize (services/boxResizePolicy.ts resizeView); null when it never had one. */
  resize: ResizeView | null;
  /** The root disk in GiB it was made with (services/boxDiskSize.ts); null for older and external boxes. */
  diskGiB: number | null;
  /**
   * Present only while a disk grow runs, or when one got the volume to `diskGiB` but not its file system
   * (the box is out of space for the grow step): `termag box resize --disk <same GB>` finishes it.
   */
  diskGrow?: DiskGrowState;
  /**
   * Present only when the box's disk is full (boxDiskFull.ts, at least DISK_FULL_PCT used): what to run to unstick it,
   * which for a box whose agent predates the low-disk fixes (2026-11-20) starts with freeing space by hand.
   */
  diskFull?: DiskFullHint;
  /** 'ask' for a box made only for `termag ask` (`--for-ask`), else null. */
  createdFor: CreatedFor | null;
  /**
   * What auto-park will do with it, as the web UI's box list says (when it
   * stops, the warning before it, when it is terminated); null when its owner
   * couldn't be read.
   */
  lifecycle: LifecycleView | null;
  /**
   * Whether a project on the box, archived ones included, is shared with
   * someone (a ProjectShare). A share is a shell as the owner on this box,
   * so tools that leave a credential in the
   * owner's home refuse a shared box. Only the box
   * list reads it; other answers that shape a box leave it out.
   */
  shared?: boolean;
}

export function shapeBox(row: BoxRow, agentConnected: boolean): CliBox {
  const diskGrow = row.diskGrow ?? null;
  const diskFull = diskFullHint({
    name: row.name, kind: row.kind, ec2InstanceId: row.ec2InstanceId, diskUsedPct: row.diskUsedPct, diskGiB: row.diskGiB, lastUpdateOutcome: row.lastUpdateOutcome,
    lastUpdateDetail: row.lastUpdateDetail, agentCommitAt: row.agentCommitAt, diskGrow,
  });
  return {
    id: row.id,
    name: row.name,
    addressable: isAddressableName(row.name),
    kind: row.kind,
    flavor: row.flavor,
    state: boxState(row.status),
    status: row.status,
    agentConnected,
    error: row.status === 'failed' ? row.provisioningError : null,
    ec2InstanceId: row.ec2InstanceId,
    region: row.region,
    hostUnixUser: row.hostUnixUser,
    createdAt: row.createdAt.toISOString(),
    readyAt: row.readyAt ? row.readyAt.toISOString() : null,
    setupEnabled: row.setupEnabled !== false,
    projects: row.projects.map(p => ({ id: p.id, name: p.name, ...(p.label ? { label: p.label } : {}) })),
    size: row.size ?? null,
    instanceType: row.instanceType ?? null,
    resize: resizeView(row.resizeEvent),
    diskGiB: row.diskGiB ?? null,
    ...(diskGrow ? { diskGrow } : {}),
    ...(diskFull ? { diskFull } : {}),
    createdFor: createdFor(row.createdFor),
    lifecycle: row.lifecycle ?? null,
    ...(row.shared === undefined ? {} : { shared: row.shared }),
  };
}

export interface ProjectRow {
  id: string;
  name: string;
  instanceId: string | null;
  lastActiveAt: Date;
  instance: {
    id: string; name: string; hostHome?: string | null;
    kind?: string; status?: string; provisioningError?: string | null;
  } | null;
  user: { unixUsername: string };
  workstreams: Array<{ name: string }>;
  workflows: Array<{ provider: string | null }>;
  /** Project.repoUrl, setupStatus, setupError: the clone the web UI's tile shows (services/projectSetup.ts). */
  repoUrl?: string | null;
  setupStatus?: string | null;
  setupError?: string | null;
  /** Project.dir: the static layout's checkout (~/code/<repo>) when it has one (services/staticLayout.ts). */
  dir?: string | null;
  createdFor?: string | null;
}

/**
 * Where a project's setup is, in the terms of the web UI's clone tile
 * (frontend/src/utils/cloneTile.ts), which reads the same columns:
 *
 *   waiting  nothing has started on the box yet (its agent is not connected,
 *            or it is still waiting for GitHub delivery or the claim's dotfiles)
 *   cloning  the box's clone unit is running
 *   done     the checkout is in place and the project's sessions were started
 *   failed   see `error`; POST /projects/:id/clone/retry tries again
 *   unknown  the checkout was typed into the agent pane by an agent without
 *            durable clones (`project-clone-v1`): nothing reports how it went,
 *            so only the directory's existence says anything
 */
export type CloneState = 'waiting' | 'cloning' | 'done' | 'failed' | 'unknown';

export interface CliClone {
  state: CloneState;
  /** Project.setupStatus as stored: none | pending | cloning | ready | failed (or text a newer release wrote). */
  setupStatus: string;
  /** Why it failed; null unless `state` is failed. */
  error: string | null;
  /** The repository being cloned; null for an empty project waiting for its box. */
  repoUrl: string | null;
  /** Whether POST /projects/:id/clone/retry acts: a failed clone, or one waiting on a box that failed to launch. */
  retryable: boolean;
}

/**
 * Null when there is nothing to wait for: an empty project already set up
 * (or a failed clone started empty, which drops the repository).
 */
export function shapeClone(row: Pick<ProjectRow, 'repoUrl' | 'setupStatus' | 'setupError' | 'instance'>): CliClone | null {
  const raw = row.setupStatus ?? 'none';
  const status = toSetupStatus(raw);
  const repoUrl = row.repoUrl ?? null;
  const box = row.instance && row.instance.kind !== undefined && row.instance.status !== undefined
    ? { kind: row.instance.kind, status: row.instance.status }
    : null;
  const relaunch = needsBoxRelaunch(raw, box);
  const view = (state: CloneState, error: string | null = null): CliClone => ({
    state, setupStatus: raw, error, repoUrl, retryable: state === 'failed' && (status === 'failed' || relaunch),
  });
  switch (status) {
    case 'none': return repoUrl ? view('unknown') : null;
    case 'pending': {
      if (!relaunch) return view('waiting');
      const detail = row.instance?.provisioningError?.trim();
      return view('failed', `The box failed to launch${detail ? `: ${detail}` : ''}. Retry launches a new one.`);
    }
    case 'cloning': return view('cloning');
    case 'ready': return view('done');
    case 'failed': return view('failed', row.setupError?.trim() || (repoUrl ? 'clone failed' : 'setup failed'));
    default: return view('unknown');
  }
}

export interface LiveStatus {
  status: string;
  waitingReason?: string | null;
  rateLimited?: unknown;
  source?: string;
}

export interface CliProject {
  id: string;
  name: string;
  ref: string;
  box: { id: string; name: string };
  provider: string | null;
  status: string;
  waitingReason: string | null;
  rateLimited: unknown;
  workstreams: string[];
  lastActiveAt: string;
  /** The main workstream's working directory on the box (`termag ssh <box>/<project>`). */
  directory: string;
  /** The main workstream's tmux sessions (`termag attach`); null when the caller didn't supply them. */
  sessions: ProjectSessions | null;
  /** The project's clone (shapeClone); null when there is none to wait for. */
  clone: CliClone | null;
  /** 'ask' for a project made only for `termag ask` (`--for-ask`), else null. */
  createdFor: CreatedFor | null;
}

export interface ProjectSessions {
  agent: string;
  ctrl: string;
}

/**
 * Null for a project with no box: the PRD addresses every project as
 * <box>/<project>, and orchestrator-host projects have no box part.
 * `agentStatus` is looked up for the project's main agent session.
 */
export function shapeProject(row: ProjectRow, agentStatus: LiveStatus | undefined, sessions?: ProjectSessions): CliProject | null {
  if (!row.instance) return null;
  const workstreams = row.workstreams.length ? row.workstreams.map(w => w.name) : ['main'];
  const root = resolveProjectRoot({ ownerUnixUser: row.user.unixUsername, hostHome: row.instance.hostHome });
  return {
    id: row.id,
    name: row.name,
    ref: `${row.instance.name}/${row.name}`,
    box: { id: row.instance.id, name: row.instance.name },
    provider: row.workflows[0]?.provider ?? null,
    status: agentStatus?.status ?? 'not_running',
    waitingReason: agentStatus?.waitingReason ?? null,
    rateLimited: agentStatus?.rateLimited ?? null,
    workstreams,
    lastActiveAt: row.lastActiveAt.toISOString(),
    // Where its checkout is: the static layout's ~/code/<repo>, or ~/code for a multi-repo project (the project directory links there), else the project directory.
    directory: row.dir ?? projectDirUnder(root, row.name),
    sessions: sessions ?? null,
    clone: shapeClone(row),
    createdFor: createdFor(row.createdFor),
  };
}

export interface DeviceRow extends CliSessionTimes {
  id: string;
  deviceName: string;
  tokenPrefix: string;
}

export interface CliDevice {
  id: string;
  deviceName: string;
  tokenPrefix: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
}

/** Live devices only: revoked and lapsed sessions are dropped. */
export function shapeDevices(rows: DeviceRow[], now: Date): CliDevice[] {
  const out: CliDevice[] = [];
  for (const row of rows) {
    const v = cliSessionValidity(row, now);
    if (!v.valid) continue;
    out.push({
      id: row.id,
      deviceName: row.deviceName,
      tokenPrefix: row.tokenPrefix,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: row.lastUsedAt.toISOString(),
      expiresAt: v.expiresAt.toISOString(),
    });
  }
  return out;
}
