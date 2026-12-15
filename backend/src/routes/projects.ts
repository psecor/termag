import { Router, RequestHandler } from 'express';
import { WorkflowType } from '@prisma/client';
import { prisma } from '../db';
import { CHAT_PROVIDER_ID, PROVIDERS, PROVIDER_IDS, SELECTABLE_PROVIDER_IDS, isBackendFor, isChatRunnerProvider, isLaunchableChatProvider, isSelectableProvider } from '../providers/registry';
import { isModelFor, normalizeModelChoice } from '../services/modelChoices';
import { effortChoiceOn, effortsFor, parseEffortChoice } from '../services/effortChoice';
import { CHAT_CODEX_FLAG, CODEX_CHAT_PROVIDER_ID } from '../services/codexChatModel';
import { SELFHOST_BACKEND, SELFHOST_CHAT_PROVIDER, selfhostConfig } from '../services/selfhost';
import { selfhostAllowed } from '../services/selfhostGrant';
import { codexAstraOn } from '../services/codexModelFlag';
import { findVercelCodexModel, isVercelCodexModel } from '../services/vercelCodex';
import { fireworksOfferedTo } from '../services/fireworksFlag';
import { vercelOfferedTo } from '../services/vercelGateway';
import { VERCEL_DEFAULT_MODEL, vercelCatalog, vercelModel } from '../services/vercelModels';
import { requireAuth, requireAuthOrAgentToken } from '../middleware/auth';
import { parseBulkPinBody } from './bulkPin';
import { planUnarchiveLaunches } from './unarchive';
import { renameSpawnProject } from '../services/spawnRenames';
import { buildCloneCommand, parseRepoUrl, PROJECT_TEMPLATES, templateForRepoUrl } from '../services/projectTemplates';
import {
  ARCHIVED_NAME_TAKEN,
  archivedAsideName,
  archivedLookups,
  archivedRepoConflict,
  isBranchName,
  parseArchivedNameChoice,
  recordedBranch,
  type ArchivedNameChoice,
} from '../services/repoCreate';
import { isReservedProjectName, RESERVED_NAME_ERROR } from './projectNames';
import * as tmux from '../services/tmux';
import {
  isAgentConnected,
  isProjectAgentConnected,
  projectAgentCapabilities,
  sendForProject,
  sendToAgent,
} from '../services/agentRegistry';
import { getAllStatuses, moveStatus, setStatus, notifyStatusChange } from '../services/status';
import { renamePollerSession } from '../services/tmuxPoller';
import { statusKey } from '../services/statusKey';
import { createProjectChannel } from '../slack/channels';
import { setNotificationTarget } from '../slack/lts';
import { rename } from 'fs/promises';
import { ensureAgentSessionsAndLaunch, resolveAgentProvider, stopAgentSessions, stopTerminalSlots, CODEX_SESSION_STOP_TIMEOUT_MS } from '../services/agentRuntime';
import { claimUpdateRunning } from '../services/claimUpdateGate';
import { parseClaudeChatModel } from '../services/claudeChatModel';
import { replaySessionIdFrom } from '../services/launchCommand';
import { ensureMainWorkstream } from '../services/workstreams';
import { adoptWorkstreamAgent } from '../services/workstreamAgent';
import { agentView, applySetupEvent } from '../services/projectClone';
import { cloneRoute, GOING_DOWN_BOX_STATUSES, needsBoxRelaunch, WAKEABLE_BOX_STATUSES, waitsForBoxAgent } from '../services/projectSetup';
import { BOX_PLACEMENT_FLAG } from '../services/boxPlacement';
import { boolVariation } from '../services/featureFlags';
import { uniqueName } from '../services/agentSpawn';
import { claimedJustNow, noteSessionCreated, placementFor } from '../services/sessionStartTiming';
import { sessionWakes } from '../services/sessionBoxWake';
import { ensureHostSetup, hostAgentUnavailableResponse } from '../services/hostSetup';
import { askChatPaneRefusal, assertSessionAccess, SessionAccessError } from '../services/sessionAccess';
import { historyFor } from './paneHistory';
import { powerStateError } from '../services/boxPowerPolicy';
import { isSetupOff, setupOffRefusal } from '../services/boxSetup';
import { refuseParkedBox } from '../middleware/parkedBox';
import { refuseUnreadySetup } from '../middleware/unreadySetup';
import { RouteResult, sendResult } from './routeResult';
import { boxRenameError, boxRenameRpcError, renameSessionPairs } from './projectRename';
import { afterConversationsMoved, carriesConversations } from '../services/renameConversations';
import { isAdminUser } from '../services/admin/adminAccess';
import { revokeChats } from '../services/chatRevoke';
import { checkoutOf } from '../services/chatGitState';
import { sessionIconOf, type SessionIconRow } from '../services/sessionIcons';
import { LISTED_PROJECT_KINDS, PROJECT_KINDS, isProjectKind, kindRefusal, projectKindTraits, type ProjectKind } from '../services/projectKind';
import { recordProductEvent } from '../services/productEvents';
import { notifyOnSuccess, notifyWorkspaceChange } from '../services/workspaceEvents';
import { endPreviewShares } from '../services/previewShares';
import { endPreviewAudiences } from '../services/previewAudience';
import { guideRepos, isWorkspace, planWorkspaceRepos, projectRepoKeys, workspaceBoxRefusal, workspaceGuideWrites, workspaceRenameRefusal, WORKSPACE_UNSUPPORTED } from '../services/projectRepos';
import { prismaEnvironmentStore, withEnvironmentRepos, type ProjectEnvironmentFile } from '../services/environments';
import { freezeEnvironmentFile } from '../services/projectEnvironment';
import { MULTI_REPO_DISABLED_CODE, multiRepoEnabled } from '../services/multiRepoFlag';
import { attachCheckout, checkRequestedUserProject, createRepoUrls, ensureUserProjects, findProjectForCheckout, projectsForLookup, repoSetKeyForUrls, userProjectsEnabled } from '../services/userProjects';
import { dispatchWorkspace, retryWorkspace, workstreamGuideRepos } from '../services/workspaceSetup';
import { addProjectRepo, listProjectRepos } from './projectRepos';
import { mainUseKey, usedMains } from '../services/workstreamUse';
import { chatSpaceFor, fixedOnCreate, fixListedChatSpaces, resolveChatSpaceChoice } from '../services/chatSpace';
import { grantSessionFiles, projectFilesEnabled, sessionSpaceChoice } from '../services/projectFiles';
import { asyncHandler } from '../middleware/errors';
import { teamArchiveHold, unarchiveUnlessHeld } from '../services/teamArchiveHold';


const CAPTURE_MIN_INTERVAL_MS = 1000;
// A multi-repo rename runs `git worktree repair` in each repository on the box.
const WORKSPACE_RENAME_TIMEOUT_MS = 60_000;
// A project-rename on the box first stops any Codex bridge still up (in
// parallel, each bounded at 7 s) before it moves sessions and folders.
const PROJECT_RENAME_TIMEOUT_MS = 30_000;
const captureRateLimits = new Map<string, number>();

function normalizeProvider(provider?: string | null, fallback?: string | null): string {
  if (provider && PROVIDER_IDS.includes(provider)) return provider;
  return resolveAgentProvider(undefined, fallback);
}

// Make sure a data workflow's two tmux sessions exist on the project's
// host: via the box / legacy agent when connected, else directly on the
// orchestrator for legacy projects. Box-pinned projects with no connected
// agent fail loudly — the orchestrator can't see the box's tmux server.
export async function ensureDataSessions(
  projectHost: { userId: string; instanceId: string | null },
  unixUsername: string,
  projectName: string,
  workstream: string,
  hostHome: string | null,
): Promise<void> {
  const mainSession = tmux.sessionName(unixUsername, projectName, 'data', workstream);
  const ctrlSession = tmux.sessionName(unixUsername, projectName, 'data-ctrl', workstream);
  const projDir = tmux.projectDirFor(
    { name: projectName, user: { unixUsername }, instance: { hostHome } },
    workstream,
  );

  if (isProjectAgentConnected(projectHost)) {
    await sendForProject(projectHost, 'tmux-create', { sessionName: mainSession, cwd: projDir });
    await sendForProject(projectHost, 'tmux-create', { sessionName: ctrlSession, cwd: projDir });
  } else if (!projectHost.instanceId) {
    await tmux.ensureProjectDir(unixUsername, projectName);
    await tmux.ensureSession(mainSession, projDir);
    await tmux.ensureSession(ctrlSession, projDir);
  } else {
    throw new Error('Box agent not connected');
  }
}

export interface CreateProjectInput {
  name?: string;
  description?: string;
  color?: string;
  /** `backend` and `model`: the model backend the agent runs on and the model it
   *  starts on; absent = the defaults. */
  initialAgent?: { enabled?: boolean; provider?: string; backend?: string | null; model?: string | null;
    /** The effort its chat turns run at (`project create --effort`, services/effortChoice.ts); absent = the model's default. */
    effort?: string | null };
  instanceId?: string | null;
  /** Start the project as a clone of this GitHub repo (services/projectTemplates.ts). */
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /**
   * Two or more repositories: a multi-repo (workspace) project on a box whose
   * agent has workspace-clone-v1. Behind
   * multi-repo-projects-enabled; exclusive with repoUrl.
   */
  repos?: Array<{ url?: unknown; name?: unknown; defaultBranch?: unknown }> | null;
  /**
   * An environment's name: the project holds that
   * environment's repositories, as repoUrl (one) or repos (two or more) would
   * (services/environments.ts projectSourceFor). Exclusive with both.
   */
  environment?: string | null;
  /** Set from `environment` by withEnvironmentRepos, never from a request: the file the box runs (Project.environmentFile). */
  environmentFile?: ProjectEnvironmentFile | null;
  /**
   * With an environment, required: the checkouts the person was shown (and
   * any Full access was granted for), in order: `{ repo: owner/name, branch? }`
   * (or a bare owner/name for its default branch). An ask of the project
   * runs them without asking whenever it comes. The create
   * resolves the environment once and refuses (409 environment_repos_changed)
   * when that isn't them (services/environments.ts withEnvironmentRepos).
   */
  environmentRepos?: unknown;
  /**
   * Set by createProjectFor from the environment it resolved: never read from
   * a body (it is overwritten there). The project's asks are capped below
   * bypassPermissions when it is set (services/askService.ts askModeFor).
   */
  environmentId?: string | null;
  /**
   * The session replay (id) the browser sent this from, if a recorder is wired in.
   * The agent launch types it so the session's Claude Code spans are filed
   * under that replay (services/launchCommand.ts); anything that is not an
   * id is ignored, never an error.
   */
  replaySessionId?: string | null;
  /** The agent spawn this project is for (routes/spawns.ts): its first launch starts on that brief. */
  spawnId?: string | null;
  /** The creator trusts the repository for the simple UI's chat (services/chatTrust.ts). */
  chatTrusted?: boolean;
  /**
   * Simple-UI chat only: opus, sonnet or haiku; unset is no tier, which
   * launches on Sonnet (services/claudeChatModel.ts resolvedChatTier). The
   * chat's first model when initialAgent names none: kept on main's agent row
   * like any model (services/claudeChatModel.ts).
   */
  claudeModel?: string | null;
  /**
   * Simple-UI chat only: "Act as an orchestrator". Kept only for a trusted
   * chat, since an untrusted turn has no Skill tool or Bash (services/chatRunner.ts).
   */
  chatOrchestrator?: boolean;
  /**
   * The project's kind (services/projectKind.ts). Only termag's own callers
   * set it (routes/automations.ts makes 'automation' projects); the cookie
   * route drops it, so a browser body cannot make anything but a normal one.
   */
  kind?: ProjectKind;
  /**
   * The browser created the box for this project just before, and says whether
   * the warm pool answered (POST /api/instances `claimed`). Telemetry only
   * (the project.created event's warmClaimed); absent when no box was made.
   */
  warmClaimed?: boolean;
  /**
   * New session's space for the chat (services/chatSpace.ts): a space name,
   * or null for "No space". Absent, the chat gets its box's first granted
   * space at first use, as every chat made another way does.
   */
  chatSpace?: string | null;
  /**
   * The answer to a 409 ARCHIVED_NAME_TAKEN: an archived project holds the
   * name on this box (services/repoCreate.ts ArchivedNameChoice).
   */
  archivedName?: ArchivedNameChoice | null;
  /**
   * The project this checkout is for,
   * read only under user-projects-enabled: the caller's own, unarchived, with
   * exactly the repositories this create clones (404, or 409
   * user_project_archived / user_project_repos_mismatch). Absent, the checkout
   * joins the caller's project for its repo set, or a new one.
   */
  userProjectId?: unknown;
}

/** The project a create's repositories would join, as attachCheckout finds it (their personal one first, then a team one), or none. */
async function userProjectForRepos(userId: string, input: { repoUrl?: unknown; repos?: unknown }): Promise<string | null> {
  const urls = createRepoUrls(input);
  if (!urls || urls.length === 0) return null;
  return findProjectForCheckout(await projectsForLookup(prisma, userId), repoSetKeyForUrls(urls))?.id ?? null;
}

/**
 * `opts.managedKind`: termag's own caller making a project of a kind no person may make by hand
 * (services/spaceSlack/orchestratorPrisma.ts, `space-orchestrator`). Never read from a body: the kind is kept only
 * when it equals this, an archived project is brought back only if it already is that kind, and one brought back
 * gets the input's trust and orchestrator flags again, since termag, not a checkout, decides what it runs.
 */
