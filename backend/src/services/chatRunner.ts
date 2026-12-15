/**
 * The simple UI's chat runner, orchestrator side (agent/chat-runner.js is the
 * box side). A chat is one project workstream whose provider runs in the
 * runner (`chatRunner` in the provider registry). Messages go to the box as
 * `chat-send`; every event Claude prints comes back as a `chat-event` frame,
 * which this module checks against the box it came from, turns into the
 * agent session's status (so the sidebar, inbox and working time see chat
 * turns like pane turns) and hands to index.ts for the status WebSocket.
 */
import { defuseSenderLine, defuseSummaryTag } from './chatSender';
import { noteChatFrame } from './runningChatTurns';
import { noteFirstText } from './sessionStartTiming';
import { recordSessionTitle } from './sessionTitleEvent';
import { prisma } from '../db';
import { CHAT_EFFORT_CAPABILITY, type ChatEffort } from './chatEffort';
import { genUiFields } from './chatGenUi';
import { onBoxAgentFrame } from './agentRegistry';
import { classifyForeground } from './foregroundProbe';
import { getAllStatuses, getStatus, notifyStatusChange, setStatus } from './status';
import { parseStatusKey, statusKey } from './statusKey';
import { settleTurnPost } from './sessionTurns';
import { providerForSource } from '../providers/registry';
import { TRUSTED_MODE, UNTRUSTED_MODE } from './chatTrust';
import { CHAT_GUEST_CAPABILITY, type TurnProfile } from './spaceSlack/turnMode';
import { pushOnChatTurn } from './chatTurnPush';
import { chatHolderOf, runnerSessionOf, saveChatHolder, saveRunnerSession } from './chatHolder';
import { queueTurnCost, queueTurnEstimate, turnCostOf, turnEstimateOf } from './chatTurnCost';
import { queueLedgerTurn } from './runLedger/store';
import { FIREWORKS_MENU_CAPABILITY } from './fireworksGateway';
import * as tmux from './tmux';
import { traceSweep } from './tracing/spans';
import { CHAT_IMAGE_SEND_TIMEOUT_MS } from './chatImages';
import { CHAT_CONFINED_MCP_CAPABILITY, type BrokerMcp } from './chatConfinedMcp';

export const CHAT_RUNNER_CAPABILITY = 'chat-runner-v1';
/** The runner can run a Cursor turn (agent/chat-runner.js cursorTurnArgs, agent/cursor-events.js). */
export const CHAT_CURSOR_CAPABILITY = 'chat-cursor-v1';
/** The runner can run a Devin turn (agent/chat-runner.js devinTurnArgs, agent/devin-acp.js, agent/devin-events.js). */
export const CHAT_DEVIN_CAPABILITY = 'chat-devin-v1';
/**
 * The runner can run a Codex turn on OpenAI's GPT models on Bedrock through the Claude gateway (agent/chat-runner.js
 * codexTurnArgs, agent/codex-app.js, agent/codex-events.js). v1 ran Codex on the box user's own OpenAI login; a box
 * still on it is refused (engine-missing) until its agent restarts on v2.
 */
export const CHAT_CODEX_CAPABILITY = 'chat-codex-v2';
/** Native start and resume attest the Full access policy before the driver starts a turn. */
export const CHAT_CODEX_FULL_POLICY_CAPABILITY = 'chat-codex-full-policy-v1';
export const CHAT_CODEX_STEER = 'chat-codex-steer-v1';
export const CHAT_CODEX_CONTEXT = 'chat-codex-context-v1';
export const CHAT_CODEX_CLAUDE_PDF_CAPABILITY = 'chat-codex-claude-pdfs-v1';
export const CHAT_CODEX_LABELS_CAPABILITY = 'chat-codex-labels-v1';
/**
 * The runner answers `chat-codex-checkout` with whether a regular owner's Codex turn may run on a chat's
 * checkout (agent/chat-runner.js codexTreeRefusal and turnModeFor). Only the box can say, and the migration
 * asks before moving a turn: a pull request's or fork's checkout is where approvals run the review tier, and
 * an unattended own tree caps the turn at Auto; Codex has neither tier. For compact the answer also carries
 * `compactReady`, whether the selected Fireworks resource's live Codex thread exists. Without the capability the migration keeps its
 * older, coarser guard (routes/chat.ts sendsApprovals).
 */
export const CHAT_CODEX_CHECKOUT_CAPABILITY = 'chat-codex-checkout-v1';
/** The runner hands Codex a message's images as its localImage inputs (agent/codex-app.js); never PDFs. */
export const CHAT_CODEX_IMAGES_CAPABILITY = 'chat-codex-images-v1';
export const CHAT_CODEX_RESUME_CAPABILITY = 'chat-codex-resume-v1';

/**
 * The engines a send names to the runner, each with the capability its turns need there. Claude's are the
 * runner's own, and a send names none for it. pi isn't here: a pi chat's send still names no engine, as before.
 */
export const SENT_CHAT_ENGINES: Readonly<Record<string, { capability: string; name: string; ownModels?: true; imagesCapability?: string }>> = {
  // Codex's send carries its own GPT model and effort (services/codexChatModel.ts), which the runner hands Codex.
  // Its images, on a runner that announces chat-codex-images-v1.
  codex: { capability: CHAT_CODEX_CAPABILITY, name: 'Codex', ownModels: true, imagesCapability: CHAT_CODEX_IMAGES_CAPABILITY },
  cursor: { capability: CHAT_CURSOR_CAPABILITY, name: 'Cursor' },
  devin: { capability: CHAT_DEVIN_CAPABILITY, name: 'Devin' },
};

/**
 * The engines a send names (SENT_CHAT_ENGINES) that a box's agent can run, from the capabilities it announced:
 * what the box list tells the browser (`chatEngines`), so a Cursor or Devin review chat waits a while for a box that
 * woke with an older agent to be updated before it opens (frontend chat/reviewClone.ts untilBoxRunsEngine).
 */
export function chatEnginesOf(capabilities: readonly string[]): string[] {
  return Object.entries(SENT_CHAT_ENGINES).filter(([, e]) => capabilities.includes(e.capability)).map(([id]) => id);
}

/**
 * Why a chat on an engine the runner must be told of can't take a message on this box: its agent predates
 * the engine, or the message carries images the engine takes none of. Null for Claude, and for an engine
 * a send doesn't name.
 */
/**
 * Why Open in Lab can't continue a chat in its agent pane.
 */
export function chatTerminalRefusal(engine: string | null | undefined, capabilities: readonly string[] = []): { status: number; body: { error: string; code: string } } | null {
  if (engine === 'codex') return capabilities.includes(CHAT_CODEX_RESUME_CAPABILITY) ? null
    : { status: 409, body: { error: "Update the box's agent to continue this Codex session in Lab.", code: 'runner-update' } };
  // Only Claude's session, or none, continues in the pane. pi's is a managed Self-hosted chat's, run by the chat
  // runner: it is no Claude transcript for the pane to resume, and reclaim says the same for it (routes/chat.ts
  // chatReclaimFor). The browser leaves the chat where it is on this code (chat/useSdkChat.ts openFull).
  if (!engine || engine === 'claude') return null;
  return { status: 409, body: { error: "This agent's chats can't continue in a terminal.", code: 'engine-no-terminal' } };
}

/**
 * Whether a chat's engine takes images: Claude's does; Codex's on a box whose runner announces chat-codex-images-v1
 * (none known: no); another engine a send names (Cursor's, Devin's) doesn't yet.
 */
export function chatEngineTakesImages(engine: string | null | undefined, capabilities: readonly string[] = []): boolean {
  const sent = engine ? SENT_CHAT_ENGINES[engine] : undefined;
  if (!sent) return true;
  return sent.imagesCapability != null && capabilities.includes(sent.imagesCapability);
}

/**
 * Whether a stored chat's engine takes images while its box can't answer (images while the
 * box is down): as the stored history has always said for Claude, assume the newest runner, and a send's held images
 * are checked at delivery. Only an engine that takes none at all (Cursor's, Devin's) says no.
 */
export function chatEngineTakesImagesWhenStored(engine: string | null | undefined): boolean {
  const sent = engine ? SENT_CHAT_ENGINES[engine] : undefined;
  return !sent || sent.imagesCapability != null;
}

export function chatEngineRefusal(engine: string | null | undefined, capabilities: readonly string[], images = 0): { status: number; body: { error: string; code: string } } | null {
  const sent = engine ? SENT_CHAT_ENGINES[engine] : undefined;
  if (!sent) return null;
  if (!capabilities.includes(sent.capability)) {
    // What gets it: termag asks a box whose agent is older than the current box image's to update when it connects,
    // and the update restarts the agent (services/boxUpdate.ts), so a stop and start does it now.
    return { status: 409, body: { error: `This box's agent is too old to run ${sent.name}. Stop and start the box to update it, then send again`, code: 'engine-missing' } };
  }
  if (images > 0 && !chatEngineTakesImages(engine, capabilities)) {
    // An engine that takes them on a newer runner: the box needs an update, as for Claude's images (chatImagesRefusal).
    if (sent.imagesCapability) return { status: 409, body: { error: `This box's chat runner cannot take images for ${sent.name} yet; it needs an update and a restart`, code: 'images-unsupported' } };
    return { status: 409, body: { error: `${sent.name}'s chats take no images yet`, code: 'image-refused' } };
  }
  return null;
}
/** The runner understands a trusted turn. chat-runner-v1 alone refuses any mode but dontAsk. */
export const CHAT_TRUST_CAPABILITY = 'chat-trust-v1';
/** The runner takes a message into the turn running (agent/chat-turn.js); without it a send queues. */
export const CHAT_LIVE_CAPABILITY = 'chat-live-v1';
/**
 * Claude's runner keeps a queueOnly send out of the running turn (agent/chat-runner.js takesLive), so a send that waits
 * for its own turn can still start a live one (routes/chat.ts chatSendDelivery). Before it, Claude jobs dropped queueOnly.
 */
export const CHAT_QUEUE_ONLY_CAPABILITY = 'chat-queue-only-v1';
/** The owner's message in an ask's chat may join the thread's running turn (agent/chat-runner.js takesLive). */
export const ASK_CHAT_STEER_CAPABILITY = 'ask-chat-steer-v1';
export const CHAT_GOALS_CAPABILITY = 'chat-goals-v1';
/** A box agent whose runner keeps the desktop app's hold on a chat's session (agent/chat-runner.js claimT3). */
export const CHAT_T3_HOLD_CAPABILITY = 'chat-t3-hold-v1';
/**
 * The runner can drop or replace one queued message by its send id, and hold the queue past a turn's
 * end for a lease (agent/chat-runner.js queueDrop, queueReplace, queueHold) — the chat's queued
 * bubbles get an edit and a delete.
 */
export const CHAT_QUEUE_EDIT_CAPABILITY = 'chat-queue-edit-v1';
/** queueHold's longest lease in ms (agent/chat-runner.js QUEUE_HOLD_MAX_MS): the browser renews it while it is open. */
export const CHAT_QUEUE_HOLD_MAX_MS = 5 * 60_000;
/**
 * A send asks the runner for the box owner's Claude Enterprise monthly spend
 * after the turn's answer (agent/claude-plan-usage.js).
 * The box reads it from Anthropic's undocumented usage endpoint with its
 * claude.ai login, so only the project owner's own sends ask, and only with
 * the flag on for them.
 */
