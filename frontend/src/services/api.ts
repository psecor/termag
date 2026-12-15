import axios from 'axios';
import type { SessionIcon } from '../types';
import type { UsagePace } from '../usage/pace';
import type { SpendSummaryData } from '../usage/spend';
import type { UsageTermag } from '../usage/termag';
import { connectionTracker } from '../utils/connectionTracker';
import { viewerTimeZone } from '../utils/dates';
import type { ThemeSettings } from '../theme/schema';
import type { OrgAccess } from '../pages/settings/githubOrgCopy';
import type { DroppedMessage } from '../chat/unsentMessages';
import type { BackendBreakdown, ModelBreakdown, ProjectBreakdown } from '../usage/spendBreakdown';
import { Project, BrowserTab, ChromeWindow, WorkflowType, AgentProvider, User, BoxPlacementPolicy, ChatSendMode, ProjectInvite, ProjectShareInfo, Instance, InstanceKind, BoxLifecycle, AutoTerminatedBox, Workstream, CloudSession, CloudSessionEvent, HandoffMode } from '../types';
import type { PlacementView } from '../chat/boxPlacement';
import type { BoxGateState } from '../boxGate';
import type { WorkspaceRepoInput } from '../utils/multiRepo';
import type { ProjectRepoView } from '../utils/projectRepos';
import type { BoxSize, BoxSizeOptions } from '../utils/boxSize';
import { projectKindTraits, type ProjectKind } from '../utils/projectKind';
import type { BoxResizeInfo, GrowView, ResizeView } from '../utils/boxResize';
import { chatModelWire, type ChatEffortWire, type ChatModelId } from '../chat/composer';
import type { ChatAskThread } from '../chat/asks';
import type { ChatAgentsPage } from '../chat/chatAgents';
import type { ChatGoal } from '../chat/chatGoal';
import type { PaneSubagentsAnswer } from '../chat/paneSubagents';
import type { TryEarlyAnswer } from '../whatsNew/tryEarly';
import { sendClientHeader } from '../buildInfo';
import { holdWhileEdgeSignedOut, isEdgeSignedOut, isEdgeSignedOutError } from '../utils/edgeSession';

const api = axios.create({
  baseURL: '/termag',
  withCredentials: true,
});
sendClientHeader(api);
holdWhileEdgeSignedOut(api);

// Every REST round-trip is evidence about reachability. An HTTP response of
// any status (even 401/500) proves a termag server answered; only a
// network-level failure — no response object — counts against us. This is
// what makes an outage show up the moment the user does anything, and it
// turns the existing 5s warp sample into a passive liveness probe for free.
api.interceptors.response.use(
  (res) => { connectionTracker.contact('http'); return res; },
  (err) => {
    // Held unsent while signed out at the edge: no evidence either way.
    if (isEdgeSignedOutError(err)) return Promise.reject(err);
    if (err?.response) connectionTracker.contact('http');
    else connectionTracker.failure();
    return Promise.reject(err);
  },
);

// Mirrors backend routes/auth.ts AuthMode: 'okta' = identity from the ALB edge,
// 'oidc' = in-app OpenID Connect flow (container deployments), 'local' = the
// e2e stack's loopback-only sign-in with no identity provider.
export type AuthMode = 'google' | 'okta' | 'oidc' | 'local';

// Any subset of the user's preferences; the backend validates each field on
// its own. The theme is sent whole (see theme/schema.ts).
export interface PreferencesPatch {
  defaultAgentProvider?: AgentProvider;
  dotfilesRepoUrl?: string | null;
  theme?: ThemeSettings;
  /** Skip Slack/Discord "waiting" posts while this user has a push device. */
  pushMutesChat?: boolean;
  /** Notify when a chat finishes its turn. */
  chatTurnNotify?: boolean;
  /** Settings > Telemetry: chat session titles in termag's telemetry (docs/agents/observability.md, session.titled). */
  telemetryTitles?: boolean;
  /** Settings > Box notices: Slack DMs before and after termag stops a box on its own. */
  boxIdleNotify?: boolean;
  /** Where later visits open; refused while onboarding-refresh-enabled is off. */
  uiMode?: 'simple' | 'full' | null;
  chatNudgeDismissed?: boolean;
  /** Settings > Where new sessions run; null follows the org default. Refused while box-placement-enabled is off. */
  boxPlacement?: BoxPlacementPolicy | null;
  /** Settings > Chat: steer (send now) or queue, while the agent works. */
  chatSendMode?: ChatSendMode;
  /** Settings > Chat, Idle compaction. Refused while chat-idle-compaction-enabled is off. */
  idleCompaction?: boolean;
  /** Settings > Lab, Start in Lab. Refused while start-in-lab-enabled is off. */
  startInLab?: boolean;
  /** Settings > My files, "Put My files on my boxes" (off removes its box grants). Refused while project-files-enabled is off. */
  myFilesOnBoxes?: boolean;
  /** Settings > My files, "Use an existing space as My files…": a space the caller owns. 409 space_in_use, 403 space_not_owned. */
  myFilesSpace?: string;
}

export const authApi = {
  // Sign-in sends this browser's zone (viewerTimeZone), kept as User.timeZone: working time's day, the tool sweep's night.
  me: (): Promise<User> => api.get('/auth/me', { params: { tz: viewerTimeZone() } }).then(r => r.data),
  logout: () => api.post('/auth/logout').then(r => r.data),
  updatePreferences: (data: PreferencesPatch): Promise<User> =>
    api.put('/auth/me/preferences', data).then(r => r.data),
  /** Their My files, made now if they have none (the Files tab's My files as it opens). 404 project_files_disabled while it's off. */
  ensureMyFiles: (): Promise<{ myFilesSpace: string; myFilesOnBoxes: boolean }> =>
    api.post('/auth/me/my-files').then(r => r.data),
  /** First-run wizard finished/skipped (true) or re-offer it (false). */
  setOnboarded: (done: boolean): Promise<User> =>
    api.put('/auth/me/onboarding', { done }).then(r => r.data),
  // Which sign-in mechanism the backend is configured for (AUTH_MODE). Drives
  // the login page's provider label. Reachable unauthenticated.
  config: (): Promise<{ mode: AuthMode }> => api.get('/auth/config').then(r => r.data),
  // Mode-agnostic entry point; the backend routes to Google OAuth or the Okta
  // edge depending on AUTH_MODE.
  loginUrl: () => '/termag/auth/login',
};

// Web push for the phone client.
export interface PushConfig { enabled: boolean; publicKey: string | null }
export interface PushDevice { id: string; userAgent: string | null; createdAt: string; lastUsedAt: string | null; failedAt: string | null }
export interface PushSubscriptionBody { endpoint: string; keys: { p256dh: string; auth: string } }
export const pushApi = {
  config: (): Promise<PushConfig> => api.get('/api/push/config').then(r => r.data),
  devices: (): Promise<{ subscriptions: PushDevice[] }> => api.get('/api/push/subscriptions').then(r => r.data),
  subscribe: (subscription: PushSubscriptionBody, userAgent: string): Promise<{ id: string }> =>
    api.post('/api/push/subscriptions', { subscription, userAgent }).then(r => r.data),
  unsubscribe: (endpoint: string): Promise<void> =>
    api.delete('/api/push/subscriptions', { data: { endpoint } }).then(() => undefined),
  test: (): Promise<{ sent: number; failed: number }> => api.post('/api/push/test').then(r => r.data),
};


// The deployment's flag values (TERMAG_FLAGS), read by useFlag (flags.ts).
export const featureFlagsApi = {
  get: (): Promise<{ flags: Record<string, unknown> }> =>
    api.get('/api/flags').then(r => r.data),
};

export interface ProjectTemplateInfo { id: string; label: string; repoUrl: string; blurb: string }

export const projectsApi = {
  // Runs on: Auto: a session still waiting on a box that won't wake moves to a new box.
  moveToNewBox: (id: string): Promise<{ instanceId: string; name: string }> => api.post(`/api/projects/${id}/new-box`).then(r => r.data),
  // A space orchestrator's project is never listed (utils/projectKind.ts); the backend leaves it out too.
  automationCheckout: (id: string): Promise<Project | null> =>
    api.get<Project[]>('/api/projects', { params: { automationCheckout: id } }).then(r => r.data[0] ?? null),
  list: (): Promise<Project[]> => api.get('/api/projects').then(r => (r.data as Project[]).filter(p => projectKindTraits(p.kind).inProjectLists)),
  create: (data: {
    name: string;
    description?: string;
    color?: string;
    instanceId?: string | null;
    initialAgent?: { enabled: boolean; provider: AgentProvider; backend?: string | null; model?: string | null };
    /** Start as a clone of this GitHub repo; the clone runs in the agent pane before the agent launches. */
    repoUrl?: string | null;
    defaultBranch?: string | null;
    /** The session replay this tab is recording (observability.ts replaySessionId); the agent launch files its Claude Code spans under it. */
    replaySessionId?: string | null;
    /** The creator trusts the repository: its chat's Claude runs tools without asking (backend services/chatTrust.ts). */
    chatTrusted?: boolean;
    /** Several repositories in one project (multi-repo-projects-enabled); replaces repoUrl/defaultBranch. */
    repos?: WorkspaceRepoInput[];
    /** An environment's name: the project holds its repositories; replaces repoUrl, defaultBranch and repos. */
    environment?: string | null;
    /** With environment, required: the checkouts it was read as (and any Full access granted for), each repository at its branch; a 409 environment_repos_changed when it now resolves to others. */
    environmentRepos?: Array<{ repo: string; branch?: string }>;
    /** Simple-UI chat: opus, sonnet, haiku, or null for Claude's default. */
    claudeModel?: 'opus' | 'sonnet' | 'haiku' | null;
    /** New session's "Act as an orchestrator" (backend: kept only with chatTrusted). */
    chatOrchestrator?: boolean;
    /** The box this submit created came from the warm pool (telemetry only; backend services/productEvents.ts). */
    warmClaimed?: boolean;
    /** New session's space for the chat, or null for "No space": the chat belongs to it for good (backend services/chatSpace.ts). */
    chatSpace?: string | null;
    /** The answer to a refusal for an archived project holding the name on the box (utils/projectStart.ts archivedNameClash). */
    archivedName?: 'unarchive' | 'rename-aside';
    /**
     * New session's project (user-projects-enabled): the checkout is one of it,
     * with exactly its repositories (409 user_project_repos_mismatch otherwise, user_project_archived for an archived
     * one). A name another checkout holds, archived ones included, answers 409 checkout_name_taken.
     */
    userProjectId?: string;
  }): Promise<Project> =>
    api.post('/api/projects', data).then(r => r.data),
  /** Known starter repos for "first project" (webapp, research); "custom" is any GitHub URL. */
  templates: (): Promise<ProjectTemplateInfo[]> => api.get('/api/projects/templates').then(r => r.data),
  update: (id: string, data: Partial<{ name: string; description: string; color: string }>) =>
    api.put(`/api/projects/${id}`, data).then(r => r.data),
  rename: (id: string, name: string): Promise<Project> =>
    api.post(`/api/projects/${id}/rename`, { name }).then(r => r.data),
  togglePin: (id: string): Promise<{ pinned: boolean }> =>
    api.post(`/api/projects/${id}/pin`).then(r => r.data),
  bulkPin: (projectIds: string[], pinned: boolean): Promise<{ updated: number }> =>
    api.post('/api/projects/bulk/pin', { projectIds, pinned }).then(r => r.data),
  archive: (id: string) =>
    api.post(`/api/projects/${id}/archive`).then(r => r.data),
  addWorkflow: (projectId: string, type: WorkflowType, provider?: AgentProvider) =>
    api.post(`/api/projects/${projectId}/workflows`, { type, provider }).then(r => r.data),
  removeWorkflow: (projectId: string, type: WorkflowType) =>
    api.delete(`/api/projects/${projectId}/workflows/${type}`).then(r => r.data),
  retryClone: (id: string): Promise<{ setupStatus: string }> =>
    api.post(`/api/projects/${id}/clone/retry`).then(r => r.data),
  startEmpty: (id: string): Promise<Project> =>
    api.post(`/api/projects/${id}/clone/start-empty`).then(r => r.data),
  /** A multi-repo project's repositories (backend routes/projectRepos.ts). */
  repos: (id: string): Promise<{ repos: ProjectRepoView[] }> =>
    api.get(`/api/projects/${id}/repos`).then(r => r.data),
  /** Clones it beside the running sessions, then adds a worktree of it to each workstream. */
  addRepo: (id: string, repo: { url: string; name?: string }): Promise<{ repo: ProjectRepoView }> =>
    api.post(`/api/projects/${id}/repos`, repo).then(r => r.data),
};

export interface VercelModelDetails {
  description?: string;
  maxOutput?: number;
  tags?: string[];
  // Base USD prices per million tokens.
  pricing?: { input?: number; output?: number; varies?: boolean };
  unavailableReason?: 'no-zdr' | 'no-training-protection';
  providerDependent?: boolean;
}
export interface VercelModelPerformance { tokensPerSecond?: number; firstTokenMs?: number }
/** `efforts`: the chat's effort levels the model takes, where they differ by model (Codex's GPT models). */
export interface ModelChoice {
  id: string;
  label: string;
  context?: number;
  efforts?: readonly string[];
  imageInput?: boolean;
  vercel?: VercelModelDetails;
  /** Fireworks Nexus Auto: the backend picks the model for each turn. */
  kind?: 'auto';
  description?: string;
}
/** A model backend a harness can run on (null id = its default) and its models. */
export interface BackendChoice { id: string | null; label: string; models: ModelChoice[] }

export const providersApi = {
  /** Per harness, the model backends and models this viewer may pick (backend services/modelChoices.ts). */
  models: (vercelBox?: string): Promise<{ providers: Record<string, BackendChoice[]> }> =>
    api.get('/api/providers/models', vercelBox ? { params: { vercelBox } } : undefined).then(r => r.data),
  vercelPerformance: (vercelBox?: string): Promise<{ models: Record<string, VercelModelPerformance>; refreshAfterMs: number }> =>
    api.get('/api/providers/vercel-performance', vercelBox ? { params: { vercelBox } } : undefined).then(r => r.data),
};

export const githubReposApi = {
  list: (refresh = false): Promise<unknown> =>
    api.get('/api/github/repos', { params: refresh ? { refresh: '1' } : {} }).then(r => r.data),
  /**
   * One repository, looked up with the person's GitHub connection (New project's check of a pasted one).
   * 404 github_repo_not_found when it's missing or the token can't read it.
   */
  lookup: (owner: string, name: string): Promise<GithubRepoFound> =>
    api.get(`/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`).then(r => r.data),
};

/** GET /api/github/repos/:owner/:name's answer (backend services/githubRepoLookup.ts FoundRepo). */
export interface GithubRepoFound {
  fullName: string;
  owner: string;
  name: string;
  defaultBranch: string | null;
  private: boolean;
  url: string;
}

// MetaTerm — the pinned per-user "control tower" project on the orchestrator.
// open() is idempotent: creates the singleton on first call (201), then just
// ensures it's up and returns it (200).
export const metatermApi = {
  open: (): Promise<{ project: Project; created: boolean }> =>
    api.post('/api/metaterm').then(r => r.data),
};

// Workstreams are returned embedded on Project, so `list` is rarely needed;
// the create/remove helpers are what the UI actually invokes. DELETE may
// return a `branchDeleteWarning` string when `git branch -d` was refused
// (unmerged work) — non-fatal, the worktree is gone either way.
export interface WorkstreamDeleteResult {
  ok: true;
  branchDeleteWarning: string | null;
}

/** Slack collaboration: send a card about a workstream. */
export const collabApi = {
  send: (data: {
    projectId: string; workstream: string; kind: 'fyi' | 'help'; ask: string; context: string[];
    tried?: string; helpWanted?: string; to: { channel?: string; people?: string[] };
  }): Promise<{ id: string; state: string; permalink?: string | null }> =>
    api.post('/api/collab/drafts', { ...data, send: true }).then(r => r.data),
};

export const workstreamsApi = {
  list: (projectId: string): Promise<Workstream[]> =>
    api.get(`/api/projects/${projectId}/workstreams`).then(r => r.data),
  /** `fetch` starts from a fresh origin/<remoteBranch> on a box that can (backend createWorkstreamBody). */
  // newSession: New session made it, for its start timing (backend services/sessionStartTiming.ts).
  create: (projectId: string, data: {
    name: string; branch?: string; baseRef?: string; fetch?: { remoteBranch: string; fullAccess?: boolean }; chatSpace?: string | null; newSession?: boolean;
    /** A worktree session's own pick (backend routes/workstreams.ts sessionChoicesOf). */
    session?: { readOnly: boolean; orchestrator?: boolean };
  }): Promise<Workstream> =>
    api.post(`/api/projects/${projectId}/workstreams`, data).then(r => r.data),
  remove: (projectId: string, workstreamId: string, force = false): Promise<WorkstreamDeleteResult> =>
    api.delete(`/api/projects/${projectId}/workstreams/${workstreamId}`, {
      params: force ? { force: 1 } : undefined,
    }).then(r => r.data),
  /** Rename the worktree dir + tmux sessions + row; the git branch is left alone. */
  rename: (projectId: string, workstreamId: string, name: string): Promise<Workstream> =>
    api.post(`/api/projects/${projectId}/workstreams/${workstreamId}/rename`, { name }).then(r => r.data),
  /** Archive a session from a space's Files, or bring it back (chat-nested-agents-enabled): only Files' list changes. */
  explorerArchive: (projectId: string, workstreamId: string, archived: boolean): Promise<{ id: string; explorerArchivedAt: string | null }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/workstreams/${encodeURIComponent(workstreamId)}/explorer-archive`, { archived }).then(r => r.data),
  /**
   * The files the session's checkout has changed that its upstream lacks (backend
   * routes/workstreamChanges.ts); `branch`, the session's PR head, reads the worktree on it.
   * `poll=1`: left out of network recording, as the PR list poll is.
   */
  changes: (projectId: string, workstream: string, branch?: string | null): Promise<InflightChanges> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/workstreams/${encodeURIComponent(workstream)}/changes`, {
      params: { poll: 1, ...(branch ? { branch } : {}) },
    }).then(r => r.data),
  /** Switch the agent this workstream runs: stops the one in its agent pane, starts `provider` there. */
  switchAgent: (projectId: string, workstreamId: string, provider: string, backend: string | null = null, model: string | null = null): Promise<{ ok: true; provider: string; backend: string | null; model: string | null; changed: boolean; warning?: string | null }> =>
    api.post(`/api/projects/${projectId}/workstreams/${workstreamId}/agent`, { provider, backend, model }).then(r => r.data),
};


