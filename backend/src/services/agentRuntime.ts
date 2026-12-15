import * as tmux from './tmux';
import { instanceAgentTransport, isProjectAgentConnected, projectAgentCapabilities, sendForProject } from './agentRegistry';
import { AGENT_TRACE_CONTEXT_CAPABILITY, agentTraceparent, withSpan } from './tracing/spans';
import { launchCommandFor, PANE_KIND_ENV } from './launchCommand';
import { claimSpawnLaunch, isParkedSpawn, releaseSpawnLaunch, spawnTelemetryFor, unparkOnLaunch } from './agentSpawnStore';
import { paneFilesFor } from './projectFiles';
import { watchLaunchedSpawn } from './spawnStatusLog';
import { spawnFolderTrust } from './agentSpawn';
import { claimHandoffLaunch, releaseHandoffLaunch } from './agentHandoffStore';
import { registerPollerSession, unregisterPollerSession } from './tmuxPoller';
import { PROVIDERS, isBackendFor } from '../providers/registry';
import { isClaudeCode, isModelFor } from './modelChoices';
import { FIREWORKS_AUTO_MODEL_ID, fireworksContext, fireworksMenuArg, normalizeFireworksModelId, type FireworksModels } from './fireworksGateway';
import { fireworksModelsForBox, fireworksToolSearchForBox } from './fireworksFlag';
import { vercelLaunchFor } from './vercelGateway';
import { refusalLine, resumeOrFresh } from './launchCommand';
import { NOTICE_SAFE } from './toolUpdate/notice';
import { classifyForeground, foregroundIsShell } from './foregroundProbe';
import { refuseUnreadySessions, SessionGateError, type SetupAdmission } from './sessionGate';
import { recordProductEvent } from './productEvents';
import { rememberUserKey } from './userKeys';
import { firstPromptLaunchCommand, firstPromptPath } from './firstPrompt';
import { resolveProjectRoot } from './projectPaths';
import { prisma } from '../db';
import { claimUpdateSettled } from './claimUpdateGate';
import { isSpaceSlackChat } from './spaceSlack/slackChatName';
import { isPanelessWorkstream } from './threadChat';
import { codexPaneThreadResumeOn } from './codexPaneThreadFlag';

/** What an agent announces when it records each Codex pane's thread and resumes it on `resumeThread` (agent/codex-pane.js). */
export const CODEX_PANE_THREAD_CAPABILITY = 'codex-pane-thread-v1';

/**
 * What a relaunch's codex-session-start asks of the pane's thread record, on
 * a box whose agent announces codex-pane-thread-v1 (an
 * agent change is gated on a capability as well as its flag):
 *   - `resumeThread` with codex-pane-thread-resume-enabled on for the pane's
 *     owner and box: take the recorded thread back up;
 *   - `keepThread` with it off: start fresh, but keep the record. A relaunch
 *     (reconstruction, a dead client's, a rename's) is not a new pane, and a
 *     rollout with the flag still off would otherwise wipe every pane's
 *     record before the flag could use it (Bugbot on #2465).
 * An older agent gets neither; it would ignore them anyway. The capability
 * is read the way every project RPC finds its agent (an instance's, or a
 * host agent's by user), so a project with no instanceId counts too.
 */
export async function codexThreadFields(userId: string, instanceId: string | null, workstreamId?: string | null, { resume = true }: { resume?: boolean } = {}): Promise<{ resumeThread?: true; keepThread?: true; paneKey?: string }> {
  if (!projectAgentCapabilities({ userId, instanceId }).includes(CODEX_PANE_THREAD_CAPABILITY)) return {};
  // paneKey: the workstream row's id. The box binds the record to it, so a
  // later workstream reusing the name (a new row) never takes the thread,
  // however the old one went (Bugbot on #2465). A rename keeps the row.
  // Sent on every start, a first launch's too, so no record is left without
  // it (Bugbot on #2465). resume false: the start is fresh or names its id.
  const key = workstreamId ? { paneKey: workstreamId } : {};
  if (!resume) return key;
  return await codexPaneThreadResumeOn(userId, instanceId) ? { resumeThread: true, ...key } : { keepThread: true, ...key };
}

/** The workstream row's id, the Codex pane's paneKey (agent/codex-pane-threads.js); null when it can't be read. */
async function workstreamIdOf(projectId: string | null | undefined, name: string): Promise<string | null> {
  if (!projectId) return null;
  try {
    const row = await prisma.workstream.findUnique({ where: { projectId_name: { projectId, name } }, select: { id: true } });
    return row?.id ?? null;
  } catch {
    return null;
  }
}


/**
 * Ask the right agent (the project's box if any, else the user's legacy
 * agent) whether an agent process is running in a given tmux session.
 *
 *   'running'     — foreground command looks like an agent (claude, codex, etc.)
 *   'not-running' — session doesn't exist or pane is just a shell
 *   'busy'        — git or a git-* helper is the process-group leader. A
 *                   checkout fetch has to be that leader: a subshell wrapping
 *                   it shows up here as bash or zsh and looks idle.
 *   'unknown'     — RPC failed; we can't tell. Callers should NOT relaunch
 *                   into "unknown" because typing keys into a session whose
 *                   state we can't verify could clobber an active prompt.
 */
async function probeAgentSession(
  project: { userId: string; instanceId: string | null },
  sessionName: string,
  provider?: string,
): Promise<'running' | 'not-running' | 'unknown' | 'busy'> {
  return (await probePaneForeground(project, sessionName, provider)).probe;
}

/**
 * The probe with the pane's raw foreground command kept: classifyForeground
 * files a shell and every unrecognized job (a `make`, an editor) under
 * `not-running` alike, and only foregroundIsShell says which is which. An
 * orphan flag rides along when the demotion to `not-running` was a dead
 * bridge client's — a pane only its own start may interrupt.
 */
async function probePaneForeground(
  project: { userId: string; instanceId: string | null },
  sessionName: string,
  provider?: string,
): Promise<{ probe: 'running' | 'not-running' | 'unknown' | 'busy'; cmd: string | null; orphan?: true }> {
  try {
    const result = await sendForProject(project, 'tmux-foreground-cmd', { sessionName });
    const probe = classifyForeground(result?.cmd);
    // A dead Codex client is relaunched whatever codex-pane-thread-resume-enabled
    // says: it never works again, and a pane whose bridge the orchestrator just
    // stopped (a project rename) would otherwise stay at "Reconnect failed"
    // (Devin on #2465). The flag decides only whether the relaunch resumes its thread.
    const orphan = probe === 'running' && orphanBridgeClient(provider, result) ? true as const : undefined;
    return {
      probe: orphan ? 'not-running' : probe,
      cmd: typeof result?.cmd === 'string' ? result.cmd : null,
      ...(orphan ? { orphan } : {}),
    };
  } catch {
    return { probe: 'unknown', cmd: null };
  }
}

/**
 * A bridge provider's client (Codex) still in the foreground of a pane whose
 * bridge the box no longer runs: the app server it is a --remote client of is
 * gone (an agent restart stops every bridge), and Codex does not exit for
 * that, it sits at "Reconnect failed" for good. Such a pane is relaunched like
 * one at its shell: the bridge's start interrupts the dead client first, and
 * the relaunch resumes the pane's thread. Only the agent can tell such a
 * client from a live standalone Codex, or from any other job the probe calls
 * running (it reads the client's `--remote` port, agent/tmux-args.js
 * isOrphanRemoteClient), so only its `codexOrphan: true` counts. An agent
 * that predates it reports nothing, and the pane counts as running, as before.
 */