export const CHAT_PLAN_SPEND_FLAG = 'chat-plan-spend-enabled';
/**
 * A send lets the runner start a new session when the chat's recorded Claude session has no transcript on the box,
 * instead of a `--resume` that fails every send with error_during_execution ("A session the box
 * no longer has"). Read for the sender; the runner announces CHAT_SESSION_HEAL_CAPABILITY.
 */
export const CHAT_SESSION_HEAL_FLAG = 'chat-session-heal-enabled';
export const CHAT_SESSION_HEAL_CAPABILITY = 'chat-session-heal-v1';
/** The context ring's breakdown after every reply: read for the sender, passed as the job's contextBreakdown. */
export const CHAT_CONTEXT_BREAKDOWN_FLAG = 'chat-context-breakdown-enabled';
/**
 * Hand off a chat: its agent writes a handoff in a turn of
 * its own, then the box clears the context and tells the next turn the handoff (agent/chat-handoff.js). Read for the
 * person asking; the runner announces CHAT_HANDOFF_CAPABILITY.
 */
export const CHAT_HANDOFF_FLAG = 'chat-handoff-ui-enabled';
export const CHAT_HANDOFF_CAPABILITY = 'chat-handoff-v1';
/** Hand off with Restart (a new session in the same checkout, nested under this one): agent/chat-handoff.js. */
export const CHAT_HANDOFF_RESTART_CAPABILITY = 'chat-handoff-restart-v1';
export type ChatHandoffMode = 'clear' | 'restart';
/** The person's note for the handoff's writer, as the runner caps it (agent/chat-handoff.js MAX_NOTE). */
export const CHAT_HANDOFF_NOTE_MAX = 2000;

/**
 * Whether a chat offers Hand off (chat-handoff-ui-enabled on for the viewer): `ready`, or `update` while its box's
 * agent lacks chat-handoff-v1; null where it never can, an ask's chat or an engine that can't clear (Restart, for
 * those, comes later).
 */
export function chatHandoffOffer(flagOn: boolean, capabilities: readonly string[], ask: boolean, engine: string | null | undefined, backend: string | null | undefined, isOwner = true): 'ready' | 'update' | null {
  // The owner's alone (routes/chat.ts chatHandoffFor): a collaborator is never offered it.
  if (!flagOn || ask || !isOwner) return null;
  // An older agent: offered (as an update) where the chat could at least Clear once it has one.
  if (!capabilities.includes(CHAT_HANDOFF_CAPABILITY)) return chatContextRefusals(engine, backend, capabilities).clear ? null : 'update';
  return chatHandoffModes(capabilities, engine, backend).length ? 'ready' : null;
}

/**
 * The ways this chat can hand off: Clear where its engine clears (not pi), and Restart, into a new session on another
 * agent or model, on a box whose agent has chat-handoff-restart-v1 (Claude's and Codex's chats: pi has neither yet).
 */
export function chatHandoffModes(capabilities: readonly string[], engine: string | null | undefined, backend: string | null | undefined): ChatHandoffMode[] {
  if (!capabilities.includes(CHAT_HANDOFF_CAPABILITY)) return [];
  return [
    ...(chatContextRefusals(engine, backend, capabilities).clear ? [] : ['clear' as const]),
    // Claude's and Codex's chats only: their sends name their engine, and the new session's first turn picks its own (a pi
    // chat's send doesn't, so its write turn would run as Claude's: Devin, #2339).
    ...(capabilities.includes(CHAT_HANDOFF_RESTART_CAPABILITY) && (engine == null || engine === 'claude' || engine === 'codex') ? ['restart' as const] : []),
  ];
}

/**
 * A send tells the turn of its Agents panel and `termag launch`: the
 * runner appends AGENTS_PANEL_PROMPT to a person's Claude turn's system prompt. Read for the project owner; the runner
 * announces CHAT_AGENTS_PANEL_CAPABILITY, and an older one would drop it anyway.
 */
export const CHAT_AGENTS_PANEL_FLAG = 'chat-agents-panel-enabled';
export const CHAT_AGENTS_PANEL_CAPABILITY = 'chat-agents-panel-v1';
/** chat-interrupt takes scope 'turn': a live turn's Stop ends only Claude's current work and its background commands keep running. */
export const CHAT_INTERRUPT_CAPABILITY = 'chat-interrupt-v1';
export const CHAT_STATUS_SOURCE = 'chat-runner';

/**
 * The status source a chat's turns write: the runner's own (`chat-runner`, which books as claude-chat), or for an
 * engine whose provider names one of its own (codex-chat's `chat-runner:codex`) that one, so its working time is its
 * own. The turn-start's `engine` says which (agent/chat-turn.js turnStartEvent).
 */
export function chatStatusSource(engine: unknown): string {
  if (typeof engine !== 'string' || !engine) return CHAT_STATUS_SOURCE;
  const own = `${CHAT_STATUS_SOURCE}:${engine}`;
  return providerForSource(own) ? own : CHAT_STATUS_SOURCE;
}

/** Whether a status was the chat runner's, on any engine. */
export function isChatStatusSource(source: unknown): boolean {
  return source === CHAT_STATUS_SOURCE || (typeof source === 'string' && source.startsWith(`${CHAT_STATUS_SOURCE}:`));
}
/**
 * The runner accepts `auto` (Claude Code's auto permission mode): a normal
 * session whose classifier judges each tool call and denies instead of
 * asking. Scheduled automation runs need it; an older runner answers mode-refused, which the scheduler reads as
 * runner_outdated rather than quietly downgrading.
 */
export const CHAT_AUTO_CAPABILITY = 'chat-auto-v1';
/** The runner appends the orchestrator system prompt to a send marked `orchestrator` (agent/chat-runner.js). */
export const CHAT_ORCHESTRATOR_CAPABILITY = 'chat-orchestrator-v1';
export const CODEX_ORCHESTRATOR_CAPABILITY = 'chat-codex-orchestrator-v1';
/**
 * The runner starts a turn, and a resume, on the model backend a send or claim
 * names (`backend`, with `fastModel` and `context`). An
 * older runner would drop the backend and run the model on the default, so a
 * chat on another backend is refused there instead.
 */
export const CHAT_BACKEND_CAPABILITY = 'chat-backend-v1';
/**
 * The runner takes a send's or claim's `backendFallback`: a turn termag defaulted to Fireworks
 * (services/inferenceDefault.ts) runs on Claude when `launch-settings --backend fireworks` fails on the box,
 * instead of ending. Without it a default chat stays on Bedrock (box-outdated). No agent advertises it yet.
 */
export const CHAT_BACKEND_FALLBACK_CAPABILITY = 'chat-backend-fallback-v1';
/** A send may carry `boxNotices` and a `notice` (agent/box-notice.js). */
export const CHAT_BOX_NOTICE_CAPABILITY = 'chat-box-notice-v1';
/**
 * The runner takes the context popover's actions:
 * chat-reset (Clear), chat-resume (undo the last clear until a turn starts a new
 * session) and chat-compact (a /compact turn, Claude Code's own compaction).
 */
export const CHAT_CONTEXT_CAPABILITY = 'chat-context-v1';

/**
 * The runner hands out a subagent's own transcript (chat-subagent-read):
 * Claude Code's `<session>/subagents/agent-<id>.jsonl`.
 */
export const CHAT_SUBAGENTS_CAPABILITY = 'chat-subagents-v1';
/** The runner pages in history older than chat-history's (chat-history-before), before an entry's uuid. */
export const CHAT_HISTORY_PAGES_CAPABILITY = 'chat-history-pages-v1';
/** The runner hands out a tool_result's whole body, which a history page carries only a head of (chat-tool-result). */
export const CHAT_TOOL_RESULT_CAPABILITY = 'chat-tool-result-v1';
/**
 * The runner answers whether a chat's turn is running without reading its
 * transcript (chat-status, agent/chat-runner.js status): the simple UI's
 * stale-turn check, which asked for the whole history every 15 s.
 */
export const CHAT_STATUS_CAPABILITY = 'chat-status-v1';
/** A history entry's uuid as the transcript has it: a name, never a path (the agent checks it too). */
export function historyUuidOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(raw) ? raw : null;
}
/** A chat-history-before cursor as the box handed it out: a session and a byte offset, nothing else. */
export function historyCursorOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9-]{1,80}:\d{1,15}$/.test(raw) ? raw : null;
}
/** A tool_use id, as a history page's tool_result reference names the call it answers. */
export function toolUseIdOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(raw) ? raw : null;
}
/** Review chats that ask before running (agent/chat-approvals.js): the review tier, and the answer route. */
export const CHAT_APPROVALS_FLAG = 'review-chat-approvals-enabled';
/** The runner answers chat-permission-answer and runs a review turn with approvals (agent/chat-approvals.js). */
export const CHAT_APPROVALS_CAPABILITY = 'chat-approvals-v1';
/** The runner runs a review turn with no prompts (`reviewBypass`), confined, on a PR's own-repo checkout. */
export const CHAT_REVIEW_BYPASS_CAPABILITY = 'chat-review-bypass-v1';
/**
 * The runner runs a turn nobody is watching (`unattended`, a session follow's update) with no prompts or read-only,
 * never the asking tier: where it would ask (No prompts refused on the box, a fork's checkout, a stale grant), it
 * runs read-only instead, and says why. Without it, a follow update carries no approvals at all (routes/chat.ts).
 */
export const CHAT_UNATTENDED_CAPABILITY = 'chat-unattended-v1';
/** An approval's id and its turn's, as the runner names them: names, never paths (the agent checks them too). */
/** The runner answers chat-question-answer: a Codex turn's request_user_input put to the person (agent/chat-questions.js). */
export const CHAT_CODEX_QUESTIONS_CAPABILITY = 'chat-codex-questions-v1';
/** A question's id in its turn (agent/chat-questions.js): q1, q2, …, never an approval's p<n>. */
export function questionIdOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^q[0-9]{1,6}$/.test(raw) ? raw : null;
}
/** The most questions one request holds, picks or replies per question, and characters per reply (agent/chat-questions.js). */
const QUESTION_ANSWER_LIMITS = { questions: 10, answers: 10, chars: 4000 } as const;
/**
 * A question's answers as the route takes them: { [questionId]: string[] }, within the box's limits, or null for a skip;
 * undefined when the body is neither. The box checks them against the questions it asked.
 */
export function questionAnswersOf(raw: unknown): Record<string, string[]> | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0 || entries.length > QUESTION_ANSWER_LIMITS.questions) return undefined;
  // A null prototype: an id of '__proto__' is a key like any other, not the map's prototype.
  const out: Record<string, string[]> = Object.create(null);
  for (const [k, v] of entries) {
    if (k.length > 200 || !Array.isArray(v) || v.length > QUESTION_ANSWER_LIMITS.answers) return undefined;
    if (!v.every(a => typeof a === 'string' && a.length <= QUESTION_ANSWER_LIMITS.chars)) return undefined;
    out[k] = v as string[];
  }
  return out;
}
export function approvalIdOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^p[0-9]{1,6}$/.test(raw) ? raw : null;
}
export function turnIdOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^[a-z0-9]{1,16}-[a-z0-9]{1,8}$/.test(raw) ? raw : null;
}
/** Subagents in the simple UI's chat: their rows, the agent tab and GET …/chat/subagents/:agentId. */
export const CHAT_SUBAGENTS_FLAG = 'chat-subagents-enabled';
/** A subagent's id as Claude Code names its file: a name, never a path (the agent checks it too). */
export function subagentIdOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : null;
}

