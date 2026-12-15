import { notifyShareChange } from '../services/statusAudience';
import { projectKindTraits } from '../services/projectKind';
/**
 * The simple UI's chat on a chat-runner project (services/chatRunner.ts):
 *
 *   GET  /api/projects/:id/chat?workstream=      session id, running, history; from the
 *        stored transcript (`stored: true`) when the box is offline
 *       
 *   GET  /api/projects/:id/chat/status?workstream= only `running`, without the
 *        transcript: the simple UI's stale-turn check (chat-status-v1)
 *   POST /api/projects/:id/chat/messages         { workstream, text, images?, model?, backend?, effort? }  (images: services/chatImages.ts)
 *        model: opus|sonnet|haiku, or with backend fireworks one of the
 *        sender's Fireworks models; this turn on (services/claudeChatModel.ts
 *        chatTurnChoice), kept on the workstream's agent row. effort: this
 *        turn's --effort, not kept (services/chatEffort.ts). A chat member's
 *        model and effort are ignored: their turn runs on the chat's.
 *   POST /api/projects/:id/chat/interrupt        { workstream, scope?: 'turn' | 'all' }
 *   POST /api/projects/:id/chat/review-bypass    { workstream, on }  the owner's No prompts for a review chat, checked
 *        against the PR (its author can write, not a fork) on the choice and every send. Same-origin JSON,
 *        review-chat-approvals-enabled, chat-review-bypass-v1
 *   POST /api/projects/:id/chat/approvals        { workstream, turnId, id, allow }  the owner's Allow or Deny
 *        for what the running turn asked before it runs something. Same-origin JSON,
 *        review-chat-approvals-enabled, on a runner with chat-approvals-v1
 *   POST /api/projects/:id/chat/terminal         { workstream }  Open in full UI:
 *        resume the session in the agent pane, same-origin JSON only, with
 *        the permission surface the chat's turns use
 *   POST /api/projects/:id/chat/reclaim          { workstream, text?, images?, model?, backend?, effort? }
 *        simple UI: the pane's Claude has the session. Exit it when it is
 *        really there, or clear a stale hold, then send. Same-origin JSON.
 *   POST /api/projects/:id/chat/trust            the owner trusts the repository
 *                                                (same-origin JSON { trust: true } only);
 *        { workstream?, scope?: 'session' }: the answer is that session's trust, and with
 *        scope session only its own read-only ceiling is lifted (chatTrustFor)
 *   A message to a chat whose box was terminated continues it on a new box,
 *   and one to a chat whose box is stopped starts it; the message is held
 *   until the chat can take it (services/chatNewBox.ts, chatHeld.ts).
 *   The history says where that stands (`continuation`).
 *   POST /api/projects/:id/chat/context          { workstream, action: clear|compact|resume }
 *        The context popover. clear: the next
 *        turn starts a new Claude session, the old one stays in the history
 *        above a divider. resume: undo the last clear until a turn has started
 *        a new session. compact: a /compact turn on the session. Same-origin
 *        JSON, on a runner with chat-context-v1; refused while a turn runs or messages wait
 *
 * While a Claude holds the session in the agent pane, the chat refuses new
 * messages (409 terminal-holds): two processes on one session would fork it.
 *
 * Every turn runs in the permission mode this module decides from the
 * project's trust (services/chatTrust.ts): bypassPermissions when trusted,
 * dontAsk otherwise. bypassPermissions is sent only to an agent that
 * advertises chat-trust-v1; a chat-runner-v1 box still gets dontAsk, so
 * its send is accepted. The browser has no say in it.
 *
 * Owner-or-share, like capture and send-keys. Live events arrive on the
 * status WebSocket as `{type: 'chat'}`.
 */
import { createHash, randomBytes } from 'crypto';
import { effortChoiceOnForBox, storedEffortFor } from '../services/effortChoice';
import { askChatEffort, askReportedTier, storedAskChatChoice } from '../services/askChat';
import { askDefaultLaunch, saveAskDefault } from '../services/askDefault';
import type { Prisma } from '@prisma/client';
import { askCapRefusal, askModeFor } from '../services/askService';
import express, { Router, type Request, type RequestHandler } from 'express';
import { prisma } from '../db';
import { anyClaimUpdateRunning, claimUpdateRunning, claimUpdateSettled } from '../services/claimUpdateGate';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { CHAT_PROVIDER_ID, chatEngineOf, isChatRunnerProvider, type ChatEngine } from '../providers/registry';
import { SELFHOST_BACKEND, SELFHOST_CAPABILITY, SELFHOST_CHAT_PROVIDER, SELFHOST_MODEL, selfhostConfig } from '../services/selfhost';
import { selfhostAllowed, issueSelfhostTurnGrant, revokeSelfhostTurnGrant } from '../services/selfhostGrant';
import { AgentNotConnectedError, AgentTransportError, instanceAgentTransport, isProjectAgentConnected, sendForProject } from '../services/agentRegistry';
import { chatHistorySpanAttributes } from '../services/chatSpanAttributes';
import { setServerSpanAttributes } from '../services/tracing/requestSpan';
import { CHAT_CODEX_FLAG, CODEX_CHAT_BACKEND, CODEX_CHAT_PROVIDER_ID, codexChatModel, codexEffortFor, storedCodexModel } from '../services/codexChatModel';
import { offeredCodexBedrockFor } from '../services/codexModelFlag';
import { resolveCodexInference } from '../services/chatInference';
import { CLAUDE_CODEX_CAPABILITY, CLAUDE_PROFILE, claudeCodexTransport } from '../services/claudeGateway';
import { CHAT_CODEX_MIGRATION_FLAG, codexRolloutFullAllowed } from '../services/chatRollout';
import { chatTurnChoice, resolvedChatTier, storedChatChoice, type ChatChoice } from '../services/claudeChatModel';
import { askDefaultModel, askFireworksOn, askModelChoiceOn } from '../services/askModelFlag';
import { FIREWORKS_CODEX_CAPABILITY, fireworksCodexLaunch, getFireworksGatewayConfig } from '../services/fireworksGateway';
import { ASK_CODEX_CAPABILITY, askCodexRefusal, askFireworksRefusal, askVercelRefusal, FIREWORKS_UNAVAILABLE_CODE, isFireworksAskModel, VERCEL_UNAVAILABLE_CODE, type AskFireworksFacts } from '../services/askModel';
import { chatLaunchFor, type ChatLaunchResult } from '../services/chatLaunch';
import { FIREWORKS_KEY_CODE, fireworksKeyRefusal } from '../services/fireworksKeyRefusal';
import { isManagedBox } from '../services/instanceLifecycle';
import { fireworksModelsForBox, fireworksOfferedTo } from '../services/fireworksFlag';
import { VERCEL_PROVIDER, vercelBoxAccess } from '../services/vercelGateway';
import { isVercelCodexModel } from '../services/vercelCodex';
import { VERCEL_CAPABILITY, VERCEL_DEFAULT_MODEL, vercelModel } from '../services/vercelModels';
import { paneLockKey, withPaneLock } from '../services/agentRuntime';
import { isChatSessionId, isT3ThreadId, saveChatHolder, saveChatSession } from '../services/chatHolder';
import { checkoutWorkstreamOf, isThreadChatWorkstreamName } from '../services/threadChat';
import { checkoutRootOf } from '../services/checkoutOf';
import { AGENT_EXIT_KEYS, interruptAnswer, reclaimAnswer, reclaimChatFromPane, resumeChatInPane, sendUnlessTerminalHolds, terminalHoldsAnswer, terminalAnswer } from '../services/chatResume';
import { CODEX_ORCHESTRATOR_CAPABILITY, CHAT_BACKEND_CAPABILITY, CHAT_CODEX_STEER, lastTurnRanReviewTier, approvalIdOf, questionIdOf, questionAnswersOf, CHAT_CODEX_QUESTIONS_CAPABILITY, CHAT_APPROVALS_CAPABILITY, CHAT_APPROVALS_FLAG, CHAT_REVIEW_BYPASS_CAPABILITY, CHAT_UNATTENDED_CAPABILITY, turnIdOf, CHAT_AUTO_CAPABILITY, CHAT_HISTORY_PAGES_CAPABILITY, CHAT_STATUS_CAPABILITY, CHAT_SUBAGENTS_CAPABILITY, CHAT_TOOL_RESULT_CAPABILITY, historyCursorOf, historyUuidOf, toolUseIdOf, CHAT_SUBAGENTS_FLAG, subagentIdOf, chatContextAction, chatContextActions, chatContextRefusals, chatEngineRefusal, chatEngineTakesImages, chatEngineTakesImagesWhenStored, chatTerminalRefusal, CHAT_CODEX_RESUME_CAPABILITY, chatInterruptRpcPayload, chatKeyFor, chatRequireCheckout, chatResumeClaimPayload, chatRpcFailure, chatSendRpcPayload, chatSendsLive, chatStopScope, chatStopsTurn, chatTargetError, chatTextError, orchestratorChatRefusal, historyTerminalHolds, probeFromForeground, reconcileChatStatus, type PaneEngine, type PaneForeground, type PaneProbe, chatHistoryFromStore, CHAT_PLAN_SPEND_FLAG, CHAT_SESSION_HEAL_FLAG, CHAT_CONTEXT_BREAKDOWN_FLAG, CHAT_HANDOFF_FLAG, CHAT_HANDOFF_CAPABILITY, CHAT_HANDOFF_RESTART_CAPABILITY, CHAT_HANDOFF_NOTE_MAX, chatHandoffOffer, chatHandoffModes, CHAT_AGENTS_PANEL_FLAG, CHAT_T3_HOLD_CAPABILITY, CHAT_QUEUE_EDIT_CAPABILITY, CHAT_QUEUE_HOLD_MAX_MS, chatSendId, chatSendTimeoutMs, MAX_CHAT_TEXT } from '../services/chatRunner';
import { brokerMcpFor } from '../services/chatConfinedMcp';
import { turnMemorySpace } from '../services/chatSpace';
import { turnFilesFor, type TurnFiles } from '../services/projectFiles';
import { followUpMode, sessionChatTrust, sessionOrchestrates, TRUSTED_MODE, UNTRUSTED_MODE, unattendedMode, type ChatTrust } from '../services/chatTrust';
import { ASK_MODEL_CAPABILITY, ASK_PUSH_CAPABILITY, askBranch, askChatSendRefusal, askCwd } from '../services/agentMessages';
import { authorizesSelfhostSend, chatApprovalPostRefusal, chatQuestionPostRefusal, chatReviewBypassPostRefusal, chatContextPostRefusal, chatReclaimPostRefusal, chatTerminalPostRefusal, chatTrustPostRefusal, runAfterPostRefusal } from '../services/chatTrustPost';
import { chatImageInput, chatImagesRefusal, chatPdfInput, checkChatImages, pdfCount, type ChatImage } from '../services/chatImages';
import { chatEffortForSend, chatEffortInput, type ChatEffort, type ChatEffortContext } from '../services/chatEffort';
import { CHAT_GENUI_FLAG, CHAT_GENUI_HINT_FLAG, chatGenUiForSend } from '../services/chatGenUi';
import { boolVariation } from '../services/featureFlags';
import { githubTokenSource } from '../services/credentialStore';
import { checkReviewBypass, parseAnyPrRef, type ReviewBypassCheck } from '../services/prReview';
import { noteBoxActivity } from '../services/boxActivity';
import { allowedWsOrigins } from '../auth/wsOrigin';
import { isSameOriginPost } from '../services/cliAuth';
import { demoVoiceEnabled } from '../services/demoVoiceAccess';
import { DEMO_VOICE_TURN_CAPABILITY, demoVoiceContextFor as issueDemoVoiceContext } from '../services/demoVoiceTurn';
import { CHAT_FILE_ATTACHMENTS_FLAG, CHAT_FILE_BODY_LIMIT, CHAT_FILE_PUT_TIMEOUT_MS, CHAT_FILE_CONTENT_TYPE, chatFileBodyRefusal, chatFileInput, chatFileKept, chatFileName, chatFileRpcFailure, chatFilesRefusal } from '../services/chatFiles';
import { CHAT_HISTORY_VERSION_CAPABILITY, chatHistoryEtag, chatHistoryOwnVersion, chatHistorySince } from '../services/chatHistoryVersion';
import { CHAT_CODEX_CLAUDE_PDF_CAPABILITY, CHAT_CODEX_LABELS_CAPABILITY, CHAT_CODEX_CHECKOUT_CAPABILITY, CHAT_GOALS_CAPABILITY, CHAT_QUEUE_ONLY_CAPABILITY, ASK_CHAT_STEER_CAPABILITY, noteChatSendsDropped, noteChatSendTaken } from '../services/chatRunner';
import type { FlagBox, FlagUser } from '../services/featureFlags';
import { projectSessionAccess, SessionAccessError, type ChatMemberGrant } from '../services/sessionAccess';
import { lockChatTrust, TRUST_PROJECT_SELECT, chatMemberStillJoined, chatOwnerLd, chatSessionAccess } from '../services/chatMemberAccess';
import { chatMultiplayerOn } from '../services/chatMembers';
import * as tmux from '../services/tmux';
import { isRunName } from '../services/automations/schedule';
import { RUN_CHAT_REFUSAL_TEXT, runChatRefusalFor } from '../services/automations/chatGate';
import { getTranscriptStoreConfig, readStoredView } from '../services/chatTranscriptStore';
import { CREDENTIALS_STALE_MS, continuationFacts, continuationPhase, continuationRefusal, continueOnNewBoxFor, selfhostShareeRefusal, ensureRestored, newBoxNotice, pendingResumeFor, sendPlanFor, wakeStillShown, type ContinuationFacts } from '../services/chatNewBox';
import { latestMemberWake, noteMemberWake } from '../services/chatMemberWake';
import { chatSenderFor, defuseSenderLine, defuseSummaryTag } from '../services/chatSender';
import { isSummarySeedSendId } from '../services/chatFromSummary';
import { markAsidesGiven, pendingAsides, takesAside } from '../services/chatPeopleMessages';
import { hasHeld, heldFor, heldImage, holdMessage, kickHeldDelivery, markBoxStarted, takeRefused, type DeliverOutcome, type HeldListing, type HeldMessage } from '../services/chatHeld';
import type { ChatNoticeSender } from '../services/askNoticeSweep';
import type { FollowChatSender } from '../services/prFollowDeliver';
import { FOLLOW_MARK, TERMAG_NOTE as FOLLOW_NOTE, followUpdatePrs } from '../services/prFollowMessage';
import { askTelemetryFor, type AskTelemetryThread } from '../services/askTelemetry';
import { noteWorkstreamActivity } from '../services/sessionActivity';
import { getClaudeGatewayConfig } from '../services/claudeGateway';
import { otlpDestinationFromEnv } from '../config/env';

/** `etag`: the reply's version, set on a body a reload may quote back (services/chatHistoryVersion.ts). */
type Result = { status: number; body: unknown; etag?: string };

/** A Restart's other session, for the chat's answer: its workstream and its title. */
interface HandoffPeer { workstream: string; title: string | null }

interface ChatTarget {
  /** Set when the caller is a joined chat member (services/chatMemberAccess.ts), not the owner or a share. */
  chatMember?: ChatMemberGrant;
  /** The session this one continues (Hand off with Restart). */
  handoffFrom?: HandoffPeer;
  /** The session this one continued in. */
  continuedIn?: HandoffPeer;
  host: { userId: string; instanceId: string | null };
  projectId: string;
  /** The project's name: termag.project on the box's telemetry for the chat (services/chatRunner.ts telemetryNames). */
  project: string;
  workstream: string;
  workstreamId: string;
  chatKey: string;
  cwd: string;
  /** The agent session the chat's status rides on (services/chatRunner.ts). */
  sessionName: string;
  instanceId: string | null;
  /** A repo chat: its first turn waits for the checkout (agent/chat-runner.js checkoutReady). */
  requireCheckout: boolean;
  /** The agent pane's tmux session. */
  paneSession: string;
  trust: ChatTrust;
  permissionMode: string;
  /** What the connected agent advertised. Empty when there is no box. */
  agentCapabilities: readonly string[];
  isOwner: boolean;
  /** An ask thread's chat (services/askChat.ts): its turns run in the thread's clone on the box. */
  ask: { threadId: string; baseSha: string | null; gitName: string; gitEmail: string; pushBranch?: string; permissionMode?: string; sendRefusal: Result | null; thread: AskTelemetryThread; fireworksRefusal: () => Promise<string | null>; vercelRefusal: string | null; codexRefusal: (codexOn: boolean) => Promise<string | null>;
    /**
     * A message with no tier in a thread whose default resolved to Fireworks (Workflow.defaultBackend, services/askDefault.ts):
     * Fireworks while it can run, else why not (the box's default Claude model from then on). Null for any other thread.
     */
    defaultLaunch: () => Promise<Awaited<ReturnType<typeof askDefaultLaunch>> | null>;
    /** The thread chat's Workflow.defaultBackend, cleared when a message here picks a model. */
    defaultBackend: string | null;
  } | null;
  /** The project's box as a flag context, so a flag read for a send here (chat-codex-enabled) is the one its asks and the gateway read. */
  ldBox: FlagBox | null;
  /** The workstream's agent row, which holds what the chat runs on. */
  workflowId: string;
  /** What the chat runs on: the row's backend and model. */
  choice: ChatChoice;
  /** The row's kept effort (Workflow.effort, set from the CLI; null is the model's own): what a member's turn runs at. */
  keptEffort?: string | null;
  /** A Codex turn's Responses API base URL, set by codexTurn. */
  codexGateway?: string;
  selfhostGateway?: boolean;
  selfhostBox?: boolean;
  codexContext?: number;
  /** The concrete upstream model, present after launch resolution. */
  model?: string | null;
  codexEfforts?: readonly string[];
  modelTakesImages?: boolean;
  automationProject?: boolean;
  automationRun?: boolean;
  /** The owner, whose flags and box a Fireworks turn runs under. */
  ownerId: string;
  /** Whether the owner has the Claude gateway on: what an ask's chat with no tier reports (askReportedTier). */
  ownerOnGateway: boolean;
  ownerManagedBox?: boolean;
  /** Started with "Act as an orchestrator" (never an ask's chat). */
  orchestrator: boolean;
  /** The headless agent the runner drives for this chat (registry chatEngine). */
  engine: ChatEngine | null;
  /** The project was made from an environment: `termag launch` refuses its chats (services/sessionLaunch.ts). */
  fromEnvironment?: boolean;
}

async function demoVoiceContextFor(userId: string, target: ChatTarget, liveOnly = false): Promise<{ demoVoiceContext?: string; liveDemoVoiceContext?: string }> {
  if (!target.agentCapabilities.includes(DEMO_VOICE_TURN_CAPABILITY) || target.automationRun || target.orchestrator) return {};
  const demoVoiceContext = await issueDemoVoiceContext(userId, target.host, demoVoiceEnabled);
  return liveOnly ? { liveDemoVoiceContext: demoVoiceContext } : { demoVoiceContext };
}

/**
 * The project fields a chat's history reads, from its target through the
 * continuation facts it may read instead (services/chatNewBox.ts), so one
 * query serves every reader (chatRowsFor).
 */