export interface CreateProjectOptions {
  managedKind?: ProjectKind;
  automationHomeProjectId?: string;
  /**
   * termag's own caller wants a new checkout only (routes/cliLaunchPrisma.ts, `termag launch`), as a create that names
   * its project does: an archived checkout of that name on the box answers 409 CHECKOUT_NAME_TAKEN, and one on another
   * box is never brought over (createProjectRow `fresh`).
   */
  fresh?: boolean;
  /**
   * termag's own caller (services/agentProcesses/backing.ts, a process's checkout) makes an automation's project on a
   * parked box and wakes it whatever box-wake-on-action-enabled says, as the automation's own runs wake it (wakeBox).
   * Never from a request body; a quarantined box is still refused.
   */
  wakesParkedBox?: boolean;
}

/** The kinds a person makes through POST /api/projects (projectKind.ts creatableByHand): the only ones their create un-archives. */
const HAND_MADE_KINDS: ProjectKind[] = PROJECT_KINDS.filter(k => projectKindTraits(k).creatableByHand);

export async function createProjectFor(user: Express.User, input: CreateProjectInput, opts: CreateProjectOptions = {}): Promise<RouteResult> {
  // Older simple-UI clients ask to start Claude Code on Vercel. The same Gateway pick now starts a Codex chat.
  // An automation keeps the Vercel backend it was validated on (services/automations/model.ts); only chats go to Codex.
  const initial = input.initialAgent;
  if (!opts.managedKind && input.kind !== 'automation' && initial?.provider === CHAT_PROVIDER_ID && initial.backend === 'vercel') {
    const model = vercelModel(initial.model == null || initial.model === '' ? VERCEL_DEFAULT_MODEL : initial.model);
    if (!model) return { status: 400, body: { error: 'Choose a valid Vercel AI Gateway model.' } };
    input = { ...input, initialAgent: { ...initial, provider: CODEX_CHAT_PROVIDER_ID, backend: null, model } };
  }
  // An environment's repositories, as repoUrl or repos.
  const sourced = await withEnvironmentRepos(prismaEnvironmentStore, user.id, { ...input, environmentFile: undefined });
  if (!('input' in sourced)) return sourced;
  // The environment the checkouts came from, recorded on the row (only ever from that resolution, never a body).
  input = { ...sourced.input, environmentId: sourced.environmentId ?? null };
  // A pointer's file read once, now, so the box runs what the creator chose, not what the pointer says later.
  if (input.environmentFile) input = { ...input, environmentFile: await freezeEnvironmentFile(user.id, input.environmentFile) };
  // What of its definition was left out (a pointer's file missing or malformed): never a failure, but said, as a box create says its own.
  const { warnings } = sourced;
  for (const w of warnings) console.warn(`[PROJECTS] ${user.unixUsername}'s ${input.name ?? 'project'}: ${w}`);
  // The project record: a project the create names is checked before anything is made.
  const userProjects = await userProjectsEnabled(user);
  let requestedUserProject: string | null = null;
  // The repo set the requested project was checked on, so a repository added to it meanwhile doesn't send the checkout elsewhere.
  let requestedSetKey: string | null = null;
  if (userProjects && input.userProjectId != null) {
    const repoUrls = createRepoUrls(input);
    if (!repoUrls) return { status: 400, body: { error: 'repos must be a list of repositories' } };
    const checked = await checkRequestedUserProject(user.id, input.userProjectId, repoUrls);
    if (!checked.ok) return { status: checked.status, body: { error: checked.error, code: checked.code } };
    requestedUserProject = checked.id;
    requestedSetKey = repoSetKeyForUrls(repoUrls);
  }
  // Project files: under project-files-enabled a session of a
  // project belongs to its project's files, made now; it replaces New session's space pill, which goes away.
  // With no space pill, a session's create from a repository names neither a project nor a space: its project is
  // found by its repositories now, as the attach after the insert will find it, so the insert is fixed to that
  // project's files, or to no space, and is never left for a project-list listing during setup to bind to the box's
  // oldest grant (Security Agent).
  const noPill = !requestedUserProject && userProjects && input.chatSpace === undefined
    && (!input.kind || input.kind === 'normal') && !input.spawnId && await projectFilesEnabled(user);
  const filesProject = requestedUserProject ?? (noPill ? await userProjectForRepos(user.id, input) : null);
  const filesSpace = filesProject ? await sessionSpaceChoice(user, filesProject) : null;
  // New session's space, resolved now and written in the main workstream's insert: a listing while
  // setup and launch run would otherwise fix the chat to its box's first grant first (Bugbot, #769).
  const choice = filesSpace
    ? { spaceId: filesSpace.id }
    : input.chatSpace === null || typeof input.chatSpace === 'string' || noPill
      ? await resolveChatSpaceChoice(input.chatSpace ?? null, user.id).catch(() => null)
      : null;
  // Runs on: Auto: the caller's own parked box is taken, and woken once the project exists.
  // A session only: an automation's project or a spawn's keeps today's refusal (they have their own wake rules).
  const session = (!input.kind || input.kind === 'normal') && !input.spawnId;
  // An automation's project too, with box-wake-on-action-enabled (the RFC "Don't make people wait on a box"):
  // its create wakes the owner's parked box as a session's does, and its project waits for the box's agent, rather than
  // New automation waiting for the box to be up. Its runs keep their own wake rule (the automation's wakeBox).
  const automation = input.kind === 'automation' && !input.spawnId;
  const wakes = !!input.instanceId && (
    (session && await boolVariation(BOX_PLACEMENT_FLAG, user, false))
    || (automation && (opts.wakesParkedBox === true || await boolVariation('box-wake-on-action-enabled', user, false))));
  // How the session got its box, for its start timing (services/sessionStartTiming.ts), read before the create wakes it.
  // A chat-runner chat on Claude or Codex: both start the same way (a Codex one's first turn on codex-app.js).
  const startProvider = input.initialAgent?.provider === CHAT_PROVIDER_ID || input.initialAgent?.provider === CODEX_CHAT_PROVIDER_ID ? input.initialAgent.provider : null;
  const startBox = session && input.instanceId && startProvider
    ? await prisma.instance.findFirst({ where: { id: input.instanceId, userId: user.id }, select: { status: true, claimedAt: true } })
    : null;
  // A just-claimed box is this session's pool claim only if nothing else runs on it yet.
  const startBoxSessions = startBox?.claimedAt
    ? await prisma.project.count({ where: { instanceId: input.instanceId!, userId: user.id, archived: false } })
    : 0;
  const createStartedAt = Date.now();
  let result = await createProjectRow(user, input, fixedOnCreate(choice), wakes, requestedUserProject !== null || opts.fresh === true, opts);
  if (wakes && result.status < 300) result = await withBoxWake(user, input.instanceId!, result);
  const id = result.status < 300 && result.body && typeof result.body === 'object' ? (result.body as { id?: unknown }).id : undefined;
  if (typeof id === 'string') result = userProjects ? await withUserProject(user, id, requestedUserProject, result, requestedSetKey) : withoutUserProject(result);
  if (startBox && typeof id === 'string' && result.status === 201) {
    const setup = (result.body as { setupStatus?: unknown }).setupStatus;
    noteSessionCreated(id, 'main', {
      userId: user.id, boxId: input.instanceId!, provider: startProvider,
      placement: placementFor(startBox.status, input.warmClaimed ?? claimedJustNow(startBox.claimedAt, startBoxSessions)),
      boxUp: isProjectAgentConnected({ userId: user.id, instanceId: input.instanceId! }) && !WAKEABLE_BOX_STATUSES.includes(startBox.status),
      setupDone: setup === 'ready' || setup === 'none',
    }, createStartedAt);
  }
  // A checkout that found its project only now (no userProjectId asked for) gets its Project files the same way,
  // unless something fixed its session's space first (an un-archived checkout's main keeps its own).
  const attachedTo = typeof id === 'string' && !filesSpace && result.body && typeof result.body === 'object'
    ? (result.body as { userProjectId?: unknown }).userProjectId : null;
  const lateFiles = typeof attachedTo === 'string' ? await sessionSpaceChoice(user, attachedTo) : null;
  const requested = lateFiles ? lateFiles.name : input.chatSpace;
  // A repository new to termag: its project was made just now by the attach. The insert above was fixed to no space
  // only as a placeholder, in this request, so it's moved to the project's files while it's still that. Only a row
  // this request fixed: a restored chat's main existed already, and goes the usual way below.
  let swapped = false;
  if (typeof id === 'string' && noPill && !filesSpace && lateFiles) {
    try {
      const ws = await ensureMainWorkstream(id);
      const moved = await prisma.workstream.updateMany({
        where: { id: ws.id, spaceId: null, spaceFixedAt: { gte: new Date(createStartedAt) } },
        data: { spaceId: lateFiles.id },
      });
      swapped = moved.count > 0;
    } catch (err) {
      console.warn(`[PROJECTS] ${id}: Project files not recorded: ${(err as Error).message}`);
    }
  }
  // A no-pill create always ends fixed: a restored checkout's main (un-archived, or made now for one with no agent
  // workflow) wasn't inserted with the choice above, so it's fixed here to its project's files, or to no space, unless
  // it was fixed already, which chatSpaceFor leaves (Security Agent).
  if (typeof id === 'string' && !swapped && (noPill || (!filesSpace && (requested === null || typeof requested === 'string')))) {
    // An un-archived project's main existed already: fixed here unless it was. An unknown name falls back to the box's first grant.
    const name = noPill ? (filesSpace ?? lateFiles)?.name ?? null : requested ?? null;
    try {
      const ws = await ensureMainWorkstream(id);
      await chatSpaceFor(ws.id, { requested: { name, userId: user.id } });
    } catch (err) {
      console.warn(`[PROJECTS] ${id}: chat space not recorded: ${(err as Error).message}`);
    }
  }
  // Its box gets the project's files (and My files) now if its agent is up and can address them; else on its hello.
  if (typeof id === 'string' && (filesSpace || lateFiles)) void grantSessionFiles(user, id);
  return notifyOnSuccess(withWarnings(result, warnings), user.id, 'projects');
}

/**
 * A session made on a parked box wakes it: an asleep box
 * is started now through the owner-only start, one on its way down once it's
 * down (services/sessionBoxWake.ts), one already starting is left be. The answer
 * says so as `wake` (`waking`, `held`, or `failed` with the reason), and the
 * project waits `pending` for the box's agent either way: a failed wake is the
 * session's to show, with its Retry, not a refused create.
 */
async function withBoxWake(user: Express.User, instanceId: string, result: RouteResult): Promise<RouteResult> {
  const box = await prisma.instance.findFirst({ where: { id: instanceId, userId: user.id }, select: { name: true, status: true } });
  if (!box || !WAKEABLE_BOX_STATUSES.includes(box.status)) return result;
  const wake = await sessionWakes.wakeFor(user.id, instanceId, box.name, box.status);
  if (wake.state === 'none' || !result.body || typeof result.body !== 'object') return result;
  if (wake.state === 'failed') console.warn(`[PROJECTS] ${user.unixUsername}'s session on ${box.name}: ${wake.error}`);
  return { ...result, body: { ...(result.body as object), wake } };
}

/**
 * The new checkout joins its project (services/userProjects.ts attachCheckout),
 * and the answer says which as `userProjectId`. Never fails the create: the
 * checkout exists by now, and the next read's ensureUserProjects attaches one
 * this missed.
 */
async function withUserProject(user: Express.User, checkoutId: string, requested: string | null, result: RouteResult, checkedSetKey: string | null = null): Promise<RouteResult> {
  try {
    const userProjectId = await attachCheckout(user.id, checkoutId, requested, checkedSetKey);
    // Attach writes the checkout's userProjectId in raw SQL, which the Prisma middleware
    // (services/workspaceWrites.ts) never sees: say so, so the sidebar moves it into its project.
    if (userProjectId) notifyWorkspaceChange(user.id, 'projects');
    if (!result.body || typeof result.body !== 'object') return result;
    return { ...result, body: { ...(result.body as object), userProjectId } };
  } catch (err) {
    console.warn(`[USER-PROJECTS] ${user.unixUsername}'s ${checkoutId}: not attached: ${(err as Error).message}`);
    return result;
  }
}

/** With the flag off, a create's answer never names a project, even an un-archived checkout's from when it was on. */
function withoutUserProject(result: RouteResult): RouteResult {
  if (!result.body || typeof result.body !== 'object' || !('userProjectId' in result.body)) return result;
  return { ...result, body: { ...(result.body as object), userProjectId: null } };
}

/** A 2xx create's body with the environment's `warnings`, only when there are any. */
function withWarnings(result: RouteResult, warnings: string[]): RouteResult {
  if (!warnings.length || result.status >= 300 || !result.body || typeof result.body !== 'object') return result;
  return { ...result, body: { ...(result.body as object), warnings } };
}

/**
 * A 409 on a checkout name another checkout of the caller's holds on that box
 * (a live one, or with `fresh` an archived one): New session's project picker
 * names its checkout itself and tries the next suffix.
 */
export const CHECKOUT_NAME_TAKEN = 'checkout_name_taken';

/**
 * `fresh`: the create names a project (New session's project picker), so it
 * means a new checkout, never an archived one brought back by name. An archived
 * checkout with the name on that box answers 409 CHECKOUT_NAME_TAKEN instead of
 * being un-archived (a no-repo name's, which otherwise came from any box) or
 * asking which (a repository's), whatever `archivedName` says. One on another
 * box doesn't hold the name there.
 */
