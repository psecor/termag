import { CHAT_PROVIDER_ID } from '../providers/registry';
import { CODEX_CHAT_PROVIDER_ID } from '../services/codexChatModel';
import { noteSessionCreated } from '../services/sessionStartTiming';
import { Prisma } from '@prisma/client';
import { Router, RequestHandler } from 'express';
import { prisma } from '../db';
import { fixedOnCreate, resolveChatSpaceChoice } from '../services/chatSpace';
import { grantSessionFiles, sessionSpaceChoice } from '../services/projectFiles';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { requireAuth } from '../middleware/auth';
import { AgentTransportError, isProjectAgentConnected, projectAgentCapabilities, sendForProject } from '../services/agentRegistry';
import { afterConversationsMoved, carriesConversations } from '../services/renameConversations';
import { projectDirFor } from '../services/tmux';
import { gitWorktreeRemoveLocal } from '../services/worktreeRemove';
import { ensureAgentSessionsAndLaunch, stopAgentSessions, forgetCodexPaneThread, stopTerminalSlots, stopAgentPane, resolveAgentProvider, CODEX_SESSION_START_TIMEOUT_MS, CODEX_SESSION_STOP_TIMEOUT_MS, codexThreadFields } from '../services/agentRuntime';
import { ensureProjectRepo } from '../services/gitRepo';
import { startWorkstreamAgent } from '../services/workstreamAgent';
import * as tmux from '../services/tmux';
import { createChannelFor, archiveChannel } from '../slack/channels';
import { setNotificationTarget, renameNotificationTargets } from '../slack/lts';
import { PROVIDERS, isBackendFor, isSelectableProvider } from '../providers/registry';
import { isModelFor, normalizeModelChoice } from '../services/modelChoices';
import { fireworksOfferedTo } from '../services/fireworksFlag';
import { vercelLaunchFor, vercelOfferedTo } from '../services/vercelGateway';
import { vercelCatalog } from '../services/vercelModels';
import { refuseParkedBox } from '../middleware/parkedBox';
import { refuseUnreadySetup } from '../middleware/unreadySetup';
import { clearMilestoneTimer, moveStatus, notifyStatusChange, setStatus, updateStatusMeta } from '../services/status';
import { renamePollerSession } from '../services/tmuxPoller';
import type { LaunchOutcome } from '../services/agentRuntime';
import { planSessionRenames, validateWorkstreamRename } from '../services/workstreamRename';
import { renameSpawnWorkstream } from '../services/spawnRenames';
import { retireSpawnsOfRemoved } from '../services/spawnRemoved';
import { isBranchName, isNewBranchName } from '../services/repoCreate';
import { repoFromOrigin } from '../services/prBranches';
import { powerStateError } from '../services/boxPowerPolicy';
import { refuseUnreadySessions } from '../services/sessionGate';
import { RouteResult, sendResult } from './routeResult';
import { revokeChats } from '../services/chatRevoke';
import { kindRefusal, projectKindTraits } from '../services/projectKind';
import { isRunName } from '../services/automations/schedule';
import { isAskChatWorkstreamName } from '../services/agentMessages';
import { isPanelessWorkstream, isThreadChatWorkstreamName } from '../services/threadChat';
import { recordProductEvent } from '../services/productEvents';
import { endPreviewShares } from '../services/previewShares';
import { endPreviewAudiences } from '../services/previewAudience';
import { isWorkspace, workspaceGuideWrites, workstreamRepos, workspaceRenameRefusal, WORKSPACE_CLONE_CAPABILITY, WORKSPACE_UNSUPPORTED } from '../services/projectRepos';
import {
  buildWorkstreamTree, PR_CHECKOUT_TIMEOUT_MS, removeWorkstreamTree, undoWorkstreamTree, workspacePrRepo, WORKTREE_PR_PATH_CAPABILITY,
} from '../services/workspaceWorkstreams';
import { workstreamGuideRepos } from '../services/workspaceSetup';
import { boolVariation } from '../services/featureFlags';
import { isSetupOff, setupOffRefusal } from '../services/boxSetup';
import { asyncHandler } from '../middleware/errors';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// Capped at 64 so a name can never exceed what the chat relay accepts
// (services/chatRunner.ts WORKSTREAM_RE), which would silently drop frames.
const NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

// Run `git worktree add` on the orchestrator's local filesystem. Only used
// for legacy (instanceId === null) projects — boxed projects route through
// the agent's `git-worktree-add` RPC instead.
/** agent/git-worktree-own.js, from a source checkout or from backend/dist. */
function markOwnCheckoutLocal(worktreePath: string, branch: string, repoPath: string, startPoint: string): Promise<unknown> {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'agent', 'git-worktree-own.js');
    if (fs.existsSync(candidate)) {
      const { markOwnCheckout } = createRequire(candidate)(candidate) as {
        markOwnCheckout: (opts: { worktreePath: string; branch: string; repoPath: string; startPoint: string }, deps: { execFile: typeof execFileAsync }) => Promise<unknown>;
      };
      return markOwnCheckout({ worktreePath, branch, repoPath, startPoint }, { execFile: execFileAsync });
    }
    dir = path.dirname(dir);
  }
  return Promise.reject(new Error('git-worktree-own.js not found'));
}

export async function gitWorktreeAddLocal(
  projDir: string,
  worktreeName: string,
  branch: string,
  baseRef: string,
  initRepo: boolean,
): Promise<void> {
  // Projects created before repo setup was automatic can still have an unborn
  // HEAD (or no repo at all), which `worktree add` can't work with. Give them
  // one before branching off, unless a repository is still to be checked out.
  if (initRepo) await ensureProjectRepo(projDir);
  const worktreePath = `${projDir}/.worktrees/${worktreeName}`;
  // Mirror the box agent's idempotent add (agent/agent.js git-worktree-add): a
  // worktree already at the path on this branch is reused, not failed on. That
  // is what makes a same-name retry work after the race cleanup's safe failure
  // (keeping a tree, above), as it does on boxes; a reused tree is left
  // unmarked, as there too. A path holding a checkout on another branch still
  // fails, as before.
  if (fs.existsSync(worktreePath)) {
    try {
      const { stdout } = await execAsync(`git -C ${shellEscape(worktreePath)} rev-parse --abbrev-ref HEAD`);
      if (stdout.trim() === branch) return;
    } catch { /* not a worktree: let git worktree add report it */ }
  }
  await execAsync(
    `git -C ${shellEscape(projDir)} worktree add -b ${shellEscape(branch)} ${shellEscape(worktreePath)} ${shellEscape(baseRef)}`,
  );
  await markOwnCheckoutLocal(worktreePath, branch, projDir, baseRef);
}

/** What to tell the user when a switch recorded the new agent but did not type it into the pane. */
export function launchWarning(launch: LaunchOutcome, provider: string): string | null {
  const name = PROVIDERS[provider]?.displayName ?? provider;
  switch (launch) {
    case 'launched': return null;
    case 'unknown': return `Switched to ${name}, but the agent pane could not be checked, so ${name} was not started. Start it from the pane.`;
    case 'busy': return `Switched to ${name}, but git was running in the agent pane, so ${name} was not started. Start it from the pane when git finishes.`;
    case 'running': return `Switched to ${name}, but an agent was already running in the new pane, so ${name} was not started.`;
  }
}

/** Start agent's counterpart to launchWarning. A pane already running an agent is adopted as is. */
export function startWarning(launch: LaunchOutcome, provider: string): string | null {
  const name = PROVIDERS[provider]?.displayName ?? provider;
  switch (launch) {
    case 'launched':
    case 'running': return null;
    case 'unknown': return `${name} is now this workstream's agent, but the agent pane could not be checked, so it was not started. Start it from the pane.`;
    case 'busy': return `${name} is now this workstream's agent, but git was running in the agent pane, so it was not started. Start it from the pane when git finishes.`;
  }
}