export interface AgentTokenInfo {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface AgentTokenCreated extends AgentTokenInfo {
  token: string; // raw token, shown once
}

export const agentTokensApi = {
  list: (): Promise<AgentTokenInfo[]> => api.get('/api/agent-tokens').then(r => r.data),
  create: (name: string): Promise<AgentTokenCreated> =>
    api.post('/api/agent-tokens', { name }).then(r => r.data),
  revoke: (id: string) => api.delete(`/api/agent-tokens/${id}`).then(r => r.data),
};

// Devices signed in with `termag login`.
export interface CliDeviceInfo {
  id: string;
  deviceName: string;
  tokenPrefix: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
}

export const cliDevicesApi = {
  list: (): Promise<CliDeviceInfo[]> => api.get('/api/cli-devices').then(r => r.data),
  revoke: (id: string) => api.delete(`/api/cli-devices/${id}`).then(r => r.data),
};

// Laptop SSH public keys, installed on every EC2 box the user owns.
export interface SshKeyInfo {
  id: string;
  type: string;
  bits: number;
  comment: string;
  fingerprint: string;
  createdAt: string;
}

// Box names by outcome of the push that follows a change; null when the
// orchestrator couldn't check. Pending boxes catch up on their agent's next connect.
export interface SshKeyBoxes {
  updated: string[];
  pending: string[];
}

export const sshKeysApi = {
  list: (): Promise<SshKeyInfo[]> => api.get('/api/ssh-keys').then(r => r.data),
  add: (publicKey: string): Promise<SshKeyInfo & { boxes: SshKeyBoxes | null }> =>
    api.post('/api/ssh-keys', { publicKey }).then(r => r.data),
  remove: (id: string): Promise<{ ok: true; boxes: SshKeyBoxes | null }> =>
    api.delete(`/api/ssh-keys/${id}`).then(r => r.data),
};

// Boxes (compute instances). create() with kind "ec2" (default) claims a warm
// box when the flag is on and one is available (`claimed: true`, status already
// ready). Otherwise it kicks off async EC2 provisioning and returns the row at
// `status: provisioning`; poll list() until it goes `ready`/`failed`. create()
// with kind "external" skips AWS and returns the raw token (+ agentWsUrl) once,
// for a self-managed host that the user runs the agent on themselves.
// terminate() may return 409 with the live-projects list when the box still
// has projects; re-send with { confirmed: true }.
export interface InstanceTerminateConflict {
  error: string;
  projects: Array<{ id: string; name: string }>;
  hint: string;
}

export interface InstanceCreated {
  instance: Instance;
  claimed?: boolean;    // true when create() took a warm box already ready
  /** `environment` when the box came from an environment pool (backend services/envPoolClaim.ts): a stopped box with its setup run, starting now. */
  pool?: 'environment';
  token?: string;       // present for external (and the legacy no-AWS ec2 path)
  agentWsUrl?: string;  // present for external — the wss://…/ws/agent URL
  hint?: string;
}

/** The signed-in person's spend pace for the month; 404 usage_pace_disabled while usage-pace-enabled is off. */
export const usagePaceApi = {
  get: (): Promise<UsagePace> => api.get('/api/usage/pace').then(r => r.data),
  /** Settings › Usage's "In termag" card: termag's own telemetry (the analytics source) for the month, termag only. */
  termag: (): Promise<UsageTermag> => api.get('/api/usage/pace/termag').then(r => r.data),
};

/**
 * The signed-in person's own spend from the ledger.
 * - get: the summary; 404 usage_spend_disabled while usage-spend-enabled is off.
 * - sessions (T6): `{ [workstreamId]: usd }`, each chat's lifetime (UTC days from its creation day through today),
 *   asks folded in. At most 200 ids; one not of the person's own projects is left out. 404 session_spend_disabled
 *   while session-spend-enabled is off. Read by usage/useSessionSpend.ts, with split=1: `{ usd, ownUsd, asksUsd,
 *   since, unpricedTokens }` each, the chat's own rows and its asks', its first day and the tokens it counted $0
 *   (backend services/usageSpendSessions.ts SessionSplit). `since` and `unpricedTokens` are new: an older backend
 *   omits them.
 */
export interface SessionSpendSplit {
  usd: number; ownUsd: number; asksUsd: number; since?: string; unpricedTokens?: number; compare?: SessionSpendCompare;
  /** When the chat's own box last scanned for the person (ISO), null for none known; `counted` false: no scan has seen the chat yet. Older backends omit both. */
  scannedAt?: string | null; counted?: boolean;
}
/** A chat's figure by token class and on each model its picker offers (`?compare=1`): an estimate. */
export interface SessionSpendCompare {
  classes: { input: number; cacheRead: number; cacheWrite: number; output: number };
  alt: Array<{ model: string; label: string; backend: string | null; usd: number }>;
}
/** One model's rate row of prices (GET /api/usage/prices): $ per million tokens, a cache write already at its input rate. */
export interface UsagePriceRow { model: string; input: number; cacheRead: number; cacheWrite: number; output: number }
export const usageSpendApi = {
  // Today is this browser's own day (T12): its zone, not the one another device last recorded for the person.
  get: (): Promise<SpendSummaryData> => api.get('/api/usage/spend', { params: { tz: viewerTimeZone() } }).then(r => r.data),
  // split=1: each figure with its own chat's share and its asks', its first day and its unpriced tokens, for the tip.
  sessions: (ids: readonly string[]): Promise<Record<string, SessionSpendSplit | number>> =>
    api.get('/api/usage/spend/sessions', { params: { ids: ids.join(','), split: '1' } }).then(r => r.data),
  // compare=1 for one chat: its split with `compare`, read when its spend popover opens (SessionSpend.tsx).
  sessionCompare: (id: string): Promise<Record<string, SessionSpendSplit>> =>
    api.get('/api/usage/spend/sessions', { params: { ids: id, split: '1', compare: '1' } }).then(r => r.data),
  // The model → rate rows the backend prices with (services/usageSpend.ts listPriceRows): chat prices an
  // engine-unpriced turn's tokens with them (chat/modelPrices.ts), labeled estimated. `?model=` also answers
  // whether any one model is priced at all, through the very lookup the ledger uses.
  prices: (): Promise<{ unit: string; rows: UsagePriceRow[] }> => api.get('/api/usage/prices').then(r => r.data),
};

export const instancesApi = {
  // `poll=1` marks the workspace's periodic read so the browser's network
  // recording can leave it out (observability.ts NETWORK_URL_BLOCKLIST) while
  // the person-triggered /api/instances calls stay recorded; the server ignores it.
  list: (): Promise<Instance[]> => api.get('/api/instances', { params: { poll: 1 } }).then(r => r.data),
  // timeoutMs: bound the call (utils/boxWake's wake passes one, so a hung read
  // cannot outlast its deadline). Absent, as before: no timeout of its own.
  get: (id: string, timeoutMs?: number): Promise<Instance> =>
    api.get(`/api/instances/${id}`, timeoutMs ? { timeout: timeoutMs } : undefined).then(r => r.data),
  // size: one the New box picker chose (utils/boxSize.ts), absent for the
  // default; repo: the repository the box is made for, for its default size.
  // repo: one repository, or a multi-repo project's list, whose largest .termag/environment.json size the box takes.
  // diskGiB: what the New box disk field had typed (utils/boxDisk.ts), absent for the repo's or the default.
  // setupEnabled: false only to relaunch a failed box that had termag setup off:
  // the UI has no control for it, and never sends useRepoSetup, so a repository's setting doesn't apply here.
  // environment: an environment's name: its one file sizes the box instead of repo's.
  create: (name: string, kind: InstanceKind = 'ec2', opts: { size?: BoxSize; diskGiB?: number; repo?: string | readonly string[] | null; setupEnabled?: boolean; environment?: string | null } = {}): Promise<InstanceCreated> =>
    api.post('/api/instances', {
      name, kind,
      ...(opts.size ? { size: opts.size } : {}),
      ...(opts.diskGiB !== undefined ? { diskGiB: opts.diskGiB } : {}),
      ...(opts.repo?.length ? { repo: opts.repo } : {}),
      ...(opts.environment ? { environment: opts.environment } : {}),
      ...(opts.setupEnabled === false ? { setupEnabled: false } : {}),
    }).then(r => r.data),
  // repo: what the box is made for (one, or a list sent as repeated ?repo=), so the answer says what it is sized at; environment: or that environment's file.
  sizes: (repo?: string | readonly string[] | null, environment?: string | null): Promise<BoxSizeOptions> => {
    const repos = repo == null ? [] : typeof repo === 'string' ? [repo] : [...repo];
    const params = [...repos.map(r => `repo=${encodeURIComponent(r)}`), ...(environment ? [`environment=${encodeURIComponent(environment)}`] : [])];
    return api.get(`/api/instances/sizes${params.length ? `?${params.join('&')}` : ''}`).then(r => r.data);
  },
  terminate: (id: string, confirmed = false) =>
    api.delete(`/api/instances/${id}`, { data: { confirmed } }).then(r => r.data),
  // 202 with the transitional status; poll list() until stopped / ready.
  // force: stop it even though it runs Claude Code cloud sessions (a 409 box_busy said so).
  stop: (id: string, force = false): Promise<{ ok: true; status: 'stopping' }> =>
    api.post(`/api/instances/${id}/stop`, force ? { force: true } : undefined).then(r => r.data),
  start: (id: string, timeoutMs?: number): Promise<{ ok: true; status: 'starting' }> =>
    api.post(`/api/instances/${id}/start`, undefined, timeoutMs ? { timeout: timeoutMs } : undefined).then(r => r.data),
  // 'stopping' when EC2 refused the hibernate and the backend stopped it instead.
  hibernate: (id: string): Promise<{ ok: true; status: 'hibernating' | 'stopping' }> =>
    api.post(`/api/instances/${id}/hibernate`).then(r => r.data),
  rename: (id: string, name: string): Promise<{ instance: Instance }> =>
    api.post(`/api/instances/${id}/rename`, { name }).then(r => r.data),
  // Resize (backend services/boxResize.ts): what the Size… dialogs show, and
  // the request, 202 with the resize as it starts. A busy box answers 409
  // box_busy with its blockers; `force` confirms stopping them.
  resizeInfo: (id: string): Promise<BoxResizeInfo> =>
    api.get(`/api/instances/${id}/resize`).then(r => r.data),
  resize: (id: string, size: BoxSize, force = false): Promise<{ resize: ResizeView }> =>
    api.post(`/api/instances/${id}/resize`, force ? { size, force } : { size }).then(r => r.data),
  // Grow the box's disk (backend services/boxDisk.ts), with the box up: 202 with the grow as it starts;
  // 409 disk_cooldown inside EBS's six hours, 400 invalid_disk for a shrink or past the cap.
  // 200 with `alreadyGb` and `grow: null` when the disk already has that size and there is nothing to finish.
  growDisk: (id: string, sizeGb: number): Promise<{ grow: GrowView | null; alreadyGb?: number }> =>
    api.post(`/api/instances/${id}/disk`, { sizeGb }).then(r => r.data),
  // A missing key leaves that setting alone; null turns it off.
  setLifecycle: (
    id: string,
    settings: { idleHibernateHours?: number | null; hibernatedTerminateDays?: number | null },
  ): Promise<{ lifecycle: BoxLifecycle }> =>
    api.patch(`/api/instances/${id}/lifecycle`, settings).then(r => r.data),
  // The owner is using it: restart the idle clock, so auto-park waits a full limit again.
  keepRunning: (id: string): Promise<{ lifecycle: BoxLifecycle }> =>
    api.post(`/api/instances/${id}/keep-running`).then(r => r.data),
  autoTerminated: (): Promise<AutoTerminatedBox[]> =>
    api.get('/api/instances/auto-terminated').then(r => r.data),
  claimTiming: (id: string, ms: number, pickMs?: number | null): Promise<{ ok: true }> =>
    api.post(`/api/instances/${id}/claim-timing`, pickMs == null ? { ms } : { ms, pickMs }).then(r => r.data),
  dismissRepoPrompt: (id: string): Promise<Instance> =>
    api.post(`/api/instances/${id}/repo-prompt-dismiss`).then(r => r.data),
  onClaimLog: (id: string): Promise<{ log: string }> =>
    api.get(`/api/instances/${id}/on-claim-log`).then(r => r.data),
};

// The owner's Claude Code cloud sessions (backend routes/claudeSessions.ts).
// Owner only; nothing here is shared.
export interface CloudSessionsResponse { state: 'active' | 'recent'; days: number; sessions: CloudSession[]; generatedAt: string }
/** One spawn as GET /api/spawns/usage returns it (backend routes/spawns.ts spawnView). */
export interface SpawnNode {
  id: string;
  level: number;
  /** The node it was spawned from, in the same tree; null for a root. */
  parentId?: string | null;
  relationship: 'delegate' | 'peer' | string;
  state: string;
  title: string;
  provider: string;
  depth: number;
  child: { projectId: string | null; projectName: string; workstream: string; session: string; status: string };
  parent: { projectId: string | null; workstream: string | null; session: string } | null;
  /** The child's own report_back: its words, shown to its owner as plain text. */
  report: { status: string; summary: string; refs?: string[]; at: string } | null;
  error: string | null;
  createdAt: string;
  launchedAt: string | null;
  reportedAt: string | null;
  endedAt: string | null;
  /** parked = its CLI stopped (resumable), retired = its workstream removed. */
  parkedAt: string | null;
  retiredAt: string | null;
  /** Why the last retire was refused (uncommitted changes, unpushed commits, …). */
  keptReason: string | null;
  lifecycle: string | null;
  /** Who takes its reports since its parent went away. */
  foster?: { projectId: string; workstream: string; by: 'ancestor' | 'home' | 'owner' | 'agent' | string | null; at: string | null } | null;
  /** Its parent went away and nobody adopted it. */
  orphanedAt?: string | null;
  tokens: { input: number; output: number; cacheRead: number; cacheCreate: number } | null;
}

/** One spawn tree (GET /api/spawns/trees/:rootId), or every tree one session started (…/sessions/:projectId/:workstream/trees). */
export interface SpawnTreeView {
  /** A session's view has the session at its root and its trees beneath it. */
  scope?: 'tree' | 'session';
  rootId: string;
  /** Each tree's root, oldest first: the origin's own children. */
  rootIds?: string[];
  /** A session's view holds its newest 50 trees; true when there were more. */
  rootsTruncated?: boolean;
  createdAt: string;
  /** The session that started the root (a person's own agent), with its pane status. */
  origin: { projectId: string | null; workstream: string; session: string; label: string; status: string } | null;
  nodes: SpawnNode[];
  /** Oldest first: ids, kinds and reasons only. */
  events: Array<{ spawnId: string | null; kind: string; reason: string | null; at: string; parentProjectId?: string | null; parentWorkstream?: string | null }>;
  eventsTruncated: boolean;
  /** How many events the server returns at most (the oldest). */
  eventsLimit?: number;
  /** More nodes than the server returns: the oldest are shown, and the totals count those. */
  nodesTruncated?: boolean;
  /** Labels for the sessions its nodes are fostered by, in the tree or not. */
  fosters?: Array<{ projectId: string; workstream: string; label: string }>;
  totals: { agents: number; peakRunning: number; tokens: number; cacheRead: number; secondsToLastReport: number | null; states: Record<string, number> };
  at: string;
}

export interface SpawnLimitsView {
  maxDepth: number;
  maxOpenChildren: number;
  perHour: number;
  maxConcurrentPerUser: number;
  boxCapacity: number | null;
  hot: { memPct: number; loadPerCore: number; diskPct: number };
}

export interface SpawnUsage {
  budget: {
    limits: SpawnLimitsView;
    used: { depth: number; openHere: number | null; lastHour: number; running: number };
    finishedRunning: number;
    hints: Array<{ kind: string; message: string }>;
  };
  trees: Array<{
    rootId: string;
    createdAt: string;
    /** The session that started it (the dashboard's parent row); null when it came from the browser. */
    origin?: { projectId: string; workstream: string; session: string; label: string } | null;
    nodes: SpawnNode[];
  }>;
  /** How many trees there were before the response's cap. */
  treesTotal: number;
  refusals: Array<{ reason: string; count: number }>;
  boxes: Array<{
    id: string; name: string;
    memUsedPct: number | null; diskUsedPct: number | null; loadPerCore: number | null;
    liveAgents: number | null; capacity: number | null; hotMemPct: number; sampledAt: string | null;
    heat: 'ok' | 'warm' | 'hot' | 'unknown'; heatReasons: string[];
    samples: Array<{ at: string; memUsedPct: number | null; diskUsedPct: number | null; loadPerCore: number | null; liveAgents: number | null }>;
  }>;
  days: number;
  /** Orphans nobody adopted, however old (absent from an older backend). */
  orphans?: SpawnNode[];
  /** Where orphans go when no ancestor is alive; label null when its session is gone. */
  orphanHome?: { projectId: string; workstream: string; label: string | null } | null;
  /** The owner's sessions an orphan can be adopted into, and the home picked from. */
  sessions?: SpawnSession[];
}

export interface SpawnSession { projectId: string; workstream: string; label: string }

/** Agent spawn. */
export const spawnsApi = {
  usage: (): Promise<SpawnUsage> => api.get('/api/spawns/usage').then(r => r.data),
  /** Which session started each live child (backend routes/spawns.ts parentsFor). */
  parents: (): Promise<{ links: Array<{ projectId: string; workstream: string; parentProjectId: string; parentWorkstream: string }> }> =>
    api.get('/api/spawns/parents').then(r => r.data),
  tree: (rootId: string): Promise<SpawnTreeView> => api.get(`/api/spawns/trees/${encodeURIComponent(rootId)}`).then(r => r.data),
  sessionTree: (projectId: string, workstream: string): Promise<SpawnTreeView> =>
    api.get(`/api/spawns/sessions/${encodeURIComponent(projectId)}/${encodeURIComponent(workstream)}/trees`).then(r => r.data),
  /** Park (stop its CLI) or retire (remove its workstream; refused with a reason when work would be lost). */
  dismiss: (id: string, action: 'park' | 'retire'): Promise<{ ok: true; lifecycle: string; note: string }> =>
    api.post(`/api/spawns/${encodeURIComponent(id)}/dismiss`, { action }).then(r => r.data),
  resume: (id: string): Promise<{ ok: true; note: string }> =>
    api.post(`/api/spawns/${encodeURIComponent(id)}/resume`).then(r => r.data),
  /** Move a spawn to one of the owner's sessions, which then takes its reports. */
  adopt: (id: string, to: { projectId: string; workstream: string }): Promise<{ ok: true; foster: string; note: string }> =>
    api.post(`/api/spawns/${encodeURIComponent(id)}/adopt`, to).then(r => r.data),
  /** Set the orphan home, or clear it with null. */
  setOrphanHome: (to: { projectId: string; workstream: string } | null) =>
    api.put('/api/spawns/orphan-home', to ?? { projectId: null }).then(r => r.data),
};

export const claudeSessionsApi = {
  list: (state: 'active' | 'recent' = 'active', days?: number): Promise<CloudSessionsResponse> =>
    api.get('/api/claude-sessions', { params: { state, days } }).then(r => r.data),
  events: (key: string): Promise<{ key: string; events: CloudSessionEvent[] }> =>
    api.get(`/api/claude-sessions/${encodeURIComponent(key)}/events`).then(r => r.data),
  runnerLog: (key: string, lines = 200): Promise<{ key: string; orderId: string; lines: number; log: string }> =>
    api.get(`/api/claude-sessions/${encodeURIComponent(key)}/runner-log`, { params: { lines } }).then(r => r.data),
  /** The owner's title after the fixed "Claude Cloud N" name; null clears it. */
  rename: (key: string, title: string | null): Promise<{ ok: true; key: string; title: string | null; name: string | null }> =>
    api.patch(`/api/claude-sessions/${encodeURIComponent(key)}/title`, { title }).then(r => r.data),
  /** Kills the runner's tmux session by exact name; the session parks on claude.ai and stays resumable. 409 when nothing is live. */
  end: (key: string): Promise<{ ok: true; key: string; orderId: string }> =>
    api.post(`/api/claude-sessions/${encodeURIComponent(key)}/end`).then(r => r.data),
};

export interface WarmPoolStatus {
  /** What the pool holds in all: the per-size sum, or box-warm-pool-size for the single-size pool. */
  target: number;
  /** By size; size null is the configured type (sizes off). */
  targets: Array<{ size: 'small' | 'medium' | 'large' | null; target: number }>;
  warm: number;
  warming: number;
  staleWarm: number;
  failedLastHour: number;
  breakerOpen: boolean;
  /** The first of specHashes, kept for older readers. */
  specHash: string | null;
  /** The current spec hash of each size the pool holds (docs/box-provisioning.md, "Warm pool sizes"). */
  specHashes: string[];
}

/**
 * Runs on: Auto: where a New session for these
 * repositories (owner/name or URLs) would run, and every box it could go on.
 * With a project (user-projects-enabled), a box has what it needs when it has
 * a checkout of that project, and the repositories are not read.
 * Read-only; 404 box_placement_disabled while box-placement-enabled is off.
 */
export const boxesApi = {
  placement: (repos: readonly string[], size: string | null, userProjectId: string | null = null): Promise<PlacementView> =>
    api.get('/api/boxes/placement', { params: { repos: repos.join(','), ...(size ? { size } : {}), ...(userProjectId ? { userProjectId } : {}) } }).then(r => r.data),
};

/**
 * A project: a name and its repositories,
 * with a checkout on each box it runs on. GET /api/user-projects's view.
 */
export interface UserProjectView {
  id: string;
  name: string;
  /**
   * In order: a new checkout clones them in it. `repoKey` is owner/name, lowercased. `iconId`: the
   * repository's detected icon, drawn while the project's icon is automatic;
   * `iconSrc` that image inline (a data: URI), for the first two repositories, the ones the icon draws.
   */
  repos: Array<{ repoKey: string; name: string; url: string; defaultBranch: string | null; iconId?: string | null; iconSrc?: string | null }>;
  /** What its icon is: automatic (each repository's detected icon, else its letter), the letters, or an image. */
  icon?: ProjectIconChoice;
  archived: boolean;
  /** Its newest checkout's lastActiveAt, else when it was made. */
  lastActiveAt: string;
  /** Its Project files (milestone 8); null until then. */
  filesSpace: { name: string } | null;
  /** New sessions without a repository that name no project join it (usually Scratch), so its files are all of theirs. Absent from older backends. */
  collectsRepoless?: boolean;
  /** The caller's role in it (a personal project's creator is its owner), and whether it's a team project (T9, chat/teamProjects.ts). Absent from older backends. */
  role?: 'owner' | 'editor' | 'viewer';
  team?: boolean;
  /** Someone else added the caller to this team project and they haven't opened it yet: who (null when termag no longer knows them). */
  added?: { by: string | null };
  checkouts: Array<{
    projectId: string;
    instanceId: string | null;
    boxName: string | null;
    boxStatus: string | null;
    sessions: number;
    archived: boolean;
  }>;
}

/** A project's icon (backend services/projectIcons.ts iconChoiceOf): `imageId` only for `image`, and `src` its image inline. */
export interface ProjectIconChoice {
  choice: 'auto' | 'letter' | 'image' | 'emoji';
  emoji?: string;
  imageId: string | null;
  /** The chosen image, a data: URI: no route serves an icon, each travels in the view that names it. */
  src?: string | null;
}

/** One image a project's icon can be, as the picker lists it (backend services/projectIconStore.ts). */
export interface ProjectIconCandidate {
  id: string;
  /** Where it was read from in its repository; null for an upload. */
  path: string | null;
  mimeType: string;
  /** The image, a data: URI. */
  src: string;
}

/** A repository's icons for the picker: its candidates, and the one automatic shows. */
export interface RepoIcons {
  repoKey: string;
  detectedId: string | null;
  checkedAt: string | null;
  candidates: ProjectIconCandidate[];
}

/** GET /api/user-projects/:id/icons: what the project shows, its upload if it shows one, and each repository's icons. */
export interface ProjectIconsView extends ProjectIconChoice {
  upload: ProjectIconCandidate | null;
  repos: RepoIcons[];
}

/** What archiving a project would do (GET /api/user-projects/:id/archive-plan, backend routes/userProjectWrites.ts). */
export interface UserProjectArchivePlan {
  id: string;
  name: string;
  archived: boolean;
  /** Its live sessions, across its checkouts. */
  sessions: number;
  /** The other members' live sessions in a team project, which its archive archives too (their boxes keep running). Absent from an older server. */
  otherSessions?: number;
  checkouts: Array<{ projectId: string; name: string; kind: 'chat' | 'lab'; sessions: number; boxName: string | null }>;
  /** Each box: stops (nothing else runs on it), or keeps running and why. */
  boxes: Array<{ boxId: string; boxName: string; fate: 'stops' | 'keeps'; why: 'nothing-else' | 'other-sessions' | 'lab-session' | 'not-powered'; detail?: string }>;
}

/** What an archive did: its checkouts archived, any it couldn't (and why), and the boxes the chat archive stopped. */
export interface UserProjectArchiveReport {
  archived: Array<{ projectId: string; name: string }>;
  failed: Array<{ projectId: string; name: string; status: number; error: string }>;
  boxes: Array<{ boxId: string; boxName: string; action: 'stop'; status?: string | null; error?: string }>;
}

/** The project record, under user-projects-enabled (404 user_projects_disabled while it's off). Owner only. */
export const userProjectsApi = {
  /** The caller's projects, most recently active first, archived ones included. */
  list: (): Promise<UserProjectView[]> => api.get('/api/user-projects').then(r => r.data.projects),
  /**
   * + New project: a name (1–60 characters) and its repositories, or none, with no checkout yet. 409
   * user_project_name_taken carries the clash's projectId and whether it's archived; 400 user_project_invalid its field.
   */
  create: (body: { name: string; repos: Array<{ url: string; defaultBranch?: string }> }): Promise<UserProjectView> =>
    api.post('/api/user-projects', body).then(r => r.data),
  /**
   * Add a repository to one: new checkouts clone it. 409 user_project_repo_exists, user_project_repo_limit (8, or 1
   * while multi-repo projects are off), user_project_archived; 400 user_project_invalid.
   */
  addRepo: (id: string, body: { url: string; defaultBranch?: string }): Promise<UserProjectView> =>
    api.post(`/api/user-projects/${encodeURIComponent(id)}/repos`, body).then(r => r.data),
  /**
   * Remove a repository from one (Project settings): new checkouts don't clone it; the ones it has keep it.
   * 404 user_project_repo_not_found, 409 user_project_archived.
   */
  removeRepo: (id: string, repoKey: string): Promise<UserProjectView> => {
    const [owner, name] = repoKey.split('/');
    return api.delete(`/api/user-projects/${encodeURIComponent(id)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`).then(r => r.data);
  },
  /**
   * Rename, archive or unarchive one (PATCH). An archive's
   * answer carries `archive`, what it did; 409 user_project_name_taken for a taken name; 409
   * user_project_archive_incomplete (with `archive`) when a checkout wouldn't archive.
   */
  update: (id: string, body: { name?: string; archived?: boolean }): Promise<UserProjectView & { archive?: UserProjectArchiveReport }> =>
    api.patch(`/api/user-projects/${encodeURIComponent(id)}`, body).then(r => r.data),
  /**
   * Use an existing space for files…: one of the caller's own
   * spaces becomes the project's Project files; the one it replaces stays, in Other spaces. Sent on its own. 409
   * space_in_use when it's already a project's files or someone's My files; 403 space_not_owned; 404
   * space_not_found, or project_files_disabled while project-files-enabled is off.
   */
  setFilesSpace: (id: string, filesSpace: string): Promise<UserProjectView> =>
    api.patch(`/api/user-projects/${encodeURIComponent(id)}`, { filesSpace }).then(r => r.data),
  /** Its Project files, made now if it has none (the Files tab's "Project files are being set up"); the view names them. */
  ensureFiles: (id: string): Promise<UserProjectView> =>
    api.post(`/api/user-projects/${encodeURIComponent(id)}/files`).then(r => r.data),
  /** What archiving it would take, and each box's fate, as the archive will work it out. */
  archivePlan: (id: string): Promise<UserProjectArchivePlan> =>
    api.get(`/api/user-projects/${encodeURIComponent(id)}/archive-plan`).then(r => r.data),
  /** Its picker: what it shows and each repository's icons, after a look at the ones due (up to 10 s). */
  icons: (id: string): Promise<ProjectIconsView> =>
    api.get(`/api/user-projects/${encodeURIComponent(id)}/icons`).then(r => r.data),
  emoji: (): Promise<Array<{ name: string; aliases: string[] }>> => api.get('/api/user-projects/emoji').then(r => r.data),
  emojiImage: (name: string): Promise<{ src: string }> => api.get(`/api/user-projects/emoji/${encodeURIComponent(name)}`).then(r => r.data),
  importEmoji: (name: string): Promise<ProjectIconCandidate> => api.post(`/api/user-projects/emoji/${encodeURIComponent(name)}/import`).then(r => r.data),
  /** New project's picker, before the project exists: 1 to 8 repositories' icons. */
  iconCandidates: (repoKeys: readonly string[]): Promise<{ repos: RepoIcons[] }> =>
    api.get('/api/user-projects/icon-candidates', { params: { repos: repoKeys.join(',') } }).then(r => r.data),
  /** What it shows: automatic, the letters, or one of the person's icons. */
  setIcon: (id: string, body: { choice: 'auto' | 'letter' } | { choice: 'image'; iconId: string } | { choice: 'emoji'; emoji: string }): Promise<{ ok: true }> =>
    api.put(`/api/user-projects/${encodeURIComponent(id)}/icon`, body).then(r => r.data),
  /** An upload, sent as its image type (a 128 × 128 PNG from the picker, at most 32 KiB); 400 project_icon_invalid says why not. */
  uploadIcon: (image: Blob): Promise<{ id: string; mimeType: string }> =>
    api.post('/api/user-projects/icons', image, { headers: { 'Content-Type': image.type || 'image/png' } }).then(r => r.data),
};

/** A team project's member (backend services/projectMembers.ts MemberView): `name` is their own name for it. */
export interface TeamMember {
  userId: string; email: string; displayName: string; role: 'owner' | 'editor' | 'viewer';
  name: string; renamed: boolean; addedAt: string; addedById: string | null; creator: boolean;
}
/** A team-project invite: someone not signed in to termag yet, who joins the project when they first do. */
export interface TeamInvite { id: string; email: string; role: 'owner' | 'editor' | 'viewer'; addedAt: string }
/** GET /api/user-projects/:id/members. `invites` and `otherSpaceMembers` (a personal project's files space's other people) are for owners. */
export interface TeamMembersView {
  team: boolean; role: 'owner' | 'editor' | 'viewer'; members: TeamMember[]; invites: TeamInvite[];
  otherSpaceMembers: Array<{ userId: string; email: string; displayName: string; role: 'owner' | 'editor' | 'viewer' }>;
  /** It's Scratch, which can't be a team project: from the project's own name, not yours for it. Absent from an older server. */
  scratch?: boolean;
}

/** A dashboard file's data at view time (backend services/agentProcesses/dashboard/data.ts), under agent-processes-enabled. */
export interface DashboardDataAnswer {
  /** State path → value, for each view the file binds. Empty when no process could be shown. */
  values: Record<string, unknown>;
  sources: Array<{ ref: string; shown: true; process: string } | { ref: string; shown: false; reason: 'not_found' | 'not_deployed' | 'engine_failed' }>;
  rowCap: number;
}

export const dashboardsApi = {
  data: (space: string, path: string): Promise<DashboardDataAnswer> =>
    api.get('/api/agent-processes/dashboard-data', { params: { space, path } }).then(r => r.data),
};

/**
 * Needs-you (backend agentProcesses/userTasks.ts, under agent-processes-enabled): what agent processes wait on the
 * person for, and the actions each item offers. `act` takes an item's own action path (relative to
 * /api/agent-processes) and never throws: it gives the status and body, 0 when termag couldn't be reached.
 */
export const needsYouApi = {
  list: (): Promise<import('../chat/needsYou').NeedsYouList> => api.get('/api/agent-processes/needs-you').then(r => r.data),
  act: (path: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> =>
    api.post(`/api/agent-processes${path}`, body, { validateStatus: () => true })
      .then(r => ({ status: r.status, body: r.data as unknown }), () => ({ status: 0, body: null })),
};

/** A project's members (T9 team projects, backend routes/userProjectMembers.ts). Changes need agent-processes-enabled. */
export const teamProjectsApi = {
  members: (id: string): Promise<TeamMembersView> => api.get(`/api/user-projects/${encodeURIComponent(id)}/members`).then(r => r.data),
  /** A person termag knows joins at once; anyone else gets a team-project invite. */
  add: (id: string, email: string, role: string): Promise<{ member?: { userId: string; name: string }; invite?: { email: string } }> =>
    api.post(`/api/user-projects/${encodeURIComponent(id)}/members`, { email, role }).then(r => r.data),
  setRole: (id: string, userId: string, role: string): Promise<unknown> =>
    api.patch(`/api/user-projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { role }).then(r => r.data),
  /** Your own id is Leave. */
  remove: (id: string, userId: string): Promise<unknown> =>
    api.delete(`/api/user-projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`).then(r => r.data),
  withdrawInvite: (id: string, inviteId: string): Promise<unknown> =>
    api.delete(`/api/user-projects/${encodeURIComponent(id)}/invites/${encodeURIComponent(inviteId)}`).then(r => r.data),
  /** Your own name for the project; the others keep theirs. */
  nameForMe: (id: string, name: string): Promise<unknown> =>
    api.patch(`/api/user-projects/${encodeURIComponent(id)}/members/me`, { name }).then(r => r.data),
  /** Opened: the sidebar's "new" mark goes. */
  seen: (id: string): Promise<unknown> => api.post(`/api/user-projects/${encodeURIComponent(id)}/members/me/seen`).then(r => r.data),
  makeTeam: (id: string, keep?: string[]): Promise<{ members: number; invited: number; removed: number }> =>
    api.post(`/api/user-projects/${encodeURIComponent(id)}/make-team`, keep ? { keep } : {}).then(r => r.data),
  makePersonal: (id: string): Promise<unknown> => api.post(`/api/user-projects/${encodeURIComponent(id)}/make-personal`).then(r => r.data),
};

/** A session the person pinned in the chat sidebar (backend services/sessionPins.ts SessionPinView). */
export interface SessionPin {
  workstreamId: string;
  /** The session's checkout and workstream name as of the read: its sidebar row key is `${projectId}|${workstream}`. */
  projectId: string;
  workstream: string;
  pinnedAt: string;
}

/**
 * Session pins, under user-projects-enabled (404 session_pins_disabled while it's off). The caller's own,
 * on sessions they can see; use chat/sessionPins.ts's useSessionPins rather than these directly.
 */
export const sessionPinsApi = {
  /** Pins on live sessions, oldest first: an archived session's pin is kept but not listed. */
  list: (): Promise<SessionPin[]> => api.get('/api/session-pins').then(r => r.data.pins),
  /** Idempotent. 404 session_not_found (gone, or not theirs to see); 409 session_archived. */
  pin: (workstreamId: string): Promise<SessionPin> =>
    api.put(`/api/session-pins/${encodeURIComponent(workstreamId)}`).then(r => r.data.pin),
  /** Idempotent: unpinning one that isn't pinned is a 200 too. */
  unpin: (workstreamId: string): Promise<void> =>
    api.delete(`/api/session-pins/${encodeURIComponent(workstreamId)}`).then(() => undefined),
};

/** One composer tip's state for the person (backend services/composerTips.ts TipStateView). */
export interface TipState {
  tipId: string;
  /** When it first showed them, on any device (ISO). */
  shownAt: string | null;
  kind: 'snooze' | 'dismiss' | null;
  /** A snooze's end (ISO). */
  until: string | null;
}
export type TipSnooze = 'day' | 'week' | 'month';

/** Composer tips, under chat-composer-tips-enabled (403 chat_composer_tips_disabled while it's off). Use chat/tips/tipStates.ts. */
export const composerTipsApi = {
  list: (): Promise<TipState[]> => api.get('/api/composer-tips').then(r => r.data.tips),
  shown: (tipId: string): Promise<TipState> => api.put(`/api/composer-tips/${encodeURIComponent(tipId)}/shown`).then(r => r.data.tip),
  /** A length from the menu, or a picked time (an hour to a year off), or dismiss for good. */
  answer: (tipId: string, answer: { snooze: TipSnooze } | { snoozeUntil: string } | { dismiss: true }): Promise<TipState> =>
    api.put(`/api/composer-tips/${encodeURIComponent(tipId)}`, answer).then(r => r.data.tip),
  undo: (tipId: string): Promise<void> => api.delete(`/api/composer-tips/${encodeURIComponent(tipId)}`).then(() => undefined),
};

/** Send feedback from the chat composer: into the feedback store, with the chat it came from. 429 rate_limited. */
export const feedbackApi = {
  send: (body: string, projectId: string, workstream: string): Promise<{ id: string }> =>
    api.post('/api/feedback', { body, projectId, workstream }).then(r => r.data),
};

/** Try early: the person's own opt-ins, behind try-early-enabled (404 try_early_disabled). */
export const tryEarlyApi = {
  get: (): Promise<TryEarlyAnswer> => api.get('/api/try-early').then(r => r.data),
  /** On switches what it requires on too; off, what requires it. 409 try_early_unavailable when it, or one it needs, is paused. */
  set: (flag: string, on: boolean): Promise<TryEarlyAnswer> =>
    api.put(`/api/try-early/${encodeURIComponent(flag)}`, { on }).then(r => r.data),
  /** Feedback about one feature, into the feedback store tagged with it. 429 rate_limited. */
  feedback: (flag: string, body: string): Promise<{ id: string }> =>
    api.post(`/api/try-early/${encodeURIComponent(flag)}/feedback`, { body }).then(r => r.data),
};

export const warmPoolApi = {
  get: (): Promise<WarmPoolStatus> =>
    // `poll=1`: periodic read, left out of network recording (observability.ts).
    api.get('/api/warm-pool', { params: { poll: 1 } }).then(r => r.data),
};

export interface UsageDayData {
  input: number;
  /** Includes reasoning tokens (folded in server-side). */
  output: number;
  cacheRead: number;
  cacheCreate: number;
  /** Reasoning tokens, tagged separately for a future breakout (pi only). */
  reasoning: number;
  calls: number;
}

// Per-project token usage (server-attributed from each agent's usage-scan). One
// entry per project × workstream. `unattributed` = tokens the backend couldn't
// map to a project (Claude launched outside a project dir, or a host still on
// the old agent — see hosts[].schema === 1). `staleSince` is set when no host
// has reported for a while; the numbers are last-known, not live.
export interface UsageProjectSeries {
  projectId: string;
  name: string;
  color: string | null;
  kind?: string;
  workstream: string;
  days: Record<string, UsageDayData>;
}
export interface UsageHost {
  hostKey: string;
  instanceId: string | null;
  name: string;
  connected: boolean;
  lastScanAt: string | null;
  schema: 1 | 2 | null;
  error?: string;
}
export interface UsageResponse {
  days: Record<string, UsageDayData>;
  providers?: Record<string, Record<string, UsageDayData>>;
  projects?: UsageProjectSeries[];
  unattributed?: Record<string, UsageDayData>;
  hosts?: UsageHost[];
  staleSince?: string | null;
  generatedAt?: string;
}

export const activityApi = {
  heartbeat: (project: string, instanceId?: string | null) =>
    api.post('/api/status/heartbeat', { project, instanceId: instanceId ?? null }).then(r => r.data),
};

// Hyperspace targetWarp sample. Fire-and-forget; the backend rolls samples
// into per-minute buckets, so an occasional dropped sample is fine.
export interface WarpSeries {
  days: Array<{
    date: string;
    meanWarp: number;
    p95: number;
    maxWarp: number;
    activeMinutes: number;
  }>;
  hoursToday: Array<{
    hour: number;
    meanWarp: number;
    maxWarp: number;
    activeMinutes: number;
  }>;
}

export const warpApi = {
  sample: (value: number) =>
    api.post('/api/warp/sample', { value })
      .then(r => r.data)
      .catch(() => { /* fire-and-forget */ }),
  series: (days = 30): Promise<WarpSeries> =>
    api.get('/api/warp/series', { params: { days } }).then(r => r.data),
};

// Per-project context-window occupancy over time. `peakTokens` is the max
// context reached in that day/hour (rolled up across the project's workstreams).
export interface ContextSeries {
  dateAxis: string[]; // 'YYYY-MM-DD', oldest → newest
  projects: Array<{
    projectId: string;
    name: string;
    color: string | null;
    days: Array<{ date: string; peakTokens: number }>;
    hoursToday: Array<{ hour: number; peakTokens: number }>;
  }>;
}

export const contextApi = {
  series: (days = 30): Promise<ContextSeries> =>
    api.get('/api/context/series', { params: { days } }).then(r => r.data),
};

// Project context-switch logger. Uses sendBeacon first so the event still
// fires when the page is closing; falls back to fetch with keepalive so a
// browser that quietly rejects the beacon (mime mismatch, disabled API)
// still gets the event through.
export interface VisitsStats {
  days: Array<{ date: string; switches: number }>;
  totalSwitches: number;
  todaySwitches: number;
  perHourToday: number[];     // 24 entries, index = hour (UTC)
  meanDwellMs: number;
  stdevInterSwitchMs: number;
}

/** One row of "Recents": a (project, workstream) session the user opened, newest first. */
export interface RecentRow {
  projectId: string;
  projectName: string;
  workstream: string;
  owner: string;
  access: 'owner' | 'collaborator';
  instanceId: string | null;
  archived: boolean;
  kind?: ProjectKind;
  color?: string | null;
  lastVisitedAt: string;
  status: 'working' | 'waiting' | 'idle' | 'not_running';
  statusUpdatedAt: string | null;
  /** The project's agent-side last activity (status writes), not the user's visit. */
  lastActiveAt: string;
  provider: string | null;
}

/** Fired on window after a visit is recorded so Recents consumers can refresh. */
export const VISIT_RECORDED_EVENT = 'termag:visit-recorded';

export const visitsApi = {
  record: (body: {
    projectId: string | null;
    previousProjectId: string | null;
    sessionTag?: string;
    workstream?: string | null;
  }) => {
    // Signed out at the edge, a beacon would only reset a login's nonce (utils/edgeSession.ts).
    if (isEdgeSignedOut()) return;
    const url = '/termag/api/visits';
    const json = JSON.stringify(body);
    const notify = () => {
      try { window.dispatchEvent(new CustomEvent(VISIT_RECORDED_EVENT)); } catch { /* ignore */ }
    };
    try {
      const blob = new Blob([json], { type: 'application/json' });
      if (typeof navigator !== 'undefined' && navigator.sendBeacon && navigator.sendBeacon(url, blob)) {
        notify();
        return;
      }
    } catch { /* fall through to fetch */ }
    fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: json,
    }).then(notify).catch(() => { /* fire-and-forget */ });
  },
  stats: (days = 30): Promise<VisitsStats> =>
    api.get('/api/visits/stats', { params: { days } }).then(r => r.data),
  recent: (limit: number | 'all' = 10): Promise<RecentRow[]> =>
    api.get('/api/visits/recent', { params: { limit } }).then(r => r.data),
};

export const usageApi = {
  get: (): Promise<UsageResponse> =>
    api.get('/api/usage').then(r => r.data),
  // Ask the backend to scan every connected agent now (throttled server-side)
  // and return the fresh payload.
  rescan: (): Promise<UsageResponse & { throttled?: boolean; agentConnected?: boolean }> =>
    api.post('/api/usage/rescan').then(r => r.data),
};

export interface WorktimeDay {
  totalMs: number;
  sessions: number;
}

export interface WorktimeResponse {
  days: Record<string, Record<string, WorktimeDay>>;
  /** The reader's today, in the zone termag banks their working time by (the one `tz` sends). */
  today?: string;
}

// Per-project rows behind /api/worktime. `projectId` is null when the banked
// name no longer resolves to a project (renamed/archived). Days are the person's own.
export interface WorktimeProjectRow {
  projectId: string | null;
  projectName: string;
  workstream: string;
  provider: string; // provider id, or 'human'
  date: string;
  totalMs: number;
  sessions: number;
}

export interface WorktimeProjectsResponse {
  days: number;
  today?: string;
  rows: WorktimeProjectRow[];
}

/** This browser's IANA zone, which termag banks working time by; undefined when it can't say. */
export const worktimeApi = {
  get: (days = 30): Promise<WorktimeResponse> =>
    api.get('/api/worktime', { params: { days, tz: viewerTimeZone() } }).then(r => r.data),
  byProject: (days = 30): Promise<WorktimeProjectsResponse> =>
    api.get('/api/worktime/projects', { params: { days, tz: viewerTimeZone() } }).then(r => r.data),
};

// One row per reachable tmux session (own + shared projects × live workstreams
// × roles) with agent connectivity, tmux liveness and the live status. The
// triage fields are lower-bound signals: `updatedAt` is the last status WRITE.
export interface SessionRow {
  projectId: string;
  projectName: string;
  owner: string;
  access: 'owner' | 'collaborator';
  workstream: string;
  role: 'agent' | 'ctrl' | 'data' | 'data-ctrl' | 'review';
  session: string;
  instanceId: string | null;
  connected: boolean;
  alive: boolean;
  status: 'working' | 'waiting' | 'idle' | 'not_running';
  contextTokens: number | null;
  updatedAt: string | null;
  waitingReason: 'approval' | 'user_input' | 'unknown' | null;
  rateLimited: string | null;
  provider: string | null;
  lastActiveAt: string;
  /** "PR opened/merged" awaiting a compact/clear decision; null when none. */
  milestone?: { kind: 'pr_created' | 'pr_merged'; url: string | null; at: string; contextTokens: number | null } | null;
}

/** GET /api/sessions/search. Line text is untrusted pane output: render as text. */
export interface PaneSearchMatch { line: number; text: string; before: string[]; after: string[] }
export interface PaneSearchHit {
  projectId: string; projectName: string; owner: string; access: string;
  workstream: string; role: string; session: string;
  /** The pane's slot within its role (backend services/sessionInventory.ts): a review slot, or a terminal slot past the ctrl pane. */
  slot?: number;
  status: string;
  matchCount: number; matches: PaneSearchMatch[];
}
export interface PaneSearchResult {
  query: string; lines: number; roles: string[];
  searched: number; unreachable: number; skipped: number;
  hits: PaneSearchHit[];
  cached?: boolean;
}

export interface ChatHistory {
  chatKey: string;
  workstream: string;
  sessionId: string | null;
  /** A turn is running on the box now; its events arrive on the status socket. */
  running: boolean;
  goal?: ChatGoal | null;
  /** The chat is goal-capable (the engine, the viewer's trust, the box's agent): the composer keeps a typed `/goal` message's attachments out of the objective. */
  goalControls?: boolean;
  /** The composer may open the goal editor: goalControls, and Codex on for a chat stored on Codex (a goal's save would be refused, codex-off). Absent from an older backend. */
  goalEditing?: boolean;
  /** The box's agent takes a queued message's edit and delete (chat-queue-edit-v1); absent from an older box. */
  queueEdit?: boolean;
  /** The box left older entries out (agent chat-history-pages-v1): chatApi.earlier pages them in. */
  more?: boolean;
  /** This chat's engine pages earlier history at all (agent/chat-engines.js pagesHistory): false for pi, Cursor and Devin, where chatApi.earlier answers an empty completed page. Absent from an older box. */
  pagesEarlier?: boolean;
  /** The box's answer for each run of tool calls' heading, by run key: Haiku's heading, or that it failed after `calls` calls (agent/tool-group-headings.js); absent from an older box. */
  headings?: Record<string, { heading: string } | { failed: true; calls?: number }>;
  queued: number;
  /** The send ids of the `queued` jobs that carry one (agent chat-runner.js history); absent from an older agent. */
  queuedSendIds?: string[];
  /** A message sent while a turn runs goes into that turn (agent chat-live-v1); else it waits for the turn to end. */
  liveInput?: boolean;
  /** A message this viewer sends can go into a live turn (an agent with chat-live-v1). */
  sendsLive?: boolean;
  codexSteer?: boolean;
  /** The box's agent can stop only a live turn's current work (chat-interrupt-v1). */
  stopsTurn?: boolean;
  /** The context popover's Clear, Compact and Resume are offered: `update` on a box whose runner predates chat-context-v1. Absent, they are not. */
  contextActions?: 'ready' | 'update';
  /** What this chat can never do, and why (another engine, or another backend for Compact). */
  contextRefusals?: Partial<Record<'clear' | 'compact' | 'resume', string>>;
  /** Hand off… is offered (chat-handoff-ui-enabled): `update` on a box whose runner predates chat-handoff-v1. Absent, it is not. */
  handoff?: 'ready' | 'update';
  /** How it can hand off: Clear where its engine clears, Restart where the box's agent can. */
  handoffModes?: Array<'clear' | 'restart'>;
  /** A Restart's continuation: the session it continues (the server's, from Workstream.handoffFrom). */
  continues?: { workstream: string; title: string | null };
  /** A Restart's source: the session it continued in. */
  continuedIn?: { workstream: string; title: string | null };
  /** The box's: the handoff this session started from (its card), and where this one went (agent/chat-handoff.js). */
  /** `held`: the box still keeps it for this session's first turn; false after its agent restarted in between. */
  handoffFrom?: { id: string; at: string; body?: string; failed?: true; held?: boolean; from: { workstream: string; workstreamId?: string } };
  handedOff?: { id: string; at: string; to: { workstream: string; workstreamId?: string } };
  /** This viewer's composer offers images (an agent with chat-images-v1). */
  imageInput?: boolean;
  /** A GPT pick here would take images too (an agent with chat-codex-images-v1), whatever the chat's own engine. */
  codexImageInput?: boolean;
  /** An ask thread's chat may run its next turn on Codex's GPT models (backend routes/chat.ts askCodexTurnRefusal): its menu offers them. */
  askCodex?: boolean;
  askVercel?: boolean;
  /** The automation's chat can offer Claude Code Gateway models for its box. */
  automationVercel?: boolean;
  /** It offers PDFs as well (an agent with chat-pdfs-v1). */
  pdfInput?: boolean;
  /** It offers any other file, kept on the box (chat-file-attachments-enabled, an agent with chat-files-v1; backend services/chatFiles.ts). */
  fileInput?: boolean;
  /** Why not, where the flag is on but this box or chat can't. */
  fileRefusal?: string;
  /** Whether the model menu offers an effort for this chat (backend services/chatEffort.ts). */
  effortInput?: boolean;
  /** An ask thread's kept effort (termag ask --effort): its asks run at it; this composer's own effort is per message. */
  keptEffort?: string;
  /** The box holds queued messages from before its agent restarted, waiting for this (live) chat to resume them. */
  parked?: boolean;
  /** The messages waiting behind the running turn, oldest first, shown as queued bubbles; absent from an older agent. */
  waiting?: Array<{ text: string; images?: unknown[] }>;
  /** A repo chat's checkout is there; its first turn waits for it (a pane clone finishes after setup). */
  checkoutReady: boolean;
  /** The runner's record of each turn (cost, duration), oldest first; absent from an older agent. */
  turns?: Array<{ turnId: string; prompt: string; userUuid?: string | null; costUsd: number | null; durationMs: number | null; at?: string | null; isError?: boolean; sessionId?: string | null; sessionCostUsd?: number | null; /** The model the turn's main-thread replies came from (chat-runner.js recordModel); absent from an older agent, null when no result said. */ model?: string | null; /** What the turn was asked for (chat-runner.js turnRecord requestedModel), `auto` for a Fireworks Auto turn; absent from an older agent. */ requestedModel?: string | null }>;
  /** Whether this chat's Claude may run tools without asking, as the backend decided it. */
  trust?: ChatTrust;
  /** The caller owns the project and may trust its repository. */
  canTrust?: boolean;
  /** A review chat's No prompts, offered to its owner; absent where it isn't. */
  reviewBypass?: { on: boolean };
  /** This viewer's turns in this review chat run the review tier or No prompts, never read-only. */
  reviewApprovals?: true;
  /** This viewer's turns here can run the review tier at all (the owner, the flag on): the composer follows a live turn's tier only then. */
  reviewApprovalsOn?: true;
  /** Read from the orchestrator's stored transcript because the box did not answer. */
  stored?: boolean;
  /** The engine the chat's turns run on: the box's answer, which omits Claude's (agent/chat-runner.js engineTag), or the store's. */
  engine?: string | null;
  /** The session JSONL bytes the box read for this reply and kept after shrinking (an older box sends neither). */
  bytesRead?: number;
  bytesKept?: number;
  /** A chat coming back on its box, or one this viewer can't continue. */
  continuation?: ChatContinuation;
  /** Multiplayer chat: whether this viewer answers the chat's approvals or watches them. Absent for the owner, who answers. */
  approvalsYou?: 'answer' | 'watch';
  /** The model the chat's next turn runs on unless a message picks another (backend services/claudeChatModel.ts). */
  model?: string;
  /** Set when that model is another backend's, or Codex's, for a chat on its GPT models (backend routes/chat.ts). */
  backend?: 'fireworks' | 'vercel' | 'codex';
  /** That model is an ask thread's default (backend services/askDefault.ts), not a pick: choosing it pins it. */
  modelDefaulted?: true;
  /** Claude's transcript entries ({type, message}), oldest first (chat/sdkChat.ts fromHistory). */
  entries: unknown[];
  /**
   * `entries` holds only what the box appended since the cursor this request
   * sent (a refetch): append them to the snapshot the cursor came with. Absent
   * on a whole read, which is the first open and every cursor mismatch.
   */
  delta?: boolean;
  /** Where that read got to: send it back as `cursor` on the next refetch. Absent from an older box, which answers whole. */
  cursor?: string;
  /** The turn still running, replayed from its own log (a durable runner); its prompt is cut from `entries`. */
  turn?: {
    turnId: string; events: Array<{ seq: number; event: unknown }>;
    /** When `events` are only the newest lines: the turn-start, background tasks and compaction status as of the cut. */
    head?: unknown[];
  } | null;
  /** A live Claude in the full UI's terminal has this session. Absent on an older backend. */
  terminalHolds?: boolean;
  /**
   * The reply's ETag, from the response header. It is not in the body: `chatApi.history` puts it
   * here, and a caller that holds the reply sends it back as `If-None-Match` on its next load.
   */
  etag?: string;
}

/**
 * What `chatApi.history` answers: the reply itself (with its `etag`), or — when the caller's
 * ETag still describes it — that there is nothing new, so the caller keeps what it holds. A
 * `notModified` answer has no body and is never parsed as a transcript.
 */
export type ChatHistoryReply = ChatHistory | { notModified: true };

export interface ChatTrust {
  trusted: boolean;
  reason: 'trusted' | null;
  mode: string;
  /**
   * Only when the session's own ceiling holds it read only (backend services/chatTrust.ts sessionChatTrust):
   * `picked`, which its owner lifts from the session, or `fetched`, read only for good.
   */
  sessionReadOnly?: 'picked' | 'fetched';
  /** With sessionReadOnly: whether the project has its trust tick. */
  projectTrusted?: boolean;
  /** With sessionReadOnly `picked` under a trusted project: giving the session full access turns the orchestrator on too. */
  orchestratorOnLift?: boolean;
}

/** A chat coming back on its box: its owner's send started a new box, or the stopped one. */
export interface ChatContinuation {
  phase?: 'starting-box' | 'restoring' | 'starting';
  /** A stored chat's send is taken (held while its box comes back), so a message queued before the history came goes out. */
  takesSends?: boolean;
  /**
   * Messages waiting for the chat to take them, oldest first, on the orchestrator: every tab shows them.
   * One the chat refused keeps its error until its sender takes it back (chatApi.takeHeld). `images`: their
   * types, each fetched from heldImageUrl.
   */
  held?: Array<{ id: string; text: string; error: string | null; mine?: boolean; images?: Array<{ mediaType: string }>; /** Who sent it, in a multiplayer chat. */ from?: { userId: string; name: string } }>;
  /** Why this viewer can't send here: only the owner continues a chat whose box is gone or down. */
  sendRefusal?: { code: string; reason: string };
  /** A chat member's send is starting the owner's box (multiplayer chat: a member's message always wakes it). */
  wake?: { by: { userId: string; name: string }; at: string };
}

/** GET /api/chats/:id/archived-view (routes/chats.ts archivedChatViewFor). */
export interface ArchivedChatView {
  workstream: string;
  sessionId: string | null;
  entries: unknown[];
  goal?: unknown;
  box: ArchivedChat['box'];
}

export interface ArchivedChat {
  id: string;
  name: string;
  repoUrl: string | null;
  archivedAt: string;
  // Instance['status'] keeps this off the shared types import line, so a
  // stack merge onto main (which adds HandoffMode there) does not conflict.
  box: { id: string; name: string; kind: string; status: Instance['status']; hibernationConfigured: boolean } | null;
  /** Other projects on this chat's box, archived ones included. Zero means delete terminates the box. */
  otherProjects: number;
  /** The box is gone and the orchestrator holds this chat's transcript, so Reopen opens that. */
  storedHistory?: boolean;
  /** Its main session's title (Workstream.sessionTitle) and who set it; absent from an older orchestrator. */
  sessionTitle?: string | null;
  sessionTitleSource?: string | null;
  icon?: SessionIcon;
  /** What its agent ran on, for the redesigned sidebar's model mark; absent from an older orchestrator. */
  agent?: { provider: string | null; backend: string | null; model: string | null };
}

/** Where a held message's image is read (routes/chat.ts chatHeldImageFor). */
export function heldImageUrl(projectId: string, workstream: string, heldId: string, n: number): string {
  return `/termag/api/projects/${encodeURIComponent(projectId)}/chat/held/${encodeURIComponent(heldId)}/images/${n}?workstream=${encodeURIComponent(workstream)}`;
}

/** The simple UI's chat lifecycle (backend routes/chats.ts): archive stops the box when it can. Delete terminates the box only when this chat is the last project on it. */
export const chatsApi = {
  setIcon: (id: string, workstream: string, pick: { choice: 'auto' | 'emoji' | 'image'; emoji?: string; iconId?: string }): Promise<{ ok: true }> =>
    api.put(`/api/chats/${encodeURIComponent(id)}/icon`, { workstream, ...pick }).then(r => r.data),
  archived: (): Promise<ArchivedChat[]> => api.get('/api/chats/archived').then(r => r.data),
  archive: (id: string): Promise<{ archived: true; box: { action: string | null; status?: string | null; reason?: string; error?: string } }> =>
    api.post(`/api/chats/${encodeURIComponent(id)}/archive`).then(r => r.data),
  /** The archive's dry run: whether archiving would stop the box (user-projects-enabled; 404 chat_actions_disabled off). */
  archivePlan: (id: string): Promise<{ box: { action: 'stop'; id: string; name: string } | { action: null; reason: string } }> =>
    api.get(`/api/chats/${encodeURIComponent(id)}/archive-plan`).then(r => r.data),
  /** A person's name for one of the chat's sessions (`workstream`, main by default); sticks against Claude's titles. */
  rename: (id: string, workstream: string, title: string): Promise<{ title: string; titleAt: string; titleSource: 'person' }> =>
    api.post(`/api/chats/${encodeURIComponent(id)}/title`, { workstream, title }).then(r => r.data),
  /** An archived chat's stored transcript, read only, with its box (box-wake-on-action-enabled; 404 off), for the view a reopen on a sleeping box opens at once. */
  archivedView: (id: string): Promise<ArchivedChatView> =>
    api.get(`/api/chats/${encodeURIComponent(id)}/archived-view`).then(r => r.data),
  reopen: (id: string): Promise<{ reopened: boolean; pending?: boolean; stored?: boolean; box: ArchivedChat['box'] }> =>
    api.post(`/api/chats/${encodeURIComponent(id)}/reopen`).then(r => r.data),
  remove: (id: string): Promise<{ deleted: true }> =>
    api.delete(`/api/chats/${encodeURIComponent(id)}`, { data: { confirmed: true } }).then(r => r.data),
};

/** A Mac-only desktop thread's copy (backend routes/desktopThreads.ts). */
export interface MacThread {
  id: string;
  title: string;
  status: 'idle' | 'working' | 'waiting' | string;
  projectName: string | null;
  /** `id`: the Mac's own, opaque: two Macs can share a name. */
  device: { id: string; name: string; lastSeenAt: string; awake: boolean };
  threadUpdatedAt: string;
  waiting: number;
}
export interface MacThreadReply { id: string; text: string; createdAt: string; state: 'waiting' | 'taken' | 'failed'; error: string | null }
export interface MacThreadRead { thread: MacThread; entries: unknown[]; truncated: boolean; replies: MacThreadReply[] }

/** Mac-only desktop threads: 404 while desktop-mac-threads-enabled is off for the person. */
export const desktopThreadsApi = {
  list: (): Promise<MacThread[]> => api.get('/api/desktop-threads').then(r => r.data.threads),
  read: (id: string): Promise<MacThreadRead> => api.get(`/api/desktop-threads/${encodeURIComponent(id)}`).then(r => r.data),
  reply: (id: string, text: string): Promise<MacThreadReply> =>
    api.post(`/api/desktop-threads/${encodeURIComponent(id)}/replies`, { text }).then(r => r.data.reply),
  takeBack: (id: string, replyId: string): Promise<void> =>
    api.delete(`/api/desktop-threads/${encodeURIComponent(id)}/replies/${encodeURIComponent(replyId)}`).then(() => undefined),
};

/**
 * The URL `chatApi.history` requests. Exported so the chat's `chat.opened`
 * event can find the fetch's Resource Timing entry by the same string
 * (pages/chat/useSdkChat.ts, observability.ts resourceTimingSizes). `cursor`
 * is the delta refetch's (a cursor's characters are URL-safe), so a delta's
 * entry is found too.
 */
export function chatHistoryUrl(projectId: string, workstream: string, cursor?: string | null): string {
  return `/api/projects/${encodeURIComponent(projectId)}/chat?workstream=${encodeURIComponent(workstream)}${cursor ? `&cursor=${cursor}` : ''}`;
}

/** The simple UI's chat on a chat-runner project (backend routes/chat.ts). */
export const chatApi = {
  /**
   * The owner trusts the project's repository. The JSON body is the trust action; an empty POST is not. With a
   * workstream the answer is that session's trust, and with scope `session` only its own read-only ceiling is lifted.
   */
  trust: (projectId: string, session?: { workstream: string; scope?: 'session' }): Promise<{ trust: ChatTrust }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/trust`, { trust: true, ...(session ?? {}) }).then(r => r.data),
  /** A held message the box refused, back to its sender: its text, images and why. 404 once another tab took it. */
  /** One file for the next message, kept in the chat's checkout on its box; answers the path the message names (backend chatFilePutFor). */
  putFile: (projectId: string, workstream: string, file: File): Promise<{ path: string; name: string; size: number }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/files`, file, {
      params: { workstream, name: file.name || 'file' },
      headers: { 'Content-Type': 'application/octet-stream' },
      // A file may be 20 MB: give its upload, and the box's write, the time they take.
      timeout: 120_000,
    }).then(r => r.data),
  takeHeld: (projectId: string, workstream: string, heldId: string): Promise<{ text: string; images: Array<{ mediaType: string; data: string }>; error: string }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/held/${encodeURIComponent(heldId)}/take`, null, { params: { workstream } }).then(r => r.data),
  /**
   * The chat's history, conditionally: a caller that already holds the reply
   * (`useSdkChat`'s etag ref) sends its ETag as `If-None-Match`, and a 304
   * answers `notModified` with no body, so a load the reply would not change
   * downloads nothing and the server skips building it. Nothing is cached
   * here: the caller keeps the reply it holds, and a load that sends no ETag
   * still lets the browser's own HTTP cache revalidate Express's tag.
   *
   * `cursor`: the last history's, to ask for only what the box appended since
   * (a delta refetch). Sent with the ETag when the caller has one: the version
   * matching answers `notModified`, and otherwise the delta answers with what
   * the cursor no longer covers.
   */
  history: async (projectId: string, workstream: string, opts: { cursor?: string | null; etag?: string } = {}): Promise<ChatHistoryReply> => {
    const { cursor, etag } = opts;
    const url = chatHistoryUrl(projectId, workstream, cursor);
    // `undefined` on the second ask, so a whole request is never a 304.
    const get = async (ifNoneMatch?: string) => {
      try {
        return await api.get(url, {
          ...(ifNoneMatch ? { headers: { 'If-None-Match': ifNoneMatch } } : {}),
          // The reply as text, unparsed: a 304 has none, and a body is parsed
          // only once it is known to be one. Each caller gets its own object.
          transformResponse: [(data: unknown) => data],
          validateStatus: s => s === 200 || s === 304,
        });
      } catch (err) {
        // axios transforms rejected responses too, so the transform above
        // leaves an error's JSON body as text. errorOf reads `code` and `error`
        // off the object (useSdkChat.ts): put them back.
        const response = (err as { response?: { data?: unknown } })?.response;
        if (response && typeof response.data === 'string' && response.data) {
          try { response.data = JSON.parse(response.data); } catch { /* not JSON: leave it as text */ }
        }
        throw err;
      }
    };
    let res = await get(etag);
    if (res.status === 304) {
      // A 304 answers a conditional request. One to a request that sent no ETag has no body and
      // certifies nothing, so it is a broken intermediary rather than a reply: fail, as the
      // whole-request retry below does, rather than tell the caller it already has this.
      if (!etag) throw new Error('The chat history reply was empty (a 304 to an unconditional request).');
      return { notModified: true };
    }
    let text = String(res.data ?? '');
    // An empty 200 is a conditional answer something normalised (a proxy, a
    // browser reporting the revalidated response as 200). With an ETag out,
    // the copy the caller holds is still the reply: say so, and never parse or
    // hand on an empty body as a transcript.
    if (!text && etag) return { notModified: true };
    if (!text) {
      // A whole request answered with nothing has nothing to keep: ask once
      // more, whole, before failing.
      res = await get();
      if (res.status === 304) throw new Error('The chat history reply was empty.');
      text = String(res.data ?? '');
      if (!text) throw new Error('The chat history reply was empty.');
    }
    const history = JSON.parse(text) as ChatHistory;
    const sent = res.headers?.etag;
    return typeof sent === 'string' ? { ...history, etag: sent } : history;
  },
  /** Only whether the chat's turn is running, without the transcript (backend chatStatusFor): the stale-turn check. */
  turnStatus: (projectId: string, workstream: string): Promise<{ running: boolean }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/status`, { params: { workstream } }).then(r => r.data),
  /** The asks this chat sent, and any of the caller's the chat's `termag ask` calls named. */
  asks: (projectId: string, workstream: string, threads: readonly string[]): Promise<{ threads: ChatAskThread[] }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/asks`, { params: { workstream, ...(threads.length ? { threads: threads.join(',') } : {}) } }).then(r => r.data),
  /** A session's asks and spawned sessions, newest first, with their dollars (behind chat-agents-panel-enabled). */
  agents: (projectId: string, workstream: string, opts: { cursor?: string; limit?: number } = {}): Promise<ChatAgentsPage> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/agents`, { params: { workstream, ...opts } }).then(r => r.data),
  /** Keep an agent (its chat: an ask's, a spawned session) as a session of its own, or fold it back under its session. */
  keepAgent: (projectId: string, workstream: string, kept: boolean): Promise<{ workstream: string; keptAsSessionAt: string | null }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/agents/keep`, { workstream, kept }).then(r => r.data),
  /**
   * The page of history before the entry whose uuid is `before`, oldest first;
   * `done` once there is nothing older. `cursor` (the last page's) lets the box
   * read on from where that page began.
   */
  earlier: (projectId: string, workstream: string, before: string, cursor?: string): Promise<{ entries: unknown[]; done: boolean; cursor?: string }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/earlier`, { params: { workstream, before, ...(cursor ? { cursor } : {}) } }).then(r => r.data),
  /**
   * The whole body of a tool_result a history page carried only its first
   * 16 KB of (agent chat-tool-result-v1), named by the reference the page
   * left in its place. `found: false` once the transcript no longer has it;
   * `truncated` when the body was over the box's read limit.
   */
  toolResult: (projectId: string, workstream: string, ref: { sessionId: string; uuid: string; toolUseId: string }): Promise<{ found: boolean; text?: string; chars?: number; truncated?: boolean }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/tool-result`, { params: { workstream, sessionId: ref.sessionId, uuid: ref.uuid, toolUseId: ref.toolUseId } }).then(r => r.data),
  /** The lines in this chat's timeline that are neither yours nor the agent's: a tool update's restart notice. */
  notices: (projectId: string, workstream: string): Promise<{ notices: unknown[] }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/notices`, { params: { workstream } }).then(r => r.data),
  /** Which of these `<termag-message>` ids were really sent into this chat. */
  sessionMessages: (projectId: string, workstream: string, ids: readonly string[]): Promise<{ messages: unknown[] }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/session-messages`, { params: { workstream, ids: ids.join(',') } }).then(r => r.data),
  /** A subagent's own transcript from the chat's box: its messages as history entries. */
  subagent: (projectId: string, workstream: string, agentId: string): Promise<{ agentId: string; entries: unknown[]; meta?: { agentType?: string; description?: string; finished?: boolean } }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/subagents/${encodeURIComponent(agentId)}`, { params: { workstream } }).then(r => r.data),
  /** A pane chat's subagents, read from beside its Claude's session by its box. */
  paneSubagents: (projectId: string, workstream: string): Promise<PaneSubagentsAnswer> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/pane-subagents`, { params: { workstream } }).then(r => r.data),
  /** One of a pane chat's subagents' transcripts, as `subagent` reads a chat's. */
  paneSubagent: (projectId: string, workstream: string, agentId: string): Promise<{ agentId: string; entries: unknown[] }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/pane-subagents/${encodeURIComponent(agentId)}`, { params: { workstream } }).then(r => r.data),
  /** A session running alongside a pane chat's Claude, its own transcript. */
  paneSession: (projectId: string, workstream: string, sessionId: string): Promise<{ sessionId: string; entries: unknown[] }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/pane-sessions/${encodeURIComponent(sessionId)}`, { params: { workstream } }).then(r => r.data),
  /**
   * `images`: base64 PNG/JPEG/GIF/WebP (chat/chatImageData.ts), only when the history said imageInput; PDFs too when it said pdfInput.
   * `model`: the chat switches to it from this message's turn on; omitted, the turn keeps the chat's model.
   * `effort`: this turn's --effort (only when the history said effortInput); omitted, Claude Code's default.
   * The chat's memory is its own space's, which the server keeps (backend services/chatSpace.ts): a send names none.
   */
  /** `sendId`: the same for every try of one message, which the box then takes once (chat/newChat.ts queuedSendId). */
  /**
   * `holdUntilReady`: a chat that isn't up yet (its setup, its box's agent, its checkout) holds the message on the
   * orchestrator and sends it once it is (backend routes/chat.ts holdUntilReady), rather than refusing it: a queued
   * message's send (chat/firstSend.ts).
   */
  send: (projectId: string, workstream: string, text: string, images: Array<{ mediaType: string; data: string; name?: string }> = [], model?: ChatModelId | null, effort?: ChatEffortWire | null, sendId?: string, opts: { holdUntilReady?: boolean; delivery?: 'queue' } = {}): Promise<{ queued: boolean; live?: boolean; turnId?: string; position?: number; held?: boolean; phase?: ChatContinuation['phase']; duplicate?: boolean; notStarted?: boolean }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/messages`, { workstream, text, ...(images.length ? { images } : {}), ...(model ? chatModelWire(model) : {}), ...(effort ? { effort } : {}), ...(sendId ? { sendId } : {}), ...(opts.holdUntilReady ? { holdUntilReady: true } : {}), ...(opts.delivery ? { delivery: opts.delivery } : {}) }).then(r => r.data),
  /** The owner's No prompts for a review chat: the server checks the PR before it takes it. */
  reviewBypass: (projectId: string, workstream: string, on: boolean): Promise<{ on: boolean }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/review-bypass`, { workstream, on }).then(r => r.data),
  /** The owner's Allow or Deny for what the running turn asked before it ran something. */
  answerApproval: (projectId: string, workstream: string, turnId: string, id: string, allow: boolean): Promise<{ answered: boolean }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/approvals`, { workstream, turnId, id, allow }).then(r => r.data),
  /** A Codex question's answers by question id, or null to skip it (agent/chat-questions.js). */
  answerQuestion: (projectId: string, workstream: string, turnId: string, id: string, answers: Record<string, string[]> | null): Promise<{ answered: boolean }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/questions`, { workstream, turnId, id, answers }).then(r => r.data),
  /** `turn` stops only a live turn's current work; `all` (the default) stops the turn and its background tasks. */
  interrupt: (projectId: string, workstream: string, scope: 'turn' | 'all' = 'all'): Promise<{ interrupted: boolean; scope?: 'turn' | 'all'; dropped?: string[]; droppedMessages?: DroppedMessage[] }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/interrupt`, { workstream, scope }).then(r => r.data),
  /** One message queued behind the turn, dropped by its send id (chat-queue-edit-v1). 409 taken (the turn has it), gone, runner-outdated. */
  queueDrop: (projectId: string, workstream: string, sendId: string): Promise<{ dropped: number; queued: number }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/queue/drop`, { workstream, sendId }).then(r => r.data),
  /** One queued message's text replaced where it sits (chat-queue-edit-v1); its send id stays. */
  queueReplace: (projectId: string, workstream: string, sendId: string, text: string): Promise<{ replaced: number; queued: number }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/queue/replace`, { workstream, sendId, text }).then(r => r.data),
  /** The queue held past a turn's end for a lease, renewed while an edit or a delete confirmation is open; 0 releases (chat-queue-edit-v1). */
  queueHold: (projectId: string, workstream: string, holdMs: number): Promise<{ held: boolean; until: number | null }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/queue/hold`, { workstream, holdMs }).then(r => r.data),
  /**
   * The context popover's actions. clear: the next message starts a new Claude session (`at` is the
   * context-cleared event's). resume: the cleared session comes back. compact: a /compact turn starts.
   */
  context: (projectId: string, workstream: string, action: 'clear' | 'compact' | 'resume'): Promise<{
    reset?: boolean; at?: string; resumed?: boolean; resumedAt?: string; sessionId?: string; compacting?: boolean; turnId?: string;
  }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/context`, { workstream, action }).then(r => r.data),
  /** Hand off the chat (chat-handoff-ui-enabled): its agent writes a handoff, then the context clears and the next turn starts from it. */
  handoff: (projectId: string, workstream: string, body: { mode: 'clear' | 'restart'; note?: string; model?: ChatModelId | null; effort?: ChatEffortWire | null }): Promise<{ handoff: string; mode: 'clear' | 'restart'; workstream?: string; turnId?: string; completed?: boolean }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/handoff`, {
      workstream, mode: body.mode, ...(body.note ? { note: body.note } : {}),
      // Restart: the agent or model the new session runs on, as a message's pick is sent (chatModelWire).
      ...(body.model ? chatModelWire(body.model) : {}), ...(body.effort ? { effort: body.effort } : {}),
    }).then(r => r.data),
  /** Open in Lab and continue the session in the agent pane. */
  openInTerminal: (projectId: string, workstream: string): Promise<{ resumed: boolean; reason?: string; sessionId?: string }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/terminal`, { workstream }).then(r => r.data),
  /**
   * Lab has this session. Exit its agent when it is really there, or
   * clear a stale hold, then send `text` (and images) if there is anything to send.
   */
  reclaim: (projectId: string, workstream: string, text = '', images: Array<{ mediaType: string; data: string; name?: string }> = [], model?: ChatModelId | null, effort?: ChatEffortWire | null): Promise<{ reclaimed: boolean; sent?: boolean; queued?: boolean; turnId?: string; notStarted?: boolean }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/reclaim`, { workstream, text, ...(images.length ? { images } : {}), ...(model ? chatModelWire(model) : {}), ...(effort ? { effort } : {}) }).then(r => r.data),
};