const CHAT_PROJECT_SELECT = {
  // id, archived and workstreams are the access check's (services/sessionAccess.ts
  // ACCESS_PROJECT_SELECT), so this one row can be passed to it too.
  id: true, archived: true, kind: true, automationHomeProjectId: true,
  name: true, userId: true, setupStatus: true, repoUrl: true, chatTrustedAt: true, chatOrchestrator: true, environmentId: true,
  instanceId: true,
  workstreams: { where: { archived: false }, select: { name: true, askThread: { select: { id: true } } } },
  user: {
    select: {
      id: true, googleEmail: true, displayName: true, unixUsername: true,
      defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true, claudeGatewayEnabled: true,
    },
  },
  instance: { select: { id: true, hostHome: true, userId: true, name: true, status: true, kind: true } },
  workflows: {
    where: { type: 'agent' },
    select: {
      id: true, provider: true, backend: true, model: true, defaultBackend: true, effort: true,
      workstream: {
        select: {
          id: true, name: true, sessionTitle: true, chatReadOnly: true, chatOrchestrator: true,
          // A Restart's continuation runs in the checkout of the session it continues (threadChat.ts
          // checkoutWorkstreamOf), followed this far; and the two sessions' names, for their notes.
          handoffFrom: { select: { id: true, name: true, sessionTitle: true, handoffFrom: { select: { name: true, handoffFrom: { select: { name: true, handoffFromWorkstreamId: true } } } } } },
          handoffTo: { select: { id: true, name: true, sessionTitle: true }, orderBy: { createdAt: 'desc' as const }, take: 1 },
          askThread: {
            select: {
              id: true, workstream: true, repoName: true, baseSha: true, targetPr: true, targetBranch: true, originUser: { select: { id: true, displayName: true, unixUsername: true, googleEmail: true } },
              parentProjectId: true, parentWorkstream: true, parentClaudeSession: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.ProjectSelect;

type ChatProjectRow = Prisma.ProjectGetPayload<{ select: typeof CHAT_PROJECT_SELECT }>;

/** A chat request's project and the viewer's session access to it, read once and passed on. */
interface ChatRows {
  access: Awaited<ReturnType<typeof projectSessionAccess>>;
  project: ChatProjectRow | null;
}

/**
 * Whether a route lets a chat's joined members in. Off unless a route
 * asks: a member reaches only the routes that read, send to and stop the chat, never its terminal, handoff,
 * trust, reclaim, context or approvals, so each new chat route stays owner-or-share until it opts in.
 */
interface ChatAccessOpts { members?: boolean }

/**
 * The box's history without its handoff records (agent/chat-runner.js: `handoffFrom`, `handedOff`), which name the
 * owner's other sessions: a chat member's grant is this chat only (Bugbot and Devin, #2669).
 */
function withoutHandoffRecords(data: Record<string, unknown>): Record<string, unknown> {
  const { handoffFrom: _from, handedOff: _to, ...rest } = data;
  return rest;
}

/** The opt-in, for the routes a chat member may use. */
const MEMBERS: ChatAccessOpts = { members: true };

function chatAccessFor(userId: string, projectId: string, opts: ChatAccessOpts, loaded?: Parameters<typeof chatSessionAccess>[2]) {
  return opts.members ? chatSessionAccess(userId, projectId, loaded) : projectSessionAccess(userId, projectId, loaded);
}

/**
 * The agent workflow a chat route names. A member's grant is one chat, by id, so a member gets only that
 * workstream, even if a rename moved the name between the access read and this one, and never the fallback
 * to the project's main chat that the owner and a share get for a name that isn't there.
 */
function chatWorkflowFor<W extends { workstream: { id: string; name: string } }>(workflows: W[], workstream: string, member: ChatMemberGrant | undefined): W | undefined {
  if (member) return workflows.find(w => w.workstream.id === member.workstreamId && w.workstream.name === workstream);
  return workflows.find(w => w.workstream.name === workstream) ?? workflows.find(w => w.workstream.name === 'main');
}

/** The rows a chat's history needs, or the refusal when this viewer may not open the project. */
async function chatRowsFor(userId: string, projectId: string, opts: ChatAccessOpts = {}): Promise<ChatRows | Result> {
  // One project read serves the target, the access check and the readers they
  // pass rows to: the check takes the row read here instead of issuing its
  // own. If that read fails, the check still runs (and reads for itself), so a
  // viewer it turns away gets that refusal rather than a server error.
  let project: ChatProjectRow | null | undefined;
  let readError: unknown;
  try {
    project = await prisma.project.findUnique({ where: { id: projectId }, select: CHAT_PROJECT_SELECT });
  } catch (err) {
    readError = err;
  }
  let access: Awaited<ReturnType<typeof projectSessionAccess>>;
  try {
    access = await chatAccessFor(userId, projectId, opts, readError ? undefined : project);
  } catch (err) {
    if (err instanceof SessionAccessError) return { status: err.status, body: { error: err.message } };
    throw readError ?? err;
  }
  if (readError) throw readError;
  return { access, project: project ?? null };
}

async function chatTarget(userId: string, projectId: string, workstreamRaw: unknown, rows?: ChatRows, opts: ChatAccessOpts = {}): Promise<ChatTarget | Result> {
  const workstream = typeof workstreamRaw === 'string' && workstreamRaw ? workstreamRaw : 'main';
  let access;
  try {
    access = (rows ? rows.access : await chatAccessFor(userId, projectId, opts))('agent', workstream);
  } catch (err) {
    if (err instanceof SessionAccessError) return { status: err.status, body: { error: err.message } };
    throw err;
  }
  const project = rows ? rows.project : await prisma.project.findUnique({ where: { id: projectId }, select: CHAT_PROJECT_SELECT });
  if (!project) return { status: 404, body: { error: 'Project not found' } };
  const workflow = chatWorkflowFor(project.workflows, workstream, access.chatMember);
  if (access.chatMember && !workflow) return { status: 404, body: { error: 'Project not found' } };
  const caps = access.host.instanceId ? instanceAgentTransport(access.host.instanceId)?.capabilities ?? [] : [];
  const targetError = chatTargetError({
    isChatProvider: isChatRunnerProvider(workflow?.provider),
    instanceId: access.host.instanceId,
    setupStatus: project.setupStatus,
    connected: isProjectAgentConnected(access.host),
    capabilities: caps,
    kind: project.kind,
  });
  if (targetError) return targetError;
  // The matched workflow's own workstream: its name drives the cwd and the
  // status session (which a rename moves), its id keys the chat (which a
  // rename must not move).
  const wsName = workflow!.workstream.name;
  const wsId = workflow!.workstream.id;
  const askThread = workflow!.workstream.askThread;
  // An ask's conversation is the asker's, and the asker owns the project and its box.
  const askRefusal = askThread
    ? askChatSendRefusal({ userId, projectOwnerId: project.userId, boxOwnerId: project.instance?.userId ?? null, capabilities: caps })
    : null;
  const dir = tmux.projectDirFor(
    { name: project.name, user: { unixUsername: access.project.ownerUsername }, instance: { hostHome: project.instance?.hostHome ?? null } },
    // An ask chat has no worktree: its clone is made from the checkout the thread asks. A Restart's continuation has none
    // either: it runs in the checkout of the session it continues.
    askThread ? askThread.workstream : await continuationCheckout(wsName, workflow!.workstream.handoffFrom),
  );
  const cwd = askThread ? askCwd(dir, askThread.repoName) : dir;
  // An ask's turns run trusted (agent/ask-chat.js), so its chat never offers the trust tick; one of a project made from
  // a shared environment is capped below that, as its runs are (services/askService.ts askModeFor).
  const askCap = askThread ? askModeFor(project, caps) : null;
  // One that must be capped is refused on an agent that can't: it would run it as bypassPermissions.
  const capRefusal = askThread ? askCapRefusal(project, project.instance?.name ?? 'The box', caps) : null;
  const askMode = askCap ?? TRUSTED_MODE;
  // A session kept read-only (Workstream.chatReadOnly) runs below its project's trust, never above it.
  const trust: ChatTrust = askThread ? { trusted: true, reason: 'trusted', mode: TRUSTED_MODE } : sessionChatTrust(project, workflow!.workstream);
  // An ask's chat runs on the choice it has stored (`termag ask --model`, or a pick here) while ask-model-choice-enabled
  // is on for the asker and box; else on none, the box's default, as its asks ran. A stored Fireworks model is kept
  // either way, so a message is refused with the reason (turnTarget) rather than run on Claude.
  const askBox = project.instance ? { id: project.instance.id, name: project.instance.name, kind: project.instance.kind } : null;
  const askTierOn = !!askThread?.originUser && !!askBox && await askModelChoiceOn(askThread.originUser, askBox);
  // What decides whether a message here may run on Fireworks, as the thread's asks are checked (services/askModel.ts).
  const askFireworksFacts = async (): Promise<AskFireworksFacts> => ({
    box: project.instance?.name ?? 'The box', modelChoiceOn: askTierOn,
    fireworksOn: !!askThread?.originUser && !!askBox && await askFireworksOn(askThread.originUser, askBox),
    gatewayConfigured: !!getFireworksGatewayConfig(), caps,
  });
  const choice = workflow!.provider === CODEX_CHAT_PROVIDER_ID
    ? codexChoice(workflow!.model)
    : askThread
      ? storedAskChatChoice(workflow!.backend, workflow!.model, askTierOn)
      : storedChatChoice(workflow!.backend, workflow!.model);
  // A managed run checkout's trust is the automation's, for the auto mode its runs use (services/chatTrust.ts):
  // no chat on it, main included, may run bypassPermissions, the one mode that loads the fresh clone's .mcp.json,
  // hooks and settings at process start. Run workstreams were already capped by followUpMode; this caps main too.
  const hasAuto = caps.includes(CHAT_AUTO_CAPABILITY);
  const permissionMode = askThread ? askMode
    : followUpMode(project.kind === 'automation-checkout' ? unattendedMode(trust.mode, hasAuto) : trust.mode, wsName, hasAuto);
  return {
    host: access.host, projectId, project: project.name, workstream: wsName, workstreamId: wsId,
    chatKey: chatKeyFor(projectId, wsId), cwd,
    sessionName: tmux.sessionName(access.project.ownerUsername, project.name, 'agent', wsName),
    instanceId: access.host.instanceId,
    requireCheckout: askThread ? false : chatRequireCheckout(project),
    paneSession: access.session,
    trust,
    // The ask's own mode (agent/ask-chat.js), whatever the project's trust: the clone is the committed code, run as the box user.
    ...(projectKindTraits(project.kind).isAutomation ? { automationProject: true, ...(!askThread && isRunName(wsName) && { automationRun: true }) } : {}),
    permissionMode,
    agentCapabilities: caps, isOwner: access.isOwner, ...(access.chatMember ? { chatMember: access.chatMember } : {}),
    ...(project.environmentId ? { fromEnvironment: true } : {}),
    // Hand off with Restart: the session this one continues, and the one it continued in.
    ...(workflow!.workstream.handoffFrom ? { handoffFrom: { workstream: workflow!.workstream.handoffFrom.name, title: workflow!.workstream.handoffFrom.sessionTitle ?? null } } : {}),
    ...(workflow!.workstream.handoffTo?.[0] ? { continuedIn: { workstream: workflow!.workstream.handoffTo[0].name, title: workflow!.workstream.handoffTo[0].sessionTitle ?? null } } : {}),
    ask: askThread ? {
      threadId: askThread.id, baseSha: askThread.baseSha,
      gitName: askThread.originUser.displayName || askThread.originUser.unixUsername, gitEmail: askThread.originUser.googleEmail,
      // A clone the box makes again for this message pushes as the thread's asks do (ask-push-v1).
      ...(caps.includes(ASK_PUSH_CAPABILITY) ? {
        pushBranch: askThread.targetPr != null && askThread.targetBranch ? askThread.targetBranch : askBranch(askThread.originUser.unixUsername, askThread.id),
      } : {}),
      ...(askCap ? { permissionMode: askCap } : {}),
      sendRefusal: askRefusal ?? (capRefusal ? { status: 409, body: { error: capRefusal, code: 'ask-mode-cap' } } : null),
      thread: { id: askThread.id, parentProjectId: askThread.parentProjectId, parentWorkstream: askThread.parentWorkstream, parentClaudeSession: askThread.parentClaudeSession },
      // Why a message here can't run on Fireworks, as the thread's asks are refused (services/askModel.ts); read only for one that would.
      fireworksRefusal: async () => askFireworksRefusal(await askFireworksFacts()),
      defaultBackend: workflow!.defaultBackend ?? null,
      // As the thread's ask turns resolve it (askService.ts askTurnModel), on the model termag's default for asks names now.
      defaultLaunch: async () => {
        if (!askBox || !access.host.instanceId || workflow!.backend || workflow!.model || workflow!.defaultBackend !== 'fireworks') return null;
        if (!askTierOn || !caps.includes(ASK_MODEL_CAPABILITY)) return { ok: false, reason: askTierOn ? 'agent-predates-model' : 'model-choice-off' };
        const value = (await askDefaultModel(askThread.originUser, askBox).catch(() => '')).trim();
        return askDefaultLaunch({
          ownerId: project.userId, instanceId: access.host.instanceId, capabilities: caps, askFacts: await askFireworksFacts(),
          model: isFireworksAskModel(value) ? value : null, sticky: 'fireworks', resume: true,
        });
      },
      vercelRefusal: askVercelRefusal(project.instance?.name ?? 'The box', askTierOn, caps),
      // Why a message here can't run on Codex, as the thread's asks are refused (services/askModel.ts); the flag read
      // for the sender and box comes from codexTurn, which has the request's LD user.
      codexRefusal: async (codexOn: boolean) => askCodexRefusal({
        box: project.instance?.name ?? 'The box', modelChoiceOn: askTierOn, codexOn, caps, capped: askCap,
      }),
    } : null,
    workflowId: workflow!.id, choice, keptEffort: workflow!.effort ?? null, ownerId: project.userId, ownerOnGateway: !!project.user?.claudeGatewayEnabled,
    ownerManagedBox: !!project.instance && project.instance.userId === project.userId && isManagedBox(project.instance),
    // The session's own pick, else the project's; never a read-only session's (services/chatTrust.ts sessionOrchestrates).
    orchestrator: !askThread && sessionOrchestrates(project, workflow!.workstream),
    engine: chatEngineOf(workflow!.provider) ?? null,
    selfhostBox: project.instance?.kind === 'ec2' && project.instance.userId === userId,
    ldBox: askBox,
  };
}

/** A target with what its turn, or its resume, starts on (services/chatLaunch.ts). */
type LaunchTarget = ChatTarget & { claudePdf?: boolean } & Extract<ChatLaunchResult, { ok: true }>['launch'];

function picksSelfhost(stored: boolean, { backend, model }: { backend?: unknown; model?: unknown }): boolean {
  return backend === SELFHOST_BACKEND || (stored && backend === undefined && model === undefined);
}

/**
 * A send on Fireworks (it picks Fireworks, or picks nothing on a chat that stores it) is refused on the owner's key
 * before it is held or wakes the box (holdIfContinuing, holdUntilReady), as chatLaunchFor refuses its turn
 * (services/fireworksKeyRefusal.ts): else the box comes up for a turn the gateway refuses, retried until stopped.
 * `newBox`: the send continues the chat on a box not made yet, whose context the key requirement may target
 * differently, so only a stored key's refusal (rejected, expired) is read now; a missing one is the delivery's
 * to decide, on that box (chatLaunchFor).
 */
async function fireworksHoldRefusal(
  c: { backend: string | null; ownerId: string; box: { id: string } | null }, { backend, model }: { backend?: unknown; model?: unknown },
  newBox = false,
): Promise<Result | null> {
  if (backend !== 'fireworks' && !(c.backend === 'fireworks' && backend === undefined && model === undefined)) return null;
  const why = await fireworksKeyRefusal(c.ownerId, c.box?.id ?? null, { storedOnly: newBox });
  return why ? { status: 403, body: { error: why, code: FIREWORKS_KEY_CODE } } : null;
}

const SELFHOST_BROWSER_REQUIRED: Result = {
  status: 403, body: { error: 'Send from the signed-in Termag chat to authorize a Self-hosted turn.', code: 'selfhost-browser-required' },
};

/** GLM takes text only. Refused before a send can be held (holdIfContinuing, holdUntilReady) or a pane freed (reclaim). */
const SELFHOST_IMAGES_REFUSED: Result = {
  status: 409, body: { error: 'Self-hosted chat accepts text messages.', code: 'images-unsupported' },
};

/** The launch for a choice on the chat's box; read only where a turn or a resume starts. */
function launchFor(target: ChatTarget, choice: ChatChoice, opts?: { checkKey?: boolean }): Promise<ChatLaunchResult> {
  return chatLaunchFor(choice, { ownerId: target.ownerId, instanceId: target.instanceId, capabilities: target.agentCapabilities }, opts);
}

/** Gate Fireworks for ask chats before launching or saving the choice. */
async function askInferenceTurnRefusal(target: ChatTarget, backend: ChatChoice['backend']): Promise<Result | null> {
  if (!target.ask) return null;
  if (backend === 'vercel') {
    if (target.ask.sendRefusal) return target.ask.sendRefusal;
    const why = target.ask.vercelRefusal;
    return why ? { status: 409, body: { error: why, code: VERCEL_UNAVAILABLE_CODE } } : null;
  }
  if (backend !== 'fireworks') return null;
  const why = await target.ask.fireworksRefusal();
  return why ? { status: 409, body: { error: `This ask's chat runs on Fireworks, and ${why}`, code: FIREWORKS_UNAVAILABLE_CODE } } : null;
}

/**
 * The target with the backend and model a message picked, and the write that
 * makes them the workstream's from this turn on. Run `save` only once the send
 * went in: a refused send leaves the chat on what it had. A chat whose choice
 * cannot start on this box (a backend turned off, an older runner) is refused
 * until a message switches it.
 */
async function turnTarget(
  target: ChatTarget, sent: { model?: unknown; backend?: unknown }, ldUser?: FlagUser,
): Promise<{ target: LaunchTarget; save: () => Promise<void> } | Result> {
  const onSelfhost = target.choice.backend === SELFHOST_BACKEND;
  if (picksSelfhost(onSelfhost, sent)) {
    if (!target.isOwner || !target.selfhostBox || target.ask || target.automationProject ||
        !['claude', 'codex', 'pi'].includes(target.engine ?? '')) {
      return { status: 403, body: { error: 'Self-hosted runs in personal chats on your managed Termag box.', code: 'selfhost-unavailable' } };
    }
    if (!selfhostConfig()) return { status: 503, body: { error: 'Termag Self-hosted is unavailable.', code: 'selfhost-unavailable' } };
    if (!ldUser || !await selfhostAllowed(ldUser)) {
      return { status: 403, body: { error: 'Your Termag account does not have Self-hosted access.', code: 'selfhost-off' } };
    }
    if (sent.model !== undefined && sent.model !== SELFHOST_MODEL) {
      return { status: 400, body: { error: 'Choose the self-hosted GLM 5.3 Flash model.' } };
    }
    if (!target.agentCapabilities.includes(SELFHOST_CAPABILITY)) {
      return { status: 409, body: { error: 'Stop and start this box to update it for Self-hosted chat, then retry.', code: 'engine-missing' } };
    }
    const choice = { backend: SELFHOST_BACKEND, model: SELFHOST_MODEL };
    return {
      target: { ...target, choice, engine: 'pi', selfhostGateway: true, orchestrator: false, model: SELFHOST_MODEL },
      save: async () => {
        if (!onSelfhost) await prisma.workflow.update({ where: { id: target.workflowId }, data: { provider: SELFHOST_CHAT_PROVIDER, ...choice } });
      },
    };
  }
  if (onSelfhost) {
    if (!target.isOwner) return { status: 403, body: { error: 'Only the session owner can change its agent.' } };
    const switched = await turnTarget({ ...target, engine: 'claude', choice: { backend: null, model: null } }, sent, ldUser);
    if (isResult(switched) || switched.target.engine === 'codex') return switched;
    return {
      target: switched.target,
      save: async () => {
        await prisma.workflow.update({ where: { id: target.workflowId }, data: { provider: CHAT_PROVIDER_ID, ...switched.target.choice } });
      },
    };
  }
  // Older clients and workflows name Vercel as a Claude backend. Keep their model and migrate the workflow
  // through the same Codex launch and save as a new pick, once the box has accepted the turn.
  const keepsStored = sent.backend === undefined && sent.model === undefined;
  // Asks and automations run Gateway models through Claude Code. Regular chats run them through Codex (#2266).
  const claudeVercel = Boolean(target.ask || target.automationProject);
  if (!claudeVercel && (sent.backend === 'vercel' || (keepsStored && target.choice.backend === 'vercel'))) {
    const model = vercelModel((keepsStored ? target.choice.model : sent.model) ?? VERCEL_DEFAULT_MODEL);
    if (!model) return { status: 400, body: { error: 'Choose a valid Vercel AI Gateway model.' } };
    return codexTurn(target, { backend: CODEX_CHAT_BACKEND, model }, ldUser);
  }
  // Codex, a Codex chat's follow-up, or back from it: a switch of engine between claude-chat and codex-chat (codexTurn).
  if (sent.backend === CODEX_CHAT_BACKEND || target.choice.backend === CODEX_CHAT_BACKEND) {
    return codexTurn(target, sent, ldUser);
  }
  const fireworks = sent.backend === 'fireworks' && ldUser ? await fireworksOfferedTo(ldUser) : null;
  const turn = chatTurnChoice(target.choice, sent, fireworks, claudeVercel);
  if (!turn.ok) return { status: 400, body: { error: turn.error } };
  const refused = await askInferenceTurnRefusal(target, turn.choice.backend);
  if (refused) return refused;
  // An ask's chat with no tier names no `--model`, as its ask turns did (askService askTurnModel): the box's default.
  // In a thread whose default resolved to Fireworks (services/askDefault.ts), as its ask turns do: Fireworks while it
  // can run, with the fallback the box runs on Claude by where it can't start it; else Claude from then on.
  const askNoTier = !!target.ask && !turn.choice.backend && !turn.choice.model;
  const askDefault = askNoTier ? await target.ask!.defaultLaunch() : null;
  const launch: ChatLaunchResult = askNoTier
    ? { ok: true, launch: askDefault?.ok ? askDefault.launch : { model: null } }
    : await launchFor(target, turn.choice);
  if (!launch.ok) return { status: launch.status, body: launch.body };
  return {
    target: { ...target, choice: turn.choice, ...launch.launch },
    save: async () => {
      // A pick here makes the thread's choice explicit: its default (Workflow.defaultBackend) no longer applies.
      if (turn.changed) {
        await prisma.workflow.update({
          where: { id: target.workflowId },
          data: { backend: turn.choice.backend, model: turn.choice.model, ...(target.ask?.defaultBackend ? { defaultBackend: null } : {}) },
        });
      } else if (askDefault) await saveAskDefault(target.workstreamId, askDefault.ok ? 'fireworks' : 'claude');
    },
  };
}

/** A codex-chat workflow's choice: a qualified Vercel ID, a short Bedrock ID, or null for the Bedrock default. */
function codexChoice(model: string | null | undefined): ChatChoice {
  return { backend: CODEX_CHAT_BACKEND, model: isVercelCodexModel(model) ? model : storedCodexModel(model) };
}

/** chat-codex-enabled for the sender: the kill switch every Codex turn, and every ask chat's Codex offer, is read under. */
async function chatCodexOn(ldUser: FlagUser | undefined, ldBox: FlagBox | null): Promise<boolean> {
  return !!ldUser && await boolVariation(CHAT_CODEX_FLAG, ldUser, false, ldBox);
}

/**
 * Whether this chat's checkout is one a migrated turn may run Codex on. Only the box can say: a pull
 * request's or fork's checkout is marked in git there, and it is where a send's approvals run the review
 * tier (agent/chat-runner.js settleTurnModeOf), which Codex has no form of. An unattended own tree caps the
 * turn at Auto, which Codex also refuses. Migrating either would refuse its turn, so it stays on Claude.
 *
 * The flag alone can't answer this: `review-chat-approvals-enabled` is on for a person, not for a checkout,
 * and on the project's own attended tree approvals change nothing. So a worker that can answer
 * (chat-codex-checkout-v1) decides, whatever the flag says; one that can't keeps the older, coarser guard — a
 * send that would carry approvals doesn't migrate. A compact also needs the selected Fireworks resource's live
 * Codex thread: a Claude Code session, a cleared session or another resource's thread keeps the usual refusal.
 */
async function codexCheckoutAllowsMigration(target: ChatTarget, ldUser: FlagUser | undefined, opts: { compact?: boolean } = {}): Promise<boolean> {
  // A stored null follows the box's configured Fireworks default. Resolve it exactly as the migrated turn does:
  // the runner records that concrete resource on the thread, so probing with null would refuse a valid compact.
  const compactTransport = opts.compact ? await fireworksTransportFor(target) : null;
  if (opts.compact && !compactTransport) return false;
  if (target.instanceId && target.agentCapabilities.includes(CHAT_CODEX_CHECKOUT_CAPABILITY)) {
    const answer = await sendForProject(target.host, 'chat-codex-checkout', {
      cwd: target.cwd, ...(opts.compact ? { chatKey: target.chatKey, compact: true, model: compactTransport?.model } : {}),
    }).catch(() => null) as { ok?: unknown; compactReady?: unknown } | null;
    if (answer && typeof answer.ok === 'boolean') {
      // A clone still landing reads as unreadable and is not migrated yet. Its repo chat's chat-send then
      // answers checkout-pending; a held send is delivered through chatSendFor again once HEAD exists, so
      // this probe runs again on the landed checkout instead of pinning the message to its earlier engine.
      return answer.ok && (!opts.compact || answer.compactReady === true);
    }
  }
  return !await sendsApprovals(target, ldUser);
}

async function fireworksMigrationAllowed(
  target: ChatTarget, ldUser: FlagUser | undefined,
  opts: { unattended: boolean; agentWritten: boolean; legacyFeatures: boolean; compact?: boolean },
): Promise<boolean> {
  return target.engine === 'claude' && target.choice.backend === 'fireworks' && target.ownerManagedBox === true
    && !target.orchestrator && !target.handoffFrom && !opts.legacyFeatures && !!ldUser && !!target.ldBox
    && target.agentCapabilities.includes(FIREWORKS_CODEX_CAPABILITY)
    && codexRolloutFullAllowed(target, { ...opts, review: false })
    && await chatCodexOn(ldUser, target.ldBox) && await boolVariation(CHAT_CODEX_MIGRATION_FLAG, ldUser, false, target.ldBox)
    && await codexCheckoutAllowsMigration(target, ldUser, { compact: opts.compact });
}

/** Route eligible Fireworks turns through Codex with the owner's exact stored resource. */
async function migrateFireworksTurn(
  target: LaunchTarget, ldUser: FlagUser | undefined,
  opts: { unattended: boolean; agentWritten: boolean; legacyFeatures: boolean; compact?: boolean },
): Promise<LaunchTarget | Result> {
  if (!target.instanceId || !await fireworksMigrationAllowed(target, ldUser, opts)) return target;
  const transport = await fireworksTransportFor(target);
  if (!transport) return { status: 409, body: { error: 'Choose an available Fireworks model or router before continuing.', code: 'engine-refused' } };
  const { model, codexGateway, context } = transport;
  return { ...target, engine: 'codex', model, codexGateway, codexContext: context,
    backend: undefined, fastModel: undefined, context: undefined, models: undefined, toolSearch: undefined };
}

async function fireworksTransportFor(target: ChatTarget) {
  if (!target.instanceId) return null;
  const models = await fireworksModelsForBox(target.ownerId, target.instanceId).catch(() => null);
  return fireworksCodexLaunch(getFireworksGatewayConfig(), models, target.choice.model);
}

async function claudeMigrationAllowed(
  target: ChatTarget, ldUser: FlagUser | undefined, surface: { unattended: boolean; agentWritten: boolean },
): Promise<boolean> {
  return target.ownerOnGateway && target.ownerManagedBox === true && !target.orchestrator && !target.handoffFrom
    && !!ldUser && !!target.ldBox && target.agentCapabilities.includes(CLAUDE_CODEX_CAPABILITY)
    && codexRolloutFullAllowed(target, { ...surface, review: false })
    && await chatCodexOn(ldUser, target.ldBox) && await boolVariation(CHAT_CODEX_MIGRATION_FLAG, ldUser, false, target.ldBox)
    && await codexCheckoutAllowsMigration(target, ldUser);
}

/** Keep the stored Claude choice and select only the execution harness for this send. */
async function migrateClaudeTurn(
  target: LaunchTarget, ldUser: FlagUser | undefined,
  opts: { unattended: boolean; agentWritten: boolean; legacyFeatures: boolean },
): Promise<LaunchTarget> {
  if (target.engine !== 'claude' || target.choice.backend || opts.legacyFeatures) return target;
  const transport = claudeCodexTransport(resolvedChatTier(target.choice.model));
  if (!transport || !await claudeMigrationAllowed(target, ldUser, opts)) return target;
  return { ...target, ...transport, engine: 'codex', claudePdf: target.agentCapabilities.includes(CHAT_CODEX_CLAUDE_PDF_CAPABILITY) };
}

async function migrateRegularTurn(
  target: LaunchTarget, ldUser: FlagUser | undefined, body: Record<string, unknown>,
  images: readonly ChatImage[], opts: { agentWritten?: boolean; noQuestions?: boolean } = {},
): Promise<LaunchTarget | Result> {
  const surface = { unattended: false, agentWritten: opts.agentWritten === true };
  if (!opts.noQuestions && target.choice.backend === CODEX_CHAT_BACKEND && target.choice.model?.startsWith('anthropic/claude-')
    && ['opus', 'sonnet', 'haiku'].some(tier => claudeCodexTransport(tier))
    && await claudeMigrationAllowed(target, ldUser, surface)) {
    return { status: 409, body: { code: 'claude-provider-choice',
      error: 'Choose a supported Claude model through Termag Bedrock to continue. Your saved provider changes when you confirm a new model.' } };
  }
  const migrate = target.choice.backend === 'fireworks' ? migrateFireworksTurn : migrateClaudeTurn;
  return migrate(target, ldUser, {
    ...surface,
    legacyFeatures: opts.noQuestions === true || (pdfCount(images) > 0 && !target.agentCapabilities.includes(CHAT_CODEX_CLAUDE_PDF_CAPABILITY))
      || (target.choice.backend === 'fireworks' && images.length > 0)
      || !!chatEffortForSend(body.effort, effortContext(target))
      || (typeof body.text === 'string' && /^\/(?:compact|context|goal)(?:\s|$)/i.test(body.text.trim())),
  });
}

function regularChoiceKey(target: ChatTarget): string {
  return createHash('sha256').update(JSON.stringify([
    target.engine, target.choice.backend, target.choice.model, target.model, target.codexGateway,
  ])).digest('base64url');
}

/**
 * Why an ask's chat can't run its next turn on Codex, as a 409 codex-refused; null where it can, and for any chat that
 * isn't an ask's. Only on a box whose agent runs an ask's turn there (ask-codex-v1), at Full access, and as the thread's
 * asks are checked (services/askModel.ts askCodexRefusal: the model choice, the flag, the box's agent). A thread that
 * started on a Codex chat's model, or a pick here; a stored Codex model's follow-up is refused here too, never run
 * anyway. The history reads it as well (askCodex), so the menu offers the GPT models exactly where a send takes them.
 */
async function askCodexTurnRefusal(target: ChatTarget, codexOn: boolean): Promise<Result | null> {
  if (!target.ask) return null;
  if (!target.agentCapabilities.includes(ASK_CODEX_CAPABILITY)) {
    return { status: 409, body: { error: "This box's agent can't run an ask's chat on Codex yet; update the box, or pick a Claude model", code: 'codex-refused' } };
  }
  if (target.permissionMode !== TRUSTED_MODE) {
    return { status: 409, body: { error: "This project's asks run below Full access, and termag runs Codex only with Full access; pick a Claude model", code: 'codex-refused' } };
  }
  const why = await target.ask.codexRefusal(codexOn);
  return why ? { status: 409, body: { error: why, code: 'codex-refused' } } : null;
}

/**
 * Whether an ask's chat offers Codex's GPT models (the history's `askCodex`): a send of one would run, with the flag on,
 * the box's agent and access able to, and the GPT models set up on this orchestrator. Never for another chat, whose
 * menu offers them on the viewer's flag alone (the providers list).
 */
async function askCodexOffered(target: ChatTarget, ldUser: FlagUser | undefined): Promise<boolean> {
  if (!target.ask) return false;
  const codexOn = await chatCodexOn(ldUser, target.ldBox);
  return codexOn && !!await offeredCodexBedrockFor(ldUser) && !(await askCodexTurnRefusal(target, codexOn));
}

/**
 * Whether the box's send answer says the turn ended before any process started (agent/chat-runner.js `notStarted`: a
 * backend that is not ready, a start that failed). Nothing ran, so nothing of that turn is the chat's to keep — a model
 * switch included, which would otherwise leave a rejected pick as the chat's model and fail every follow-up the same way.
 */
function turnNeverStarted(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && (answer as { notStarted?: unknown }).notStarted === true;
}

/**
 * A send that took no message and ran no turn: the box refused the start (`notStarted`), or the message
 * was deleted while it queued — the box's terminal `dropped` mark for its id (chat-queue-edit-v1), whose
 * duplicate answers settle retries without delivering (Devin Review on #2618). Such an answer is no pick
 * to save, so the turn's stored model and engine stay as they were. Kept distinct from turnNeverStarted,
 * which a held send's flow reads as a reason to retry; a dropped answer is terminal.
 */
function turnTookNothing(answer: unknown): boolean {
  return turnNeverStarted(answer) || (typeof answer === 'object' && answer !== null && (answer as { dropped?: unknown }).dropped === true);
}

/**
 * Whether a send that threw may still have reached the box: a timeout or a dropped socket (AgentTransportError) says
 * the request went out, so the box may have taken the turn and started it. Only a request to no connected agent
 * (AgentNotConnectedError) proves nothing was sent; every other error is treated as not having delivered the send.
 */
function sendMayHaveReachedTheBox(err: unknown): boolean {
  return err instanceof AgentTransportError && !(err instanceof AgentNotConnectedError);
}

/**
 * A send that puts the chat on Codex (`backend: 'codex'`, a GPT model or none for Codex's default), or takes a Codex
 * chat back to Claude (any other model or backend). The engine is the workflow's provider (claude-chat or codex-chat),
 * so the save writes it with the model; the box's runner starts the other engine's session on the next turn and keeps
 * the old one in the chat's history (agent/chat-runner.js, an engine switch). Codex is offered on chat-codex-enabled,
 * to an ask's chat where its box and access can run it (askCodexTurnRefusal), never to a review's on Cursor or Devin.
 */
async function codexTurn(
  target: ChatTarget, sent: { model?: unknown; backend?: unknown }, ldUser?: FlagUser,
): Promise<{ target: LaunchTarget; save: () => Promise<void> } | Result> {
  const onCodex = target.choice.backend === CODEX_CHAT_BACKEND;
  // A Codex chat's send that picks nothing (the usual follow-up) goes on with its model: on Codex, so under the flag.
  const goesOn = onCodex && sent.model === undefined && sent.backend === undefined;
  if (sent.backend !== CODEX_CHAT_BACKEND && !goesOn) {
    // Back to Claude Code, on the model this send picks, as from a chat with no choice stored.
    const fireworks = sent.backend === 'fireworks' && ldUser ? await fireworksOfferedTo(ldUser) : null;
    const turn = chatTurnChoice({ backend: null, model: null }, sent, fireworks, Boolean(target.ask || target.automationProject));
    if (!turn.ok) return { status: 400, body: { error: turn.error } };
    const refused = await askInferenceTurnRefusal(target, turn.choice.backend);
    if (refused) return refused;
    const launch = await launchFor(target, turn.choice);
    if (!launch.ok) return { status: launch.status, body: launch.body };
    return {
      target: { ...target, choice: turn.choice, engine: chatEngineOf(CHAT_PROVIDER_ID) ?? null, ...launch.launch },
      save: async () => {
        await prisma.workflow.update({ where: { id: target.workflowId }, data: { provider: CHAT_PROVIDER_ID, backend: turn.choice.backend, model: turn.choice.model } });
      },
    };
  }
  if (!onCodex && target.engine !== chatEngineOf(CHAT_PROVIDER_ID)) {
    return { status: 409, body: { error: "This chat's agent can't switch to Codex; only a Claude chat can", code: 'codex-refused' } };
  }
  // The kill switch too: with the flag off, a Codex chat's every turn is refused, until a send picks a Claude model.
  // Read with the project's box, as an ask's (askCodexOn) and the gateway's /openai/ route (claudeAuthz) read it, so a
  // box-targeted flag refuses a send here exactly when it refuses the thread's asks and the box's Codex traffic.
  const codexOn = await chatCodexOn(ldUser, target.ldBox);
  const askRefused = await askCodexTurnRefusal(target, codexOn);
  if (askRefused) return askRefused;
  if (!codexOn) {
    return { status: 403, body: { error: 'Codex is not on for you in the chat; pick a Claude model to go on', code: 'codex-off' } };
  }
  const engine = chatEngineOf(CODEX_CHAT_PROVIDER_ID) ?? null;
  // The box's agent must run Codex through the gateway (chat-codex-v2), whether the chat was on it already or switches to it now.
  const refusal = chatEngineRefusal(engine, target.agentCapabilities);
  if (refusal) return refusal;
  if (target.orchestrator && target.isOwner && !target.agentCapabilities.includes(CODEX_ORCHESTRATOR_CAPABILITY)) {
    return { status: 409, body: { error: 'Update this box to start a Codex orchestrator session.', code: 'runner-update' } };
  }
  const inference = await resolveCodexInference(goesOn ? { stored: target.choice.model } : { picked: sent.model }, target, ldUser);
  if (!inference.ok) return inference.refusal;
  const { storedModel, ...launch } = inference.launch;
  const choice: ChatChoice = { backend: CODEX_CHAT_BACKEND, model: storedModel };
  const changed = !onCodex || choice.model !== target.choice.model;
  return {
    target: { ...target, orchestrator: target.isOwner && target.orchestrator, choice, engine, ...launch },
    save: async () => {
      if (changed) await prisma.workflow.update({ where: { id: target.workflowId }, data: { provider: CODEX_CHAT_PROVIDER_ID, backend: null, model: choice.model } });
    },
  };
}

/**
 * The model a history reports: the stored tier, or Sonnet. A Fireworks chat with
 * none runs on the flag's default, so it reports that; null when its launch
 * cannot be read (the picker shows it as Fireworks).
 */
async function reportedModel(target: ChatTarget, ldUser?: FlagUser): Promise<string | null> {
  if (target.choice.backend === SELFHOST_BACKEND) return SELFHOST_MODEL;
  if (target.choice.backend === CODEX_CHAT_BACKEND) return target.choice.model ?? (await offeredCodexBedrockFor(ldUser))?.defaultModel ?? null;
  if (target.choice.backend === 'vercel') return target.choice.model ?? VERCEL_DEFAULT_MODEL;
  if (target.ask && target.choice.backend !== 'fireworks') return askReportedTier(target.choice.model, target.ownerOnGateway);
  if (target.choice.backend !== 'fireworks') return resolvedChatTier(target.choice.model);
  if (target.choice.model) return target.choice.model;
  const launch = await launchFor(target, target.choice, { checkKey: false });
  return launch.ok ? launch.launch.model : null;
}

/** What decides whether this chat takes an effort from this viewer (services/chatEffort.ts). */
function effortContext(target: ChatTarget): ChatEffortContext {
  return {
    capabilities: target.agentCapabilities,
    ask: target.ask != null,
    // Codex takes the chat's efforts, as Claude's own models do (services/codexChatModel.ts codexEffortFor).
    backend: target.choice.backend === CODEX_CHAT_BACKEND ? null : target.choice.backend ?? null,
  };
}

/**
 * The effort a chat member's turn runs at: the chat's kept one (Workflow.effort, as an ask thread's and an automation's
 * turns read it, behind effort-choice-enabled for the owner and box), else the model's own. The owner's composer sends
 * its effort with each message and keeps nothing, so a member never runs at the owner's pick or their own: effort is
 * the owner's alone (2026-12-09), and a member's message can't raise what a turn on the owner's spend costs.
 */
async function memberTurnEffort(target: ChatTarget): Promise<ChatEffort | null> {
  const kept = chatEffortForSend(target.keptEffort, effortContext(target));
  return kept && target.instanceId && await effortChoiceOnForBox(target.ownerId, target.instanceId) ? kept : null;
}

/**
 * The chat as a message with no pick would run now: in an ask thread whose default runs on Fireworks
 * (services/askDefault.ts), that Fireworks model, so the history's model, backend, PDF offer and effort say what a send
 * runs on (Bugbot, #2308). Never a stored pick: a send still names none, and the default is resolved again then.
 */
async function shownTarget(target: ChatTarget): Promise<ChatTarget> {
  if (!target.ask || target.choice.backend || target.choice.model) return target;
  const d = await target.ask.defaultLaunch().catch(() => null);
  return d?.ok ? { ...target, choice: { backend: 'fireworks', model: d.launch.model } } : target;
}

/** The backend a turn's checks read: its choice's, or Fireworks where an ask thread's default launched it there (turnTarget). */
function turnBackend(target: ChatTarget & { backend?: string | null }): string | null {
  return target.choice.backend ?? (target.backend === 'fireworks' ? 'fireworks' : null);
}

/** The space a chat's turn loads: the chat's own, never the tab it is open in (services/chatSpace.ts turnMemorySpace). */
function chatMemorySpaceOf(target: ChatTarget): Promise<string | null | undefined> {
  return turnMemorySpace(target.workstreamId);
}

/** The turn's Project files and My files, granted to its box first (services/projectFiles.ts), for a box with project-files-v1. */
function chatFilesOf(target: ChatTarget): Promise<TurnFiles | undefined> {
  return turnFilesFor(target.workstreamId, target.agentCapabilities);
}

function ordinaryCodexFeatures(target: ChatTarget): boolean {
  if (target.engine !== 'codex' || !target.isOwner || !target.trust.trusted || target.trust.sessionReadOnly
    || target.permissionMode !== TRUSTED_MODE || target.orchestrator || target.automationProject || target.ask || target.fromEnvironment) return false;
  const gateway = target.codexGateway;
  const model = target.model ?? '';
  if (CLAUDE_PROFILE.test(model) && gateway && target.agentCapabilities.includes(CLAUDE_CODEX_CAPABILITY)) {
    return codexRolloutFullAllowed(target, { unattended: false, agentWritten: false, review: false });
  }
  return target.choice.backend === CODEX_CHAT_BACKEND && model.startsWith('us.openai.') && gateway?.endsWith('/openai/v1') === true;
}

/** Whether this send's turn is told about generative UI (services/chatGenUi.ts): the sender's flag, this chat and its box. */
async function genUiFor(target: ChatTarget, ldUser?: FlagUser): Promise<boolean> {
  return chatGenUiForSend({
    flagOn: ldUser ? await boolVariation(CHAT_GENUI_FLAG, ldUser, false) : false,
    capabilities: target.agentCapabilities,
    ask: target.ask != null,
    backend: target.engine === 'codex' ? CODEX_CHAT_BACKEND : target.choice.backend ?? null,
    ordinaryCodex: ordinaryCodexFeatures(target),
  });
}

/** Whether a turn that gets generative UI carries only its hint, the prompt filed on the box (chat-generative-ui-hint-enabled). */
async function genUiHintFor(genUi: boolean, ldUser?: FlagUser): Promise<boolean> {
  return genUi && ldUser ? boolVariation(CHAT_GENUI_HINT_FLAG, ldUser, false) : false;
}

function isResult<T extends object>(x: T | Result): x is Result {
  return 'status' in x && 'body' in x;
}

function rpcError(err: unknown): Result {
  return chatRpcFailure(err instanceof Error ? err.message : String(err));
}

/**
 * The chat's history from the orchestrator's stored transcript,
 * for a chat whose box can't answer, or null to
 * keep the box's answer: nothing stored, the store off, or a chunk that would
 * not open (logged).
 */
async function storedHistoryFor(userId: string, projectId: string, workstreamRaw: unknown, filesOn = false, rows?: ChatRows, ldUser?: FlagUser): Promise<Result | null> {
  const cfg = getTranscriptStoreConfig();
  if (!cfg) return null;
  const workstream = typeof workstreamRaw === 'string' && workstreamRaw ? workstreamRaw : 'main';
  let isOwner: boolean;
  let member: ChatMemberGrant | undefined;
  try {
    const access = (rows ? rows.access : await projectSessionAccess(userId, projectId))('agent', workstream);
    isOwner = access.isOwner;
    member = access.chatMember;
  } catch {
    return null;
  }
  const project = rows ? rows.project : await prisma.project.findUnique({ where: { id: projectId }, select: CHAT_PROJECT_SELECT });
  if (!project) return null;
  const workflow = chatWorkflowFor(project.workflows, workstream, member);
  if (!workflow || !isChatRunnerProvider(workflow.provider)) return null;
  // An ask's thread (agent/ask-chat.js) reads like any chat; its turns always run trusted, and it never continues on a new box.
  const ask = workflow.workstream.askThread != null;
  let view;
  try {
    view = await readStoredView(cfg, projectId, workflow.workstream.id);
  } catch (err) {
    console.error('[TRANSCRIPT] %s: the stored view would not open: %s', projectId, err instanceof Error ? err.message : String(err));
    return null;
  }
  if (!view) return null;
  // An ask's chat runs on the default backend, whatever its workstream saved, on its stored tier or the box's default (chatTarget).
  const askTierOn = ask && !!project.instance && !!project.user && await askModelChoiceOn(project.user, { id: project.instance.id, name: project.instance.name, kind: project.instance.kind });
  const choice = workflow.provider === CODEX_CHAT_PROVIDER_ID
    ? codexChoice(workflow.model)
    : ask
      ? storedAskChatChoice(workflow.backend, workflow.model, askTierOn)
      : storedChatChoice(workflow.backend, workflow.model);
  // A send continues it on a new box, or starts its stopped box (services/chatNewBox.ts).
  const continuation = await continuationBody(await continuationFacts(projectId, workflow.workstream.id, workflow.workstream.name, isOwner, ask, project, choice.backend === SELFHOST_BACKEND, member), workflow.workstream.id, userId, ldUser);
  return {
    status: 200,
    body: {
      chatKey: chatKeyFor(projectId, workflow.workstream.id), workstream: workflow.workstream.name,
      sessionId: view.sessionId, entries: view.entries,
      // The newest goal the store saw, apart from the page: a completed goal can be older than the entries a stored
      // view returns, and the browser's chip would lose it. undefined: the entries' own goal stands (Devin, #2205).
      ...(view.goal !== undefined ? { goal: view.goal } : {}),
      running: false, liveInput: false, queued: 0, parked: false, turn: null, turns: [],
      // Images whenever its engine takes them: the box isn't here to say chat-images-v1 / chat-codex-images-v1, so
      // assume the newest runner. A send holds them with the message on the orchestrator (holdIfContinuing), and the
      // box's runner checks them at delivery. A Cursor chat takes none (chatEngineTakesImagesWhenStored), whether its
      // box is here or not. `codexImageInput` too, for a Claude chat's composer switching to a GPT pick.
      checkoutReady: true, sendsLive: false, imageInput: choice.backend !== SELFHOST_BACKEND && chatEngineTakesImagesWhenStored(chatEngineOf(workflow.provider)),
      ...(chatEngineTakesImagesWhenStored('codex') ? { codexImageInput: true as const } : {}), pdfInput: false, stopsTurn: false,
      // Files on the flag alone, with no box here to say chat-files-v1: the upload wakes the box and is refused then if it
      // can't. Never in an ask's thread, nor in a chat whose box is gone, which no upload could reach (Devin on #1478).
      fileInput: filesOn && !ask && project.instance != null && !GONE_BOX_STATES.has(project.instance.status),
      // Trust is the project's and the session's (chatTrustFor), so the box need not answer.
      trust: ask ? { trusted: true, reason: 'trusted', mode: TRUSTED_MODE } : sessionChatTrust(project, workflow.workstream), canTrust: isOwner && !ask,
      model: choice.backend === CODEX_CHAT_BACKEND ? choice.model ?? (await offeredCodexBedrockFor(ldUser))?.defaultModel ?? null : choice.backend === 'vercel' ? choice.model ?? VERCEL_DEFAULT_MODEL : choice.backend === 'fireworks' || choice.backend === SELFHOST_BACKEND ? choice.model : ask ? askReportedTier(choice.model, !!project.user?.claudeGatewayEnabled) : resolvedChatTier(choice.model),
      ...(choice.backend ? { backend: choice.backend } : {}),
      // Read from the store: the box did not answer. Sending still needs it.
      stored: true, ...(view.incomplete && { historyIncomplete: true }),
      // The engine its turns run on, which the box would have said (agent/chat-runner.js engineTag).
      engine: chatEngineOf(workflow.provider) ?? null,
      ...(continuation ? { continuation } : {}),
      // As the live reply says it: anyone but the owner learns whether they answer or watch (Bugbot, #2681).
      ...(isOwner ? {} : { approvalsYou: member?.canApprove ? 'answer' as const : 'watch' as const }),
    },
  };
}

// express.raw on the upload route only: the app-wide express.json() leaves an octet-stream body alone.
const rawChatFile = express.raw({ type: CHAT_FILE_CONTENT_TYPE, limit: CHAT_FILE_BODY_LIMIT });
const chatFileBody: RequestHandler = (req, res, next) => {
  rawChatFile(req, res, (err?: unknown) => {
    if (err && (err as { status?: unknown }).status === 413) {
      res.status(413).json({ error: 'Files can be up to 20 MB', code: 'file-too-large' });
      return;
    }
    next(err);
  });
};

/**
 * POST …/chat/files?workstream=&name=: one file for the chat's next message,
 * which the box keeps in the chat's checkout (agent/chat-files.js) and whose
 * path the message names. For whoever may send the chat a message, with
 * chat-file-attachments-enabled on for them, on a box with chat-files-v1.
 * A box that is down answers as a send's target does (503 offline): the
 * composer wakes it and tries again.
 */
export async function chatFilePutFor(userId: string, projectId: string, query: Request['query'], body: unknown, contentType: string | undefined, ldUser: FlagUser): Promise<Result> {
  if (!await boolVariation(CHAT_FILE_ATTACHMENTS_FLAG, ldUser, false)) return { status: 404, body: { error: 'Not found', code: 'files-off' } };
  const bad = chatFileBodyRefusal(body, contentType);
  if (bad) return bad;
  const name = chatFileName(query.name);
  if (!name) return { status: 400, body: { error: 'name is required', code: 'bad-file' } };
  const target = await chatTarget(userId, projectId, query.workstream, undefined, MEMBERS);
  if (isResult(target)) return target;
  const refusal = chatFilesRefusal(target.agentCapabilities, target.ask != null);
  if (refusal) return refusal;
  noteBoxActivity(target.instanceId);
  let answer: unknown;
  try {
    answer = await sendForProject(target.host, 'chat-file-put', { cwd: target.cwd, name, data: (body as Buffer).toString('base64') }, CHAT_FILE_PUT_TIMEOUT_MS);
  } catch (err) {
    return chatFileRpcFailure(err instanceof Error ? err.message : String(err));
  }
  const kept = chatFileKept(answer);
  if (!kept) return { status: 502, body: { error: 'The box answered the file with something else', code: 'file-failed' } };
  return { status: 200, body: kept };
}

/** A box no upload can reach: there is nothing to wake. */
const GONE_BOX_STATES = new Set(['terminating', 'terminated', 'failed']);

/**
 * Whether the owner has stored a `vercel-gateway` credential. A Gateway pick needs it to run
 * (services/vercelGateway.ts vercelLaunchFor fails with `vercel-key-required` without it), so the
 * composer must not offer Vercel models until it is there.
 */
async function ownerHasVercelKey(ownerId: string): Promise<boolean> {
  return !!(await prisma.userCredential.findUnique({
    where: { userId_provider: { userId: ownerId, provider: VERCEL_PROVIDER } },
    select: { provider: true },
  }));
}

/**
 * A stored chat's history, read while this box is up but its chat can't take a turn yet, with what the box
 * says about files (services/chatFiles.ts chatFileInput).
 */
function withFileInput(stored: Result | null, input: ReturnType<typeof chatFileInput>): Result | null {
  if (!stored || stored.status !== 200) return stored;
  return { ...stored, body: { ...(stored.body as Record<string, unknown>), ...input } };
}

/** Resolve exactly one chat for a CLI approval, without contacting its box. */
export async function cliChatIdentity(userId: string, projectId: string, workstream: string) {
  const rows = await chatRowsFor(userId, projectId);
  return isResult(rows) ? null : exactChatInRows(rows, workstream);
}

function exactChatInRows(rows: ChatRows, workstream: unknown) {
  const project = rows.project;
  const workflow = project?.workflows.find(w => w.workstream.name === workstream);
  if (!project || orchestratorChatRefusal(project.kind) || !project.workstreams.some(w => w.name === workstream)
    || !workflow || !isChatRunnerProvider(workflow.provider)) return null;
  // The sidebar's title for this chat, and its project's owner, so the approval
  // page names the chat the way its readers do, not just the workstream name.
  return {
    workstreamId: workflow.workstream.id,
    project: project.name,
    title: workflow.workstream.sessionTitle ?? null,
    owner: { name: project.user.displayName, email: project.user.googleEmail },
  };
}

const cliChatNotFound = { status: 404, body: { error: 'Chat not found', code: 'not_found' } };

/**
 * A CLI read names one chat, and the grant that let the reader in covers only it: a chat the
 * viewer's access does not reach must answer with the same not-found a chat that isn't there
 * gets, so a joined member cannot tell a withheld chat from a missing one by its 404 (Devin
 * Review, #2410). The access check itself answers 'Project not found', a distinct body.
 */
function cliChatUnreached(rows: ChatRows, workstream: unknown): Result | null {
  try {
    rows.access('agent', typeof workstream === 'string' && workstream ? workstream : 'main');
    return null;
  } catch {
    return cliChatNotFound;
  }
}

export async function chatHistoryFor(userId: string, projectId: string, query: Request['query'], ldUser?: FlagUser, ifNoneMatch?: string, cliRead?: { workstreamId?: string }): Promise<Result> {
  // The project and this viewer's session access, read once: the target, the
  // continuation facts and the stored copy would each read them again.
  const rows = await chatRowsFor(userId, projectId, MEMBERS);
  if (isResult(rows)) return rows;
  if (cliRead) {
    const chat = exactChatInRows(rows, query.workstream);
    if (!chat || cliRead.workstreamId && cliRead.workstreamId !== chat.workstreamId) return cliChatNotFound;
    const unreached = cliChatUnreached(rows, query.workstream);
    if (unreached) return unreached;
  }
  const [target, filesOn] = await Promise.all([
    chatTarget(userId, projectId, query.workstream, rows),
    // Whether this viewer may attach files the box keeps (services/chatFiles.ts).
    !cliRead && ldUser ? boolVariation(CHAT_FILE_ATTACHMENTS_FLAG, ldUser, false) : Promise.resolve(false),
  ]);
  return chatHistoryForTarget(target, rows, filesOn, userId, projectId, query, ifNoneMatch, ldUser, !!cliRead);
}

/**
 * chatHistoryFor's body, for a target already resolved with the rows it was
 * resolved from: chatStatusFor resolves it to read the box's capabilities, and
 * an older box (or a failed RPC) must not pay for projectSessionAccess and the
 * project lookup a second time.
 */
async function chatHistoryForTarget(target: ChatTarget | Result, rows: ChatRows, filesOn: boolean, userId: string, projectId: string, query: Request['query'], ifNoneMatch?: string, ldUser?: FlagUser, cliRead = false): Promise<Result> {
  if (isResult(target)) {
    // A chat coming up on a new box (or its started one) reads from the store meanwhile.
    const c = await continuationTarget(userId, projectId, query.workstream, rows);
    if (!chatHistoryFromStore(target) && !(c && continuationPhase(c.facts))) return await withWaiting(target, c, userId, ldUser);
    const stored = await storedHistoryFor(userId, projectId, query.workstream, filesOn, rows, ldUser);
    return stored ? await withAwayReviewView(stored, rows, projectId, query.workstream, ldUser) : await withWaiting(target, c, userId, ldUser);
  }
  // A chat coming back on this box (restoring, or its Claude credentials still
  // on their way) reads from the store until it can take a turn: no empty
  // chat, and no sign-in card for a box that is about to be signed in.
  if (!target.ask) {
    const c = await continuationTarget(userId, projectId, query.workstream, rows);
    if (c && continuationPhase(c.facts)) {
      const stored = await withReviewView(await storedHistoryFor(userId, projectId, query.workstream, false, rows, ldUser), target, ldUser);
      if (stored) return withFileInput(stored, chatFileInput(filesOn, target.agentCapabilities, target.ask != null))!;
    }
  }
  try {
    // paneProbe tells the runner what the agent pane is actually doing.
    // resumeQueue is the same bit an older agent reads (it has no paneProbe):
    // a live chat may continue a queue parked across an agent restart, and a
    // Claude in the pane may not. A miss is not "Claude left" — the runner
    // keeps a claim from Open in full UI until a probe has seen Claude and
    // then a shell (agent/chat-runner.js nextPaneClaim).
    //
    // The pane's foreground and the restore wait on nothing of each other, so
    // they run together; both finish before the history, which carries the
    // probe and must show the restored session.
    const fgP = cliRead || target.ask ? Promise.resolve(null) : readPane(target);
    // A chat continued on this box shows its restored history, not an empty
    // new one. Until the restore has gone through, it shows the stored copy.
    try {
      if (!cliRead) await restorePending(target);
    } catch {
      await fgP;
      const stored = await withReviewView(await storedHistoryFor(userId, projectId, query.workstream, false, rows, ldUser), target, ldUser);
      if (stored) return withFileInput(stored, chatFileInput(filesOn, target.agentCapabilities, target.ask != null))!;
    }
    const fg = await fgP;
    const engine = paneEngineFor(target);
    const probe = fg ? probeFromForeground(fg, engine) : null;
    // Only a live Claude or a shell/dead pane: a miss is omitted, not false.
    const terminalHolds = fg ? historyTerminalHolds(fg, engine) : undefined;
    // Both read outside the box, and together: they are awaited while the
    // orchestrator half below is assembled, which must finish before the box is
    // asked. The model's rejection is thrown where that half reads it, as it was
    // when it was read in the body; catching it here only keeps it observed if
    // something else fails first.
    const heldP = heldFor(target.workstreamId).catch(() => [] as HeldListing[]);
    const shownP = shownTarget(target);
    const modelP = shownP.then(shown => reportedModel(shown, ldUser));
    void modelP.catch(() => {});
    const historyAskedAt = new Date();
    // The reply's half the orchestrator owns: the box cannot tell whether any of
    // it changed, so it goes into the version token by which a reload's answer is
    // recognized (services/chatHistoryVersion.ts). Assembled before the box is
    // asked, because it is compared against the ETag the browser sent.
    // The running turn's liveInput says it reads messages; sendsLive, whether this viewer's would go in.
    const codexSteer = target.engine === 'codex' && target.agentCapabilities.includes(CHAT_CODEX_STEER);
    // An ask's chat takes the owner's message live only on Claude, from a box with ask-chat-steer-v1 (an ask's Codex
    // turn is never live: agent/chat-runner.js).
    const askSteers = !target.ask || (target.engine !== 'codex' && target.agentCapabilities.includes(ASK_CHAT_STEER_CAPABILITY));
    const sendsLive = target.choice.backend !== SELFHOST_BACKEND && (target.engine !== 'codex' || codexSteer) && askSteers && chatSendsLive(target.agentCapabilities, true);
    // Whether this viewer's composer offers images.
    // A chat on another engine (SENT_CHAT_ENGINES: Cursor's) takes no images, so the composer offers none; Codex's
    // does on a runner with chat-codex-images-v1. `codexImageInput`: whether a GPT pick here would take them, whatever
    // the chat's own engine, for a Claude chat whose composer switches to a GPT model.
    const imageInput = target.choice.backend !== SELFHOST_BACKEND && chatImageInput(target.agentCapabilities) && chatEngineTakesImages(target.engine, target.agentCapabilities)
      && (target.engine !== 'codex' || codexChatModel(await modelP)?.imageInput !== false);
    const codexImageInput = chatImageInput(target.agentCapabilities) && chatEngineTakesImages('codex', target.agentCapabilities);
    // As the next message with no pick runs (shownTarget): an ask thread's Fireworks default takes no PDFs.
    const shown = await shownP;
    const pdfInput = chatPdfInput(imageInput, target.agentCapabilities, shown.choice.backend ?? null);
    // Whether this viewer's model menu offers an effort for this chat, the same way. Never a member's: their turn runs
    // at the chat's effort, which is the owner's (memberTurnEffort).
    const effortInput = !target.chatMember && chatEffortInput(effortContext(shown));
    // Whether the context popover offers Clear, Compact and Resume, whether this box can do them yet, and what this chat can never do.
    // Never to a chat member: the context route (Clear, Compact, Resume) doesn't take them (Bugbot, #2669).
    const contextActions = target.chatMember ? null : chatContextActions(target.agentCapabilities, target.ask != null);
    const fireworksCompact = contextActions === 'ready' && await fireworksMigrationAllowed(target, ldUser, {
      unattended: false, agentWritten: false, legacyFeatures: false, compact: true,
    });
    const contextRefusals = contextActions
      ? chatContextRefusals(fireworksCompact ? 'codex' : target.engine, target.choice.backend, target.agentCapabilities) : {};
    // Whether the popover and the ⋯ menu offer Hand off: in this half, so the flag or a box update changes the token.
    const handoff = chatHandoffOffer(ldUser ? await boolVariation(CHAT_HANDOFF_FLAG, ldUser, false) : false, target.agentCapabilities, target.ask != null, target.engine, target.choice.backend, target.isOwner);
    // Whether this viewer's turns here can run the review tier at all (the owner, the flag, a runner that has it): the
    // composer follows a live turn's tier only while this says so, and it's in this half, so the flag going off is a
    // new reply, never a 304 that keeps a cached reviewApprovals (Bugbot, #1927). The box's half covers the tier itself.
    const approvalsOn = await reviewApprovalsOn(target, ldUser);
    // Whether an ask's chat offers Codex's GPT models: in this half, so the flag or a box update changes the token.
    const askCodex = await askCodexOffered(target, ldUser);
    const askVercel = !!target.ask && !target.ask.sendRefusal && !target.ask.vercelRefusal
      && (await vercelBoxAccess(target.ownerId, target.instanceId)).ok
      && await ownerHasVercelKey(target.ownerId);
    // A Gateway pick in an automation's chat uses the owner's key on the automation box.
    const automationVercel = !target.ask && target.automationProject && target.isOwner
      && target.agentCapabilities.includes(CHAT_BACKEND_CAPABILITY) && target.agentCapabilities.includes(VERCEL_CAPABILITY)
      && (await vercelBoxAccess(target.ownerId, target.instanceId)).ok
      && await ownerHasVercelKey(target.ownerId);
    // An ask thread's kept effort (termag ask --effort, services/effortChoice.ts), for the composer to say: its asks run
    // at it, while this composer's own effort is per message as everywhere. Only with effort-choice-enabled for the owner.
    const keptEffort = target.ask && target.instanceId && await effortChoiceOnForBox(target.ownerId, target.instanceId)
      ? storedEffortFor(
        (await askChatEffort(target.workstreamId))?.effort,
        target.choice.backend === CODEX_CHAT_BACKEND ? CODEX_CHAT_PROVIDER_ID : 'claude-chat',
        target.choice.backend === CODEX_CHAT_BACKEND ? null : target.choice.backend ?? null,
        target.choice.model ?? null,
      )
      : null;
    // The composer reads `sendRefusal` (useSdkChat.ts): a sharee in a Self-hosted chat is refused on send (turnTarget),
    // so the live history says why too, rather than leaving them an enabled composer that ends in a 403.
    const sendRefusal = selfhostShareeRefusal(target.choice.backend === SELFHOST_BACKEND, target.isOwner, target.ask != null);
    // Whether this chat is goal-capable at all (the engine, the viewer's trust, the box's agent): the
    // composer's typed `/goal` guard reads it, so a `/goal` message never carries attachments into the
    // objective, whatever the Codex flag says (Devin, #2205).
    const goalsCapable = target.isOwner && !target.ask && !target.automationRun && target.trust.trusted
      && (target.engine === 'claude' || target.engine === 'codex')
      && target.agentCapabilities.includes(CHAT_GOALS_CAPABILITY);
    // Whether the composer may offer the goal editor here. A Codex chat only while Codex is on for this
    // viewer: codexTurn refuses every send to a chat already on Codex when it is off (codex-off), so the
    // editor's Save would never land (Devin, #2773). Read with the same box as the send, so the two agree.
    const goalEditing = goalsCapable
      && (target.engine === 'claude' || await chatCodexOn(ldUser, target.ldBox));
    const own = {
      chatKey: target.chatKey, workstream: target.workstream, sendsLive, ...(codexSteer && { codexSteer }), imageInput, ...(codexImageInput && { codexImageInput }), ...(askCodex && { askCodex }), ...(askVercel && { askVercel }), pdfInput, effortInput,
      ...(automationVercel && { automationVercel }),
      ...(goalsCapable ? { goalControls: true, goalEditing } : {}),
      // The chat's queued bubbles can be edited and deleted here (chat-queue-edit-v1): an agent without
      // it answers false, and the buttons stay hidden until its box updates.
      ...(target.agentCapabilities.includes(CHAT_QUEUE_EDIT_CAPABILITY) ? { queueEdit: true } : {}),
      ...chatFileInput(filesOn, target.agentCapabilities, target.ask != null),
      ...await liveContinuation(userId, await heldP, sendRefusal),
      stopsTurn: target.engine !== 'codex' && chatStopsTurn(target.agentCapabilities), ...(contextActions ? { contextActions, ...(Object.keys(contextRefusals).length ? { contextRefusals } : {}) } : {}), trust: target.trust, canTrust: target.isOwner && !target.ask,
      model: await modelP,
      ...(shown.choice.backend ? { backend: shown.choice.backend } : {}),
      // Only a default (shownTarget), so the composer sends a pick of that same model, which pins it (Devin, #2308).
      ...(shown !== target ? { modelDefaulted: true as const } : {}),
      ...(terminalHolds !== undefined ? { terminalHolds } : {}),
      // The review chat's No prompts switch, the owner's: part of this half, so turning it on or off changes the token.
      ...(await reviewBypassView(target, ldUser)),
      ...(approvalsOn ? { reviewApprovalsOn: true as const } : {}),
      ...(keptEffort ? { keptEffort } : {}),
      ...(handoff ? { handoff, handoffModes: chatHandoffModes(target.agentCapabilities, target.engine, target.choice.backend) } : {}),
      // Hand off with Restart: the composer's notes and the header's link, in this half so a handoff changes the token.
      // `continues`, not `handoffFrom`: that name is the box's, for the handoff itself (agent/chat-handoff.js). Never to a
      // chat member: the sessions it links are the owner's others, which a member's grant doesn't reach (Devin, #2669).
      // Who may answer the chat's approvals: anyone but the owner learns whether they answer or watch.
      ...(target.isOwner ? {} : { approvalsYou: target.chatMember?.canApprove ? 'answer' as const : 'watch' as const }),
      ...(target.handoffFrom && !target.chatMember ? { continues: target.handoffFrom } : {}),
      ...(target.continuedIn && !target.chatMember ? { continuedIn: target.continuedIn } : {}),
    };
    // The viewer is part of the token, though not of the body: a held message's `mine` is theirs, so two viewers' answers are not interchangeable.
    const ownVersion = chatHistoryOwnVersion({ viewer: userId, ...own });
    // The box's half, when this reply still has the half the browser holds. An
    // agent from before the capability builds the reply whole, as it always has.
    const versioned = target.agentCapabilities.includes(CHAT_HISTORY_VERSION_CAPABILITY);
    const sinceVersion = versioned ? chatHistorySince(ifNoneMatch, ownVersion) : undefined;
    // A refetch with the browser's cursor (useSdkChat.ts) asks for a delta: only
    // what the box appended since, or a whole read if the cursor no longer matches.
    const cursor = typeof query.cursor === 'string' && query.cursor ? query.cursor : undefined;
    const ask = (since?: string) => sendForProject(target.host, 'chat-history', {
      chatKey: target.chatKey, cwd: target.cwd, requireCheckout: target.requireCheckout,
      resumeQueue: !cliRead && probe !== engine, ...(probe ? { paneProbe: probe } : {}),
      ...(cursor ? { after: cursor } : {}),
      ...(since !== undefined ? { sinceVersion: since } : {}),
    }, 15_000) as Promise<Record<string, unknown>>;
    let answer = await ask(sinceVersion);
    // Only the version this request quoted back can certify that nothing changed
    // (services/chatHistoryVersion.ts): a box that says `notModified` without
    // being asked about that version has answered with no transcript, so making
    // it a 304 would pin the caller to the reply its own half no longer means
    // (trust, held messages). Ask it again, whole, before believing the flag.
    if (answer.notModified === true && (sinceVersion === undefined || answer.version !== sinceVersion)) {
      answer = await ask();
      // Still nothing? The box is answering a whole request with no
      // transcript, which is not a reply that can be sent.
      if (answer.notModified === true) {
        return { status: 502, body: { error: 'The chat box answered a whole request with no transcript', code: 'box-not-modified' } };
      }
    }
    const { version: reported, notModified, ...data } = answer;
    // The box's half is only this route's to quote when the box was asked about
    // it: one from a box that was not is nobody's ETag.
    const boxVersion = versioned && typeof reported === 'string' ? reported : undefined;
    // No turn runs on the box, so a status still stuck `working` (a reconnect
    // around turn-end, an agent that died mid-turn) is stale: settle it.
    if (!cliRead && data.running === false) reconcileChatStatus(target.sessionName, target.instanceId);
    // A chat the desktop's thread holds may have just taken its session from the thread (services/chatHolder.ts).
    if (!cliRead && data.t3 && isChatSessionId(data.sessionId)) {
      void saveChatSession(projectId, target.workstreamId, data.sessionId, historyAskedAt).catch(err => {
        console.error('[CHAT] session id not saved:', err instanceof Error ? err.message : String(err));
      });
    }
    const etag = boxVersion !== undefined ? chatHistoryEtag(ownVersion, boxVersion) : undefined;
    // The box read nothing: what the browser holds is this reply, so send none of it back.
    if (boxVersion !== undefined && notModified === true) return { status: 304, body: null, etag };
    // An agent from before the check reports nothing: its checkout counts as there.
    return {
      status: 200,
      etag,
      // `own` is the half this route owns, built above for the token; the body is it plus the box's half.
      // The box says whether the chat's last turn ran the review tier or No prompts (its tier file): not part of
      // `own`, which is built before the box answers.
      body: { checkoutReady: true, ...(target.chatMember ? withoutHandoffRecords(data) : data), ...own, ...(approvalsOn && (data as { approvals?: unknown }).approvals === true ? { reviewApprovals: true } : {}) },
    };
  } catch (err) {
    // The box went away during the request.
    if (/not connected/i.test(err instanceof Error ? err.message : String(err))) {
      const stored = await withReviewView(await storedHistoryFor(userId, projectId, query.workstream, false, rows, ldUser), target, ldUser);
      if (stored) return withFileInput(stored, chatFileInput(filesOn, target.agentCapabilities, target.ask != null))!;
    }
    return rpcError(err);
  }
}

/**
 * GET …/chat/status: whether the chat's turn is running, and nothing else.
 * The simple UI's stale-turn check asks this while a running chat has sent no
 * frame for a while (frontend/src/pages/chat/useSdkChat.ts), to settle a
 * turn-end it missed; the full history it used to ask for made the box read
 * and parse the whole transcript every 15 s. A box without chat-status-v1
 * answers the full history instead, so an older agent costs what it did.
 */
export async function chatStatusFor(userId: string, projectId: string, query: Request['query'], ldUser?: FlagUser): Promise<Result> {
  // Read once, as chatHistoryFor does: the target and the history an older box
  // falls back to take the same rows.
  const rows = await chatRowsFor(userId, projectId, MEMBERS);
  if (isResult(rows)) return rows;
  const target = await chatTarget(userId, projectId, query.workstream, rows);
  if (!isResult(target) && target.agentCapabilities.includes(CHAT_STATUS_CAPABILITY)) {
    try {
      const answer = await sendForProject(target.host, 'chat-status', { chatKey: target.chatKey }, 10_000) as { running?: unknown };
      const running = answer.running === true;
      // No turn runs, so a status still stuck `working` (a reconnect around
      // turn-end, an agent that died mid-turn) is stale: settle it, as a
      // history read does.
      if (!running) reconcileChatStatus(target.sessionName, target.instanceId);
      return { status: 200, body: { running } };
    } catch {
      // An agent that does not know the RPC, or a dropped answer: the history
      // answers, and asking again next interval is what the check does anyway.
    }
  }
  // Whether this viewer may attach files the box keeps (services/chatFiles.ts).
  const filesOn = ldUser ? await boolVariation(CHAT_FILE_ATTACHMENTS_FLAG, ldUser, false) : false;
  const history = await chatHistoryForTarget(target, rows, filesOn, userId, projectId, query);
  if (history.status !== 200) return history;
  return { status: 200, body: { running: (history.body as { running?: unknown } | null)?.running === true } };
}

/**
 * What the review chat's permission control shows: offered to the owner of a
 * PR's review chat with review-chat-approvals-enabled on and a runner that can, with whether it's on. Nothing
 * otherwise: the control isn't there.
 */
async function reviewBypassView(target: ChatTarget, ldUser?: FlagUser): Promise<{ reviewBypass?: { on: boolean } }> {
  if (!target.isOwner || target.ask || !ldUser || !target.agentCapabilities.includes(CHAT_REVIEW_BYPASS_CAPABILITY)) return {};
  if (!await boolVariation(CHAT_APPROVALS_FLAG, ldUser, false)) return {};
  const state = await reviewBypassState(target).catch(() => null);
  if (!state) return {};
  // Wherever a choice is still on file the switch shows, on, so the owner can always turn it off: a session kept
  // read-only, or on pi, runs none of it meanwhile, but it would stand again once that changed (Bugbot, #1925).
  if (state.at) return { reviewBypass: { on: true } };
  // Otherwise offered for a PR's review chat that can run it.
  return state.pr && reviewBypassEngine(target) ? { reviewBypass: { on: false } } : {};
}

/**
 * Whether a history reply may say reviewApprovals at all: the owner or a chat member (whose turns ask as the owner's,
 * sendsApprovals), not an ask's chat, a chat-approvals-v1 runner, the flag on for the owner (Bugbot, #2681).
 */
async function reviewApprovalsOn(target: ChatTarget, ldUser: FlagUser | undefined): Promise<boolean> {
  if ((!target.isOwner && !target.chatMember) || target.ask || !ldUser || !target.agentCapabilities.includes(CHAT_APPROVALS_CAPABILITY)) return false;
  // A member's turns run the tier only where it asks a person (sendsApprovals): on Cursor theirs stay read-only, so
  // their view keeps the read-only note, whatever the owner's own turns ran (Bugbot, #2681).
  if (!target.isOwner && !MEMBER_ASKING_ENGINES.has(target.engine ?? '')) return false;
  const flagFor = target.isOwner ? ldUser : await chatOwnerLd(target.host.userId);
  return flagFor ? boolVariation(CHAT_APPROVALS_FLAG, flagFor, false) : false;
}

/**
 * A history read from the store while the box is away (no target to read its capabilities from): for the owner with
 * the flag on, the tier the backend last saw a relayed turn-start say (lastTurnRanReviewTier), so a parked review
 * chat doesn't show the trust note its turns don't run under (Bugbot, #1927). Only a box with the tier relays one
 * that says it. Not an ask's chat.
 */
export async function withAwayReviewView(stored: Result, rows: ChatRows, projectId: string, workstreamRaw: unknown, ldUser: FlagUser | undefined): Promise<Result> {
  if (stored.status !== 200 || !ldUser) return stored;
  const workstream = typeof workstreamRaw === 'string' && workstreamRaw ? workstreamRaw : 'main';
  let isOwner = false;
  let member = false;
  try {
    const access = rows.access('agent', workstream);
    isOwner = access.isOwner;
    member = access.chatMember != null;
  } catch { return stored; }
  const workflow = rows.project?.workflows.find(w => w.workstream.name === workstream);
  const ask = workflow?.workstream.askThread;
  if ((!isOwner && !member) || ask) return stored;
  // As reviewApprovalsOn: a member's turns on Cursor stay read-only (Bugbot, #2681).
  if (!isOwner && !MEMBER_ASKING_ENGINES.has((workflow && chatEngineOf(workflow.provider)) ?? '')) return stored;
  // A chat member's turns ask as the owner's (sendsApprovals): the owner's flag says (Bugbot, #2681).
  const flagFor = isOwner ? ldUser : rows.project?.userId ? await chatOwnerLd(rows.project.userId) : null;
  if (!flagFor || !await boolVariation(CHAT_APPROVALS_FLAG, flagFor, false)) return stored;
  const ran = lastTurnRanReviewTier(projectId, workstream);
  return { ...stored, body: { ...(stored.body as Record<string, unknown>), reviewApprovalsOn: true, ...(ran ? { reviewApprovals: true } : {}) } };
}

/** A history read from the store (the box away, or still coming back) with the switch and what the box last said of the chat's tier. */
async function withReviewView(stored: Result | null, target: ChatTarget, ldUser: FlagUser | undefined): Promise<Result | null> {
  if (!stored || stored.status !== 200) return stored;
  const on = await reviewApprovalsOn(target, ldUser);
  const view = { ...(await reviewBypassView(target, ldUser)), ...(on ? { reviewApprovalsOn: true as const } : {}), ...(on && lastTurnRanReviewTier(target.projectId, target.workstream) ? { reviewApprovals: true as const } : {}) };
  return Object.keys(view).length ? { ...stored, body: { ...(stored.body as Record<string, unknown>), ...view } } : stored;
}

const CLAIM_REFUSALS: Record<string, string> = {
  'chat-running': 'termag web is running a turn in this chat; send again when it ends',
  'terminal-holds': "This session is open in Lab; return it to the chat first",
  't3-busy': "The desktop app's server is busy with this thread; try again in a moment",
  't3-unknown': "The box's desktop server doesn't know this thread",
  forked: 'This thread is a copy of the chat, so it continues on its own session',
  't3-unsupported': 'This box needs a newer desktop server',
  't3-offline': "The box's desktop server isn't running",
};

/**
 * The desktop app's thread takes a chat's Claude session:
 * POST /api/cli/v1/projects/:id/chat/claim. Only its
 * owner continues a chat, and never an ask's, whose session lives in the
 * thread's clone. The box decides on the runner's send chain (agent/chat-runner.js
 * claimT3), under the pane's lock so it can't race Open in full UI; a claim it
 * takes is recorded as of when it was asked (services/chatHolder.ts).
 */
export async function claimChatFor(userId: string, projectId: string, body: unknown): Promise<Result> {
  const { workstream, threadId } = (body && typeof body === 'object' ? body : {}) as { workstream?: unknown; threadId?: unknown };
  if (!isT3ThreadId(threadId)) return { status: 400, body: { error: 'threadId is required', code: 'invalid_request' } };
  const target = await chatTarget(userId, projectId, workstream);
  if (isResult(target)) return target;
  if (!target.isOwner) return { status: 403, body: { error: "Only the project's owner can continue this chat", code: 'not-owner' } };
  if (target.ask) return { status: 409, body: { error: "An ask's chat runs in its thread's clone, so the desktop app can't take it over", code: 'ask-chat' } };
  if (!target.agentCapabilities.includes(CHAT_T3_HOLD_CAPABILITY)) return { status: 409, body: { error: CLAIM_REFUSALS['t3-unsupported'], code: 't3-unsupported' } };
  // When the box is asked, inside the lock: a notice recorded while this waited for it is older than the box's answer.
  let askedAt = new Date();
  let answer: { claimed?: unknown; sessionId?: unknown; reason?: unknown };
  try {
    answer = await withPaneLock(paneLockKey(target.instanceId, target.paneSession), () => {
      askedAt = new Date();
      return sendForProject(target.host, 'chat-t3-claim', { chatKey: target.chatKey, threadId, workstream: target.workstream }, 40_000);
    }) as typeof answer;
  } catch (err) {
    return rpcError(err);
  }
  if (answer?.claimed !== true) {
    const code = typeof answer?.reason === 'string' && CLAIM_REFUSALS[answer.reason] ? answer.reason : 't3-offline';
    return { status: 409, body: { error: CLAIM_REFUSALS[code], code } };
  }
  const sessionId = isChatSessionId(answer.sessionId) ? answer.sessionId : null;
  await saveChatHolder(projectId, target.workstreamId, { holder: 't3', threadId, sessionId }, askedAt);
  return { status: 200, body: { holder: 't3', threadId, sessionId } };
}

/** The chat's continuation facts for this viewer, or null for a chat it doesn't apply to. */
async function continuationTarget(userId: string, projectId: string, workstreamRaw: unknown, rows?: ChatRows, opts: ChatAccessOpts = {}): Promise<{ facts: ContinuationFacts; workstreamId: string; workstream: string; selfhost: boolean; backend: string | null; ownerId: string; member?: ChatMemberGrant; box: { id: string; name: string } | null } | null> {
  const workstream = typeof workstreamRaw === 'string' && workstreamRaw ? workstreamRaw : 'main';
  let isOwner: boolean;
  let member: ChatMemberGrant | undefined;
  try {
    const access = (rows ? rows.access : await chatAccessFor(userId, projectId, opts))('agent', workstream);
    isOwner = access.isOwner;
    member = access.chatMember;
  } catch {
    return null;
  }
  try {
    const project = rows ? rows.project : await prisma.project.findUnique({ where: { id: projectId }, select: CHAT_PROJECT_SELECT });
    if (!project?.userId || !Array.isArray(project.workflows)) return null;
    const workflow = chatWorkflowFor(project.workflows, workstream, member);
    if (!workflow || !isChatRunnerProvider(workflow.provider)) return null;
    const ws = workflow.workstream;
    const backend = workflow.provider === CODEX_CHAT_PROVIDER_ID ? CODEX_CHAT_BACKEND : workflow.backend;
    return {
      facts: await continuationFacts(projectId, ws.id, ws.name, isOwner, ws.askThread != null, project, backend === SELFHOST_BACKEND, member),
      workstreamId: ws.id, workstream: ws.name,
      selfhost: workflow.backend === SELFHOST_BACKEND, backend, ownerId: project.userId, ...(member ? { member } : {}),
      box: project.instance ? { id: project.instance.id, name: project.instance.name } : null,
    };
  } catch (err) {
    console.error('[RESUME] %s: continuation not read: %s', projectId, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** What the view shows about a continue or a box start: the phase, the held messages, why this viewer can't send. Null when none of it applies. */
async function continuationBody(facts: ContinuationFacts, workstreamId: string, viewerId: string, ldUser?: FlagUser): Promise<Record<string, unknown> | null> {
  let sendRefusal = continuationRefusal(facts);
  // An ask's chat, or another workstream, gets none of the rest; a sharee refused a Self-hosted send still gets why,
  // wherever they read it, so their composer says it rather than leaving them to a 403.
  if (facts.excluded && !facts.parkHold && !sendRefusal) return null;
  const phase = continuationPhase(facts);
  // Refused ones too (hasHeld counts only those still waiting): their sender takes them back, others see why.
  const held = await heldView(await heldFor(workstreamId), viewerId);
  // A member's send woke the box.
  const wake = phase ? await latestMemberWake(workstreamId).catch(() => null) : null;
  // `takesSends`: a send here is taken (held, and the box started or continued) though the box is not
  // there, so the view sends what it queued before this history came rather than waiting for the box to
  // answer. Only when holdIfContinuing would take it: a ready box whose agent is just offline sends the
  // usual way, which fails until it is back, so the queue waits for the box there.
  const plan = sendPlanFor(facts).kind;
  const takesPlan = plan === 'continue' || plan === 'start-box' || plan === 'hold';
  // A Self-hosted send is also refused on its entitlement before it is held (holdIfContinuing): say it here and
  // take no queue, or the view sends its queue with holdIfContinuing and that 403/503 drops the text instead of
  // holding it (withWaiting says the same for a chat that isn't up yet).
  if (!sendRefusal && facts.selfhost && takesPlan) {
    if (!selfhostConfig()) sendRefusal = { code: 'selfhost-unavailable', reason: 'Termag Self-hosted is unavailable.' };
    else if (!ldUser || !(await selfhostAllowed(ldUser))) {
      sendRefusal = { code: 'selfhost-off', reason: 'Your Termag account does not have Self-hosted access.' };
    }
  }
  const takesSends = takesPlan && !sendRefusal;
  return {
    ...(phase ? { phase } : {}), ...(held.length ? { held } : {}), ...(sendRefusal ? { sendRefusal } : {}), ...(takesSends ? { takesSends } : {}),
    ...(wake ? { wake } : {}),
  };
}

/**
 * Held messages as a chat's view shows them, in every tab: whether this viewer
 * sent each (a refused one goes back to its sender's composer: chatHeldTakeFor),
 * who sent it (`from`, for a chat with people in it),
 * and its images' types, fetched one by one (chatHeldImageFor).
 */
async function heldView(held: HeldListing[], viewerId: string) {
  if (!held.length) return [];
  const ids = [...new Set(held.map(m => m.senderId))];
  const names = new Map<string, string>();
  try {
    for (const u of await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, unixUsername: true } })) names.set(u.id, u.displayName || u.unixUsername);
  } catch (err) {
    console.error('[CHAT] held senders not read: %s', err instanceof Error ? err.message : String(err));
  }
  return held.map(m => ({
    id: m.id, text: m.text, error: m.error, mine: m.senderId === viewerId,
    from: { userId: m.senderId, name: names.get(m.senderId) ?? 'Someone' },
    ...(m.imageTypes?.length ? { images: m.imageTypes.map(mediaType => ({ mediaType })) } : {}),
  }));
}

/**
 * A chat that isn't up yet (its setup, its box's agent, its checkout: waitsForChat) answers its history with why, and
 * with what waits for it: the messages held for it, in every tab, and `takesSends`, so the view sends what it queued
 * with holdUntilReady rather than keeping it in this browser until the box answers. Never an ask's chat.
 */
async function withWaiting(r: Result, c: Awaited<ReturnType<typeof continuationTarget>>, viewerId: string, ldUser?: FlagUser): Promise<Result> {
  if (!c || c.facts.ask || !waitsForChat(r)) return r;
  // Refused ones too: a message held before the chat failed (its setup, its box) is listed with why, so its sender sees
  // "not sent" and takes it back (chatHeldTakeFor) even after leaving the page. Such a chat takes no new send.
  const held = await heldView(await heldFor(c.workstreamId).catch(() => []), viewerId);
  // A sharee in a Self-hosted chat is refused on send wherever they read the history (continuationBody says so
  // for a chat that is up): this path must say it too, or their composer stays enabled on a chat that isn't up yet.
  let sendRefusal = continuationRefusal(c.facts);
  // A Self-hosted send is also refused on its entitlement before it is held (holdIfContinuing, holdUntilReady): say it
  // here too, or the view sends its queue with holdUntilReady and that 403/503 drops the text instead of holding it.
  if (!sendRefusal && c.selfhost) {
    if (!selfhostConfig()) sendRefusal = { code: 'selfhost-unavailable', reason: 'Termag Self-hosted is unavailable.' };
    else if (!ldUser || !(await selfhostAllowed(ldUser))) {
      sendRefusal = { code: 'selfhost-off', reason: 'Your Termag account does not have Self-hosted access.' };
    }
  }
  // As continuationBody derives it from sendPlanFor ('refuse' is not a send this chat takes): a refused send must not be
  // queued here and dropped on its 403, so a chat that refuses this viewer's send takes none.
  const takesSends = !neverUp(c.facts) && !sendRefusal;
  // As continuationBody says it, for a chat with nothing stored yet (an empty worktree chat a member sent to): who
  // woke the box while it is still coming back (Devin, #2683): not once it has stopped again with nothing held.
  const wake = wakeStillShown(c.facts) ? await latestMemberWake(c.workstreamId).catch(() => null) : null;
  if (!takesSends && !held.length && !sendRefusal && !wake) return r;
  return {
    status: r.status,
    body: {
      ...(r.body as Record<string, unknown>),
      continuation: {
        ...(takesSends ? { takesSends } : {}), ...(held.length ? { held } : {}), ...(sendRefusal ? { sendRefusal } : {}),
        ...(wake ? { wake } : {}),
      },
    },
  };
}

/** A live chat's held messages that are still going in, and why this viewer can't send (a sharee in a Self-hosted chat). */
async function liveContinuation(viewerId: string, heldMessages: HeldListing[], sendRefusal: { code: string; reason: string } | null): Promise<Record<string, unknown>> {
  const held = await heldView(heldMessages, viewerId);
  if (!held.length && !sendRefusal) return {};
  return { continuation: { ...(sendRefusal ? { sendRefusal } : {}), ...(held.length ? { held } : {}) } };
}

/**
 * A send to a chat whose box was terminated (continue on a new box) or is
 * stopped (start it), or that is still coming up or holds earlier messages:
 * the message is held and goes in once the chat can take it. Null for a send
 * that goes the usual way. Owner only, where a box would start.
 */
async function holdIfContinuing(userId: string, projectId: string, body: Record<string, unknown>, images: ReadonlyArray<{ mediaType: string; data: string; name?: string }>, opts: { noContinue?: boolean; selfhostAuthorized?: boolean; ldUser?: FlagUser; queue?: boolean } = {}): Promise<Result | null> {
  // continuationTarget checks the caller's access and moves nothing: one who can't read the chat goes the usual
  // way, to its access refusal, so a project's kind is never told to them (review 4499133211).
  const c = await continuationTarget(userId, projectId, body.workstream, undefined, MEMBERS);
  if (!c) return null;
  // Before anything moves the chat or starts a box: a space orchestrator's chat is refused here, as on every chat path.
  const kind = await prisma.project.findUnique({ where: { id: projectId }, select: { kind: true, instance: { select: { id: true, name: true, kind: true } } } });
  const orchestrator = orchestratorChatRefusal(kind?.kind);
  if (orchestrator) return orchestrator;
  const selfhost = picksSelfhost(c.selfhost, body);
  // GLM takes text only: an image is refused here, before the chat moves or its box starts and the message is held.
  if (selfhost && images.length) return SELFHOST_IMAGES_REFUSED;
  // A live automation run's conversation takes a message only from a sender it may be held for
  // (services/automations/chatGate.ts), checked before a message held earlier would hold this one too, for the sender
  // and the run's box as the send's own check reads it (Devin, #2296).
  if (projectKindTraits(kind?.kind).isAutomation && isRunName(c.workstream)) {
    const run = await runChatRefusalFor(projectId, c.workstreamId, c.workstream, { ldUser: opts.ldUser, ldBox: kind?.instance ?? null });
    if (run === 'run_live' || run === 'run_starting') return { status: 409, body: { error: RUN_CHAT_REFUSAL_TEXT[run], code: run } };
  }
  // Check whether the chat can take a PR follow update before starting a box or holding the message. This comes
  // before the Self-hosted browser gate: an update is nobody's watched turn, so the gate's "send from the signed-in
  // chat" would end the follow instead of saying why (followUpdateRefusal, as Codex's).
  if (opts.noContinue) {
    const refusal = followUpdateRefusal(c.backend);
    if (refusal) return refusal;
  }
  if (selfhost && !opts.selfhostAuthorized) return SELFHOST_BROWSER_REQUIRED;
  const plan = sendPlanFor(c.facts);
  if (plan.kind === 'normal') return null;
  if (plan.kind === 'refuse') return { status: plan.status, body: { error: plan.reason, code: plan.code } };
  // A send nobody made by hand (a session follow's update) never continues a chat onto a new box: decided here,
  // on the facts of this send, not on whatever the caller read before it (review, #2035).
  if (plan.kind === 'continue' && opts.noContinue) return { status: 409, body: { error: "This chat's box is gone; an update never moves it to a new box", code: 'box-gone' } };
  // A held or continued Self-hosted send starts or moves the box before its turn's target is read (turnTarget): refuse
  // it on the entitlement that target would, so a send that cannot run never wakes or moves the box to fail on delivery.
  // The engine capability is only known at delivery (a stopped box refreshes it when started), so it stays in turnTarget.
  if (selfhost) {
    if (!selfhostConfig()) return { status: 503, body: { error: 'Termag Self-hosted is unavailable.', code: 'selfhost-unavailable' } };
    if (!opts.ldUser || !(await selfhostAllowed(opts.ldUser))) {
      return { status: 403, body: { error: 'Your Termag account does not have Self-hosted access.', code: 'selfhost-off' } };
    }
  }
  const fireworks = await fireworksHoldRefusal(c, body, plan.kind === 'continue');
  if (fireworks) return fireworks;
  // Held with the message (#971); the box's runner checks them at delivery.
  let memberWoke = false;
  if (plan.kind === 'continue' || plan.kind === 'start-box') {
    // A member's send starts the box as its owner, whose box it is (sendPlanFor never continues a member's chat).
    const owner = await prisma.user.findUnique({ where: { id: c.member ? c.ownerId : userId } }) as Express.User | null;
    if (!owner) return { status: 404, body: { error: 'Chat not found' } };
    if (plan.kind === 'continue') {
      const r = await continueOnNewBoxFor(owner, projectId, c.workstream);
      // Another send (a second tab, a double Enter) is already continuing it: this one joins.
      if (r.status !== 202 && (r.body as { code?: unknown } | null)?.code !== 'continuing') return r;
    } else {
      const { powerOwnedBox } = await import('./instances');
      const r = await powerOwnedBox(owner, plan.boxId, 'start');
      // A 409 only as "already on its way up": a suspended owner's, a quarantine's or a resize's leaves it parked.
      // A member never hears why: the owner's suspension, an admin's quarantine or EC2's own error text is the owner's
      // to see, so theirs says only that it didn't start (the Security Agent, #2683).
      if (!await startTaken(r, plan.boxId)) {
        return c.member
          ? { status: 409, body: { error: `${c.facts.ownerName}'s box didn't start. Ask ${c.facts.ownerName} to start it.`, code: 'box-start-refused' } }
          : r;
      }
      memberWoke = c.member != null && r.status < 400;
    }
  }
  const phase = plan.kind === 'continue' ? 'starting-box' : plan.kind === 'start-box' ? 'starting' : continuationPhase(c.facts);
  // A member's send that woke the box: the owner hears (services/chatMemberWake.ts).
  const box = c.box;
  if (c.member && box && memberWoke) {
    await noteMemberWake({ instanceId: box.id, boxName: box.name, projectId, workstreamId: c.workstreamId, workstream: c.workstream, ownerId: c.ownerId, userId });
  }
  return holdSend(userId, projectId, c.workstreamId, body, images, { boxStarted: plan.kind === 'start-box', phase, selfhostAuthorized: selfhost, queue: opts.queue });
}

/**
 * Whether a start was taken: started, or refused 409 because the box is already on its way up. Other 409s (a
 * suspended owner, a quarantined box, a resize, a stop under way) leave it parked, so the send isn't told it's
 * starting and held delivery tries again (Bugbot, #2683).
 */
async function startTaken(r: Result, boxId: string): Promise<boolean> {
  if (r.status < 400) return true;
  if (r.status !== 409) return false;
  const now = await prisma.instance.findUnique({ where: { id: boxId }, select: { status: true } });
  return now?.status === 'starting' || now?.status === 'pending' || now?.status === 'ready';
}

/** Hold a send for its chat (chatHeld.ts) and start its delivery: the 202 a held send answers, or why it can't wait. */
async function holdSend(
  userId: string, projectId: string, workstreamId: string, body: Record<string, unknown>,
  images: ReadonlyArray<{ mediaType: string; data: string; name?: string }>,
  o: { boxStarted?: boolean; phase?: string | null; selfhostAuthorized?: boolean; queue?: boolean; onHeld?: (heldId: string) => Promise<void> } = {},
): Promise<Result> {
  const held = await holdMessage({ projectId, workstreamId, senderId: userId }, {
    text: body.text as string,
    model: typeof body.model === 'string' ? body.model : o.selfhostAuthorized ? SELFHOST_MODEL : null,
    backend: typeof body.backend === 'string' ? body.backend : o.selfhostAuthorized ? SELFHOST_BACKEND : null,
    effort: typeof body.effort === 'string' ? body.effort : null,
    // A PDF keeps its name (Devin on #1976): delivery hands it on, so Claude sees the document as named.
    ...(images.length ? { images: images.map(i => ({ mediaType: i.mediaType, data: i.data, ...(i.name ? { name: i.name } : {}) })) } : {}),
    // The same send again (its answer was lost) is the row already held, not a second message.
    sendId: chatSendId(body.sendId),
    selfhostAuthorized: o.selfhostAuthorized,
    // One sent to wait for a turn of its own is delivered that way (deliverHeldMessage), never into one an earlier
    // held message started (Devin, #2808).
    queue: o.queue === true || body.delivery === 'queue',
  }, { boxStarted: o.boxStarted === true });
  if (!held) {
    return { status: 429, body: images.length
      ? { error: 'Too many images are waiting for this chat to come back up: send the text now, and the images once it is', code: 'held-full' }
      : { error: 'Too many messages are waiting for this chat to come back up', code: 'held-full' } };
  }
  kickHeldDelivery(workstreamId);
  // Not for the same send again: it was told of when first held.
  if (o.onHeld && !held.duplicate) await o.onHeld(held.id);
  return { status: 202, body: { queued: true, held: true, position: held.position, ...(held.duplicate ? { duplicate: true } : {}), ...(o.phase ? { phase: o.phase } : {}) } };
}

/**
 * What a chat that isn't up yet answers, which a send asking to wait for it
 * (holdUntilReady) waits through: its project still being set up, its box's
 * agent not connected yet, its checkout not there yet. Anything else (no
 * access, no box, a refused message) is answered as it is.
 */
const WAITS_FOR_CODES = new Set(['setup', 'offline', 'checkout-pending']);

/**
 * Why a chat will never come up for a message waiting on it, or null: its project's setup failed, or its box failed
 * to launch or is quarantined (gotcha box-quarantine-held-by-status). A failed box a chat is continuing from is the
 * continue's to settle (sendPlanFor), so the caller leaves that one be.
 */
export function neverUpReason(setupStatus: string | null | undefined, setupError: string | null | undefined, boxStatus: string | null | undefined): string | null {
  if (boxStatus === 'quarantined') return "This chat's box is quarantined, so it can't take messages";
  if (boxStatus === 'failed') return "This chat's box failed to launch. Start a new session to try again";
  if (setupStatus === 'failed') return `This project's setup failed${setupError ? `: ${setupError.slice(0, 200)}` : ''}. Start a new session to try again`;
  return null;
}

/** A chat that will never come up, by its facts (neverUpReason). */
const neverUp = (f: ContinuationFacts) => neverUpReason(f.setupFailed ? 'failed' : null, null, f.box?.status) != null;

/** Whether a send's answer is one a send asking to wait (holdUntilReady) is held through instead. */
export function waitsForChat(r: Result): boolean {
  const code = (r.body as { code?: unknown } | null)?.code;
  return typeof code === 'string' && WAITS_FOR_CODES.has(code);
}

/**
 * A send that asks to wait for its chat (body.holdUntilReady: New session's
 * first message) and finds it not up yet: held on the orchestrator
 * (chatHeld.ts) and sent once the box and checkout are ready, whoever is still
 * looking, so leaving the page, closing the tab or switching sessions loses
 * nothing. Never an ask's chat (its turns are the asker's, askChatSendRefusal);
 * null leaves the send to be answered as it was.
 */
async function holdUntilReady(userId: string, projectId: string, body: Record<string, unknown>, images: ReadonlyArray<{ mediaType: string; data: string; name?: string }>, selfhostAuthorized?: boolean, ldUser?: FlagUser): Promise<Result | null> {
  const c = await continuationTarget(userId, projectId, body.workstream, undefined, MEMBERS);
  if (!c || c.facts.ask) return null;
  // One that will never come up is answered as it is: a failed setup's 'setup', a failed box's 'offline'.
  if (neverUp(c.facts)) return null;
  const selfhost = picksSelfhost(c.selfhost, body);
  // GLM takes text only: an image is refused before the message is held for the chat to come up.
  if (selfhost && images.length) return SELFHOST_IMAGES_REFUSED;
  if (selfhost && !selfhostAuthorized) return SELFHOST_BROWSER_REQUIRED;
  // A held Self-hosted send's box comes up before its turn's target is read (turnTarget): refuse it on the entitlement
  // that target would, as holdIfContinuing does, so it never wakes the box to fail on delivery.
  if (selfhost) {
    if (!selfhostConfig()) return { status: 503, body: { error: 'Termag Self-hosted is unavailable.', code: 'selfhost-unavailable' } };
    if (!ldUser || !(await selfhostAllowed(ldUser))) {
      return { status: 403, body: { error: 'Your Termag account does not have Self-hosted access.', code: 'selfhost-off' } };
    }
  }
  const fireworks = await fireworksHoldRefusal(c, body);
  if (fireworks) return fireworks;
  return holdSend(userId, projectId, c.workstreamId, body, images, { selfhostAuthorized: selfhost });
}

/** The chat (agent workstream) a held message's route names, once the caller may read it; else the refusal. */
async function heldChatFor(userId: string, projectId: string, workstreamRaw: unknown): Promise<{ workstreamId: string } | Result> {
  const workstream = typeof workstreamRaw === 'string' && workstreamRaw ? workstreamRaw : 'main';
  let member: ChatMemberGrant | undefined;
  try {
    member = (await chatSessionAccess(userId, projectId))('agent', workstream).chatMember;
  } catch (err) {
    if (err instanceof SessionAccessError) return { status: err.status, body: { error: err.message } };
    throw err;
  }
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { workflows: { where: { type: 'agent' }, select: { workstream: { select: { id: true, name: true } } } } },
  });
  const ws = project?.workflows.find(w => w.workstream.name === workstream && (!member || w.workstream.id === member.workstreamId))?.workstream;
  return ws ? { workstreamId: ws.id } : { status: 404, body: { error: 'Chat not found' } };
}

/** One image of a held message, for whoever can read the chat: every tab shows it while it waits. */
export async function chatHeldImageFor(userId: string, projectId: string, query: Request['query'], heldId: string, nRaw: string): Promise<Result | { status: 200; mediaType: string; data: Buffer }> {
  const chat = await heldChatFor(userId, projectId, query.workstream);
  if (isResult(chat)) return chat;
  const n = Number(nRaw);
  const image = Number.isSafeInteger(n) && n >= 0 ? await heldImage(heldId, chat.workstreamId, n) : null;
  return image ? { status: 200, mediaType: image.mediaType, data: image.data } : { status: 404, body: { error: 'Image not found' } };
}

/** A held message the box refused, back to its sender (text, images, why), once: the first of their tabs to ask gets it. */
export async function chatHeldTakeFor(userId: string, projectId: string, query: Request['query'], heldId: string): Promise<Result> {
  const chat = await heldChatFor(userId, projectId, query.workstream);
  if (isResult(chat)) return chat;
  const taken = await takeRefused(heldId, chat.workstreamId, userId);
  return taken ? { status: 200, body: taken } : { status: 404, body: { error: 'Not a refused message of yours', code: 'not-held' } };
}

// A send that finds the chat still coming up: given back, tried again.
// checkout-pending: a continue moves the project with setup pending, and the
// pane clone can run after setup reports ready, so a new box's first send can
// find no checkout yet. queue-full and chat-busy pass too.
const NOT_READY_CODES = new Set(['setup', 'offline', 'restore-pending', 'no-box', 'terminal-holds', 'busy', 'checkout-pending', 'queue-full', 'chat-busy', 't3-busy', 'run_held']);

/**
 * Whether this sender is still a joined member of the chat, read again now (their row, the owner's flag), and not
 * suspended: requestPower checks only the box owner's suspension (Devin, #2683).
 */
async function memberMayWake(userId: string, projectId: string, workstream: string): Promise<boolean> {
  try {
    const who = await prisma.user.findUnique({ where: { id: userId }, select: { suspendedAt: true } });
    if (!who || who.suspendedAt) return false;
    return (await chatSessionAccess(userId, projectId))('agent', workstream).chatMember != null;
  } catch {
    return false;
  }
}

/**
 * The held message that may start this chat's parked box: the oldest not yet marked started whose sender is the
 * owner or still a joined, unsuspended member. Not only the oldest message (held delivery goes in order and stops at
 * the first that can't go), so one from someone who left or was removed never keeps a later sender's from starting
 * it (Devin, #2683). Delivery itself stays in order.
 */
async function heldWakerFor(m: HeldMessage, ownerId: string, workstream: string): Promise<{ id: string; senderId: string } | null> {
  // The oldest's own sender first, as before: the owner's message needs no read of the rest.
  if (m.senderId === ownerId || await memberMayWake(m.senderId, m.projectId, workstream)) return { id: m.id, senderId: m.senderId };
  const queued = await prisma.chatHeldMessage.findMany({
    where: { workstreamId: m.workstreamId, error: null, boxStartedAt: null },
    orderBy: { createdAt: 'asc' }, take: 50, select: { id: true, senderId: true },
  });
  const may = new Map<string, Promise<boolean>>([[ownerId, Promise.resolve(true)], [m.senderId, Promise.resolve(false)]]);
  for (const q of queued) {
    if (!may.has(q.senderId)) may.set(q.senderId, memberMayWake(q.senderId, m.projectId, workstream));
    if (await may.get(q.senderId)) return q;
  }
  return null;
}

/** Send a held message as its sender (chatHeld.ts delivery). */
export async function deliverHeldMessage(m: HeldMessage): Promise<DeliverOutcome> {
  const [sender, ws] = await Promise.all([
    prisma.user.findUnique({ where: { id: m.senderId }, select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } }),
    prisma.workstream.findUnique({ where: { id: m.workstreamId }, select: { name: true } }),
  ]);
  if (!sender || !ws) return { kind: 'refused', error: 'The chat or its sender is gone' };
  // Held for a live automation run's conversation: it waits for the run (chatGate.ts), checked here before anything
  // heavier, since the sweep tries every few seconds for as long as the run lasts. The minutes its end takes to be
  // written are the send's own check (run_held).
  // The rollout was decided when the message was held (holdSend, under automations-rework-enabled for its sender and
  // the surface it was sent from); the sweep has no surface to read the flag with again, so it never does (Devin, #2296).
  if (await runChatRefusalFor(m.projectId, m.workstreamId, ws.name) === 'run_live') return { kind: 'not-ready' };
  const project = await prisma.project.findUnique({ where: { id: m.projectId }, select: { userId: true, instanceId: true, setupStatus: true, setupError: true, instance: { select: { id: true, name: true, status: true, kind: true } } } });
  // Sent while its box was still stopping, or its start on send failed: once the box is down, start it, and mark
  // it only once a start was taken. Only for the owner's own message, or a joined chat member's, started as the owner:
  // starting the box is otherwise the owner's alone (powerRequestError, parkHoldPlan), so
  // a share's message waits until the owner starts it.
  const p = project as { userId?: string | null; setupStatus?: string | null; setupError?: string | null; instance?: { id: string; name: string; status: string; kind: string } | null } | null;
  const box = p?.instance;
  // A chat that will never come up (its project's setup failed, its box failed to launch or is quarantined) never
  // takes it: it goes back to its sender with why (takeRefused), rather than waiting for good.
  const never = neverUpReason(p?.setupStatus, p?.setupError, box?.status);
  if (never && !(box?.status === 'failed' && await prisma.chatResume.findFirst({ where: { workstreamId: m.workstreamId }, select: { id: true } }))) {
    return { kind: 'refused', error: never };
  }
  // Its box was just claimed and is updating (claimUpdateGate.ts): not yet, rather than a send that waits out the update.
  if (box && claimUpdateRunning(box.id)) return { kind: 'not-ready' };
  if (box && box.kind === 'ec2' && (box.status === 'stopped' || box.status === 'hibernated')) {
    const ownerId = p?.userId;
    const waker = m.boxStartedAt || !ownerId ? null : await heldWakerFor(m, ownerId, ws.name);
    // Always started as the owner, whoever's message wakes it.
    const starter = !waker || !ownerId ? null : ownerId === sender.id ? sender : await prisma.user.findUnique({ where: { id: ownerId } });
    if (waker && starter) {
      const { powerOwnedBox } = await import('./instances');
      const r = await powerOwnedBox(starter as Express.User, box.id, 'start');
      if (await startTaken(r, box.id)) await markBoxStarted(waker.id);
      else console.error('[RESUME] held message %s: box %s not started, the next sweep tries again: %s', waker.id, box.id, JSON.stringify(r.body));
      if (ownerId && waker.senderId !== ownerId && r.status < 400) {
        await noteMemberWake({ instanceId: box.id, boxName: box.name, projectId: m.projectId, workstreamId: m.workstreamId, workstream: ws.name, ownerId, userId: waker.senderId });
      }
    }
    return { kind: 'not-ready' };
  }
  // Its first turn would run before the box can reach Claude. The mark is in
  // the database (chatNewBox.ts markCredentialsReady): the delivery may be
  // running in another orchestrator process.
  if (project?.instanceId) {
    const waiting = await prisma.chatResume.findFirst({
      // A recent one only: past the stale window its continuer died, and it holds the chat no longer.
      where: { workstreamId: m.workstreamId, toInstanceId: project.instanceId, noticeSentAt: null, credentialsReadyAt: null, createdAt: { gte: new Date(Date.now() - CREDENTIALS_STALE_MS) } },
      select: { id: true },
    });
    if (waiting) return { kind: 'not-ready' };
  }
  const r = await chatSendFor(m.senderId, m.projectId, {
    workstream: ws.name, text: m.text,
    ...(m.model ? { model: m.model } : {}), ...(m.backend ? { backend: m.backend } : {}), ...(m.effort ? { effort: m.effort } : {}),
    ...(m.images?.length ? { images: m.images } : {}),
    // The sender's id, else the row's own: a delivery tried again (a claim gone stale after the box took it, another
    // process) is answered by the box as the first was, never taken twice (agent/chat-send-ids.js).
    sendId: chatSendId(m.sendId) ?? chatSendId(m.id),
    // A termag note held for a parked box (a session follow's update, sendFollowUpdate) still never goes into a
    // running turn: a row held before `queue` was kept has no flag for it, so its text says it.
  }, sender, { delivering: true, selfhostAuthorized: m.selfhostAuthorized, ...(isSummarySeedSendId(m.workstreamId, m.sendId) ? { summarySeed: true } : {}), ...(m.createdAt ? { heldAt: m.createdAt } : {}), ...(m.text.startsWith(FOLLOW_NOTE) ? { noLive: true } : {}), ...(m.queue ? { queue: true } : {}) });
  // A 202 is sent only when the box took the message. One with `notStarted` is a turn that never started (a Stop
  // halted the pre-send compact, or the compact failed): nothing took it, so it stays held for a later sweep.
  if (r.status === 202) return turnNeverStarted(r.body) ? { kind: 'not-ready' } : { kind: 'sent' };
  const b = r.body as { code?: unknown; error?: unknown } | null;
  if (r.status === 503 || (typeof b?.code === 'string' && NOT_READY_CODES.has(b.code))) return { kind: 'not-ready' };
  return { kind: 'refused', error: typeof b?.error === 'string' ? b.error : `refused (${r.status})` };
}

/**
 * An ask's finish notice as a turn of the chat that sent the ask
 * (services/askNoticeSweep.ts): sent as the chat's owner, never live, so a
 * turn running takes it after it ends, and never starting a box or holding
 * it for one (the sweep only calls this for a connected box). A chat not
 * ready for it yet (a pane holding the session, the box between states) is
 * tried again on a later tick.
 */
export const sendAskNotice: ChatNoticeSender = async ({ userId, projectId, workstream, text }) => {
  const owner = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } });
  if (!owner) return { kind: 'refused', error: 'the asker is gone' };
  // Held messages were sent first: the notice waits until they have gone in, so it never lands ahead of them.
  const ws = await prisma.workstream.findFirst({ where: { projectId, name: workstream }, select: { id: true } });
  if (ws && await hasHeld(ws.id)) return { kind: 'not-ready' };
  // No blocking questions on this turn: the notice's turn is automatic and nobody is promised to be there (an ask's
  // owner may have walked away), so it must never wait out a question's 15 minutes. It isn't the owner's turn either,
  // so no question comes from it (agent/chat-runner.js codexAsksPerson).
  return askNoticeSendResult(await chatSendFor(userId, projectId, { workstream, text }, owner, { delivering: true, noLive: true, agentWritten: true, noQuestions: true }));
};

/**
 * A session follow's update as a turn of the following chat
 * (services/prFollowDeliver.ts): sent as the chat's owner and never live, so a
 * turn running takes it after it ends. Unlike an ask's notice it is a send, not
 * a delivery: a chat whose box is parked starts the box and holds the update
 * until it is up, shown in the session as any message sent to a parked box is
 * (holdIfContinuing). It never continues a chat onto a new box: the send
 * itself refuses that, on its own facts (noContinue, box-gone), whatever the
 * caller read before it.
 */
export const sendFollowUpdate: FollowChatSender = async ({ userId, projectId, workstream, text, sendId }) => {
  const owner = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } });
  if (!owner) return { kind: 'gone', error: 'the follower is gone' };
  const r = await chatSendFor(userId, projectId, { workstream, text, ...(sendId ? { sendId } : {}) }, owner, { noLive: true, noContinue: true, agentWritten: true });
  return followSendResult(r);
};