export interface CreateWorkstreamInput {
  /**
   * The browser's New session made it (pages/chat/NewChat.tsx): its start is
   * timed as session.start.timed (services/sessionStartTiming.ts). Telemetry
   * only; nothing else reads it.
   */
  newSession?: boolean;
  /** Workstream name (also the default for branch + worktree dir). */
  name?: string;
  /** Git branch to create; defaults to name. */
  branch?: string;
  /** Commit-ish to branch off; defaults to HEAD of the main worktree. */
  baseRef?: string;
  /**
   * The agent provider for the new workstream's agent workflow, instead of
   * main's (an agent spawn). Adds an agent workflow
   * when main has none. Validated by the caller.
   */
  provider?: string;
  /** The agent spawn this workstream is for (routes/spawns.ts): its agent starts on that brief. */
  spawnId?: string;
  /**
   * A pull request to check out (routes/prs.ts, "New workstream for #N"):
   * the worktree goes on the PR's own branch (`branch`) from
   * `pull/<number>/head` through the agent's git-worktree-add-pr, instead of
   * a new branch off `baseRef`. An agent-made worktree already on that branch
   * is adopted, and the workstream takes its directory's name. `repo` is the
   * PR's `owner/name`: a project whose origin is another repository is refused
   * before the fetch, which would only fail on a `pull/<n>/head` it lacks.
   * In a multi-repo project the PR goes in its repository's worktree and the
   * other repositories branch off onto the PR's branch name; nothing is
   * adopted (services/workspaceWorkstreams.ts buildWorkstreamTree).
   * `reviewBranch` (a review chat, routes/prs.ts prWorkstreamOwnBranch): where the PR's branch is already a local
   * branch on the box, or a worktree has it, the review goes on a new branch of that name instead (or `-2` and on),
   * which the row records; the person's branch is left as it was. Single-repository projects, and only with an agent
   * that can (worktree-pr-review-branch-v1); otherwise the PR's branch, as before.
   */
  pr?: { repo: string; number: number; sameRepo: boolean; headOid: string; reviewBranch?: string };
  /**
   * termag's own caller (the automation scheduler, services/automations/runner.ts):
   * a kind that refuses Branch off… by hand still gets its run workstreams.
   */
  system?: boolean;
  /**
   * The chat's space, resolved (services/chatSpace.ts resolveChatSpaceChoice) and fixed in the
   * row's insert, so a listing before its first turn can't fix it to the box's first grant: an
   * automation's run (services/automations/runner.ts), or New session's worktree session, whose
   * named space the create route resolves for its caller (browserChatSpace).
   */
  chatSpace?: { spaceId: string | null } | null;
  /** What the new workstream's agent starts on (services/firstPrompt.ts); validated by the caller. */
  firstPrompt?: string | null;
  /** Make the workstream's Slack channel (default true); a run gets none. */
  slack?: boolean;
  /**
   * Fetch the base branch from origin first and branch from its tip
   * (`git-worktree-add` with fetch, capability worktree-fetch-v1). On a box
   * without it the worktree branches from `baseRef` as given, and the
   * response says `fetched: false`.
   */
  fetch?: { remoteBranch: string };
  /**
   * The fetch is a person's, asked for in the simple UI's New session as a
   * worktree session (createWorkstreamBody, only while
   * chat-worktree-sessions-enabled is on for them): the box leaves the tree
   * unmarked, as a fresh clone a person starts (WORKTREE_FETCH_ATTENDED_CAPABILITY),
   * when it starts from the ref that fetch refreshed (agent/worktree-fetch.js
   * startsFromFetch). After a failed fetch, or from another base, the box
   * marks it unattended, so a trusted turn there runs auto.
   * Every other fetch, an automation run's or the desktop app's
   * `startFromOrigin` (services/cliWorkstreams.ts), is marked unattended as
   * before. Only the cookie route sets it.
   */
  attended?: boolean;
  /**
   * The person's permission pick for that freshly fetched tree (New session's
   * pill, as a fresh clone asks): Full access leaves it the project's own tree,
   * so a trusted project's turns there run with full access and load its
   * config, as a fresh clone ticked trusted does. Read only asks the box never
   * to record the tree as its own (`readOnly`, worktree-fetch.js marksOwn, part
   * of WORKTREE_FETCH_ATTENDED_CAPABILITY), and it is marked unattended, so
   * every turn there is read-only and never loads the fetched tip's hooks,
   * .mcp.json or apiKeyHelper. Only with `attended`.
   */
  readOnly?: boolean;
  /**
   * New session's own choices for a worktree session (browserSessionChoices):
   * `readOnly` keeps the session's chat read-only whatever its project's trust
   * (Workstream.chatReadOnly), and makes a fetched tree read-only on the box
   * too; `orchestrator` is the session's own "Act as an orchestrator"
   * (Workstream.chatOrchestrator), kept only on a session with full access.
   * They only ever lower what the session may do: nothing here trusts a
   * project. Without them the session follows its project, as before.
   */
  sessionChoices?: SessionChoices;
}

/** What New session picked for a worktree session itself (CreateWorkstreamInput.sessionChoices). */
export interface SessionChoices {
  readOnly: boolean;
  /** Null: not picked, so the session follows its project's. */
  orchestrator: boolean | null;
}

/** The agent capability for a fetch before `git-worktree-add` (agent/agent.js). */
export const WORKTREE_FETCH_CAPABILITY = 'worktree-fetch-v1';
/**
 * The agent capability for a fetch a person asked for (agent/worktree-fetch.js):
 * the tree is left unmarked, as a fresh clone is (`attended`, Full access), or
 * never recorded as the project's own (`readOnly`, Read only). A fetch without
 * either is an automation run's, marked unattended, which never gets the full mode.
 */
export const WORKTREE_FETCH_ATTENDED_CAPABILITY = 'worktree-fetch-attended-v1';

/** What createWorkstreamFor answers over the workstream row. */
export interface CreatedWorkstreamExtras {
  sessionLaunchWarnings?: string[];
  /** The base was refreshed from origin before branching (fetch asked and the box could). */
  fetched?: boolean;
  /** The commit the new branch starts from, when the box reported it. */
  baseSha?: string | null;
}

/**
 * The backend's own check on a PR's branch name, before the box's stricter
 * `git check-ref-format`: present, not an option, no control characters.
 */
export function isPrBranchName(value: string): boolean {
  return value.length > 0 && value.length <= 255 && !value.startsWith('-') && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Branching off a repo project whose pane checkout has not landed (still running, or it failed). */
export const CHECKOUT_NOT_LANDED =
  "This project's repository is not checked out yet. Wait for the checkout in its main terminal to finish, or re-run it there.";

/** The agent capability git-worktree-add-pr needs (agent/git-worktree-pr.js). */
export const WORKTREE_PR_CAPABILITY = 'worktree-pr-v1';
/** The agent capability for git-worktree-add-pr's `reviewBranch` (agent/git-worktree-pr.js). */
export const WORKTREE_PR_REVIEW_BRANCH_CAPABILITY = 'worktree-pr-review-branch-v1';
const AGENT_CANNOT_CHECK_OUT_PR = "This box's agent cannot check out a pull request yet: update termag on the box and restart its agent.";
const ORIGIN_READ_TIMEOUT_MS = 10_000;

/**
 * The project checkout's GitHub repository (`owner/name`), from the agent's
 * git-branch-state; null when it cannot say (no origin, an unread answer).
 */
async function projectOriginRepo(host: { userId: string; instanceId: string | null }, projectDir: string): Promise<string | null> {
  try {
    const state = await sendForProject(host, 'git-branch-state', { cwd: projectDir }, ORIGIN_READ_TIMEOUT_MS) as { origin?: unknown } | null;
    return repoFromOrigin(state?.origin);
  } catch {
    return null;
  }
}

/**
 * A browser's create body. `fetch` branches from a freshly fetched
 * origin/<remoteBranch>: the simple UI's New session asks for it so a
 * worktree session starts on the default branch's tip, not on whatever the
 * project's checkout has moved to. It is kept only for a valid branch name and
 * only with `allowFetch` (chat-worktree-sessions-enabled for the caller,
 * browserFetchAllowed), and then it is `attended`: a person's. Without it the
 * add is a plain branch-off from the body's base, as before.
 * createWorkstreamFor honours an attended fetch only on a box that can mark
 * the tree so (WORKTREE_FETCH_ATTENDED_CAPABILITY).
 */
export function createWorkstreamBody(body: unknown, opts: { allowFetch: boolean }): Pick<CreateWorkstreamInput, 'name' | 'branch' | 'baseRef' | 'fetch' | 'attended' | 'readOnly'> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const f = b.fetch && typeof b.fetch === 'object' ? b.fetch as Record<string, unknown> : null;
  const remote = f ? str(f.remoteBranch) : undefined;
  // Only an explicit Full access makes the fetched tree the person's own; anything else is Read only.
  const readOnly = f?.fullAccess !== true;
  return {
    name: str(b.name), branch: str(b.branch), baseRef: str(b.baseRef),
    ...(opts.allowFetch && remote && isBranchName(remote) ? { fetch: { remoteBranch: remote }, attended: true, readOnly } : {}),
  };
}

/**
 * New session's space for a worktree session's chat (services/chatSpace.ts), as a project's main
 * gets on create: a space name the caller may use, or null for No space, resolved for them.
 * Nothing when the body names none, or a space they can't use: the chat then gets its box's
 * first granted space at its first listing, as every chat made another way does.
 */
export async function browserChatSpace(
  user: Express.User, body: unknown, resolve: typeof resolveChatSpaceChoice = resolveChatSpaceChoice,
): Promise<{ spaceId: string | null } | null> {
  const name = body && typeof body === 'object' ? (body as Record<string, unknown>).chatSpace : undefined;
  if (name !== null && typeof name !== 'string') return null;
  return resolve(name, user.id).catch(() => null);
}

/**
 * A browser's `session` choices (CreateWorkstreamInput.sessionChoices), read; null
 * when the body has none, and the session follows its project.
 * Nothing in them can trust a project.
 */
export function sessionChoicesOf(body: unknown): SessionChoices | null {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const c = b.session && typeof b.session === 'object' ? b.session as Record<string, unknown> : null;
  if (!c) return null;
  const readOnly = c.readOnly === true;
  return {
    readOnly,
    orchestrator: typeof c.orchestrator === 'boolean' ? c.orchestrator : null,
  };
}

/**
 * The workstream columns a session's own choices write (Workstream.chatReadOnly, chatOrchestrator). Read only is
 * `fetched` when the box was asked never to own the tree (read only for good), else `picked`; a session without full
 * access, Read only or under a project nobody trusts, is read-only either way. The orchestrator is kept only where the
 * session has full access (it needs it), or will once given it: a `picked` session under a trusted project, whose
 * ceiling the owner can lift (routes/chat.ts chatTrustFor, scope session), keeps the press for then, and
 * sessionOrchestrates reads it as off until then. Only the chat runner's turns read it.
 */
export function sessionChoiceColumns(
  choices: SessionChoices,
  at: { full: boolean; fetchedReadOnly: boolean; projectTrusted?: boolean },
): { chatReadOnly?: string; chatOrchestrator?: boolean } {
  if (choices.readOnly) {
    if (at.fetchedReadOnly) return { chatReadOnly: 'fetched' };
    return { chatReadOnly: 'picked', ...(choices.orchestrator !== null && at.projectTrusted ? { chatOrchestrator: choices.orchestrator } : {}) };
  }
  if (at.fetchedReadOnly) return { chatReadOnly: 'fetched' };
  return choices.orchestrator !== null && at.full ? { chatOrchestrator: choices.orchestrator } : {};
}