export interface ClaudeLoginView {
  phase: 'ready' | 'needed' | 'starting' | 'needs-code' | 'submitting' | 'failed' | 'expired' | 'unavailable' | 'owner' | 'offline';
  loggedIn: boolean;
  authMethod?: string;
  url?: string;
  error?: string;
}

/** Claude Enterprise sign-in on the project's box (routes/claudeLogin.ts). The code is sent once and is not returned. */
export const claudeLoginApi = {
  status: (projectId: string): Promise<ClaudeLoginView> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/claude-login`).then(r => r.data),
  /** `reauth`: a turn failed on this seat's sign-in, so sign in again even if Claude still reads as signed in. */
  start: (projectId: string, opts?: { reauth?: boolean }): Promise<ClaudeLoginView> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/claude-login`, opts?.reauth ? { reauth: true } : undefined).then(r => r.data),
  submit: (projectId: string, code: string): Promise<ClaudeLoginView> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/claude-login/code`, { code }).then(r => r.data),
  cancel: (projectId: string): Promise<ClaudeLoginView> =>
    api.delete(`/api/projects/${encodeURIComponent(projectId)}/claude-login`).then(r => r.data),
};

export const sessionsApi = {
  list: (): Promise<SessionRow[]> => api.get('/api/sessions').then(r => r.data),
  /**
   * Find a phrase in the recent text of every live pane the user may reach
   * (agent, ctrl and review by default), newest mention first. One search per
   * 3 s per caller (429); a repeat inside 15 s is served from the cache.
   * An older backend answers with index.html: check the shape
   * (mobile/paneSearch.ts asPaneSearchResult) before rendering.
   */
  search: (q: string, params: { lines?: number; roles?: string[] } = {}): Promise<PaneSearchResult> =>
    api.get('/api/sessions/search', { params: { q, lines: params.lines, roles: params.roles?.join(',') } }).then(r => r.data),
  /**
   * Type into one of a project's panes, routed through the owner's agent (tmux
   * is per unix user). `keys` is typed literally; `enter` (default true) presses
   * Enter afterwards. Used by the PR context prompt for `/compact` and `/clear`.
   */
  sendKeys: (projectId: string, role: 'agent' | 'ctrl' | 'review', body: { workstream?: string; keys: string; enter?: boolean; literal?: boolean }): Promise<{ ok: true }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/sessions/${role}/send-keys`, body).then(r => r.data),
  /** A photo from the phone, as a PNG, pasted into the pane like the desktop's image paste. */
  pasteImage: (projectId: string, role: 'agent' | 'ctrl' | 'review', workstream: string | undefined, png: Blob): Promise<{ ok: true }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/sessions/${role}/paste-image`, png, {
      params: workstream ? { workstream } : undefined,
      headers: { 'Content-Type': 'image/png' },
    }).then(r => r.data),
  /**
   * The last `lines` of one pane as text, routed through the owner's agent.
   * `styled` keeps SGR escapes (tmux -e) so a reader can tell dimmed ghost
   * text from typed text. Rate limited server-side to 1/s per session (429).
   * The phone client renders this as a conversation.
   */
  capture: (projectId: string, role: 'agent' | 'ctrl' | 'review', params: { workstream?: string; lines?: number; styled?: boolean }): Promise<{ session: string; content: string; styled: boolean }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/sessions/${role}/capture`, {
      params: { workstream: params.workstream, lines: params.lines, styled: params.styled ? '1' : undefined },
    }).then(r => r.data),
  /**
   * The pane output log's tail (routes/paneHistory.ts), for "Load earlier":
   * an agent pane's TUI runs on tmux's alternate screen, which keeps no
   * scrollback, so this — not a deeper capture — is how the phone reaches
   * the pane's past. `before` pages backward (the previous response's
   * startByte); the server answers 404 when the box records none yet, 501
   * when its agent predates the RPC. Read on demand, never polled.
   */
  history: (projectId: string, role: 'agent' | 'ctrl' | 'review', params: { workstream?: string; before?: number; maxBytes?: number }): Promise<{ session: string; content: string; startByte: number; endByte: number; totalBytes: number }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/sessions/${role}/history`, {
      params: { workstream: params.workstream, before: params.before, maxBytes: params.maxBytes },
    }).then(r => r.data),
};

// Agent handoff: the agent writes a handoff, its
// context is cleared or compacted in place or the pane restarts, and the next
// agent starts on the handoff. Progress arrives on the session's status
// (AgentStatus.handoff), not by polling.
export const handoffApi = {
  start: (projectId: string, workstreamId: string, body: { mode: HandoffMode; provider?: string; note?: string; surface?: 'web' | 'mobile' }): Promise<{ handoff: { id: string; mode: HandoffMode; state: string }; note?: string }> =>
    api.post(`/api/projects/${projectId}/workstreams/${workstreamId}/handoff`, body).then(r => r.data),
  abort: (id: string): Promise<{ id: string; state: string }> =>
    api.post(`/api/handoffs/${id}/abort`).then(r => r.data),
};

// The Review button: Devin reviewing a PR in the project's `review` tmux
// session (backend/src/routes/review.ts).
export interface ReviewPromptTemplate {
  repo: string;
  template: string;
  source: 'repo' | 'home' | 'builtin';
  label: string | null;
  warnings: string[];
}

export interface ReviewGuessResponse {
  guess: import('../utils/review').PrGuess | null;
  branch: string | null;
  ghError: string | null;
  /** owner/name of the workstream's GitHub remote; null when there is none or it could not be read (older backends omit it). */
  repo?: string | null;
  /** True when `repo` is definite: a null repo then means no GitHub remote, and a bare PR number is refused. */
  repoKnown?: boolean;
  /** A multi-repo workstream's repositories (owner/name, by position); absent for one repository. */
  repos?: string[];
  /** The prompt body the dialog shows before Start (older backends omit it). */
  promptTemplate?: string;
  promptSource?: 'repo' | 'home' | 'builtin';
  /** The template file it came from ("~/.termag-review-prompt.md"), null for the built-in one. */
  promptSourceLabel?: string | null;
  /** Template files that were there but unusable, one line each. */
  promptWarnings?: string[];
  /**
   * A multi-repo workstream's template in each repository's worktree; the
   * top-level one is the workstream folder's, for a PR of none of them.
   */
  promptTemplates?: ReviewPromptTemplate[];
  /** The fixed last line (attribution for anything the reviewer posts); shown, not editable. */
  promptFooter?: string;
  /** The review tools on offer (older backends omit it: Devin only). `footer` is that tool's attribution line. */
  reviewers?: Array<{ id: string; name: string; note: string; footer: string }>;
  defaultReviewer?: string;
}

export const reviewApi = {
  guess: (projectId: string, workstream: string): Promise<ReviewGuessResponse> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/review/guess`, { params: { workstream } }).then(r => r.data),
  // No `status`: the pane's state rides the agent session's status over /ws/status
  // (written by the review sweep.md); nothing polls GET /review
  // any more. The route stays for on-demand probes and external callers.
  /** `group`: Review all with Devin, one session over a review group's members in order; `pr` is the first. */
  // `slot` / `replaced`: which of the workstream's review panes, and whether
  // it replaced a review there; absent from an older backend (slot 1). A 409 `reviews_full`: all panes in use.
  // `slot` in the body: that pane, replacing whatever runs there (the phone, which shows one, sends 1).
  start: (projectId: string, body: { workstream: string; pr: number; url?: string | null; prompt?: string; reviewer?: string; group?: { name: string; members: PrGroupMemberInput[] }; slot?: number }): Promise<{ ok: true; session: string; slot?: number; replaced?: boolean; pr: number; url: string | null; reviewer?: string; startedAt: string; held?: boolean; box?: string; state?: string }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/review`, body).then(r => r.data),
  // A start the route held while its box wakes (202 from start, box-wake-on-action-enabled): its state, or null.
  held: (projectId: string, workstream: string): Promise<{ state: 'waking' | 'starting' | 'failed'; box: string; error?: string; since?: number } | null> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/review/held`, { params: { workstream } }).then(r => r.data.held ?? null),
  /** `session`: which review pane; absent is the first. */
  stop: (projectId: string, workstream: string, session?: string): Promise<{ ok: true }> =>
    api.delete(`/api/projects/${encodeURIComponent(projectId)}/review`, { params: { workstream, ...(session ? { session } : {}) } }).then(r => r.data),
  // Called when a review terminal takes focus while its review is ready:
  // clears the sidebar's ring.
  seen: (projectId: string, workstream: string, session?: string): Promise<{ ok: true }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/review/seen`, { workstream, ...(session ? { session } : {}) }).then(r => r.data),
};

export const statusApi = {
  /** Drop a session's "PR opened — compact or clear?" milestone without acting on it. */
  dismissMilestone: (session: string, instanceId?: string | null): Promise<{ ok: true }> =>
    api.post('/api/status/milestone/dismiss', { session, instanceId: instanceId ?? null }).then(r => r.data),
};

/** Terminal slots: the workspace's terminal tab list —
 *  the ctrl pane (slot 1) plus the shells the user adds with + and closes with ✕. */
export interface TerminalSlotInfo { session: string; slot: number; label: string }
export const terminalApi = {
  /** The live slots (one tmux-list through the owner's agent); 503 while the agent is offline — keep what you have. */
  list: (projectId: string, workstream: string): Promise<{ terminals: TerminalSlotInfo[]; max: number }> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/terminals`, { params: { workstream } }).then(r => r.data),
  /** Add a tab: the lowest free slot, created in the workstream's directory. 409 `terminals_full` when all are in use. */
  add: (projectId: string, workstream: string): Promise<{ ok: true; session: string; slot: number; label: string }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/terminals`, { workstream }).then(r => r.data),
  /** Close a tab (slot ≥ 2): kills the pane, programs running in it included. */
  close: (projectId: string, workstream: string, slot: number): Promise<{ ok: true; session: string }> =>
    api.delete(`/api/projects/${encodeURIComponent(projectId)}/terminals`, { params: { workstream, slot } }).then(r => r.data),
};

export const sharingApi = {
  invite: (projectId: string, inviteeEmail: string) =>
    api.post(`/api/projects/${projectId}/invite`, { inviteeEmail }).then(r => r.data),
  listInvites: (): Promise<ProjectInvite[]> =>
    api.get('/api/invites').then(r => r.data),
  acceptInvite: (inviteId: string) =>
    api.post(`/api/invites/${inviteId}/accept`).then(r => r.data),
  declineInvite: (inviteId: string) =>
    api.post(`/api/invites/${inviteId}/decline`).then(r => r.data),
  listShares: (projectId: string): Promise<ProjectShareInfo[]> =>
    api.get(`/api/projects/${projectId}/shares`).then(r => r.data),
  revokeShare: (projectId: string, shareId: string) =>
    api.delete(`/api/projects/${projectId}/shares/${shareId}`).then(r => r.data),
  leaveProject: (projectId: string) =>
    api.delete(`/api/projects/${projectId}/leave`).then(r => r.data),
};

/** A preview share as its owner sees it. */
export interface PreviewShareView {
  id: string;
  /** user: one named person; link: a link for anyone signed in who opens it, a PR's (phase 2) or an open link (no `pr`). Absent from older backends: user. */
  audience?: 'user' | 'link';
  workstream: string;
  grantee: { id: string; email: string; name: string } | null;
  recipe: { kind: 'webapp-dev-stack' } | { kind: 'repo' } | { kind: 'manual'; origins: string[] };
  expiresAt: string;
  revokedAt: string | null;
  endedAt: string | null;
  endedReason: string | null;
  lastOpenedAt: string | null;
  createdAt: string;
  liveViewers: number;
  blockedOrigins: string[];
  /** A reviewer's last dev-stack refusal since anyone last got in: what they were told, and the checkout whose stack was in the way. Absent from older backends. */
  lastRefusal?: { at: string; message: string; holder: string | null } | null;
  /** A link share's PR. */
  pr?: PreviewSharePr | null;
  /** A link share from the PR's own checkout when that isn't the workstream's (4d), e.g. `~/src/webapp`. */
  checkoutDir?: string | null;
  /** A link share's link, `/p/<token>`: its owner may copy it again. */
  linkPath?: string;
  /** Who opened a link share, most recent first. */
  viewers?: PreviewShareViewer[];
}

export interface PreviewSharePr { repo: string; number: number; url: string; headOid?: string | null }

/** GET …/preview-share-stack: whether a reviewer of a workstream's dev stack would get in now, and whose stack is in the way. */
export type PreviewStackCheck =
  | { checked: false }
  | { checked: true; ok: true }
  | { checked: true; ok: false; reason: string; message: string; holder: { dir: string; workstream: string | null } | null };

export interface PreviewShareViewer {
  userId: string;
  name: string;
  email: string;
  firstOpenedAt: string;
  lastOpenedAt: string;
  revokedAt: string | null;
}

/** A project's preview settings (GET/PUT …/preview-share-settings, 4c). */
export interface PreviewSettingsView {
  /** Share the PRs its owner opens automatically. */
  prLinksEnabled: boolean;
  /** Only PRs changing a path under one of these prefixes; empty, any. */
  pathFilter: string[];
  /** What reviewers sign in to the app with; null, webapp's seeded account for a webapp dev stack. */
  reviewerAccountHint: string | null;
  recipe: PreviewShareView['recipe'] | null;
}

/** A PR's link share as it was made or found (POST …/preview-shares/link). */
export interface LinkShareMade {
  id: string;
  link: string;
  linkPath: string;
  expiresAt: string;
  existing: boolean;
  pr: PreviewSharePr;
  /** The PR's checkout on the box when it isn't the workstream's own (4d). */
  checkoutDir?: string | null;
  comment: { state: 'posted'; url: string | null } | { state: 'kept' } | { state: 'posting' } | { state: 'failed'; error: string };
}

/** A preview share as its reviewer sees it: its state, or a 404 for anyone it isn't for. */
export interface GuestShareView {
  id: string;
  owner: { name: string };
  project: { name: string };
  workstream: string;
  expiresAt: string;
  state: 'active' | 'expired' | 'revoked' | 'ended' | 'viewer-revoked' | 'workstream-gone' | 'project-archived';
  message?: string;
  boxStatus: string | null;
  /** What to sign in to the app with (webapp's seeded account, or the project's own hint). */
  signInHint?: string | null;
  /** The share's own owner looking (Preview as guest). */
  asOwner?: boolean;
  /** A link share's PR, with its head commit as GitHub last said. */
  pr?: PreviewSharePr | null;
  /** The reviewer may wake the box (4b): the idle sweep put it to sleep, and the owner's wakes allow it. */
  canWake?: boolean;
}

export interface SharedWithMe {
  id: string;
  owner: { name: string };
  project: { name: string };
  workstream: string;
  expiresAt: string;
  /** A PR's link share they opened; null for an open link or a share by name. */
  pr?: { repo: string; number: number } | null;
}

/** A termag user as the person picker shows them (GET /api/users/search). */
export interface PersonMatch { email: string; displayName: string }

// ── Multiplayer chat ──

/** One invited or joined person in a chat, as GET …/chat/members lists them. `email` and others' switches are the owner's only. */
export interface ChatMemberView {
  memberId: string;
  userId: string;
  name: string;
  email?: string;
  status: 'invited' | 'joined';
  canApprove?: boolean;
  invitedAt: string;
  joinedAt: string | null;
  here: boolean;
  typing: boolean;
}

/** Who the caller is in the chat: its owner, a joined member (with their own switches), or a project share. */
export type ChatPeopleYou =
  | { role: 'owner' }
  | { role: 'member'; memberId: string; canApprove: boolean }
  | { role: 'share' };

export interface ChatPeopleAnswer {
  you: ChatPeopleYou;
  /**
   * `boxName`: the owner's box, by name; `boxStatus`: its instance status ('stopped', 'starting', 'ready', …). A member's box
   * feed doesn't have the owner's box, so this is how their header knows it's asleep. Null with no box; absent before #2693.
   */
  owner: { id: string; name: string; here: boolean; typing: boolean; boxName?: string | null; boxStatus?: string | null };
  members: ChatMemberView[];
  shares: Array<{ userId: string; name: string; via: 'project-share'; here: boolean; typing: boolean }>;
  /** The chat runs on Full access now: an invite needs the owner's confirm (`fullAccessAck`). */
  fullAccess: boolean;
  /** The newest people-only message's id, or null (absent from an older orchestrator): the list is read again when it changes. */
  peopleOnlyLatest?: string | null;
}

/** A people-only message: to the people in the chat, not the agent. */
export interface PeopleOnlyMessage {
  id: string;
  from: { userId: string; name: string };
  text: string;
  /** When it was posted. */
  at: string;
  /** When it went to the agent, as context with a message sent to it; null until then. */
  toAgentAt: string | null;
}

export type ChatInviteRefusal = 'unknown-user' | 'self' | 'shared' | 'not-enabled' | 'already-invited' | 'already-member';

/** An invite waiting on the caller (GET /api/chat-invites). */
export interface ChatInviteView {
  memberId: string;
  projectId: string;
  workstream: string;
  title: string;
  owner: { id: string; name: string };
  invitedAt: string;
  fullAccess: boolean;
  /** The chat's agent provider ('claude-chat', 'codex-chat', …); absent from an older orchestrator. */
  provider?: string;
}

/** A chat the caller joined (GET /api/chat-memberships): the sidebar's Shared with me. */
export interface ChatMembershipView {
  memberId: string;
  projectId: string;
  projectName: string;
  workstream: string;
  title: string;
  owner: { id: string; name: string };
  canApprove: boolean;
  joinedAt: string | null;
  fullAccess: boolean;
  /** The chat's agent provider; absent from an older orchestrator (then 'claude-chat' is assumed). */
  provider?: string;
}

/** A chat the caller was removed from or left in the last 7 days (PR 7; absent before it). */
export interface ChatMembershipEnded {
  memberId: string;
  projectId: string;
  workstream: string;
  /** Never from the server (a former member mustn't see a rename): the browser fills in the title it last had. */
  title?: string;
  owner: { id: string; name: string };
  status: 'removed' | 'left';
  endedAt: string;
}

const chatMembersPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/chat/members`;