/**
 * The refusals of a follow update's send that waiting can't clear, by code: a project that runs in a terminal, a
 * sender who isn't the owner, a conversation that can't continue (too big, or on a self-managed host).
 */
const FOLLOW_GONE_CODES = new Set(['not-a-chat', 'not-owner', 'owner-only', 'incomplete', 'self-managed', 'follow-codex', 'follow-selfhost']);

/**
 * A session follow's update to a chat on Codex. The update runs unattended, below Full access (unattendedMode), and
 * the box runs Codex only at Full access or in a Full automation run (agent/chat-runner.js codexReadRefusal), so the
 * turn would fail with "pick a Claude model" on every update, after waking a parked box for it. It is refused
 * instead, before a box starts or a turn is sent, and the follow ends (FOLLOW_GONE_CODES): it can't take an update
 * until the chat is back on Claude, and following the PR again by hand then reopens it (review, #2035).
 */
const FOLLOW_CODEX_REFUSAL: Result = {
  status: 409,
  body: { error: "This chat runs on Codex, which termag runs only with Full access, and a follow's update runs unattended without it; the follow ends. To follow the PR here, switch the chat to a Claude model and follow it again", code: 'follow-codex' },
};

/**
 * A session follow's update to a chat on Self-hosted (GLM). A GLM turn is authorized only by a send from the signed-in
 * Termag chat, and an update is nobody's watched turn with no such grant (SELFHOST_BROWSER_REQUIRED); the turn
 * would be refused on every update, after waking a parked box for it. It is refused here, with a follow-specific
 * reason, and the follow ends (FOLLOW_GONE_CODES), as Codex's does.
 */