export function browserSessionChoices(body: unknown): SessionChoices | null {
  return sessionChoicesOf(body);
}

/**
 * Whether a browser's fetch is honoured: chat-worktree-sessions-enabled for
 * the caller, read only when the body asks for a fetch it would keep.
 */
export async function browserFetchAllowed(user: Express.User, body: unknown): Promise<boolean> {
  if (!createWorkstreamBody(body, { allowFetch: true }).fetch) return false;
  return boolVariation('chat-worktree-sessions-enabled', user, false);
}

const NAME_TAKEN = 'A workstream with that name already exists';

/** Prisma's unique-constraint error, which on workstreams means two creates (or renames) raced on a name. */
function isNameRace(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Create a workstream in one of the user's own projects: the worktree on its
 * host, the row, its Slack channel, and a copy of main's workflows launched
 * in it. Shared by the cookie route and agent spawns (routes/spawns.ts).
 */
export async function createWorkstreamFor(user: Express.User, projectId: string, input: CreateWorkstreamInput): Promise<RouteResult> {
  // When the create was asked for: a New session's start timing begins here, its worktree setup inside it.
  const createStartedAt = Date.now();
  const { name, branch, baseRef, provider, spawnId, pr, system, fetch, attended, firstPrompt } = input;
  // A session's own choices are New session's, for a person (never termag's own caller, an agent spawn or a PR's checkout).
  const choices = !system && !spawnId && !pr ? input.sessionChoices ?? null : null;
  // Its Read only makes a fetched tree read-only on the box too, whatever the fetch said.
  const readOnly = input.readOnly === true || choices?.readOnly === true;
  if (!name) return { status: 400, body: { error: 'name required' } };
  if (!NAME_REGEX.test(name)) {
    return { status: 400, body: { error: 'name must be alphanumeric with dashes/underscores only, at most 64 characters' } };
  }
  if (name === 'main') {
    return { status: 400, body: { error: '"main" is reserved for the default workstream' } };
  }
  if (!system && isRunName(name)) {
    return { status: 400, body: { error: 'run-<date>-<time> names are the automation scheduler\'s' } };
  }
  if (!system && isAskChatWorkstreamName(name)) {
    return { status: 400, body: { error: 'ask-<id> names are reserved for ask threads' } };
  }
  // A thread chat's name means main's checkout (services/threadChat.ts): never a worktree's, the system's included.
  if (isThreadChatWorkstreamName(name)) {
    return { status: 400, body: { error: 'thread-<id> names are reserved for desktop threads' } };
  }
  const branchName = branch ?? name;
  // A PR's branch is GitHub's, and may use anything git allows: the box judges it with
  // `git check-ref-format` (agent/git-worktree-pr.js) and only ever passes it as an argument.
  if (!(pr ? isPrBranchName(branchName) : isNewBranchName(branchName))) {
    return { status: 400, body: { error: 'branch contains disallowed characters' } };
  }
  const ref = baseRef ?? 'HEAD';
  if (!isBranchName(ref)) {
    return { status: 400, body: { error: 'baseRef contains disallowed characters' } };
  }

  const project = await prisma.project.findFirst({
    where: { id: projectId, userId: user.id },
    include: {
      user: { select: { unixUsername: true } },
      instance: { select: { hostHome: true, status: true, setupEnabled: true } },
    },
  });
  if (!project) return { status: 404, body: { error: 'Project not found' } };
  if (!system && !projectKindTraits(project.kind).canBranchOff) return { status: 400, body: { error: kindRefusal(project.kind, 'branch off') } };
  // As a new project's create refuses it (routes/projects.ts): a box with termag setup off has no skill to use.
  if (choices?.orchestrator === true && isSetupOff(project.instance)) return setupOffRefusal('Act as an orchestrator');
  // What the session's own choices leave it: full access only where the project is already trusted, never more.
  const sessionFull = !!choices && !choices.readOnly && project.chatTrustedAt != null;
  // What refuseParkedBox / refuseUnreadySetup check on the cookie route, for callers without it (spawns).
  const parked = project.instance ? powerStateError(project.instance.status) : null;
  if (parked) return { status: 409, body: { error: parked } };
  const unready = refuseUnreadySessions(project);
  if (unready) return { status: 409, body: { error: unready.message } };

  // The name is unique per project. So is a new branch: `git worktree add -b` refuses a
  // branch another worktree holds, the main one's (whatever the default branch is called)
  // included. A PR's branch may be adopted. When one row has the name and another the
  // branch, the name is what is said: a new branch alone would still meet it.
  const existing = await prisma.workstream.findMany({
    where: { projectId: project.id, OR: [{ name }, ...(pr ? [] : [{ branch: branchName }])] },
    select: { name: true },
    take: 2,
  });
  if (existing.some(w => w.name === name)) {
    return { status: 409, body: { error: NAME_TAKEN } };
  }
  if (existing.length > 0) {
    return { status: 409, body: { error: `branch ${branchName} is already a workstream's in this project; pick another branch` } };
  }

  const projDir = projectDirFor(project);
  const projectHost = { userId: project.userId, instanceId: project.instanceId };

  // The workstream's name: the one asked for, or an adopted worktree's directory.
  let wsName: string = name;
  // Its branch: the one asked for, or a review chat's own branch the box made (pr.reviewBranch), which a failed write
  // below deletes with the worktree, as it does a branch-off's.
  let rowBranch: string = branchName;
  let madeBranch: string | undefined;
  let fetched = false;
  // The box was asked never to record the tree as the project's own (Read only from a fresh fetch).
  let fetchedReadOnly = false;
  let baseSha: string | null = null;
  // An adopted or reused worktree is not ours to remove if the row cannot be written.
  let createdWorktree = true;
  // A multi-repo project: a worktree of every repository.
  let workspaceMade: string[] | null = null;
  // The PR's repository in a multi-repo project: its worktree's branch is the PR's, never deleted on an undo.
  let workspacePrRepoName: string | null = null;
  if (isWorkspace(project)) {
    // New session's worktree from a fresh fetch (attended) has no multi-repo form: its permission pick could not hold.
    if (fetch && attended === true && !system) return { status: 409, body: { error: 'Starting a worktree session from origin in a project with several repositories is not supported yet: start from its checkout' } };
    if (!project.instanceId || !isProjectAgentConnected(projectHost)) return { status: 503, body: { error: 'Box agent is not connected' } };
    const capabilities = projectAgentCapabilities(projectHost);
    if (!capabilities.includes(WORKSPACE_CLONE_CAPABILITY)) return { status: 409, body: { error: WORKSPACE_UNSUPPORTED } };
    if (pr && !capabilities.includes(WORKTREE_PR_PATH_CAPABILITY)) return { status: 409, body: { error: AGENT_CANNOT_CHECK_OUT_PR } };
    const repos = await prisma.projectRepo.findMany({ where: { projectId: project.id }, orderBy: { position: 'asc' } });
    let prTarget: { repoName: string; number: number; sameRepo: boolean; headOid: string } | undefined;
    if (pr) {
      const target = workspacePrRepo(project.name, repos, pr);
      if (!target.ok) return { status: 409, body: { error: target.error } };
      prTarget = { repoName: target.repo.name, number: pr.number, sameRepo: pr.sameRepo, headOid: pr.headOid };
    }
    const cloned = workstreamRepos(repos, prTarget?.repoName);
    if (!cloned.ok) return { status: 409, body: { error: cloned.error } };
    const built = await buildWorkstreamTree(project, cloned.repos, name, branchName, ref, prTarget);
    if (!built.ok) return { status: 500, body: { error: pr ? `Could not check out the pull request: ${built.error}` : `git worktree add failed: ${built.error}` } };
    workspaceMade = built.made;
    workspacePrRepoName = prTarget?.repoName ?? null;
  } else if (pr) {
    if (!isProjectAgentConnected(projectHost)) return { status: 503, body: { error: 'Box agent is not connected' } };
    if (!projectAgentCapabilities(projectHost).includes(WORKTREE_PR_CAPABILITY)) {
      return { status: 409, body: { error: AGENT_CANNOT_CHECK_OUT_PR } };
    }
    // Only a known mismatch refuses: an origin the box cannot read leaves it to the fetch, as before.
    const origin = await projectOriginRepo(projectHost, projDir);
    if (origin && origin.toLowerCase() !== pr.repo.toLowerCase()) {
      return { status: 409, body: { error: `${project.name} is a checkout of ${origin}, not ${pr.repo}. Make a project for ${pr.repo} (or un-archive one), then try again.` } };
    }
    const reviewBranch = pr.reviewBranch && projectAgentCapabilities(projectHost).includes(WORKTREE_PR_REVIEW_BRANCH_CAPABILITY)
      ? pr.reviewBranch : undefined;
    let got: { adopted?: unknown; existing?: unknown; branch?: unknown };
    try {
      got = await sendForProject(projectHost, 'git-worktree-add-pr', {
        projectDir: projDir, worktreeName: name, branch: branchName, number: pr.number, sameRepo: pr.sameRepo, headOid: pr.headOid,
        ...(reviewBranch ? { reviewBranch } : {}),
      }, PR_CHECKOUT_TIMEOUT_MS);
    } catch (err) {
      return { status: 500, body: { error: `Could not check out the pull request: ${(err as Error).message}` } };
    }
    if (got?.branch !== undefined) {
      // Only ever the name asked for, or it with -<n> after it: anything else is not this request's answer.
      const made = typeof got.branch === 'string' && reviewBranch ? got.branch : null;
      if (!made || !(made === reviewBranch || (made.startsWith(`${reviewBranch}-`) && /^[0-9]+$/.test(made.slice(reviewBranch!.length + 1))))) {
        return { status: 500, body: { error: 'Could not check out the pull request: the box named a branch it was not asked for' } };
      }
      rowBranch = made;
      // One a retry found there (existing) isn't this request's to remove: another start may have its row.
      if (got.existing) createdWorktree = false;
      else madeBranch = made;
    } else if (typeof got?.adopted === 'string') {
      if (!NAME_REGEX.test(got.adopted) || got.adopted === 'main') {
        return { status: 409, body: { error: `${branchName} is checked out in .worktrees/${got.adopted}, which cannot be a workstream name` } };
      }
      // The requested-name guard above never saw an adopted name: a directory
      // named after an ask thread's chat would adopt it and the workspace
      // would filter the workstream as an ask chat (Devin's review).
      if (isAskChatWorkstreamName(got.adopted)) {
        return { status: 409, body: { error: `${branchName} is checked out in .worktrees/${got.adopted}, and ask-<id> names are reserved for ask threads` } };
      }
      if (isThreadChatWorkstreamName(got.adopted)) {
        return { status: 409, body: { error: `${branchName} is checked out in .worktrees/${got.adopted}, and thread-<id> names are reserved for desktop threads` } };
      }
      wsName = got.adopted;
      createdWorktree = false;
      const taken = await prisma.workstream.findUnique({ where: { projectId_name: { projectId: project.id, name: wsName } } });
      if (taken) return { status: 409, body: { error: `${branchName} is already the workstream ${wsName}` } };
    } else if (got?.existing) {
      createdWorktree = false;
    }
  } else {
    // The first-commit backstop runs only for a project with no repository to
    // check out. A pane checkout sets setupStatus to none as soon as it is
    // typed, so the setup gate above lets this through while the fetch runs,
    // and a local first commit would own the branch name its `checkout --track`
    // needs. Start empty clears repoUrl, so an abandoned clone does get one.
    const initRepo = !project.repoUrl;
    try {
      if (isProjectAgentConnected(projectHost)) {
        // An automation run's fetch, or the desktop app's startFromOrigin, is
        // made with nobody watching, and the box marks the tree so. A
        // person's (`attended`, New session's worktree) needs a box that can
        // say so, or the tree would be marked an automation's and never get
        // the full mode. Without that the start is refused: New session said
        // "origin/<default>, fetched now", and a branch-off from the checkout
        // would be neither that code nor, for Read only, that permission.
        const caps = projectAgentCapabilities(projectHost);
        const personFetch = !!fetch && attended === true && !system;
        // A person's Full access asks the box to leave the fetched tree as
        // theirs; their Read only asks it never to record the tree as its own
        // (readOnly, above). Both need a box that knows to.
        // With New session's own choices (sessionChoices), only a session with full access gets an own tree: a fetch
        // for an untrusted project stays read-only for good, as the picker says.
        const personFull = personFetch && readOnly !== true && (!choices || sessionFull);
        const canFetch = !!fetch && caps.includes(WORKTREE_FETCH_CAPABILITY)
          && (!personFetch || caps.includes(WORKTREE_FETCH_ATTENDED_CAPABILITY));
        if (personFetch && !canFetch) {
          return { status: 409, body: { error: "This box's agent cannot start a session from a fresh origin yet: update termag on the box and restart its agent, or start from the project's checkout." } };
        }
        const added = await sendForProject(projectHost, 'git-worktree-add', {
          projectDir: projDir,
          worktreeName: name,
          branch: branchName,
          baseRef: ref,
          initRepo,
          ...(canFetch ? { fetch: fetch.remoteBranch, ...(personFull ? { attended: true } : {}), ...(personFetch && !personFull ? { readOnly: true } : {}) } : {}),
        // With a fetch the agent spends up to 30 s on it (agent/worktree-fetch.js FETCH_TIMEOUT_MS)
        // before the add itself; the wait covers both with room to spare.
        }, canFetch ? 90_000 : 10_000) as { fetched?: unknown; baseSha?: unknown; existing?: unknown; recovered?: unknown } | undefined;
        // The box clears a stale registration, reuses a leftover branch, or
        // clears a killed add's partial checkout before the add goes through
        // (agent/git-worktree-add.js). It logs those on the box; keep them
        // beside the request too, so a recurring recovery is visible where the
        // workstream was created. The reply's shape is unchanged.
        if (added && Array.isArray(added.recovered) && added.recovered.length > 0) {
          console.log(`[WORKSTREAMS] ${project.name}/${wsName}: git worktree add recovered (${added.recovered.join(', ')})`);
        }
        fetched = canFetch && added?.fetched === true;
        baseSha = typeof added?.baseSha === 'string' ? added.baseSha : null;
        fetchedReadOnly = canFetch && personFetch && !personFull;
        // The box reuses a worktree already at the path on this branch (a
        // concurrent create's, or a second orchestrator's adoption) and says
        // so with existing: true (agent/agent.js git-worktree-add). Such a
        // tree is not ours to remove if the row cannot be written — deleting
        // it would take the winner's live workstream's tree and branch out
        // from under its sessions — as the PR path's adopted/existing
        // handling and the workspace path's `made` list already ensure.
        if (added?.existing === true) createdWorktree = false;
      } else if (!project.instanceId) {
        await gitWorktreeAddLocal(projDir, name, branchName, ref, initRepo);
      } else {
        return { status: 503, body: { error: 'Box agent is not connected' } };
      }
    } catch (err) {
      const message = (err as Error).message;
      // The box's cause in words, and its errorCode (agent/git-worktree-add.js), which is all the span keeps.
      const code = (err as { name?: unknown; code?: unknown }).name === 'AgentReplyError' ? (err as { code?: unknown }).code : undefined;
      console.error(`[WORKSTREAMS] ${project.name}/${wsName}: git worktree add failed${typeof code === 'string' ? ` (${code})` : ''}: ${message}`);
      if (!initRepo && /invalid reference: HEAD/.test(message)) {
        return { status: 409, body: { error: CHECKOUT_NOT_LANDED } };
      }
      return { status: 500, body: { error: `git worktree add failed: ${message}` } };
    }
  }

  // Under project-files-enabled a session of a project belongs to its Project files (services/projectFiles.ts),
  // in place of New session's space pill.
  const filesSpace = await sessionSpaceChoice(user, project.userProjectId);
  let workstream;
  try {
    workstream = await prisma.workstream.create({
      data: {
        projectId: project.id, name: wsName, branch: rowBranch, ...fixedOnCreate(filesSpace ? { spaceId: filesSpace.id } : input.chatSpace),
        ...(choices ? sessionChoiceColumns(choices, { full: sessionFull, fetchedReadOnly, projectTrusted: project.chatTrustedAt != null }) : {}),
      },
    });
  } catch (err) {
    // A unique-constraint loss (the only unique on workstreams is projectId+name) is a second
    // create of the same name that got its row in first: answer it as the pre-check above does,
    // a 409, once the cleanup below has decided what is ours. Anything else is rethrown.
    const failed = (): RouteResult => {
      if (isNameRace(err)) return { status: 409, body: { error: NAME_TAKEN } };
      throw err;
    };
    if (workspaceMade) {
      await undoWorkstreamTree(project, workspaceMade, wsName, branchName, workspacePrRepoName ? [workspacePrRepoName] : []).catch(() => {});
      return failed();
    }
    // DB write lost a race — try to clean up the worktree + branch we just
    // created so a retry isn't blocked by the half-built state. A PR's
    // branch is not deleted: it is the PR's, and may hold the user's work.
    // A review chat's own branch (madeBranch) is: the box made it for this.
    if (!createdWorktree) return failed();
    // A unique-constraint loss is the race resolved against us: the winner's
    // row is committed — it may have registered the reused checkout — so the
    // tree is not ours to take, and no lookup is needed to know it.
    if (isNameRace(err)) {
      console.error(`[WORKSTREAMS] ${project.name}/${wsName}: the row write lost the name race; leaving its worktree alone`);
      return failed();
    }
    // For any other failure, look the name up before removing: a row that
    // exists now belongs to the request that won the race, sessions
    // attached. An unknown (a failed lookup) counts as a winner too:
    // leaving the tree is the safe failure — a retry reuses it
    // (git-worktree-add is idempotent) — deleting it is the one that cost a
    // workstream its checkout.
    const winner = await prisma.workstream.findUnique({
      where: { projectId_name: { projectId: project.id, name: wsName } },
      select: { name: true },
    }).catch(() => 'unknown' as const);
    if (winner) {
      console.error(`[WORKSTREAMS] ${project.name}/${wsName}: the row write failed, but the workstream exists (or could not be checked); leaving its worktree alone`);
      return failed();
    }
    const dropBranch = pr ? madeBranch : branchName;
    if (isProjectAgentConnected(projectHost)) {
      await sendForProject(projectHost, 'git-worktree-remove', {
        projectDir: projDir, worktreeName: wsName, branch: dropBranch, force: true,
      }).catch(() => {});
    } else if (!project.instanceId) {
      await gitWorktreeRemoveLocal(projDir, wsName, dropBranch ?? null, true).catch(() => {});
    }
    return failed();
  }

  // The spawn's child by id from here on (AgentSpawn.childWorkstreamId): a later workstream that takes this
  // name isn't the spawn's. Before any launch, so every reader that matches the spawn by id finds it.
  if (spawnId) {
    await prisma.agentSpawn.updateMany({
      where: { id: spawnId, userId: user.id, childProjectId: project.id, childWorkstreamId: null },
      data: { childWorkstreamId: workstream.id },
    }).catch(err => console.warn('[WORKSTREAMS] could not link the spawn to its workstream:', (err as Error).message));
  }

  recordProductEvent('workstream.created', { user: user.id, box: project.instanceId }, {
    provider: provider ?? null, fromPr: !!pr, spawned: !!spawnId,
  });
  // A New session as a worktree of a checkout on the box: timed from now to its first words (services/sessionStartTiming.ts).
  // Only a New session's (it says so), from a fresh fetch or off the checkout, of a chat project; a Lab branch-off isn't timed.
  if (project.instanceId && !system && !spawnId && input.newSession === true) {
    // A New session's worktree doesn't name its provider: it mirrors the project's main agent (the chat runner).
    // Telemetry only: a failed lookup never fails the create.
    let mainProvider: string | null = null;
    if (!provider) {
      try {
        mainProvider = (await prisma.workflow.findFirst({ where: { projectId: project.id, type: 'agent', workstream: { name: 'main' } }, select: { provider: true } }))?.provider ?? null;
      } catch { /* no provider, then */ }
    }
    const chatProvider = provider ?? mainProvider;
    if (chatProvider === CHAT_PROVIDER_ID || chatProvider === CODEX_CHAT_PROVIDER_ID) {
      // The worktree (and any fetch) is made by now: that's its cloneMs, from when the create was asked for.
      noteSessionCreated(project.id, wsName, { userId: user.id, boxId: project.instanceId, placement: 'worktree', provider: chatProvider, boxUp: true, setupDone: true }, createStartedAt);
    }
  }

  // Slack channel for this workstream (#proj-<user>-<project>-<ws>), so /t
  // in that channel routes to this worktree's tmux pair. Fire-and-forget,
  // like project creation. If we know the creator's Slack id, also point
  // the agent session's "needs input" notifications at the new channel.
  // An automation run gets none: one channel per run would be noise.
  if (input.slack !== false) createChannelFor({
    username: project.user.unixUsername,
    projectName: project.name,
    workstream: workstream.name,
    creatorSlackUserId: user.slackUserId ?? undefined,
  }).then(channelId => {
    if (!channelId) return;
    prisma.workstream.update({ where: { id: workstream.id }, data: { slackChannelId: channelId } })
      .catch(err => console.error('[WORKSTREAMS] Failed to save channel ID:', err.message));
    if (user.slackUserId) {
      setNotificationTarget(
        tmux.sessionName(project.user.unixUsername, project.name, 'agent', workstream.name),
        { channel: channelId, userId: user.slackUserId },
        'slack',
        project.instanceId,
      );
    }
  });

  // Mirror main's workflows onto the new workstream so the user can
  // immediately attach a terminal / use the agent on the new branch.
  // Non-fatal: launch failures (agent offline, dirty pane, etc.) surface as
  // warnings on the response; the workflow rows still get created so the
  // poller and reconnect path can pick up later.
  const sessionLaunchWarnings: string[] = [];
  try {
    const mainWs = await prisma.workstream.findUnique({
      where: { projectId_name: { projectId: project.id, name: 'main' } },
    });
    const mainWorkflows = mainWs
      ? await prisma.workflow.findMany({ where: { workstreamId: mainWs.id } })
      : [];
    // The model backend and model go with main's agent;
    // an agent of another provider starts on its own defaults.
    const workflows = mainWorkflows.map(w => {
      const agentProvider = w.type === 'agent' && provider ? provider : w.provider;
      const same = w.type === 'agent' && agentProvider === w.provider;
      // So does its effort (services/effortChoice.ts), as main's model does.
      return { type: w.type, provider: agentProvider, backend: same ? w.backend : null, model: same ? w.model : null, effort: same ? w.effort : null };
    });
    if (provider && !workflows.some(w => w.type === 'agent')) {
      workflows.unshift({ type: 'agent', provider, backend: null, model: null, effort: null });
    }
    for (const mw of workflows) {
      await prisma.workflow.create({
        data: {
          projectId: project.id,
          workstreamId: workstream.id,
          type: mw.type,
          provider: mw.provider,
          backend: mw.backend,
          model: mw.model,
          effort: mw.effort,
        },
      });

      if (mw.type === 'agent') {
        try {
          await ensureAgentSessionsAndLaunch({
            userId: project.userId,
            unixUsername: project.user.unixUsername,
            projectName: project.name,
            provider: resolveAgentProvider(mw.provider, null),
            instanceId: project.instanceId,
            workstream: workstream.name,
            hostHome: project.instance?.hostHome ?? null,
            spawnId,
            firstPrompt,
            backend: mw.backend,
            model: mw.model,
          });
        } catch (e) {
          sessionLaunchWarnings.push(`agent: ${(e as Error).message}`);
        }
      } else {
        // data workflow — paired tmux sessions in the worktree dir
        try {
          const dataSession = tmux.sessionName(project.user.unixUsername, project.name, 'data', workstream.name);
          const ctrlSession = tmux.sessionName(project.user.unixUsername, project.name, 'data-ctrl', workstream.name);
          const wsDir = tmux.projectDirFor(project, workstream.name);
          if (isProjectAgentConnected(projectHost)) {
            await sendForProject(projectHost, 'tmux-create', { sessionName: dataSession, cwd: wsDir });
            await sendForProject(projectHost, 'tmux-create', { sessionName: ctrlSession, cwd: wsDir });
          } else if (!project.instanceId) {
            await tmux.ensureSession(dataSession, wsDir);
            await tmux.ensureSession(ctrlSession, wsDir);
          }
        } catch (e) {
          sessionLaunchWarnings.push(`data: ${(e as Error).message}`);
        }
      }
    }
  } catch (e) {
    sessionLaunchWarnings.push(`mirror: ${(e as Error).message}`);
  }

  const extras: CreatedWorkstreamExtras = {
    ...(sessionLaunchWarnings.length > 0 ? { sessionLaunchWarnings } : {}),
    ...(fetch ? { fetched, baseSha } : {}),
  };
  // Its box gets the project's files (and My files) now if its agent can address them; else on its hello.
  if (filesSpace) void grantSessionFiles(user, project.id);
  return {
    status: 201,
    body: { ...workstream, ...extras },
  };
}

/**
 * Remove one of the user's own workstreams: its sessions, its worktree (git refuses
 * a dirty one without `force`), its branch (best effort; `branch -d` without
 * `force` keeps unmerged work), its row and its Slack channel. Shared by the
 * cookie route and the spawn lifecycle's retire.
 */
export async function removeWorkstreamFor(
  user: Express.User, projectId: string, workstreamId: string,
  /**
   * ownsRun: the caller finishes the automation run row itself (a launch that failed before anything ran); the removal leaves it.
   * keepBranch: leave the branch, as t3's own worktree removal does (the desktop, routes/cliLifecycle.ts).
   * leaveSpawns: the caller retires the spawn of this workstream itself (spawnActions.ts retireSpawn); else its
   * spawns retire with it (services/spawnRemoved.ts).
   */
  opts: { force: boolean; ownsRun?: boolean; keepBranch?: boolean; leaveSpawns?: boolean },
): Promise<RouteResult> {
  const { force } = opts;

  const workstream = await prisma.workstream.findFirst({
    where: { id: workstreamId, projectId },
    include: {
      project: {
        include: {
          user: { select: { unixUsername: true } },
          instance: { select: { hostHome: true } },
        },
      },
      workflows: true,
      askThread: { select: { id: true } },
    },
  });
  if (!workstream || workstream.project.userId !== user.id) {
    return { status: 404, body: { error: 'Workstream not found' } };
  }
  if (workstream.name === 'main') {
    return { status: 400, body: { error: 'Cannot delete the main workstream' } };
  }
  // A Restart's continuation runs in this session's checkout: removing it would take that checkout away.
  const continued = await prisma.workstream.count({ where: { handoffFromWorkstreamId: workstreamId, archived: false } });
  if (continued > 0) {
    // Remove, not archive: hiding it from Files keeps it, and it still runs here (Devin, #2339).
    return { status: 409, body: { error: 'A session that continues this one runs in its checkout; remove that one first', code: 'has-continuation' }, transient: true };
  }

  const { project } = workstream;
  const username = project.user.unixUsername;
  const projDir = projectDirFor(project);
  const projectHost = { userId: project.userId, instanceId: project.instanceId };

  // The chat key is the workstream id, not its name. Stop the turn before
  // the row is deleted and before the worktree goes, so Claude is not still
  // writing into a tree this request is removing.
  const blocked = await revokeChats(
    (type, payload) => sendForProject(projectHost, type, payload),
    isProjectAgentConnected(projectHost),
    project.id,
    [{ id: workstream.id, name: workstream.name }],
  );
  // A turn that would not stop may end on its own: the removal is worth asking for again (runRetire.ts).
  if (blocked) return { status: 409, body: { error: blocked }, transient: true };

  // Stop tmux sessions for any agent workflows attached to this workstream
  // before tearing down the worktree. Data workflows: kill their pair too.
  for (const wf of workstream.workflows) {
    if (wf.type === 'agent') {
      await stopAgentSessions({
        userId: project.userId,
        unixUsername: username,
        projectName: project.name,
        provider: resolveAgentProvider(wf.provider, null),
        instanceId: project.instanceId,
        workstream: workstream.name,
      }).catch(() => {});
    } else {
      await tmux.killSession(tmux.sessionName(username, project.name, 'data', workstream.name)).catch(() => {});
      await tmux.killSession(tmux.sessionName(username, project.name, 'data-ctrl', workstream.name)).catch(() => {});
    }
  }
  // The user's terminal slots belong to the workstream, not to any workflow:
  // a workstream with no agent workflow still has to
  // lose its tabs, and a stopped agent workflow has already killed them (which
  // this tolerates). stopAgentSessions covers slot killing when one runs.
  await stopTerminalSlots({
    userId: project.userId,
    unixUsername: username,
    projectName: project.name,
    instanceId: project.instanceId,
    workstream: workstream.name,
  }).catch(() => {});

  // Remove the worktree from disk before the DB row so a failed `git
  // worktree remove` (typically: dirty worktree without --force) doesn't
  // leave us with an orphan DB row pointing at a still-live worktree. A
  // worktree that is already gone is not a failure (see
  // gitWorktreeRemoveLocal / the agent's git-worktree-remove): the row is
  // the only thing left to clean up, so it must be deletable.
  // The agent (or local exec) also deletes the workstream's branch as a
  // best-effort cleanup, surfacing any failure as a non-fatal warning.
  let branchDeleteWarning: string | null = null;
  // An ask's chat has no worktree, and its `ask` branch is the clone's, not
  // the project's (services/askChat.ts); a thread chat runs in main's checkout
  // on main's branch (services/threadChat.ts): there is nothing in git to remove.
  const ownTree = !isPanelessWorkstream(workstream);
  if (ownTree && isWorkspace(project)) {
    if (!isProjectAgentConnected(projectHost)) return { status: 503, body: { error: 'Box agent is not connected' } };
    if (!projectAgentCapabilities(projectHost).includes(WORKSPACE_CLONE_CAPABILITY)) return { status: 409, body: { error: WORKSPACE_UNSUPPORTED } };
    const repos = await prisma.projectRepo.findMany({ where: { projectId: project.id }, orderBy: { position: 'asc' } });
    const removed = await removeWorkstreamTree(project, repos, workstream, { force, keepBranch: opts.keepBranch });
    if (!removed.ok) return { status: removed.status, body: { error: removed.error }, transient: removed.transient };
    branchDeleteWarning = removed.warnings.length > 0 ? removed.warnings.join('; ') : null;
  } else if (ownTree) try {
    if (isProjectAgentConnected(projectHost)) {
      const result = await sendForProject(projectHost, 'git-worktree-remove', {
        projectDir: projDir,
        worktreeName: workstream.name,
        branch: opts.keepBranch ? undefined : workstream.branch,
        force,
      });
      branchDeleteWarning = result?.branchDeleteWarning ?? null;
    } else if (!project.instanceId) {
      branchDeleteWarning = await gitWorktreeRemoveLocal(
        projDir, workstream.name, opts.keepBranch ? null : workstream.branch, force,
      );
    } else {
      return { status: 503, body: { error: 'Box agent is not connected' } };
    }
  } catch (err) {
    // An agent that timed out or dropped mid-removal may still have removed it: the next attempt settles that, so the
    // failure doesn't count against the worktree the way git's own refusal of it does (runRetire.ts MAX_RETIRE_FAILURES).
    return { status: 409, body: { error: `git worktree remove failed: ${(err as Error).message}` }, transient: err instanceof AgentTransportError };
  }

  // A live automation run in this workstream ends here: the chat was
  // stopped above, and the FK below nulls the run's workstreamId, so the
  // turn-end that follows could no longer find its row (complete.ts looks
  // the run up by that column). A row completion already finished is left
  // alone, and so is the row of a launch the runner is failing itself
  // (ownsRun: nothing ran, and `failed: launch` is its verdict to write).
  if (!opts.ownsRun) {
    const ended = await prisma.automationRun.updateMany({
      where: { workstreamId: workstream.id, state: 'running' },
      data: { state: 'failed', reason: 'interrupted', finishedAt: new Date(), summary: 'the run\'s workstream was removed' },
    });
    if (ended.count > 0) console.log(`[AUTOMATION] ${project.name}: removing ${workstream.name} ended its live run`);
  }

  // Marked gone first: a preview link publish holds this row (FOR SHARE,
  // services/previewLinks.ts scopeLive), so this waits for one in flight,
  // whose link the end below then sees, and any publish after it is refused.
  // Without it a publish between the end and the delete would be
  // cascade-deleted without its end, or hit the foreign key.
  await prisma.workstream.update({ where: { id: workstream.id }, data: { archived: true } });
  // Its preview shares end with it: their rows go
  // with the workstream, so live guests are closed and their profiles
  // forgotten first.
  await endPreviewShares({ workstreamId: workstream.id }, 'workstream-removed', projectHost)
    .catch(err => console.warn(`[PREVIEW-SHARE] ending ${workstream.name}'s shares failed: ${(err as Error).message}`));
  // And its preview audiences, so their links end before the rows cascade away (names stay held, SR19).
  await endPreviewAudiences({ workstreamId: workstream.id }, 'workstream-gone')
    .catch(err => console.warn(`[PREVIEW-AUDIENCE] ending ${workstream.name}'s previews failed: ${(err as Error).message}`));

  // Cascade-deletes attached workflows via the schema FK.
  await prisma.workstream.delete({ where: { id: workstream.id } });
  // Only now, with the removal through: a Codex pane's thread record goes with it.
  for (const wf of workstream.workflows) {
    if (wf.type !== 'agent') continue;
    await forgetCodexPaneThread({
      userId: project.userId, unixUsername: username, projectName: project.name,
      provider: resolveAgentProvider(wf.provider, null), instanceId: project.instanceId, workstream: workstream.name,
    });
  }
  // A spawned session removed by hand retires its spawn, which would otherwise stay listed under its parent.
  if (!opts.leaveSpawns) await retireSpawnsOfRemoved(project.userId, project.id, { id: workstream.id, name: workstream.name });
  // The worktree is gone, so retire its channel (best effort, non-blocking).
  if (workstream.slackChannelId) archiveChannel(workstream.slackChannelId).catch(() => {});
  return { status: 200, body: { ok: true, branchDeleteWarning } };
}


export function workstreamsRouter(): Router {
  const router = Router();

  // GET /api/projects/:projectId/workstreams — list (main first, then alpha by createdAt)
  const list: RequestHandler = async (req, res) => {
    const project = await prisma.project.findFirst({
      where: { id: req.params.projectId, userId: req.user!.id },
    });
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }

    const workstreams = await prisma.workstream.findMany({
      where: { projectId: project.id },
      orderBy: { createdAt: 'asc' },
    });
    res.json(workstreams);
  };

  // POST /api/projects/:projectId/workstreams — create a new workstream
  // Body: { name, branch?, baseRef?, fetch?: { remoteBranch, fullAccess? }, session?: { readOnly?, orchestrator? } }
  // (createWorkstreamBody, browserSessionChoices, createWorkstreamFor)
  const create: RequestHandler = async (req, res) => {
    const allowFetch = await browserFetchAllowed(req.user!, req.body);
    const chatSpace = await browserChatSpace(req.user!, req.body);
    const sessionChoices = browserSessionChoices(req.body);
    sendResult(res, await createWorkstreamFor(req.user!, req.params.projectId, {
      ...createWorkstreamBody(req.body, { allowFetch }), ...(chatSpace ? { chatSpace } : {}), ...(sessionChoices ? { sessionChoices } : {}),
      ...((req.body as { newSession?: unknown } | undefined)?.newSession === true ? { newSession: true } : {}),
    }));
  };

  // POST /api/projects/:projectId/workstreams/:id/rename { name }
//
// Renames the row, the worktree directory and the tmux session pair(s) — the
// git branch is left alone (services/workstreamRename.ts explains). Whatever
// runs in the panes keeps running; the agent inside only notices on its next
// restart (its transcript dir is keyed on the cwd it started with, so the
// context badge pauses until then).
//
// Order: row first, because the DB write is the step that can lose a race
// (unique name) and it is the one we can undo. Then git — if it refuses
// (dirty worktree lock, name collision on disk) the row is put back and
// nothing else has moved. tmux/status/notification re-keying come last and
// are best effort per session.
  /**
   * Archive a session from a space's Files, or bring it back (chat-nested-agents-enabled):
   * `{ archived: boolean }` sets or clears
   * explorerArchivedAt. Only Files' list reads it, so nothing on the box is touched and a
   * parked box doesn't refuse it. Owner only, like rename.
   */
  const explorerArchive: RequestHandler = async (req, res) => {
    const archived = (req.body ?? {}).archived;
    if (typeof archived !== 'boolean') { res.status(400).json({ error: 'archived must be true or false' }); return; }
    const workstream = await prisma.workstream.findFirst({
      where: { id: req.params.id, projectId: req.params.projectId, archived: false },
      select: { id: true, project: { select: { userId: true } } },
    });
    if (!workstream || workstream.project.userId !== req.user!.id) {
      res.status(404).json({ error: 'Workstream not found' }); return;
    }
    const row = await prisma.workstream.update({
      where: { id: workstream.id },
      data: { explorerArchivedAt: archived ? new Date() : null },
      select: { id: true, explorerArchivedAt: true },
    });
    res.json(row);
  };

  const renameWorkstream: RequestHandler = async (req, res) => {
    const workstream = await prisma.workstream.findFirst({
      where: { id: req.params.id, projectId: req.params.projectId },
      include: {
        project: { include: { user: { select: { unixUsername: true } }, instance: { select: { hostHome: true } } } },
        workflows: { select: { type: true, provider: true } },
        askThread: { select: { id: true } },
      },
    });
    if (!workstream || workstream.project.userId !== req.user!.id) {
      res.status(404).json({ error: 'Workstream not found' }); return;
    }
    if (workstream.askThread) {
      res.status(400).json({ error: 'An ask\'s conversation keeps the name of its thread' }); return;
    }
    // Its name is its thread's (services/threadChat.ts), and it has no worktree to move; its title renames as any chat's.
    if (isThreadChatWorkstreamName(workstream.name)) {
      res.status(400).json({ error: 'A desktop thread\'s session keeps the name of its thread' }); return;
    }
    // A Restart's continuation has no worktree or pane to move: it runs in its source's checkout (Bugbot, #2339).
    if (workstream.handoffFromWorkstreamId) {
      res.status(400).json({ error: 'A session continued from a handoff keeps its name; rename its title instead' }); return;
    }
    const v = validateWorkstreamRename(workstream.name, (req.body ?? {}).name);
    if (!v.ok) { res.status(400).json({ error: v.error }); return; }
    const to = v.name;
    const from = workstream.name;
    const { project } = workstream;
    if (!projectKindTraits(project.kind).canBranchOff) { res.status(400).json({ error: kindRefusal(project.kind, 'rename a workstream') }); return; }
    const workspace = isWorkspace(project);
    if (workspace && !project.instanceId) { res.status(409).json({ error: 'A project with several repositories can only be renamed on its box' }); return; }

    const username = project.user.unixUsername;
    const projDir = projectDirFor(project);
    const projectHost = { userId: project.userId, instanceId: project.instanceId };
    const connected = isProjectAgentConnected(projectHost);
    if (!connected && project.instanceId) { res.status(503).json({ error: 'Box agent is not connected' }); return; }
    const repos = workspace ? await prisma.projectRepo.findMany({ where: { projectId: project.id }, orderBy: { position: 'asc' } }) : [];
    if (workspace) {
      const refusal = workspaceRenameRefusal({ capabilities: projectAgentCapabilities(projectHost), repos });
      if (refusal) { res.status(refusal.status).json({ error: refusal.error, ...(refusal.code ? { code: refusal.code } : {}) }); return; }
    }

    // 1. The row (unique on projectId+name; a clash surfaces here, before anything moves).
    try {
      await prisma.workstream.update({ where: { id: workstream.id }, data: { name: to } });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        res.status(409).json({ error: 'A workstream with that name already exists' }); return;
      }
      throw err;
    }
    // The asks this workstream sent are told back to it by name (askNoticeSweep), so they follow
    // it now, with the row: were they left on the old name while the folder moves, the sweep would
    // find no such workstream and settle their notices as gone. Best effort, like the spawn rows.
    let noticeIds: string[] = [];
    try {
      noticeIds = (await prisma.agentMessage.findMany({
        where: { senderUserId: project.userId, notifyProjectId: project.id, notifyWorkstream: from },
        select: { id: true },
      })).map(m => m.id);
      if (noticeIds.length) await prisma.agentMessage.updateMany({ where: { id: { in: noticeIds } }, data: { notifyWorkstream: to } });
    } catch (e) {
      console.warn('[WORKSTREAMS] rename: could not carry ask notices to the new name:', (e as Error).message);
      noticeIds = [];
    }
    const revertRow = async () => {
      await prisma.workstream.update({ where: { id: workstream.id }, data: { name: from } }).catch(e =>
        console.error('[WORKSTREAMS] rename: failed to revert row after git error:', (e as Error).message));
      if (noticeIds.length) {
        await prisma.agentMessage.updateMany({ where: { id: { in: noticeIds } }, data: { notifyWorkstream: from } }).catch(e =>
          console.error('[WORKSTREAMS] rename: failed to revert ask notices after git error:', (e as Error).message));
      }
    };

    // 2. The worktree directory. A multi-repo workstream's root holds a
    // worktree of each repository: the box moves the root and repairs each
    // one, or moves nothing (agent/workspace.js moveWorkstreamRoot).
    // The box carries the worktree's Claude and pi conversations to its new folder (services/renameConversations.ts).
    const conversations = await carriesConversations(req.user!, projectHost);
    const carry = conversations ? { conversations: true } : {};
    try {
      if (workspace) {
        const listed = await workstreamGuideRepos(projectHost, projectDirFor(project, from), repos);
        const answer = await sendForProject(projectHost, 'workspace-move', {
          root: projDir,
          fromDir: projectDirFor(project, from),
          toDir: projectDirFor(project, to),
          repos: repos.map(r => r.name),
          guides: workspaceGuideWrites({
            project: project.name, repos: listed, workstreams: [{ name: to, branch: workstream.branch }], dirFor: ws => projectDirFor(project, ws),
          }),
          ...carry,
        }, 60_000);
        if (conversations) afterConversationsMoved(project.userId, projectHost, answer);
      } else if (connected) {
        const answer = await sendForProject(projectHost, 'git-worktree-move', { projectDir: projDir, from, to, ...carry });
        if (conversations) afterConversationsMoved(project.userId, projectHost, answer);
      } else {
        await execAsync(
          `git -C ${shellEscape(projDir)} worktree move ${shellEscape(`${projDir}/.worktrees/${from}`)} ${shellEscape(`${projDir}/.worktrees/${to}`)}`,
        );
      }
    } catch (err) {
      await revertRow();
      const msg = (err as Error).message;
      // An agent that predates this RPC answers "Unknown command"; say so plainly.
      if (/Unknown command/i.test(msg)) {
        res.status(501).json({ error: 'This box\'s agent is too old to rename workstreams; update termag on the box and restart its agent' });
        return;
      }
      res.status(409).json({ error: workspace ? `The workstream folder could not be moved: ${msg}` : `git worktree move failed: ${msg}` });
      return;
    }

    // The spawn rows that name it: child, parent, foster, orphan home.
    await renameSpawnWorkstream({ id: project.userId, unixUsername: username }, project, from, to, { since: workstream.createdAt });

    // 3. The tmux sessions.
    const plan = planSessionRenames(username, project.name, from, to, workstream.workflows.map(w => w.type));
    const needsBridge = workstream.workflows.some(wf =>
      wf.type === 'agent' && PROVIDERS[resolveAgentProvider(wf.provider, null)]?.needsBridge);
    let agentOutcome: 'renamed' | 'absent' | 'failed' = 'absent';
    for (const r of plan) {
      // 'renamed' — the live session now has the new name; 'absent' — there was
      // no session (a pair can be only partly alive); 'failed' — tmux refused
      // (e.g. a stale session already holds the new name). Only a real rename
      // carries the status over: otherwise the still-running old session would
      // hand its live status to an unrelated one.
      let outcome: 'renamed' | 'absent' | 'failed' = 'failed';
      try {
        if (connected) {
          // The agent's tmux-rename-session wraps `from` with `=` itself (an
          // exact match), so `from` goes as the plain name here.
          // The checkouts too: a Codex pane's thread record stays bound to its
          // worktree across the move (agent/codex-pane-threads.js); an older
          // agent ignores them.
          const r2 = await sendForProject(projectHost, 'tmux-rename-session', { from: r.from, to: r.to, fromDir: projectDirFor(project, from), toDir: projectDirFor(project, to) });
          outcome = r2?.renamed === false ? 'absent' : 'renamed';
        } else if (!(await tmux.hasSession(r.from))) {
          outcome = 'absent';
        } else {
          await tmux.renameSession(r.from, r.to);
          outcome = 'renamed';
          renamePollerSession(r.from, r.to, username, r.role === 'agent' ? workstream.id : undefined); // its Cursor estimate follows (tmuxPoller.ts)
        }
      } catch (err) {
        console.warn(`[WORKSTREAMS] rename: tmux rename ${r.from} → ${r.to} failed: ${(err as Error).message}`);
      }
      if (r.role === 'agent') agentOutcome = outcome;
      if (r.role === 'agent' && outcome === 'renamed' && needsBridge && connected) {
        // The old bridge is keyed on (and posts under) the old name; stop it
        // before the status entry moves, or a post in between would recreate
        // the old key as a ghost. Stopped only now, after tmux agreed to the
        // rename, so a refused rename leaves the old bridge serving the pane.
        await sendForProject(projectHost, 'codex-session-stop', { sessionName: r.from }, CODEX_SESSION_STOP_TIMEOUT_MS).catch(() => {});
      }
      if (outcome === 'renamed') {
        moveStatus(r.from, r.to, project.instanceId);
        notifyStatusChange(r.from, project.instanceId);
        notifyStatusChange(r.to, project.instanceId);
      }
      // Slack/Discord "needs input" routing is keyed on the session name too;
      // it belongs to the workstream, so it follows even when no session was
      // alive to rename (the next launch creates it under the new name).
      if (outcome !== 'failed') await renameNotificationTargets(r.from, r.to, project.instanceId);
    }

    // 4. Bridge-backed providers (Codex) bake the session name into the
    // bridge's argv, so the renamed pane needs a fresh bridge under the new
    // name (the old one was stopped above). Its start takes the pane over
    // (C-c, clear, relaunch), so Codex restarts on the same thread; plain-pane
    // providers keep running. Started directly rather than via ensureAgentSessionsAndLaunch,
    // whose probe would see Codex in the foreground and skip the launch.
    if (connected && needsBridge && agentOutcome === 'renamed') {
      await sendForProject(projectHost, 'codex-session-start', {
        sessionName: tmux.sessionName(username, project.name, 'agent', to),
        cwd: projectDirFor(project, to),
        project: project.name,
        workstream: to,
        // The same conversation: the box's record of the pane's thread followed
        // the tmux rename (agent/codex-pane.js). An older agent starts fresh,
        // and so does every pane with codex-pane-thread-resume-enabled off.
        ...(await codexThreadFields(project.userId, project.instanceId, workstream.id)),
      }, CODEX_SESSION_START_TIMEOUT_MS).catch(e => console.error('[WORKSTREAMS] rename: bridge relaunch failed:', (e as Error).message));
    }

    const updated = await prisma.workstream.findUnique({ where: { id: workstream.id } });
    res.json(updated);
  };