export function orphanBridgeClient(provider: string | undefined, result: { codexOrphan?: unknown } | null | undefined): boolean {
  return !!provider && !!PROVIDERS[provider]?.needsBridge && result?.codexOrphan === true;
}

/**
 * How long a `codex-session-start` may take on the box: it stops the pane's
 * old bridge (up to 7 s) and any a previous agent left, waits for the pane's
 * shell (3 s), then for the new app server to answer (20 s, agent/codex-pane.js).
 * sendForProject's 10 s default would report a timeout for a start that is
 * still on its way (Devin on #2465).
 */
export const CODEX_SESSION_START_TIMEOUT_MS = 45_000;

/**
 * How long a `codex-session-stop` may take: the agent waits for the bridge to
 * exit (6 s, then 1 s more after a SIGKILL of its group), past sendForProject's
 * 10 s default once the RPC queues behind others (Bugbot on #2465).
 */
export const CODEX_SESSION_STOP_TIMEOUT_MS = 15_000;

/** What an agent announces when it can pre-accept Claude Code's folder-trust prompt (agent/claude-trust.js). */
const CLAUDE_TRUST_CAPABILITY = 'claude-trust-folder-v1';

/**
 * Before a spawned Claude starts on its brief: mark its folder trusted, so it
 * does not sit at "Is this a project you trust?" with the brief unread. Only
 * when spawnFolderTrust names a check, which the box makes against the folder
 * on disk (an empty new project, or the owner-trusted project's own tree), and
 * the box's agent can do it; otherwise the prompt stays for the user. Never
 * throws: the launch goes on either way.
 */
async function trustSpawnFolder(
  host: { userId: string; instanceId: string | null },
  k: { provider: string; capabilities: readonly string[]; project: { repoUrl: string | null; chatTrustedAt: Date | null } | null | undefined; projDir: string; label: string },
): Promise<void> {
  const check = spawnFolderTrust(k.project);
  if (k.provider !== 'claude' || !check || !k.capabilities.includes(CLAUDE_TRUST_CAPABILITY)) return;
  try {
    const r = await sendForProject(host, 'claude-trust-folder', { path: k.projDir, check }, 45_000);
    if (r?.changed) console.log(`[SPAWN] ${k.label}: marked ${k.projDir} trusted for Claude Code (${check})`);
  } catch (err) {
    console.log(`[SPAWN] ${k.label}: folder left untrusted, Claude will ask (${check}):`, (err as Error).message);
  }
}

/**
 * One launch at a time per agent pane. Reconnect reconstruction and a
 * handoff restart's relaunch can reach the same killed pane at once; without
 * this both probe "no agent" before either types, and the second types its
 * launch on top of the first (the resume command over the handoff, say).
 * Under the lock the second waits, and its probe — after the first has typed
 * and the 500 ms settle — sees the agent the first one started. In-process:
 * both paths run in the orchestrator that holds the box's socket.
 */
const paneLocks = new Map<string, Promise<unknown>>();
/**
 * The lock outlives a launch that typed by this long (the caller is not held
 * up): the agent typed into the pane needs a moment to become its foreground
 * process, and reconstruction probes before its own settle, so a second
 * launcher let in at once could still see the shell.
 */
export const PANE_LAUNCH_SETTLE_MS = 1_000;
let paneLaunchSettleMs = PANE_LAUNCH_SETTLE_MS;

/** Tests that launch into one pane again and again set this to 0 rather than wait it out each time. */
export function setPaneLaunchSettleForTests(ms: number): void {
  paneLaunchSettleMs = ms;
}

/**
 * What an agent announces when its tmux-send-keys takes `interruptFirst` — the
 * C-c typed ahead of a launch into a shell (agent/pane-keys.js). An older
 * agent ignores the field, so the backend gates the launch's interrupt and its
 * one retype on this: a retype that would not interrupt first only appends to
 * the line a stuck shell is still reading.
 */
export const PANE_INTERRUPT_CAPABILITY = 'pane-interrupt-v1';

/**
 * After a typed launch, how long the pane gets to name the agent (or a job) as
 * its foreground. A launch can be typed into a shell that never runs it: a
 * line mangled in flight (a lost first byte — the Oh My Zsh update prompt ate
 * one before pane shells set DISABLE_AUTO_UPDATE, agent/tmux-args.js — or a
 * pane still on a continuation prompt from an earlier mangled send) leaves the
 * shell waiting for the rest, and the agent silently never starts. So the
 * launch waits for the agent to appear, and at a bare shell types the whole
 * launch once more, interrupting the stuck line first — the C-c the bridge's
 * start also sends (agent/codex-pane.js). A git job in the foreground (a
 * pre-launch checkout still running) is left alone to finish, and so is a
 * pane whose foreground cannot be read. The second attempt is the last: what
 * it leaves is logged, and the pane needs a restart or a Switch agent.
 */
export const LAUNCH_VERIFY_TIMEOUT_MS = 20_000;
export const LAUNCH_VERIFY_INTERVAL_MS = 500;
let launchVerifyTimeoutMs = LAUNCH_VERIFY_TIMEOUT_MS;
let launchVerifyIntervalMs = LAUNCH_VERIFY_INTERVAL_MS;
/** Tests set the timeout to 0 to skip the settle, or a small value to exercise it. */
export function setLaunchVerifyForTests(timeoutMs: number, intervalMs = 10): void {
  launchVerifyTimeoutMs = timeoutMs;
  launchVerifyIntervalMs = intervalMs;
}

const launchVerifySleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Poll the pane until an agent (or a job) holds its foreground, or the timeout
 * passes, and report the last classification.
 */
async function waitForPaneAgent(
  project: { userId: string; instanceId: string | null },
  sessionName: string,
  provider: string,
  timeoutMs: number,
): Promise<'running' | 'busy' | 'not-running' | 'unknown'> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const probe = await probeAgentSession(project, sessionName, provider);
    if (probe === 'running' || probe === 'busy') return probe;
    if (Date.now() >= deadline) return probe;
    await launchVerifySleep(launchVerifyIntervalMs);
  }
}

/**
 * A typed launch's settle: confirm the agent took the pane, and give a shell
 * that never ran the line one interrupt-and-retype. `launched` is the line the
 * first send typed, without any notice — a stuck shell does not need the echo
 * twice. The capability gate is checked by the caller (launchUnlocked).
 */