/** Where a chat's turns run (Workflow.backend), and Fireworks' fast model, window and model list. Absent = the default backend. */
export interface ChatBackend {
  backend?: string | null;
  fastModel?: string;
  context?: number;
  // The flag's models (fireworksMenuArg): Claude Code's model names, and the /model menu of Open in full UI.
  models?: string;
  // fireworks-tool-search-enabled for the owner and box: the runner hands TERMAG_TOOL_SEARCH=1 to launch-settings.
  // An older runner reads only the keys it names, so it drops this one.
  toolSearch?: boolean;
  // A turn termag defaulted to Fireworks (services/inferenceDefault.ts; nobody picked a model): where the box can't
  // start Fireworks, the runner runs it on Claude instead, on `model` (null: the box's default). Only to a runner with
  // chat-backend-fallback-v1; an older one would end the turn, so the default isn't offered to it at all.
  backendFallback?: { model: string | null };
}

export function backendFields(t: ChatBackend, capabilities: readonly string[]): Record<string, unknown> {
  if (!t.backend) return {};
  return {
    backend: t.backend, ...(t.fastModel ? { fastModel: t.fastModel } : {}), ...(t.context ? { context: t.context } : {}),
    // An older runner, or credentials script, has no use for it.
    ...(t.models && (t.backend === 'vercel' || capabilities.includes(FIREWORKS_MENU_CAPABILITY)) ? { models: t.models } : {}),
    ...(t.toolSearch ? { toolSearch: true } : {}),
    ...(t.backendFallback && capabilities.includes(CHAT_BACKEND_FALLBACK_CAPABILITY) ? { backendFallback: t.backendFallback } : {}),
  };
}
export const AUTO_MODE = 'auto';
export const MAX_CHAT_TEXT = 100_000;

const WORKSTREAM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WORKSTREAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The box-side name of a chat: a flat file name (agent/chat-runner.js
 * isChatKey). Keyed by the workstream id, not its name, so the chat (its
 * session id and history) survives a workstream rename.
 */
export function chatKeyFor(projectId: string, workstreamId: string): string {
  return `${projectId}--${workstreamId}`;
}

/**
 * Why a chat request cannot be served, as the route's answer, or null when it
 * can. A null `instanceId` is refused: the simple UI always runs a chat on its
 * own box, and the status fan-out only dispatches a box's `chat-event` frames,
 * so a box-less chat would accept a send and then drop every event.
 */
/**
 * A space orchestrator's chats are Slack's: every turn goes through the driver, which picks its mode and profile
 * (services/spaceSlack/turnMode.ts) and never sends bypassPermissions. The simple UI's chat paths would take the
 * project's chat with none of that, or move it to another box away from its Slack link (security review
 * 4498861414, review 4498955128), so each refuses the kind first.
 */
export function orchestratorChatRefusal(kind: string | null | undefined): { status: number; body: { error: string; code: string } } | null {
  return kind === 'space-orchestrator'
    ? { status: 409, body: { error: "A space's orchestrator answers in its Slack channels, not here", code: 'space-orchestrator' } }
    : null;
}

export function chatTargetError(target: {
  isChatProvider: boolean;
  instanceId: string | null;
  setupStatus: string;
  connected: boolean;
  capabilities: readonly string[];
  /** The project's kind (services/projectKind.ts). */
  kind?: string | null;
}): { status: number; body: { error: string; code?: string } } | null {
  const orchestrator = orchestratorChatRefusal(target.kind);
  if (orchestrator) return orchestrator;
  if (!target.isChatProvider) {
    return { status: 409, body: { error: 'This project runs its agent in a terminal, not in the chat runner', code: 'not-a-chat' } };
  }
  if (target.instanceId == null) {
    return { status: 409, body: { error: 'A chat needs its own box; this project has none', code: 'no-box' } };
  }
  if (target.setupStatus !== 'none' && target.setupStatus !== 'ready') {
    return { status: 409, body: { error: 'The project is still being set up', code: 'setup' } };
  }
  if (!target.connected) return { status: 503, body: { error: "The box's agent is offline", code: 'offline' } };
  if (!target.capabilities.includes(CHAT_RUNNER_CAPABILITY)) {
    return { status: 409, body: { error: "The box's agent predates the chat runner; it needs an update and a restart", code: 'runner-missing' } };
  }
  return null;
}

/**
 * Whether a chat's history may come from the stored transcript instead of a
 * `chatTargetError` refusal: the box is offline, or the project has no box
 * (a chat reopened read-only after its box went away).
 */
export function chatHistoryFromStore(refusal: { status: number; body: unknown }): boolean {
  return refusal.status === 503 || (refusal.body as { code?: unknown } | null)?.code === 'no-box';
}

/**
 * Whether a chat's first turn must wait for a checkout. Keyed off the repo
 * still being set: start-empty clears `repoUrl` (services/projectClone.ts), so
 * a chat that was started without its repository is not gated forever on a
 * commit that will never land.
 */
export function chatRequireCheckout(project: { repoUrl: string | null }): boolean {
  return project.repoUrl != null;
}

/** The message a chat may send, or the reason it may not. With images, the text may be empty (services/chatImages.ts). */
export function chatTextError(text: unknown, hasImages = false): string | null {
  if (typeof text !== 'string' || (!text.trim() && !hasImages)) return 'text is required';
  if (text.length > MAX_CHAT_TEXT) return `text is longer than ${MAX_CHAT_TEXT} characters`;
  return null;
}

/**
 * A chat RPC's error as the route's answer: an agent without the runner, a
 * first turn refused because the repository is still being checked out (a
 * pane clone runs after setup reports done), or anything else as a 502.
 */
export function chatRpcFailure(message: string): { status: number; body: { error: string; code?: string } } {
  // A send whose synthetic compact could not start (a checkout Codex is refused on, a backend not ready): nothing ran,
  // and the gate will not change on a retry. 409 with its own code, so a notice settles it as refused instead of a 502
  // meaning "temporary" that its sweep retries every few seconds, while an interactive send still errors (draft back).
  if (/^not-started:\s*/.test(message)) return { status: 409, body: { error: message.replace(/^not-started:\s*/, ''), code: 'not-started' } };
  if (/^codex-resume-refused:\s*/.test(message)) return { status: 409, body: { error: message.replace(/^codex-resume-refused:\s*/, ''), code: 'resume-unprepared' } };
  if (/^goal-refused:\s*/.test(message)) return { status: 400, body: { error: message.replace(/^goal-refused:\s*/, ''), code: 'goal-refused' } };
  // The queue edit's refusals (chat-queue-edit-v1): the send id the edit named was taken by the turn —
  // which may already have read the message — or nothing waiting carries it any more. The composer takes
  // both as its quiet cancel (the edit or the dialog ends as if the row went).
  if (/^taken:\s*/.test(message)) return { status: 409, body: { error: message.replace(/^taken:\s*/, ''), code: 'taken' } };
  if (/^gone:\s*/.test(message)) return { status: 409, body: { error: message.replace(/^gone:\s*/, ''), code: 'gone' } };
  if (/Unknown command/.test(message)) return { status: 409, body: { error: "The box's agent predates the chat runner; restart it", code: 'runner-missing' } };
  if (/^checkout-pending\b/.test(message)) return { status: 409, body: { error: 'The repository is still being checked out; the message is sent when it is there', code: 'checkout-pending' } };
  if (/^queue-full\b/.test(message)) return { status: 429, body: { error: 'Too many messages are already waiting; let the current ones finish', code: 'queue-full' } };
  if (/^chat-stopped\b/.test(message)) return { status: 409, body: { error: 'The chat was stopped before this message went in; send it again', code: 'chat-stopped' } };
  if (/^chat-busy\b/.test(message)) return { status: 409, body: { error: 'The session is still busy. Wait for the turn to end or stop it first.', code: 'chat-busy' } };
  // The desktop app's thread holds the session and runs a turn (or hasn't started its first).
  if (/^t3-busy\b/.test(message)) return { status: 409, body: { error: 'Claude is working on this in the desktop app; send again when its turn ends', code: 't3-busy' } };
  if (/^resume-gone\b/.test(message)) return { status: 409, body: { error: 'A message since the clear started a new session, so the earlier one cannot come back', code: 'resume-gone' } };
  // An unattended Full access compact on a checkout changed since its owner's last turn (agent chat-compact-unchanged-v1).
  if (/^checkout-changed\b/.test(message)) return { status: 409, body: { error: message.replace(/^checkout-changed:\s*/, ''), code: 'checkout-changed' } };
  // A backend's or another engine's unattended Full access compact, which the box never isolates (agent chat-compact-isolated-v1).
  if (/^unattended-refused\b/.test(message)) return { status: 409, body: { error: message.replace(/^unattended-refused:\s*/, ''), code: 'unattended-mode' } };
  if (/^nothing-to-compact\b/.test(message)) return { status: 409, body: { error: 'This chat has no context to compact yet', code: 'nothing-to-compact' } };
  if (/^space-refused\b/.test(message)) return { status: 409, body: { error: "A space chat's session can't do that from here", code: 'space-refused' } };
  if (/^handoff-restarting\b/.test(message)) return { status: 409, body: { error: 'This session is handing off to a new one; once the handoff is written, it continues there', code: 'handoff-restarting' } };
  if (/^handoff-writing\b/.test(message)) return { status: 409, body: { error: 'This session starts once its handoff is written', code: 'handoff-writing' } };
  if (/^handoff-waiting\b/.test(message)) return { status: 409, body: { error: "This session starts from its handoff with its owner's first message", code: 'handoff-waiting' } };
  if (/^nothing-to-hand-off\b/.test(message)) return { status: 409, body: { error: 'This chat has no context to hand off yet', code: 'nothing-to-hand-off' } };
  if (/^chat-clearing\b/.test(message)) return { status: 409, body: { error: 'This chat is being stopped; nothing more can be sent to it', code: 'chat-clearing' } };
  // An automatic send into a Codex thread Bedrock refused as too long (agent/chat-runner.js noteCodexTooLong): a turn of it fails.
  if (/^thread-too-long\b/.test(message)) return { status: 409, body: { error: "This chat's Codex thread is larger than Bedrock takes in one request; clear the chat to send to it again", code: 'thread-too-long' } };
  if (/^image-refused\b/.test(message)) return { status: 400, body: { error: message.replace(/^image-refused:\s*/, ''), code: 'bad-image' } };
  if (/^mode-refused\b/.test(message)) {
    return { status: 409, body: { error: "This box's chat runner cannot run a trusted turn yet; it needs an update and a restart", code: 'mode-refused' } };
  }
  return { status: 502, body: { error: message } };
}

const SESSION_ID_RE = /^[A-Za-z0-9-]{8,80}$/;
const CODEX_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PaneEngine = 'claude' | 'codex';

/** The session identifier the runner can resume. The launch command itself stays on the box. */
export function resumeSessionId(sessionId: unknown, engine?: PaneEngine): string | null {
  const pattern = engine === 'codex' ? CODEX_THREAD_ID_RE : SESSION_ID_RE;
  return typeof sessionId === 'string' && pattern.test(sessionId) ? sessionId : null;
}

/** Node options that take their value as the next argument (`-r ./hook.js`), so that value is not the script. */
const NODE_OPTIONS_WITH_VALUE = new Set([
  '-r', '--require', '--loader', '--experimental-loader', '--import', '--inspect-port',
  '--inspect-publish-uid', '--icu-data-dir', '--openssl-config', '--max-old-space-size',
  '--max-semi-space-size', '--stack-trace-limit', '--title', '--heapsnapshot-signal',
  '--diagnostic-dir', '--redirect-warnings', '--report-dir', '--report-filename',
  '--report-signal', '--trace-event-file-pattern', '--v8-pool-size',
]);