async function createProjectRow(user: Express.User, input: CreateProjectInput, chatSpace: { spaceId?: string | null; spaceFixedAt?: Date } = {}, wakes = false, fresh = false, opts: CreateProjectOptions = {}): Promise<RouteResult> {
  // A managed kind only from termag's own caller, and only the one it names.
  const managed = !!opts.managedKind && input.kind === opts.managedKind;
  try {
    const { name, description, color, initialAgent, instanceId, repoUrl: repoUrlInput, defaultBranch } = input;
    if (!name) { return { status: 400, body: { error: 'name required' } }; }
    const archivedChoice = parseArchivedNameChoice(input.archivedName);
    if (archivedChoice === undefined) { return { status: 400, body: { error: 'archivedName must be unarchive or rename-aside' } }; }
    const replaySessionId = replaySessionIdFrom(input.replaySessionId);
    const parsedModel = parseClaudeChatModel(input.claudeModel);
    if (!parsedModel.ok) return { status: 400, body: { error: parsedModel.error } };
    const claudeModel = parsedModel.model;

    // Optional "start as a clone of <repo>". Validated here. On a box the
    // box's agent clones it (services/projectClone.ts); on this host the clone
    // runs in the agent pane ahead of the agent launch. A known template's
    // baked clone is used as a git alternate so only the delta is fetched.
    let repo: { url: string; referenceDir?: string } | null = null;
    if (repoUrlInput != null && repoUrlInput !== '') {
      const parsed = parseRepoUrl(repoUrlInput);
      if (!parsed.ok) { return { status: 400, body: { error: parsed.error } }; }
      repo = { url: parsed.url, referenceDir: templateForRepoUrl(parsed.url)?.referenceDir };
      if (!initialAgent?.enabled) { return { status: 400, body: { error: 'repoUrl requires initialAgent.enabled (the clone runs in the agent pane)' } }; }
    }
    if (defaultBranch != null) {
      if (!repo) { return { status: 400, body: { error: 'defaultBranch requires repoUrl' } }; }
      if (typeof defaultBranch !== 'string' || !isBranchName(defaultBranch)) {
        return { status: 400, body: { error: 'branch contains disallowed characters' } };
      }
    }

    // Validate project name — safe for filesystem and tmux
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      return { status: 400, body: { error: 'name must be alphanumeric with dashes/underscores only' } };
    }

    if (isReservedProjectName(name)) { return { status: 400, body: { error: RESERVED_NAME_ERROR } }; }

    // A NEW explicit choice must be a selectable provider; an omitted one falls
    // back to the user default, which may legitimately be a legacy id. A chat-runner
    // provider (the simple UI's chats, automations) is accepted although no picker
    // offers it, but only on an engine the box's runner can drive
    // (SUPPORTED_CHAT_ENGINES), never silently as Claude. Checked here, before any
    // side effect, so the un-archive branch below is covered too.
    if (initialAgent?.provider && isChatRunnerProvider(initialAgent.provider) && !isLaunchableChatProvider(initialAgent.provider)) {
      return { status: 400, body: { error: `${initialAgent.provider} cannot run yet: the chat runner has no ${PROVIDERS[initialAgent.provider].chatEngine} engine` } };
    }
    // Codex's chat only on the creator's chat-codex-enabled (services/codexChatModel.ts).
    if (initialAgent?.provider === CODEX_CHAT_PROVIDER_ID && !await boolVariation(CHAT_CODEX_FLAG, user, false)) {
      return { status: 403, body: { error: 'Codex is not on for you in the chat', code: 'codex-off' } };
    }
    if (initialAgent?.provider && !isSelectableProvider(initialAgent.provider) && !isChatRunnerProvider(initialAgent.provider)) {
      return { status: 400, body: { error: `provider must be one of: ${SELECTABLE_PROVIDER_IDS.join(', ')}` } };
    }
    const initialBackend = initialAgent?.backend == null || initialAgent.backend === '' ? null : initialAgent.backend;
    if (initialAgent?.provider === SELFHOST_CHAT_PROVIDER &&
        (initialBackend !== SELFHOST_BACKEND || !instanceId || !selfhostConfig() || (input.kind && input.kind !== 'normal'))) {
      return { status: 409, body: { error: 'Self-hosted chat requires the Termag inference gateway and a managed box.', code: 'selfhost-unavailable' } };
    }
    if (initialBackend === SELFHOST_BACKEND && !await selfhostAllowed(user)) {
      return { status: 403, body: { error: 'Your Termag account does not have Self-hosted access.', code: 'selfhost-off' } };
    }
    if (initialBackend !== null
        && (typeof initialBackend !== 'string' || !isBackendFor(normalizeProvider(initialAgent?.provider, user.defaultAgentProvider), initialBackend))) {
      return { status: 400, body: { error: 'that agent cannot run on that model backend' } };
    }
    if (initialBackend === 'vercel' && !instanceId) {
      return { status: 400, body: { error: 'Vercel AI Gateway runs only on a box.' } };
    }
    // A chat's model may come as claudeModel, from the simple UI's create and automations.
    const rawInitialModel = initialAgent?.model == null || initialAgent.model === ''
      ? (initialBackend === null && initialAgent?.provider === CHAT_PROVIDER_ID ? claudeModel : null)
      : initialAgent.model;
    // Store the id Termag sends: Auto's canonical resource id is `auto`.
    const initialModel = typeof rawInitialModel === 'string' ? normalizeModelChoice(initialBackend, rawInitialModel) : rawInitialModel;
    const codexVercel = initialBackend === null && initialAgent?.provider === CODEX_CHAT_PROVIDER_ID && isVercelCodexModel(initialModel);
    if (codexVercel && (!initialAgent?.enabled || input.chatTrusted !== true || managed)) {
      return { status: 409, body: { error: 'Codex on Vercel AI Gateway requires an owned chat with Full access.', code: 'codex-refused' } };
    }
    if (codexVercel && !instanceId) {
      return { status: 400, body: { error: 'Vercel AI Gateway runs only on a box.' } };
    }
    // The automation route already validated Vercel for the owner and the target box.
    // The public project route strips kind and still checks the creator's own flag.
    // Fireworks only while the creator is offered it, with or without a model named (the flag's default).
    if ((initialBackend === 'vercel' || codexVercel) && input.kind !== 'automation' && !await vercelOfferedTo(user)) {
      return { status: 403, body: { error: 'Vercel AI Gateway is off for you.', code: 'backend-off' } };
    }
    const fireworks = initialBackend === 'fireworks' ? await fireworksOfferedTo(user) : null;
    if (initialBackend === 'fireworks' && !fireworks) return { status: 400, body: { error: 'Fireworks models are not on for you' } };
    const vercel = initialBackend === 'vercel' && initialModel !== null ? await vercelCatalog() : [];
    const codexVercelModel = codexVercel
      ? await findVercelCodexModel(initialModel)
      : undefined;
    const initialProvider = normalizeProvider(initialAgent?.provider, user.defaultAgentProvider);
    const astra = initialProvider === CODEX_CHAT_PROVIDER_ID && !codexVercel && initialModel !== null && await codexAstraOn(user);
    const modelOffered = codexVercel ? !!codexVercelModel
      : typeof initialModel === 'string' && isModelFor(initialProvider, initialBackend, initialModel, fireworks, process.env, vercel, astra);
    if (initialModel !== null && !modelOffered) {
      return { status: 400, body: { error: 'that model is not offered for that agent and backend' } };
    }
    // An effort only that harness, backend and model take (services/effortChoice.ts): `default` is none, and it is kept
    // only with effort-choice-enabled for the creator and box (checked below, once the box is read), whoever calls.
    let initialEffort: string | null = null;
    if (initialAgent?.effort != null && initialAgent.effort !== '') {
      const efforts = codexVercelModel?.efforts ?? effortsFor(initialProvider, initialBackend, initialModel);
      const parsed = parseEffortChoice(initialAgent.effort, efforts, { backend: initialBackend, model: initialModel });
      if (!parsed.ok) return { status: 400, body: { error: parsed.error, code: parsed.code } };
      initialEffort = parsed.effort ?? null;
    }
    if (initialEffort && !instanceId && !await effortChoiceOn(user, null)) initialEffort = null;

    // If a box was specified, confirm the caller owns it and it's live.
    // null/undefined means a legacy project (lives on the user's
    // legacy agent).
    let hostHome: string | null = null;
    let boxStatus: string | null = null;
    if (instanceId) {
      const instance = await prisma.instance.findFirst({
        where: { id: instanceId, userId: user.id },
      });
      if (!instance) {
        return { status: 400, body: { error: 'instanceId not found or not owned by you' } };
      }
      if (initialBackend === SELFHOST_BACKEND && instance.kind !== 'ec2') {
        return { status: 409, body: { error: 'Self-hosted chat requires a managed Termag EC2 box.', code: 'selfhost-unavailable' } };
      }
      if (instance.status === 'terminated') {
        return { status: 400, body: { error: 'cannot create a project on a terminated box' } };
      }
      if (initialEffort && !await effortChoiceOn(user, { id: instance.id, name: instance.name, kind: instance.kind })) initialEffort = null;
      if (instance.status === 'failed') {
        const why = instance.provisioningError ? `: ${instance.provisioningError}` : '';
        return { status: 409, body: { error: `The box failed to launch${why}`, code: 'box-failed' } };
      }
      // With Runs on: Auto, the caller's own parked box is taken and woken (withBoxWake); quarantined never is.
      const powerError = wakes && WAKEABLE_BOX_STATUSES.includes(instance.status) ? null : powerStateError(instance.status);
      if (powerError) { return { status: 409, body: { error: powerError } }; }
      if (input.chatOrchestrator === true && isSetupOff(instance)) {
        return setupOffRefusal('Act as an orchestrator');
      }
      hostHome = instance.hostHome;
      boxStatus = instance.status;
    }
    const projectInstanceId = instanceId ?? null;
    // Running a project on the orchestrator host itself is admin-only;
    // everyone else must pin to a box. Covers the un-archive branch too.
    if (!projectInstanceId && !isAdminUser(user)) {
      return { status: 403, body: { error: 'Projects must run on a box; this host is admin-only' } };
    }
    // Fireworks reaches an agent only through a box's delivered credentials (services/credentialDelivery.ts).
    if (initialBackend === 'fireworks' && !projectInstanceId) {
      return { status: 400, body: { error: 'Fireworks models run only on a box' } };
    }

    if (input.repos != null) {
      return await createWorkspaceProject(user, input, chatSpace, {
        name, instanceId: projectInstanceId, boxStatus, replaySessionId, initialBackend, initialModel, initialEffort, wakes,
      });
    }

    let archived = null;
    // A fresh checkout's name only clashes on its own box (the unique index is per box); the cross-box look is for an un-archive.
    // A managed project is never brought over from another box either: its caller checked the name on this box only
    // (a space's orchestrator: another space's archived one elsewhere is not this one's, review 4606289562).
    const sameBoxOnly = fresh || !!opts.managedKind;
    for (const where of sameBoxOnly ? [{ archived: true as const, instanceId: projectInstanceId }] : archivedLookups(!!repo, projectInstanceId)) {
      archived = await prisma.project.findFirst({
        // A managed project only ever comes back as itself: never a person's archived project of the same name. And a
        // person's create never brings back one of a kind only termag makes (review 4606289562).
        where: { userId: user.id, name, ...where, kind: opts.managedKind ? opts.managedKind : { in: HAND_MADE_KINDS } },
        include: {
          workflows: { include: { workstream: true } },
          workstreams: { where: { archived: false }, select: { id: true, name: true }, orderBy: { createdAt: 'asc' } },
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (archived) break;
    }
    if (fresh && archived) {
      return { status: 409, body: { error: `An archived checkout is named ${name}`, code: CHECKOUT_NAME_TAKEN } };
    }
    // Un-archiving would bring it back with no clones (on a new box) and no marker.
    if (archived && isWorkspace(archived)) {
      return { status: 409, body: { error: 'An archived project with several repositories has this name; pick another name' } };
    }
    const archivedDisposition = archivedRepoConflict(
      !!repo,
      archived && { sameBox: archived.instanceId === projectInstanceId },
      archivedChoice,
    );
    if (archivedDisposition === 'conflict' && archived) {
      // The form offers both ways out: bring it back, or rename it aside.
      return {
        status: 409,
        body: {
          error: `An archived project named ${name} is on this box`,
          code: ARCHIVED_NAME_TAKEN,
          archived: {
            id: archived.id,
            name: archived.name,
            archivedAt: archived.updatedAt,
            repoUrl: archived.repoUrl,
            workstreams: archived.workstreams.length,
          },
        },
      };
    }
    // Both answers to an archived name run on the box's agent now (a rename moves its dir and sessions, an un-archive
    // relaunches), so a parked box, taken only for a new session, is refused as it always was.
    if ((archivedDisposition === 'rename-aside' || archivedDisposition === 'unarchive') && archived && boxStatus && powerStateError(boxStatus)) {
      return { status: 409, body: { error: powerStateError(boxStatus) } };
    }
    if (archivedDisposition === 'rename-aside' && archived) {
      // Through the rename route, which also moves its folder on the box if
      // it is still there, so the new project's checkout finds the dir free.
      const prefix = `${name}-archived-`;
      const taken = await prisma.project.findMany({
        where: { userId: user.id, instanceId: projectInstanceId, name: { startsWith: prefix } },
        select: { name: true },
      });
      const aside = archivedAsideName(name, archived.updatedAt, new Set(taken.map(p => p.name)));
      const renamed = await renameProjectRow(user, archived.id, aside);
      if (renamed.status !== 200) {
        const why = (renamed.body as { error?: string }).error ?? 'rename failed';
        return { status: renamed.status, body: { error: `Could not rename the archived ${name} aside: ${why}` } };
      }
    }
    if (archivedDisposition === 'unarchive' && archived) {
      // A checkout of an archived team project stays archived (services/teamArchiveHold.ts).
      const held = await teamArchiveHold(archived.id);
      if (held) return { status: held.status, body: { error: held.error, code: held.code } };
      // Un-archiving may move the project to a different box, and archiving
      // killed its sessions anyway, so every workflow it already has must get
      // its tmux sessions (re)created on the chosen host — not just a newly
      // requested agent workflow. Without this an old project re-created on
      // a new box rendered tmux's "no sessions" in the terminal pane.
      const plan = planUnarchiveLaunches({
        existingWorkflows: archived.workflows.map(w => ({
          type: w.type, provider: w.provider, workstream: w.workstream.name,
        })),
        initialAgentEnabled: !!initialAgent?.enabled,
        workstreams: archived.workstreams.map(w => w.name),
        sameBox: archived.instanceId === projectInstanceId,
      });

      // Same up-front checks as fresh-create: fail before touching the row.
      // This-host + HOST_AUTOSETUP uses hostAgentUnavailableResponse (400 for
      // bad unix names, 503 + ensureHostSetup when the agent is still down);
      // box-pinned needs a connected box agent when sessions must relaunch.
      const projectHost = { userId: user.id, instanceId: projectInstanceId };
      const needsHost = plan.createAgentWorkflow || plan.relaunch.length > 0;
      if (!projectInstanceId) {
        const unavailable = hostAgentUnavailableResponse(
          user,
          isProjectAgentConnected(projectHost),
        );
        if (unavailable) {
          if (unavailable.status === 503) void ensureHostSetup(user);
          return { status: unavailable.status, body: { error: unavailable.error } };
        }
      } else if (needsHost && !isProjectAgentConnected(projectHost)) {
        return { status: 503, body: { error: 'Box agent is not connected' } };
      }

      const heldNow = await unarchiveUnlessHeld(archived.id, {
        archived: false,
        description,
        color,
        instanceId: projectInstanceId,
        repoUrl: null,
        repoDefaultBranch: null,
        setupStatus: 'none',
        setupError: null,
        // The old checkout stays on disk; it is not trusted again until the owner says so. A managed
        // project (opts.managedKind) is termag's, so it comes back as termag configures it.
        chatTrustedAt: managed && input.chatTrusted === true ? new Date() : null,
        chatOrchestrator: managed && input.chatOrchestrator === true && input.chatTrusted === true,
      });
      if (heldNow) return { status: heldNow.status, body: { error: heldNow.error, code: heldNow.code } };

      // Make sure the project dir exists on the (possibly new) host and seed
      // AGENTS.md / CLAUDE.md there, as fresh-create does. init-wiki skips
      // when AGENTS.md already exists, so a same-box un-archive is a no-op.
      const projDir = tmux.projectDirFor({
        name, user: { unixUsername: user.unixUsername }, instance: { hostHome },
      });
      if (isProjectAgentConnected(projectHost)) {
        await sendForProject(projectHost, 'mkdir', { dir: projDir });
        sendForProject(projectHost, 'init-wiki', {
          dir: projDir, slug: name, username: user.unixUsername,
        }).catch(() => {});
      } else if (!projectInstanceId) {
        // Un-archive clears repoUrl above, so nothing is coming to check out.
        await tmux.ensureProjectDir(user.unixUsername, name, { initialCommit: true });
      }

      // Launches run in order and stop at the first failure. Sessions already
      // created for earlier workflows are left on the host as idle shells;
      // the rollback below only touches the DB. That's harmless — a retry or
      // the agent's reconnect reconstruction converges on the same names.
      let createdWorkflowId: string | null = null;
      try {
        if (plan.createAgentWorkflow) {
          const provider = normalizeProvider(initialAgent?.provider, user.defaultAgentProvider);
          const ws = await ensureMainWorkstream(archived.id);
          const created = await prisma.workflow.create({
            data: { projectId: archived.id, workstreamId: ws.id, type: 'agent', provider, backend: initialBackend, model: initialModel, effort: initialEffort },
          });
          createdWorkflowId = created.id;
          await ensureAgentSessionsAndLaunch({
            userId: user.id,
            unixUsername: user.unixUsername,
            projectName: name,
            provider,
            instanceId: projectInstanceId,
            workstream: ws.name,
            hostHome,
            replaySessionId,
          });
        }

        for (const wf of plan.relaunch) {
          if (wf.type === 'agent') {
            // ensureAgentSessionsAndLaunch probes the pane first, so a
            // project un-archived onto the same box with the agent still
            // running is left alone rather than re-typing the launch command.
            await ensureAgentSessionsAndLaunch({
              userId: user.id,
              unixUsername: user.unixUsername,
              projectName: name,
              provider: normalizeProvider(wf.provider, user.defaultAgentProvider),
              instanceId: projectInstanceId,
              workstream: wf.workstream,
              hostHome,
              replaySessionId,
            });
          } else {
            await ensureDataSessions(projectHost, user.unixUsername, name, wf.workstream, hostHome);
          }
        }
      } catch (err) {
        // Don't leave the project un-archived but pointing at a host with
        // no sessions — that is exactly the state this path is fixing.
        if (createdWorkflowId) {
          await prisma.workflow.delete({ where: { id: createdWorkflowId } }).catch(() => {});
        }
        await prisma.project.update({
          where: { id: archived.id },
          data: {
            archived: true,
            description: archived.description,
            color: archived.color,
            instanceId: archived.instanceId,
            repoUrl: archived.repoUrl,
            repoDefaultBranch: archived.repoDefaultBranch,
            setupStatus: archived.setupStatus,
            setupError: archived.setupError,
          },
        }).catch(() => {});
        throw err;
      }

      // The workstreams' agents, after main is up. Each checkout is checked
      // and its row recorded before answering (so the reply lists them), in
      // parallel; the launches then run in the background, one at a time,
      // since 25 of them would hold the request for a minute. A checkout that
      // is gone is skipped (it keeps "Start agent…"); a launch that fails
      // leaves its row for the reconnect reconstruction.
      if (plan.restoreAgents.length > 0 && isProjectAgentConnected(projectHost)) {
        const provider = normalizeProvider(initialAgent?.provider, user.defaultAgentProvider);
        const launches = await Promise.all(plan.restoreAgents.map(async wsName => {
          const ws = archived.workstreams.find(w => w.name === wsName);
          if (!ws) return null;
          const ctx = await adoptWorkstreamAgent({
            projectId: archived.id,
            workstreamId: ws.id,
            userId: user.id,
            unixUsername: user.unixUsername,
            projectName: name,
            instanceId: projectInstanceId,
            hostHome: hostHome ?? null,
            workstream: ws.name,
            provider,
            backend: initialBackend,
            model: initialModel,
          }).catch((err: Error) => {
            console.warn(`[PROJECTS] un-archive ${name}/${ws.name}: agent not restored: ${err.message}`);
            return null;
          });
          if (!ctx) console.warn(`[PROJECTS] un-archive ${name}/${ws.name}: no usable checkout, agent not restored`);
          return ctx;
        }));
        void (async () => {
          for (const ctx of launches) {
            if (!ctx) continue;
            await ensureAgentSessionsAndLaunch(ctx).catch((err: Error) =>
              console.warn(`[PROJECTS] un-archive ${name}/${ctx.workstream}: agent not started: ${err.message}`));
          }
        })();
      }

      const restored = await prisma.project.findUnique({
        where: { id: archived.id },
        include: { workflows: true, workstreams: { orderBy: { createdAt: 'asc' } } },
      });
      return { status: 200, body: { ...restored, restored: true } };
    }

    const provider = initialAgent?.enabled
      ? normalizeProvider(initialAgent.provider, user.defaultAgentProvider)
      : null;

    // A repo pick on a box is set up by the box's agent, which may not have
    // connected yet: the project waits as `pending` and nothing touches its
    // dir until the agent says how it can clone (services/projectClone.ts).
    const cloneBox = repo ? projectInstanceId : null;
    // An empty project on a box still booting waits the same way, so a new
    // box and its first project can be asked for together; the box's hello
    // makes the dir and sessions.
    const projectHost = { userId: user.id, instanceId: projectInstanceId };
    const setupBox = cloneBox ?? (
      projectInstanceId && boxStatus && waitsForBoxAgent(boxStatus, isProjectAgentConnected(projectHost), wakes)
        ? projectInstanceId
        : null
    );

    // The pane checkout is typed ahead of the agent's launch command. Bridge
    // providers (codex) start their agent through the bridge, which takes
    // over the pane, so there is nowhere to chain the clone. A box whose
    // agent clones durably needs no pane, and one not heard from yet decides
    // when it is.
    const view = cloneBox ? agentView(cloneBox) : null;
    const unsupported = view
      ? view.kind === 'present' && cloneRoute(view.capabilities, provider) === 'unsupported'
      : !!repo && cloneRoute([], provider) === 'unsupported';
    if (unsupported) {
      return { status: 400, body: { error: `repoUrl is not supported with ${provider}: pick a provider that launches in the pane` } };
    }

    // Create project directory + seed AGENTS.md — via the project's agent
    // (its box if pinned, else the user's legacy agent), else direct.
    const projDir = tmux.projectDirFor({
      name, user: { unixUsername: user.unixUsername }, instance: { hostHome },
    });
    if (setupBox) {
      // The box's setup creates the dir; one made ahead of a clone would be in its way.
    } else if (isProjectAgentConnected(projectHost)) {
      await sendForProject(projectHost, 'mkdir', { dir: projDir });
      // Fire-and-forget: seed wiki files (agent handles idempotency). Not for
      // repo projects — the checkout brings its own, and untracked files in
      // the dir would make the checkout refuse.
      if (!repo) {
        sendForProject(projectHost, 'init-wiki', {
          dir: projDir, slug: name, username: user.unixUsername,
        }).catch(() => {});
      }
    } else if (!projectInstanceId) {
      const unavailable = hostAgentUnavailableResponse(user, false);
      if (unavailable) {
        if (unavailable.status === 503) void ensureHostSetup(user);
        return { status: unavailable.status, body: { error: unavailable.error } };
      }
      // Legacy path: orchestrator host's own filesystem (no wiki seed ahead of a repo fetch)
      await tmux.ensureProjectDir(user.unixUsername, name, { seedWiki: !repo, initialCommit: !repo });
    } else {
      // Box-pinned project but the box's agent isn't connected. Fail loud.
      return { status: 503, body: { error: 'Box agent is not connected' } };
    }

    const project = await prisma.project.create({
      data: {
        name,
        description,
        color,
        userId: user.id,
        automationHomeProjectId: opts.automationHomeProjectId,
        instanceId: projectInstanceId,
        repoUrl: repo?.url ?? null,
        setupStatus: setupBox ? 'pending' : 'none',
        // The box's hello or clone report launches later; the row carries the
        // replay to that launch (services/projectClone.ts).
        launchReplaySessionId: setupBox ? replaySessionId : null,
        chatTrustedAt: input.chatTrusted === true ? new Date() : null,
        environmentId: input.environmentId ?? null,
        chatOrchestrator: input.chatOrchestrator === true && input.chatTrusted === true && (initialAgent?.provider === CHAT_PROVIDER_ID || initialAgent?.provider === CODEX_CHAT_PROVIDER_ID),
        ...(isProjectKind(input.kind) && (projectKindTraits(input.kind).creatableByHand || managed) ? { kind: input.kind } : {}),
        ...(input.environmentFile ? { environmentFile: { ...input.environmentFile } } : {}),
      },
    });

    // Link the spawn before anything can launch: the clone path's launch
    // (services/projectClone.ts) claims the brief by this project's id.
    if (input.spawnId) {
      await prisma.agentSpawn.updateMany({
        where: { id: input.spawnId, userId: user.id, childProjectName: name, childProjectId: null },
        data: { childProjectId: project.id },
      }).catch(err => console.warn('[PROJECTS] could not link the spawn:', (err as Error).message));
    }

    const branch = recordedBranch({
      instanceId: projectInstanceId,
      hasRepo: !!repo,
      defaultBranch: typeof defaultBranch === 'string' ? defaultBranch : null,
    });
    const ws = await ensureMainWorkstream(project.id, { ...(branch !== undefined ? { branch } : {}), space: chatSpace });
    // A spawned project's child is its main workstream, by id (AgentSpawn.childWorkstreamId).
    if (input.spawnId) {
      await prisma.agentSpawn.updateMany({
        where: { id: input.spawnId, userId: user.id, childProjectId: project.id, childWorkstreamId: null },
        data: { childWorkstreamId: ws.id },
      }).catch(err => console.warn('[PROJECTS] could not link the spawn to its workstream:', (err as Error).message));
    }

    try {
      if (provider) {
        // The launches below (and a box's deferred clone) read the backend from this row.
        await prisma.workflow.create({
          data: { projectId: project.id, workstreamId: ws.id, type: 'agent', provider, backend: initialBackend, model: initialModel, effort: initialEffort },
        });
      }
      if (setupBox) {
        // Read again now the row exists: a hello that landed since the check
        // above found nothing to redispatch, so this create has to drive it.
        // Never a box on its way down: its agent is about to go, and the
        // checkout runs on its next hello, once it's woken.
        const now = agentView(setupBox);
        const goingDown = wakes && !!boxStatus && GOING_DOWN_BOX_STATUSES.includes(boxStatus);
        if (now.kind === 'present' && !goingDown) {
          // On a box still waiting for its GitHub delivery the checkout goes on
          // in the background, so the session opens now (deferDeliveryWait).
          const outcome = await applySetupEvent({ projectId: project.id, instanceId: setupBox }, {
            kind: 'agent-connected', capabilities: now.capabilities,
          }, { deferDeliveryWait: true });
          // A hello that read the row before its workflow existed set an empty
          // project up with nothing to launch. Setup events for a project run
          // one at a time, so any such hello has finished by now; the launch
          // probes first, so one the hello did make is not doubled.
          if (outcome.kind === 'ignored' && !repo && provider) {
            const after = await prisma.project.findUnique({ where: { id: project.id }, select: { setupStatus: true } });
            if (after?.setupStatus === 'none') {
              await ensureAgentSessionsAndLaunch({
                userId: user.id,
                unixUsername: user.unixUsername,
                projectName: name,
                provider,
                instanceId: projectInstanceId,
                workstream: ws.name,
                hostHome,
                replaySessionId,
                spawnId: input.spawnId,
              });
            }
          }
        }
      } else if (provider) {
        const launch = () => ensureAgentSessionsAndLaunch({
          userId: user.id,
          unixUsername: user.unixUsername,
          projectName: name,
          provider,
          preLaunch: repo ? buildCloneCommand(repo.url, repo.referenceDir) : undefined,
          instanceId: projectInstanceId,
          workstream: ws.name,
          hostHome,
          replaySessionId,
          spawnId: input.spawnId,
        });
        // A box just claimed from the pool launches once its update is done
        // (services/claimUpdate.ts, up to a few minutes): not the request's to
        // wait on, so the project opens now and its pane follows.
        if (claimUpdateRunning(projectInstanceId)) {
          void launch().catch(err => console.error(`[PROJECTS] ${project.id}: launch after the claim update failed:`, (err as Error).message));
        } else {
          await launch();
        }
      }
    } catch (err) {
      await prisma.project.delete({ where: { id: project.id } }).catch(() => {});
      throw err;
    }

    recordProductEvent('project.created', { user: user.id, box: projectInstanceId }, {
      provider,
      repoSource: repo ? (repo.referenceDir ? 'template' : 'github') : 'empty',
      boxKind: projectInstanceId ? 'box' : 'host',
      warmClaimed: typeof input.warmClaimed === 'boolean' ? input.warmClaimed : null,
      spawned: !!input.spawnId,
    });

    startProjectChannel(user, project, name, projectInstanceId);

    // Re-fetch with workflows so the response shape matches the existing
    // contract (callers expect `workflows: [...]` on a freshly-created project).
    const projectWithWorkflows = await prisma.project.findUniqueOrThrow({
      where: { id: project.id },
      include: { workflows: true, workstreams: { orderBy: { createdAt: 'asc' } } },
    });
    return { status: 201, body: projectWithWorkflows };
  } catch (err: unknown) {
    if ((err as { code?: string }).code === 'P2002') {
      return { status: 409, body: { error: 'Project name already exists', code: CHECKOUT_NAME_TAKEN } };
    }
    console.error('[PROJECTS create]', err);
    return { status: 500, body: { error: 'Failed to create project' } };
  }
}

/**
 * Create Slack channel #proj-<user>-<project> (fire-and-forget, non-blocking).
 * If we know the creator's Slack id, also route the agent session's "needs
 * input" notifications there, matching what `/t create` does.
 *
 * Only for a kind shown in project lists (services/projectKind.ts, `inProjectLists`): a proj- channel is one
 * of the places a person finds and picks a project. A space's orchestrator is reached from the space's own
 * Slack channel, and its name carries the space's: a public proj- channel would announce a private space's
 * name to the whole workspace (review 4590625285).
 */
export function startProjectChannel(user: Express.User, project: { id: string; kind?: string | null }, name: string, instanceId: string | null): void {
  if (!projectKindTraits(project.kind).inProjectLists) return;
  const projectId = project.id;
  createProjectChannel(user.unixUsername, name, user.slackUserId ?? undefined).then(channelId => {
    if (!channelId) return;
    prisma.project.update({
      where: { id: projectId },
      data: { slackChannelId: channelId },
    }).catch(err => console.error('[PROJECTS] Failed to save channel ID:', err.message));
    if (user.slackUserId) {
      setNotificationTarget(
        tmux.sessionName(user.unixUsername, name, 'agent'),
        { channel: channelId, userId: user.slackUserId },
        'slack',
        instanceId,
      );
    }
  });
}

/**
 * A multi-repo project: the row with layout
 * workspace, a ProjectRepo per repository in pending, main's agent workflow,
 * then the box's agent makes the workspace root and clones each repository
 * (services/workspaceSetup.ts). Sessions start when all of them are ready.
 * Never un-archives: an archived project of that name on the same box answers
 * 409 (the unique name); on another box this is a new project.
 */
async function createWorkspaceProject(
  user: Express.User,
  input: CreateProjectInput,
  chatSpace: { spaceId?: string | null; spaceFixedAt?: Date },
  checked: { name: string; instanceId: string | null; boxStatus: string | null; replaySessionId: string | null; initialBackend: string | null; initialModel: string | null; initialEffort?: string | null; wakes?: boolean },
): Promise<RouteResult> {
  if (!await multiRepoEnabled(user)) {
    return { status: 403, body: { error: 'Projects with more than one repository are not on for you', code: MULTI_REPO_DISABLED_CODE } };
  }
  if (input.repoUrl) return { status: 400, body: { error: 'Send either repoUrl or repos, not both' } };
  if (input.defaultBranch != null) return { status: 400, body: { error: 'defaultBranch is per repository; leave it out with repos' } };
  if (input.kind && input.kind !== 'normal') return { status: 400, body: { error: 'Only a normal project can hold several repositories' } };
  if (input.spawnId) return { status: 400, body: { error: 'A spawned project holds one repository' } };
  const planned = planWorkspaceRepos(input.repos);
  if (!planned.ok) return { status: 400, body: { error: planned.error } };
  if (!checked.instanceId) return { status: 400, body: { error: 'A project with several repositories runs on a box' } };
  const view = agentView(checked.instanceId);
  const refusal = workspaceBoxRefusal({
    present: view.kind === 'present',
    booting: checked.boxStatus != null && waitsForBoxAgent(checked.boxStatus, view.kind === 'present', checked.wakes),
    capabilities: view.kind === 'present' ? view.capabilities : [],
  });
  if (refusal) return { status: refusal.status, body: { error: refusal.error } };
  const provider = input.initialAgent?.enabled
    ? normalizeProvider(input.initialAgent.provider, user.defaultAgentProvider)
    : null;

  const project = await prisma.project.create({
    data: {
      name: checked.name,
      description: input.description,
      color: input.color,
      userId: user.id,
      instanceId: checked.instanceId,
      layout: 'workspace',
      repoUrl: null,
      setupStatus: 'pending',
      launchReplaySessionId: checked.replaySessionId,
      chatTrustedAt: input.chatTrusted === true ? new Date() : null,
      environmentId: input.environmentId ?? null,
      chatOrchestrator: input.chatOrchestrator === true && input.chatTrusted === true && (provider === CHAT_PROVIDER_ID || provider === CODEX_CHAT_PROVIDER_ID),
      repos: { create: planned.repos.map(r => ({ name: r.name, url: r.url, defaultBranch: r.defaultBranch, position: r.position })) },
      ...(input.environmentFile ? { environmentFile: { ...input.environmentFile } } : {}),
    },
  });
  try {
    const ws = await ensureMainWorkstream(project.id, { branch: 'main', space: chatSpace });
    if (provider) {
      await prisma.workflow.create({
        data: { projectId: project.id, workstreamId: ws.id, type: 'agent', provider, backend: checked.initialBackend, model: checked.initialModel, effort: checked.initialEffort ?? null },
      });
    }
    recordProductEvent('project.created', { user: user.id, box: checked.instanceId }, {
      provider,
      repoSource: 'github',
      boxKind: 'box',
      warmClaimed: typeof input.warmClaimed === 'boolean' ? input.warmClaimed : null,
      spawned: false,
    });
  } catch (err) {
    await prisma.project.delete({ where: { id: project.id } }).catch(() => {});
    throw err;
  }
  // An init-workspace and up to MULTI_REPO_MAX clone RPCs: not the request's
  // to wait on. What does not go out now goes at the box's next hello: all of
  // it for a box on its way down, whose agent is about to go.
  const goingDown = !!checked.wakes && !!checked.boxStatus && GOING_DOWN_BOX_STATUSES.includes(checked.boxStatus);
  if (!goingDown) void dispatchWorkspace(project.id).catch(err => console.error(`[PROJECTS] ${project.id}: workspace setup failed:`, (err as Error).message));
  startProjectChannel(user, project, checked.name, checked.instanceId);
  const created = await prisma.project.findUniqueOrThrow({
    where: { id: project.id },
    include: { workflows: true, workstreams: { orderBy: { createdAt: 'asc' } }, repos: { orderBy: { position: 'asc' } } },
  });
  return { status: 201, body: created };
}

async function ownedBoxProject(user: Express.User, id: string): Promise<{ projectId: string; instanceId: string; layout: string } | RouteResult> {
  const project = await prisma.project.findFirst({
    where: { id, userId: user.id, archived: false },
    select: { id: true, instanceId: true, layout: true },
  });
  if (!project) return { status: 404, body: { error: 'Project not found' } };
  if (!project.instanceId) return { status: 400, body: { error: 'Only a project on a box clones its repository' } };
  return { projectId: project.id, instanceId: project.instanceId, layout: project.layout };
}

/**
 * A project left waiting on a box that failed to launch: retire that box,
 * launch (or claim) one of the same name, and move the box's waiting projects
 * onto it. Nothing exists on the failed box, so nothing is lost. A box that
 * could not be created leaves the projects on the retired one, and Retry
 * tries again from there.
 */
async function relaunchBoxFor(
  user: Express.User,
  box: { id: string; name: string; kind: string; flavor: string; status: string; ec2InstanceId: string | null; size: string | null; createdFor?: string | null; diskGiB?: number | null; setupEnabled: boolean },
  setupEnabled?: boolean,
): Promise<RouteResult> {
  // Loaded here, not at the top: the box routes pull in the provisioner and
  // the warm pool, which nothing else in this module needs.
  const { createBox } = await import('./instances');
  const { isBoxProvisioningConfigured, terminateBox } = await import('../services/boxProvisioner');
  if (box.status === 'failed') {
    const now = new Date();
    const retired = await prisma.instance.updateMany({
      where: { id: box.id, status: 'failed' },
      data: { status: 'terminated', terminatedAt: now },
    });
    if (retired.count === 0) return { status: 409, body: { error: 'That box changed state; try again.' } };
    await prisma.agentToken.updateMany({ where: { instanceId: box.id, revokedAt: null }, data: { revokedAt: now } });
    if (isBoxProvisioningConfigured()) {
      const row = await prisma.instance.findUnique({ where: { id: box.id } });
      if (row) void terminateBox(row);
    }
  }
  // Same name, same flavor: Retry of a minimal box relaunches minimal (its
  // disk came from BOX_MINIMAL_ROOT_VOLUME_GB's default the first time around;
  // its recorded diskGiB rides the opts, never a re-decision), and its termag
  // setup with it, unless the Retry says otherwise
  // (`setupEnabled`: an ask's relaunch needs setup on). Only keeping a failed
  // box's setup off is the relaunch the flag exempts; asking it off is a new choice.
  const setupOff = setupEnabled === undefined ? box.setupEnabled === false : !setupEnabled;
  const setup = setupEnabled !== undefined ? { setupEnabled } : setupOff ? { setupEnabled: false } : {};
  const created = await createBox(user, { name: box.name, kind: 'ec2', flavor: box.flavor === 'minimal' ? 'minimal' : 'full', ...setup }, { relaunchSize: box.size, relaunchDiskGiB: box.diskGiB ?? null, relaunchSetupOff: setupOff && box.setupEnabled === false });
  if (created.status !== 201) return created;
  const fresh = (created.body as { instance: { id: string } }).instance;
  // A box made for an ask stays one: a rerun of `termag ask --new-box` after a failed launch comes through here.
  if (box.createdFor === 'ask') {
    const { applyAskBoxPolicy } = await import('../services/boxLifecycle');
    await applyAskBoxPolicy(fresh.id);
  }
  const waiting = await prisma.project.findMany({
    where: { instanceId: box.id, userId: user.id, archived: false, setupStatus: 'pending' },
    select: { id: true, layout: true },
  });
  await prisma.project.updateMany({
    where: { id: { in: waiting.map(p => p.id) }, setupStatus: 'pending' },
    data: { instanceId: fresh.id },
  });
  console.log(`[PROJECTS] relaunched failed box ${box.name} as ${fresh.id}; moved ${waiting.length} waiting project(s)`);
  // A claimed warm box said hello long ago, so nothing else drives these.
  const view = agentView(fresh.id);
  if (view.kind === 'present') {
    for (const { id, layout } of waiting) {
      if (layout === 'workspace') {
        await dispatchWorkspace(id).catch(err => console.error(`[PROJECTS] ${id}: workspace setup on ${fresh.id} failed:`, (err as Error).message));
        continue;
      }
      await applySetupEvent({ projectId: id, instanceId: fresh.id }, {
        kind: 'agent-connected', capabilities: view.capabilities,
      }).catch(err => console.error(`[PROJECTS] ${id}: setup on ${fresh.id} failed:`, (err as Error).message));
    }
  }
  const first = waiting[0]
    ? await prisma.project.findUnique({ where: { id: waiting[0].id }, select: { setupStatus: true } })
    : null;
  return { status: 202, body: { setupStatus: first?.setupStatus ?? 'pending', instanceId: fresh.id } };
}

/** opts.setupEnabled: for a relaunched box, termag setup as asked, over the failed box's. */
/**
 * A session still waiting on a box that won't wake
 * : Start on a new box makes one (claimed from the
 * pool when it can, else launched) and moves this session's project onto it.
 * The old box is left as it is, and so is anything else on it. Behind
 * box-placement-enabled; only the owner's own project, still `pending`, on a
 * box that isn't up.
 */
export async function moveToNewBoxFor(user: Express.User, id: string): Promise<RouteResult> {
  if (!await boolVariation(BOX_PLACEMENT_FLAG, user, false)) {
    return { status: 404, body: { error: 'Runs on: Auto is not on for you', code: 'box_placement_disabled' } };
  }
  const project = await prisma.project.findFirst({
    where: { id, userId: user.id, archived: false },
    select: {
      id: true, layout: true, setupStatus: true, instanceId: true, repoUrl: true,
      instance: { select: { name: true, status: true } }, repos: { select: { url: true } },
    },
  });
  if (!project) return { status: 404, body: { error: 'Project not found' } };
  if (project.setupStatus !== 'pending' || !project.instanceId || !project.instance) {
    return { status: 409, body: { error: 'Only a session still waiting for its box moves to a new one' } };
  }
  if (!WAKEABLE_BOX_STATUSES.includes(project.instance.status)) {
    return { status: 409, body: { error: `${project.instance.name} is ${project.instance.status.replace(/-/g, ' ')}: nothing to move` } };
  }
  // The box routes pull in the provisioner and the warm pool: loaded here, as relaunchBoxFor does.
  const { createBox } = await import('./instances');
  const taken = (await prisma.instance.findMany({ where: { userId: user.id, status: { not: 'terminated' } }, select: { name: true } })).map(b => b.name);
  const name = uniqueName(project.instance.name, taken);
  // Sized for the session's repositories (their .termag/environment.json), as New box sizes a box for them.
  const repoUrls = project.layout === 'workspace' ? project.repos.map(r => r.url) : project.repoUrl ? [project.repoUrl] : [];
  const created = await createBox(user, { name, kind: 'ec2', ...(repoUrls.length ? { repo: repoUrls.length > 1 ? repoUrls : repoUrls[0] } : {}) });
  if (created.status !== 201) return created;
  const fresh = (created.body as { instance: { id: string; name: string } }).instance;
  const moved = await prisma.project.updateMany({
    where: { id: project.id, setupStatus: 'pending', instanceId: project.instanceId },
    data: { instanceId: fresh.id },
  });
  if (moved.count === 0) {
    // The session moved on meanwhile (its box woke, or another press moved it): the box made for it goes again,
    // unless something else landed on it since (a terminate archives every live project on the box).
    const others = await prisma.project.count({ where: { instanceId: fresh.id, archived: false } });
    if (others === 0) {
      const { terminateOwnedBox } = await import('./instances');
      await terminateOwnedBox(user, fresh.id, true).catch(err => console.error(`[PROJECTS] ${fresh.name}: not terminated after a move that didn't happen: ${(err as Error).message}`));
    }
    return { status: 409, body: { error: 'That session changed; try again.' } };
  }
  console.log(`[PROJECTS] moved waiting session ${project.id} off ${project.instance.name} onto new box ${fresh.name}`);
  // A claimed warm box said hello long ago, so nothing else drives it.
  const view = agentView(fresh.id);
  if (view.kind === 'present') {
    if (project.layout === 'workspace') {
      await dispatchWorkspace(project.id).catch(err => console.error(`[PROJECTS] ${project.id}: workspace setup on ${fresh.id} failed:`, (err as Error).message));
    } else {
      await applySetupEvent({ projectId: project.id, instanceId: fresh.id }, { kind: 'agent-connected', capabilities: view.capabilities })
        .catch(err => console.error(`[PROJECTS] ${project.id}: setup on ${fresh.id} failed:`, (err as Error).message));
    }
  }
  return { status: 202, body: { instanceId: fresh.id, name: fresh.name } };
}

export async function retryCloneFor(user: Express.User, id: string, opts: { setupEnabled?: boolean } = {}): Promise<RouteResult> {
  try {
    const project = await prisma.project.findFirst({
      where: { id, userId: user.id, archived: false },
      select: { setupStatus: true, instance: true, layout: true },
    });
    if (project?.layout === 'workspace' && !needsBoxRelaunch(project.setupStatus, project.instance)) {
      const { retried, dispatch } = await retryWorkspace(id);
      if (dispatch === 'unsupported') return { status: 409, body: { error: WORKSPACE_UNSUPPORTED } };
      if (retried.length === 0 && dispatch !== 'dispatched') return { status: 409, body: { error: 'No repository of this project failed to clone.' } };
      const row = await prisma.project.findUnique({ where: { id }, select: { setupStatus: true } });
      return { status: 202, body: { setupStatus: row?.setupStatus ?? 'pending', retried } };
    }
    if (project && needsBoxRelaunch(project.setupStatus, project.instance)) {
      return await relaunchBoxFor(user, project.instance!, opts.setupEnabled);
    }
    const target = await ownedBoxProject(user, id);
    if ('status' in target) return target;
    const outcome = await applySetupEvent(target, { kind: 'retry' });
    if (outcome.kind === 'refused') return { status: 409, body: { error: outcome.error } };
    if (outcome.kind !== 'applied') return { status: 409, body: { error: 'Only a failed clone can be retried.' } };
    const view = agentView(target.instanceId);
    if (view.kind === 'present') {
      await applySetupEvent(target, { kind: 'agent-connected', capabilities: view.capabilities }).catch(err => {
        console.error(`[CLONE] ${target.projectId}: dispatch after retry failed:`, (err as Error).message);
      });
    }
    const row = await prisma.project.findUnique({ where: { id: target.projectId }, select: { setupStatus: true } });
    return { status: 202, body: { setupStatus: row?.setupStatus ?? 'pending' } };
  } catch (err) {
    console.error('[PROJECTS clone retry]', err);
    return { status: 500, body: { error: 'Failed to retry the clone' } };
  }
}

export async function startEmptyFor(user: Express.User, id: string): Promise<RouteResult> {
  try {
    const target = await ownedBoxProject(user, id);
    if ('status' in target) return target;
    if (target.layout === 'workspace') {
      return { status: 409, body: { error: 'A project with several repositories cannot start empty: retry the repositories that failed.' } };
    }
    if (!isProjectAgentConnected({ userId: user.id, instanceId: target.instanceId })) {
      return { status: 503, body: { error: 'Box agent is not connected' } };
    }
    const outcome = await applySetupEvent(target, { kind: 'start-empty' });
    if (outcome.kind === 'refused') return { status: 409, body: { error: outcome.error } };
    if (outcome.kind === 'ignored') return { status: 409, body: { error: 'Only a failed clone can start empty.' } };
    const project = await prisma.project.findUnique({
      where: { id: target.projectId },
      include: { workflows: true, workstreams: { orderBy: { createdAt: 'asc' } } },
    });
    return { status: 200, body: project };
  } catch (err) {
    console.error('[PROJECTS clone start-empty]', err);
    return { status: 500, body: { error: 'Failed to start the project empty' } };
  }
}

export async function renameOwnedProject(user: Express.User, id: string, newName: unknown): Promise<RouteResult> {
  return notifyOnSuccess(await renameProjectRow(user, id, newName), user.id, 'projects');
}

async function renameProjectRow(user: Express.User, id: string, newName: unknown): Promise<RouteResult> {
  try {
    if (!newName || typeof newName !== 'string') { return { status: 400, body: { error: 'name required' } }; }

    if (!/^[a-zA-Z0-9_-]+$/.test(newName)) {
      return { status: 400, body: { error: 'name must be alphanumeric with dashes/underscores only' } };
    }
    if (isReservedProjectName(newName)) { return { status: 400, body: { error: RESERVED_NAME_ERROR } }; }

    const project = await prisma.project.findFirst({
      where: { id, userId: user.id },
      include: {
        workflows: { include: { workstream: true } },
        instance: { select: { hostHome: true, status: true } },
        repos: { orderBy: { position: 'asc' } },
        workstreams: { select: { name: true, branch: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!project) { return { status: 404, body: { error: 'Not found' } }; }
    if (!projectKindTraits(project.kind).canRenameProject) { return { status: 400, body: { error: kindRefusal(project.kind, 'be renamed') } }; }
    const workspace = isWorkspace(project);
    if (workspace && !project.instance) { return { status: 409, body: { error: 'A project with several repositories can only be renamed on its box' } }; }

    const oldName = project.name;
    if (oldName === newName) { return { status: 200, body: { ok: true } }; }

    const taken = await prisma.project.findFirst({
      where: { userId: user.id, instanceId: project.instanceId, name: newName },
      select: { id: true },
    });
    if (taken) return { status: 409, body: { error: 'A project with that name already exists' } };

    const username = user.unixUsername;
    const projectHost = { userId: user.id, instanceId: project.instanceId };
    const agentConnected = isProjectAgentConnected(projectHost);
    if (project.instance) {
      const refused = boxRenameError(project.instance.status, agentConnected);
      if (refused) return refused;
    }
    if (workspace) {
      // Each repository's checkout and every workstream's worktree of it record
      // each other's paths, so the box repairs them all after the move.
      const refusal = workspaceRenameRefusal({ capabilities: projectAgentCapabilities(projectHost), repos: project.repos });
      if (refusal) return { status: refusal.status, body: { error: refusal.error, ...(refusal.code ? { code: refusal.code } : {}) } };
    }

    const providerRestarts: Array<{ provider: string; workstream: string }> = [];
    for (const wf of project.workflows) {
      if (wf.type !== 'agent' || !agentConnected) continue;
      const provider = resolveAgentProvider(wf.provider, user.defaultAgentProvider);
      if (provider === 'codex') {
        await sendForProject(projectHost, 'codex-session-stop', {
          sessionName: tmux.sessionName(username, oldName, 'agent', wf.workstream.name),
        }, CODEX_SESSION_STOP_TIMEOUT_MS).catch(() => {});
      }
      providerRestarts.push({ provider, workstream: wf.workstream.name });
    }
    // The Codex bridges stopped above follow the sessions' names, so they come
    // back under whichever name the project ends up with.
    const restartCodex = async (projectName: string) => {
      for (const restart of providerRestarts) {
        if (restart.provider !== 'codex') continue;
        await ensureAgentSessionsAndLaunch({
          userId: user.id,
          unixUsername: username,
          projectName,
          provider: restart.provider,
          instanceId: project.instanceId,
          workstream: restart.workstream,
          hostHome: project.instance?.hostHome ?? null,
          // On the thread it had: the box's record followed the rename
          // (agent/codex-pane.js); an older agent starts fresh.
          resume: true,
        }).catch(() => {});
      }
    };

    const sessions = renameSessionPairs(
      username, oldName, newName,
      project.workflows.map(wf => ({ type: wf.type, workstream: wf.workstream.name })),
    );
    if (project.instance) {
      // The box holds the sessions and the directory, so it renames both.
      const pathOf = (name: string) => tmux.projectDirFor({
        name, user: { unixUsername: username }, instance: { hostHome: project.instance!.hostHome },
      });
      let workspacePlan: { repos: string[]; guides: ReturnType<typeof workspaceGuideWrites> } | undefined;
      if (workspace) {
        const dirIn = (name: string, ws: string) => tmux.projectDirFor({ name, user: { unixUsername: username }, instance: { hostHome: project.instance!.hostHome } }, ws);
        const guides: ReturnType<typeof workspaceGuideWrites> = [];
        for (const ws of project.workstreams) {
          const listed = ws.name === 'main' ? guideRepos(project.repos) : await workstreamGuideRepos(projectHost, dirIn(oldName, ws.name), project.repos);
          guides.push(...workspaceGuideWrites({ project: newName, repos: listed, workstreams: [ws], dirFor: w => dirIn(newName, w) }));
        }
        workspacePlan = { repos: project.repos.map(r => r.name), guides };
      }
      // The box carries the project's Claude and pi conversations to the new folder (services/renameConversations.ts).
      const conversations = await carriesConversations(user, projectHost);
      try {
        const answer = await sendForProject(projectHost, 'project-rename', {
          sessions, fromDir: pathOf(oldName), toDir: pathOf(newName),
          ...(workspacePlan ? { workspace: workspacePlan } : {}),
          ...(conversations ? { conversations: true } : {}),
        }, workspacePlan ? WORKSPACE_RENAME_TIMEOUT_MS : PROJECT_RENAME_TIMEOUT_MS);
        if (conversations) afterConversationsMoved(user.id, projectHost, answer);
      } catch (err) {
        await restartCodex(oldName);
        return boxRenameRpcError(err instanceof Error ? err.message : String(err));
      }
    } else {
      // Which workstream each agent pane is, for the poller's replay of a rename a start may race.
      const agentWorkstream = new Map(project.workflows.filter(wf => wf.type === 'agent')
        .map(wf => [tmux.sessionName(username, oldName, 'agent', wf.workstream.name), wf.workstream.id]));
      for (const { from, to } of sessions) {
        try {
          await tmux.renameSession(from, to);
          // Its Cursor estimate follows, only once tmux has renamed it (tmuxPoller.ts renamePollerSession).
          const ws = agentWorkstream.get(from);
          renamePollerSession(from, to, username, ws);
        } catch { /* session may not exist */ }
      }
      try {
        await rename(tmux.projectDir(username, oldName), tmux.projectDir(username, newName));
      } catch { /* dir may not exist yet */ }
    }

    for (const { from, to } of sessions) {
      // A live session keeps its status and meta under the new name, as a
      // workstream rename does: a busy agent stays busy, so the stop that ends
      // its turn is still stamped, and a stopped one keeps its stoppedAt for
      // the sidebar marker. Nothing live (or an exited
      // agent) seeds idle as before, keeping any stop time it had.
      const live = getAllStatuses().get(statusKey(project.instanceId, from));
      if (!moveStatus(from, to, project.instanceId)) {
        setStatus(to, 'idle', { instanceId: project.instanceId, stoppedAt: live?.stoppedAt, activeAt: live?.activeAt });
      }
      notifyStatusChange(to, project.instanceId);
    }

    // Update DB
    await prisma.project.update({
      where: { id: project.id },
      data: { name: newName },
    });
    await renameSpawnProject(user, project.id, newName);

    const updated = await prisma.project.findUnique({
      where: { id: project.id },
      include: { workflows: true, workstreams: { orderBy: { createdAt: 'asc' } } },
    });
    await restartCodex(newName);
    return { status: 200, body: updated };
  } catch (err: unknown) {
    if ((err as { code?: string }).code === 'P2002') {
      return { status: 409, body: { error: 'A project with that name already exists' } };
    }
    return { status: 500, body: { error: 'Failed to rename project' } };
  }
}

export interface ArchiveOptions {
  /**
   * Keep the workflow rows (the agent and its provider) on the archived
   * project. The simple UI's chat archive does, so an archived chat is still
   * known as a chat and its reopen needs nothing re-chosen (routes/chats.ts).
   */
  keepWorkflows?: boolean;
  /** A box credential may only archive an automation whose home project is on its own box, and only that box's checkouts. */
  boxScope?: string | null;
}

export async function archiveOwnedProject(user: Express.User, id: string, opts: ArchiveOptions = {}): Promise<RouteResult> {
  return notifyOnSuccess(await archiveProjectRow(user, id, opts), user.id, 'projects');
}

async function archiveProjectRow(user: Express.User, id: string, opts: ArchiveOptions): Promise<RouteResult> {
  try {
    const project = await prisma.project.findFirst({
      where: { id, userId: user.id },
      include: { workflows: { include: { workstream: true } }, workstreams: { select: { id: true, name: true } } },
    });
    if (!project) { return { status: 404, body: { error: 'Not found' } }; }
    if (!projectKindTraits(project.kind).canArchive) { return { status: 400, body: { error: kindRefusal(project.kind, 'be archived') } }; }

    const checkouts = project.kind === 'automation' ? await prisma.project.findMany({
      where: { automationHomeProjectId: id, userId: user.id, kind: 'automation-checkout', archived: false },
      include: { workflows: { include: { workstream: true } }, workstreams: { select: { id: true, name: true } } },
    }) : [];
    // A box credential acts on its own box only, its checkouts included: a managed checkout a past run left on
    // another box is archived by the owner's web delete (scope null), never commanded through a local token.
    if (opts.boxScope && project.instanceId !== opts.boxScope) {
      return { status: 404, body: { error: 'Not found' } };
    }
    // Archiving the home project hides a run's link (a checkout link needs an unarchived home), so it must not
    // leave a checkout this credential cannot reach: a managed checkout a past run left on another box keeps its
    // preview shares (a guest's only gate is that row's `archived` flag) and any chat still running there, and this
    // local token cannot close either. Refuse, and send the owner to the web archive, whose scope null targets
    // every checkout; a wider scope that succeeds after hiding the home would report a deletion it did not finish.
    if (opts.boxScope) {
      const remote = checkouts.filter(c => c.instanceId !== opts.boxScope);
      if (remote.length) {
        return { status: 409, body: { error: 'This automation has a checkout on another of your boxes. Archive it from the web to close that checkout.' } };
      }
    }
    const targets = opts.boxScope ? [project, ...checkouts.filter(c => c.instanceId === opts.boxScope)] : [project, ...checkouts];
    // Check all checkouts first. A running turn on any of them blocks the archive.
    for (const target of targets) {
      const host = { userId: user.id, instanceId: target.instanceId };
      const blocked = await revokeChats(
        (type, payload) => sendForProject(host, type, payload),
        isProjectAgentConnected(host),
        target.id,
        target.workstreams,
      );
      if (blocked) return { status: 409, body: { error: blocked } };
    }

    for (const project of targets) {
      const username = user.unixUsername;

      // Kill all tmux sessions for this project — via the project's agent.
      for (const wf of project.workflows) {
        const wsName = wf.workstream.name;
        if (wf.type === 'agent') {
          await stopAgentSessions({
            userId: user.id,
            unixUsername: username,
            projectName: project.name,
            provider: resolveAgentProvider(wf.provider, user.defaultAgentProvider),
            instanceId: project.instanceId,
            workstream: wsName,
          });
        } else {
          await tmux.killSession(tmux.sessionName(username, project.name, 'data', wsName));
          await tmux.killSession(tmux.sessionName(username, project.name, 'data-ctrl', wsName));
        }
      }
      // The terminal slots belong to each workstream, not to any workflow:
      // an agentless workstream's tabs — and any slot a
      // workflow stop above missed — die with the archive too. Every workstream
      // of the project, workflow or not.
      for (const ws of project.workstreams) {
        await stopTerminalSlots({
          userId: user.id,
          unixUsername: username,
          projectName: project.name,
          instanceId: project.instanceId,
          workstream: ws.name,
        }).catch(() => {});
      }

    }

    // Mark each checkout archived, keeping its directory, before ending its previews.
    for (const project of targets) {
      if (!opts.keepWorkflows) await prisma.workflow.deleteMany({ where: { projectId: project.id } });
      await prisma.project.update({ where: { id: project.id }, data: { archived: true } });
      const host = { userId: user.id, instanceId: project.instanceId };
    // Its preview shares end: guests closed, profiles forgotten.
      await endPreviewShares({ projectId: project.id }, 'project-archived', host)
        .catch(err => console.warn(`[PREVIEW-SHARE] ending ${project.name}'s shares failed: ${(err as Error).message}`));
      // And its preview audiences, so their links end (services/previewAudience.ts); names stay held (SR19).
      await endPreviewAudiences({ projectId: project.id }, 'project-gone')
        .catch(err => console.warn(`[PREVIEW-AUDIENCE] ending ${project.name}'s previews failed: ${(err as Error).message}`));
    }

    return { status: 200, body: { ok: true } };
  } catch {
    return { status: 500, body: { error: 'Failed to archive project' } };
  }
}

export function projectsRouter(): Router {
  const router = Router();

  const list: RequestHandler = async (req, res) => {
    try {
      const checkoutId = typeof req.query.automationCheckout === 'string' ? req.query.automationCheckout : undefined;
      res.json(await listProjectsFor(req.user!.id, { userProjects: await userProjectsEnabled(req.user!), checkoutId }));
    } catch {
      res.status(500).json({ error: 'Failed to list projects' });
    }
  };

  const create: RequestHandler = async (req, res) => {
    // spawnId is the spawn route's alone: a browser body naming one would
    // link that spawn's brief to this project (routes/spawns.ts); kind is the
    // automations route's (routes/automations.ts).
    const { spawnId: _spawnId, kind: _kind, ...input } = (req.body ?? {}) as CreateProjectInput;
    sendResult(res, await createProjectFor(req.user!, input));
  };

  const update: RequestHandler = async (req, res) => {
    try {
      const { name, description, color, archived } = req.body;
      const existing = await prisma.project.findFirst({ where: { id: req.params.id, userId: req.user!.id } });
      if (!existing) { res.status(404).json({ error: 'Not found' }); return; }
      // MetaTerm is a managed singleton: only cosmetic fields may change here.
      // Its name is what its tmux sessions are keyed on, and archiving must go
      // through the guarded archive route (which refuses it too).
      const traits = projectKindTraits(existing.kind);
      if ((name !== undefined && !traits.canRenameProject) || (archived !== undefined && !traits.canArchive)) {
        res.status(400).json({ error: kindRefusal(existing.kind, 'be renamed or archived') });
        return;
      }
      if (name !== undefined && isReservedProjectName(String(name))) {
        res.status(400).json({ error: RESERVED_NAME_ERROR });
        return;
      }
      if (archived === true && !existing.archived) {
        const workstreams = await prisma.workstream.findMany({ where: { projectId: existing.id }, select: { id: true, name: true } });
        const host = { userId: req.user!.id, instanceId: existing.instanceId };
        const blocked = await revokeChats(
          (type, payload) => sendForProject(host, type, payload),
          isProjectAgentConnected(host),
          existing.id,
          workstreams,
        );
        if (blocked) { res.status(409).json({ error: blocked }); return; }
      }
      // A checkout of an archived team project stays archived (services/teamArchiveHold.ts).
      if (archived === false && existing.archived) {
        const held = await unarchiveUnlessHeld(existing.id, { name, description, color, archived });
        if (held) { res.status(held.status).json({ error: held.error, code: held.code }); return; }
        res.json({ ok: true });
        return;
      }
      await prisma.project.update({
        where: { id: existing.id },
        data: { name, description, color, archived },
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to update project' });
    }
  };

  // Archive a project: kill all tmux sessions, delete workflows, keep directory and DB record
  const archive: RequestHandler = async (req, res) => {
    sendResult(res, await archiveOwnedProject(req.user!, req.params.id));
  };

  const addWorkflow: RequestHandler = async (req, res) => {
    try {
      const { type, provider: providerInput } = req.body as {
        type: WorkflowType;
        provider?: string;
      };
      if (!['agent', 'data'].includes(type)) {
        res.status(400).json({ error: 'type must be agent or data' });
        return;
      }
      if (type === 'data' && providerInput) {
        res.status(400).json({ error: 'provider is only valid for agent workflows' });
        return;
      }

      const project = await prisma.project.findFirst({
        where: { id: req.params.id, userId: req.user!.id },
        include: { instance: { select: { hostHome: true } } },
      });
      if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
      if (!projectKindTraits(project.kind).canEditWorkflows) { res.status(400).json({ error: `${kindRefusal(project.kind, 'have its workflows changed')}: they are managed automatically` }); return; }

      if (type === 'agent' && providerInput && !isSelectableProvider(providerInput)) {
        res.status(400).json({ error: `provider must be one of: ${SELECTABLE_PROVIDER_IDS.join(', ')}` });
        return;
      }
      const provider = type === 'agent'
        ? normalizeProvider(providerInput, req.user!.defaultAgentProvider)
        : null;

      const ws = await ensureMainWorkstream(project.id);
      const workflow = await prisma.workflow.create({
        data: { projectId: project.id, workstreamId: ws.id, type, provider },
      });

      try {
        if (type === 'agent') {
          await ensureAgentSessionsAndLaunch({
            userId: req.user!.id,
            unixUsername: req.user!.unixUsername,
            projectName: project.name,
            provider: provider!,
            instanceId: project.instanceId,
            workstream: ws.name,
            hostHome: project.instance?.hostHome ?? null,
          });
        } else {
          await ensureDataSessions(
            { userId: req.user!.id, instanceId: project.instanceId },
            req.user!.unixUsername,
            project.name,
            ws.name,
            project.instance?.hostHome ?? null,
          );
        }
      } catch (err) {
        await prisma.workflow.delete({ where: { id: workflow.id } }).catch(() => {});
        throw err;
      }

      res.status(201).json(workflow);
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'P2002') {
        res.status(409).json({ error: 'Workflow type already exists for this project' });
        return;
      }
      res.status(500).json({ error: 'Failed to create workflow' });
    }
  };

  const removeWorkflow: RequestHandler = async (req, res) => {
    try {
      const type = req.params.type as WorkflowType;
      const project = await prisma.project.findFirst({
        where: { id: req.params.id, userId: req.user!.id },
        include: { workflows: { include: { workstream: true } } },
      });
      if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
      if (!projectKindTraits(project.kind).canEditWorkflows) { res.status(400).json({ error: `${kindRefusal(project.kind, 'have its workflows changed')}: they are managed automatically` }); return; }
      const workflow = project.workflows.find(w => w.type === type);
      const provider = normalizeProvider(workflow?.provider, req.user!.defaultAgentProvider);
      const wsName = workflow?.workstream.name ?? 'main';

      await prisma.workflow.deleteMany({ where: { projectId: project.id, type } });

      if (type === 'agent') {
        await stopAgentSessions({
          userId: req.user!.id,
          unixUsername: req.user!.unixUsername,
          projectName: project.name,
          provider,
          instanceId: project.instanceId,
          workstream: wsName,
        });
      } else {
        await tmux.killSession(tmux.sessionName(req.user!.unixUsername, project.name, 'data', wsName));
        await tmux.killSession(tmux.sessionName(req.user!.unixUsername, project.name, 'data-ctrl', wsName));
      }

      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to delete workflow' });
    }
  };

  const renameProject: RequestHandler = async (req, res) => {
    sendResult(res, await renameOwnedProject(req.user!, req.params.id, req.body?.name));
  };

  const togglePin: RequestHandler = async (req, res) => {
    try {
      const project = await prisma.project.findFirst({
        where: { id: req.params.id, userId: req.user!.id },
      });
      if (!project) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      const updated = await prisma.project.update({
        where: { id: project.id },
        data: { pinned: !project.pinned },
      });
      res.json({ pinned: updated.pinned });
    } catch {
      res.status(500).json({ error: 'Failed to toggle pin' });
    }
  };

  // Bulk pin/unpin. Unlike togglePin, the target state is explicit so a mixed
  // selection ends up uniform. Scoped to the caller's owned projects (same guard
  // togglePin uses), so collaborator/foreign ids are silently skipped.
  const bulkPin: RequestHandler = async (req, res) => {
    try {
      const parsed = parseBulkPinBody(req.body);
      if ('error' in parsed) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      const result = await prisma.project.updateMany({
        where: { id: { in: parsed.projectIds }, userId: req.user!.id },
        data: { pinned: parsed.pinned },
      });
      res.json({ updated: result.count });
    } catch {
      res.status(500).json({ error: 'Failed to update pins' });
    }
  };

  // Capture pane content for a project session — works for projects you own
  // OR projects shared with you. Routes through the owner's agent so the
  // requester sees what's actually on screen for the owner's tmux.
  // Auth: session cookie OR Bearer agent token (so an agent on a user's box
  // can curl this directly).
  const capture: RequestHandler = async (req, res) => {
    const result = await captureFor(req.user!.id, req.params.id, req.params.role, req.query, req.agentInstanceId ?? 'browser');
    res.status(result.status).json(result.body);
  };

  const history: RequestHandler = async (req, res) => {
    const result = await historyFor(req.user!.id, req.params.id, req.params.role, req.query, req.agentInstanceId ?? 'browser');
    res.status(result.status).json(result.body);
  };

  router.get('/', requireAuthOrAgentToken, asyncHandler(list));
  // Starter repos for "first project" (first-run wizard). Before any /:id route.
  router.get('/templates', requireAuth, (_req, res) => {
    res.json(PROJECT_TEMPLATES.map(t => ({ id: t.id, label: t.label, repoUrl: t.repoUrl, blurb: t.blurb })));
  });
  router.post('/', requireAuth, asyncHandler(create));
  // Must precede the `/:id` routes — `/bulk/pin` would otherwise match
  // `/:id/pin` with id="bulk".
  router.post('/bulk/pin', requireAuth, asyncHandler(bulkPin));
  router.put('/:id', requireAuth, asyncHandler(update));
  router.post('/:id/rename', requireAuth, asyncHandler(renameProject));
  router.post('/:id/pin', requireAuth, asyncHandler(togglePin));
  router.post('/:id/archive', requireAuth, asyncHandler(archive));
  router.post('/:id/workflows', requireAuth, refuseParkedBox('id'), refuseUnreadySetup('id'), asyncHandler(addWorkflow));
  router.post('/:id/clone/retry', requireAuth, refuseParkedBox('id'), asyncHandler(async (req, res) => {
    const setupEnabled = (req.body as { setupEnabled?: unknown } | undefined)?.setupEnabled;
    sendResult(res, await retryCloneFor(req.user!, req.params.id, typeof setupEnabled === 'boolean' ? { setupEnabled } : {}));
  }));
  // Runs on: Auto: a waiting session whose box won't wake moves to a new box (behind box-placement-enabled).
  router.post('/:id/new-box', requireAuth, asyncHandler(async (req, res) => {
    sendResult(res, await moveToNewBoxFor(req.user!, req.params.id));
  }));
  router.post('/:id/clone/start-empty', requireAuth, refuseParkedBox('id'), asyncHandler(async (req, res) => {
    sendResult(res, await startEmptyFor(req.user!, req.params.id));
  }));
  // A multi-repo project's repositories after creation (routes/projectRepos.ts).
  router.get('/:id/repos', requireAuth, asyncHandler(async (req, res) => {
    sendResult(res, await listProjectRepos(req.user!, req.params.id));
  }));
  router.post('/:id/repos', requireAuth, refuseParkedBox('id'), asyncHandler(async (req, res) => {
    sendResult(res, await addProjectRepo(req.user!, req.params.id, req.body));
  }));
  router.delete('/:id/workflows/:type', requireAuth, asyncHandler(removeWorkflow));
  router.get('/:id/sessions/:role/capture', requireAuthOrAgentToken, asyncHandler(capture));
  // The pane output log's tail, for the phone's "Load earlier" (routes/paneHistory.ts).
  router.get('/:id/sessions/:role/history', requireAuthOrAgentToken, asyncHandler(history));

  return router;
}

/**
 * A listed workstream: its row, its ask thread, and the signs the simple UI
 * reads for a main that was never used: `hasTranscript`, its chat has a stored
 * transcript, and on main `hasTurns`, it has
 * banked working time (services/workstreamUse.ts). `heldWaiting`: how many of
 * its messages wait on the orchestrator for it to come up (chatHeld.ts), such
 * as a new session's first message while its box and checkout are set up, so
 * the sidebar reads it as starting rather than Not running; absent
 * for none. `checkout`: each repository's branch or detached HEAD at the chat's
 * last turn end (services/chatGitState.ts), which the branch line shows over
 * `branch`, the one the session was created on; absent before one was recorded.
 */
function workstreamView<W extends SessionIconRow & { name: string; _count: { chatTranscripts: number; chatHeldMessages?: number }; chatTranscripts?: { gitState: unknown }[] }>(
  { _count, chatTranscripts, icon, ...w }: W, mainUsed: boolean,
) {
  const held = _count.chatHeldMessages ?? 0;
  const checkout = checkoutOf(chatTranscripts?.[0]?.gitState);
  return {
    ...w, icon: sessionIconOf({ ...w, icon }), hasTranscript: _count.chatTranscripts > 0, ...(held > 0 ? { heldWaiting: held } : {}), ...(w.name === 'main' ? { hasTurns: mainUsed } : {}),
    ...(checkout ? { checkout } : {}),
  };
}

/**
 * Every live project the user owns or has been shared, with its workflows and
 * workstreams (main first). GET /api/projects and the TUI's
 * GET /api/cli/v1/lobby both answer with this.
 *
 * `userProjects` (user-projects-enabled, read by the caller): the person's
 * checkouts without a project get one first (ensureUserProjects), and each of
 * their own carries its `userProjectId`. Off, and on a shared checkout, it is
 * null: a collaborator never sees the owner's project.
 */
export async function listProjectsFor(userId: string, opts: { userProjects?: boolean; checkoutId?: string } = {}) {
  if (opts.userProjects) {
    const backfill = await ensureUserProjects(userId).catch(err => { console.warn(`[USER-PROJECTS] ${userId}: backfill on list failed: ${(err as Error).message}`); return null; });
    // Its raw-SQL attach pushes nothing of itself: the person's other tabs re-read.
    if (backfill && backfill.attached > 0) notifyWorkspaceChange(userId, 'projects');
  }
  const projectInclude = {
    workflows: true,
    // An ask's chat carries its thread, whose title the simple UI names it by, and
    // the workstream and repository it asks, which a follow-up names (a session
    // dragged into a composer); the
    // transcript count says whether a chat was ever used (hasTranscript).
    workstreams: {
      orderBy: { createdAt: 'asc' as const },
      include: {
        icon: { select: { mimeType: true, data: true } },
        askThread: { select: { id: true, title: true, parentProjectId: true, parentWorkstream: true, workstream: true, repoName: true } },
        // Held messages still waiting (not refused): the sidebar's "starting" (workstreamView heldWaiting).
        _count: { select: { chatTranscripts: true, chatHeldMessages: { where: { error: null } } } },
        // The live session's git state at its last turn end, for the branch line's `checkout` (services/chatGitState.ts).
        chatTranscripts: { where: { current: true }, select: { gitState: true }, orderBy: { updatedAt: 'desc' as const }, take: 1 },
      },
    },
    user: { select: { unixUsername: true } },
    // Only for repoKeys: a workspace's repositories, in checkout order.
    repos: { select: { url: true, position: true }, orderBy: { position: 'asc' as const } },
  };
  // Run links can look up a single managed checkout. It stays out of navigation and pickers.
  const linked = opts.checkoutId ? await prisma.project.findFirst({
    where: { id: opts.checkoutId, archived: false, kind: 'automation-checkout' }, include: projectInclude,
  }) : null;
  const home = linked?.automationHomeProjectId ? await prisma.project.findFirst({
    where: { id: linked.automationHomeProjectId, userId: linked.userId, archived: false, kind: 'automation' }, select: { id: true },
  }) : null;
  const ownCheckout = home && linked?.userId === userId ? linked : null;
  const sharedCheckout = home && linked && linked.userId !== userId && await prisma.projectShare.findUnique({
    where: { projectId_userId: { projectId: home.id, userId } }, select: { projectId: true },
  }) ? { project: linked } : null;
  const owned = opts.checkoutId ? (ownCheckout ? [ownCheckout] : []) : await prisma.project.findMany({
    where: { userId, archived: false, kind: { in: LISTED_PROJECT_KINDS } },
    include: projectInclude,
    orderBy: [{ pinned: 'desc' }, { name: 'asc' }],
  });
  const shares = opts.checkoutId ? (sharedCheckout ? [sharedCheckout] : []) : await prisma.projectShare.findMany({
    where: { userId, project: { kind: { in: LISTED_PROJECT_KINDS } } },
    include: { project: { include: projectInclude } },
  });
  // Each chat's space, fixed at its first listing when nothing fixed it before (services/chatSpace.ts).
  const listed = [...owned, ...shares.map(s => s.project)];
  const mainOf = (p: { name: string; instanceId: string | null; user: { unixUsername: string } }) =>
    ({ username: p.user.unixUsername, project: p.name, instanceId: p.instanceId });
  const workstreams = listed.flatMap(p => p.workstreams);
  const listedIds = new Set(listed.map(p => p.id));
  const missingAskParents = new Set<string>();
  for (const { askThread } of workstreams) {
    if (askThread?.parentProjectId && askThread.parentWorkstream && !listedIds.has(askThread.parentProjectId)) {
      missingAskParents.add(askThread.parentProjectId);
    }
  }
  // Managed automation checkouts are excluded from the project list. Identify their asks so the sidebar can
  // fold them away even when it has no parent row. Ordinary missing parents still use the sidebar's fallback.
  const [used, automationParents] = await Promise.all([
    usedMains(listed.map(mainOf)),
    missingAskParents.size ? prisma.project.findMany({
      where: { id: { in: [...missingAskParents] }, userId, kind: 'automation-checkout' },
      select: { id: true },
    }) : [],
  ]);
  const automationParentIds = new Set(automationParents.map(p => p.id));
  const views = (p: typeof listed[number]) => {
    const mainUsed = used.has(mainUseKey(mainOf(p)));
    return p.workstreams.map(w => ({
      ...workstreamView(w, mainUsed),
      ...(w.askThread?.parentWorkstream && automationParentIds.has(w.askThread.parentProjectId ?? '') ? { automationAsk: true } : {}),
    }));
  };
  const boxOfWs = new Map(listed.flatMap(p => p.workstreams.map(ws => [ws.id, p.instanceId] as const)));
  await fixListedChatSpaces(workstreams, ws => boxOfWs.get(ws.id) ?? null)
    .catch(err => console.warn(`[PROJECTS] fixing chat spaces: ${(err as Error).message}`));

  return [
    ...owned.map(p => ({
      id: p.id, name: p.name, description: p.description, color: p.color,
      archived: p.archived, pinned: p.pinned, lastActiveAt: p.lastActiveAt,
      createdAt: p.createdAt, updatedAt: p.updatedAt,
      userId: p.userId, instanceId: p.instanceId, kind: p.kind, createdFor: p.createdFor, repoUrl: p.repoUrl, layout: p.layout,
      // The chat's Projects view groups sessions by this repository set (services/projectRepos.ts projectRepoKeys).
      repoKeys: projectRepoKeys(p),
      // The user-level project, only under its flag.
      userProjectId: opts.userProjects ? p.userProjectId : null,
      repoDefaultBranch: p.repoDefaultBranch, setupStatus: p.setupStatus, setupError: p.setupError,
      // The box's last report of the environment file's steps (services/projectEnvironment.ts).
      environmentStatus: p.environmentStatus ?? null,
      workflows: p.workflows, workstreams: views(p),
      // The owner's own trust tick, so New session can offer a worktree from a
      // fresh fetch Full access only where the project has it.
      chatTrusted: p.chatTrustedAt != null,
      // Its "Act as an orchestrator", which a worktree session's switch starts on.
      chatOrchestrator: p.chatOrchestrator,
      ownerUsername: p.user.unixUsername, role: 'owner' as const,
    })),
    ...shares
      .filter(s => !s.project.archived)
      .map(s => ({
        id: s.project.id, name: s.project.name, description: s.project.description,
        color: s.project.color, archived: s.project.archived,
        pinned: s.project.pinned, lastActiveAt: s.project.lastActiveAt,
        createdAt: s.project.createdAt, updatedAt: s.project.updatedAt,
        userId: s.project.userId, instanceId: s.project.instanceId, kind: s.project.kind,
        createdFor: s.project.createdFor, repoUrl: s.project.repoUrl, layout: s.project.layout,
        repoKeys: projectRepoKeys(s.project),
        // The owner's project is the owner's alone.
        userProjectId: null,
        repoDefaultBranch: s.project.repoDefaultBranch,
        setupStatus: s.project.setupStatus, setupError: s.project.setupError,
        environmentStatus: s.project.environmentStatus ?? null,
        workflows: s.project.workflows,
        workstreams: views(s.project),
        ownerUsername: s.project.user.unixUsername, role: 'collaborator' as const,
      })),
  ];
}

/**
 * Capture a project session's pane, for its owner or a collaborator. Routes
 * through the owner's agent so the requester sees what is on screen in the
 * owner's tmux. Backs the cookie/agent-token capture route and the CLI's.
 */
export async function captureFor(
  userId: string, projectId: string, role: string, query: Record<string, unknown>,
  /** Who is asking, for the rate-limit key: a bearer token's box id, 'cli', or 'browser'. */
  callerId: string = 'browser',
): Promise<{ status: number; body: unknown }> {
  const requestedLines = parseInt(query.lines as string, 10);
  const lines = Number.isFinite(requestedLines)
    ? Math.max(1, Math.min(1000, requestedLines))
    : 200;
  const workstream = typeof query.workstream === 'string' && query.workstream
    ? query.workstream
    : 'main';
  // ?styled=1 keeps SGR escapes (tmux `-e`) so a reader can tell dimmed
  // ghost-text from typed input. Best effort: agents predating the flag
  // ignore it and return plain text (their reply carries no `styled`).
  const styled = query.styled === '1' || query.styled === 'true';

  // Owner-or-share + allowlist-by-reconstruction live in assertSessionAccess,
  // shared with the MetaTerm list / send-keys routes. 404 on any denial.
  let access;
  try {
    access = await assertSessionAccess(userId, projectId, role, workstream);
  } catch (err) {
    if (err instanceof SessionAccessError) return { status: err.status, body: { error: err.message } };
    throw err;
  }
  const noPane = askChatPaneRefusal(access);
  if (noPane) return noPane;
  const sessionName = access.session;
  const ownerHost = access.host;

  // Per caller, not per user: a bearer-token caller (MetaTerm's MCP server,
  // keyed by its box) and a browser (the phone client polling at up to 1/s)
  // each get their own budget, so neither can starve the other with 429s.
  const rateKey = `${userId}:${callerId}:${sessionName}`;
  const now = Date.now();
  const last = captureRateLimits.get(rateKey) ?? 0;
  if (now - last < CAPTURE_MIN_INTERVAL_MS) {
    return { status: 429, body: { error: 'Rate limited (max 1 capture/sec per caller and session)' } };
  }
  captureRateLimits.set(rateKey, now);

  if (!isProjectAgentConnected(ownerHost)) {
    return { status: 503, body: { error: "Owner's agent is offline" } };
  }

  try {
    // Exact target: a dead slot name (`…-ctrl-2`)
    // must not prefix-match a longer live session (another project's pane).
    const result = await sendForProject(ownerHost, 'tmux-capture', { sessionName: tmux.exactPaneTarget(sessionName), lines, styled });
    return { status: 200, body: { session: sessionName, content: result.content ?? '', styled: result.styled === true } };
  } catch (err) {
    return { status: 503, body: { error: `Capture failed: ${(err as Error).message}` } };
  }
}