async function settleLaunchedAgent(
  project: { userId: string; instanceId: string | null },
  sessionName: string,
  provider: string,
  projectName: string,
  workstream: string,
  launched: string,
): Promise<void> {
  if (launchVerifyTimeoutMs <= 0) return;
  const probe = await waitForPaneAgent(project, sessionName, provider, launchVerifyTimeoutMs);
  if (probe === 'running' || probe === 'busy') return;
  if (probe !== 'not-running') {
    console.warn(`[LAUNCH] ${projectName}/${workstream}: the pane's foreground is ${probe} after the launch; not typing again`);
    return;
  }
  // The retype belongs only on a readable pane that names a shell:
  // classifyForeground files an unrecognized job (`make`, an editor) under
  // `not-running` with an idle shell, and a probe that went empty or unreadable
  // at the reprobe is unknown, not a shell — the C-c would land somewhere the
  // launch cannot see (Bugbot on #2593).
  const pane = await probePaneForeground(project, sessionName, provider);
  if (pane.probe !== 'not-running' || !pane.cmd?.trim() || !foregroundIsShell(pane.cmd)) {
    console.warn(`[LAUNCH] ${projectName}/${workstream}: the pane's foreground is ${pane.probe} (${pane.cmd?.trim() || 'unreadable'}) after the launch; not typing again`);
    return;
  }
  console.warn(`[LAUNCH] ${projectName}/${workstream}: the shell never ran the launch line; interrupting it and typing the launch again`);
  try {
    await sendForProject(project, 'tmux-send-keys', { sessionName, keys: launched, withEnter: true, interruptFirst: true });
  } catch (err) {
    console.warn(`[LAUNCH] ${projectName}/${workstream}: the retype failed (${(err as Error).message})`);
    return;
  }
  const again = await waitForPaneAgent(project, sessionName, provider, launchVerifyTimeoutMs);
  if (again === 'running' || again === 'busy') {
    console.warn(`[LAUNCH] ${projectName}/${workstream}: the second launch took`);
    return;
  }
  console.warn(`[LAUNCH] ${projectName}/${workstream}: the launch still did not take (pane foreground ${again}); the pane needs a restart`);
}

export async function withPaneLock<T>(key: string, fn: () => Promise<T>, settleMs: (result: T) => number = () => 0): Promise<T> {
  const prev = paneLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.then(r => settleMs(r), () => 0).then(ms => (ms ? new Promise(resolve => setTimeout(resolve, ms)) : undefined));
  paneLocks.set(key, tail);
  void tail.then(() => { if (paneLocks.get(key) === tail) paneLocks.delete(key); });
  return run;
}

export function paneLockKey(instanceId: string | null, session: string): string {
  return `${instanceId ?? 'local'}:${session}`;
}

export function resolveAgentProvider(
  workflowProvider?: string | null,
  userDefaultProvider?: string | null,
): string {
  return workflowProvider ?? userDefaultProvider ?? 'claude';
}

interface AgentRuntimeContext {
  userId: string;
  unixUsername: string;
  projectName: string;
  provider: string;
  /** The project's instanceId, or null if it lives on the user's legacy agent. */
  instanceId: string | null;
  /** Workstream name — 'main' for single-workstream projects (the default). */
  workstream: string;
  /**
   * The box's `Instance.hostHome`. Omitted by callers that don't have the
   * instance loaded, which resolves the project dir the way it always was.
   */
  hostHome?: string | null;
  /**
   * Shell to run in the agent pane BEFORE the agent's launch command (joined
   * with `&&`, so a failure leaves the pane at a prompt showing the error
   * rather than starting the agent in a half-made dir). Used for the pane
   * checkout of a repo project (services/projectTemplates.ts). Only honoured
   * on first launch; reconnects relaunch the bare agent. What keeps
   * reconstruction from typing the bare resume into that pane first is the
   * session gate: the project stays `pending` until this launch has typed the
   * clone, and reconstruction skips it until then.
   */
  preLaunch?: string;
  /**
   * The browser session recording the launch came from (its id). A
   * Claude launch on a box that can print the settings types it in, so the
   * session's spans are filed under that replay (services/launchCommand.ts).
   * Only on a first launch from a browser; reconnects relaunch the bare agent.
   */
  replaySessionId?: string | null;
  /** Lets the setup owner (services/projectClone.ts) launch before it commits the move. */
  admission?: SetupAdmission;
  /** The agent spawn whose brief this launch starts on, when the caller made one (routes/spawns.ts). */
  spawnId?: string | null;
  /**
   * Continue the pane's last conversation (the provider's resumeCommand)
   * instead of starting fresh: a parked spawn brought back.
   */
  resume?: boolean;
  /**
   * With `resume`, the conversation to resume by id, for a bridge provider
   * (Codex), whose pane the agent's codex-session-start launches, or one with
   * a resumeById (Cursor): a tool update's report names the one the pane had
   * (services/toolUpdate/panes.ts). Without it a bridge pane resumes the thread
   * its box recorded for it (resumeThread), and any other its resumeCommand.
   */
  resumeSessionId?: string;
  /**
   * One line the pane shows before the launch: a tool update's relaunch says
   * the tool was updated and why (services/toolUpdate/notice.ts). Typed only
   * when it passes NOTICE_SAFE, as an `echo` of a quoted string; a bridge
   * pane's (Codex) goes to the agent, which types it after its clear.
   */
  notice?: string;
  /**
   * What the agent's first launch starts on, when the user wrote it (a new
   * workstream for a PR, services/firstPrompt.ts). A spawn's brief or a
   * handoff wins; a provider without promptLaunch launches bare.
   */
  firstPrompt?: string | null;
  /**
   * The model backend to start the agent on (Workflow.backend).
   * Absent = the workstream's agent row says; null = the
   * harness's default.
   */
  backend?: string | null;
  /** The model to start on (Workflow.model); absent = the row says, null = the backend's default. */
  model?: string | null;
}

/** What a launch starts on (launchChoice): the backend, the model, and on Fireworks its fast model and context window. */
export interface LaunchModel {
  backend: string | null;
  model: string | null;
  fastModel?: string;
  context?: number;
  // On Fireworks: the flag's models for the harness's /model (fireworksMenuArg).
  models?: string;
  // On Fireworks: the flag marks the picked model as taking no image input
  // (fireworksGateway.ts FireworksModel), so a chat's send refuses its images.
  modelTakesImages?: boolean;
  // Claude Code on Fireworks with fireworks-tool-search-enabled on: MCP tool schemas are deferred.
  toolSearch?: true;
  // Typed instead of the agent: the backend cannot be used for this owner and box.
  refusal?: string;
}

/**
 * The backend and model a launch of this provider uses, from what the
 * workstream's row says. A backend the provider cannot
 * run on, or a model no longer offered, falls back to the default. On
 * Fireworks the models are the fireworks-models flag for the owner and box:
 * no model picked starts on its default, and with the flag off the pane says
 * so rather than starting the agent on a model the gateway will refuse.
 * `toolSearch` (fireworks-tool-search-enabled for the owner and box) is kept
 * for Claude Code on Fireworks only: no other harness or backend reads it.
 */