/** Node options that run code with no script file (`-e '…'`, `-p '…'`). */
const NODE_EVAL_OPTIONS = new Set(['-e', '--eval', '-p', '--print']);

/**
 * The entry script of a Node command line (argv, executable included), or
 * null when there is none (`-e`, `-` on stdin, options only). The script, not
 * any later argument, is what Node runs: `node server.js --provider codex`
 * is server.js.
 */
export function nodeEntryScript(tokens: readonly string[]): string | null {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i] ?? '';
    if (token === '--') return tokens[i + 1] || null;
    if (!token.startsWith('-') || token === '-') return token === '-' ? null : token;
    const name = token.split('=')[0] ?? '';
    if (NODE_EVAL_OPTIONS.has(name)) return null;
    if (!token.includes('=') && NODE_OPTIONS_WITH_VALUE.has(token)) i += 1;
  }
  return null;
}

/** Whether a path (or an npm `codex` bin link) names the Codex launcher. */
export function isCodexScriptPath(p: string): boolean {
  if (!p) return false;
  const base = foregroundBase(p);
  return base === 'codex' || base === 'codex.js' || /(^|\/)@openai\/codex(\/|$)/.test(p);
}

/**
 * Whether a foreground probe's command line is Codex. tmux names the
 * foreground process from its executable: a native Codex reads `codex`, but
 * npm installs `bin/codex.js`, a Node launcher that stays alive while the
 * native child runs, so tmux reports `node`. The agent's probe resolves that
 * `node` to the foreground process group's command line (agent/tmux-args.js
 * foregroundCommandLine) and may classify it there, where the npm link can be
 * resolved (`PaneForeground.codex`); this matcher is the fallback for a probe
 * from an older agent. Only the entry script counts, never any Node job's
 * argument: `node server.js --provider codex` is a server, not Codex.
 */
function codexForeground(cmd: string): boolean {
  const tokens = cmd.trim().split(/\s+/);
  if (foregroundBase(tokens[0] ?? '') === 'codex') return true;
  if (foregroundBase(tokens[0] ?? '') !== 'node' && foregroundBase(tokens[0] ?? '') !== 'nodejs') return false;
  // npm's launcher: `node …/bin/codex.js` (through the installed `codex` link,
  // `node …/bin/codex`), or a resolved path inside the @openai/codex package.
  return isCodexScriptPath(nodeEntryScript(tokens) ?? '');
}

/** Whether the pane's foreground agent can hold the chat's session. */
export function terminalHoldsChat(cmd: unknown, engine: PaneEngine = 'claude'): boolean {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  if (engine === 'codex') return codexForeground(cmd);
  return /(^|[\s/])claude(\s|$)/.test(cmd.trim());
}

/**
 * What a foreground probe means for a parked queue (agent/chat-runner.js
 * nextPaneClaim). `unknown` is a miss: failed, timed out, or still empty.
 * Only `shell` is Claude having left a pane that was seen holding it.
 */
export type PaneProbe = PaneEngine | 'shell' | 'other' | 'unknown';

export function paneProbeKind(cmd: string | null, engine: PaneEngine = 'claude'): PaneProbe {
  if (typeof cmd !== 'string' || !cmd.trim()) return 'unknown';
  if (terminalHoldsChat(cmd, engine)) return engine;
  if (isIdleShell(cmd)) return 'shell';
  return 'other';
}

/**
 * A foreground probe. `dead` is tmux's pane_dead: the process has exited and
 * the command name can still be the program that left (a stale `claude`).
 * `codex`, on a Codex probe, is the box's own classification of a Node
 * foreground (agent/tmux-args.js foregroundCommandLine): true when Node runs
 * the Codex launcher, false when it runs any other job. Absent from an older
 * agent, or when the lookup failed; then the command line is matched instead.
 */
export interface PaneForeground {
  cmd: string | null;
  dead: boolean;
  codex?: boolean;
}

/** Whether this probe is a live Claude. A dead pane's leftover command name is not. */
export function paneStillHolds(fg: PaneForeground | string | null | undefined, engine?: PaneEngine): boolean {
  if (fg != null && typeof fg === 'object') {
    if (fg.dead) return false;
    // The box classified a Node foreground where its entry script's link could
    // be resolved; its word is better than re-reading the arguments here.
    if (engine === 'codex' && typeof fg.codex === 'boolean') return fg.codex;
    return terminalHoldsChat(fg.cmd, engine);
  }
  return terminalHoldsChat(fg, engine);
}

/**
 * The probe kind to record. A dead pane is a shell for the claim: Claude has
 * left, so a stale `seen` clears and a send may start. It is not a miss.
 */
export function probeFromForeground(fg: PaneForeground | string | null | undefined, engine?: PaneEngine): PaneProbe {
  if (fg != null && typeof fg === 'object' && fg.dead) return 'shell';
  if (fg != null && typeof fg === 'object' && engine === 'codex' && typeof fg.codex === 'boolean') {
    if (fg.codex) return 'codex';
    return isIdleShell(fg.cmd ?? '') ? 'shell' : 'other';
  }
  const cmd = fg == null || typeof fg === 'string' ? (fg ?? null) : fg.cmd;
  return paneProbeKind(cmd, engine);
}

/**
 * What GET /chat reports for the simple UI's hold notice. `true` when a live
 * Claude is the foreground. `false` only when a shell (or a dead pane) proves
 * Claude has left, so the notice and a stuck refusal can clear. A miss
 * (`unknown`) or another program is omitted: a failed probe is not proof
 * Claude left, and clearing the notice would make Send look free while the
 * claim still queues the message.
 */
export function historyTerminalHolds(fg: PaneForeground | string | null | undefined, engine?: PaneEngine): boolean | undefined {
  if (paneStillHolds(fg, engine)) return true;
  if (probeFromForeground(fg, engine) === 'shell') return false;
  return undefined;
}

/**
 * Foreground names tmux reports for an idle shell (`pane_current_command` is
 * the process name; a login shell is `-zsh`). Anything else — vim, ssh, npm —
 * is a program the keys would land in, so Open in full UI leaves it alone.
 */
const IDLE_SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'ash']);

function foregroundBase(cmd: string): string {
  const token = cmd.trim().split(/\s+/)[0] ?? '';
  const base = (token.split('/').pop() ?? token).replace(/^-+/, '');
  return base.toLowerCase();
}

/** Whether the pane's foreground is an idle shell, the only place a resume may be typed. */
export function isIdleShell(cmd: string): boolean {
  return IDLE_SHELLS.has(foregroundBase(cmd));
}

/**
 * Whether Open in full UI may type `claude --resume` into the agent pane,
 * given its foreground command (`tmux-foreground-cmd`). Only an idle shell
 * gets the keys. A running agent, a busy pane, any other program, or an
 * unreadable probe (null/empty — unknown, not idle) is left alone, so a
 * keystroke never lands in vim, node, another agent, or a Claude the user is in.
 */
export function resumeDecision(fg: string | null, engine: PaneEngine = 'claude'): 'type' | `${PaneEngine}-open` | 'pane-busy' | 'pane-unknown' {
  if (typeof fg !== 'string' || !fg.trim()) return 'pane-unknown';
  if (terminalHoldsChat(fg, engine)) return `${engine}-open`;
  const cls = classifyForeground(fg);
  if (cls === 'running' || cls === 'busy') return 'pane-busy';
  return isIdleShell(fg) ? 'type' : 'pane-busy';
}

/**
 * The mode chat-send may name. bypassPermissions only when the agent
 * advertises chat-trust-v1. A runner that only has chat-runner-v1 treats
 * any other mode as mode-refused and starts nothing, so a trusted project
 * on that box stays dontAsk and the send still goes through.
 */
export function permissionModeForAgent(mode: string, capabilities: readonly string[]): string {
  if (mode === TRUSTED_MODE && !capabilities.includes(CHAT_TRUST_CAPABILITY)) return UNTRUSTED_MODE;
  if (mode === AUTO_MODE && !capabilities.includes(CHAT_AUTO_CAPABILITY)) return UNTRUSTED_MODE;
  return mode;
}

/** One chat event as the relay saw it, for listeners that follow a chat's turns (services/automations/complete.ts). */
export interface ChatEventSeen {
  projectId: string;
  workstream: string;
  workstreamId: string;
  instanceId: string;
  turnId: string | null;
  event: unknown;
}

type ChatEventListener = (seen: ChatEventSeen) => void;
const eventListeners = new Set<ChatEventListener>();

/**
 * Hear every chat event the relay accepts (after its box check), in arrival
 * order per project. A listener that throws is logged and dropped for that
 * event only. Returns the unsubscribe.
 */
export function onChatEvent(listener: ChatEventListener): () => void {
  eventListeners.add(listener);
  return () => { eventListeners.delete(listener); };
}

/**
 * A chat send the box answered 202: who sent it, its id (chatSendId, the sender's own), and the box's answer (which
 * names the turn that took it, when one did: `{ queued: false, turnId }`, or a live send's running turn). `delivering`:
 * a held message's delivery, which keeps the message held when no turn started (routes/chat.ts deliverHeldMessage).
 */
export interface ChatSendTaken {
  projectId: string;
  workstream: string;
  senderId: string;
  sendId: string | null;
  /** The message as sent, which a queued job keeps (a drop names what it dropped by it). */
  text: string;
  answer: unknown;
  delivering: boolean;
}

type ChatSendTakenListener = (taken: ChatSendTaken) => void;
const sendTakenListeners = new Set<ChatSendTakenListener>();

/** Hear every chat send the box took (page comments follow a batch's turn by it, sentSettle.ts). Returns the unsubscribe. */
export function onChatSendTaken(listener: ChatSendTakenListener): () => void {
  sendTakenListeners.add(listener);
  return () => { sendTakenListeners.delete(listener); };
}

/**
 * Messages a chat's queue dropped before any turn took them (a Stop), as the box names them: by their text, in the
 * interrupt's answer or its queue-dropped event.
 */
export interface ChatSendsDropped {
  projectId: string;
  workstream: string;
  texts: readonly string[];
}

const dropListeners = new Set<(d: ChatSendsDropped) => void>();

/** Hear each Stop that dropped a chat's queue (a queued comment batch goes back to unsent, sentSettle.ts). */
export function onChatSendsDropped(listener: (d: ChatSendsDropped) => void): () => void {
  dropListeners.add(listener);
  return () => { dropListeners.delete(listener); };
}

export function noteChatSendsDropped(d: ChatSendsDropped): void {
  for (const listener of dropListeners) {
    try { listener(d); } catch (err) { console.warn(`[CHAT] a drop listener failed: ${(err as Error).message}`); }
  }
}

/** Tells each onChatSendTaken listener; one that throws is logged, and the send's answer goes on. */
export function noteChatSendTaken(taken: ChatSendTaken): void {
  for (const listener of sendTakenListeners) {
    try { listener(taken); } catch (err) { console.warn(`[CHAT] a send listener failed: ${(err as Error).message}`); }
  }
}

/**
 * What chat-send carries to the box. The permission mode is the backend's
 * decision from the project's trust (services/chatTrust.ts), held back to
 * dontAsk unless this agent advertises chat-trust-v1. Nothing in the
 * request body reaches it.
 */
/**
 * What chat-resume-claim carries. The permission mode is the same ceiling
 * chat-send uses (held back without chat-trust-v1 / chat-auto-v1). The box
 * applies turnModeFor to it. The browser does not choose the mode, and the
 * session id stays on the box.
 */