/** The box's summary of a chat (POST …/chat/summary): its suggested name, the summary, and how many messages it read. */
export interface ChatSummaryAnswer { title: string | null; summary: string; messages: number | null; earlierLeftOut: boolean }

export const chatPeopleApi = {
  /** Who is in a chat; 404 when the caller can't reach it or its owner's flag is off. */
  list: (projectId: string, workstream: string): Promise<ChatPeopleAnswer> =>
    api.get(chatMembersPath(projectId), { params: { workstream } }).then(r => r.data),
  /** The chat's people-only messages, oldest first. */
  peopleMessages: (projectId: string, workstream: string): Promise<PeopleOnlyMessage[]> =>
    api.get(`/api/projects/${encodeURIComponent(projectId)}/chat/people-messages`, { params: { workstream } })
      .then(r => (Array.isArray(r.data?.messages) ? r.data.messages : [])),
  /** Posts one to the people in the chat: it never wakes the box or starts a turn. */
  postPeopleMessage: (projectId: string, workstream: string, text: string, sendId: string): Promise<PeopleOnlyMessage> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/people-messages`, { workstream, text, sendId }).then(r => r.data.message),
  /** Invite by termag account email. A Full access chat needs `fullAccessAck`, else 409 `full-access-ack`. */
  invite: (projectId: string, workstream: string, emails: string[], fullAccessAck: boolean): Promise<{ invited: ChatMemberView[]; refused: Array<{ email: string; code: ChatInviteRefusal }> }> =>
    api.post(chatMembersPath(projectId), { workstream, emails, ...(fullAccessAck ? { fullAccessAck: true } : {}) }).then(r => r.data),
  /** The owner's Can approve switch on one person. A member's message always wakes the box (#2706: no Can wake). */
  setSwitches: (projectId: string, memberId: string, body: { canApprove: boolean }): Promise<ChatMemberView> =>
    api.patch(`${chatMembersPath(projectId)}/${encodeURIComponent(memberId)}`, body).then(r => r.data),
  /** The owner withdraws an invite or removes a member; a member leaves. */
  remove: (projectId: string, memberId: string): Promise<{ status: 'withdrawn' | 'removed' | 'left' }> =>
    api.delete(`${chatMembersPath(projectId)}/${encodeURIComponent(memberId)}`, { data: {} }).then(r => r.data),
  invites: (): Promise<ChatInviteView[]> =>
    api.get('/api/chat-invites').then(r => (Array.isArray(r.data?.invites) ? r.data.invites : [])),
  accept: (memberId: string): Promise<{ projectId: string; workstream: string }> =>
    api.post(`/api/chat-invites/${encodeURIComponent(memberId)}/accept`, {}).then(r => r.data),
  decline: (memberId: string): Promise<{ status: string }> =>
    api.post(`/api/chat-invites/${encodeURIComponent(memberId)}/decline`, {}).then(r => r.data),
  memberships: (): Promise<{ chats: ChatMembershipView[]; ended: ChatMembershipEnded[] }> =>
    api.get('/api/chat-memberships').then(r => ({
      chats: Array.isArray(r.data?.chats) ? r.data.chats : [],
      ended: Array.isArray(r.data?.ended) ? r.data.ended : [],
    })),
  /**
   * A summary of the chat for a new shared chat: written
   * on the owner's box, off the chat (never a turn). The owner's; up to two minutes.
   */
  summary: (projectId: string, workstream: string, focus: string): Promise<ChatSummaryAnswer> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/summary`, { workstream, ...(focus ? { focus } : {}) }, { timeout: 130_000 }).then(r => r.data),
  /** Start the new chat from the summary the owner read, with the people invited into it. Same refusals as invite, and `nobody-invited`. */
  fromSummary: (projectId: string, body: { workstream: string; title: string; summary: string; emails: string[]; fullAccessAck: boolean }): Promise<{ workstream: string; title: string; invited: ChatMemberView[]; refused: Array<{ email: string; code: ChatInviteRefusal }> }> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/from-summary`, { ...body, fullAccessAck: body.fullAccessAck || undefined }).then(r => r.data),
  /** The composer's typing heartbeat: every 3 s while it has text, and `false` once when it empties or sends. */
  presence: (projectId: string, workstream: string, typing: boolean): Promise<void> =>
    api.post(`/api/projects/${encodeURIComponent(projectId)}/chat/presence`, { workstream, typing }).then(() => undefined),
};

/** Who a people search is for (GET /api/users/search `for`): `chat-invite`, people multiplayer chat is on for. */
export type PeopleAudience = 'chat-invite';

export const usersApi = {
  /**
   * Up to 8 people whose email, name or username starts with `q`; [] under 2 characters. For `chat-invite`, only
   * people multiplayer chat is on for.
   */
  search: (q: string, audience?: PeopleAudience): Promise<PersonMatch[]> =>
    api.get('/api/users/search', { params: { q, ...(audience ? { for: audience } : {}) } }).then(r => r.data.people),
  /** Of these addresses (the browser's recent people), the termag accounts the audience may be offered, in that order. */
  known: (emails: string[], audience: PeopleAudience): Promise<PersonMatch[]> =>
    api.get('/api/users/search', { params: { for: audience, emails: emails.join(',') } }).then(r => r.data.people),
  /** Where a person's Slack profile photo is (GET /api/users/:id/photo): the image, or 404 without one. */
  photoUrl: (userId: string): string => `${api.defaults.baseURL}/api/users/${encodeURIComponent(userId)}/photo`,
  /** The photo of the termag user who connected this GitHub login, for the review pages. */
  githubPhotoUrl: (login: string): string => `${api.defaults.baseURL}/api/users/github/${encodeURIComponent(login)}/photo`,
};

export const previewSharesApi = {
  /** With `email`, for that person; with `audience: 'link'`, an open link anyone signed in can open (its `linkPath` is its token). */
  create: (projectId: string, body: ({ email: string } | { audience: 'link' }) & { workstream: string; ttlHours?: number; recipe?: PreviewShareView['recipe'] }): Promise<{ id: string; expiresAt: string; link: string; linkPath?: string; ttlHours: number; renewed?: boolean }> =>
    api.post(`/api/projects/${projectId}/preview-shares`, body).then(r => r.data),
  list: (projectId: string): Promise<PreviewShareView[]> =>
    api.get(`/api/projects/${projectId}/preview-shares`).then(r => r.data.shares),
  extend: (projectId: string, shareId: string, ttlHours: number): Promise<{ id: string; expiresAt: string }> =>
    api.patch(`/api/projects/${projectId}/preview-shares/${shareId}`, { ttlHours }).then(r => r.data),
  revoke: (projectId: string, shareId: string) =>
    api.delete(`/api/projects/${projectId}/preview-shares/${shareId}`).then(r => r.data),
  /** A PR's link share (phase 2): checked on GitHub, its link posted on the PR. */
  createLink: (projectId: string, body: { workstream: string; repo: string; number: number }): Promise<LinkShareMade> =>
    api.post(`/api/projects/${projectId}/preview-shares/link`, body).then(r => r.data),
  settings: (projectId: string): Promise<PreviewSettingsView> =>
    api.get(`/api/projects/${projectId}/preview-share-settings`).then(r => r.data),
  saveSettings: (projectId: string, body: Partial<Omit<PreviewSettingsView, 'pathFilter'>> & { pathFilter?: string[] | string }): Promise<PreviewSettingsView> =>
    api.put(`/api/projects/${projectId}/preview-share-settings`, body).then(r => r.data),
  /** Before sharing a workstream's dev stack: whether a reviewer would get in now (the box's own check). */
  stackCheck: (projectId: string, workstream: string): Promise<PreviewStackCheck> =>
    api.get(`/api/projects/${projectId}/preview-share-stack`, { params: { workstream } }).then(r => r.data),
  revokeViewer: (projectId: string, shareId: string, userId: string) =>
    api.delete(`/api/projects/${projectId}/preview-shares/${shareId}/viewers/${userId}`).then(r => r.data),
  sharedWithMe: (): Promise<SharedWithMe[]> =>
    api.get('/api/preview-shares').then(r => r.data.shares),
  get: (shareId: string): Promise<GuestShareView> =>
    api.get(`/api/preview-shares/${shareId}`).then(r => r.data),
  askWake: (shareId: string): Promise<{ ok: boolean; sent: boolean }> =>
    api.post(`/api/preview-shares/${shareId}/ask-wake`).then(r => r.data),
  /** Wake the box an idle sweep put to sleep (a link share's reviewer, 4b). */
  wake: (shareId: string): Promise<{ ok: boolean; status: string }> =>
    api.post(`/api/preview-shares/${shareId}/wake`).then(r => r.data),
};

/**
 * The share link for a preview, as an absolute URL to paste into Slack:
 * `/termag/p/<id>[?at=<path>]`. A link share's is its token (`linkPath`,
 * `/p/<token>`), never its id.
 */
export function previewShareLink(shareId: string, at?: string | null, linkPath?: string | null): string {
  const base = `${window.location.origin}/termag${linkPath && /^\/p\/[0-9a-f]{32}$/.test(linkPath) ? linkPath : `/p/${shareId}`}`;
  return at ? `${base}?at=${encodeURIComponent(at)}` : base;
}

export const browserApi = {
  getSnapshot: (): Promise<{ windows: ChromeWindow[]; snapshotAt: string | null }> =>
    api.get('/api/browser/snapshot').then(r => r.data),
  getTabs: (projectId: string): Promise<BrowserTab[]> =>
    api.get(`/api/browser/projects/${projectId}/tabs`).then(r => r.data),
  saveTabs: (projectId: string, tabs: Array<{ url: string; title: string; favIcon?: string; windowId?: number }>) =>
    api.post(`/api/browser/projects/${projectId}/tabs`, { tabs }).then(r => r.data),
  deleteTab: (projectId: string, tabId: string) =>
    api.delete(`/api/browser/projects/${projectId}/tabs/${tabId}`).then(r => r.data),
};

// Settings status for brokered credentials. Responses never
// include a credential value.
export interface CredentialsStatus {
  claudeGateway: { available: boolean; enabled: boolean };
  github: {
    available: boolean;
    connected: { label: string; updatedAt: string; orgs: Record<string, OrgAccess> } | null;
    boxGate: BoxGateState;
  };
  // The person's own Fireworks API key: absent from an older orchestrator.
  vercel?: { available: boolean; key: { hint: string; updatedAt: string } | null };
  fireworks?: {
    available: boolean;
    // A box is refused without a key of the person's own (fireworks-own-key-required-enabled).
    required: boolean;
    key: FireworksKeyStatus | null;
    // A key is stored but the orchestrator could not read it.
    unreadable: boolean;
  };
}

export interface FireworksKeyStatus {
  label: string;
  // The key's first characters, never more of it.
  hint: string;
  owner: string | null;
  account: string | null;
  expireTime: string | null;
  expiresSoon: boolean;
  invalid: { reason: 'rejected' | 'expired'; at: string } | null;
  updatedAt: string;
}

export const credentialsApi = {
  get: (): Promise<CredentialsStatus> => api.get('/api/credentials').then(r => r.data),
  setClaudeGateway: (enabled: boolean): Promise<{ enabled: boolean }> =>
    api.put('/api/credentials/claude-gateway', { enabled }).then(r => r.data),
  connectGithub: (token: string): Promise<{ label: string }> =>
    api.put('/api/credentials/github', { token }).then(r => r.data),
  disconnectGithub: () => api.delete('/api/credentials/github').then(r => r.data),
  recheckGithub: (): Promise<void> => api.post('/api/credentials/github/recheck').then(() => undefined),
  saveFireworksKey: (key: string): Promise<{ owner: string | null; account: string | null; expireTime: string | null }> =>
    api.put('/api/credentials/fireworks', { key }).then(r => r.data),
  saveVercelKey: (key: string): Promise<void> => api.put('/api/credentials/vercel', { key }).then(() => undefined),
  removeVercelKey: (): Promise<void> => api.delete('/api/credentials/vercel').then(() => undefined),
  removeFireworksKey: (): Promise<void> => api.delete('/api/credentials/fireworks').then(() => undefined),
};

// MCP connectors through the termag MCP broker (backend routes/mcpConnectors.ts).
// Secrets are write-only: the API lists their names, never their values.
export interface McpConnector {
  id: string;
  // The connector name: the mcpServers key on boxes and the mcp__<name>__ tool prefix.
  name: string;
  // The name as typed ("Claude Docs"); the connector name when none was typed.
  displayName: string;
  upstream: string;
  authType: 'static' | 'oauth';
  // 'api': a provider's REST API for the API broker (Google), not an MCP server.
  kind?: 'mcp' | 'api';
  headers: Record<string, string>;
  // null when the stored secrets could not be read.
  secretNames: string[] | null;
  missingSecrets: string[];
  brokerUrl: string | null;
  // Why the owner's mcp-upstream-allowlist refuses it (not on the list, or the
  // list could not be loaded), or null: the broker refuses its calls, and
  // Settings shows this instead of Connect. Absent from an older orchestrator.
  blocked?: string | null;
  // What termag's mcp-tool-policy does to its tools: the broker refuses some
  // ('limited') or all ('blocked') of them. Null or absent when none.
  toolPolicy?: 'limited' | 'blocked' | null;
  updatedAt: string;
  // oauth only: the server is on the user's mcp-oauth-loopback-servers list, so its
  // sign-in ends on a localhost page whose address is pasted into Settings.
  pasteLink?: boolean;
  // oauth only: whether the user has signed in to the server through termag.
  linkStatus?: 'linked' | 'needs_link';
  linkError?: string | null;
  oauth?: McpConnectorOAuth | null;
}
// A scope the server advertises, with its label (the raw name where termag has
// none; backend services/mcpOAuthScopes.ts).
export interface McpScopeOption { name: string; label: string }
export interface McpScopeName { name: string; label: string }
export interface McpConnectorOAuth {
  issuer: string;
  scopes: string[];
  // The checklist shown before the redirect; null when there is nothing to choose
  // (fewer than two scopes, or the orchestrator pins them).
  scopeChoice: { options: McpScopeOption[] } | null;
  // The last sign-in's scopes: what it asked for, and what the server said it
  // granted (null when its token response named none).
  requestedScopes: McpScopeName[] | null;
  grantedScopes: McpScopeName[] | null;
}
// A server the orchestrator offers every user (the mcp-default-connectors flag) that this
// user hasn't connected yet. Settings lists it under "Available to connect".
// `label` is the display name the catalog gives; `name` is the connector name.
export interface McpCatalogServer { name: string; label?: string; upstream: string; kind?: 'api' }
export interface McpConnectorList { available: boolean; storeAvailable: boolean; connectors: McpConnector[]; catalog?: McpCatalogServer[] }
export interface McpConnectorInput {
  name?: string;
  upstream?: string;
  auth?: { type: 'static'; headers: Record<string, string> } | { type: 'oauth' };
  // A value sets the secret; null or '' deletes it.
  secrets?: Record<string, string | null>;
}
/** Where a sign-in returns the browser: Settings when unset, or the setup wizard's MCP step. */
export type McpReturnTo = 'welcome';

export const mcpConnectorsApi = {
  list: (): Promise<McpConnectorList> => api.get('/api/mcp-connectors').then(r => r.data),
  create: (input: McpConnectorInput): Promise<McpConnector> => api.post('/api/mcp-connectors', input).then(r => r.data),
  update: (id: string, input: McpConnectorInput): Promise<McpConnector> =>
    api.patch(`/api/mcp-connectors/${encodeURIComponent(id)}`, input).then(r => r.data),
  remove: (id: string): Promise<void> => api.delete(`/api/mcp-connectors/${encodeURIComponent(id)}`).then(() => undefined),
  // The server's sign-in page, asking for `scopes` (every advertised scope when
  // undefined); the browser goes there and comes back to /settings/mcp, or to
  // the setup wizard's MCP step with returnTo 'welcome'.
  startOAuth: (id: string, scopes?: string[], returnTo?: McpReturnTo): Promise<string> =>
    api.post(`/api/mcp-connectors/${encodeURIComponent(id)}/oauth/start`, { ...(scopes ? { scopes } : {}), ...(returnTo ? { returnTo } : {}) })
      .then(r => r.data.authorizeUrl as string),
  // Connects a catalog server: creates the user's OAuth connector for it and
  // returns the server's sign-in URL. With chooseScopes, a server that offers
  // a choice of scopes answers no URL, so the caller shows the checklist first.
  // returnTo is as for startOAuth.
  connectCatalog: (name: string, opts: { chooseScopes?: boolean; returnTo?: McpReturnTo } = {}): Promise<{ id: string; authorizeUrl: string | null; connector: McpConnector }> =>
    api.post(`/api/mcp-connectors/catalog/${encodeURIComponent(name)}/connect`, opts).then(r => r.data),
  unlinkOAuth: (id: string): Promise<McpConnector> =>
    api.delete(`/api/mcp-connectors/${encodeURIComponent(id)}/oauth`).then(r => r.data),
  // Where Settings' paste form posts the localhost address a sign-in ended on.
  // A form post, not XHR: the answer is the callback's redirect back to Settings.
  pasteLinkAction: (id: string): string => `${api.defaults.baseURL}/api/mcp-connectors/${encodeURIComponent(id)}/oauth/paste`,
};

// The PR pipeline (backend routes/prs.ts): the user's
// pull requests in lanes, read from GitHub with their stored token.
export type PrLaneId =
  | 'in_progress' | 'needs_pr' | 'checks' | 'needs_approval' | 'needs_my_review' | 'team_review'
  | 'ready_to_merge' | 'merged_not_deployed' | 'deployed' | 'merged';
export interface PrWorkstreamLink { projectId: string; projectName: string; workstream: string }
export type PrDeployState =
  | { state: 'unknown'; reason: string }
  | { state: 'not_deployed'; baked?: boolean | null }
  | { state: 'orchestrator_only'; boxesBehind: number; boxesUnknown: number; boxes: number }
  | { state: 'deployed'; boxesUnknown: number; boxes: number };
export interface PrRow {
  kind: 'pr' | 'branch';
  lane: PrLaneId;
  repo: string | null;
  number: number | null;
  title: string;
  url: string | null;
  author: string | null;
  headRefName: string;
  baseRefName: string;
  at: string | null;
  badges: string[];
  failingChecks: string[];
  /** Red checks, by name or (names unread) by the rollup alone; absent from older backends. */
  checksFailed?: boolean;
  pendingChecks: string[];
  waitingOn: string[];
  blockedBy: string | null;
  mergedAt: string | null;
  mergeCommit: string | null;
  deploy: PrDeployState | null;
  workstream: PrWorkstreamLink | null;
  /** How `workstream` was found: the live checkout, or a stored link (backend services/workstreamPrs.ts); absent from older backends. */
  linkedBy?: 'checkout' | 'created' | 'branch' | 'manual' | null;
  requestedAt: string | null;
  /** The review lanes: the request names me (needs_my_review, counted) or only a team I am on (team_review); absent from older backends and other lanes. */
  askedYou?: boolean;
  /** An open PR's GitHub review decision (APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or null when the repo requires none), in every lane; absent from merged and branch rows and older backends. */
  reviewDecision?: string | null;
  /** The review lanes: who has reviewed it, null when unread; absent from older backends and other lanes. */
  reviewers?: PrReviewers | null;
  reviewTarget: PrWorkstreamLink | null;
}
export interface PrLane { id: PrLaneId; label: string; rows: PrRow[] }
export interface PrCheckout { projectId: string; workstream: string; repo: string }
export interface PrEarlier { repo: string; number: number; workstream: PrWorkstreamLink; at: string | null; source?: 'created' | 'branch' | 'manual' }
/** A review group's member (backend services/prReviewGroups.ts GroupMember). */
export interface PrGroupMember {
  repo: string;
  number: number;
  note: string | null;
  title: string;
  url: string;
  author: string | null;
  /** unknown: GitHub could not be read; missing: no such PR the token can see. */
  state: 'open' | 'merged' | 'closed' | 'missing' | 'unknown';
  /** The viewer's latest submitted review: APPROVED, CHANGES_REQUESTED or COMMENTED. */
  yourReview: string | null;
  askedYou: boolean;
  /** Who has reviewed it, the author left out, bots apart; null unless open and read from GitHub, absent from an older backend. */
  reviewers?: PrReviewers | null;
  checked: boolean;
  /** Its lane row when a lane lists it (inLane), else one built for the card; null when unread. */
  row: PrRow | null;
  inLane: boolean;
  /** Where a review of it could run, whatever its lane (merged and yours too); absent from an older backend. */
  pane?: PrWorkstreamLink | null;
}
/** Who has reviewed a PR by login: latest approval or request for changes per person, who only commented, and apart from them the bots whose latest review approved or asked for changes. */
export interface PrReviewers { approved: string[]; changes: string[]; commented: string[]; botsApproved: string[]; botsChanges: string[] }
/** A named, ordered list of PRs the user reviews together. */
export interface PrReviewGroup {
  id: string;
  name: string;
  closedAt: string | null;
  createdAt: string;
  members: PrGroupMember[];
  /** Every member checked off. */
  done: boolean;
}
/** A suggested review group (backend services/prGroupSuggestions.ts): PRs that look like one piece of work. */
export interface PrGroupSuggestion {
  /** What "Not these" sends back. */
  key: string;
  /** In review order. */
  members: { repo: string; number: number; title: string; url: string; author: string | null }[];
  /** stack: one is based on another's branch; references: their descriptions name each other. */
  reason: 'stack' | 'references' | 'both';
  /** Some are in this open group already: add these to it. */
  target: { id: string; name: string } | null;
  /** A starting name for a new group. */
  name: string;
}
/** What the group routes take for a member, in review order. */
export interface PrGroupMemberInput { repo: string; number: number; note?: string | null }
/** What the box did with a review session's checkout (routes/prs.ts reviewCheckout, services/reviewCheckout.ts). */
export interface ReviewCheckoutResult { head: string; at: string; moved: boolean; kept?: 'ahead' | 'changes' | 'diverged' }
export type PrPipelineResponse =
  | { connected: false }
  | {
      connected: true;
      viewer: string;
      lanes: PrLane[];
      prod: { sha: string | null; source: 'env' | 'git' | 'baked' | 'unknown' };
      boxes: number;
      /** Between merge and prod: the newest orchestrator image, and Publish AMI runs in flight (null: not asked). */
      deploy?: PrDeployPipeline;
      /** The Deployed and Merged lanes cover merges from this many days back (absent from an older backend). */
      mergedWindowDays?: number;
      fetchedAt: string;
      notes: string[];
      /**
       * What could not be read this time (a GitHub search that did not answer, the boxes' branches, or
       * the merged-head check a pushed branch needed): the list may be short, not empty, and `notes`
       * says so in words. Absent from older backends.
       */
      incomplete?: PrListPart[];
      /** Which repository each workstream is a checkout of, when its box said; absent from older backends. */
      checkouts?: PrCheckout[];
      /** Rows the user deferred, by overlay row key (absent from an older backend). */
      deferred?: PrDeferral[];
      /** Stored workstream links whose PR no lane lists (backend services/workstreamPrs.ts earlierLinks); absent from older backends. */
      earlier?: PrEarlier[];
      /** The user's review groups, open ones first; absent from older backends. */
      groups?: PrReviewGroup[];
      /** Set when the groups' members could not be read from GitHub: the cards show what is stored. */
      groupsError?: string;
      /** Suggested review groups; absent from older backends, empty with the flag off. */
      suggestions?: PrGroupSuggestion[];
    };
/** A part of GET /api/prs that can go unread while the rest answers (backend routes/prs.ts IncompletePart). */
export type PrListPart = 'authored' | 'review' | 'merged' | 'branches' | 'merged_heads';
/** A row put off until `until` (ISO): out of "Needs you" and the PRs tile till then. */
export interface PrDeferral { key: string; until: string }
export interface PrBakeRun { url: string; status: string; event: string; createdAt: string | null }
export interface PrDeployPipeline {
  image: { sha: string | null; createdAt: string | null } | null;
  bakes: PrBakeRun[] | null;
  workflowUrl: string;
}
export interface PrFile { path: string; additions: number; deletions: number; changeType: string }
/** One file a checkout has changed (agent git-changes.js): git's status letter, `?` untracked; null counts for a binary. */
export interface ChangedFile { path: string; from?: string; status: string; additions: number | null; deletions: number | null }
/** A session's in-flight changes (backend routes/workstreamChanges.ts). */
export type InflightChanges =
  | {
    available: true;
    branch: string | null;
    upstream: string | null;
    against: string | null;
    commits: number;
    committed: ChangedFile[];
    uncommitted: ChangedFile[];
    truncated: boolean;
    /** The committed files couldn't be read: `committed` is empty though `commits` may not be. */
    partial: boolean;
    worktree: string | null;
  }
  | { available: false; reason: 'offline' | 'outdated-agent' | 'unreadable' };
export interface PrReviewSummary { author: string | null; state: string; submittedAt: string | null }
/** One PR up close (backend services/prReview.ts), for a row's overview. */
export interface PrOverview {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string | null;
  viewer: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  body: string;
  createdAt: string | null;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  reviewDecision: string | null;
  mergeable: string;
  checkRollup: string | null;
  checks: { name: string; state: 'pending' | 'failed' | 'passed' }[];
  requestedReviewers: string[];
  additions: number;
  deletions: number;
  changedFiles: number;
  files: PrFile[];
  filesTruncated: boolean;
  reviews: PrReviewSummary[];
  viewerReview: PrReviewSummary | null;
  viewerCanReview: boolean;
  mergeStateStatus: string;
  autoMerge: boolean;
  nodeId: string | null;
  headSha: string | null;
  autoMergeMethod: PrMergeMethod | null;
  mergeSettings: { methods: PrMergeMethod[]; defaultMethod: PrMergeMethod | null; autoMergeAllowed: boolean };
  viewerCanMerge: boolean;
  /** The head commit's failed suites: Actions runs termag can re-run, other apps it cannot. */
  failedSuites: { runs: { runId: number; workflow: string }[]; other: string[] };
  requestedUsers: string[];
  requestedTeams: string[];
}
export interface PrRerunResult {
  rerun: { runId: number; workflow: string }[];
  refused: { runId: number; workflow: string; error: string }[];
  other: string[];
}
export type PrMergeMethod = 'MERGE' | 'SQUASH' | 'REBASE';
export type PrMergeRequest =
  | { mode: 'now'; method: PrMergeMethod; sha: string }
  | { mode: 'auto'; method: PrMergeMethod }
  | { mode: 'cancel_auto' };
export interface PrMergeResult { merged: boolean; sha: string | null; autoMerge: boolean; message: string | null }
export type PrReviewEvent = 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
const prPath = (repo: string, number: number) => {
  const [owner, name] = repo.split('/');
  return `/api/prs/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${number}`;
};
/** A PR's file and its patch (backend services/prFiles.ts). */
export interface PrFilePatch {
  path: string;
  previousPath: string | null;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  additions: number;
  deletions: number;
  patch: string | null;
  /** GitHub gave a patch that termag left out, past its total cap. */
  capped?: boolean;
}
export interface PrFiles { files: PrFilePatch[]; truncated: boolean }
export interface PrThreadComment { id: string; author: string | null; bot: boolean; body: string; createdAt: string | null; url: string | null }
export interface PrThread {
  id: string; path: string; line: number | null; side: 'LEFT' | 'RIGHT'; resolved: boolean; outdated: boolean; comments: PrThreadComment[];
  /** How many comments GitHub has: more than `comments` on a very long thread (absent from an older backend). */
  total?: number;
}

/** A PR a session follows: termag sends the session an update when it changes. */
export type FollowInstruction = 'act' | 'tell';
export interface SessionFollow {
  repo: string;
  number: number;
  instruction: FollowInstruction;
  source: 'opened' | 'manual';
  since: string;
  checkedAt: string | null;
  deliveredAt: string | null;
  /** Changes seen and not sent yet. */
  waiting: number;
}
export interface SessionFollows { canFollow: boolean; follows: SessionFollow[] }

/** The Following chip's API, behind session-follow-enabled: off, every call answers 404 follow_disabled. */
export const followsApi = {
  list: (projectId: string, workstream: string): Promise<SessionFollows> =>
    api.get('/api/follows', { params: { projectId, workstream } }).then(r => r.data),
  follow: (projectId: string, workstream: string, repo: string, number: number, instruction?: FollowInstruction): Promise<{ follows: SessionFollow[] }> =>
    api.put('/api/follows', { projectId, workstream, repo, number, ...(instruction ? { instruction } : {}) }).then(r => r.data),
  setInstruction: (projectId: string, workstream: string, repo: string, number: number, instruction: FollowInstruction): Promise<{ follows: SessionFollow[] }> =>
    api.patch('/api/follows', { projectId, workstream, repo, number, instruction }).then(r => r.data),
  unfollow: (projectId: string, workstream: string, repo: string, number: number): Promise<{ follows: SessionFollow[] }> =>
    api.delete('/api/follows', { data: { projectId, workstream, repo, number } }).then(r => r.data),
};

export const prsApi = {
  // `poll=1`: the pipeline poll, left out of network recording
  // (observability.ts NETWORK_URL_BLOCKLIST); /api/prs/... actions stay recorded.
  // `refresh`: read from GitHub now and wait for it, instead of serving the backend's
  // memoized answer: an explicit retry after a partial one (backend routes/prs.ts).
  list: (refresh = false): Promise<PrPipelineResponse> =>
    api.get('/api/prs', { params: { poll: 1, ...(refresh ? { refresh: 1 } : {}) } }).then(r => r.data),
  /** Bakes main's orchestrator image; the bake deploys itself (publish-ami.yml). */
  bake: (): Promise<{ ok: true; workflowUrl: string }> => api.post('/api/prs/bake').then(r => r.data),
  /** Defers a row (its rowParam key) for `days`; deferring a deferred row adds the days to its end. */
  defer: (key: string, days = 1): Promise<PrDeferral> => api.put('/api/prs/deferrals', { key, days }).then(r => r.data),
  /** Brings a deferred row back. */
  undefer: (key: string): Promise<void> => api.delete('/api/prs/deferrals', { params: { key } }).then(() => undefined),
  /** Attaches a PR to one of the user's workstreams, until changed by hand. */
  link: (repo: string, number: number, projectId: string, workstream: string): Promise<{ ok: true }> =>
    api.put('/api/prs/links', { repo, number, projectId, workstream }).then(r => r.data),
  /**
   * A new workstream on the PR's own branch, attached to it (the agent checks out pull/<n>/head, or adopts its worktree).
   * `provider`: its agent instead of main's; a review chat's, with simple-ui-review-chat-enabled. `copyOf`: a review
   * chat beside that session (a workstream of the project), on a branch of its own off the session's branch.
   */
  // `copyKeepsLink`: a review chat of your own PR, which leaves the PR's link where it is when it's a copy of a session
  // or on a branch the box made it (routes/prs.ts prWorkstreamCopy, prWorkstreamOwnBranch).
  newWorkstream: (repo: string, number: number, projectId: string, name: string, prompt?: string, provider?: string, copyOf?: string, copyKeepsLink?: boolean): Promise<{ id: string; name: string; branch: string; sessionLaunchWarnings?: string[] }> =>
    api.post(`${prPath(repo, number)}/workstream`, { projectId, name, ...(prompt?.trim() ? { prompt } : {}), ...(provider ? { provider } : {}), ...(copyOf ? { copyOf } : {}), ...(provider && copyKeepsLink ? { copyKeepsLink: true } : {}) }, { timeout: 630_000 }).then(r => r.data),
  /**
   * Brings a review session's checkout to the PR's head as GitHub has it now (routes/prs.ts reviewCheckout):
   * `at` is HEAD after, `kept` why it stayed (commits or changes of its own, or a rebase from a head the PR never had).
   */
  reviewCheckout: (repo: string, number: number, projectId: string, workstream: string): Promise<ReviewCheckoutResult> =>
    api.post(`${prPath(repo, number)}/review-checkout`, { projectId, workstream }, { timeout: 250_000 }).then(r => r.data),
  /** A new review group, its members in review order (each checked against GitHub). */
  createGroup: (name: string, members: PrGroupMemberInput[] = []): Promise<{ id: string }> =>
    api.post('/api/prs/groups', { name, members }).then(r => r.data),
  /** Renames, closes or reopens one of the user's groups. */
  updateGroup: (id: string, patch: { name?: string; closed?: boolean }): Promise<{ ok: true }> =>
    api.patch(`/api/prs/groups/${encodeURIComponent(id)}`, patch).then(r => r.data),
  /** Replaces a group's members with this ordered list (a new one is checked against GitHub). */
  setGroupMembers: (id: string, members: PrGroupMemberInput[]): Promise<{ ok: true }> =>
    api.put(`/api/prs/groups/${encodeURIComponent(id)}/members`, { members }).then(r => r.data),
  deleteGroup: (id: string): Promise<void> => api.delete(`/api/prs/groups/${encodeURIComponent(id)}`).then(() => undefined),
  /** "Not these" on a suggested group: it stays away until its set of PRs changes. */
  dismissSuggestion: (key: string): Promise<void> => api.post('/api/prs/group-suggestions/dismiss', { key }).then(() => undefined),
  /** Drops a PR's stored workstream link. */
  unlink: (repo: string, number: number): Promise<void> => api.delete('/api/prs/links', { params: { repo, number } }).then(() => undefined),
  overview: (repo: string, number: number): Promise<PrOverview> => api.get(prPath(repo, number)).then(r => r.data),
  /** The diff, a patch per file (Files changed). */
  files: (repo: string, number: number): Promise<PrFiles> => api.get(`${prPath(repo, number)}/files`).then(r => r.data),
  /** Every review thread on the PR, with its line. */
  threads: (repo: string, number: number): Promise<PrThread[]> => api.get(`${prPath(repo, number)}/threads`).then(r => r.data.threads),
  /** Submits the user's own review on GitHub, with their stored token. */
  review: (repo: string, number: number, event: PrReviewEvent, body: string, extra?: { comments?: Array<{ path: string; line: number; side?: 'RIGHT' | 'LEFT'; body: string }>; commitId?: string; title?: string; author?: string | null }): Promise<{ id: number | null; state: string | null; url: string | null }> =>
    api.post(`${prPath(repo, number)}/review`, { event, body, ...(extra?.comments?.length ? { comments: extra.comments } : {}), ...(extra?.commitId ? { commitId: extra.commitId, title: extra.title, author: extra.author } : {}) }).then(r => r.data),
  /** Merges now (pinned to the head commit shown), or turns auto-merge on or off, as the user. */
  merge: (repo: string, number: number, req: PrMergeRequest): Promise<PrMergeResult> =>
    api.post(`${prPath(repo, number)}/merge`, req).then(r => r.data),
  /** Re-runs the failed jobs of the head commit's failed Actions runs. */
  rerunFailed: (repo: string, number: number): Promise<PrRerunResult> =>
    api.post(`${prPath(repo, number)}/rerun-failed`).then(r => r.data),
  /** Requests (or re-requests) reviews; GitHub notifies each reviewer. */
  requestReviewers: (repo: string, number: number, users: string[], teams: string[]): Promise<{ users: string[]; teams: string[] }> =>
    api.post(`${prPath(repo, number)}/reviewers`, { users, teams }).then(r => r.data),
  /** Posts a conversation comment on the PR, as the user. */
  comment: (repo: string, number: number, body: string): Promise<{ url: string | null }> =>
    api.post(`${prPath(repo, number)}/comment`, { body }).then(r => r.data),
};

// PR receipts, behind pr-receipts-enabled: what
// the agent runs behind a PR cost, beside how it went. `cost` / `usd` are null unless the viewer authored the PR.
export type PrReceiptOutcome = 'clean' | 'helped' | 'fixed' | 'settling' | 'closed' | 'open' | 'unread';
export interface PrReceiptChat { workstreamId: string | null; projectId: string | null; name: string | null; kind: string; usd: number }
export interface PrReceipt {
  repo: string; number: number; state: string; mergedAt: string | null; closedAt: string | null; settled: boolean;
  outcome: PrReceiptOutcome; agent: boolean;
  cost: { usd: number; byModel: Array<{ model: string; usd: number; share: number }>; byKind: Record<string, number>; chats: PrReceiptChat[] } | null;
  /** The review and CI signals; null until termag has read them (an open PR's, or an old merge's it never did). */
  signals: {
    reviewRounds: number; bugbotFindings: number; botFindings: number; humanChangeRequests: number; humanCommits: number;
    /** The run ledger's reading (runLedger/outcomes.ts signalsOf): null when CI hadn't finished or wasn't read. */
    ciFirstPush: 'pass' | 'fail' | null; ciReruns: number;
  } | null;
  /** Later PRs that fixed, reverted or blamed it, known whether or not the signals were read. */
  links: { verifiedFix: boolean; blameCandidate: boolean };
  leavesOut: string[];
}
export interface PrReceiptSummary { agent: boolean; usd: number | null; outcome: PrReceiptOutcome }

export const prReceiptsApi = {
  /** One PR's receipt; 404 when the flag is off, termag hasn't read the PR, or it isn't the caller's. */
  get: (repo: string, number: number): Promise<PrReceipt> => api.get(`${prPath(repo, number)}/receipt`).then(r => r.data),
  /** Up to 100 PRs' summaries, by "owner/name#n" (lowercase); a PR termag hasn't read, or not the caller's, is left out. */
  summaries: (keys: readonly string[]): Promise<Record<string, PrReceiptSummary>> =>
    api.get('/api/prs/receipts', { params: { prs: keys.join(',') } }).then(r => r.data),
};

export type DecisionStatus = 'open' | 'approved' | 'overridden' | 'superseded' | 'moot' | 'escalated';
export type DecisionReversible = 'yes' | 'no' | 'costly';
export interface DecisionEntry {
  id: string;
  title: string;
  status: DecisionStatus;
  decidedBy: 'agent' | 'user' | 'person';
  decidedByModel?: string;
  reversible: DecisionReversible;
  affects: string;
  logged: string;
  context: string;
  options: string[];
  choice: string;
  ifOverridden: string;
  supersededBy?: string | null;
  revised?: string | null;
  note?: string | null;
}
export interface DecisionFile {
  pr: number;
  repo: string;
  branch: string;
  thread: string | null;
  space: string;
  path: string;
  etag: string | null;
  entries: DecisionEntry[];
  canVerdict?: boolean;
  threadProjectId?: string | null;
  threadWorkstream?: string | null;
  threadMessages?: number;
  lastReplyAt?: string | null;
}
export interface DecisionListEntry extends DecisionEntry { repo: string; number: number }
const decisionPrPath = (repo: string, number: number, suffix: string, projectId?: string) =>
  `${prPath(repo, number)}/${suffix}${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`;

export const decisionsApi = {
  get: (repo: string, number: number, projectId?: string): Promise<DecisionFile> =>
    api.get(decisionPrPath(repo, number, 'decisions', projectId)).then(r => r.data),
  project: (projectId: string): Promise<{ space: string; entries: DecisionListEntry[] }> =>
    api.get(`/api/decisions/project/${encodeURIComponent(projectId)}`).then(r => r.data),
  verdict: (repo: string, number: number, body: { id: string; status: DecisionStatus; etag: string | null }, projectId?: string): Promise<DecisionFile> =>
    api.post(decisionPrPath(repo, number, 'decisions/verdict', projectId), body).then(r => r.data),
};

// ── Daily briefing ──────────────────────────────────
// Mirrors backend/src/services/briefing/types.ts.

export type BriefingKind = 'question' | 'decision' | 'action' | 'blocked';

/** Version 2 (the backend reads older rows as this shape too). */
export interface BriefingContent {
  version: 2;
  headline: string;
  workedOn: Array<{ projectId: string | null; workstream: string | null; text: string; prs: string[] }>;
  leftOpen: Array<{
    /** What Done and Defer name; null when the item names no session or PR. */
    key: string | null;
    projectId: string | null;
    workstream: string | null;
    kind: BriefingKind;
    title: string;
    detail: string;
    evidence: 'transcript' | 'todo' | 'status' | 'pr' | 'git' | 'cloud' | 'pane';
    /** "owner/name#123". */
    pr: string | null;
  }>;
  workBetter: Array<{ key: string; projectId: string | null; workstream: string | null; text: string; why: string }>;
}

export interface BriefingCharts {
  days: Array<{ day: string; humanMs: number; agentMs: number; tokens: number }>;
  projects: Array<{ projectId: string; name: string; humanMs: number; agentMs: number }>;
}

export interface BriefingDismissal {
  key: string;
  kind: 'done' | 'defer';
  until: string;
  createdAt: string;
}

export interface LedgerTotals {
  agentMs: number;
  humanMs: number;
  tokens: number;
  sessionsTouched: number;
  switches: number;
  waitingNow: number;
  prsNeedingAttention: number;
  /**
   * Unread parts whose rows can reach an attention lane (backend routes/prs.ts `incomplete`): the
   * PR count is a floor. Absent from older backends and when none of those was unread.
   */
  prsIncomplete?: string[];
  keptCheckouts: number;
  offlineBoxes: number;
}

export type BriefingStatus = 'running' | 'done' | 'failed' | 'skipped';

export interface BriefingView {
  id: string;
  trigger: 'manual' | 'schedule' | 'slack';
  status: BriefingStatus;
  error: string | null;
  /** basis: how the window was chosen (backend services/briefing/window.ts); absent on older rows. */
  window: { since: string; until: string; tz: string; label: string; basis?: 'since_last' | 'first' | 'stale' | 'capped' | 'explicit' };
  boxName: string | null;
  content: BriefingContent | null;
  stats: LedgerTotals | null;
  /** Null on briefings written before the charts. */
  charts: BriefingCharts | null;
  projects: Record<string, { name: string; archived: boolean }>;
  createdAt: string;
  finishedAt: string | null;
}

export interface BriefingLatest {
  /** Newest done briefing. */
  latest: BriefingView | null;
  /** Newest row newer than `latest` that is running, failed or skipped. */
  pending: BriefingView | null;
  /** Done / Defer marks still running; absent from older backends. */
  dismissals?: BriefingDismissal[];
}

export interface BriefingSchedule {
  enabled: boolean;
  /** Local "HH:MM", 24-hour. */
  time: string;
  timezone: string | null;
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  slackDm: boolean;
}

// Automations (backend routes/automations.ts): a project
// whose prompt a fresh agent runs on a cron schedule, each run a workstream
// and one chat-runner turn. Writes answer 403 automations_disabled while the
// automations-enabled flag is off for the owner and box.
export interface AutomationRunView {
  id: string;
  automationId: string;
  trigger: 'schedule' | 'manual' | 'webhook' | string;
  scheduledFor: string;
  state: 'pending' | 'running' | 'done' | 'blocked' | 'needs_input' | 'failed' | 'skipped' | string;
  reason: string | null;
  reasonLabel: string | null;
  workstreamId: string | null;
  workstream: string | null;
  instanceId: string | null;
  executionProjectId?: string | null;
  chatSessionId: string | null;
  summary: string | null;
  branch: string | null;
  prUrl: string | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  commitsAhead: number | null;
  pushed: boolean | null;
  dirty: boolean | null;
  changesLabel: string | null;
  reportedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  retiredAt: string | null;
  createdAt: string;
  durationSec: number | null;
  /** Why the run's space step was skipped or failed (a refusal code or transfer error); null = synced or no space. Absent before the space-folder backend. */
  spaceSyncError?: string | null;
  /** Kept in its automation's project (Keep in project): keepRuns never retires it. */
  keptAt?: string | null;
}
/**
 * One of an automation's triggers: a
 * schedule, or an incoming webhook, whose URL here has its secret masked (the
 * owner reads the whole one with automationsApi.triggerUrl).
 */
export interface AutomationTriggerView {
  id: string;
  kind: 'schedule' | 'webhook' | string;
  spec: string;
  /** The trigger in words: `every 30 min (UTC)`, `incoming webhook`. */
  words: string;
  cron: string | null;
  timezone: string | null;
  nextRunAt: string | null;
  createdAt: string;
  url?: string | null;
  revokedAt?: string | null;
  settleSeconds?: number | null;
  lastEventAt?: string | null;
}
/** A webhook trigger's whole URL, secret included: in the answers to add, rotate and GET …/url only. */
export interface MintedHookUrl { triggerId: string; url: string; /** The server's note on a webhook that cannot start a run yet (an automation that does not wake its box). */ warning?: string }
/** One call an incoming webhook accepted, and what became of it (backend services/automations/events.ts). */
export interface AutomationEventView {
  id: string;
  triggerId: string | null;
  kind: string;
  receivedAt: string;
  state: 'queued' | 'started' | 'merged' | 'skipped' | string;
  reason: string | null;
  /** In words: "started run-… → done", "merged into …", "waiting (…)", "skipped: …". */
  outcome: string;
  /** `name` is the run's log name; `workstream` its conversation's, null once its worktree is gone. */
  run: { id: string; name: string; state: string; reason: string | null; workstream: string | null } | null;
  contentType: string | null;
  bytes: number;
  /** Later calls that repeated this one and started nothing; lastRepeatAt is when the last came. */
  repeats?: number;
  lastRepeatAt?: string | null;
  preview: string;
}
/** An automation's stored effort; null (or absent) = the provider's default. */
export type AutomationEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface AutomationView {
  id: string;
  projectId: string;
  projectName: string;
  instanceId: string | null;
  runBox?: string | null;
  repoUrl: string | null;
  defaultBranch: string | null;
  /** The first schedule trigger's cron and zone; null for an automation with no schedule (an incoming webhook only). */
  schedule: string | null;
  timezone: string | null;
  /** Every trigger, ORed, and them in words; absent from servers before triggers. */
  triggers?: AutomationTriggerView[];
  triggersLabel?: string;
  prompt: string;
  kind?: 'chat' | 't3';
  tier: 'full' | 'read' | string;
  enabled: boolean;
  prOnChange: boolean;
  wakeBox: boolean;
  maxRunMinutes: number;
  keepRuns: number;
  spaceName: string | null;
  notifySlack: boolean;
  /** Keyword and health alerts; absent from servers before them. */
  alertPrefix?: string | null;
  alertRegex?: string | null;
  /** dm (the owner's Slack DM), project (the project's channel) or a Slack channel id. */
  alertTarget?: string;
  healthAlerts?: boolean;
  /** The outbound webhook's host; set and removed with `termag automation edit --webhook`. */
  webhook?: { host: string } | null;
  /** The last alert send (Slack or the webhook) that failed, until one goes; absent from servers before it. */
  lastAlertError?: { error: string; at: string } | null;
  /** Each channel's last failed send, until a send on that channel goes; absent from servers before it (read lastAlertError). */
  lastAlertErrors?: { slack: { error: string; at: string } | null; webhook: { error: string; at: string } | null };
  // The fields below come with the provider and space-folder backends
  //  and are absent on a server without them: read
  // absent as Claude, its default model and effort, and the default folder.
  /** The user-facing provider id (frontend providers/registry.ts), e.g. 'claude'. */
  provider?: string;
  /** The chat provider the runs' agent row runs as, e.g. 'claude-chat'. */
  chatProvider?: string;
  model?: string | null;
  backend?: string | null;
  effort?: AutomationEffort | null;
  /** effort-choice-enabled for the owner and box: the page offers an Effort select (backend services/effortChoice.ts). */
  effortChoice?: boolean;
  /** automation-incoming-webhooks-enabled for the owner and box: the page offers Add and Rotate only while it is (backend services/automations/incomingWebhookFlag.ts). */
  incomingWebhooks?: boolean;
  /** The levels its model takes (none on Fireworks); absent from servers before the effort choice. */
  efforts?: AutomationEffort[];
  /** The folder of spaceName the automation lives in, fixed by the server (`.termag/automations/<id>`), no leading or trailing slash. */
  spaceFolder?: string | null;
  pausedReason: string | null;
  consecutiveFailures: number;
  /** Wakes of its box EC2 refused in a row, since when and the last error; null while its starts take (absent from older servers). */
  boxStartFailures?: { count: number; since: string | null; lastError: string | null } | null;
  /** The runs kept in its project (Keep in project), by workstream name. */
  keptRuns?: string[];
  /** Where it lives: the project it belongs to, or none, and which notes choice its space is. */
  userProjectId?: string | null;
  userProjectName?: string | null;
  notes?: 'project' | 'mine' | 'box' | 'space';
  nextRunAt: string | null;
  next: string[];
  lastRun: AutomationRunView | null;
  /** Whether the viewer sees its runs' conversations and webhook events: its owner and sharees do, a team project's other members don't (runs then lack the fields that lead to them). Absent from an older server. */
  runDetails?: boolean;
  createdAt: string;
  updatedAt: string;
  owner: boolean;
  archived: boolean;
}
export interface AutomationSettings {
  runBox?: string;
  schedule?: string; timezone?: string; prompt?: string; tier?: 'full' | 'read'; enabled?: boolean; prOnChange?: boolean;
  wakeBox?: boolean; notifySlack?: boolean; maxRunMinutes?: number; keepRuns?: number; spaceName?: string | null;
  alertPrefix?: string | null; alertRegex?: string | null; alertTarget?: string; healthAlerts?: boolean;
  // Sent only to a server that has them (automationsApi.options() is not null). No spaceFolder: the server fixes it.
  provider?: string; model?: string | null; effort?: AutomationEffort | null;
  /** With model: what the next run starts on (utils/automationModel.ts); null is Claude's default backend, whose model is a tier. */
  backend?: 'fireworks' | 'vercel' | 'codex' | null;
}
/** One provider an automation may run on, as GET /api/automations/options evaluates it for the viewer (and a box). */
export interface AutomationProviderOption {
  id: string;
  label: string;
  chatProvider: string;
  models: { id: string; label: string }[];
  efforts: AutomationEffort[];
  tiers: ('full' | 'read')[];
  available: boolean;
  /** Why it is not available, when it is not. */
  reason?: string;
}
export interface AutomationOptions {
  providers: AutomationProviderOption[];
  spaces: { name: string; role: string }[];
}
export interface SchedulePreview {
  normalised: string; timezone: string; next: string[]; minGapMinutes: number | null; tooFrequent: number | null; keepsBoxUpMinutesPerDay: number | null;
}
/** A repository an environment's definition lists: owner/name, and optionally the branch and checkout directory. */
export interface EnvironmentRepoView { repo: string; branch?: string; path?: string }
export interface EnvironmentPerson { id: string; email: string; name: string }
/** A pointer: a file in a repository, read from that branch (null: its default) when a box is made. */
export interface EnvironmentFileView { repo: string; branch: string | null; path: string }
/** The stored fields, which an environment's events hold before and after: an inline definition, or a pointer. */
export type EnvironmentFieldsView =
  | { name: string; kind: 'inline'; definition: Record<string, unknown> }
  | { name: string; kind: 'pointer'; file: EnvironmentFileView };
/** Personal: only its owner sees and uses it. Shared: everyone signed in, from a file on its repository's default branch. */
export type EnvironmentVisibility = 'personal' | 'shared';
export type EnvironmentView = EnvironmentFieldsView & {
  id: string;
  visibility: EnvironmentVisibility;
  /** Its creator, who alone switches it between personal and shared. */
  owner: EnvironmentPerson | null;
  createdAt: string;
  updatedAt: string;
  createdBy: EnvironmentPerson | null;
  updatedBy: EnvironmentPerson | null;
};
export interface EnvironmentEventView {
  id: string;
  at: string;
  action: 'environment.create' | 'environment.update' | 'environment.delete' | 'environment.visibility';
  actor: EnvironmentPerson | null;
  environmentId: string;
  environmentName: string | null;
  /** The stored fields, with who it was for (absent from an event written before an environment had one). */
  before: EnvironmentSnapshotView | null;
  after: EnvironmentSnapshotView | null;
}
export type EnvironmentSnapshotView = EnvironmentFieldsView & { visibility?: EnvironmentVisibility; ownerUserId?: string | null };
/** What an environment resolves to now: its repositories, its resources, and what of it was left out. */
export interface EnvironmentResolvedView { repos: EnvironmentRepoView[]; size: unknown; warnings: string[] }
/** An environment's pool (backend services/envPool.ts envPoolView): null when it has none. */
export interface EnvironmentPoolView {
  target: number;
  ready: number;
  preparing: number;
  preparedAt: string | null;
  preparedCommit: Record<string, string> | null;
  lastFailure: { at: string; log: string } | null;
  /** The newest ready box's on-warm run (the deploy/on-warm.d scripts), run during its prepare. */
  onWarm?: { state: string; seconds: number | null; log: string | null } | null;
  nextRefreshAt: string | null;
}
/** What a create or edit sends: an inline definition (JSON or its text), or a pointer (an empty path is `.termag/environment.json`). */
export type EnvironmentInput =
  | { name: string; kind: 'inline'; definition: unknown }
  | { name: string; kind: 'pointer'; file: { repo: string; branch?: string; path?: string } };

/**
 * Environments (backend routes/environments.ts): the caller's personal ones (theirs alone), then the shared ones
 * (anyone's to use, an admin's to change); only an admin makes one shared or a shared one personal.
 */
export const environmentsApi = {
  list: (): Promise<EnvironmentView[]> => api.get('/api/environments').then(r => r.data.environments),
  get: (id: string): Promise<EnvironmentView> => api.get(`/api/environments/${encodeURIComponent(id)}`).then(r => r.data.environment),
  /** What it resolves to for this user: a pointer's file read from GitHub now. */
  resolved: (id: string): Promise<EnvironmentResolvedView> => api.get(`/api/environments/${encodeURIComponent(id)}/resolved`).then(r => r.data),
  /** Its environment pool: stopped boxes with its setup already run; null when it has none. */
  pool: (id: string): Promise<EnvironmentPoolView | null> => api.get(`/api/environments/${encodeURIComponent(id)}/pool`).then(r => r.data.pool ?? null),
  /** The audit log: every environment's changes, newest first, or one environment's. */
  events: (environmentId?: string | null): Promise<EnvironmentEventView[]> =>
    api.get('/api/environments/events', { params: environmentId ? { environment: environmentId } : {} }).then(r => r.data.events),
  /** What a save would refuse in an inline definition (JSON, the schema, its repos), nothing stored. */
  validate: (definition: unknown): Promise<string[]> => api.post('/api/environments/validate', { definition }).then(r => r.data.errors),
  /** Personal unless `visibility` is shared, which a 400 environment_not_shareable refuses for anything but a file on its repository's default branch. */
  create: (input: EnvironmentInput, visibility: EnvironmentVisibility = 'personal'): Promise<EnvironmentView> =>
    api.post('/api/environments', { ...input, visibility }).then(r => r.data.environment),
  /** The owner's switch; sharing answers 400 environment_not_shareable, with the rule, when it can't be shared. */
  setVisibility: (id: string, visibility: EnvironmentVisibility, updatedAt?: string): Promise<EnvironmentView> =>
    api.post(`/api/environments/${encodeURIComponent(id)}/visibility`, { visibility, ...(updatedAt ? { updatedAt } : {}) }).then(r => r.data.environment),
  /** updatedAt: the version the edit was made from; a newer one answers 409 environment_changed. */
  update: (id: string, input: EnvironmentInput, updatedAt?: string): Promise<EnvironmentView> =>
    api.put(`/api/environments/${encodeURIComponent(id)}`, { ...input, ...(updatedAt ? { updatedAt } : {}) }).then(r => r.data.environment),
  remove: (id: string, updatedAt?: string): Promise<void> =>
    api.delete(`/api/environments/${encodeURIComponent(id)}`, { data: updatedAt ? { updatedAt } : {} }).then(() => undefined),
};

export const automationsApi = {
  list: (): Promise<AutomationView[]> => api.get('/api/automations').then(r => r.data),
  /**
   * The providers, models, efforts and spaces an automation may use. Null on
   * a server without the endpoint (it answers 404 there, as an unknown
   * automation id): the caller offers Claude only.
   */
  options: (instanceId?: string): Promise<AutomationOptions | null> =>
    api.get('/api/automations/options', { params: instanceId ? { instanceId } : {} })
      .then(r => r.data as AutomationOptions)
      .catch(err => {
        if ((err as { response?: { status?: number } })?.response?.status === 404) return null;
        throw err;
      }),
  get: (id: string): Promise<AutomationView & { runs: AutomationRunView[] }> => api.get(`/api/automations/${encodeURIComponent(id)}`).then(r => r.data),
  create: (data: AutomationSettings & { name: string; instanceId: string; repoUrl?: string | null; defaultBranch?: string | null; replaySessionId?: string | null; claudeModel?: 'opus' | 'sonnet' | 'haiku' | null; backend?: 'fireworks' | 'vercel' | 'codex' | null; model?: string }):
    Promise<{ project: Project; automation: AutomationView; next: string[] }> => api.post('/api/automations', data).then(r => r.data),
  preview: (data: { schedule: string; timezone: string; wakeBox?: boolean; maxRunMinutes?: number }): Promise<SchedulePreview> =>
    api.post('/api/automations/preview', data).then(r => r.data),
  update: (id: string, data: AutomationSettings): Promise<AutomationView> => api.patch(`/api/automations/${encodeURIComponent(id)}`, data).then(r => r.data),
  runNow: (id: string): Promise<{ run: AutomationRunView | null; decision: { kind: string; reason?: string } }> => api.post(`/api/automations/${encodeURIComponent(id)}/run`).then(r => r.data),
  stopRun: (id: string, runId: string): Promise<{ ok: boolean }> => api.post(`/api/automations/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/stop`).then(r => r.data),
  /** runId: the run's id, or its workstream's. */
  retireRun: (id: string, runId: string): Promise<{ ok: boolean }> => api.post(`/api/automations/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/retire`).then(r => r.data),
  /** Keep a run in its automation's project, or stop (under automations-rework-enabled). */
  keepRun: (id: string, runId: string, kept: boolean): Promise<{ ok: boolean; kept: boolean }> => api.post(`/api/automations/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/keep`, { kept }).then(r => r.data),
  memory: (id: string): Promise<{ path: string; content: string | null }> => api.get(`/api/automations/${encodeURIComponent(id)}/memory`).then(r => r.data),
  remove: (id: string): Promise<unknown> => api.delete(`/api/automations/${encodeURIComponent(id)}`).then(r => r.data),
  /** A new incoming webhook; the answer is the only place its URL is whole, apart from triggerUrl. */
  addWebhook: (id: string, settle?: string): Promise<MintedHookUrl> =>
    api.post(`/api/automations/${encodeURIComponent(id)}/triggers`, { kind: 'webhook', ...(settle ? { settle } : {}) }).then(r => r.data),
  rotateTrigger: (id: string, triggerId: string): Promise<MintedHookUrl> =>
    api.post(`/api/automations/${encodeURIComponent(id)}/triggers/${encodeURIComponent(triggerId)}/rotate`).then(r => r.data),
  revokeTrigger: (id: string, triggerId: string): Promise<unknown> =>
    api.post(`/api/automations/${encodeURIComponent(id)}/triggers/${encodeURIComponent(triggerId)}/revoke`).then(r => r.data),
  triggerUrl: (id: string, triggerId: string): Promise<MintedHookUrl> =>
    api.get(`/api/automations/${encodeURIComponent(id)}/triggers/${encodeURIComponent(triggerId)}/url`).then(r => r.data),
  removeTrigger: (id: string, triggerId: string): Promise<unknown> =>
    api.delete(`/api/automations/${encodeURIComponent(id)}/triggers/${encodeURIComponent(triggerId)}`).then(r => r.data),
  events: (id: string): Promise<{ events: AutomationEventView[]; webhookRunsPerHour: number }> =>
    api.get(`/api/automations/${encodeURIComponent(id)}/events?poll=1`).then(r => r.data),
};

export const briefingsApi = {
  latest: (): Promise<BriefingLatest> => api.get('/api/briefings/latest').then(r => r.data),
  list: (limit = 20): Promise<{ briefings: BriefingView[] }> =>
    api.get('/api/briefings', { params: { limit } }).then(r => r.data),
  run: (tz: string): Promise<BriefingView> => api.post('/api/briefings/run', { tz }).then(r => r.data),
  schedule: (): Promise<BriefingSchedule> => api.get('/api/briefings/schedule').then(r => r.data),
  saveSchedule: (s: BriefingSchedule): Promise<BriefingSchedule> =>
    api.put('/api/briefings/schedule', s).then(r => r.data),
  dismiss: (key: string, action: 'done' | 'defer'): Promise<BriefingDismissal> =>
    api.put('/api/briefings/dismissals', { key, action }).then(r => r.data),
  restore: (key: string): Promise<void> => api.delete('/api/briefings/dismissals', { params: { key } }).then(() => undefined),
};

// Spaces: shared file stores across boxes (backend routes/spaces.ts).
// Bytes never pass through here: these return presigned S3
// URLs that the browser uses directly.
export interface SpaceView {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  usedBytes: number;
  quotaBytes: number;
  role?: 'owner' | 'editor' | 'viewer';
  readOnly?: boolean;
  /** People in the space, invites not counted; in the list (GET /api/spaces) only. */
  memberCount?: number;
}
/** files/copy-to's dry run: the files it would copy (and their bytes), how many are already there (null: too many there to count), and the memory it leaves. */
export interface SpaceCopyPlan { files: number; bytes: number; existing: number | null; memory: number }
/** sessions/move-to's dry run: the project's sessions it moves, those that stay and why, and what its memory copy would do. */
export interface SessionMovePlan {
  sessions: number;
  stay: { otherProjects: number; automationRuns: number; otherPeople: number };
  /** `notLoaded`: a prompt kept beside Project files' own, as a memory, over the 8 KiB a memory loads. */
  /** `pushedOut`: Project files' own memories that stop loading once the copies land; `skipped`: what a run would leave out. */
  memory: { files: number; copy: number; keptBoth: number; same: number; notLoaded?: number; pushedOut?: number; skipped?: Array<{ path: string; reason: string }> };
}
/** What sessions/move-to did: the sessions moved, and the memory copied, kept beside Project files' own, or already there. */
export interface SessionMoveResult {
  moved: number;
  memory: { copied: number; keptBoth: number; same: number; notLoaded?: number; skipped: Array<{ path: string; reason: 'exists' | 'changed' | 'too_large' | 'gone' }> };
}
/** One page of files/copy-to: never a replace, never the source touched. */
export interface SpaceCopyPage {
  copied: number;
  skipped: Array<{ path: string; reason: 'exists' | 'changed' | 'too_large' | 'gone' | 'decision' }>;
  total: number;
  done: boolean;
  after: string | null;
}
export interface SpaceTreeDir { name: string; path: string }
export interface SpaceTreeFile { name: string; path: string; size: number; modifiedAt: string | null; etag?: string; shared?: boolean }
export interface SpaceTree { prefix: string; dirs: SpaceTreeDir[]; files: SpaceTreeFile[]; nextCursor: string | null }
/** What a write says it read: the version (`ifMatch`, an ETag), that the file is new, or nothing (it overwrites). */
export type SpaceWriteCondition = { ifMatch: string } | { ifNoneMatch: '*' } | null;
export interface SpaceMember { userId: string; email: string; displayName: string; role: 'owner' | 'editor' | 'viewer'; addedAt: string }
export interface SpaceInvite { id: string; email: string; role: 'owner' | 'editor' | 'viewer'; addedAt: string }
export interface SpaceBoxGrant {
  id: string;
  name: string;
  kind: string;
  status: string;
  ownerEmail: string | null;
  mine: boolean;
  /** Boxes that reach the space through this one. */
  children: Array<{ id: string; name: string; via: string }>;
}
export interface SpaceEvent {
  id: string;
  at: string;
  action: string;
  path: string | null;
  bytes: number | null;
  actorUserId: string | null;
  actorInstanceId: string | null;
  via: string | null;
  /** Where the action came from: 'slack', or null (the web UI, the CLI, a box; every event before spaces in Slack). */
  surface: string | null;
  /** The member the actor (a space's Slack runner) acted for, or null. */
  onBehalfOfUserId: string | null;
  note?: string;
}
export interface SpaceSignedUrl { url: string; expiresAt: string; size: number; contentType: string | null }
/** How the file view shows a file (backend spacePaths.viewResponseHeaders). */
export type SpaceViewRender = 'frame' | 'markdown' | 'html' | 'svg';
/** A file's sharing with anyone signed in to termag (backend services/spaces/sharedFiles.ts). */
export type SpaceFileShare =
  | { shared: false }
  | { shared: true; sharedAt: string; sharedBy: { displayName: string; email: string } | null };
export interface SpaceViewUrl extends SpaceSignedUrl {
  view: { contentType: string; render: SpaceViewRender } | null;
  /** `canShare`: the Share button may change it (an editor or owner in the browser). */
  share?: SpaceFileShare & { canShare: boolean };
}
/** A file's current version (GET /:space/files/head). */
export interface SpaceFileHead { path: string; size: number; modifiedAt: string | null; etag: string | null }
export type SpaceUploadStart =
  | { kind: 'single'; path: string; method: 'PUT'; url: string; headers: Record<string, string>; expiresAt: string }
  | { kind: 'multipart'; path: string; uploadId: string; partBytes: number; partCount: number };

const sp = (space: string) => `/api/spaces/${encodeURIComponent(space)}`;

// ---- A space's Slack channels (backend routes/spaceSlack.ts) ----

export interface SpaceSlackPerson { userId: string; email: string | null }
export interface SpaceSlackChannel {
  channelId: string; name: string; private: boolean; createdByTermag: boolean;
  linkedBy: SpaceSlackPerson; linkedVia: string; linkedAt: string; paused: boolean;
}
export interface SpaceSlackStatus {
  space: string;
  enabled: boolean;
  status: 'active' | 'paused' | 'suspended' | null;
  runner: SpaceSlackPerson | null;
  box: { kind: 'existing'; id: string; name: string } | { kind: 'new'; size: string } | null;
  pendingRunner: SpaceSlackPerson | null;
  caps: { channelsPerSpace: number; allowPrivate: boolean };
  channels: SpaceSlackChannel[];
  you: { owner: boolean; runner: boolean };
  /** 'fake': the staging fake workspace answers (SPACE_SLACK_FAKE_WORKSPACE). */
  slack: 'slack' | 'fake' | 'none';
}
export interface SlackPickerChannel {
  id: string; name: string; private: boolean; termagIn: boolean; members: number | null;
  linkedTo?: string | null;
  disabled?: 'channel_linked' | 'channel_workstream' | 'channel_ext_shared' | 'not_in_channel' | 'actor_not_in_slack';
}
export interface SpaceSlackPreview {
  bystanders: number | null; needsInvite: boolean; firstLink: boolean; channelName: string | null; isPrivate: boolean;
  /** The channel is linked to this space already: nothing to link. */
  alreadyLinked?: boolean;
}
export type SpaceSlackTarget = { channelId: string } | { create: { name: string; private: boolean; inviteMembers: boolean } };
export type SpaceSlackBox = { existing: string } | { new: { size: 'small' } };

export const spaceSlackApi = {
  status: (space: string): Promise<SpaceSlackStatus> => api.get(`${sp(space)}/slack`).then(r => r.data),
  channels: (query: string, cursor?: string): Promise<{ channels: SlackPickerChannel[]; nextCursor: string | null }> =>
    api.get('/api/spaces/slack/channels', { params: { query, ...(cursor ? { cursor } : {}) } }).then(r => r.data),
  preview: (space: string, target: SpaceSlackTarget): Promise<SpaceSlackPreview> =>
    api.post(`${sp(space)}/slack/channels/preview`, target).then(r => r.data),
  link: (space: string, target: SpaceSlackTarget, box?: SpaceSlackBox): Promise<{ channel: SpaceSlackChannel; already: boolean; failedInvites: Array<{ id: string; error: string }> }> =>
    api.post(`${sp(space)}/slack/channels`, { ...target, ...(box ? { runner: { box } } : {}) }).then(r => r.data),
  unlinkPreview: (space: string, channelId: string): Promise<{ channel: SpaceSlackChannel; threads: number | null; canArchive: boolean }> =>
    api.get(`${sp(space)}/slack/channels/${encodeURIComponent(channelId)}`).then(r => r.data),
  unlink: (space: string, channelId: string, archive = false): Promise<{ unlinked: string; name: string; archived: boolean }> =>
    api.delete(`${sp(space)}/slack/channels/${encodeURIComponent(channelId)}`, { params: archive ? { archive: 'true' } : {} }).then(r => r.data),
  pause: (space: string): Promise<SpaceSlackStatus> => api.post(`${sp(space)}/slack/pause`).then(r => r.data),
  resume: (space: string): Promise<SpaceSlackStatus> => api.post(`${sp(space)}/slack/resume`).then(r => r.data),
};

export const spacesApi = {
  list: (): Promise<{ spaces: SpaceView[] }> => api.get('/api/spaces').then(r => r.data),
  create: (name: string, description?: string): Promise<{ space: SpaceView }> =>
    api.post('/api/spaces', { name, description }).then(r => r.data),
  update: (space: string, patch: { name?: string; description?: string | null }): Promise<{ space: SpaceView }> =>
    api.patch(sp(space), patch).then(r => r.data),
  remove: (space: string): Promise<{ ok: true }> => api.delete(sp(space)).then(r => r.data),
  /** One space, as the caller may see it; 404 when they can't (and for no such space). */
  get: (space: string): Promise<{ space: SpaceView }> => api.get(sp(space)).then(r => r.data),

  /** `managedBy`: a team project's Project files, whose members are the project's (changes answer 409 managed_by_project). */
  members: (space: string): Promise<{ members: SpaceMember[]; invites: SpaceInvite[]; managedBy?: { projectId: string; name: string } | null }> =>
    api.get(`${sp(space)}/members`).then(r => r.data),
  addMember: (space: string, email: string, role: string): Promise<{ member?: SpaceMember; invite?: SpaceInvite }> =>
    api.post(`${sp(space)}/members`, { email, role }).then(r => r.data),
  setRole: (space: string, userId: string, role: string): Promise<{ ok: true }> =>
    api.patch(`${sp(space)}/members/${encodeURIComponent(userId)}`, { role }).then(r => r.data),
  removeMember: (space: string, userId: string): Promise<{ ok: true; removedBoxes: number }> =>
    api.delete(`${sp(space)}/members/${encodeURIComponent(userId)}`).then(r => r.data),
  removeInvite: (space: string, inviteId: string): Promise<{ ok: true }> =>
    api.delete(`${sp(space)}/invites/${encodeURIComponent(inviteId)}`).then(r => r.data),

  /** `listed`: terminated boxes whose projects stay listed in the space. */
  boxes: (space: string): Promise<{ boxes: SpaceBoxGrant[]; listed?: Array<{ id: string }> }> => api.get(`${sp(space)}/boxes`).then(r => r.data),
  addBox: (space: string, box: string): Promise<{ box: { id: string; name: string } }> =>
    api.post(`${sp(space)}/boxes`, { box }).then(r => r.data),
  removeBox: (space: string, instanceId: string): Promise<{ ok: true }> =>
    api.delete(`${sp(space)}/boxes/${encodeURIComponent(instanceId)}`).then(r => r.data),

  tree: (space: string, prefix: string, cursor?: string | null, recursive = false): Promise<SpaceTree> =>
    api.get(`${sp(space)}/tree`, { params: { prefix, ...(cursor ? { cursor } : {}), ...(recursive ? { recursive: '1' } : {}) } }).then(r => r.data),
  download: (space: string, path: string, inline = false): Promise<SpaceSignedUrl> =>
    api.post(`${sp(space)}/files/download`, { path, inline }).then(r => r.data),
  /** A 30-minute URL for the file viewer's iframe; `view` is null when the browser has no viewer for the type. */
  view: (space: string, path: string): Promise<SpaceViewUrl> =>
    api.post(`${sp(space)}/files/download`, { path, view: true }).then(r => r.data),
  /** `condition`: the version this page shows (`ifMatch`), or that the file must be new; a newer one answers 412 `changed`. */
  startUpload: (space: string, path: string, size: number, contentType: string, condition: SpaceWriteCondition = null): Promise<SpaceUploadStart> =>
    api.post(`${sp(space)}/files/upload`, { path, size, contentType, ...(condition ?? {}) }).then(r => r.data),
  /** `etag`: what the PUT answered, so the orchestrator finds this write among the versions when it checks `condition` again. */
  uploaded: (space: string, path: string, condition: SpaceWriteCondition = null, etag: string | null = null): Promise<{ ok: true; size: number; etag?: string }> =>
    api.post(`${sp(space)}/files/uploaded`, { path, ...(condition ?? {}), ...(etag ? { etag } : {}) }).then(r => r.data),
  partUrls: (space: string, uploadId: string, path: string, size: number, partNumbers: number[]): Promise<{ parts: Array<{ partNumber: number; url: string }> }> =>
    api.post(`${sp(space)}/uploads/${encodeURIComponent(uploadId)}/parts`, { path, size, partNumbers }).then(r => r.data),
  completeUpload: (space: string, uploadId: string, path: string, parts: Array<{ partNumber: number; etag: string }>, condition: SpaceWriteCondition = null): Promise<{ ok: true; size: number }> =>
    api.post(`${sp(space)}/uploads/${encodeURIComponent(uploadId)}/complete`, { path, parts, ...(condition ?? {}) }).then(r => r.data),
  abortUpload: (space: string, uploadId: string, path: string): Promise<{ ok: true }> =>
    api.delete(`${sp(space)}/uploads/${encodeURIComponent(uploadId)}`, { params: { path } }).then(r => r.data),
  move: (space: string, from: string, to: string): Promise<{ ok: boolean; moved: number; failed: string[] }> =>
    api.post(`${sp(space)}/files/move`, { from, to }).then(r => r.data),
  /**
   * Move one file to another space (Move to My files / Move to Project files),
   * at the same path unless `toPath`. Editor on both. 409
   * `exists` (with the target's `space` and `path`) when the target has it: ask, then send `force: true`; 412
   * `changed` when `ifMatch` is stale; 404 without a role in either; 400 `memory_path` for a space's `.termag/`.
   * Its share link on the old path goes.
   */
  moveTo: (space: string, body: { path: string; toSpace: string; toPath?: string; ifMatch?: string; force?: boolean }): Promise<{ ok: boolean; moved: number; to: { space: string; path: string } }> =>
    api.post(`${sp(space)}/files/move-to`, body).then(r => r.data),
  /** What copying this space's files into `toSpace` would do (POST /:space/files/copy-to, dryRun). */
  copyPlan: (space: string, toSpace: string): Promise<SpaceCopyPlan> =>
    api.post(`${sp(space)}/files/copy-to`, { toSpace, dryRun: true }).then(r => r.data),
  /** One page of that copy, after `after` (null to start); send the answer's `after` back until `done`. */
  copyTo: (space: string, toSpace: string, after: string | null): Promise<SpaceCopyPage> =>
    api.post(`${sp(space)}/files/copy-to`, { toSpace, ...(after !== null ? { after } : {}) }).then(r => r.data),
  /** What moving `userProject`'s sessions in this space to `toSpace`, with the space's memory, would do (POST /:space/sessions/move-to, dryRun). */
  sessionMovePlan: (space: string, toSpace: string, userProject: string): Promise<SessionMovePlan> =>
    api.post(`${sp(space)}/sessions/move-to`, { toSpace, userProject, dryRun: true }).then(r => r.data),
  /** That move: only into the project's Project files; a re-run moves and copies nothing twice. */
  moveSessions: (space: string, toSpace: string, userProject: string): Promise<SessionMoveResult> =>
    api.post(`${sp(space)}/sessions/move-to`, { toSpace, userProject }).then(r => r.data),
  removeFiles: (space: string, path: string, recursive = false): Promise<{ ok: boolean; deleted: number; failed: string[] }> =>
    api.delete(`${sp(space)}/files`, { params: { path, ...(recursive ? { recursive: '1' } : {}) } }).then(r => r.data),
  /** The file's version; null (a 304) while it is still `etag`. A removed file rejects with 404 `file_not_found`. */
  fileHead: (space: string, path: string, etag: string | null): Promise<SpaceFileHead | null> =>
    api.get(`${sp(space)}/files/head`, {
      params: { path }, headers: etag ? { 'If-None-Match': etag } : {}, validateStatus: s => s === 200 || s === 304,
    }).then(r => (r.status === 304 ? null : r.data)),

  events: (space: string, limit = 100): Promise<{ events: SpaceEvent[] }> =>
    api.get(`${sp(space)}/events`, { params: { limit } }).then(r => r.data),

  share: (space: string, path: string): Promise<SpaceFileShare> =>
    api.put(`${sp(space)}/files/share`, { path }).then(r => r.data),
  unshare: (space: string, path: string): Promise<SpaceFileShare> =>
    api.delete(`${sp(space)}/files/share`, { params: { path } }).then(r => r.data),
  /** A shared file's view for someone who isn't a member of its space; 404 when it isn't shared with them. */
  sharedView: (space: string, path: string): Promise<SpaceViewUrl> =>
    api.post('/api/shared-files/view', { space, path }).then(r => r.data),
};

/** A page comment's author: `box` names the box whose agent wrote it, with its owner's role. */
export interface PageCommentAuthor { userId: string; name: string; box?: string }
export interface PageCommentView { id: string; author: PageCommentAuthor; body: string; createdAt: string; canRemove: boolean }
/** A thread on a page (backend services/pageComments/pageComments.ts ThreadView); the anchor is the frame protocol's. */
export interface PageThreadView extends PageCommentView {
  path: string;
  anchor: import('../pageComments/frameProtocol').PageAnchor | null;
  resolved: { at: string; by: PageCommentAuthor } | null;
  /** Sent to an agent session (page-comments-send-enabled): the sender alone sees which session and the batch. */
  sent?: PageThreadSent | null;
  replies: PageCommentView[];
}
export interface PageThreadSent {
  at: string;
  by: PageCommentAuthor;
  to: { name: string; projectId?: string; workstream?: string };
  state: 'working' | 'replied' | 'done';
  batch?: string;
}
/** `canSend`: the person may send this page's threads to an agent (an editor or owner, page-comments-send-enabled on). */
export interface PageCommentsList { threads: PageThreadView[]; canComment: boolean; canModerate: boolean; canSend?: boolean; writerBox?: string | null }
/** Where a send goes: one of the person's agent sessions, and the name their composer gives it. */
export interface PageCommentSendTo { projectId: string; workstream: string; name: string }

/** An inbox item's writer (backend services/commentNotifications/inboxView.ts): a person, or a box's agent. */
export interface InboxActor {
  userId: string;
  name: string;
  /** Set for an agent: whether it's the viewer's own, and its box's name. */
  agent?: { mine: boolean; box: string | null };
}

/** One inbox item: one thread, however many comments came in it since it was read. */
export interface InboxItem {
  id: string;
  /** `reply` (in a thread you're in) or `new-thread` (on a page in a space you own). */
  reason: string;
  unread: boolean;
  count: number;
  at: string;
  actors: InboxActor[];
  space: string;
  path: string;
  thread: string;
  startedBy: InboxActor;
  yourThread: boolean;
  resolved: boolean;
  quote: string | null;
  body: string;
  bodyBy: InboxActor | null;
}

export interface InboxList {
  unread: number;
  /** The Inbox switch: off, the bell counts nothing. */
  inbox: boolean;
  items: InboxItem[];
}

/** The inbox behind the bell, behind comment-notifications-enabled. */
export const notificationsApi = {
  list: (): Promise<InboxList> => api.get('/api/notifications').then(r => r.data),
  read: (id: string): Promise<{ unread: number }> => api.post(`/api/notifications/${encodeURIComponent(id)}/read`).then(r => r.data),
  /** Every item read, or only one page's. */
  readAll: (page?: { space: string; path: string }): Promise<{ marked: number; unread: number }> =>
    api.post('/api/notifications/read', page ?? {}).then(r => r.data),
  saveSettings: (s: { inbox: boolean }): Promise<{ settings: { inbox: boolean } }> => api.patch('/api/notifications/settings', s).then(r => r.data),
};

/** Comments pinned to parts of a space's HTML pages, behind page-comments-enabled. */
export const pageCommentsApi = {
  list: (space: string, path: string): Promise<PageCommentsList> =>
    api.get(`${sp(space)}/comments`, { params: { path } }).then(r => r.data),
  add: (space: string, path: string, anchor: unknown, body: string): Promise<{ thread: PageThreadView }> =>
    api.post(`${sp(space)}/comments`, { path, anchor, body }).then(r => r.data),
  reply: (space: string, id: string, body: string): Promise<{ thread: PageThreadView }> =>
    api.post(`${sp(space)}/comments/${encodeURIComponent(id)}/replies`, { body }).then(r => r.data),
  resolve: (space: string, id: string): Promise<{ thread: PageThreadView }> =>
    api.post(`${sp(space)}/comments/${encodeURIComponent(id)}/resolve`).then(r => r.data),
  reopen: (space: string, id: string): Promise<{ thread: PageThreadView }> =>
    api.post(`${sp(space)}/comments/${encodeURIComponent(id)}/reopen`).then(r => r.data),
  remove: (space: string, id: string): Promise<{ ok: true; removed: number }> =>
    api.delete(`${sp(space)}/comments/${encodeURIComponent(id)}`).then(r => r.data),
  /** Marks the open threads among `threads` sent to `to`. */
  send: (space: string, path: string, threads: string[], to: PageCommentSendTo, headings: Record<string, string>, lines?: Record<string, string>, kinds?: Record<string, string>): Promise<{ batch: string; threads: PageThreadView[]; skipped: string[]; message: string }> =>
    api.post(`${sp(space)}/comments/send`, {
      path, threads, to, headings,
      ...(lines && Object.keys(lines).length ? { lines } : {}),
      ...(kinds && Object.keys(kinds).length ? { kinds } : {}),
    }).then(r => r.data),
  /** A send the session didn't take: its threads are unsent again. */
  unsend: (space: string, batch: string): Promise<{ threads: PageThreadView[] }> =>
    api.post(`${sp(space)}/comments/unsend`, { batch }).then(r => r.data),
};

/**
 * Settings › Usage's breakdown card (T10): the person's own ledger spend by model,
 * backend, or project → workstream → asks, per UTC day. No `days` is the UTC month to date. 404
 * usage_spend_disabled while usage-spend-enabled is off. `compare` adds every node's figure on
 * each cheaper model the person's picker offers (`alt`, keyed by the answer's `compare` models): an estimate.
 */
export const usageSpendBreakdownApi = {
  get: <B extends 'model' | 'backend' | 'project'>(by: B, days?: number, compare = false): Promise<B extends 'model' ? ModelBreakdown : B extends 'backend' ? BackendBreakdown : ProjectBreakdown> =>
    api.get('/api/usage/spend/breakdown', { params: { by, ...(days ? { days } : {}), ...(compare ? { compare: '1' } : {}) } }).then(r => r.data),
};

export type DemoVoiceStatus = 'not_enrolled' | 'ready' | 'unavailable' | 'busy';
export type DemoVoiceLanguage = string;
export type DemoVoiceProfileStatus = { status: DemoVoiceStatus; technicalReadings?: boolean; readings?: DemoVoiceReading[]; source?: string };
export type DemoVoiceReading = { title: string; opening: string; text: string };
const demoVoicePath = '/api/me/demo-voice';
const selectedVoicePath = (path: string, language?: DemoVoiceLanguage) => language
  ? `${demoVoicePath}/profiles/${language}${path.slice(demoVoicePath.length)}` : path;

export type DemoVoiceProgress = {
  phase: 'waiting' | 'preparing' | 'generating' | 'rendering' | 'retrying';
  elapsedSeconds: number;
};

const demoVoiceJobsPath = `${demoVoicePath}/preview/jobs`;
const guidedVoiceJobsPath = `${demoVoicePath}/guided/jobs`;

async function waitForVoicePreview(signal: AbortSignal) {
  await new Promise<void>(resolve => window.setTimeout(resolve, 1000));
  signal.throwIfAborted();
}

async function retryVoicePreview<T>(signal: AbortSignal, request: () => Promise<T>, retryNetwork: boolean): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await request();
    } catch (error) {
      if (signal.aborted || isEdgeSignedOutError(error) || !axios.isAxiosError(error)) throw error;
      const response = error.response;
      const retryable = response ? response.status === 503 && response.headers?.['retry-after'] === '1' : retryNetwork;
      if (!retryable || retries === 3) throw error;
      await waitForVoicePreview(signal);
    }
  }
}

async function collectVoicePreview(path: string, id: string, signal: AbortSignal, update: (progress: DemoVoiceProgress) => void, language?: DemoVoiceLanguage): Promise<Blob> {
  for (;;) {
    const response = await retryVoicePreview(signal,
      () => api.get<Blob>(selectedVoicePath(`${path}/${id}`, language), { signal, timeout: 8000, responseType: 'blob' }), true,
    );
    if (response.status !== 202) return response.data;
    update(JSON.parse(await response.data.text()) as DemoVoiceProgress);
    await waitForVoicePreview(signal);
  }
}

export const demoVoiceApi = {
  temperature: async (signal: AbortSignal) => {
    try {
      const { data } = await api.get<{ temperature?: number }>(`${demoVoicePath}/temperature`, { signal });
      return typeof data?.temperature === 'number' && Number.isFinite(data.temperature) ? data.temperature : undefined;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) return undefined;
      throw error;
    }
  },
  saveTemperature: (temperature: number, signal: AbortSignal) =>
    api.put(`${demoVoicePath}/temperature`, { temperature }, { signal }),
  languages: async (signal: AbortSignal): Promise<Record<string, string>> => {
    const { data } = await api.get(`${demoVoicePath}/languages`, { signal });
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    return Object.fromEntries(Object.entries(data).filter(([code, name]) => /^([a-z]{2,3}|qwen-[a-z0-9-]{1,80})$/.test(code) && code !== 'auto' && typeof name === 'string')) as Record<string, string>;
  },
  status: async (signal: AbortSignal, language?: DemoVoiceLanguage): Promise<DemoVoiceProfileStatus> => {
    try {
      const { data, headers } = await api.get<{ status?: unknown; technicalReadings?: unknown; readings?: unknown; source?: unknown } | string | null>(selectedVoicePath(demoVoicePath, language), { signal });
      // Builds without the voice router may serve the SPA instead of a profile.
      if (typeof data === 'string' && /^text\/html(?:\s*;|$)/i.test(String(headers['content-type']))) {
        return { status: 'unavailable' };
      }
      const status = typeof data === 'object' ? data?.status : undefined;
      if (status === 'not_enrolled' || status === 'ready' || status === 'unavailable' || status === 'busy') {
        const source = typeof data === 'object' && typeof data?.source === 'string' ? data.source : undefined;
        if (language && typeof data === 'object' && Array.isArray(data?.readings) && data.readings.length === 6 && data.readings.every(reading =>
          reading && typeof reading.title === 'string' && typeof reading.text === 'string' && typeof reading.opening === 'string')) {
          return { status, technicalReadings: true, readings: data.readings, source };
        }
        if (language) return { status, source };
        return typeof data === 'object' && data?.technicalReadings === true ? { status, technicalReadings: true } : { status };
      }
      throw new Error('Unexpected demo voice status response.');
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) return { status: 'unavailable' };
      throw error;
    }
  },
  prepare: async (takes: { audioWavBase64: string; transcript: string; opening?: { audioWavBase64: string; transcript: string } }[], signal: AbortSignal, update: (progress: DemoVoiceProgress) => void, language?: DemoVoiceLanguage): Promise<{ id: string; audio: Blob }> => {
    const { data: { id } } = await api.post<{ id: string }>(selectedVoicePath(guidedVoiceJobsPath, language), { takes, consent: true }, { signal });
    try {
      return { id, audio: await collectVoicePreview(guidedVoiceJobsPath, id, signal, update, language) };
    } catch (error) {
      if (signal.aborted) void demoVoiceApi.discard(id, language).catch(() => {});
      throw error;
    }
  },
  save: (id: string, signal: AbortSignal, language?: DemoVoiceLanguage): Promise<void> =>
    api.put(selectedVoicePath(`${guidedVoiceJobsPath}/${id}`, language), { consent: true }, { signal }).then(() => undefined),
  discard: (id: string, language?: DemoVoiceLanguage): Promise<void> =>
    api.delete(selectedVoicePath(`${guidedVoiceJobsPath}/${id}`, language), { timeout: 8000 }).then(() => undefined),
  remove: (signal: AbortSignal, language?: DemoVoiceLanguage): Promise<void> =>
    api.delete(selectedVoicePath(demoVoicePath, language), { signal }).then(() => undefined),
  async preview(signal: AbortSignal, update: (progress: DemoVoiceProgress) => void, resume?: boolean, language?: DemoVoiceLanguage): Promise<Blob | undefined> {
    const { data: { id } } = await retryVoicePreview(signal, () => resume
      ? api.get<{ id: string | null }>(selectedVoicePath(demoVoiceJobsPath, language), { signal })
      : api.post<{ id: string }>(selectedVoicePath(demoVoiceJobsPath, language), undefined, { signal }), Boolean(resume));
    if (!id) return;
    return collectVoicePreview(demoVoiceJobsPath, id, signal, update, language);
  },
};

// ── Agent processes: the process and instance pages (plan-v2 Q15; backend routes/agentProcesses.ts mountPages) ──

export type ProcessRole = 'viewer' | 'editor' | 'owner';

export interface ProcessPageProcess {
  id: string; space: string | null; slug: string; engineKey: string; dir: string;
  deployedVersion: number | null; suspended: boolean; suspendedAt: string | null; createdById: string; createdAt: string;
}

export interface ProcessPageVersion {
  version: number; source: string; state: string; summary: string;
  requestedById: string | null; approvedById: string | null; approvedAt: string | null;
  checkerOk: boolean; violations: number; path: string | null; createdAt: string;
  /** Whether the caller may approve it, and if not, why; null when there is nothing to approve. */
  approval: { allowed: boolean; reason: string | null } | null;
}

export type ProcessInstanceState = 'ACTIVE' | 'SUSPENDED' | 'COMPLETED' | 'EXTERNALLY_TERMINATED' | 'INTERNALLY_TERMINATED';

export interface ProcessPageInstance {
  id: string; businessKey: string | null; version: number | null; state: ProcessInstanceState; startedAt: string; endedAt: string | null;
}

export interface ProcessOverview {
  process: ProcessPageProcess;
  /** The deployed version's laid-out BPMN; null before a deploy. */
  bpmn: string | null;
  versions: ProcessPageVersion[];
  instances: ProcessPageInstance[];
  role: ProcessRole;
  canAct: boolean;
}

export interface ProcessInstanceView {
  process: ProcessPageProcess;
  instance: ProcessPageInstance;
  /** The version's laid-out BPMN, or null when neither the space nor the engine has it. */
  bpmn: string | null;
  steps: Array<{ id: string; activityId: string; activityName: string | null; activityType: string; startedAt: string; endedAt: string | null; canceled: boolean }>;
  stepsTruncated: boolean;
  /** What the tabs leave out: variables past the first 500, the oldest records and attempts past the newest 200, and values set past the first 2,000. */
  truncated: { variables: boolean; records: boolean; attempts: boolean; updates: boolean };
  /** Each value a variable was given, oldest first, with the step that set it (the instance's id for a start value). */
  updates: Array<{ id: string; name: string; type: string; value: string; truncated: boolean; activityInstanceId: string | null; at: string }>;
  variables: Array<{ id: string; name: string; type: string; value: string; truncated: boolean }>;
  records: Array<{
    id: string; kind: string; direction: string; producer: string; trust: string; keys: string[]; summary: string;
    payload: { value: string; truncated: boolean }; receivedAt: string; delivery: { messageName: string; result: string; at: string };
  }>;
  attempts: Array<{
    id: string; activityId: string; topic: string; role: string; roleVersion: number; model: string; effort: string; state: string;
    outcome: string | null; retriesLeft: number | null; sessionKey: string | null; automationRunId: string | null; startedAt: string; finishedAt: string | null;
    /** The agent's own reason for its outcome (`termag process result --why`): untrusted plain text, shown as such. */
    why: string | null;
    /** The session it ran in, sent only to someone who could open it in the chat; `archived` once its instance ended. */
    session: { projectId: string; workstream: string; archived: boolean } | null;
  }>;
  incidents: Array<{ id: string; kind: string; message: string; activityId: string; createdAt: string }>;
  role: ProcessRole;
  canAct: boolean;
}

export const agentProcessPagesApi = {
  overview: (ref: string): Promise<ProcessOverview> =>
    api.get(`/api/agent-processes/${encodeURIComponent(ref)}/overview`).then(r => r.data),
  instance: (ref: string, pid: string): Promise<ProcessInstanceView> =>
    api.get(`/api/agent-processes/${encodeURIComponent(ref)}/instances/${encodeURIComponent(pid)}/view`).then(r => r.data),
  /** The definition with BPMNDI added when it has none (Q3's layout). */
  layout: (xml: string): Promise<{ xml: string; diagram: 'kept' | 'added' | 'replaced' }> =>
    api.post('/api/agent-processes/layout', { xml }).then(r => r.data),
};

/** What approving a version changes (`confirm` false: the preview, `bpmn` the proposal as kept), or the approval itself. */
export interface ProcessApproval {
  confirmed: boolean;
  deployed?: boolean;
  /** The proposal laid out as deploy lays it out; null, with `bpmnError`, when the layout failed. */
  bpmn?: string | null;
  bpmnError?: string | null;
  diff?: { added: string[]; removed: string[]; changed: string[] };
  /** The deployed version the diff is against; null when none is. */
  against?: number | null;
  checkerText?: string;
}

/** Q5's POST /:ref/versions/:n/approve: an editor's or owner's, as a person; without confirm it previews. */
export const approveProcessVersion = (ref: string, version: number, confirm: boolean): Promise<ProcessApproval> =>
  api.post(`/api/agent-processes/${encodeURIComponent(ref)}/versions/${version}/approve`, { confirm }).then(r => r.data);

/** Start an instance of a process by hand (Q5's POST /:ref/instances): an editor's or owner's. */
export const startProcessInstance = (ref: string, businessKey: string | null): Promise<{ instance: { id: string } }> =>
  api.post(`/api/agent-processes/${encodeURIComponent(ref)}/instances`, { businessKey }).then(r => r.data);