export function launchChoice(
  provider: string, backend: string | null | undefined, model: string | null | undefined, fireworks: FireworksModels | null,
  toolSearch = false,
): LaunchModel {
  const b = backend && isBackendFor(provider, backend) ? backend : null;
  // A workstream that names a backend (or model) the harness being launched
  // cannot run falls back to the default ("a list that
  // changed"), but never quietly: this is how a Fireworks workstream ends up
  // on the default (Bedrock) backend with nothing in the pane saying why.
  if (backend && !b) console.warn(`[LAUNCH] ${provider} cannot run the ${backend} backend this workstream names; launching on the default backend`);
  if (b !== 'fireworks') {
    if (backend && model && !isModelFor(provider, b, model, null)) console.warn(`[LAUNCH] ${provider} does not offer the model this workstream names (${model}); launching on its default model`);
    return { backend: b, model: model && isModelFor(provider, b, model, null) ? model : null };
  }
  if (!fireworks) {
    return {
      backend: b, model: null,
      refusal: refusalLine(`termag: Fireworks models are not on for you (flag fireworks-models); switch this workstream to the default backend, or ask for access`),
    };
  }
  // A stored or requested canonical Auto id is the documented `auto` (the
  // flag's parser normalizes it too), so it is Auto here, not a missing model.
  const requested = model ? normalizeFireworksModelId(model) : model;
  const listed = requested !== null && fireworks.models.some(x => normalizeFireworksModelId(x.id) === requested);
  const m = requested && listed ? requested : fireworks.defaultModel;
  if (requested && m !== requested) console.warn(`[LAUNCH] ${requested} is not one of the Fireworks models on for this owner and box; starting on ${m}`);
  // Nexus Auto is a mode, not just a main-model alias: Claude Code's
  // small/fast calls go through Auto too, so a session on Auto has no hidden
  // fixed-model calls. An exact model keeps the flag's fast model.
  const claude = isClaudeCode(provider);
  const auto = claude && m === FIREWORKS_AUTO_MODEL_ID;
  const fastModel = auto ? m : fireworks.fastModel;
  // Claude Code takes one context window for every model it does not know,
  // its small/fast model included, so the smaller of the two.
  const windows = (claude ? [m, fastModel] : [m]).map(id => fireworksContext(fireworks, id));
  const context = windows.every(w => w !== null) ? Math.min(...(windows as number[])) : undefined;
  // Claude Code's /model changes only the main model; its helper pins are
  // launch settings (deploy/termag-credentials launch_settings). Keep the menu
  // on one side of the Auto boundary, so a /model switch cannot leave helpers
  // on the old mode: enter or leave Auto with Switch agent, which relaunches.
  // pi has no helper pins, so its menu is the whole flag.
  const isAuto = (id: string) => normalizeFireworksModelId(id) === FIREWORKS_AUTO_MODEL_ID;
  const menuModels = claude
    ? fireworks.models.filter(x => (auto ? isAuto(x.id) : !isAuto(x.id)))
    : fireworks.models;
  // The picked model's own answer (fireworksGateway.ts FireworksModel): false
  // is the flag saying this model takes no image input.
  const picked = fireworks.models.find(x => normalizeFireworksModelId(x.id) === m);
  return {
    backend: b, model: m, fastModel, ...(context ? { context } : {}),
    models: fireworksMenuArg(menuModels),
    ...(picked?.imageInput === false ? { modelTakesImages: false } : {}),
    ...(toolSearch && claude ? { toolSearch: true as const } : {}),
  };
}

/**
 * launchChoice with the flags read for the owner and box; a failed read is no
 * Fireworks, and a failed tool-search read is the flag's fallback (off).
 */
export async function resolveLaunch(
  provider: string, backend: string | null | undefined, model: string | null | undefined, userId: string, instanceId: string | null,
): Promise<LaunchModel> {
  if (backend === 'vercel' && isClaudeCode(provider)) {
    const capabilities = instanceId ? instanceAgentTransport(instanceId)?.capabilities ?? [] : [];
    const check = await vercelLaunchFor(userId, instanceId, capabilities, model);
    return check.ok ? check.launch : { backend, model: model ?? null, refusal: refusalLine(`termag: ${check.body.error}`) };
  }
  const onFireworks = backend === 'fireworks' && !!instanceId;
  const [fireworks, toolSearch] = onFireworks
    ? await Promise.all([
      fireworksModelsForBox(userId, instanceId!).catch((err: Error) => {
        console.warn(`[LAUNCH] fireworks flags for instance ${instanceId} unreadable: ${err.message}`);
        return null;
      }),
      // Never fails the launch: any error, thrown or rejected, is the flag's fallback (off).
      isClaudeCode(provider)
        ? (async () => fireworksToolSearchForBox(userId, instanceId!))().catch((err: Error) => {
          console.warn(`[LAUNCH] fireworks-tool-search-enabled for instance ${instanceId} unreadable: ${err.message}`);
          return false;
        })
        : false,
    ])
    : [null, false];
  return launchChoice(provider, backend, model, fireworks, toolSearch);
}

/**
 * The workstream's agent row's backend and model. A failed read launches on
 * the default, as a failed brief or handoff lookup launches plain.
 */
async function workflowChoice(projectId: string, workstream: string): Promise<{ backend: string | null; model: string | null }> {
  try {
    const row = await prisma.workflow.findFirst({
      where: { projectId, type: 'agent', workstream: { name: workstream } },
      select: { backend: true, model: true },
    });
    return { backend: row?.backend ?? null, model: row?.model ?? null };
  } catch (err) {
    console.warn(`[LAUNCH] ${workstream}: model backend lookup failed, default backend: ${(err as Error).message}`);
    return { backend: null, model: null };
  }
}

/** What a launch did: typed the agent, or left a pane that already had one, git, or an unreadable state. */
export type LaunchOutcome = 'launched' | 'running' | 'busy' | 'unknown';

export async function ensureAgentSessionsAndLaunch(ctx: AgentRuntimeContext): Promise<LaunchOutcome> {
  const session = tmux.sessionName(ctx.unixUsername, ctx.projectName, 'agent', ctx.workstream);
  // The session-name events (services/status.ts) resolve this username to the
  // user id; seeding here keeps the common case off the database.
  rememberUserKey(ctx.unixUsername, ctx.userId);
  const outcome = await withPaneLock(paneLockKey(ctx.instanceId, session), () => launchUnlocked(ctx), r => (r === 'launched' ? paneLaunchSettleMs : 0));
  if (outcome === 'launched') {
    recordProductEvent('agent.session.started', { user: ctx.userId, box: ctx.instanceId }, {
      provider: ctx.provider, kind: 'interactive', resume: !!ctx.resume, spawned: !!ctx.spawnId, clone: !!ctx.preLaunch,
    });
  }
  return outcome;
}