const FOLLOW_SELFHOST_REFUSAL: Result = {
  status: 409,
  body: { error: "This chat runs on Self-hosted (GLM), which only a send from the signed-in Termag chat authorizes, and a follow's update runs unattended without one; the follow ends. To follow the PR here, switch the chat to a Claude model and follow it again", code: 'follow-selfhost' },
};

function followUpdateRefusal(backend: string | null): Result | null {
  if (backend === CODEX_CHAT_BACKEND) return FOLLOW_CODEX_REFUSAL;
  if (backend === SELFHOST_BACKEND) return FOLLOW_SELFHOST_REFUSAL;
  // A legacy Gateway chat can switch to Claude on its next interactive turn. Keep its follow active until then.
  if (backend === 'vercel') return {
    status: 409,
    body: { error: 'Vercel AI Gateway now uses Codex. Choose a Claude model in this chat to resume PR updates.', code: 'follow-vercel-migration' },
  };
  return null;
}

/**
 * The 404s that say the chat itself is gone (chatTarget, continuationTarget, projectSessionAccess). Any other 404 (the
 * wake path's "Box not found" when the box row changed between the decision and the send, say) is no proof of that.
 */
const FOLLOW_GONE_404 = new Set(['Chat not found', 'Project not found', 'Session not found']);