export function chatResumeClaimPayload(
  target: { chatKey: string; cwd: string; permissionMode: string; model?: string | null; project?: string | null; workstream?: string; engine?: string | null; codexGateway?: string; isOwner?: boolean; files?: { project: string | null; mine: string | null } } & ChatBackend,
  capabilities: readonly string[] = [],
  brokerMcp: BrokerMcp | null = null,
): Record<string, unknown> {
  return {
    chatKey: target.chatKey,
    cwd: target.cwd,
    ...telemetryNames(target),
    permissionMode: permissionModeForAgent(target.permissionMode, capabilities),
    // The chat's backend, so Open in full UI continues there; its model with it.
    ...(target.engine === 'codex' ? { engine: 'codex', model: target.model, codexGateway: target.codexGateway, ownerTurn: target.isOwner === true }
      : target.backend && target.model ? { model: target.model, ...backendFields(target, capabilities) } : {}),
    // The same broker connectors a turn would get (services/chatConfinedMcp.ts).
    ...brokerMcpField(brokerMcp, capabilities),
    // project-files-enabled: the resumed pane's Project files and My files,
    // already granted to its box (services/projectFiles.ts turnFilesFor), for
    // its TERMAG_SPACE and TERMAG_MY_FILES as a turn's are (chat-send). Only
    // to a box that sets them.
    ...(target.files && capabilities.includes(PROJECT_FILES_CAPABILITY) ? { files: target.files } : {}),
  };
}

/** `brokerMcp` for an agent that reads it (chat-confined-mcp-v1); an older one would drop it anyway. */
function brokerMcpField(brokerMcp: BrokerMcp | null | undefined, capabilities: readonly string[]): { brokerMcp?: BrokerMcp } {
  return brokerMcp && capabilities.includes(CHAT_CONFINED_MCP_CAPABILITY) ? { brokerMcp } : {};
}

/**
 * The project's and workstream's names, for the telemetry resource of the
 * box's Claude runs for this chat (agent/chat-runner.js chatTelemetryEnv):
 * termag.project and termag.workstream, as a pane of the same workstream
 * sends them. An older runner ignores them; the box drops a bad pair.
 */
function telemetryNames(target: { project?: string | null; workstream?: string }): Record<string, string> {
  return target.project ? { project: target.project, ...(target.workstream ? { workstream: target.workstream } : {}) } : {};
}

/**
 * How long the orchestrator waits for the box's answer to chat-send. The box
 * answers once the turn has started (agent/chat-runner.js startTurn), or once
 * the message is queued or in a live turn, and on a session's first turn on a
 * box just claimed and updated that is the slow path: it waits for the
 * runner's recovery after the agent's restart, reads the checkout's git facts,
 * runs the space-memory CLI (up to 20 s, agent/space-memory.js CLI_TIMEOUT_MS)
 * and starts the turn's tmux session. The wait must be longer than that: a
 * shorter one tells the browser the send failed while the box goes on to
 * start the turn with it.
 */
export const CHAT_SEND_TIMEOUT_MS = 60_000;

/** chat-send's wait: the turn start, and with images their upload to the box before it. */
export function chatSendTimeoutMs(imageCount: number): number {
  return CHAT_SEND_TIMEOUT_MS + (imageCount > 0 ? CHAT_IMAGE_SEND_TIMEOUT_MS : 0);
}

const SEND_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * The browser's id for a message it may send again (a new session's first
 * message, chat/useQueuedMessage.ts), or null for none or a malformed one.
 * The box answers a repeat of an id it took as it answered the first time
 * (agent/chat-send-ids.js); an older runner ignores it.
 */
export function chatSendId(v: unknown): string | null {
  return typeof v === 'string' && SEND_ID_RE.test(v) ? v : null;
}

export function chatSendRpcPayload(
  target: { chatKey: string; cwd: string; projectId: string; project?: string | null; workstream: string; workstreamId: string; requireCheckout: boolean; permissionMode: string; model?: string | null; handoffFrom?: unknown; orchestrator?: boolean; engine?: string | null; codexGateway?: string; codexContext?: number; claudePdf?: boolean; automationRun?: boolean; automationId?: string; selfhostGateway?: boolean } & ChatBackend,
  text: string,
  capabilities: readonly string[] = [],
  opts: { liveInput?: boolean; queueOnly?: boolean; images?: ReadonlyArray<{ mediaType: string; data: string }>; titles?: boolean; headings?: boolean; effort?: ChatEffort | null; genUi?: boolean; genUiHint?: boolean; memorySpace?: string | null; boxNotices?: boolean; notice?: string | null; planSpend?: boolean; healSession?: boolean; contextBreakdown?: boolean; agentsPanel?: boolean; agentsLaunch?: boolean; sendId?: string | null; aside?: string; brokerMcp?: BrokerMcp | null; files?: { project: string | null; mine: string | null }; approvals?: boolean; reviewBypass?: { branch: string; repo: string; checkedAt: number } | { refused: string } | null; ownerTurn?: boolean; spaceTurn?: SpaceTurnFields | null; unattended?: boolean; noQuestions?: boolean; keepSummaryTag?: boolean } = {},
): Record<string, unknown> {
  const space = opts.spaceTurn ?? null;
  // A space turn the box can't check itself (no chat-guest-v1) never goes open: the driver refuses those first
  // (services/spaceSlack/turnMode.ts), and this keeps a slip read-only.
  const guestCapable = capabilities.includes(CHAT_GUEST_CAPABILITY);
  const mode = space && (!guestCapable || space.profile === 'guest') ? UNTRUSTED_MODE : target.permissionMode;
  // A chat on another engine (SENT_CHAT_ENGINES): its turn is told which, and takes none of Claude's model,
  // backend or effort (the chat's stored choice is a Claude one), which the runner would refuse or misread.
  const other = target.engine && SENT_CHAT_ENGINES[target.engine] ? target.engine : null;
  // Codex's are its own: the chat's stored choice is a GPT model (services/codexChatModel.ts), and its efforts are the chat's levels.
  const ownModels = other ? SENT_CHAT_ENGINES[other].ownModels === true : false;
  return {
    // Never a sender line a person typed, whatever the box (services/chatSender.ts). A people-only block
    // (services/chatPeopleMessages.ts asideBlock) goes ahead of the person's words, after that defusing. Nor a summary
    // card's tag, but in the from-summary route's own first message (keepSummaryTag, routes/chat.ts sendChatMessage).
    chatKey: target.chatKey, cwd: target.cwd, text: `${opts.aside ?? ''}${defuseSenderLine(opts.keepSummaryTag ? text : defuseSummaryTag(text))}`, projectId: target.projectId,
    ...(target.selfhostGateway ? { engine: 'pi', selfhostGateway: true } : other ? { engine: other } : {}),
    // A Codex turn's gateway (services/codexChatModel.ts): its Codex calls `<this>/responses` with the box's agent token.
    ...(other === 'codex' && target.codexGateway ? { codexGateway: target.codexGateway } : {}),
    ...(other === 'codex' && target.claudePdf && capabilities.includes(CHAT_CODEX_CLAUDE_PDF_CAPABILITY) ? { claudePdf: true } : {}),
    ...(other === 'codex' && target.codexContext != null ? { context: target.codexContext } : {}),
    ...((!other || other === 'codex') && target.automationRun ? { automationRun: true, ...(target.automationId ? { automationId: target.automationId } : {}) } : {}),
    workstream: target.workstream, workstreamId: target.workstreamId,
    ...(target.project ? { project: target.project } : {}),
    // A Restart's continuation (from the database, so every API process says it): the box lets only its owner's
    // turn start it, until it has a session (Security Agent, #2339).
    ...(target.handoffFrom ? { continuation: true } : {}),
    requireCheckout: target.requireCheckout,
    permissionMode: permissionModeForAgent(mode, capabilities),
    // chat-guest-v1 (agent/chat-guest.js): the profile and who wrote the prompt, which the box checks before any open mode.
    ...(space && guestCapable ? {
      profile: space.profile, promptAuthorUserId: space.promptAuthorUserId, ownerUserId: space.ownerUserId, mixed: space.mixed, elevated: space.elevated,
      ...(space.memoryChecked ? { memoryChecked: space.memoryChecked.map(v => ({ path: v.path, etag: v.etag })) } : {}),
    } : {}),
    // Live input, to an agent that can take it: the turn this
    // send starts, or the live one running, takes the message in as it runs.
    ...(chatSendsLive(capabilities, opts.liveInput) && (other !== 'codex' || capabilities.includes(CHAT_CODEX_STEER)) ? { liveInput: true } : {}),
    // Queue-only: the send waits for its own turn, never joins a running one (agent/chat-runner.js takesLive/takesGoal):
    // Codex under its steer capability, Claude under chat-queue-only-v1 (an older Claude runner drops it, so
    // chatSendDelivery sends a waiting Claude send there without live input), and a runner with neither queues
    // everything anyway (Devin/Cursor, #2205).
    ...(opts.queueOnly && (other === 'codex' ? capabilities.includes(CHAT_CODEX_STEER) : capabilities.includes(CHAT_LIVE_CAPABILITY)) ? { queueOnly: true } : {}),
    // Always a concrete tier (or its pinned profile id), already the launch
    // string (services/claudeChatModel.ts); the runner drops anything else.
    ...(target.model && (!other || ownModels) ? { model: target.model } : {}),
    // Another backend's model is only that backend's; the caller checked chat-backend-v1.
    ...(other || target.selfhostGateway ? {} : backendFields(target, capabilities)),
    // New session's "Act as an orchestrator". An older runner would drop it anyway.
    ...(target.orchestrator && capabilities.includes(other === 'codex' ? CODEX_ORCHESTRATOR_CAPABILITY : CHAT_ORCHESTRATOR_CAPABILITY) ? { orchestrator: true } : {}),
    // Already checked against chat-images-v1 (services/chatImages.ts).
    ...(opts.images?.length ? { images: opts.images } : {}),
    // Claude's title for the session on each turn-end. An older runner drops it, and its turn-ends carry no title.
    ...(opts.titles ? { titles: true } : {}),
    // Haiku's heading for each run of tool calls. An older runner drops it, and the browser keeps Claude's lead-in or the calls' labels.
    ...(opts.headings ? { headings: true } : {}),
    // Already checked against the chat's backend and ask mode (services/chatEffort.ts); an older runner gets none.
    ...(opts.effort && (!other || ownModels) && capabilities.includes(CHAT_EFFORT_CAPABILITY) ? { effort: opts.effort } : {}),
    // The chat's own space, whose .termag/ the turn loads (services/chatSpace.ts), or null for none: a chat
    // with no space, or one its box isn't granted, loads nothing. Undefined says nothing (the box's default).
    ...(opts.memorySpace !== undefined && capabilities.includes(SPACE_MEMORY_CAPABILITY) ? { spaceMemory: { space: opts.memorySpace } } : {}),
    // Already checked against chat-generative-ui-enabled and the chat's backend (services/chatGenUi.ts): the catalog
    // prompt for this turn, and to a runner that files it (chat-genui-v2) the hint its turns carry instead.
    ...(opts.genUi ? genUiFields(capabilities, opts.genUiHint === true) : {}),
    // Tell the turn when the box restarted
    // since the session's last one, and the first turn on a new box what was lost. In the message, never the system prompt.
    ...(opts.boxNotices && capabilities.includes(CHAT_BOX_NOTICE_CAPABILITY) ? { boxNotices: true } : {}),
    ...(opts.notice && capabilities.includes(CHAT_BOX_NOTICE_CAPABILITY) ? { notice: opts.notice } : {}),
    // chat-plan-spend-enabled, for the owner's send. An older runner drops it and never asks.
    ...(opts.planSpend ? { planSpend: true } : {}),
    // chat-session-heal-enabled: a recorded session with no transcript on the box starts a new one.
    ...(opts.healSession && capabilities.includes(CHAT_SESSION_HEAL_CAPABILITY) ? { healSession: true } : {}),
    // chat-context-breakdown-enabled, for the sender: the box asks Claude Code for its context breakdown once a live
    // turn has answered (agent/chat-turn.js). An older runner drops it, and the ring waits for a /context.
    ...(opts.contextBreakdown ? { contextBreakdown: true } : {}),
    // chat-agents-panel-enabled, for the owner's send: the turn hears of its Agents panel, and of `termag launch` where
    // a launch can start from the chat (agentsLaunch). Never a space turn's (a guest or space orchestrator turn has neither).
    ...(opts.agentsPanel && !space && capabilities.includes(CHAT_AGENTS_PANEL_CAPABILITY)
      ? { agentsPanel: true, ...(opts.agentsLaunch ? { agentsLaunch: true } : {}) } : {}),
    // A repeat of this id is answered as the send that first carried it (agent/chat-send-ids.js).
    ...(opts.sendId ? { sendId: opts.sendId } : {}),
    // chat-confined-mcp-enabled: which broker connectors the turn may reach (services/chatConfinedMcp.ts).
    // Never for a space orchestrator's turn, guest or owner (tech spec §5.7: no MCP in any orchestrator turn).
    ...(space ? {} : brokerMcpField(opts.brokerMcp, capabilities)),
    // review-chat-approvals-enabled, for the owner's send: a review chat's turn on a pull
    // request's checkout runs the review tier, asking the owner before it runs something. Only to a runner that has it.
    ...(opts.approvals && capabilities.includes(CHAT_APPROVALS_CAPABILITY) ? { approvals: true } : {}),
    // The owner's send, with or without approvals: the box records the chat's tier from the owner's turns alone.
    ...(opts.ownerTurn && capabilities.includes(CHAT_APPROVALS_CAPABILITY) ? { ownerTurn: true } : {}),
    // The owner picked No prompts for this review chat and the server's checks passed for this send (routes/chat.ts
    // sendsReviewBypass: the PR's author can write, and it isn't a fork's). Never without approvals.
    ...(opts.approvals && opts.reviewBypass && capabilities.includes(CHAT_APPROVALS_CAPABILITY) && capabilities.includes(CHAT_REVIEW_BYPASS_CAPABILITY)
      ? ('branch' in opts.reviewBypass ? { reviewBypass: true, reviewBypassBranch: opts.reviewBypass.branch, reviewBypassRepo: opts.reviewBypass.repo, reviewBypassCheckedAt: opts.reviewBypass.checkedAt } : { reviewBypassRefused: opts.reviewBypass.refused })
      : {}),
    // A turn nobody is watching (a session follow's update): no prompts or read-only on the box, never the asks.
    ...(opts.unattended && capabilities.includes(CHAT_UNATTENDED_CAPABILITY) ? { unattended: true } : {}),
    // An automatic turn (an ask's completion notice) is never left waiting on a question: the box turns blocking
    // questions off for it (agent/chat-runner.js codexAsksPerson). It is never the owner's turn either, so no question
    // comes from it. Its own mark, never inferred from liveInput.
    ...(opts.noQuestions ? { noQuestions: true } : {}),
    // project-files-enabled: the turn's Project files and My files, already granted to its box
    // (services/projectFiles.ts turnFilesFor), for its TERMAG_SPACE and TERMAG_MY_FILES. Only to a box that sets them.
    ...(opts.files && capabilities.includes(PROJECT_FILES_CAPABILITY) ? { files: opts.files } : {}),
  };
}