async function launchUnlocked({
  userId,
  unixUsername,
  projectName,
  provider,
  instanceId,
  workstream,
  hostHome,
  preLaunch,
  replaySessionId,
  admission,
  spawnId,
  resume,
  resumeSessionId,
  notice: noticeIn,
  firstPrompt,
  backend: backendOverride,
  model: modelOverride,
}: AgentRuntimeContext): Promise<LaunchOutcome> {
  // A box just claimed from the pool is brought up to this orchestrator's
  // commit before its first launch (claimUpdate.ts); bounded, and a failed
  // update launches on the commit the box has.
  await claimUpdateSettled(instanceId);
  // Before any RPC: tmux-create makes the dir and git-inits it, which would
  // poison a clone still in progress. A name with no live row is not gated.
  const setup = await prisma.project.findFirst({
    where: { userId, instanceId: instanceId ?? null, name: projectName, archived: false },
    select: { id: true, setupStatus: true, repoUrl: true, chatTrustedAt: true },
  });
  const refusal = setup && refuseUnreadySessions(setup, admission);
  if (refusal) throw new SessionGateError(refusal);

  const config = PROVIDERS[provider];
  if (!config) throw new Error(`Unknown provider: ${provider}`);
  const notice = noticeIn && NOTICE_SAFE.test(noticeIn) ? noticeIn : null;

  const projDir = tmux.projectDirFor(
    { name: projectName, user: { unixUsername }, instance: { hostHome: hostHome ?? null } },
    workstream,
  );
  const mainSession = tmux.sessionName(unixUsername, projectName, 'agent', workstream);
  const ctrlSession = tmux.sessionName(unixUsername, projectName, 'ctrl', workstream);
  const project = { userId, instanceId };
  if (!instanceId) {
    const localBackend = backendOverride === undefined && setup ? (await workflowChoice(setup.id, workstream)).backend : backendOverride;
    if (localBackend === 'vercel') throw new Error('Vercel AI Gateway runs only on a box.');
  }

  if (isProjectAgentConnected(project)) {
    // Whether the box's agent honors the launch's C-c (PANE_INTERRUPT_CAPABILITY).
    // It gates both the interrupt ahead of the typed launch and the retype a
    // stuck shell's settle needs: without the interrupt, the retype would only
    // append to the line the shell is still reading.
    const canInterruptPane = projectAgentCapabilities(project).includes(PANE_INTERRUPT_CAPABILITY);
    await sendForProject(project, 'tmux-create', { sessionName: mainSession, cwd: projDir });
    await sendForProject(project, 'tmux-create', { sessionName: ctrlSession, cwd: projDir });
    await new Promise(resolve => setTimeout(resolve, 500));

    // The simple UI's chat runner runs this Claude; the pane stays a shell. A
    // repo checkout typed ahead of a pane agent's launch still runs, alone.
    // The interrupt first is the launch's (PANE_INTERRUPT_CAPABILITY): a pane
    // probed free may still hold a line its shell never finished reading.
    if (config.chatRunner) {
      if (!preLaunch) return 'launched';
      const pane = await probePaneForeground(project, mainSession);
      // Only type the checkout into a free pane: a `running` pane still holds
      // an agent (a chat recreated over an old pane-provider pane), and typing
      // would land in its prompt.
      if (pane.probe === 'running' || pane.probe === 'busy' || pane.probe === 'unknown') return pane.probe;
      if (!foregroundIsShell(pane.cmd)) {
        console.warn(`[LAUNCH] ${projectName}: ${pane.cmd} is in the foreground, skipping send-keys`);
        return 'busy';
      }
      await sendForProject(project, 'tmux-send-keys', { sessionName: mainSession, keys: preLaunch, withEnter: true, ...(canInterruptPane ? { interruptFirst: true } : {}) });
      return 'launched';
    }

    // Don't re-launch the agent CLI if it (or any known agent process) is
    // already running in the pane. Skipping on 'unknown' too, since blindly
    // typing into a session whose state we can't verify risks clobbering an
    // active prompt. Same logic as reconstructAgentSessions — keeps the
    // re-create-an-existing-project path from typing `claude` (or `devin`,
    // `cursor`, etc.) into a pane that already has one running.
    const pane = await probePaneForeground(project, mainSession, provider);
    const probe = pane.probe;
    if (probe === 'running' || probe === 'unknown' || probe === 'busy') {
      if (probe === 'unknown') {
        console.warn(`[LAUNCH] ${projectName}: probe failed, skipping send-keys to avoid clobber`);
      }
      if (probe === 'busy') {
        console.warn(`[LAUNCH] ${projectName}: git is in the foreground, skipping send-keys`);
      }
      if (probe !== 'busy' && config.needsPoller) registerPollerSession(mainSession, provider, unixUsername);
      return probe;
    }

    if (config.needsBridge) {
      // The bridge owns the pane (its start sends C-c, clears, launches), so a
      // pre-launch command cannot be chained ahead of it. POST /api/projects
      // rejects repoUrl for bridge providers; this is the belt and braces.
      if (preLaunch) console.warn(`[LAUNCH] ${projectName}: preLaunch ignored for bridge provider ${provider}`);
      // The pane's project and workstream go to the bridge, which puts them in
      // the app server's environment for termag-agent-otel (termag.project,
      // termag.workstream on the resource, as a typed launch's env prefix does).
      // A resume by id types `codex resume <id>` in the pane (agent.js); an
      // agent that predates it ignores the field and starts fresh. Only a tool
      // update's relaunch passes one, and only to a box whose agent announces
      // tool-update-codex-v1, which came with it.
      // A spawned workstream's spawn too (termag.spawn.*, as spawnEnvPrefix
      // types it for the other providers): agent.js puts it in the bridge's
      // environment as TERMAG_SPAWN_*; an older agent ignores the field.
      const spawn = await spawnTelemetryFor({ userId, projectId: setup?.id ?? null, workstream });
      // Its Project files and My files (project-files-v1): the bridge puts them in the app server's environment
      // (agent/codex-resource-env.js), as a typed launch's filesEnvPrefix does.
      const bridgeFiles = await paneFilesFor(setup?.id, instanceId ? instanceAgentTransport(instanceId)?.capabilities ?? [] : []);
      await sendForProject(project, 'codex-session-start', {
        sessionName: mainSession, cwd: projDir, project: projectName, workstream,
        ...(spawn ? { spawn } : {}),
        ...(bridgeFiles ? { files: bridgeFiles } : {}),
        ...(resume && resumeSessionId ? { resumeSessionId } : {}),
        // A resume with no id (a parked spawn brought back, a project rename's
        // restart) takes up the thread the pane's bridge recorded, when the box
        // can trust it (agent/codex-pane-threads.js); else a fresh start. An
        // older agent ignores it and starts fresh, as before.
        // Only with codex-pane-thread-resume-enabled on (services/codexPaneThreadFlag.ts).
        // paneKey goes on every start, fresh or named, so the record it makes is bound to this workstream.
        ...(await codexThreadFields(userId, instanceId ?? null, await workstreamIdOf(setup?.id, workstream), { resume: Boolean(resume && !resumeSessionId) })),
        // An older agent ignores it, and the pane relaunches without the line.
        ...(notice ? { notice } : {}),
      }, CODEX_SESSION_START_TIMEOUT_MS);
    } else {
      // classifyForeground files a shell and every unrecognized job under
      // `not-running` alike. A `make`, an editor, anything else in the
      // foreground is a job of the pane's own: neither the launch's interrupt
      // nor its keys belong there, and the settle would only read it as a
      // shell that never ran the line. The pane is left alone, as a git-busy
      // one is. (A dead Codex client above never reaches this: its relaunch
      // is the bridge's start, which interrupts the client itself.)
      if (!foregroundIsShell(pane.cmd)) {
        console.warn(`[LAUNCH] ${projectName}: ${pane.cmd} is in the foreground, skipping send-keys`);
        if (config.needsPoller) registerPollerSession(mainSession, provider, unixUsername);
        return 'busy';
      }
      const capabilities = instanceId ? instanceAgentTransport(instanceId)?.capabilities ?? [] : [];
      // A spawned agent's first launch starts on its brief,
      // wrapped for telemetry like any other launch.
      const spawned = await claimSpawnLaunch({ spawnId, userId, projectId: setup?.id ?? null, workstream, provider });
      if (spawned) await trustSpawnFolder(project, { provider, capabilities, project: setup, projDir, label: `${projectName}/${workstream}` });
      // A pane a handoff restart just killed starts on the handoff.
      const claim = spawned ? null : await claimHandoffLaunch({ userId, projectId: setup?.id ?? null, workstream, provider });
      // Another process claimed this pane's handoff between our read and our
      // write (overlapping deploys): it is typing the launch, so ours must not.
      if (claim === 'held') {
        console.warn(`[LAUNCH] ${projectName}/${workstream}: another process is starting the handoff in this pane, skipping`);
        return 'running';
      }
      const handedOff = claim;
      const prompted = !spawned && !handedOff && firstPrompt ? await writeFirstPrompt(project, provider, mainSession, firstPrompt, { unixUsername, hostHome }) : null;
      // A tool update's relaunch names the conversation (resumeSessionId): a
      // provider that resumes by id (Cursor) gets exactly that one.
      const byId = resume && resumeSessionId ? config.resumeById?.(resumeSessionId) ?? null : null;
      const fresh = resume ? byId ?? config.resumeCommand ?? config.launchCommand : config.launchCommand;
      const row = backendOverride !== undefined || modelOverride !== undefined
        ? { backend: backendOverride ?? null, model: modelOverride ?? null }
        : setup ? await workflowChoice(setup.id, workstream) : { backend: null, model: null };
      const on = await resolveLaunch(provider, row.backend, row.model, userId, instanceId);
      // A spawned workstream's every launch names its spawn on the resource (termag.spawn.*).
      const spawn = await spawnTelemetryFor({ userId, projectId: setup?.id ?? null, workstream });
      // Its Project files and My files on a box that can address them (project-files-enabled), granted first.
      const files = await paneFilesFor(setup?.id, capabilities);
      // Pi consumes this on its first interaction. Supply it only when the launch itself carries a prompt.
      // A child span, not the active one: a deferred launch runs after its request's entry ended (a claimed
      // box still updating, a delivery still landing), and an ended span carries no traceparent.
      const traceparent = !on.refusal && provider === 'pi' && (spawned || handedOff || prompted)
        && capabilities.includes(AGENT_TRACE_CONTEXT_CAPABILITY)
        ? withSpan('termag.agent.launch', { 'termag.agent.provider': provider }, () => agentTraceparent())
        : undefined;
      // A pull request's or a fork's checkout starts the agent confined (gotcha pane-pr-checkout-confined):
      // a box's pane, never the orchestrator's own legacy ones; launchCommandFor picks the providers.
      const confineCheckout = !!instanceId;
      // launchCommandFor puts it on the agent's command: a backend launch is a `{ …; }` group, which no
      // assignment can precede.
      const launch = on.refusal
        ?? launchCommandFor(spawned?.command ?? handedOff?.command ?? prompted ?? fresh, { replaySessionId, capabilities, provider, project: projectName, workstream, spawn, files, traceparent, confineCheckout, ...on });
      const launched = preLaunch ? `${preLaunch} && ${launch}` : launch;
      const keys = notice ? `${refusalLine(notice)}; ${launched}` : launched;
      // A spawned child's status history from its first turn on (services/spawnStatusLog.ts).
      await watchLaunchedSpawn({ userId, projectId: setup?.id ?? null, workstream, session: mainSession, instanceId });
      try {
        await sendForProject(project, 'tmux-send-keys', { sessionName: mainSession, keys, withEnter: true, ...(canInterruptPane ? { interruptFirst: true } : {}) });
      } catch (err) {
        if (spawned) await releaseSpawnLaunch(spawned.id);
        if (handedOff) await releaseHandoffLaunch(handedOff.id);
        throw err;
      }
      // Only once the launch was typed: whatever path launched it, a parked
      // spawn's pane running again is no longer parked. Until this line the
      // sweep's live-pane guard keeps it from being retired.
      await unparkOnLaunch(userId, setup?.id ?? null, workstream);
      // Under the pane lock still, so a second launcher cannot probe the
      // starting shell while the settle decides whether to type again. A
      // refusal's echo line is typed once and never verified: the shell is
      // meant to stay its foreground, and verifying it would only stall the
      // launch's caller through two polling windows and print the refusal
      // twice.
      if (canInterruptPane && !on.refusal) await settleLaunchedAgent(project, mainSession, provider, projectName, workstream, launched);
    }

    if (config.needsPoller) {
      registerPollerSession(mainSession, provider, unixUsername);
    }
    return 'launched';
  }

  // No agent connected for this project — fall back to local tmux (orchestrator
  // host). Only meaningful for legacy projects that live on the orchestrator
  // itself; instance-bound projects with a disconnected agent fail loudly here
  // because the orchestrator can't see the box's tmux server.
  if (instanceId) {
    throw new Error('Box agent not connected; cannot launch sessions');
  }

  // Legacy local-orchestrator path: only meaningful for the main workstream.
  // Non-main workstreams are git worktrees layered over an existing repo and
  // are managed by the CRUD route, not seeded here.
  if (workstream === 'main') {
    // No wiki seed ahead of a repo fetch (see ensureProjectDir).
    await tmux.ensureProjectDir(unixUsername, projectName, { seedWiki: !preLaunch });
  }
  const mainCreated = await tmux.ensureSession(mainSession, projDir);
  await tmux.ensureSession(ctrlSession, projDir);

  if (!mainCreated) return 'running';

  await new Promise(resolve => setTimeout(resolve, 500));
  if (config.chatRunner) {
    if (preLaunch) await tmux.sendKeys(mainSession, preLaunch);
    return 'launched';
  }
  // A pane like a box's (launchCommandFor): the agent's tools see its session kind.
  const launch = config.launchCommand ? `${PANE_KIND_ENV}${config.launchCommand}` : config.launchCommand;
  await tmux.sendKeys(mainSession, preLaunch ? `${preLaunch} && ${launch}` : launch);

  if (config.needsPoller) {
    registerPollerSession(mainSession, provider, unixUsername);
  }
  return 'launched';
}