/**
 * A follow update's send answer as the delivery's outcome (services/prFollowDeliver.ts). Gone, which ends the
 * follows, only for what's listed: the chat, project or session not found (FOLLOW_GONE_404) or FOLLOW_GONE_CODES.
 * Every other refusal clears by waiting (the held queue full, an automation run holding the chat, a box agent needing
 * an update, a box row that changed under the wake), so it's tried again after the gap, and changes that wait a day
 * are dropped (review, Devin and Bugbot, #2035). A text error can't come from an update,
 * which is measured to fit (UPDATE_TEXT_MAX).
 */
export function followSendResult(r: { status: number; body: unknown }): Awaited<ReturnType<FollowChatSender>> {
  // A box gone since the update was decided: it waits, as it would have, and never makes a new box.
  if ((r.body as { code?: unknown } | null)?.code === 'box-gone') return { kind: 'not-ready' };
  const out = askNoticeSendResult(r);
  if (out.kind !== 'refused') return out;
  const code = (r.body as { code?: unknown } | null)?.code;
  const error = (r.body as { error?: unknown } | null)?.error;
  // Either signal ends it: a 404 that names the chat, project or session gone, whatever code it carries, or a code
  // waiting can't clear (review, #2035).
  const gone = (typeof code === 'string' && FOLLOW_GONE_CODES.has(code)) || (r.status === 404 && typeof error === 'string' && FOLLOW_GONE_404.has(error));
  return gone ? { kind: 'gone', error: out.error } : out;
}

// A notice also outlasts a stop: a chat stopped before it went in, or being stopped, takes it on a later tick.
// A Restart's write turn on the source, or one being made for the continuation: over once its handoff is written (Devin, #2339).
// A Codex thread Bedrock refused as too long: over once the chat is cleared, and a turn of it until then only fails.
const NOTICE_RETRY_CODES = new Set([...NOT_READY_CODES, 'chat-stopped', 'chat-clearing', 'handoff-restarting', 'handoff-writing', 'thread-too-long']);

/**
 * A notice send's answer as the sweep's outcome. A 502/503/504 (the box agent
 * not connected, a gateway error, a timeout) or a chat not ready for it is
 * tried again on a later tick; NOTICE_GIVE_UP_MS bounds the retries.
 */
export function askNoticeSendResult(r: { status: number; body: unknown }): Awaited<ReturnType<ChatNoticeSender>> {
  // A notice outlasts a stop: a 202 whose turn never started (a Stop halted the pre-send compact, or the compact
  // failed) took nothing, so it is tried again rather than settled as delivered.
  if (r.status === 202) return turnNeverStarted(r.body) ? { kind: 'not-ready' } : { kind: 'sent' };
  const b = r.body as { code?: unknown; error?: unknown } | null;
  if (r.status === 502 || r.status === 503 || r.status === 504 || (typeof b?.code === 'string' && NOTICE_RETRY_CODES.has(b.code))) return { kind: 'not-ready' };
  return { kind: 'refused', error: typeof b?.error === 'string' ? b.error : `refused (${r.status})` };
}

/**
 * A chat continued on this box from a terminated one (services/chatNewBox.ts):
 * its stored session is put on the box first, and the notice for its first
 * turn there. Null when the chat has no such resume waiting.
 */
async function restorePending(target: ChatTarget): Promise<{ id: string; notice: string } | null> {
  if (target.ask) return null;
  const resume = await pendingResumeFor(target.workstreamId, target.instanceId);
  if (!resume) return null;
  try {
    await ensureRestored(resume);
  } catch (err) {
    console.error('[RESUME] %s: restore failed: %s', target.chatKey, err instanceof Error ? err.message : String(err));
    throw err;
  }
  return { id: resume.id, notice: newBoxNotice(resume.gitState, resume.lostWorkstreams) };
}

function paneEngineFor(target: ChatTarget): PaneEngine {
  return target.engine === 'codex' && target.agentCapabilities.includes(CHAT_CODEX_RESUME_CAPABILITY) ? 'codex' : 'claude';
}

/** The agent pane's foreground. `dead` is set only when the agent reports pane_dead. A miss is an empty live pane. */
async function readPane(target: ChatTarget): Promise<PaneForeground> {
  try {
    const r = await sendForProject(target.host, 'tmux-foreground-cmd', { sessionName: target.paneSession, ...(paneEngineFor(target) === 'codex' && { exact: true }) }, 5_000);
    // A Codex probe's `codex` is the box's classification of a Node
    // foreground, made where the launcher's symlink can be resolved; an agent
    // from before it sends none, and the command line is matched instead.
    const codex = typeof r?.codex === 'boolean' ? r.codex : undefined;
    return { cmd: typeof r?.cmd === 'string' ? r.cmd : null, dead: r?.dead === true, ...(codex === undefined ? {} : { codex }) };
  } catch { return { cmd: null, dead: false }; }
}

/**
 * Record a probe on the box. An agent from before chat-note-pane answers
 * "Unknown command"; the send that follows carries the same probe, which a
 * runner that understands it applies itself. Any other failure propagates.
 */
async function notePane(target: ChatTarget, probe: PaneProbe): Promise<{ resume?: boolean }> {
  try {
    const noted = await sendForProject(target.host, 'chat-note-pane', { chatKey: target.chatKey, paneProbe: probe }, 15_000) as { resume?: boolean };
    return noted ?? {};
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/Unknown command/.test(message)) throw err;
    return {};
  }
}

/**
 * Whether a send asks the box for its owner's monthly spend
 * (chat-plan-spend-enabled): the project owner's own
 * send with the flag on for them, never a collaborator's, since the spend is
 * read with the box owner's claude.ai login.
 */
async function sendsPlanSpend(target: { isOwner: boolean }, ldUser?: FlagUser): Promise<boolean> {
  return target.isOwner && ldUser ? boolVariation(CHAT_PLAN_SPEND_FLAG, ldUser, false) : false;
}

/**
 * Whether a send tells the turn of its Agents panel and `termag launch` (chat-agents-panel-enabled):
 * the project owner's own send with the flag on for them. `termag launch` starts a session of
 * the CLI credential's owner, and the panel is the owner's, so a collaborator's turn never hears of either.
 */
async function sendsAgentsPanel(target: { isOwner: boolean }, ldUser?: FlagUser): Promise<boolean> {
  return target.isOwner && ldUser ? boolVariation(CHAT_AGENTS_PANEL_FLAG, ldUser, false) : false;
}

/** chat-session-heal-enabled, for the sender: a session the box no longer has starts a new one. */
async function healsSession(ldUser?: FlagUser): Promise<boolean> {
  return ldUser ? boolVariation(CHAT_SESSION_HEAL_FLAG, ldUser, false) : false;
}

/** chat-context-breakdown-enabled, for the sender: their turn asks the box for Claude's context breakdown after it answers. */
async function sendsContextBreakdown(ldUser?: FlagUser): Promise<boolean> {
  return ldUser ? boolVariation(CHAT_CONTEXT_BREAKDOWN_FLAG, ldUser, false) : false;
}

/**
 * review-chat-approvals-enabled, for the owner's own send: their review chat's turn on a pull
 * request's checkout runs the review tier, which asks them before it runs something. Only they can answer (POST
 * …/chat/approvals), so a sharee's message runs as before, read-only. So does a send whose text an agent wrote, sent
 * in their name (an ask's finish notice, `agentWritten`): chatSendFor never asks this for one.
 */
/** The engines whose review tier asks a person before each run: a member's turn may run it. */
const MEMBER_ASKING_ENGINES: ReadonlySet<string> = new Set(['claude', 'devin']);

async function sendsApprovals(target: { engine: ChatEngine | null; isOwner: boolean; trust: ChatTrust; chatMember?: ChatMemberGrant; host: { userId: string } }, ldUser?: FlagUser): Promise<boolean> {
  // A session kept read-only on its own (Workstream.chatReadOnly): that ceiling only
  // ever lowers a turn, and the review tier would raise it on a PR checkout, so it never carries approvals.
  if (target.trust.sessionReadOnly || target.engine === 'codex') return false;
  // A chat member's turn asks as the owner's would, read for the owner: the owner and the members with Can approve
  // answer it. A share's turn still carries none. Only on an engine whose review tier puts
  // each run to a person (Claude, Devin): Cursor's has no ask channel, so a member's turn there stays read-only rather
  // than run with nobody asked (the Security Agent, #2681).
  if (target.chatMember) {
    if (!MEMBER_ASKING_ENGINES.has(target.engine ?? '')) return false;
    const owner = await chatOwnerLd(target.host.userId);
    return owner ? boolVariation(CHAT_APPROVALS_FLAG, owner, false) : false;
  }
  return target.isOwner && ldUser ? boolVariation(CHAT_APPROVALS_FLAG, ldUser, false) : false;
}

/** A review chat's No prompts choice and the pull request it reviews. */
async function reviewBypassState(target: { workstreamId: string; ownerId: string }): Promise<{ at: Date | null; pr: { owner: string; name: string; number: number } | null; ambiguous: boolean; forPr: string | null }> {
  const [ws, links] = await Promise.all([
    prisma.workstream.findUnique({ where: { id: target.workstreamId }, select: { chatReviewBypassAt: true, chatReviewBypassPr: true } }),
    // Two at most: a session linked to more than one PR is ambiguous, so No prompts can't say whose it would check.
    prisma.workstreamPr.findMany({ where: { workstreamId: target.workstreamId, userId: target.ownerId }, select: { repo: true, number: true }, take: 2 }),
  ]);
  const link = links.length === 1 ? links[0] : null;
  const [owner, name] = typeof link?.repo === 'string' ? link.repo.split('/') : [];
  return { at: ws?.chatReviewBypassAt ?? null, pr: owner && name && link ? { owner, name, number: link.number } : null, ambiguous: links.length > 1, forPr: ws?.chatReviewBypassPr ?? null };
}

/**
 * The engines whose review chats can run No prompts (agent chat-runner.js ASKING_ENGINES): pi has no review tier, so
 * its turns run read-only whatever the switch says, and the switch isn't offered there (review, #1925).
 */
const REVIEW_BYPASS_ENGINES: ReadonlySet<string> = new Set(['claude', 'devin', 'cursor']);
function reviewBypassEngine(target: { engine: ChatEngine | null; trust: ChatTrust }): boolean {
  // Nor a session kept read-only on its own (chatReadOnly): its sends never carry approvals (sendsApprovals).
  return REVIEW_BYPASS_ENGINES.has(target.engine ?? 'claude') && !target.trust.sessionReadOnly;
}

/** The key a No prompts choice records for the PR it was made for (workstreams.chatReviewBypassPr). */
function reviewBypassPrKey(pr: { owner: string; name: string; number: number }): string {
  return `${pr.owner}/${pr.name}#${pr.number}`.toLowerCase();
}

/**
 * the rule for No prompts, asked of GitHub as the owner now (services/prReview.ts checkReviewBypass): the PR's
 * author has write access to its repository, and it isn't from a fork. Checked when the choice is made and on every
 * send, so a PR that changes hands, or an author who loses access, goes back to asking.
 */
async function reviewBypassCheck(ownerId: string, pr: { owner: string; name: string; number: number }): Promise<ReviewBypassCheck> {
  // A credential store that can't answer (KMS, decryption) refuses this send's No prompts, never the send.
  const token = await githubTokenSource(ownerId).catch(() => null);
  if (!token) return { ok: false, reason: 'unknown', error: 'Connect GitHub in Settings first: termag checks the pull request\'s author with it.' };
  let ref;
  try { ref = parseAnyPrRef(pr.owner, pr.name, String(pr.number)); } catch { return { ok: false, reason: 'unknown', error: 'This session reviews no pull request termag can check.' }; }
  return checkReviewBypass(token, ref);
}

/**
 * Whether this send runs with no prompts: approvals, the owner's choice on file, a runner that can, one PR linked, and
 * GitHub's answer now. On, the PR's branch goes with it, which the box's checkout must be on (agent settleTurnMode).
 * With the choice on but this send refused, why goes with it, for the turn to say.
 */
async function sendsReviewBypass(target: ChatTarget, approvals: boolean, { engineGate = true }: { engineGate?: boolean } = {}): Promise<{ branch: string; repo: string; checkedAt: number } | { refused: string } | null> {
  // The engine gate is the workflow's configured provider, which a queued message does not follow: it keeps
  // the engine it was sent with, so a replace checks without the gate and the box applies the answer by the
  // job's own engine (Devin Review on #2618).
  if (!approvals || (engineGate && !reviewBypassEngine(target)) || !target.agentCapabilities.includes(CHAT_REVIEW_BYPASS_CAPABILITY)) return null;
  // When the choice was read for this send, on this server's clock: the box honours the grant only if No prompts
  // wasn't turned off after it (chatReviewBypassFor's off sends that time), however long the send takes to arrive.
  const checkedAt = Date.now();
  let state;
  try {
    state = await reviewBypassState(target);
  } catch (err) {
    // The choice may be on file: this send asks, and says why, rather than look as if No prompts were off (review, #1925).
    console.warn(`[CHAT] ${target.chatKey}: No prompts couldn't be read for this turn; it asks instead: ${err instanceof Error ? err.message : String(err)}`);
    return { refused: "termag couldn't read this session's No prompts choice, so this turn asks instead" };
  }
  if (!state.at) return null;
  if (!state.pr) return { refused: state.ambiguous ? 'this session is linked to more than one pull request' : 'this session reviews no pull request termag can check' };
  // Chosen for another PR than the one the session now reviews: never inherited.
  if (state.forPr !== reviewBypassPrKey(state.pr)) return { refused: 'No prompts was chosen for another pull request; turn it on again for this one' };
  const check = await reviewBypassCheck(target.ownerId, state.pr);
  if (!check.ok) {
    console.warn(`[CHAT] ${target.chatKey}: No prompts refused for this turn (${check.reason}); it asks instead`);
    return { refused: check.error };
  }
  return { branch: check.headRef, repo: check.repo, checkedAt };
}

/**
 * The owner turns No prompts on or off for a review chat. On, the server checks
 * the PR first (sendsReviewBypass checks again on every send): a fork's PR, or one whose author can't write, is
 * refused with why, and the chat keeps asking.
 */