// POST /api/projects/:projectId/workstreams/:id/agent  { provider, backend?, model? }
  //
  // Switch the agent one workstream runs: rewrite its agent Workflow's provider,
  // stop what runs in its agent pane, and launch the new agent there — the
  // same state as if the workstream had been created with that agent. The
  // ctrl shell and Review pane are left alone. Without this the only way to
  // change agents was to start a different CLI by hand, which left the row
  // saying the old one: the badge stayed wrong, and an agent reconnect would
  // relaunch the OLD agent's resume command into the pane.
  //
  // `backend` is the model backend to run it on and `model` the model to start
  // on: null or absent is the
  // default. A change of backend or model alone is a switch too.
  //
  // Order: row first (cheap to undo), then the pane — a box that refuses the
  // stop gets the row put back, so nothing has moved. The launch comes last; a
  // failed launch leaves the new provider recorded and the pane at a shell,
  // which is what the next reconnect (or a re-try) repairs.
  const switchAgent: RequestHandler = async (req, res) => {
    const requested = (req.body ?? {}).provider;
    if (typeof requested !== 'string' || !isSelectableProvider(requested)) {
      res.status(400).json({ error: 'Choose one of the offered agents' }); return;
    }
    const rawBackend = (req.body ?? {}).backend;
    const backend: string | null = rawBackend == null || rawBackend === '' ? null : rawBackend;
    if (backend !== null && (typeof backend !== 'string' || !isBackendFor(requested, backend))) {
      res.status(400).json({ error: `${PROVIDERS[requested].displayName} cannot run on that model backend` }); return;
    }
    const rawModel = (req.body ?? {}).model;
    let model: string | null = rawModel == null || rawModel === '' ? null : rawModel;
    // Fireworks only while the viewer is offered it, with or without a model named (the flag's default).
    if (backend === 'vercel' && !await vercelOfferedTo(req.user!)) {
      res.status(403).json({ error: 'Vercel AI Gateway is off for you.' }); return;
    }
    const fireworks = backend === 'fireworks' ? await fireworksOfferedTo(req.user!) : null;
    if (backend === 'fireworks' && !fireworks) {
      res.status(400).json({ error: 'Fireworks models are not on for you' }); return;
    }
    const vercel = backend === 'vercel' && model !== null ? await vercelCatalog() : [];
    if (model !== null && (typeof model !== 'string' || !isModelFor(requested, backend, model, fireworks, process.env, vercel))) {
      res.status(400).json({ error: `That model is not offered for ${PROVIDERS[requested].displayName} on this backend` }); return;
    }
    // Store the id Termag sends: Auto's canonical resource id is `auto`.
    model = normalizeModelChoice(backend, model);
    const workstream = await prisma.workstream.findFirst({
      where: { id: req.params.id, projectId: req.params.projectId },
      include: {
        project: {
          include: {
            user: { select: { unixUsername: true, defaultAgentProvider: true } },
            instance: { select: { hostHome: true } },
          },
        },
        workflows: { select: { id: true, type: true, provider: true, backend: true, model: true } },
      },
    });
    if (!workstream || workstream.project.userId !== req.user!.id) {
      res.status(404).json({ error: 'Workstream not found' }); return;
    }
    // A Restart's continuation has no pane of its own: an agent switch would make one, and a worktree under its
    // name beside the checkout it shares. It picks its agent or model per message, as any chat (Bugbot, #2339).
    if (workstream.handoffFromWorkstreamId) {
      res.status(400).json({ error: 'A session continued from a handoff picks its agent or model in its composer' }); return;
    }
    const { project } = workstream;
    if (!projectKindTraits(project.kind).canSwitchAgent) {
      res.status(400).json({ error: project.kind === 'metaterm' ? 'MetaTerm always runs Claude' : kindRefusal(project.kind, 'switch agents: its runs are Claude in the chat runner') }); return;
    }
    // Fireworks reaches an agent only through a box's delivered credentials (services/credentialDelivery.ts).
    if (backend === 'fireworks' && !project.instanceId) {
      res.status(400).json({ error: 'Fireworks models run only on a box' }); return;
    }
    const projectHost = { userId: project.userId, instanceId: project.instanceId };
    if (backend === 'vercel') {
      if (project.instanceId && !isProjectAgentConnected(projectHost)) {
        res.status(503).json({ error: 'Box agent is not connected' }); return;
      }
      const check = await vercelLaunchFor(project.userId, project.instanceId, projectAgentCapabilities(projectHost), model);
      if (!check.ok) { res.status(check.status).json(check.body); return; }
    }
    const wf = workstream.workflows.find(w => w.type === 'agent');
    if (!wf) {
      // Start agent: a workstream left with none (an un-archived project
      // whose checkout was checked late, or rows restored by hand) gets one,
      // continuing the checkout's last conversation.
      if (project.instanceId && !isProjectAgentConnected({ userId: project.userId, instanceId: project.instanceId })) {
        res.status(503).json({ error: 'Box agent is not connected' }); return;
      }
      try {
        const launch = await startWorkstreamAgent({
          projectId: project.id,
          workstreamId: workstream.id,
          userId: project.userId,
          unixUsername: project.user.unixUsername,
          projectName: project.name,
          instanceId: project.instanceId,
          hostHome: project.instance?.hostHome ?? null,
          workstream: workstream.name,
          provider: requested,
          backend,
          model,
        });
        if (launch === 'no-checkout') {
          res.status(409).json({ error: `There is no checkout for ${workstream.name} on the box, so there is nothing to start the agent in` });
          return;
        }
        res.json({ ok: true, provider: requested, backend, model, changed: true, launch, warning: startWarning(launch, requested) });
      } catch (err) {
        res.status(502).json({ error: `Could not start ${PROVIDERS[requested]?.displayName ?? requested}: ${(err as Error).message}` });
      }
      return;
    }

    const from = resolveAgentProvider(wf.provider, project.user.defaultAgentProvider);
    if (from === requested && (wf.backend ?? null) === backend && (wf.model ?? null) === model) {
      res.json({ ok: true, provider: requested, backend, model, changed: false }); return;
    }

    if (project.instanceId && !isProjectAgentConnected(projectHost)) {
      res.status(503).json({ error: 'Box agent is not connected' }); return;
    }
    const ctx = {
      userId: project.userId,
      unixUsername: project.user.unixUsername,
      projectName: project.name,
      instanceId: project.instanceId,
      workstream: workstream.name,
      hostHome: project.instance?.hostHome ?? null,
    };
    const session = tmux.sessionName(ctx.unixUsername, project.name, 'agent', workstream.name);

    // 1. The row.
    await prisma.workflow.update({ where: { id: wf.id }, data: { provider: requested, backend, model } });

    // 2. The pane.
    try {
      await stopAgentPane({ ...ctx, provider: from });
    } catch (err) {
      await prisma.workflow.update({ where: { id: wf.id }, data: { provider: wf.provider, backend: wf.backend, model: wf.model } }).catch(e =>
        console.error('[WORKSTREAMS] switch agent: failed to revert row:', (e as Error).message));
      res.status(502).json({ error: `Could not stop ${PROVIDERS[from]?.displayName ?? from}: ${(err as Error).message}` });
      return;
    }

    // 3. The old agent's status: not_running ends its working-time span (booked
    // to the old provider) and drops its rate-limit badge, so the row does not
    // show a stale "working" until the new agent's first post. What the old
    // agent left that the merge would otherwise carry over goes too: a pending
    // "PR opened" prompt (explicit null) and its context reading (only
    // clearable as a metadata write — setStatus keeps it via `??`). The Review
    // pane's ring state stays: that pane is still running.
    setStatus(session, 'not_running', { milestone: null }, undefined, project.instanceId);
    clearMilestoneTimer(session, project.instanceId);
    updateStatusMeta(session, { contextTokens: undefined }, project.instanceId);
    notifyStatusChange(session, project.instanceId);

    // 4. The new agent, as a first launch (not a resume: its last session in
    // this directory, if any, is not what was running a moment ago). The pane
    // was just recreated, so anything but 'launched' means the agent was NOT
    // typed into it — say so instead of reporting a plain success.
    try {
      const launch = await ensureAgentSessionsAndLaunch({ ...ctx, provider: requested, backend, model });
      res.json({ ok: true, provider: requested, backend, model, changed: true, launch, warning: launchWarning(launch, requested) });
    } catch (err) {
      res.status(502).json({
        error: `Switched to ${PROVIDERS[requested]?.displayName ?? requested}, but it did not start: ${(err as Error).message}`,
        provider: requested,
      });
    }
  };

// DELETE /api/projects/:projectId/workstreams/:id
  //   ?force=1 — pass --force to git worktree remove (drops dirty changes)
  const remove: RequestHandler = async (req, res) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    sendResult(res, await removeWorkstreamFor(req.user!, req.params.projectId, req.params.id, { force }));
  };

  router.get('/projects/:projectId/workstreams', requireAuth, asyncHandler(list));
  router.post('/projects/:projectId/workstreams', requireAuth, refuseParkedBox('projectId'), refuseUnreadySetup('projectId'), asyncHandler(create));
  router.delete('/projects/:projectId/workstreams/:id', requireAuth, refuseParkedBox('projectId'), asyncHandler(remove));
  router.post('/projects/:projectId/workstreams/:id/rename', requireAuth, refuseParkedBox('projectId'), asyncHandler(renameWorkstream));
  router.post('/projects/:projectId/workstreams/:id/explorer-archive', requireAuth, asyncHandler(explorerArchive));
  router.post('/projects/:projectId/workstreams/:id/agent', requireAuth, refuseParkedBox('projectId'), refuseUnreadySetup('projectId'), asyncHandler(switchAgent));

  return router;
}