/** Put the first prompt in its file on the box; the launch that reads it, or null to launch bare. */
async function writeFirstPrompt(
  project: { userId: string; instanceId: string | null },
  provider: string,
  session: string,
  prompt: string,
  owner: { unixUsername: string; hostHome?: string | null },
): Promise<string | null> {
  const command = firstPromptLaunchCommand(provider, session);
  if (!command) {
    console.warn(`[LAUNCH] ${session}: ${provider} cannot start on a prompt, launching bare`);
    return null;
  }
  const home = resolveProjectRoot({ ownerUnixUser: owner.unixUsername, hostHome: owner.hostHome });
  try {
    await sendForProject(project, 'write-file', { path: firstPromptPath(home, session), content: `${prompt}\n`, mode: 0o600 }, 5000);
  } catch (err) {
    console.warn(`[LAUNCH] ${session}: could not write the first prompt, launching bare:`, (err as Error).message);
    return null;
  }
  return command;
}

/**
 * Reconstruct all tmux sessions for a user's legacy agent.
 * Called from agentRegistry.registerAgent when a non-instance-bound agent
 * connects.
 */
export async function reconstructUserSessions(userId: string, unixUsername: string): Promise<void> {
  await reconstructAgentSessions(userId, unixUsername, null);
}

/**
 * Reconstruct tmux sessions for one specific box's agent. Called when an
 * instance-bound agent connects (after a box reboot / replacement). Only
 * touches projects pinned to this instance.
 */
export async function reconstructInstanceSessions(
  instanceId: string,
  userId: string,
  unixUsername: string,
): Promise<void> {
  await reconstructAgentSessions(userId, unixUsername, instanceId);
}

/**
 * Reconstruct tmux sessions for one agent. Filters projects so the legacy
 * agent only sees legacy projects (instanceId IS NULL) and an instance
 * agent only sees its own projects (instanceId = X). Avoids cross-talk
 * where one agent would try to recreate sessions belonging to another box.
 */