export async function chatReviewBypassFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser): Promise<Result> {
  if (!ldUser || !await boolVariation(CHAT_APPROVALS_FLAG, ldUser, false)) return { status: 403, body: { error: 'No prompts is not turned on for you.', code: 'approvals-off' } };
  if (typeof body.on !== 'boolean') return { status: 400, body: { error: 'Say on or off.' } };
  const target = await chatTarget(userId, projectId, body.workstream);
  if (isResult(target)) return target;
  if (!target.isOwner) return { status: 403, body: { error: "Only the session's owner can choose this.", code: 'not-owner' } };
  // Off always works: clearing the choice needs no PR to check, nor a chat that could run it.
  if (!body.on) {
    await prisma.workstream.update({ where: { id: target.workstreamId }, data: { chatReviewBypassAt: null, chatReviewBypassPr: null } });
    // Once the choice is cleared: a send that still read it as on read it before now, and took its checkedAt before
    // that read, so the box refuses it; one that reads after sees it off (Devin Review, #1925).
    const offAt = Date.now();
    // A message already queued on the box carries the grant it was sent with: the box drops it, so that message asks
    // too (Security Agent, #1925). Best effort: a box that's away lets the grant lapse on its own (10 minutes).
    if (target.agentCapabilities.includes(CHAT_REVIEW_BYPASS_CAPABILITY)) {
      await sendForProject(target.host, 'chat-review-bypass-off', { chatKey: target.chatKey, at: offAt }, 10_000).catch((err: unknown) => {
        console.warn(`[CHAT] ${target.chatKey}: No prompts off, but the box's queue kept its grants: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return { status: 200, body: { on: false } };
  }
  // Only where a send would carry it (sendsReviewBypass): never an ask's chat, nor an engine with no review tier.
  if (target.ask || !reviewBypassEngine(target)) return { status: 409, body: { error: "This chat can't run with no prompts: it always asks, or runs read-only.", code: 'not-offered' } };
  if (!target.agentCapabilities.includes(CHAT_REVIEW_BYPASS_CAPABILITY)) return { status: 409, body: { error: "This box's agent can't run a review with no prompts yet. Update the box.", code: 'runner-outdated' } };
  const state = await reviewBypassState(target);
  if (state.ambiguous) return { status: 409, body: { error: 'This session is linked to more than one pull request, so the chat always asks before running things.', code: 'ambiguous' } };
  if (!state.pr) return { status: 409, body: { error: "This session isn't a review of a pull request.", code: 'no-pr' } };
  const check = await reviewBypassCheck(target.ownerId, state.pr);
  if (!check.ok) return { status: 409, body: { on: false, code: check.reason, error: check.error } };
  // The PR it's chosen for goes with it: a link that later names another PR doesn't inherit it.
  await prisma.workstream.update({ where: { id: target.workstreamId }, data: { chatReviewBypassAt: new Date(), chatReviewBypassPr: reviewBypassPrKey(state.pr) } });
  return { status: 200, body: { on: true } };
}

/** A send's No prompts grant for the box to honour, not a refusal (whose turn still asks): people-only messages skip it. */
function noPromptsGrant(bypass: object | null | undefined): boolean {
  return !!bypass && !('refused' in bypass);
}

interface ChatSendOpts {
  /**
   * The message never goes into a running turn: it waits for its own (an ask's finish notice, a session follow's
   * update, `termag send --queue`). The turn it starts still takes the person's messages where the runner honours
   * queueOnly (chatSendDelivery).
   */
  noLive?: boolean;
  delivering?: boolean; agentWritten?: boolean; noContinue?: boolean; noQuestions?: boolean; selfhostAuthorized?: boolean;
  /**
   * The message waits for its own turn, as Queue, and never joins a running one: the same delivery
   * as noLive, asked for by the person (the desktop app's Queue).
   */
  queue?: boolean;
  /** A held message's delivery: when it was held, which the people-only messages it carries were posted by. */
  heldAt?: Date;
  /**
   * The from-summary route's own first message (routes/chatFromSummary.ts), or its held delivery (the seed's signed
   * send id), the only send whose `<termag-summary/>` tag is kept: every other send has it defused
   * (services/chatSender.ts defuseSummaryTag), so no one can draw a summary card. Never from a request.
   */
  summarySeed?: boolean;
}

/**
 * Whether a send may go into a running turn (live input) or waits for its own (queueOnly): ChatSendOpts.noLive and
 * .queue, and the web's own Queue (`delivery: 'queue'`). One that waits goes as queueOnly with live input where the
 * runner keeps a queueOnly send out of the running turn: Codex's (chat-codex-steer-v1, which chatSendRpcPayload checks),
 * and Claude's with chat-queue-only-v1. The turn it starts then takes the person's steers, as any turn they start does.
 * A runner without that would let a queueOnly send with live input into the running turn, so there it goes without live
 * input at all: it waits as the next turn, which then takes no steer (before chat-queue-only-v1, an ask's finish
 * notice started a turn deaf to the person for as long as it ran).
 */
export function chatSendDelivery(engine: string | null | undefined, body: Record<string, unknown>, opts: Pick<ChatSendOpts, 'noLive' | 'queue'>, capabilities: readonly string[] = []): { liveInput: boolean; queueOnly: boolean } {
  const waits = opts.noLive === true || opts.queue === true || body.delivery === 'queue';
  if (!waits) return { liveInput: true, queueOnly: false };
  if (engine === 'codex' || capabilities.includes(CHAT_QUEUE_ONLY_CAPABILITY)) return { liveInput: true, queueOnly: true };
  return { liveInput: false, queueOnly: false };
}

export async function chatSendFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser, opts: ChatSendOpts = {}): Promise<Result> {
  const r = await sendChatMessage(userId, projectId, body, ldUser, opts);
  // A message sent, or held for the session, is its activity (Workstream.lastActivityAt), whichever surface sent it:
  // the web, the desktop app (routes/cliChatsPrisma.ts), a held message's delivery. The workstream as chatTarget
  // reads it.
  if (r.status < 300) {
    void noteWorkstreamActivity(projectId, typeof body.workstream === 'string' && body.workstream ? body.workstream : 'main');
  }
  return r;
}

async function sendChatMessage(userId: string, projectId: string, body: Record<string, unknown>, ldUser: FlagUser | undefined, opts: ChatSendOpts): Promise<Result> {
  const images = checkChatImages(body.images);
  if (!images.ok) return { status: images.status, body: { error: images.error, code: images.code } };
  const textError = chatTextError(body.text, images.images.length > 0);
  if (textError) return { status: 400, body: { error: textError } };
  // Only the from-summary route's first message keeps a summary card's tag: its own send, or its delivery once held,
  // which held delivery knows by the seed's signed send id (services/chatFromSummary.ts isSummarySeedSendId). Defused
  // here too, before a send can be held, so a held message shows as it will be sent; any other held message (a
  // reclaimed draft's, one held before this deployed) is defused on its delivery (chatSendRpcPayload).
  const keepSummaryTag = opts.summarySeed === true;
  if (!keepSummaryTag && typeof body.text === 'string') body = { ...body, text: defuseSummaryTag(body.text) };
  // Sending is the decision: continue on a new box, start the box, or wait behind held messages.
  // A held message's own delivery goes the usual way.
  if (!opts.delivering) {
    const held = await holdIfContinuing(userId, projectId, body, images.images, { noContinue: opts.noContinue, selfhostAuthorized: opts.selfhostAuthorized, ldUser, queue: opts.queue === true || opts.noLive === true });
    if (held) return held;
  }
  // A send that asks to wait for the chat (New session's first message) is held, rather than refused, while it isn't up.
  const waits = !opts.delivering && body.holdUntilReady === true;
  // A box just claimed from the pool runs its first turn once its update is
  // done (services/claimUpdate.ts): the simple UI holds the first message
  // while its setup steps say so, and this covers any other sender.
  if (anyClaimUpdateRunning()) {
    const box = await prisma.project.findUnique({ where: { id: projectId }, select: { instanceId: true } });
    if (waits && claimUpdateRunning(box?.instanceId)) {
      const held = await holdUntilReady(userId, projectId, body, images.images, opts.selfhostAuthorized, ldUser);
      if (held) return held;
    }
    await claimUpdateSettled(box?.instanceId);
  }
  const found = await chatTarget(userId, projectId, body.workstream, undefined, MEMBERS);
  if (isResult(found)) {
    if (waits && waitsForChat(found)) return await holdUntilReady(userId, projectId, body, images.images, opts.selfhostAuthorized, ldUser) ?? found;
    return found;
  }
  // A Restart's continuation whose write turn the box doesn't have yet: it starts once its handoff is written (Devin, #2339).
  if (continuationsBeingMade.has(found.workstreamId)) return { status: 409, body: { error: 'This session starts once its handoff is written', code: 'handoff-writing' } };
  // A session follow's update (services/prFollowMessage.ts) is a turn nobody is watching, often on a box it
  // just woke: the unattended ceiling, as an automation run's, never bypass (chatTrust.ts unattendedMode). By
  // its text, so the update held for a parked box gets it when it goes in too; a person who types the mark
  // only lowers their own turn.
  const followUpdate = typeof body.text === 'string' && body.text.includes(FOLLOW_MARK);
  // Recheck held updates against whatever backend the chat is on when they reach the box.
  if (followUpdate) {
    const refusal = followUpdateRefusal(found.choice.backend);
    if (refusal) return refusal;
  }
  // A member's turn is the owner's, on the owner's box: what it may run (Codex, Fireworks, approvals, the rest) is read
  // for the owner, not the person who typed it (Devin, #2672).
  if (found.chatMember) {
    const owner = await chatOwnerLd(found.host.userId);
    if (!owner) return { status: 404, body: { error: 'Project not found' } };
    ldUser = owner;
  }
  // A member's send runs on the chat's own model and effort: picking them, which the chat keeps, is the owner's
  // (Devin #2669; effort, 2026-12-09). Neither a model nor an effort they name is run.
  const turn = await turnTarget(found, found.chatMember ? {} : { model: body.model, backend: body.backend }, ldUser);
  if (isResult(turn)) return turn;
  if (turn.target.selfhostGateway && (!opts.selfhostAuthorized || opts.agentWritten || followUpdate || !turn.target.instanceId)) {
    return SELFHOST_BROWSER_REQUIRED;
  }
  // A member's effort is the chat's (memberTurnEffort), never the one they sent: both what the turn runs at and what
  // decides below whether an effort keeps it off a Codex migration (Bugbot, #2733).
  const turnBody = found.chatMember ? { ...body, effort: await memberTurnEffort(turn.target) } : body;
  const migrated = followUpdate
    ? { ...turn.target, permissionMode: unattendedMode(turn.target.permissionMode, turn.target.agentCapabilities.includes(CHAT_AUTO_CAPABILITY)) }
    : await migrateRegularTurn(turn.target, ldUser, turnBody, images.images, opts);
  if (isResult(migrated)) return migrated;
  const target = migrated;
  if (target.selfhostGateway && images.images.length) return SELFHOST_IMAGES_REFUSED;
  // A Cursor chat on a box whose agent can't run it, or with images it takes none of: why, rather than a Claude turn.
  // The engine this turn runs on, after a switch to or from Codex.
  const engineRefusal = chatEngineRefusal(target.engine, target.agentCapabilities, images.images.length);
  if (engineRefusal) return engineRefusal;
  // This turn's --effort, on the backend the turn runs on (after a model switch, too); on Codex, one its model takes.
  // A member's is the chat's, never the one they sent (turnBody).
  const sentEffort = chatEffortForSend(turnBody.effort, effortContext(target));
  const effort = target.codexEfforts
    ? sentEffort && target.codexEfforts.includes(sentEffort) ? sentEffort : null
    : target.choice.backend === CODEX_CHAT_BACKEND ? codexEffortFor(target.choice.model, sentEffort) : sentEffort;
  // Whoever may send this chat a message (owner or share, chatTarget) may send it an image.
  const imageRefusal = chatImagesRefusal(
    images.images.length,
    target.agentCapabilities,
    pdfCount(images.images),
    turnBackend(target),
    target.modelTakesImages,
  );
  if (imageRefusal) return { status: imageRefusal.status, body: { error: imageRefusal.error, code: imageRefusal.code } };
  // An automation run's brief is its only turn while the run is live; with automations-rework-enabled a person's
  // message is held until the run's end is written, then goes in as a follow-up (services/automations/chatGate.ts).
  const runRefusal = await runChatRefusalFor(projectId, target.workstreamId, target.workstream, { ldUser, ldBox: target.ldBox, ...(opts.delivering ? { held: true } : {}) });
  if (runRefusal === 'hold' || (opts.delivering && runRefusal === 'run_live')) {
    // A held message's own delivery while its run is live or its end is still being written: not yet, and it stays
    // held (NOT_READY_CODES), whatever the flag reads outside the request it was sent in (Devin, #2296).
    if (opts.delivering) return { status: 409, body: { error: RUN_CHAT_REFUSAL_TEXT.run_live, code: 'run_held' } };
    return holdSend(userId, projectId, target.workstreamId, body, images.images, { queue: opts.queue === true || opts.noLive === true });
  }
  if (runRefusal) return { status: 409, body: { error: RUN_CHAT_REFUSAL_TEXT[runRefusal], code: runRefusal } };
  if (target.ask?.sendRefusal) return target.ask.sendRefusal;
  // A Self-hosted grant is issued under the pane's lock, below. Declared here so a failure path can revoke it:
  // `boxAnswered` says the box answered the send, so a throw before that never handed the grant to a turn (Cursor).
  let grant: string | undefined;
  let boxAnswered = false;
  try {
    // An ask's chat has no agent pane: its session lives in the thread's clone (agent/ask-chat.js).
    if (target.ask) {
      const { sendRefusal: _refusal, thread: askThread, fireworksRefusal: _fireworks, vercelRefusal: _vercel, codexRefusal: _codex, ...askFacts } = target.ask;
      // The chat's own space, as for a person's turn anywhere else (Bugbot, #769).
      const memorySpace = await chatMemorySpaceOf(target);
      const files = await chatFilesOf(target);
      // The thread and who asked, for the turn's telemetry resource like its asks' turns (services/askTelemetry.ts).
      const ask = { ...askFacts, telemetry: await askTelemetryFor(askThread) };
      // The owner's message steers into the turn running, as anywhere else (Steer): only the owner
      // writes here and only they ask, so the reply that goes back to the asker is still theirs. A box from before
      // ask-chat-steer-v1 drops live input on it (agent/chat-runner.js), and it waits as the next turn, as it always did.
      const { liveInput, queueOnly } = chatSendDelivery(target.engine, body, opts, target.agentCapabilities);
      const payload = { ...chatSendRpcPayload(target, body.text as string, target.agentCapabilities, { liveInput, queueOnly, images: images.images, memorySpace, sendId: chatSendId(body.sendId), files, keepSummaryTag }), ask };
      const sent = await sendForProject(target.host, 'chat-send', payload, chatSendTimeoutMs(images.images.length));
      // A turn the box refused to start (its source checkout, say) is no switch: keeping the old model means the
      // next follow-up runs on the engine the chat was on instead of failing for the same reason (Devin on #2206).
      if (!turnTookNothing(sent)) await turn.save();
      // As any send's below: a comment batch sent to a kept Ask is followed to its turn too (Devin, #2614).
      noteChatSendTaken({ projectId, workstream: target.workstream, senderId: userId, sendId: chatSendId(body.sendId), text: body.text as string, answer: sent, delivering: opts.delivering === true });
      return { status: 202, body: sent };
    }
    // A termag notice never goes into a running turn: it queues after it (sendAskNotice).
    const { liveInput, queueOnly } = chatSendDelivery(target.engine, body, opts, target.agentCapabilities);
    const memorySpace = await chatMemorySpaceOf(target);
    const files = await chatFilesOf(target);
    // The turn hears of a restart, or of the new box it continues on (an agent with chat-box-notice-v1).
    let resumed: { id: string; notice: string } | null = null;
    try {
      resumed = await restorePending(target);
    } catch (err) {
      return { status: 503, body: { error: `This chat's history could not be put on its new box yet: ${err instanceof Error ? err.message : String(err)}`, code: 'restore-pending' } };
    }
    const planSpend = await sendsPlanSpend(target, ldUser);
    const healSession = await healsSession(ldUser);
    const contextBreakdown = await sendsContextBreakdown(ldUser);
    const agentsPanel = await sendsAgentsPanel(target, ldUser);
    // Only a send the owner wrote: never one whose text an agent wrote, sent in their name (an ask's finish notice;
    // review, #1923). Their own message held while the box woke (delivering, deliverHeldMessage) still asks.
    // An agent-written send isn't the owner's turn either (ownerTurn below): it never says the chat's tier, so an ask's
    // finish notice, which runs read-only, doesn't bring back the trust note (Security Agent, #1927).
    // A session follow's update is text termag wrote, in their name, for a turn nobody is watching. On a review chat
    // set to No prompts it runs with no prompts, as the owner's own messages there do (2026-11-18): the update
    // quotes GitHub only inside its information-only block (services/prFollowMessage.ts). Anywhere else it carries no
    // approvals at all: the review tier's asks would wait for nobody. By its mark too, so an update held for a parked
    // box goes in the same way (review, #2035).
    const ownerApprovals = (!opts.agentWritten || followUpdate) && await sendsApprovals(target, ldUser);
    // No prompts is the owner's own trust for their review turns: a chat member's turn asks instead.
    const bypass = target.chatMember ? null : await sendsReviewBypass(target, ownerApprovals);
    // And only to a box that never falls back to asking for an unattended turn (chat-unattended-v1): the box checks the
    // checkout itself, and where it refuses No prompts an older runner would ask, with nobody to answer (Devin, #2035).
    let followBypass = followUpdate && !!bypass && !('refused' in bypass) && target.agentCapabilities.includes(CHAT_UNATTENDED_CAPABILITY);
    // And only when every PR the update is about is the one this session's No prompts was chosen for: a session can
    // follow other PRs (by hand, or one it opened), and their commenters never get a No prompts turn here (Security
    // Agent, #2043).
    if (followBypass) {
      const state = await reviewBypassState(target).catch(() => null);
      const prs = followUpdatePrs(body.text as string);
      followBypass = !!state?.forPr && prs.length > 0 && prs.every(k => k === state.forPr);
    }
    const approvals = followUpdate ? followBypass : ownerApprovals;
    const reviewBypass = followUpdate ? (followBypass ? bypass : null) : bypass;
    const ordinarySend = !opts.agentWritten && !followUpdate && !approvals && !reviewBypass;
    const chatLabels = target.engine !== 'codex' || (ordinarySend && ordinaryCodexFeatures(target)
      && target.agentCapabilities.includes(CHAT_CODEX_LABELS_CAPABILITY));
    // Same-route labels are the first choice. An ordinary Codex-routed send on a route without them still gets the
    // box's legacy Haiku title; headings stay same-route only, since they carry tool excerpts.
    const chatTitles = chatLabels || ordinarySend || target.choice.backend === CODEX_CHAT_BACKEND;
    const genUi = (target.engine !== 'codex' || ordinarySend) && await genUiFor(target, ldUser);
    const genUiHint = await genUiHintFor(genUi, ldUser);
    const brokerMcp = await brokerMcpFor(target);
    // Under the pane's lock, so it waits out a resume that is still bringing
    // its Claude up instead of probing the shell it was typed into.
    const engine = paneEngineFor(found);
    const ordinary = !target.automationProject && !opts.agentWritten && !followUpdate;
    const requireFullPolicy = target.engine === 'codex' && codexRolloutFullAllowed(target, {
      unattended: followUpdate, agentWritten: opts.agentWritten === true, review: approvals || !!reviewBypass,
    });
    // Bind a receipt to both the logical choice and the dispatched inference route. A retry can recover the
    // original acknowledgement without writing a choice that the runner never accepted for that send.
    const choiceKey = ordinary ? regularChoiceKey(target) : null;
    const demoVoice = !opts.agentWritten ? await demoVoiceContextFor(userId, target, followUpdate) : {};
    // Who sent it, in a chat with people in it (services/chatSender.ts): a person's message only, never one termag wrote.
    const sender = opts.agentWritten || followUpdate ? {} : await chatSenderFor(target, userId);
    // People-only messages the agent hasn't had go ahead of a person's words, as context (services/chatPeopleMessages.ts).
    let asides: { block: string; ids: string[] } = { block: '', ids: [] };
    const sentAt = new Date();
    const r = await withPaneLock(paneLockKey(target.instanceId, target.paneSession), async () => {
      // A member removed while this waited (a held message's delivery, the pane lock) is refused here, just before
      // the box hears it (Devin, #2672).
      if (target.chatMember && !await chatMemberStillJoined(target.chatMember.memberId)) return null;
      // Read under the pane's lock, so two sends of this chat don't both carry the same ones. A read that fails never
      // holds up the send: they wait for the next one.
      // None under No prompts (a reviewBypass grant; a refused one still asks, so it carries them): other people's words never ride into a turn that asks nothing, so they wait
      // for one that does. Only those posted by the time this was sent (a held message's, when it was held).
      if (!opts.agentWritten && !followUpdate && !noPromptsGrant(reviewBypass) && takesAside(body.text)) {
        asides = await pendingAsides({ projectId: target.projectId, workstreamId: target.workstreamId, workstream: target.workstream, ownerId: target.ownerId }, (body.text as string).length, opts.heldAt ?? sentAt)
          .catch(() => ({ block: '', ids: [] }));
      }
      const sent = await sendUnlessTerminalHolds(
        () => readPane(found),
        async probe => {
          if (target.selfhostGateway && target.instanceId) {
            grant = await issueSelfhostTurnGrant({ userId, boxId: target.instanceId, workstreamId: target.workstreamId });
          }
          return sendForProject(target.host, 'chat-send', {
            ...chatSendRpcPayload(target, body.text as string, target.agentCapabilities, { liveInput, queueOnly, images: images.images, titles: chatTitles, headings: chatLabels, effort, genUi, genUiHint, memorySpace, boxNotices: true, notice: resumed?.notice, planSpend, healSession, contextBreakdown, agentsLaunch: agentsPanel && !target.fromEnvironment && !opts.agentWritten && !followUpdate, agentsPanel, sendId: chatSendId(body.sendId), aside: asides.block, brokerMcp, files, approvals, reviewBypass, ownerTurn: target.isOwner && !opts.agentWritten && !followUpdate, unattended: followUpdate, noQuestions: opts.noQuestions, keepSummaryTag }),
            ...(ordinary && target.isOwner ? { showEngineSwitch: true } : {}),
            ...(requireFullPolicy ? { requireFullPolicy: true } : {}),
            ...(choiceKey ? { choiceKey } : {}),
            paneProbe: probe,
            ...(grant ? { selfhostGrant: grant } : {}),
            ...demoVoice,
            ...sender,
          }, chatSendTimeoutMs(images.images.length));
        },
        engine,
      );
      // The box answered: an error from here on (the workflow write below, say) is not a non-delivery, so the
      // catch leaves the grant a running turn needs alone (Cursor on #2271). A held send never reached one.
      if (!sent.held) boxAnswered = true;
      // Keep workflow writes in the order of the box's acceptance. A refused or superseded receipt owns no choice,
      // and neither does a send that took no message and ran no turn (a deleted message's duplicate: Devin Review on #2618).
      if (!sent.held && !turnTookNothing(sent.result) && (sent.result as { staleChoice?: boolean } | null)?.staleChoice !== true) {
        await turn.save();
      }
      // The box took the message, block and all, into a turn: those went to the agent. A duplicate answer is a send it
      // took before (whose block, if any, was marked then); a refusal leaves them for the next send. So does a send the
      // box queued: Queue's edit or delete could drop the block with it, so the next send carries them again (Bugbot,
      // #2794); the agent may then read one twice, which is the lesser loss.
      const took = sent.held ? null : sent.result as { duplicate?: boolean; queued?: boolean } | null;
      if (!sent.held && !turnTookNothing(sent.result) && took?.duplicate !== true && took?.queued !== true) {
        await markAsidesGiven(asides.ids);
      }
      return sent;
    });
    if (!r) return { status: 404, body: { error: 'Project not found' } };
    if (r.held) return terminalHoldsAnswer(engine);
    // A turn that never started (the box refused the checkout, say) leaves the chat on the model it was on, so its
    // next message doesn't fail the same way (Devin on #2206).
    const neverStarted = turnNeverStarted(r.result);
    if (grant && (neverStarted || r.result?.duplicate === true)) await revokeSelfhostTurnGrant(grant);
    // Who sent it, its id and the turn that took it: a batch of page comments is followed to that turn's end by its id
    // (services/pageComments/sentSettle.ts), never by the turn's text.
    noteChatSendTaken({ projectId, workstream: target.workstream, senderId: userId, sendId: chatSendId(body.sendId), text: body.text as string, answer: r.result, delivering: opts.delivering === true });
    // The notice stays owed until Claude starts the turn that carries it
    // (chatNewBox.ts noteNoticeTold, on that turn's init): a 202 is the box
    // taking or queueing the job, not the turn running.
    return { status: 202, body: r.result };
  } catch (err) {
    const failed = rpcError(err);
    // A send that threw before the box answered never handed its grant to a turn: revoke it, or it outlives every
    // use until its TTL (Cursor). A throw after the box answered leaves a started turn's grant alone. So does one that
    // may have reached the box anyway: a lost acknowledgment (a timeout or a dropped socket) can leave an accepted
    // turn running, and its next inference request needs this grant (findSelfhostTurnGrant) — revoking it would
    // disable the turn, and reusing the send id replays the recorded result without a new grant (Devin). Only when
    // non-delivery is known (no agent connected, or the box answered with an error) is the grant revoked at once.
    if (grant && !boxAnswered && !sendMayHaveReachedTheBox(err)) await revokeSelfhostTurnGrant(grant).catch(() => {});
    // A new worktree's checkout still being made (checkout-pending): a send asking to wait is held for it.
    if (waits && waitsForChat(failed)) return await holdUntilReady(userId, projectId, body, images.images, opts.selfhostAuthorized, ldUser) ?? failed;
    return failed;
  }
}

export async function chatInterruptFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  const target = await chatTarget(userId, projectId, body.workstream, undefined, MEMBERS);
  if (isResult(target)) return target;
  // Stopping an ask's turn ends the asker's run, so it is the owner's, like a send.
  if (target.ask?.sendRefusal?.status === 403) return target.ask.sendRefusal;
  try {
    const payload = chatInterruptRpcPayload(target.chatKey, target.agentCapabilities, chatStopScope(body.scope));
    const data = await sendForProject(target.host, 'chat-interrupt', payload) as { held?: boolean; dropped?: unknown };
    // What the Stop dropped from the queue, by text: a comment batch among them goes back to unsent (sentSettle.ts).
    const texts = data?.held !== true && Array.isArray(data?.dropped) ? data.dropped.filter((t): t is string => typeof t === 'string') : [];
    if (texts.length) noteChatSendsDropped({ projectId, workstream: target.workstream, texts });
    return interruptAnswer(data, paneEngineFor(target));
  } catch (err) { return rpcError(err); }
}

/**
 * The chat's queued messages, edited on the box (chat-queue-edit-v1): one dropped or replaced by its
 * send id, or the queue held past a turn's end for a lease while a browser edits one or confirms its
 * deletion. The send id is the browser's own (chat-send-ids.js): the box refuses an id no queued
 * message carries, so a viewer can only address one that is still waiting, and the box's refusal is
 * what comes back. A box agent without the capability is refused, not retried: the buttons stay hidden
 * until the box updates.
 */
function chatQueueCapabilityRefusal(target: { agentCapabilities: readonly string[] }): Result | null {
  return target.agentCapabilities.includes(CHAT_QUEUE_EDIT_CAPABILITY)
    ? null
    : { status: 409, body: { error: "This box's agent can't edit the chat's queue yet. Update the box.", code: 'runner-outdated' } };
}

/** The queue edit is the chat's owner's: a queued message's turn runs with the permissions it was queued under,
 * so a collaborator rewriting its text — or holding or releasing the queue under it — would run their words on
 * another person's grant. The UI offers the buttons on the same rule. */
function chatQueueNotOwner(target: { isOwner: boolean }): Result | null {
  return target.isOwner ? null : { status: 403, body: { error: "Only the chat's owner edits its queue.", code: 'not-owner' } };
}

export async function chatQueueDropFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  const sendId = typeof body.sendId === 'string' ? body.sendId : '';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(sendId)) return { status: 400, body: { error: 'A drop names the queued message by its send id.' } };
  const target = await chatTarget(userId, projectId, body.workstream);
  if (isResult(target)) return target;
  const capability = chatQueueCapabilityRefusal(target);
  if (capability) return capability;
  // An ask chat is its asker's to write, as a send and a stop are: the queue edit must not write one either.
  if (target.ask?.sendRefusal?.status === 403) return target.ask.sendRefusal;
  const notOwner = chatQueueNotOwner(target);
  if (notOwner) return notOwner;
  try {
    const data = await sendForProject(target.host, 'chat-queue-drop', { chatKey: target.chatKey, sendId }, 15_000) as { dropped?: number; queued?: number; texts?: unknown };
    // What the drop took off the queue, by text: a comment batch among them goes back to unsent
    // (sentSettle.ts), as an interrupt's dropped ones do from its own answer.
    const texts = Array.isArray(data?.texts) ? data.texts.filter((t): t is string => typeof t === 'string') : [];
    if (texts.length) noteChatSendsDropped({ projectId, workstream: target.workstream, texts });
    return { status: 200, body: { dropped: Number(data?.dropped) || 0, queued: Number(data?.queued) || 0 } };
  } catch (err) { return rpcError(err); }
}

export async function chatQueueReplaceFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser): Promise<Result> {
  const sendId = typeof body.sendId === 'string' ? body.sendId : '';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(sendId)) return { status: 400, body: { error: 'A replace names the queued message by its send id.' } };
  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim()) return { status: 400, body: { error: 'A replace carries the message as it should now read.' } };
  if (text.length > MAX_CHAT_TEXT) return { status: 400, body: { error: `text is longer than ${MAX_CHAT_TEXT} characters`, code: 'too-long' } };
  const target = await chatTarget(userId, projectId, body.workstream);
  if (isResult(target)) return target;
  const capability = chatQueueCapabilityRefusal(target);
  if (capability) return capability;
  // An ask chat is its asker's to write, as a send and a stop are: the queue edit must not write one either.
  if (target.ask?.sendRefusal?.status === 403) return target.ask.sendRefusal;
  const notOwner = chatQueueNotOwner(target);
  if (notOwner) return notOwner;
  // The replace is a new send for authority (Security Agent on #2618): No prompts is checked again for the
  // new words, as every send's is — a grant that was still fresh when the message was queued never rides
  // onto text it was not checked for. The same flat fields a send's payload carries (chatSendRpcPayload).
  const ownerApprovals = await sendsApprovals(target, ldUser);
  const bypass = await sendsReviewBypass(target, ownerApprovals, { engineGate: false });
  const grant = !bypass ? {}
    : 'branch' in bypass ? { reviewBypass: true, reviewBypassBranch: bypass.branch, reviewBypassRepo: bypass.repo, reviewBypassCheckedAt: bypass.checkedAt }
    : { reviewBypassRefused: bypass.refused };
  try {
    // Never a sender line a person typed, as a send's text is (services/chatSender.ts): the replace's
    // words reach the turn's prompt and its recorded start, so a forged one would speak as the runner.
    // And who the replacement is from is the editor's own record, as a send's is: the queued message's
    // sender never rides under the editor's new words (Agentic Security Review on #2618).
    const sender = await chatSenderFor(target, userId);
    const data = await sendForProject(target.host, 'chat-queue-replace', { chatKey: target.chatKey, sendId, text: defuseSenderLine(defuseSummaryTag(text)), ...sender, ...grant }, 15_000) as { replaced?: number; queued?: number };
    return { status: 200, body: { replaced: Number(data?.replaced) || 0, queued: Number(data?.queued) || 0 } };
  } catch (err) { return rpcError(err); }
}