/** A space orchestrator turn's fields (services/spaceSlack/turnMode.ts selectTurnMode), for chat-guest-v1. */
export interface SpaceTurnFields {
  profile: TurnProfile;
  promptAuthorUserId: string;
  ownerUserId: string;
  mixed: boolean;
  elevated: boolean;
  /**
   * The memory the backend judged, `(path, etag)`: an open turn whose session loaded anything else runs as a
   * guest on the box (agent/chat-guest.js uncheckedMemory), which closes the first-turn race.
   */
  memoryChecked?: ReadonlyArray<{ path: string; etag: string }>;
}

/** The agent loads a space's shared memory into its chat turns (agent/space-memory.js). */
export const SPACE_MEMORY_CAPABILITY = 'space-memory-v1';

/** The agent sets a turn's TERMAG_SPACE and TERMAG_MY_FILES from its `files` (agent/chat-runner.js); services/projectFiles.ts says the same. */
export const PROJECT_FILES_CAPABILITY = 'project-files-v1';

/** What a chat's turn loads, from its fixed space (services/chatSpace.ts): the name while its box is granted it, else none. */
export function chatMemorySpace(place: { space: { name: string } | null; reachable: boolean }): string | null {
  return place.space && place.reachable ? place.space.name : null;
}

export type ChatStopScope = 'turn' | 'all';

/** The stop a request asks for: only `turn` stops less than everything. */
export function chatStopScope(raw: unknown): ChatStopScope {
  return raw === 'turn' ? 'turn' : 'all';
}

/** Whether this agent can stop only a live turn's current work. */
export function chatStopsTurn(capabilities: readonly string[]): boolean {
  return capabilities.includes(CHAT_INTERRUPT_CAPABILITY);
}

/** The chat-interrupt RPC: a turn-only stop goes only to an agent that knows it; any other is the whole stop. */
export function chatInterruptRpcPayload(chatKey: string, capabilities: readonly string[], scope: ChatStopScope): { chatKey: string; scope?: 'turn' } {
  return { chatKey, ...(scope === 'turn' && chatStopsTurn(capabilities) ? { scope: 'turn' as const } : {}) };
}

/**
 * Whether this viewer is offered the context popover's actions, as GET …/chat
 * reports it: `ready` on a runner with chat-context-v1, `update` on an older
 * one (the browser shows them disabled, with why), and null in an ask's
 * chat, which never offers them (its session follows the thread's clone,
 * agent/ask-chat.js).
 */
export function chatContextActions(capabilities: readonly string[], ask: boolean): 'ready' | 'update' | null {
  if (ask) return null;
  return capabilities.includes(CHAT_CONTEXT_CAPABILITY) ? 'ready' : 'update';
}

export type ChatContextAction = 'clear' | 'compact' | 'resume';

/** The action a POST …/chat/context asks for, or null for anything else. */
export function chatContextAction(raw: unknown): ChatContextAction | null {
  return raw === 'clear' || raw === 'compact' || raw === 'resume' ? raw : null;
}

/**
 * Why this chat cannot take an action at all, whatever its state: what it
 * runs on. Clear and Resume move the runner's session id. Compact starts a provider operation
 * on that session. Older Codex runners have neither operation.
 */
export function chatContextRefusals(engine: string | null | undefined, backend: string | null | undefined, capabilities: readonly string[] = []): Partial<Record<ChatContextAction, string>> {
  if (engine === 'codex' && capabilities.includes(CHAT_CODEX_CONTEXT)) return {};
  if (engine !== 'claude') {
    const why = engine === 'codex' ? 'Update the box agent to use context controls with Codex.' : "This agent's chats can't do this yet.";
    return { clear: why, compact: why, resume: why };
  }
  return backend ? { compact: "Compacting runs on Claude's own models; this chat runs on another backend." } : {};
}

/** Whether a send can go into a running live turn: one that may go live (not a termag notice), on an agent with chat-live-v1. */
export function chatSendsLive(capabilities: readonly string[], liveInput: boolean | undefined): boolean {
  return liveInput === true && capabilities.includes(CHAT_LIVE_CAPABILITY);
}

/** A workstream whose chat a clear stops: the id keys the chat, the name is what a refusal shows. */
export interface ChatWorkstream {
  id: string;
  name: string;
}

/** What the box did with one workstream's chat. `workstream` is its name. */
export type ChatClearResult =
  | { workstream: string; cleared: number; stopped: boolean }
  | { workstream: string; skipped: 'runner-missing' | 'offline' }
  | { workstream: string; error: string };

/**
 * Drop every queued message and stop the running turn of a project's chats
 * on its box (the agent's chat-clear), for a chat being archived or deleted:
 * nothing it left behind may run later. `send` is sendForProject bound to
 * the project's host. An agent without the RPC, or one offline, is reported,
 * not thrown: its box parks any queue it finds after a restart anyway, and
 * only a live chat resumes one.
 */