async function reconstructAgentSessions(
  userId: string,
  unixUsername: string,
  instanceId: string | null,
): Promise<void> {
  // hostHome is read here rather than passed in: registerAgent schedules this
  // 2s after connect while the `hello` that supplies it is a fire-and-forget
  // write, so the freshest value is whatever the DB holds right now.
  const projects = await prisma.project.findMany({
    where: { userId, archived: false, instanceId },
    include: {
      workflows: { include: { workstream: { include: { askThread: { select: { id: true } } } } } },
      instance: { select: { hostHome: true } },
    },
  });

  if (projects.length === 0) return;

  // Whether the box's agent honors the launch's C-c (PANE_INTERRUPT_CAPABILITY):
  // a reconnect is exactly when a pane is found at a shell that never finished
  // reading an earlier launch — the boot this fixes — so a reconstruction's
  // typed relaunch interrupts first and settles like launchUnlocked's does.
  const canInterruptPane = projectAgentCapabilities({ userId, instanceId }).includes(PANE_INTERRUPT_CAPABILITY);

  const user = await prisma.user.findUnique({ where: { id: userId } });
  const defaultProvider = user?.defaultAgentProvider ?? 'claude';

  let launched = 0;

  for (const project of projects) {
    const projectHost = { userId, instanceId };
    const unready = refuseUnreadySessions(project);
    if (unready) {
      console.log(`[RECONSTRUCT] Skipping ${project.name}: setup is ${unready.setupStatus}`);
      continue;
    }

    for (const wf of project.workflows) {
      const wsName = wf.workstream.name;
      // An ask's chat, or a desktop thread's, has no worktree and no pane (services/threadChat.ts). Nor does a
      // Slack thread's chat in a space's orchestrator (services/spaceSlack/slackChat.ts): its turns run per message
      // in main's checkout, and `.worktrees/slack-*` doesn't exist.
      if (isPanelessWorkstream(wf.workstream) || isSpaceSlackChat(project, wsName)) continue;
      try {
        if (wf.type === 'agent') {
          const provider = resolveAgentProvider(wf.provider, defaultProvider);
          const mainSession = tmux.sessionName(unixUsername, project.name, 'agent', wsName);

          const didLaunch = await withPaneLock(paneLockKey(instanceId, mainSession), async (): Promise<boolean> => {
            // A parked spawn stays parked across a reconnect: its CLI was stopped on purpose.
            if (await isParkedSpawn(userId, project.id, wsName)) {
              console.log(`[RECONSTRUCT] Skipping ${project.name}/${wsName}: a parked spawn`);
              return false;
            }
            const pane = await probePaneForeground(projectHost, mainSession, provider);
            const probe = pane.probe;
            if (probe === 'running') {
              const config = PROVIDERS[provider];
              if (config?.needsPoller) registerPollerSession(mainSession, provider, unixUsername);
              return false;
            }
            if (probe === 'unknown') {
              console.warn(`[RECONSTRUCT] Skipping ${project.name}/${wf.type}: probe failed`);
              return false;
            }
            if (probe === 'busy') {
              console.warn(`[RECONSTRUCT] Skipping ${project.name}/${wf.type}: git is in the foreground`);
              return false;
            }
            if (!foregroundIsShell(pane.cmd) && !pane.orphan) {
              // A `make`, an editor, anything else the pane's own: the
              // relaunch's keys and its interrupt would land in the job. A
              // confirmed orphaned bridge client (its demotion above) is not
              // left: the bridge's start interrupts it and restarts the
              // bridge — leaving it would leave "Reconnect failed" up.
              console.warn(`[RECONSTRUCT] Skipping ${project.name}/${wf.type}: ${pane.cmd} is in the foreground`);
              return false;
            }

            // Relaunch into an existing cwd: resume the last session there when
            // the provider knows how (claude --continue, pi
            // --continue), else a fresh launch.
            const config = PROVIDERS[provider];

            const projDir = tmux.projectDirFor(
              { name: project.name, user: { unixUsername }, instance: project.instance },
              wsName,
            );
            const ctrlSession = tmux.sessionName(unixUsername, project.name, 'ctrl', wsName);

            await sendForProject(projectHost, 'tmux-create', { sessionName: mainSession, cwd: projDir });
            await sendForProject(projectHost, 'tmux-create', { sessionName: ctrlSession, cwd: projDir });

            await new Promise(resolve => setTimeout(resolve, 500));

            // A chat-runner provider's Claude runs per turn, not in the pane.
            if (config?.chatRunner) return false;

            // A spawned agent whose first launch never typed (pane busy, probe
            // failed, send failed) has no conversation to resume: start it on its
            // brief instead.
            const capabilities = instanceId ? instanceAgentTransport(instanceId)?.capabilities ?? [] : [];
            const spawned = config?.needsBridge ? null : await claimSpawnLaunch({ userId, projectId: project.id, workstream: wsName, provider });
            if (spawned) await trustSpawnFolder(projectHost, { provider, capabilities, project, projDir, label: `${project.name}/${wsName}` });
            // Likewise a pane a handoff restart killed just before the box
            // dropped: resuming would bring back the conversation it handed off.
            const claim = config?.needsBridge || spawned ? null : await claimHandoffLaunch({ userId, projectId: project.id, workstream: wsName, provider });
            if (claim === 'held') {
              console.warn(`[RECONSTRUCT] Skipping ${project.name}/${wsName}: a handoff launch is already starting in this pane`);
              return false;
            }
            const handedOff = claim;
            const on = await resolveLaunch(provider, wf.backend, wf.model, userId, instanceId);
            const spawn = await spawnTelemetryFor({ userId, projectId: project.id, workstream: wsName });
            const files = await paneFilesFor(project.id, capabilities);
            const confineCheckout = !!instanceId;
            const opts = { capabilities, provider, project: project.name, workstream: wsName, spawn, files, confineCheckout, ...on };
            const brief = spawned?.command ?? handedOff?.command;
            // A resume that needs a conversation the cwd may not have
            // (Claude Code's --continue) falls back to a fresh launch, so a
            // pane with nothing to continue is not left failing on every reconnect.
            const resumed = !brief && config?.resumeCommand
              ? (config.resumeNeedsConversation
                ? resumeOrFresh(launchCommandFor(config.resumeCommand, opts), launchCommandFor(config.launchCommand, opts))
                : launchCommandFor(config.resumeCommand, opts))
              : null;
            const launchCmd = on.refusal
              ?? resumed
              ?? launchCommandFor(brief ?? config?.launchCommand ?? provider, opts);

            await watchLaunchedSpawn({ userId, projectId: project.id, workstream: wsName, session: mainSession, instanceId });
            if (config?.needsBridge) {
              // resumeThread: the pane takes up the exact thread its bridge
              // recorded, never the cwd's newest (`codex resume --last`, which
              // can be another pane's), and starts fresh when there is none the
              // box can trust (agent/codex-pane-threads.js). An older agent
              // ignores it and starts fresh, as before.
              await sendForProject(projectHost, 'codex-session-start', { sessionName: mainSession, cwd: projDir, project: project.name, workstream: wsName, ...(spawn ? { spawn } : {}), ...(files ? { files } : {}), ...(await codexThreadFields(userId, instanceId, wf.workstream.id)) }, CODEX_SESSION_START_TIMEOUT_MS);
            } else {
              try {
                await sendForProject(projectHost, 'tmux-send-keys', { sessionName: mainSession, keys: launchCmd, withEnter: true, ...(canInterruptPane ? { interruptFirst: true } : {}) });
              } catch (err) {
                if (spawned) await releaseSpawnLaunch(spawned.id);
                if (handedOff) await releaseHandoffLaunch(handedOff.id);
                throw err;
              }
              // Under the pane lock still. A refusal's echo is typed once and
              // never verified, as in launchUnlocked.
              if (canInterruptPane && !on.refusal) await settleLaunchedAgent(projectHost, mainSession, provider, project.name, wsName, launchCmd);
            }

            if (config?.needsPoller) {
              registerPollerSession(mainSession, provider, unixUsername);
            }

            return true;
          }, typed => (typed ? paneLaunchSettleMs : 0));
          if (didLaunch) launched++;
        } else {
          // Data workflow — just ensure sessions exist
          const mainSession = tmux.sessionName(unixUsername, project.name, 'data', wsName);
          const ctrlSession = tmux.sessionName(unixUsername, project.name, 'data-ctrl', wsName);
          const projDir = tmux.projectDirFor(
            { name: project.name, user: { unixUsername }, instance: project.instance },
            wsName,
          );

          await sendForProject(projectHost, 'tmux-create', { sessionName: mainSession, cwd: projDir });
          await sendForProject(projectHost, 'tmux-create', { sessionName: ctrlSession, cwd: projDir });
        }
      } catch (err) {
        console.error(`[RECONSTRUCT] Failed for ${project.name}/${wf.type}:`, (err as Error).message);
      }
    }
  }

  const scope = instanceId ? `instance ${instanceId}` : `${unixUsername} (legacy)`;
  console.log(`[RECONSTRUCT] ${scope}: reconstructed ${launched} agent sessions across ${projects.length} projects`);
}