export async function chatQueueHoldFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  const holdMs = Number(body.holdMs);
  if (!Number.isFinite(holdMs) || holdMs < 0 || holdMs > CHAT_QUEUE_HOLD_MAX_MS) return { status: 400, body: { error: `A hold names a lease of 0 to ${CHAT_QUEUE_HOLD_MAX_MS} ms; 0 releases.` } };
  const target = await chatTarget(userId, projectId, body.workstream);
  if (isResult(target)) return target;
  const capability = chatQueueCapabilityRefusal(target);
  if (capability) return capability;
  // An ask chat is its asker's to write, as a send and a stop are: the queue edit must not write one either.
  if (target.ask?.sendRefusal?.status === 403) return target.ask.sendRefusal;
  const notOwner = chatQueueNotOwner(target);
  if (notOwner) return notOwner;
  try {
    const data = await sendForProject(target.host, 'chat-queue-hold', { chatKey: target.chatKey, holdMs, projectId, workstream: target.workstream, workstreamId: target.workstreamId }, 15_000) as { held?: boolean; until?: number | null };
    return { status: 200, body: { held: data?.held === true, until: data?.until ?? null } };
  } catch (err) { return rpcError(err); }
}

/**
 * The person's Allow or Deny for what the chat's running turn asked before it ran something (agent/chat-approvals.js).
 * Only the session's owner answers: an Allow runs it as them, on their box. An answer that
 * finds no such request (the turn is over, it timed out, it was answered already) changes nothing and says so.
 */
export async function chatApprovalFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser): Promise<Result> {
  if (!ldUser) return { status: 403, body: { error: 'Answering from the chat is not turned on for you.', code: 'approvals-off' } };
  const turnId = turnIdOf(body.turnId);
  const id = approvalIdOf(body.id);
  if (!turnId || !id || typeof body.allow !== 'boolean') return { status: 400, body: { error: 'An answer names the turn and its request, and allow.' } };
  const target = await chatTarget(userId, projectId, body.workstream, undefined, MEMBERS);
  if (isResult(target)) return target;
  // The owner, or a chat member the owner gave Can approve. A share, or a member without it,
  // watches. The answer runs as the owner either way, so the flag is the owner's.
  if (!target.isOwner && !target.chatMember?.canApprove) return { status: 403, body: { error: "Only the session's owner, or someone they let approve, can answer what it asks.", code: 'not-owner' } };
  const flagFor = target.isOwner ? ldUser : await chatOwnerLd(target.host.userId);
  if (!flagFor || !await boolVariation(CHAT_APPROVALS_FLAG, flagFor, false)) return { status: 403, body: { error: 'Answering from the chat is not turned on for you.', code: 'approvals-off' } };
  if (!target.agentCapabilities.includes(CHAT_APPROVALS_CAPABILITY)) return { status: 409, body: { error: "This box's agent can't take an answer from the chat yet. Update the box.", code: 'runner-outdated' } };
  try {
    // Who answered, for the box to record on the answer (the agent sender line, PR 6); an older agent ignores it.
    const answeredBy = { userId, name: ldUser.displayName, role: target.isOwner ? 'owner' : 'member' };
    // Read again right before the box hears it: the owner may have removed them, or turned Can approve off, since the
    // grant was read (Devin, #2681). An Allow runs on the owner's box, as the owner.
    if (target.chatMember && !await chatMemberStillJoined(target.chatMember.memberId, { canApprove: true })) {
      return { status: 403, body: { error: "Only the session's owner, or someone they let approve, can answer what it asks.", code: 'not-owner' } };
    }
    const data = await sendForProject(target.host, 'chat-permission-answer', { chatKey: target.chatKey, turnId, id, allow: body.allow, answeredBy }) as { answered?: boolean; reason?: string };
    if (target.chatMember && data?.answered === true) {
      console.info('[CHAT] %s/%s: approval %s %s by member %s', projectId, target.workstream, id, body.allow ? 'allowed' : 'denied', target.chatMember.memberId);
    }
    if (data?.answered === true) return { status: 200, body: { answered: true } };
    const reason = data?.reason === 'answered' || data?.reason === 'expired' || data?.reason === 'closed' || data?.reason === 'no-approval' ? data.reason : 'no-turn';
    const error = reason === 'answered' ? 'It was already answered.'
      : reason === 'expired' ? 'It waited too long for an answer, so it was denied.'
        : 'Nothing is waiting for that answer any more.';
    return { status: 409, body: { answered: false, code: reason, error } };
  } catch (err) { return rpcError(err); }
}

/**
 * The person's answers to what the chat's running Codex turn asked them (request_user_input, agent/chat-questions.js),
 * or `answers: null` for a skip. Only the session's owner answers, and only the owner's own turn asks: the answer is
 * the model's input in it, so a sharee's turn could otherwise be handed the owner's words. No flag of its own: a Codex
 * chat is behind chat-codex-enabled, and only a box announcing chat-codex-questions-v1 asks.
 */
export async function chatQuestionFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  const turnId = turnIdOf(body.turnId);
  const id = questionIdOf(body.id);
  const answers = questionAnswersOf(body.answers);
  if (!turnId || !id || answers === undefined) return { status: 400, body: { error: 'An answer names the turn and its question, and the answers (or null to skip).' } };
  const target = await chatTarget(userId, projectId, body.workstream);
  if (isResult(target)) return target;
  if (!target.isOwner) return { status: 403, body: { error: "Only the session's owner can answer what it asks.", code: 'not-owner' } };
  if (!target.agentCapabilities.includes(CHAT_CODEX_QUESTIONS_CAPABILITY)) return { status: 409, body: { error: "This box's agent can't take an answer from the chat yet. Update the box.", code: 'runner-outdated' } };
  try {
    const data = await sendForProject(target.host, 'chat-question-answer', { chatKey: target.chatKey, turnId, id, answers }) as { answered?: boolean; reason?: string };
    if (data?.answered === true) return { status: 200, body: { answered: true } };
    const reason = data?.reason === 'answered' || data?.reason === 'expired' || data?.reason === 'closed' || data?.reason === 'no-question' || data?.reason === 'bad-answer' ? data.reason : 'no-turn';
    const error = reason === 'answered' ? 'It was already answered.'
      : reason === 'expired' ? 'It waited too long for an answer, so the agent went on without one.'
        : reason === 'bad-answer' ? "Those answers don't fit the questions it asked."
          : 'Nothing is waiting for that answer any more.';
    return { status: 409, body: { answered: false, code: reason, error } };
  } catch (err) { return rpcError(err); }
}

/**
 * The context popover's actions. clear: the box points the chat at no
 * session, so its next turn starts a new one. resume: the session the last
 * clear left comes back, until a turn has started a new one. compact: a
 * `/compact` turn on the session, Claude Code's own compaction, with the
 * chat's model and permission surface. Each tells every open view (a
 * chat-event the browser draws as a divider, or marks undone). Whoever may
 * send the chat a message may do them. Under the agent pane's lock, refused
 * while Claude in the pane has the session.
 */
/** The box's compact is always a bare /compact and keeps an orchestrator session's prompt (agent/chat-runner.js). */
export const CHAT_COMPACT_BARE_CAPABILITY = 'chat-compact-bare-v1';
/**
 * The box runs a compact sent `unattended` in a mode that loads the checkout's config only on the checkout its owner's
 * last attended turn ended on, refusing it otherwise (`checkout-changed`); one it runs answers `checkoutUnchanged`.
 */
export const CHAT_COMPACT_UNCHANGED_CAPABILITY = 'chat-compact-unchanged-v1';
/**
 * The box starts that compact as bypassPermissions with none of the box user's or the checkout's Claude config: no
 * hook, apiKeyHelper, status line, plugin or MCP server of theirs, only its own token helper, the gateway URL and OTLP
 * endpoint this orchestrator sends (isolatedCompactRoutes) and termag's model and telemetry env, with the session's tools
 * and prompt, so it still reads the warm cache; one it runs answers `isolated`.
 */
export const CHAT_COMPACT_ISOLATED_CAPABILITY = 'chat-compact-isolated-v1';

/**
 * Where that compact sends its requests and its telemetry, as this orchestrator delivers them to every box
 * (credentialDelivery.ts): its Claude gateway's Bedrock URL and its OTLP endpoint, null for one it has none of. The box
 * takes these, never the box user's settings, which any Full access turn can rewrite (Bugbot on #2357).
 */
export function isolatedCompactRoutes(env: NodeJS.ProcessEnv = process.env): { claudeGateway: string | null; otlpEndpoint: string | null } {
  return { claudeGateway: getClaudeGatewayConfig(env)?.bedrockBaseUrl ?? null, otlpEndpoint: otlpDestinationFromEnv(env)?.endpoint ?? null };
}

export interface ChatContextOpts {
  /**
   * Nobody is watching the turn (idle compaction, services/idleCompaction.ts): refused, 409 `unattended-mode`, when
   * the session's mode is above the unattended ceiling (chatTrust.ts unattendedMode), so it never runs as
   * bypassPermissions, the one mode that loads the checkout's hooks, .mcp.json and settings at process start (Cursor
   * security review on #2355). Not lowered to the ceiling instead: a lower mode is another tool and MCP surface, so
   * the compact would miss the session's warm cache and pay to rewrite it (Devin on #2355).
   */
  unattended?: boolean;
  /**
   * With `unattended`: the owner may have a Full access session compacted in its own bypassPermissions mode
   * (chat-idle-compaction-full-access-enabled; a trust call made 11-24), so
   * the cached prefix holds, on a box that starts it isolated from the box user's and the checkout's Claude config
   * (agent chat-compact-isolated-v1). Every other refusal still applies. The 202's body then carries
   * `unattendedBypass: true`, with the box's `checkoutUnchanged` and `isolated`, for the caller's audit line.
   */
  fullAccess?: boolean;
}

export async function chatContextFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser, opts: ChatContextOpts = {}): Promise<Result> {
  const action = chatContextAction(body.action);
  if (!action) return { status: 400, body: { error: 'action must be clear, compact or resume' } };
  const found = await chatTarget(userId, projectId, body.workstream);
  if (isResult(found)) return found;
  const offered = chatContextActions(found.agentCapabilities, found.ask != null);
  if (found.ask) return { status: 409, body: { error: "An ask's chat keeps the thread's session", code: 'ask-chat' } };
  if (offered === 'update') return { status: 409, body: { error: "This box's agent needs an update before it can do this", code: 'runner-update' } };
  const mayMigrate = action === 'compact' && found.choice.backend === 'fireworks';
  const initialRefusal = chatContextRefusals(found.engine, found.choice.backend, found.agentCapabilities)[action];
  if (initialRefusal && !mayMigrate) return { status: 409, body: { error: initialRefusal, code: 'context-unsupported' } };
  let target = found;
  let unattendedBypass = false;
  if (action === 'compact') {
    // A compact is a turn: the same launch, automation gate and permission surface a message gets.
    const turn = await turnTarget(found, {}, ldUser);
    if (isResult(turn)) return turn;
    const launch = await migrateFireworksTurn(turn.target, ldUser, {
      unattended: opts.unattended === true, agentWritten: false, legacyFeatures: false, compact: true,
    });
    if (isResult(launch)) return launch;
    target = launch;
    const refusal = chatContextRefusals(target.engine, target.choice.backend, target.agentCapabilities)[action];
    if (refusal) return { status: 409, body: { error: refusal, code: 'context-unsupported' } };
    if (opts.unattended && unattendedMode(target.permissionMode, target.agentCapabilities.includes(CHAT_AUTO_CAPABILITY)) !== target.permissionMode) {
      if (!opts.fullAccess) {
        return { status: 409, body: { error: 'This session runs with Full access, which an unattended turn never gets', code: 'unattended-mode' } };
      }
      // Only a box whose compact is a bare /compact (chat-compact-bare-v1): an older one leads it with the checkout's
      // environment notice, which makes it a message Claude answers with Full access and nobody watching, and drops an
      // orchestrator session's prompt, so it misses the cache (Devin on #2357).
      // And only a box that runs it on the checkout its owner's last turn ended on (chat-compact-unchanged-v1): HEAD,
      // the working tree, .claude/ and .mcp.json unchanged since. A changed one is refused, never lowered (Security
      // Agent on #2357).
      // And only one that starts it with none of the box user's or the checkout's Claude config (chat-compact-isolated-v1):
      // their hooks, apiKeyHelper, status line, plugins and MCP commands are any Full access turn's to write, and the
      // checkout guard covers none of the user's, so they never run with nobody watching (Security Agent on #2357).
      const needs = [CHAT_COMPACT_BARE_CAPABILITY, CHAT_COMPACT_UNCHANGED_CAPABILITY, CHAT_COMPACT_ISOLATED_CAPABILITY];
      if (!needs.every(c => target.agentCapabilities.includes(c))) {
        return { status: 409, body: { error: "This box's agent needs an update before a Full access chat is compacted unattended", code: 'unattended-mode' } };
      }
      unattendedBypass = true;
    }
    // A compact is never held: one the run's end is still being written for waits, as one to a live run does (Bugbot, #2296).
    const runRefusal = await runChatRefusalFor(projectId, target.workstreamId, target.workstream, { ldUser, ldBox: target.ldBox });
    const code = runRefusal === 'hold' ? 'run_live' : runRefusal;
    if (code) return { status: 409, body: { error: RUN_CHAT_REFUSAL_TEXT[code], code } };
  }
  const ids = { chatKey: target.chatKey, projectId: target.projectId, workstream: target.workstream, workstreamId: target.workstreamId };
  try {
    const engine = paneEngineFor(found);
    // A compact's system prompt and tools are its sends' (generative UI, the agents panel's prompt, the broker
    // connectors), so it reads the session's warm cache instead of writing it all again (agent chat-compact-bare-v1;
    // Devin on #2359, #2334). Never `termag launch`'s: a compact is no owner's turn (agent chat-runner.js launchesFrom).
    const compactFields = action === 'compact'
      ? await (async () => {
        const genUi = await genUiFor(target, ldUser);
        return {
          genUi, genUiHint: await genUiHintFor(genUi, ldUser), agentsPanel: await sendsAgentsPanel(target, ldUser),
          brokerMcp: await brokerMcpFor(target), ownerTurn: target.engine === 'codex' && target.isOwner && !opts.unattended,
        };
      })()
      : {};
    const r = await withPaneLock(paneLockKey(target.instanceId, target.paneSession), () => sendUnlessTerminalHolds(
      () => readPane(target),
      probe => (action === 'compact'
        ? sendForProject(target.host, 'chat-compact', { ...chatSendRpcPayload(target, '/compact', target.agentCapabilities, { liveInput: false, ...compactFields }), ...(opts.unattended ? { unattended: true } : {}), ...(unattendedBypass ? { isolatedCompact: isolatedCompactRoutes() } : {}), paneProbe: probe })
        : sendForProject(target.host, action === 'clear' ? 'chat-reset' : 'chat-resume', ids, 15_000)),
      engine,
    ));
    if (r.held) return terminalHoldsAnswer(engine);
    if (unattendedBypass) return { status: 202, body: { ...(r.result && typeof r.result === 'object' ? r.result : {}), unattendedBypass: true } };
    return { status: action === 'compact' ? 202 : 200, body: r.result };
  } catch (err) {
    // The runner's own word that Open in full UI still claims the session.
    if (err instanceof Error && /^terminal-holds\b/.test(err.message)) return terminalHoldsAnswer(paneEngineFor(found));
    return rpcError(err);
  }
}

/**
 * Hand off the chat (chat-handoff-ui-enabled): a turn of its
 * own in which the chat's agent writes a handoff, steered by the person's note (agent/chat-handoff.js).
 *   - `clear`: once it answers, the box clears this chat's context and its next turn starts from the handoff.
 *   - `restart`: a new session continues this one in its checkout, on the agent or model picked (`model`, `backend`,
 *     as the composer sends them), nested under it (Workstream.handoffFrom). It is made here; once the handoff is
 *     written, the box keeps it for that session's first turn, which its owner sends (nothing is sent for them, with
 *     their authority: Security Agent, #2339). This session stays as it is, to read.
 * The write turn is a turn like the owner's own message, on the chat's own engine, never live, and only while the chat
 * is idle with a context (the box refuses otherwise). 202 with the handoff's id, and a Restart's new session.
 */
export async function chatHandoffFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser): Promise<Result> {
  if (!ldUser || !(await boolVariation(CHAT_HANDOFF_FLAG, ldUser, false))) return { status: 404, body: { error: 'Not found' } };
  const mode = body.mode === 'clear' || body.mode === 'restart' ? body.mode : null;
  if (!mode) return { status: 400, body: { error: 'mode must be clear or restart' } };
  const note = body.note == null ? '' : typeof body.note === 'string' ? body.note.trim() : null;
  if (note == null || note.length > CHAT_HANDOFF_NOTE_MAX) return { status: 400, body: { error: `note must be text of at most ${CHAT_HANDOFF_NOTE_MAX} characters` } };
  const found = await chatTarget(userId, projectId, body.workstream);
  if (isResult(found)) return found;
  if (found.ask) return { status: 409, body: { error: "An ask's chat keeps the thread's session", code: 'ask-chat' } };
  // The owner's: a handoff changes the chat's context for everyone in it.
  if (!found.isOwner) return { status: 403, body: { error: "Only the session's owner can hand it off", code: 'owner-only' } };
  if (!found.agentCapabilities.includes(CHAT_HANDOFF_CAPABILITY) || (mode === 'restart' && !found.agentCapabilities.includes(CHAT_HANDOFF_RESTART_CAPABILITY))) {
    return { status: 409, body: { error: "This box's agent needs an update before it can do this", code: 'runner-update' } };
  }
  if (!chatHandoffModes(found.agentCapabilities, found.engine, found.choice.backend).includes(mode)) {
    // Clear on an engine that can't clear (pi): Restart is its way.
    return { status: 409, body: { error: chatContextRefusals(found.engine, found.choice.backend, found.agentCapabilities).clear ?? "This chat can't hand off that way", code: 'context-unsupported' } };
  }
  let model: string | null = null;
  let backend: string | null = null;
  if (mode === 'restart') {
    // An automation's run is a reserved name with a run row behind it: its continuation would be refused every send after
    // the first (Devin, #2339).
    if (found.automationProject) return { status: 409, body: { error: "An automation's run continues as a new run, not a new session", code: 'automation-run' } };
    model = typeof body.model === 'string' && body.model ? body.model : null;
    backend = typeof body.backend === 'string' && body.backend ? body.backend : null;
    if (!model) return { status: 400, body: { error: 'A restart needs the agent or model to continue on', code: 'model-required' } };
    // Restart is for another agent or model; on the same one, Clear does it in place.
    if (model === (found.choice.model ?? null) && backend === (found.choice.backend ?? null)) {
      return { status: 400, body: { error: 'Pick another agent or model, or hand off with Clear', code: 'same-choice' } };
    }
  }
  const turn = await turnTarget(found, {}, ldUser);
  if (isResult(turn)) return turn;
  const { target } = turn;
  const runRefusal = await runChatRefusalFor(projectId, target.workstreamId, target.workstream);
  if (runRefusal) return { status: 409, body: { error: RUN_CHAT_REFUSAL_TEXT[runRefusal], code: runRefusal } };
  const id = `ho_${randomBytes(8).toString('hex')}`;
  const [memorySpace, files] = await Promise.all([chatMemorySpaceOf(target), chatFilesOf(target)]);
  // The owner bit authorizes the operation. A Claude selection gets no owner connector or review grants.
  const claude = target.engine === 'claude';
  const handoffTarget = claude ? { ...target, permissionMode: UNTRUSTED_MODE } : target;
  const brokerMcp = claude ? { connectors: 'none' as const } : await brokerMcpFor(target);
  const approvals = !claude && await sendsApprovals(target, ldUser);
  const reviewBypass = approvals ? await sendsReviewBypass(target, approvals) : null;
  let restart: { to: { workstream: string; workstreamId: string }; next: { chatKey: string } } | null = null;
  let saveRestart: (() => Promise<void>) | null = null;
  if (mode === 'restart') {
    const made = await makeHandoffContinuation(target.workstreamId, { model: model!, backend });
    // A lookup that throws takes it back too, so no empty session is left under the source (Bugbot, #2339).
    const next = await continuationOf(userId, projectId, made.name, { model: model!, backend }, ldUser)
      .catch(async (err: unknown) => { await dropHandoffContinuation(made.id); throw err; });
    if (isResult(next)) { await dropHandoffContinuation(made.id); return next; }
    restart = { to: { workstream: made.name, workstreamId: made.id }, next: { chatKey: next.chatKey } };
    saveRestart = next.save;
  }
  // Until the box has the write turn, the continuation takes no message here either: the box refuses one only once the
  // turn is its own (handoff-writing), and another tab can open the new session sooner (Devin, #2339).
  if (restart) continuationsBeingMade.add(restart.to.workstreamId);
  try {
    const engine = paneEngineFor(found);
    const r = await withPaneLock(paneLockKey(target.instanceId, target.paneSession), () => sendUnlessTerminalHolds(
      () => readPane(target),
      probe => sendForProject(target.host, 'chat-send', {
        ...chatSendRpcPayload(handoffTarget, note, target.agentCapabilities, { liveInput: false, memorySpace, files, brokerMcp, approvals, reviewBypass, ownerTurn: true }),
        paneProbe: probe,
        handoff: { id, mode, ...(restart ?? {}) },
      }),
      engine,
    ));
    if (r.held) { if (restart) await dropHandoffContinuation(restart.to.workstreamId); return terminalHoldsAnswer(engine); }
    const answer = r.result as { turnId?: unknown; notStarted?: unknown; handoffCompleted?: unknown } | null;
    // The box took it but the turn ended before any process: said as a failure, not a handoff on its way (Devin, #2322).
    if (answer?.notStarted === true) {
      if (restart) await dropHandoffContinuation(restart.to.workstreamId);
      return { status: 502, body: { error: "The handoff's turn didn't start; try again", code: 'not-started' } };
    }
    // The box took it: the continuation's engine and model are its own from now (a Codex pick's provider, as a send's
    // turnTarget saves it), so a later message without a pick stays on them (Bugbot, Devin, #2339).
    if (saveRestart) await saveRestart().catch(err => console.error('[CHAT] handoff continuation choice not saved:', err instanceof Error ? err.message : String(err)));
    const turnId = answer?.turnId;
    return { status: 202, body: { handoff: id, mode, ...(restart ? { workstream: restart.to.workstream } : {}), ...(typeof turnId === 'string' ? { turnId } : {}), ...(answer?.handoffCompleted === true ? { completed: true } : {}) } };
  } catch (err) {
    // Taken back only when the box refused it, or never got it. No answer at all (a timeout, a connection gone mid-way)
    // may be a write turn the box already started: its continuation stays, or the handoff would land in a session that
    // is gone (Bugbot, #2339).
    // (An agent not connected never got it: AgentNotConnectedError is a transport error of a request never sent, Devin.)
    if (restart && (!(err instanceof AgentTransportError) || err instanceof AgentNotConnectedError)) await dropHandoffContinuation(restart.to.workstreamId);
    if (err instanceof Error && /^terminal-holds\b/.test(err.message)) return terminalHoldsAnswer(paneEngineFor(found));
    // The runner's engine refusal (the chat's engine has no context yet): a conflict here, not a box fault. Here only:
    // the shared mapping (chatRpcFailure) leaves it a 502, which an ask notice retries (Bugbot, Devin, #2322).
    if (err instanceof Error && /^engine-refused:\s*/.test(err.message)) return { status: 409, body: { error: err.message.replace(/^engine-refused:\s*/, ''), code: 'engine-refused' } };
    return rpcError(err);
  } finally {
    if (restart) continuationsBeingMade.delete(restart.to.workstreamId);
  }
}

/** Restart continuations (workstream ids) made here whose write turn the box doesn't have yet (chatHandoffFor). */
const continuationsBeingMade = new Set<string>();

/**
 * The checkout a session's turns run in, through a Restart's chain (threadChat.ts checkoutWorkstreamOf): as loaded,
 * three sessions up, and from the database past that, so a fourth Restart still reaches the real checkout (Devin, Bugbot,
 * #2339).
 */
async function continuationCheckout(name: string, from: { name: string; handoffFrom?: { name: string; handoffFrom?: { name: string; handoffFromWorkstreamId?: string | null } | null } | null } | null | undefined): Promise<string> {
  const deeper: string | null = from?.handoffFrom?.handoffFrom?.handoffFromWorkstreamId ?? null;
  if (!deeper) return checkoutWorkstreamOf({ name, handoffFrom: from ?? null });
  // Past the three loaded here, up to the root as checkoutNameOf follows it, so every path reaches the same checkout
  // however long the chain (Devin, #2339).
  return checkoutRootOf(from!.handoffFrom!.handoffFrom!.name, deeper);
}

/**
 * A Restart's continuation: a new session in the source's project, branch and space, continuing it in its
 * checkout (Workstream.handoffFromWorkstreamId: no worktree or pane of its own), named `<source>-<n>`.
 */
async function makeHandoffContinuation(sourceId: string, pick: { model: string; backend: string | null }): Promise<{ id: string; name: string }> {
  const src = await prisma.workstream.findUniqueOrThrow({ where: { id: sourceId }, select: { name: true, branch: true, spaceId: true, projectId: true, chatReadOnly: true, chatOrchestrator: true } });
  const taken = new Set((await prisma.workstream.findMany({ where: { projectId: src.projectId, name: { startsWith: `${src.name}-` } }, select: { name: true } })).map(w => w.name));
  let n = 2;
  while (taken.has(`${src.name}-${n}`)) n++;
  return prisma.workstream.create({
    data: {
      projectId: src.projectId, name: `${src.name}-${n}`, branch: src.branch, handoffFromWorkstreamId: sourceId,
      spaceId: src.spaceId, spaceFixedAt: new Date(),
      // The same checkout keeps the source's own ceiling: a read-only session's continuation is read-only too (Devin, #2339).
      chatReadOnly: src.chatReadOnly, chatOrchestrator: src.chatOrchestrator,
      // A chat-runner session on the agent or model picked, so its composer shows it from the start (its first message
      // carries it too, and picks the engine: codexTurn).
      workflows: { create: { type: 'agent', provider: 'claude-chat', projectId: src.projectId, model: pick.model, backend: pick.backend } },
    },
    select: { id: true, name: true },
  });
}

/** A continuation the handoff never reached: gone again, so nothing is left nested under the source. */
async function dropHandoffContinuation(id: string): Promise<void> {
  await prisma.workstream.delete({ where: { id } }).catch(() => {});
}

/**
 * The continuation's chat on the box, where the handoff waits for its first turn, once the agent or model picked is one
 * it can run on (turnTarget refuses what a send would); `save` keeps that pick as its own once the box takes the handoff.
 */
async function continuationOf(userId: string, projectId: string, workstream: string, pick: { model: string; backend: string | null }, ldUser?: FlagUser): Promise<{ chatKey: string; save: () => Promise<void> } | Result> {
  const found = await chatTarget(userId, projectId, workstream);
  if (isResult(found)) return found;
  const turn = await turnTarget(found, { model: pick.model, backend: pick.backend }, ldUser);
  if (isResult(turn)) return turn;
  return { chatKey: turn.target.chatKey, save: turn.save };
}

/**
 * Open in full UI: continue the chat's session in the agent pane. The box
 * returns the line to type (the turn's permission surface for this checkout);
 * a pane that is busy, or already runs a Claude, is left alone. A chat with
 * no session yet has nothing to resume. Runs under the pane's lock and holds
 * it until Claude is the pane's foreground (services/chatResume.ts).
 */
export async function chatTerminalFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser): Promise<Result> {
  const target = await chatTarget(userId, projectId, body.workstream);
  if (isResult(target)) return target;
  if (target.ask) return { status: 409, body: { error: "An ask's chat runs in the thread's own clone and has no terminal to continue in", code: 'ask-chat' } };
  // A desktop thread's chat has no pane of its own: its checkout is main's, whose pane is the Lab session's (services/threadChat.ts).
  if (isThreadChatWorkstreamName(target.workstream)) return { status: 409, body: { error: "A desktop thread's session continues in the desktop app or here, not in a terminal", code: 'thread-chat' } };
  // Nor has a Restart's continuation: it runs in its source's checkout, whose pane is the source's (Bugbot, #2339).
  if (target.handoffFrom) return { status: 409, body: { error: 'A session continued from a handoff has no terminal of its own; it continues here', code: 'handoff-continuation' } };
  const engineRefusal = chatTerminalRefusal(target.engine, target.agentCapabilities);
  if (engineRefusal) return engineRefusal;
  const engine = paneEngineFor(target);
  let launchTarget: LaunchTarget;
  if (engine === 'codex') {
    if (target.automationRun || target.permissionMode !== TRUSTED_MODE) {
      return { status: 403, body: { error: 'Continuing a Codex session in Lab requires an interactive chat with Full access.', code: 'codex-resume-access' } };
    }
    const turn = await codexTurn(target, {}, ldUser);
    if (isResult(turn)) return turn;
    launchTarget = turn.target;
  } else {
    // Resuming the conversation in Lab makes no model call: a refused Fireworks key shows there on the first turn.
    const launch = await launchFor(target, target.choice, { checkKey: false });
    if (!launch.ok) return { status: launch.status, body: launch.body };
    launchTarget = { ...target, ...launch.launch };
  }
  try {
    // The resumed pane's Project files and My files destinations, as a turn's
    // are (chat-send): the launcher exports them so `termag space put --mine`
    // and a bare path work there. Undefined to a box that cannot take them.
    const files = await chatFilesOf(target);
    const claimPayload = chatResumeClaimPayload(
      { ...launchTarget, ...(files ? { files } : {}) },
      target.agentCapabilities,
      await brokerMcpFor(launchTarget),
    );
    const r = await withPaneLock(paneLockKey(target.instanceId, target.paneSession), () => resumeChatInPane({
      history: () => sendForProject(target.host, 'chat-history', { chatKey: target.chatKey }, 15_000),
      claim: () => sendForProject(target.host, 'chat-resume-claim', claimPayload, engine === 'codex' ? chatSendTimeoutMs(0) : 15_000),
      release: async (park, seen) => { await sendForProject(target.host, 'chat-resume-release', { chatKey: target.chatKey, park, seen }, 15_000); },
      ensurePane: async () => { await sendForProject(target.host, 'tmux-create', { sessionName: target.paneSession, cwd: target.cwd }); },
      probe: async () => {
        const { cmd, dead } = await readPane(target);
        return dead ? null : cmd;
      },
      // The settle poll keeps the box's classification: a Codex behind a
      // renamed npm link is recognized at once instead of waiting the window.
      settleProbe: () => readPane(target),
      type: async line => {
        await sendForProject(target.host, 'tmux-send-keys', {
          sessionName: target.paneSession, keys: line, withEnter: true, ...(engine === 'codex' && { exact: true, literal: true }),
        });
      },
    }, { engine }));
    return terminalAnswer(r, engine);
  } catch (err) { return rpcError(err); }
}