export async function clearChatsOnBox(
  send: (type: string, payload: Record<string, unknown>) => Promise<unknown>,
  projectId: string,
  workstreams: readonly ChatWorkstream[],
): Promise<ChatClearResult[]> {
  const out: ChatClearResult[] = [];
  for (const { id, name: workstream } of workstreams) {
    try {
      const r = (await send('chat-clear', { chatKey: chatKeyFor(projectId, id) })) as { cleared?: number; stopped?: boolean } | null;
      out.push({ workstream, cleared: Number(r?.cleared) || 0, stopped: Boolean(r?.stopped) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/Unknown command/.test(message)) out.push({ workstream, skipped: 'runner-missing' });
      else if (/not connected|offline/i.test(message)) out.push({ workstream, skipped: 'offline' });
      else out.push({ workstream, error: message });
    }
  }
  return out;
}

type Block = { type?: unknown; name?: unknown; input?: unknown };

const THINKING = 'Thinking';
const PREVIEW_MAX = 120;

/** The first non-empty line of an assistant message's text, for a list preview. */
function assistantPreview(blocks: readonly Block[]): string | null {
  for (const b of blocks) {
    if (b?.type !== 'text' || typeof (b as { text?: unknown }).text !== 'string') continue;
    const line = ((b as { text: string }).text.split('\n').find(l => l.trim() !== '') ?? '').replace(/\s+/g, ' ').trim();
    if (line) return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX - 1)}…` : line;
  }
  return null;
}

/**
 * The status the agent session takes for one chat event, or null for an
 * event that does not move it: a turn is `working` from its start until
 * Claude answers (`result`) or the turn ends. A live turn (agent
 * chat-live-v1) stays open after an answer while a background task runs,
 * and is `working` again when it takes in another message (its replayed
 * `user` line) or a task's end sets it going: Claude Code says so with a
 * `task_notification`, then starts that query with an `init`, before any
 * `assistant` (a thinking-only one moves nothing). The
 * message is what lists preview, so it is the last thing Claude said
 * (`prevMessage` carries it across tool calls and the turn end), never a
 * tool call's arguments.
 */
export function statusForChatEvent(event: unknown, prevMessage?: string): ChatStatusPost | null {
  if (!event || typeof event !== 'object') return null;
  // An event the transcript draws but that says nothing of the turn (the synthetic AskUserQuestion a settled
  // question becomes, agent/codex-events.js): a question still waiting keeps the session waiting on the person.
  if ((event as { statusQuiet?: unknown }).statusQuiet === true) return null;
  const ev = event as { type?: unknown; subtype?: unknown; isReplay?: unknown; message?: { content?: unknown }; title?: unknown };
  const kept = prevMessage && prevMessage !== THINKING ? prevMessage : undefined;
  switch (ev.type) {
    // The turn waits on the person's Allow or Deny (agent/chat-approvals.js): the session needs them, as a pane's
    // permission prompt does (waitingReason approval: the sidebar's and Reviews' "Needs you").
    case 'permission-request':
      return { status: 'waiting', waitingReason: 'approval', message: typeof ev.title === 'string' && ev.title.trim() ? `Asks: ${ev.title.trim().slice(0, 200)}` : 'Asks before running something' };
    // Answered: working again, unless another of the turn's requests still waits (`waiting`, agent/chat-approvals.js).
    case 'permission-answer':
      return typeof (ev as { waiting?: unknown }).waiting === 'number' && (ev as { waiting: number }).waiting > 0
        // Which one still waits isn't in the answer, and the message named the request it answered: say it generally.
        ? { status: 'waiting', waitingReason: 'approval', message: 'Asks before running something' }
        : { status: 'working', message: THINKING };
    // A Codex turn waits on the person's answer to its question (agent/chat-questions.js): it needs them too.
    case 'question-request': {
      const qs = Array.isArray((ev as { questions?: unknown }).questions) ? (ev as { questions: Array<{ question?: unknown }> }).questions : [];
      const first = typeof qs[0]?.question === 'string' ? (qs[0].question as string).trim() : '';
      return { status: 'waiting', waitingReason: 'user_input', message: first ? `Asks you: ${first.slice(0, 200)}` : 'Asks you a question' };
    }
    case 'question-answer':
      return typeof (ev as { waiting?: unknown }).waiting === 'number' && (ev as { waiting: number }).waiting > 0
        ? { status: 'waiting', waitingReason: 'user_input', message: 'Asks you a question' }
        : { status: 'working', message: THINKING };
    case 'turn-start':
      return { status: 'working', message: THINKING };
    case 'assistant': {
      const blocks = Array.isArray(ev.message?.content) ? ev.message!.content as Block[] : [];
      const text = assistantPreview(blocks);
      if (text) return { status: 'working', message: text };
      const tool = blocks.some(b => b?.type === 'tool_use' && typeof b.name === 'string');
      return tool ? { status: 'working', message: prevMessage || THINKING } : null;
    }
    case 'user':
      return ev.isReplay === true && typeof ev.message?.content === 'string' ? { status: 'working', message: THINKING } : null;
    case 'system':
      return ev.subtype === 'task_notification' || ev.subtype === 'init' ? { status: 'working', message: prevMessage || THINKING } : null;
    case 'result':
    case 'turn-end':
      return kept ? { status: 'idle', message: kept } : { status: 'idle' };
    default:
      return null;
  }
}

/** The longest session title the sidebar keeps; Claude's own are a few words. */
export const SESSION_TITLE_MAX = 80;

/**
 * The title a chat event reports for its session, on one line, without
 * control or direction characters, cut to SESSION_TITLE_MAX: a turn-end's
 * `title`, Claude's own (agent/session-title.js), or a `session-title`
 * frame, the one the box generates where Claude names no session (Bedrock).
 * Null for any other event or a blank.
 */
export function sessionTitleOf(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  const ev = event as { type?: unknown; title?: unknown };
  if ((ev.type !== 'turn-end' && ev.type !== 'session-title') || typeof ev.title !== 'string') return null;
  const line = ev.title
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return null;
  const chars = Array.from(line);
  return chars.length > SESSION_TITLE_MAX ? `${chars.slice(0, SESSION_TITLE_MAX - 1).join('')}…` : line;
}

/**
 * Keep a chat's session title on its workstream, where the project list (and
 * so the sidebar) reads it. Only a change writes: Claude reports the same
 * title every turn, and an unchanged one costs no list push
 * (services/workspaceWrites.ts watches the field). True when it wrote.
 */
export async function saveSessionTitle(projectId: string, workstreamId: string, title: string, now = new Date()): Promise<boolean> {
  // Claude's title never replaces a person's rename (Workstream.sessionTitleSource).
  const { count } = await prisma.workstream.updateMany({
    where: {
      id: workstreamId, projectId,
      AND: [
        { OR: [{ sessionTitle: null }, { sessionTitle: { not: title } }] },
        { OR: [{ sessionTitleSource: null }, { sessionTitleSource: { not: 'person' } }] },
      ],
    },
    data: { sessionTitle: title, sessionTitleAt: now, sessionTitleSource: 'claude' },
  });
  return count > 0;
}

/**
 * A person's name for the chat's session (the desktop app's rename, POST
 * /api/cli/v1/projects/:id/chat/title), cut and cleaned as Claude's are. It
 * sticks against Claude's later titles; between people the newer one wins.
 * Null when the title has nothing in it.
 */
export async function renameSessionFor(projectId: string, workstreamId: string, raw: unknown, now = new Date()): Promise<{ title: string; titleAt: string } | null> {
  const title = sessionTitleOf({ type: 'session-title', title: raw });
  if (!title) return null;
  await prisma.workstream.updateMany({
    where: { id: workstreamId, projectId },
    data: { sessionTitle: title, sessionTitleAt: now, sessionTitleSource: 'person' },
  });
  return { title, titleAt: now.toISOString() };
}

export interface ChatPush {
  /** The agent session the chat belongs to. */
  sessionName: string;
  /** The project owner's unix username: the only identity chat delivery is authorized by. */
  owner: string;
  instanceId: string;
  /** The chat's workstream id as the box sent it, or null from an agent that sends none: what a member's frames are matched by. */
  workstreamId: string | null;
  /** `seq`: the event's line in its turn's log, from 1 (a durable runner); null from an older agent. */
  payload: { type: 'chat'; projectId: string; workstream: string; turnId: string | null; seq: number | null; event: unknown };
}

type Pusher = (push: ChatPush) => void;
let pusher: Pusher | null = null;

/**
 * Whether a status client may receive a chat's frames, which carry prompts
 * and file contents: the project's owner, or a user this very project is
 * shared with. A share of another project of the same owner's is not enough.
 *
 * Both `owner` and `unixUsername` are raw unix usernames, so they are compared
 * raw — never through `tmuxSafeName`, which folds `.` and `:` to `_` and would
 * let `jane_doe` receive `jane.doe`'s chats.
 */
/**
 * A chat event only the project's owner receives, never a collaborator the
 * project is shared with: a `plan-usage` notice is the box owner's own Claude
 * seat spend (agent/claude-plan-usage.js), not part of the conversation.
 */
export function ownerOnlyChatEvent(event: unknown): boolean {
  return !!event && typeof event === 'object' && (event as { type?: unknown }).type === 'plan-usage';
}

/**
 * Where one status socket gets a chat push (index.ts setChatPushCallback): the
 * project's owner always, a collaborator through their share (mayReceiveChat),
 * except an owner-only event (ownerOnlyChatEvent), which a collaborator never gets.
 */
export function chatPushRoute(event: unknown, owner: string, viewerUnixUsername: string): 'owner' | 'share' | 'none' {
  if (viewerUnixUsername === owner) return 'owner';
  return ownerOnlyChatEvent(event) ? 'none' : 'share';
}

export function mayReceiveChat(
  chat: { owner: string; projectId: string; workstreamId?: string | null },
  viewer: { unixUsername: string; sharedProjectIds: ReadonlySet<string>; memberChats?: ReadonlySet<string> },
): boolean {
  if (viewer.unixUsername === chat.owner || viewer.sharedProjectIds.has(chat.projectId)) return true;
  // A joined member of this one chat: its frames, never the project's other chats'. By the
  // workstream's id, never its name, which a rename can move to another chat mid-turn (Devin, #2690); a frame without
  // one (an agent that sends none) goes to no member. The key is chatMemberAccess.ts memberChatKey's, written out:
  // that module is not one this one may import.
  return !!chat.workstreamId && !!viewer.memberChats?.has(`${chat.projectId}\n${chat.workstreamId}`);
}

/** index.ts sets this to push `{type: 'chat'}` to the status WebSocket clients that may see the session. */
export function setChatPushCallback(fn: Pusher | null): void {
  pusher = fn;
}

// project id -> what a frame needs, briefly: a turn sends hundreds of frames.
const projectCache = new Map<string, { at: number; value: { name: string; owner: string; instanceId: string | null } | null }>();
const PROJECT_CACHE_MS = 30_000;

async function projectFor(projectId: string): Promise<{ name: string; owner: string; instanceId: string | null } | null> {
  const hit = projectCache.get(projectId);
  if (hit && Date.now() - hit.at < PROJECT_CACHE_MS) return hit.value;
  const row = await prisma.project.findUnique({
    where: { id: projectId },
    select: { name: true, instanceId: true, archived: true, user: { select: { unixUsername: true } } },
  });
  const value = row && !row.archived ? { name: row.name, owner: row.user.unixUsername, instanceId: row.instanceId } : null;
  projectCache.set(projectId, { at: Date.now(), value });
  return value;
}

/**
 * The project as `projectFor`, but a cached row whose box is not the one the
 * frame came from is re-read once: right after a project is re-pointed to a
 * new box the 30s cache would otherwise drop the new box's frames.
 */
async function projectForBox(projectId: string, instanceId: string): Promise<{ name: string; owner: string; instanceId: string | null } | null> {
  let project = await projectFor(projectId);
  if (project && project.instanceId !== instanceId) {
    projectCache.delete(projectId);
    project = await projectFor(projectId);
  }
  return project;
}

/**
 * Write the chat runner's own status for its session. A desktop thread in the
 * same checkout posts to the same key, so it goes through the turn rule like
 * any post (services/sessionTurns.ts); elsewhere it is written as it is.
 */
/** What a chat event says of its session: working, idle, or waiting on the person (an approval). */
export interface ChatStatusPost { status: 'working' | 'idle' | 'waiting'; message?: string; waitingReason?: 'approval' | 'user_input' }

/** `source` is the turn's own (chatStatusSource: `chat-runner`, or `chat-runner:<engine>` for an engine of its own). */
function writeChatStatus(sessionName: string, instanceId: string | null, status: ChatStatusPost['status'], message?: string, waitingReason?: ChatStatusPost['waitingReason'], source: string = CHAT_STATUS_SOURCE): void {
  const effective = settleTurnPost(statusKey(instanceId, sessionName), { status, source, message, ...(waitingReason ? { waitingReason } : {}) });
  setStatus(sessionName, effective.status, {
    source: effective.source, message: effective.message,
    ...(effective.waitingReason !== undefined ? { waitingReason: effective.waitingReason } : {}),
  }, undefined, instanceId);
}

/** A chat session's status that only a turn holds: working, or waiting on the person's answer to an approval or a question. */
function heldByTurn(st: { status?: string; waitingReason?: string | null }): boolean {
  return st.status === 'working' || (st.status === 'waiting' && (st.waitingReason === 'approval' || st.waitingReason === 'user_input'));
}

/** Return a `chat-runner` session that is stuck `working` (or waiting on an approval) to idle: no turn runs. */
export function reconcileChatStatus(sessionName: string, instanceId: string | null): void {
  const st = getStatus(sessionName, instanceId);
  if (isChatStatusSource(st.source) && heldByTurn(st)) {
    writeChatStatus(sessionName, instanceId, 'idle', undefined, undefined, st.source);
    notifyStatusChange(sessionName, instanceId);
  }
}

// A chat turn streams frames continuously (partial-message deltas, tool
// events), so this much silence from a `working` chat means the box dropped
// its socket or the agent died mid-turn, not a slow turn.
const CHAT_STALE_MS = 120_000;
// A turn waiting on an approval sends nothing until it is answered or times out (15 minutes, agent/chat-approvals.js).
const CHAT_APPROVAL_STALE_MS = 16 * 60_000;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Flip to idle any `chat-runner` session left `working` past CHAT_STALE_MS, or waiting on an approval past its timeout. */
export function sweepStaleChatStatus(now: number = Date.now()): number {
  let swept = 0;
  for (const [key, st] of getAllStatuses()) {
    if (!isChatStatusSource(st.source) || !heldByTurn(st)) continue;
    if (now - new Date(st.updatedAt).getTime() <= (st.status === 'waiting' ? CHAT_APPROVAL_STALE_MS : CHAT_STALE_MS)) continue;
    const { instanceId, session } = parseStatusKey(key);
    writeChatStatus(session, instanceId, 'idle', undefined, undefined, st.source);
    notifyStatusChange(session, instanceId);
    swept++;
  }
  return swept;
}

/** Leader-only: the stale-chat-status sweep. The turn-end frame is the normal path. */
export function startChatStatusSweep(): void {
  if (sweepTimer) return;
  const sweep = traceSweep('chat-status', () => sweepStaleChatStatus());
  sweepTimer = setInterval(() => {
    try { sweep(); } catch (err) { console.error('[CHAT] status sweep failed:', err instanceof Error ? err.message : String(err)); }
  }, 30_000);
  sweepTimer.unref?.();
}

export function stopChatStatusSweep(): void {
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
}

// Per-project serialization of chat-event handling. Each frame's project
// lookup is async, and two cache misses can resolve out of order, so without
// this a content_block_delta could be pushed before its content_block_start,
// or a turn-end before the next turn-start — reordering the browser sees as
// dropped words or a session stuck idle. Chaining per project keeps frames
// leaving in arrival order; different projects do not block each other.
const relayChains = new Map<string, Promise<void>>();

/**
 * Whether each chat's last turn, as its turn-start said, ran the review tier or No prompts:
 * for a history read from the store while the box can't answer. Memory only: after a restart, unknown until a turn.
 */
const lastReviewTier = new Map<string, boolean>();
export function lastTurnRanReviewTier(projectId: string, workstream: string): boolean {
  return lastReviewTier.get(`${projectId}|${workstream}`) === true;
}

/**
 * Idle compaction's turns (services/idleCompaction.ts), kept quiet: nobody asked for them, so they write no
 * status (no Working in the sidebar, no unseen dot, no move of the box's idle clock) and push no turn
 * notification. Their transcript frames still go out, so an open chat shows the compact. The sweep marks the
 * chat just before its compact; the turn-start that says compact claims the mark for its turn id.
 */
const QUIET_MARK_MS = 2 * 60_000;
const QUIET_TURN_MS = 30 * 60_000;
const quietMarks = new Map<string, number>();
const quietTurns = new Map<string, number>();
const quietKey = (projectId: string, workstreamId: string) => `${projectId}|${workstreamId}`;

/** The next compact turn on this chat is idle compaction's: keep it quiet. */
export function expectQuietCompact(projectId: string, workstreamId: string, now: number = Date.now()): void {
  quietMarks.set(quietKey(projectId, workstreamId), now + QUIET_MARK_MS);
}

/** The compact was refused or failed: no turn of it is coming. */
export function cancelQuietCompact(projectId: string, workstreamId: string): void {
  quietMarks.delete(quietKey(projectId, workstreamId));
}

/** Whether this frame is a quiet turn's, claiming the mark at its turn-start. */
export function quietChatFrame(projectId: string, workstreamId: string, turnId: string | null, event: unknown, now: number = Date.now()): boolean {
  if (!turnId) return false;
  for (const [k, until] of quietMarks) if (until < now) quietMarks.delete(k);
  for (const [k, until] of quietTurns) if (until < now) quietTurns.delete(k);
  const ev = event as { type?: unknown; compact?: unknown } | null;
  if (ev?.type === 'turn-start' && ev.compact === true && workstreamId) {
    const key = quietKey(projectId, workstreamId);
    if (quietMarks.has(key)) { quietMarks.delete(key); quietTurns.set(turnId, now + QUIET_TURN_MS); }
  }
  if (!quietTurns.has(turnId)) return false;
  if (ev?.type === 'turn-end') quietTurns.delete(turnId);
  return true;
}

export function resetQuietCompactsForTests(): void {
  quietMarks.clear();
  quietTurns.clear();
}

async function handleChatFrame(instance: { id: string }, msg: Record<string, unknown>, projectId: string, workstream: string): Promise<void> {
  const project = await projectForBox(projectId, instance.id);
  // Only the box the project lives on speaks for its chat.
  if (!project || project.instanceId !== instance.id) return;
  // The turns running on this box, for the MCP audit log (services/runningChatTurns.ts).
  noteChatFrame(instance.id, msg);
  // The owner's turns alone say the tier: a sharee's turn, or a compact, leaves what the owner's last one said.
  const started = msg.event as { type?: unknown; approvals?: unknown; reviewBypass?: unknown; ownerTurn?: unknown } | null;
  // A turn-start with approvals or No prompts is the owner's too (only theirs carry them), from an agent without ownerTurn.
  const tierSaid = started?.approvals === true || started?.reviewBypass === true;
  if (started?.type === 'turn-start' && (started.ownerTurn === true || tierSaid)) lastReviewTier.set(`${projectId}|${workstream}`, tierSaid);
  const sessionName = tmux.sessionName(project.owner, project.name, 'agent', workstream);
  const prev = getStatus(sessionName, instance.id);
  const quiet = quietChatFrame(projectId, typeof msg.workstreamId === 'string' ? msg.workstreamId : '', typeof msg.turnId === 'string' ? msg.turnId : null, msg.event);
  const next = quiet ? null : statusForChatEvent(msg.event, prev.message);
  // Claude's first words in a New session end its start timing (services/sessionStartTiming.ts).
  if ((msg.event as { type?: unknown } | null)?.type === 'assistant' && next?.message && next.message !== THINKING) noteFirstText(projectId, workstream);
  if (next) {
    // A turn-start names its engine; the turn's later frames keep the source it set.
    const ev = msg.event as { type?: unknown; engine?: unknown };
    const source = ev.type === 'turn-start' ? chatStatusSource(ev.engine) : (isChatStatusSource(prev.source) ? prev.source! : CHAT_STATUS_SOURCE);
    writeChatStatus(sessionName, instance.id, next.status, next.message, next.waitingReason, source);
    notifyStatusChange(sessionName, instance.id);
    pushOnChatTurn({ projectId, workstream, session: sessionName, prev: prev.status, next: next.status, event: msg.event });
  }
  // The relay checked the workstream id against the chat key; the write checks it is this project's.
  const title = sessionTitleOf(msg.event);
  if (title && typeof msg.workstreamId === 'string' && msg.workstreamId) {
    void saveSessionTitle(projectId, msg.workstreamId, title).then(changed => {
      // A new title, as the session.titled event, unless the owner turned it off (services/sessionTitleEvent.ts).
      if (changed) return recordSessionTitle({ projectId, workstream, title, source: 'claude' });
    }).catch(err => {
      console.error('[CHAT] session title not saved:', err instanceof Error ? err.message : String(err));
    });
  }
  // What the turn cost, added to its session's (services/chatTurnCost.ts); an ask's turns are its chat workstream's.
  // A turn the engine priced nothing for (a Fireworks Auto turn) is estimated from its record's
  // tokens at its serving model's list price, into Workstream.costEstimatedUsd — never into costUsd.
  const cost = turnCostOf(msg.event);
  if (cost && typeof msg.workstreamId === 'string' && msg.workstreamId) {
    void queueTurnCost(projectId, msg.workstreamId, cost, err => {
      console.error('[CHAT] turn cost not saved:', err instanceof Error ? err.message : String(err));
    });
  } else if (typeof msg.workstreamId === 'string' && msg.workstreamId) {
    const estimate = turnEstimateOf(msg.event);
    if (estimate) {
      void queueTurnEstimate(projectId, msg.workstreamId, estimate, err => {
        console.error('[CHAT] turn cost estimate not saved:', err instanceof Error ? err.message : String(err));
      });
    }
  }
  // The turn in the run ledger (services/runLedger/store.ts, behind run-ledger-enabled for the owner).
  if ((msg.event as { type?: unknown } | null)?.type === 'turn-end' && typeof msg.workstreamId === 'string' && msg.workstreamId && typeof msg.turnId === 'string' && msg.turnId) {
    void queueLedgerTurn(projectId, msg.workstreamId, msg.turnId, msg.event, err => {
      console.error('[CHAT] run ledger turn not saved:', err instanceof Error ? err.message : String(err));
    });
  }
  // The box handed the session to the desktop's thread, or took it back (services/chatHolder.ts).
  const holder = chatHolderOf(msg.event);
  if (holder && typeof msg.workstreamId === 'string' && msg.workstreamId) {
    try {
      await saveChatHolder(projectId, msg.workstreamId, holder, new Date());
    } catch (err) {
      console.error('[CHAT] chat holder not saved:', err instanceof Error ? err.message : String(err));
    }
  }
  // The session a runner turn started on, at its init rather than once its transcript is stored (services/chatHolder.ts).
  const runnerSession = runnerSessionOf(msg.event);
  if (runnerSession && typeof msg.workstreamId === 'string' && msg.workstreamId) {
    try {
      await saveRunnerSession(projectId, msg.workstreamId, runnerSession);
    } catch (err) {
      console.error('[CHAT] runner session not saved:', err instanceof Error ? err.message : String(err));
    }
  }
  pusher?.({
    sessionName,
    owner: project.owner,
    instanceId: instance.id,
    workstreamId: typeof msg.workstreamId === 'string' && msg.workstreamId ? msg.workstreamId : null,
    payload: {
      type: 'chat', projectId, workstream,
      turnId: typeof msg.turnId === 'string' ? msg.turnId : null,
      seq: Number.isInteger(msg.seq) && (msg.seq as number) > 0 ? msg.seq as number : null,
      event: msg.event,
    },
  });
  if (eventListeners.size) {
    const seen: ChatEventSeen = {
      projectId, workstream, workstreamId: typeof msg.workstreamId === 'string' ? msg.workstreamId : '',
      instanceId: instance.id, turnId: typeof msg.turnId === 'string' ? msg.turnId : null, event: msg.event,
    };
    for (const l of eventListeners) {
      try { l(seen); } catch (err) { console.error('[CHAT] event listener failed:', err instanceof Error ? err.message : String(err)); }
    }
  }
}

/** Relay `chat-event` frames from box agents. Returns the unsubscribe. */
export function startChatRelay(): () => void {
  return onBoxAgentFrame('chat-event', ({ instance, msg }) => {
    const projectId = typeof msg.projectId === 'string' ? msg.projectId : '';
    const workstream = typeof msg.workstream === 'string' ? msg.workstream : 'main';
    const workstreamId = typeof msg.workstreamId === 'string' ? msg.workstreamId : '';
    if (!PROJECT_ID_RE.test(projectId) || !WORKSTREAM_RE.test(workstream) || !WORKSTREAM_ID_RE.test(workstreamId)) return;
    if (msg.chatKey !== chatKeyFor(projectId, workstreamId)) return;
    const prev = relayChains.get(projectId) ?? Promise.resolve();
    const task = prev.then(() => handleChatFrame(instance, msg, projectId, workstream)).catch(err => {
      console.error('[CHAT] relay failed:', err instanceof Error ? err.message : String(err));
    });
    relayChains.set(projectId, task);
    // Drop the chain once it has drained, so an idle project does not leak an entry.
    void task.finally(() => { if (relayChains.get(projectId) === task) relayChains.delete(projectId); });
  });
}