/**
 * Stop whatever runs in ONE workstream's agent pane, and nothing else: the
 * ctrl shell and the Review pane stay up. Used to switch a workstream to a
 * different agent (routes/workstreams.ts), where killing the session is the
 * only stop that works for every provider — typing `/exit` or C-c means
 * something different to each CLI. Unlike stopAgentSessions this throws when
 * the box refuses, so the caller can undo its own changes.
 */
export async function stopAgentPane({
  userId,
  unixUsername,
  projectName,
  provider,
  instanceId,
  workstream,
}: AgentRuntimeContext): Promise<void> {
  const config = PROVIDERS[provider];
  const mainSession = tmux.sessionName(unixUsername, projectName, 'agent', workstream);
  const project = { userId, instanceId };

  if (isProjectAgentConnected(project)) {
    if (config?.needsBridge) {
      await sendForProject(project, 'codex-session-stop', { sessionName: mainSession }, CODEX_SESSION_STOP_TIMEOUT_MS).catch(() => {});
    }
    // exact: a missing session must not let tmux prefix-match a sibling.
    await sendForProject(project, 'tmux-kill', { sessionName: mainSession, exact: true });
  } else if (instanceId) {
    throw new Error('Box agent not connected');
  } else {
    await tmux.killSession(mainSession); // exact-target, like the RPC above
  }
  // Only once the pane is really gone: a stop that throws leaves the old agent
  // running, and it must keep its poller (its only status source) until then.
  if (config?.needsPoller) unregisterPollerSession(mainSession);
}

/**
 * A Codex pane's workstream is gone for good: drop its thread record on the
 * box, so a later workstream reusing the name never resumes it (Devin on
 * #2465). Sent only after the removal succeeded. Its bridge is already
 * stopped, so the stop is a no-op; an older agent ignores `forgetThread`.
 */
export async function forgetCodexPaneThread(
  { userId, unixUsername, projectName, provider, instanceId, workstream }: AgentRuntimeContext,
): Promise<void> {
  const project = { userId, instanceId };
  if (!PROVIDERS[provider]?.needsBridge || !isProjectAgentConnected(project)) return;
  const sessionName = tmux.sessionName(unixUsername, projectName, 'agent', workstream);
  await sendForProject(project, 'codex-session-stop', { sessionName, forgetThread: true }, CODEX_SESSION_STOP_TIMEOUT_MS).catch(() => {});
}

export async function stopAgentSessions({
  userId,
  unixUsername,
  projectName,
  provider,
  instanceId,
  workstream,
}: AgentRuntimeContext): Promise<void> {
  const config = PROVIDERS[provider];
  const mainSession = tmux.sessionName(unixUsername, projectName, 'agent', workstream);
  const ctrlSession = tmux.sessionName(unixUsername, projectName, 'ctrl', workstream);
  // The review panes (routes/review.ts, every slot)
  // and the user's terminal slots past the ctrl pane
  // hang off the agent workflow and must die with it, or a reviewer keeps
  // burning tokens in a pane nobody can see and stray shells outlive their tabs.
  const reviewSessions = tmux.reviewSessionNames(unixUsername, projectName, workstream);
  const terminalSlots = tmux.terminalSessionNames(unixUsername, projectName, workstream).slice(1);
  const project = { userId, instanceId };

  if (config?.needsPoller) {
    unregisterPollerSession(mainSession);
  }

  if (isProjectAgentConnected(project)) {
    if (config?.needsBridge) {
      // The pane's thread record stays: a removal can still be refused after
      // this (a dirty checkout), and the workstream would lose its conversation.
      // The caller drops it once the removal went through (forgetCodexPaneThread).
      await sendForProject(project, 'codex-session-stop', { sessionName: mainSession }, CODEX_SESSION_STOP_TIMEOUT_MS).catch(() => {});
    }
    await sendForProject(project, 'tmux-kill', { sessionName: mainSession, exact: true }).catch(() => {});
    // `exact: true` (not a wrapped name): the agent's kill stops the Codex
    // bridge by the PLAIN name first, and gives tmux the exact target — a bare
    // `…-ctrl` would prefix-match `…-ctrl-2` (a terminal slot)
    // once its own pane is gone.
    await sendForProject(project, 'tmux-kill', { sessionName: ctrlSession, exact: true }).catch(() => {});
    // Exact targets: a bare `…-review` would prefix-match `…-review-2` once its own pane is gone.
    await Promise.all(reviewSessions.map(name =>
      sendForProject(project, 'tmux-kill', { sessionName: tmux.exactPaneTarget(name) }).catch(() => {})));
    await Promise.all(terminalSlots.map(name =>
      sendForProject(project, 'tmux-kill', { sessionName: tmux.exactPaneTarget(name) }).catch(() => {})));
    return;
  }

  // Box-hosted projects with no live agent — nothing we can do; sessions die
  // with the box. Legacy projects fall through to the orchestrator's local
  // tmux (the original behavior).
  if (instanceId) return;

  await tmux.killSession(mainSession);
  await tmux.killSession(ctrlSession);
  for (const name of reviewSessions) await tmux.killSession(name);
  for (const name of terminalSlots) await tmux.killSession(name);
}

/**
 * Kill a workstream's terminal slots past the ctrl pane
 * without touching the agent workflow — for a teardown that is not a workflow
 * stop, like a workstream's delete with no agent attached: the tabs belong to
 * the workstream, not to any workflow. Exact targets, both paths.
 */
export async function stopTerminalSlots({ userId, unixUsername, projectName, instanceId, workstream }: {
  userId: string; unixUsername: string; projectName: string; instanceId: string | null; workstream: string;
}): Promise<void> {
  const names = tmux.terminalSessionNames(unixUsername, projectName, workstream).slice(1);
  const project = { userId, instanceId };
  if (isProjectAgentConnected(project)) {
    await Promise.all(names.map(name =>
      sendForProject(project, 'tmux-kill', { sessionName: tmux.exactPaneTarget(name) }).catch(() => {})));
    return;
  }
  if (instanceId) return;
  for (const name of names) await tmux.killSession(name).catch(() => {});
}