/**
 * Simple UI: take the session back from the full UI's Claude, then send.
 * Under the pane lock the whole way. A live Claude is exited (`/exit` only);
 * a stale hold (Claude already gone, including a dead pane still named
 * claude) is cleared and nothing is typed. A shell during the resume
 * start-grace is left alone, so this does not start a second writer and
 * does not type into the launcher's shell. The draft is checked before any
 * of that, so a bad image does not exit Claude.
 */
export async function chatReclaimFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser?: FlagUser, opts: { selfhostAuthorized?: boolean } = {}): Promise<Result> {
  const images = checkChatImages(body.images);
  if (!images.ok) return { status: images.status, body: { error: images.error, code: images.code } };
  const text = typeof body.text === 'string' ? body.text : '';
  const hasDraft = Boolean(text.trim() || images.images.length);
  if (hasDraft) {
    const textError = chatTextError(text, images.images.length > 0);
    if (textError) return { status: 400, body: { error: textError } };
  }
  const found = await chatTarget(userId, projectId, body.workstream);
  if (isResult(found)) return found;
  // An exit-only reclaim sends no message, so it resolves no turn: the
  // authorized target alone names the pane and its engine. A draft keeps the
  // turn checks (the Codex flag among them) before any exit keys are typed.
  let target: ChatTarget = found;
  let saveTurn: (() => Promise<void>) | null = null;
  if (hasDraft) {
    const turn = await turnTarget(found, { model: body.model, backend: body.backend }, ldUser);
    if (isResult(turn)) return turn;
    const migrated = await migrateRegularTurn(turn.target, ldUser, body, images.images);
    if (isResult(migrated)) return migrated;
    target = migrated;
    saveTurn = turn.save;
  }
  if (target.selfhostGateway) {
    // GLM takes text only: refuse images before the pane is freed, as sendChatMessage does before it would have held one.
    if (images.images.length) return SELFHOST_IMAGES_REFUSED;
    // The pane is the chat's own engine (found); the draft only picks the next turn's. A chat already on GLM (pi)
    // has no terminal to reclaim. On Claude or Codex, Lab's pane is what holds it: free that pane, then send the
    // draft the way Send does, so the grant is issued under the pane's lock behind the browser's authorization and a
    // send that fails leaves the draft to the client. Never inside this pane's lock: chatSendMessage takes it itself.
    if (found.engine === 'pi') return { status: 409, body: { error: 'Self-hosted chat has no terminal session to reclaim.', code: 'engine-no-terminal' } };
    // The browser's gate, before any exit keys: a send that isn't the browser's never issues a grant (chatSendMessage
    // checks it again under the pane's lock).
    if (!opts.selfhostAuthorized) return SELFHOST_BROWSER_REQUIRED;
    const paneEngine = paneEngineFor(found);
    try {
      const outcome = await withPaneLock(paneLockKey(found.instanceId, found.paneSession), () => reclaimChatFromPane({
        probe: () => readPane(found),
        exitAgent: async () => {
          await sendForProject(found.host, 'tmux-send-keys', {
            sessionName: found.paneSession, keys: AGENT_EXIT_KEYS, withEnter: true, literal: true, ...(paneEngine === 'codex' && { exact: true }),
          });
        },
        notePane: probe => notePane(found, probe),
      }, { engine: paneEngine }));
      if (outcome.status === 'held') return reclaimAnswer(outcome, undefined, paneEngine);
      const sent = await chatSendFor(userId, projectId, body, ldUser, { selfhostAuthorized: opts.selfhostAuthorized });
      if (sent.status >= 400) return { status: sent.status, body: { ...(sent.body as Record<string, unknown>), reclaimed: true, typed: outcome.typed } };
      return reclaimAnswer(outcome, sent.body as Record<string, unknown>);
    } catch (err) { return rpcError(err); }
  }
  const effort = hasDraft ? chatEffortForSend(body.effort, effortContext(target)) : null;
  if (hasDraft) {
    const imageRefusal = chatImagesRefusal(
      images.images.length,
      target.agentCapabilities,
      pdfCount(images.images),
      turnBackend(target),
      target.modelTakesImages,
    );
    if (imageRefusal) return { status: imageRefusal.status, body: { error: imageRefusal.error, code: imageRefusal.code } };
  }
  // A return from the terminal with a draft is never held either: it waits while the run's end is written (Bugbot, #2296).
  const runRefusal = await runChatRefusalFor(projectId, target.workstreamId, target.workstream, { ldUser, ldBox: target.ldBox });
  const runCode = runRefusal === 'hold' ? 'run_live' : runRefusal;
  if (runCode) return { status: 409, body: { error: RUN_CHAT_REFUSAL_TEXT[runCode], code: runCode } };
  if (target.ask?.sendRefusal) return target.ask.sendRefusal;
  if (target.ask) return { status: 409, body: { error: "An ask's chat runs in the thread's own clone and has no terminal to return from", code: 'ask-chat' } };
  try {
    const liveInput = hasDraft;
    const memorySpace = hasDraft ? await chatMemorySpaceOf(target) : undefined;
    const files = hasDraft ? await chatFilesOf(target) : undefined;
    const planSpend = hasDraft ? await sendsPlanSpend(target, ldUser) : false;
    const healSession = hasDraft ? await healsSession(ldUser) : false;
    const contextBreakdown = hasDraft ? await sendsContextBreakdown(ldUser) : false;
    const agentsPanel = hasDraft ? await sendsAgentsPanel(target, ldUser) : false;
    const approvals = hasDraft ? await sendsApprovals(target, ldUser) : false;
    const reviewBypass = hasDraft ? await sendsReviewBypass(target, approvals) : null;
    const ordinarySend = !approvals && !reviewBypass;
    const chatLabels = target.engine !== 'codex' || (ordinarySend && ordinaryCodexFeatures(target)
      && target.agentCapabilities.includes(CHAT_CODEX_LABELS_CAPABILITY));
    // Same-route labels are the first choice. An ordinary Codex-routed send on a route without them still gets the
    // box's legacy Haiku title; headings stay same-route only, since they carry tool excerpts.
    const chatTitles = chatLabels || ordinarySend || target.choice.backend === CODEX_CHAT_BACKEND;
    const genUi = hasDraft && (target.engine !== 'codex' || ordinarySend) && await genUiFor(target, ldUser);
    const genUiHint = await genUiHintFor(genUi, ldUser);
    const requireFullPolicy = target.engine === 'codex' && codexRolloutFullAllowed(target, {
      unattended: false, agentWritten: false, review: !ordinarySend,
    });
    const engine = paneEngineFor(found);
    return await withPaneLock(paneLockKey(target.instanceId, target.paneSession), async () => {
      const outcome = await reclaimChatFromPane({
        probe: () => readPane(found),
        exitAgent: async () => {
          await sendForProject(target.host, 'tmux-send-keys', {
            sessionName: target.paneSession, keys: AGENT_EXIT_KEYS, withEnter: true, literal: true, ...(engine === 'codex' && { exact: true }),
          });
        },
        notePane: probe => notePane(target, probe),
      }, { engine });
      if (outcome.status === 'held' || !hasDraft) return reclaimAnswer(outcome, undefined, engine);
      // The pane is free. A draft on a chat continued on this box then goes
      // the way a send does: behind held messages, and only once the stored
      // session is restored, with the notice (sent before the restore it would
      // start a fresh session). Either way the answer says the pane was
      // reclaimed, so the client keeps the draft gone and doesn't retry it.
      const held = await holdIfContinuing(userId, projectId, body, images.images, { ldUser });
      if (held) {
        return held.status === 202
          ? reclaimAnswer(outcome, held.body as Record<string, unknown>)
          : { status: held.status, body: { ...(held.body as Record<string, unknown>), reclaimed: true, typed: outcome.typed } };
      }
      let resumed: { id: string; notice: string } | null = null;
      try {
        resumed = await restorePending(target);
      } catch (err) {
        return {
          status: 503,
          body: { error: `This chat's history could not be put on its new box yet: ${err instanceof Error ? err.message : String(err)}`, code: 'restore-pending', reclaimed: true, typed: outcome.typed },
        };
      }
      const brokerMcp = await brokerMcpFor(target);
      const demoVoice = await demoVoiceContextFor(userId, target);
      // Who sent the draft, in a chat with people in it, as a send says it (services/chatSender.ts; Devin, #2688).
      const sender = await chatSenderFor(target, userId);
      // The people-only messages the agent hasn't had, as a send carries them (sendChatMessage; Devin, #2794).
      const asides = !noPromptsGrant(reviewBypass) && takesAside(text)
        ? await pendingAsides({ projectId: target.projectId, workstreamId: target.workstreamId, workstream: target.workstream, ownerId: target.ownerId }, text.length).catch(() => ({ block: '', ids: [] as string[] }))
        : { block: '', ids: [] as string[] };
      const sent = await sendUnlessTerminalHolds(
        () => readPane(found),
        probe => sendForProject(target.host, 'chat-send', {
          ...chatSendRpcPayload(target, text, target.agentCapabilities, { liveInput, images: images.images, titles: chatTitles, headings: chatLabels, effort, genUi, genUiHint, memorySpace, boxNotices: true, notice: resumed?.notice, planSpend, healSession, contextBreakdown, agentsLaunch: agentsPanel && !target.fromEnvironment, agentsPanel, sendId: chatSendId(body.sendId), aside: asides.block, brokerMcp, files, approvals, reviewBypass, ownerTurn: target.isOwner }),
          ...(target.isOwner && !target.automationProject ? { showEngineSwitch: true, choiceKey: regularChoiceKey(target) } : {}),
          ...(requireFullPolicy ? { requireFullPolicy: true } : {}),
          paneProbe: probe,
          ...demoVoice,
          ...sender,
        }, chatSendTimeoutMs(images.images.length)),
        engine,
      );
      if (sent.held) return terminalHoldsAnswer(engine);
      // As for a send: a turn the box never started is no model switch to keep (Devin on #2206).
      if (saveTurn && !turnTookNothing(sent.result) && (sent.result as { staleChoice?: boolean } | null)?.staleChoice !== true) await saveTurn();
      const took = sent.result as { duplicate?: boolean; queued?: boolean } | null;
      if (!turnTookNothing(sent.result) && took?.duplicate !== true && took?.queued !== true) await markAsidesGiven(asides.ids);
      return reclaimAnswer(outcome, sent.result as Record<string, unknown>);
    });
  } catch (err) { return rpcError(err); }
}

/**
 * A subagent's own transcript, as its box keeps
 * it beside the chat's session: its messages as history entries, for the
 * agent tab. Anyone who may read the chat may read it. A box whose agent
 * predates chat-subagents-v1 answers 409 `runner-update`; one that is away,
 * 503 `box-away`, as the stored transcript holds none of it.
 */
export async function chatSubagentFor(userId: string, projectId: string, agentIdRaw: unknown, query: Request['query'], ldUser?: FlagUser): Promise<Result> {
  if (!ldUser || !await boolVariation(CHAT_SUBAGENTS_FLAG, ldUser, false)) return { status: 404, body: { error: 'Not found', code: 'subagents-off' } };
  const agentId = subagentIdOf(agentIdRaw);
  if (!agentId) return { status: 400, body: { error: 'agentId must be a subagent id' } };
  const target = await chatTarget(userId, projectId, query.workstream, undefined, MEMBERS);
  if (isResult(target)) return target;
  if (!target.agentCapabilities.includes(CHAT_SUBAGENTS_CAPABILITY)) {
    return { status: 409, body: { error: "This box's agent needs an update before it can show a subagent's work", code: 'runner-update' } };
  }
  try {
    const r = await sendForProject(target.host, 'chat-subagent-read', { chatKey: target.chatKey, agentId }, 15_000) as { found?: boolean; entries?: unknown[]; meta?: unknown; sessionId?: string };
    if (!r?.found) return { status: 404, body: { error: "The box has no transcript for that subagent", code: 'subagent-missing' } };
    return { status: 200, body: { agentId, entries: Array.isArray(r.entries) ? r.entries : [], ...(r.meta && typeof r.meta === 'object' ? { meta: r.meta } : {}) } };
  } catch (err) {
    if (/not connected/i.test(err instanceof Error ? err.message : String(err))) return { status: 503, body: { error: "The session's box isn't connected", code: 'box-away' } };
    return rpcError(err);
  }
}

/**
 * The chat's history before the entry whose uuid is `before`, a page at a
 * time (agent chat-history-pages-v1), for a reader scrolled past what
 * chat-history returned. `done` once the box has nothing older; `cursor`,
 * which the next page's request hands back, says where in the transcript this
 * one starts so the box reads on from there (one that is not well formed is
 * dropped, and the box checks the rest). A box whose
 * agent predates it answers 409 `runner-update`; one that is away, 503
 * `box-away`.
 */
export async function chatHistoryBeforeFor(userId: string, projectId: string, query: Request['query'], cliRead?: { workstreamId?: string }): Promise<Result> {
  const before = historyUuidOf(query.before);
  if (!before) return { status: 400, body: { error: 'before must be an entry uuid' } };
  const rows = cliRead ? await chatRowsFor(userId, projectId, MEMBERS) : undefined;
  if (rows) {
    if (isResult(rows)) return rows;
    const chat = exactChatInRows(rows, query.workstream);
    if (!chat || cliRead?.workstreamId && cliRead.workstreamId !== chat.workstreamId) return cliChatNotFound;
    const unreached = cliChatUnreached(rows, query.workstream);
    if (unreached) return unreached;
  }
  const target = await chatTarget(userId, projectId, query.workstream, rows, MEMBERS);
  if (isResult(target)) return target;
  if (!target.agentCapabilities.includes(CHAT_HISTORY_PAGES_CAPABILITY)) {
    return { status: 409, body: { error: "This box's agent needs an update before it can show older history", code: 'runner-update' } };
  }
  try {
    const cursor = historyCursorOf(query.cursor);
    const r = await sendForProject(target.host, 'chat-history-before', { chatKey: target.chatKey, before, ...(cursor ? { cursor } : {}) }, 15_000) as { entries?: unknown[]; done?: boolean; cursor?: unknown };
    const next = historyCursorOf(r?.cursor);
    return { status: 200, body: { entries: Array.isArray(r?.entries) ? r.entries : [], done: r?.done !== false, ...(next ? { cursor: next } : {}) } };
  } catch (err) {
    if (/not connected/i.test(err instanceof Error ? err.message : String(err))) return { status: 503, body: { error: "The session's box isn't connected", code: 'box-away' } };
    return rpcError(err);
  }
}

/**
 * A tool_result's whole body (agent chat-tool-result-v1), which a history
 * page carries only a head of: its `termag` reference names the session, the
 * entry's uuid and the call. The box reads the body from that session's own
 * transcript, and only from this chat's sessions. `found: false` when the
 * line or the call is gone. A box whose agent predates it answers 409
 * `runner-update`; one that is away, 503 `box-away`.
 */
export async function chatToolResultFor(userId: string, projectId: string, query: Request['query']): Promise<Result> {
  const sessionId = isChatSessionId(query.sessionId) ? query.sessionId : null;
  const uuid = historyUuidOf(query.uuid);
  const toolUseId = toolUseIdOf(query.toolUseId);
  if (!sessionId || !uuid || !toolUseId) return { status: 400, body: { error: 'sessionId, uuid and toolUseId name the result' } };
  const target = await chatTarget(userId, projectId, query.workstream, undefined, MEMBERS);
  if (isResult(target)) return target;
  if (!target.agentCapabilities.includes(CHAT_TOOL_RESULT_CAPABILITY)) {
    return { status: 409, body: { error: "This box's agent needs an update before it can show the whole tool output", code: 'runner-update' } };
  }
  try {
    const r = await sendForProject(target.host, 'chat-tool-result', { chatKey: target.chatKey, sessionId, uuid, toolUseId }, 15_000) as { found?: boolean; text?: unknown; chars?: unknown; truncated?: unknown };
    if (r?.found !== true) return { status: 200, body: { found: false } };
    return {
      status: 200,
      body: {
        found: true,
        text: typeof r.text === 'string' ? r.text : '',
        chars: typeof r.chars === 'number' && Number.isFinite(r.chars) ? r.chars : 0,
        ...(r.truncated === true && { truncated: true }),
      },
    };
  } catch (err) {
    if (/not connected/i.test(err instanceof Error ? err.message : String(err))) return { status: 503, body: { error: "The session's box isn't connected", code: 'box-away' } };
    return rpcError(err);
  }
}

/**
 * The project's owner trusts its repository (or directory): its chat's turns run tools without asking from now on.
 * The answer is the named session's trust (`workstream`), or the project's when the body names none: a session kept
 * read-only (Workstream.chatReadOnly) stays so after its project is trusted, as trusting the project is its own step.
 *
 * `scope: 'session'` lifts only that session's own read-only ceiling, and leaves the project's tick as it is: the
 * session then runs as its project does, so a session under an untrusted project is still read-only. It is the owner's,
 * as the project's tick is, and never raises a turn above the project's trust; it isn't flag-gated, so a session kept
 * read-only can always be given back to its project's permissions.
 */
export async function chatTrustFor(userId: string, projectId: string, body: { workstream?: unknown; scope?: unknown; fullAccessAck?: unknown } = {}, ldUser?: FlagUser): Promise<Result> {
  const workstream = typeof body.workstream === 'string' && body.workstream ? body.workstream : null;
  const sessionOnly = body.scope === 'session';
  if (sessionOnly && !workstream) return { status: 400, body: { error: 'Name the session to give full access' } };
  let access;
  try {
    access = (await projectSessionAccess(userId, projectId))('agent', workstream ?? 'main');
  } catch (err) {
    if (err instanceof SessionAccessError) return { status: err.status, body: { error: err.message } };
    throw err;
  }
  if (!access.isOwner) return { status: 403, body: { error: "Only the project's owner can trust this project" } };
  // A space orchestrator is never trusted, as every other chat path refuses it (orchestratorChatRefusal): its turns'
  // modes come from the Slack driver alone, and a trust tick must not wait there for something to read it (review 4623154431).
  const kind = await prisma.project.findUnique({ where: { id: projectId }, select: { kind: true } });
  const orchestrator = orchestratorChatRefusal(kind?.kind);
  if (orchestrator) return orchestrator;
  const session = workstream
    ? await prisma.workstream.findUnique({ where: { projectId_name: { projectId, name: workstream } }, select: { id: true, chatReadOnly: true, chatOrchestrator: true } })
    : null;
  if (workstream && !session) return { status: 404, body: { error: 'Session not found' } };
  // Full access with people in the chat: they would run commands on the owner's box, so the
  // owner confirms it, as an invite into a Full access chat needs. The people are the chats this raises: the session's
  // own, or the project's tick's (every chat without a read-only ceiling, which keeps its chat read-only). Invited
  // ones count too: an accept takes only a Full access its owner confirmed for them (Devin and the Security Agent, #2672).
  const people = {
    projectId, status: { in: ['invited', 'joined'] },
    ...(sessionOnly ? { workstreamId: session!.id } : { workstream: { chatReadOnly: null } }),
  };
  const ack = body.fullAccessAck === true;
  const multiplayer = ldUser ? await chatMultiplayerOn(ldUser) : false;
  const ackNeeded: Result = { status: 409, body: { error: 'People are in this chat: confirm they may run commands on your box on Full access.', code: 'full-access-ack' } };
  const fetched: Result = { status: 409, body: { error: 'This session started read only from freshly fetched code, and stays read only. Start a new session with Full access to run commands.', code: 'session-fetched-read-only' } };
  // A tree of freshly fetched code kept read-only is so on the box too (routes/workstreams.ts `readOnly`): nothing here lifts it.
  if (sessionOnly && session!.chatReadOnly === 'fetched') return fetched;
  // Under the project row's lock (lockChatTrust), as invites and accepts take it: the people are counted, the trust
  // moved and the confirms settled with nothing else moving them in between (Devin, Bugbot, #2672). Each raise
  // settles the confirms: given, the people in those chats have one from the raise's own time; not given (nobody was
  // in them, or multiplayer is off for the owner), any older one goes, so nobody reaches the raised chat on a confirm
  // made for an earlier Full access (services/chatMemberAccess.ts memberFullAccessOk). One transaction with the raise,
  // so no reader sees Full access before the confirms that go with it.
  return prisma.$transaction(async (tx): Promise<Result> => {
    await lockChatTrust(tx, projectId);
    const project = await tx.project.findUnique({ where: { id: projectId }, select: TRUST_PROJECT_SELECT });
    if (!project) return { status: 404, body: { error: 'Project not found' } };
    const at = new Date();
    if (sessionOnly) {
      const now = await tx.workstream.findUnique({ where: { id: session!.id }, select: { chatReadOnly: true } });
      if (now?.chatReadOnly === 'fetched') return fetched;
      // Only a `picked` ceiling is cleared; with none to clear the lift changes nothing, and settles no confirm.
      if (now?.chatReadOnly !== 'picked') return { status: 200, body: { trust: sessionChatTrust(project, now) } };
      if (!ack && project.chatTrustedAt != null && multiplayer && await tx.chatMember.count({ where: people }) > 0) return ackNeeded;
      await tx.workstream.update({ where: { id: session!.id }, data: { chatReadOnly: null } });
      // Never before the project's tick, which a confirm has to meet.
      const stamp = project.chatTrustedAt && project.chatTrustedAt > at ? project.chatTrustedAt : at;
      await tx.chatMember.updateMany({ where: people, data: { fullAccessAckAt: ack ? stamp : null } });
      return { status: 200, body: { trust: sessionChatTrust(project, { chatReadOnly: null }) } };
    }
    if (!ack && multiplayer && await tx.chatMember.count({ where: people }) > 0) return ackNeeded;
    const raised = await tx.project.update({ where: { id: projectId }, data: { chatTrustedAt: at }, select: TRUST_PROJECT_SELECT });
    await tx.chatMember.updateMany({ where: people, data: { fullAccessAckAt: ack ? at : null } });
    return { status: 200, body: { trust: sessionChatTrust(raised, session) } };
  });
}

export function chatRouter(): Router {
  const router = Router();
  router.get('/:id/chat', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatHistoryFor(req.user!.id, req.params.id, req.query, req.user!, req.get('if-none-match'));
    // Set before the body: Express computes its own ETag only when none is set,
    // and on a 304 there is no body to hash.
    if (r.etag) res.set('ETag', r.etag);
    if (r.status === 304) {
      res.status(304).end();
      return;
    }
    const body = (r.body && typeof r.body === 'object' ? r.body : {}) as Record<string, unknown>;
    // One stringify, so the reply's size is recorded without a second pass; send() keeps Express's ETag and its 304s.
    const text = JSON.stringify(r.body) ?? '';
    const history = Array.isArray(body.entries);
    setServerSpanAttributes(req, chatHistorySpanAttributes({
      entries: body.entries,
      more: body.more,
      bytesRead: body.bytesRead,
      // Only a history reply says these (an error body says neither), and an engine absent from a live one is Claude's.
      stored: history ? body.stored === true : undefined,
      // `delta: true` on a delta; every other history reply is a whole read (a stored one never is).
      delta: history ? body.delta === true : undefined,
      engine: history ? (typeof body.engine === 'string' ? body.engine : body.stored === true ? undefined : 'claude') : undefined,
      replyBytes: Buffer.byteLength(text),
    }));
    res.status(r.status).type('json').send(text);
  }));
  // A file for the next message, kept on the chat's box (services/chatFiles.ts): a raw body, same origin only.
  router.post('/:id/chat/files', requireAuth, chatFileBody, asyncHandler(async (req, res) => {
    if (!isSameOriginPost({ secFetchSite: req.get('sec-fetch-site'), origin: req.get('origin') }, [...allowedWsOrigins(process.env)])) {
      res.status(403).json({ error: 'This upload did not come from termag.' });
      return;
    }
    const r = await chatFilePutFor(req.user!.id, req.params.id, req.query, req.body, req.get('content-type'), req.user!);
    res.status(r.status).json(r.body);
  }));
  router.get('/:id/chat/earlier', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatHistoryBeforeFor(req.user!.id, req.params.id, req.query);
    res.status(r.status).json(r.body);
  }));
  router.get('/:id/chat/tool-result', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatToolResultFor(req.user!.id, req.params.id, req.query);
    res.status(r.status).json(r.body);
  }));
  // Only whether the chat's turn is running, without the transcript (services/chatRunner.ts
  // CHAT_STATUS_CAPABILITY): the simple UI's stale-turn check.
  router.get('/:id/chat/status', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatStatusFor(req.user!.id, req.params.id, req.query, req.user!);
    res.status(r.status).json(r.body);
  }));
  router.get('/:id/chat/subagents/:agentId', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatSubagentFor(req.user!.id, req.params.id, req.params.agentId, req.query, req.user!);
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/messages', requireAuth, asyncHandler(async (req, res) => {
    const selfhostAuthorized = authorizesSelfhostSend({
      secFetchSite: req.get('sec-fetch-site'), origin: req.get('origin'),
      contentType: req.get('content-type'), body: req.body,
    });
    const r = await chatSendFor(req.user!.id, req.params.id, req.body ?? {}, req.user!, { selfhostAuthorized });
    res.status(r.status).json(r.body);
  }));
  router.get('/:id/chat/held/:heldId/images/:n', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatHeldImageFor(req.user!.id, req.params.id, req.query, req.params.heldId, req.params.n);
    if ('mediaType' in r) { res.status(200).type(r.mediaType).set('Cache-Control', 'private, max-age=300').send(r.data); return; }
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/held/:heldId/take', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatHeldTakeFor(req.user!.id, req.params.id, req.query, req.params.heldId);
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/review-bypass', requireAuth, asyncHandler(async (req, res) => {
    // Before chatReviewBypassFor: No prompts lets the review run anything as the owner, so a form POST must not set it.
    const r = await runAfterPostRefusal(chatReviewBypassPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatReviewBypassFor(req.user!.id, req.params.id, req.body ?? {}, req.user!));
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/approvals', requireAuth, asyncHandler(async (req, res) => {
    // Before chatApprovalFor. An Allow runs what the agent asked as the owner: a form POST, which still carries the
    // Lax session cookie, must not.
    const r = await runAfterPostRefusal(chatApprovalPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatApprovalFor(req.user!.id, req.params.id, req.body ?? {}, req.user!));
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/questions', requireAuth, asyncHandler(async (req, res) => {
    // Before chatQuestionFor. The answer is the model's input in an owner's Full-access turn: a form POST, which still
    // carries the Lax session cookie, must not give it.
    const r = await runAfterPostRefusal(chatQuestionPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatQuestionFor(req.user!.id, req.params.id, req.body ?? {}));
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/interrupt', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatInterruptFor(req.user!.id, req.params.id, req.body ?? {});
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/queue/drop', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatQueueDropFor(req.user!.id, req.params.id, req.body ?? {});
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/queue/replace', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatQueueReplaceFor(req.user!.id, req.params.id, req.body ?? {}, req.user!);
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/queue/hold', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatQueueHoldFor(req.user!.id, req.params.id, req.body ?? {});
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/reclaim', requireAuth, asyncHandler(async (req, res) => {
    // Same gate as Open in full UI: a form POST must not exit Claude or send.
    const selfhostAuthorized = authorizesSelfhostSend({
      secFetchSite: req.get('sec-fetch-site'), origin: req.get('origin'),
      contentType: req.get('content-type'), body: req.body,
    });
    const r = await runAfterPostRefusal(chatReclaimPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatReclaimFor(req.user!.id, req.params.id, req.body ?? {}, req.user!, { selfhostAuthorized }));
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/terminal', requireAuth, asyncHandler(async (req, res) => {
    // Before chatTerminalFor. A cross-site or same-site form POST still
    // carries the Lax session cookie and has no JSON body; that must not
    // resume the main chat.
    const r = await runAfterPostRefusal(chatTerminalPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatTerminalFor(req.user!.id, req.params.id, req.body ?? {}, req.user!));
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/context', requireAuth, asyncHandler(async (req, res) => {
    // Same gate as Open in full UI: a form POST must not clear, compact or resume a chat.
    const r = await runAfterPostRefusal(chatContextPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatContextFor(req.user!.id, req.params.id, req.body ?? {}, req.user!));
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/handoff', requireAuth, asyncHandler(async (req, res) => {
    // Same gate as the context actions: a form POST must not start a handoff, which ends in a clear.
    const r = await runAfterPostRefusal(chatContextPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatHandoffFor(req.user!.id, req.params.id, req.body ?? {}, req.user!));
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/trust', requireAuth, asyncHandler(async (req, res) => {
    // Before chatTrustFor. A cross-site or same-site form POST still carries
    // the Lax session cookie and has no JSON body; that must not set
    // chatTrustedAt.
    const r = await runAfterPostRefusal(chatTrustPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => chatTrustFor(req.user!.id, req.params.id, req.body ?? {}, req.user!));
    // A raise past a member's confirm stops their live chat frames at once, not at their socket's next scope read.
    if (r.status === 200) notifyShareChange({ projectId: req.params.id });
    res.status(r.status).json(r.body);
  }));
  return router;
}
