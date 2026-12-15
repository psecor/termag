// The simple UI's SDK chat, as data: one reducer over Claude Code's
// stream-json events (live, through the chat runner) and its transcript
// entries (history, same shapes), producing the items the chat renders —
// user bubbles, assistant text (streamed), tool cards with their results —
// and the one status line. Unknown events are ignored, never fatal.
import { estimatedErgoCost, estimatedFireworksCost, isFireworksServingId, modelPriceRow, tokensOf, withExtraTurn, type ExtraUsage, type ModelPrices, type TurnTokens } from './sessionUsage';
import { contextReadingOf, type ContextReading } from './contextReading';
import { handoffRequestOf } from './handoff';
import { isClaudeAuthError } from './claudeLogin';
import { emptyUsage, promptTokens, withCompactWindow, withLaunchWindow, withMessageUsage, withPlanSpend, withRateLimit, withResultUsage, withSpendReset, type ChatUsage } from './contextUsage';
import { agentResult, isAgentTool, mergeInfo, notificationInfo, taskEvent, taskStatus, type SubagentInfo, type SubagentRecord } from './subagents';
import { contextUsageMarkdown, type StoredContextUsage } from './contextBreakdown';
import { DONE_YOUR_TURN, statusText } from './statusWords';
import { chatGoal, type ChatGoal } from './chatGoal';
import { senderField, splitAsides, splitSender, type ChatSender } from './chatSender';

/** What a turn that started a new session, because the box no longer had the chat's, says. */
export const SESSION_LOST_NOTE = "This box no longer has this chat's earlier conversation, so Claude started a new session. It won't remember what came before.";

/**
 * An image in a user message: `src` while it is only in this browser (a data
 * URL), `path` once the box keeps it (read through GET /api/projects/:id/image).
 */
export interface ChatImage { mediaType: string; src?: string; path?: string; /** A PDF's file name. */ name?: string }

/**
 * A tool_result body a history page carried only a head of (agent
 * chat-tool-result-v1): the session, the entry's uuid and the call it answers,
 * which the box reads the whole body by.
 */
export interface ToolResultRef { sessionId: string; uuid: string; toolUseId: string; /** The whole body's length in characters. */ chars: number }

export type ChatItem =
  | {
    kind: 'user'; key: string; text: string; pending?: boolean; uuid?: string; turnId?: string; images?: ChatImage[];
    /** Who sent it, in a multiplayer chat: the runner's sender line, taken off `text` (chat/chatSender.ts). */
    from?: ChatSender;
    /** How many people-only messages went to the agent with it, ahead of its words (taken off `text`). */
    asides?: number;
    /** A people-only message: to the people in the chat, never the agent's. Drawn from its list. */
    peopleOnly?: boolean;
    /** A pending bubble the box's queue gave back (withWaiting): anyone's, not a send of this view's own. */
    fromQueue?: boolean;
    /** A pending message the running turn took (chat-live-v1): not queued, it reads it at its next step. */
    live?: boolean;
    /** A pending message the box holds behind the running turn (the send's answer said queued, or the history's `waiting`). */
    queued?: boolean;
    /** The send id it went with (chat-send-ids.js), while the box still holds it: the bubble's edit and delete name it (chat-queue-edit-v1). */
    sendId?: string;
    /** Already delivered into the running turn's inbox (history's `waiting[].inbox`): the queue edit refuses it as taken, so the bubble shows no pencil or trash. */
    inbox?: boolean;
    /** A pending message whose send hasn't answered yet: neither taken nor queued so far. */
    sending?: boolean;
    /** Taken in while a turn ran (a live replay, or the agent's entry from a queued_command): never what started a turn. */
    midTurn?: boolean;
    /**
     * When it was sent (ISO, the box's clock): its turn-start's `at`, else its transcript or stream line's `timestamp`
     * (userTime). Never a guess and never the browser's clock, so a message with neither has none; a pending one, none yet.
     */
    at?: string;
  }
  /** `at`: the time of the assistant line that carried it (its own `timestamp`), never a guess; a reply's stamp starts there. */
  | { kind: 'text'; key: string; text: string; streaming: boolean; at?: string }
  | {
    kind: 'tool'; key: string; id: string; name: string; input: unknown;
    inputJson: string; result: string | null; isError: boolean; done: boolean;
    /** A Skill call's instructions (its SKILL.md), which Claude Code adds as a synthetic user message. */
    skill?: string;
    /**
     * A call Claude sent to the background (Bash's `run_in_background`): its
     * result only says it started, so the card follows the task itself, from
     * `running` to how its notification says it ended.
     */
    background?: BackgroundState;
    /** That background call's task id (its result's "ID: …"), which the box's task list names. */
    taskId?: string;
    /**
     * When the call was made and when its result came (ISO, the box's
     * clock): the stream's and the transcript's own `timestamp`. Without one,
     * the nearest earlier event's time (`ChatState.clock`), marked `startGuessed` / `endGuessed`.
     */
    startedAt?: string | null;
    endedAt?: string | null;
    startGuessed?: true;
    endGuessed?: true;
    /**
     * The box cut this result short for the history page's byte budget
     * (agent chat-tool-result-v1): `result` is its head, and this names the
     * body, which chatApi.toolResult hands out on demand.
     */
    resultRef?: ToolResultRef;
  }
  /** A skill's instructions loaded without a Skill call (a typed slash command). */
  | { kind: 'skill'; key: string; name: string; text: string }
  | { kind: 'error'; key: string; text: string }
  /** Something the user did, said in neutral words: "Stopped by you". */
  /** `info`: a note about the turn, not a stop; isStopNote tells them apart. */
  | { kind: 'note'; key: string; text: string; info?: true }
  /**
   * The box ran the turn read-only though the chat asked for full tools (agent settleTurnMode): why, and what undoes it.
   * `repeat`: the turn before ran read-only for the same reason and fix, so the transcript says nothing more
   * (the composer's Read-only chip, ReadOnlyTurnNotice.tsx, still has it all).
   */
  | { kind: 'readonly'; key: string; reason: string; fix?: string; repeat?: true }
  /**
   * What the turn's agent asked before it ran something (agent/chat-approvals.js): the
   * person's Allow or Deny. `id` is the turn's own (p1, p2, …) and `turnId` the frame's, which the answer names.
   */
  | ApprovalItem
  /**
   * What a Codex turn asked the person and waits on (request_user_input, agent/chat-questions.js): its questions, each
   * with the agent's options and a free-text answer. `id` is the turn's own (q1, q2, …) and `turnId` the frame's.
   */
  | QuestionItem
  /**
   * A slash command Claude Code ran itself (a mod's `/reload-plugins`), never
   * the model's: one line, "Ran /reload-plugins: not available over a remote connection".
   */
  | { kind: 'command'; key: string; name: string; args: string; output: string | null; folded: string[] }
  /**
   * Where the chat's context was cleared or compacted (agent chat-context-v1).
   * Above a clear is not in Claude's context; above a compact is, as Claude's
   * summary. `undone`: Resume put the cleared session back.
   */
  | {
    kind: 'divider'; key: string; at: string | null; variant: 'cleared' | 'compacted'; undone?: boolean; preTokens?: number | null; engineSwitch?: { to: 'claude' | 'codex'; carriedText: boolean };
    /** A clear a handoff made (agent/chat-handoff.js): its id. The divider says the chat continues from it. */
    handoff?: string;
    /** A compacted divider's summary, the transcript entry its turn record names (agent historyEntries): its cost is pinned here. */
    promptUuid?: string;
  }
  /**
   * Background tasks that ended, as one muted line (a run of them folded
   * together): Claude Code tells the model with a user-role
   * `<task-notification>`, which the person never typed.
   */
  | { kind: 'tasks'; key: string; ended: TaskEnd[] };

/** One background task's end, from its notification. `agent`: a background subagent's, labelled by its call's description. */
export interface TaskEnd { taskId: string; status: BackgroundState; label: string; exitCode: number | null; agent?: true }

/** `waiting`: Claude answered, and its turn stays open on a background task; a message sent now goes into it only on a live turn. */
export type ChatPhase = 'idle' | 'thinking' | 'writing' | 'tool' | 'waiting';

/** What one turn cost and how long it took (the runner's turn record, agent/chat-runner.js). */
export interface TurnCost {
  costUsd: number | null; durationMs: number | null;
  /**
   * Its main thread's own share of `costUsd`, the rest being its subagents' (agent/chat-runner.js mainThreadCost);
   * null when the box couldn't tell, absent from an agent before it.
   */
  mainCostUsd?: number | null;
  /** When the turn ended (ISO): the record's `at`, the turn-end's, or the turn's last event's time. */
  endedAt?: string | null;
  /** Its main thread's tokens (agent chat-runner.js turnTokens); null when no result said, absent from an older agent. */
  tokens?: TurnTokens | null;
  /** The model its main thread's replies came from; null or absent when unknown. */
  model?: string | null;
  /**
   * The model the turn was requested with (agent chat-runner.js turnRecord `requestedModel`): `auto` for a
   * Fireworks Auto turn, whatever it routed to. Absent from an older agent's record.
   */
  requestedModel?: string | null;
}

/**
 * A turn record as chat-history returns it. `userUuid` is the transcript entry this turn wrote.
 * An agent that sends `sessionCostUsd` (the session's total after this turn) has made `costUsd`
 * the turn's own; an older one sends the session's total as `costUsd` (turnCosts).
 */
export interface TurnRecord extends TurnCost {
  turnId: string; prompt: string; at?: string | null; isError?: boolean; userUuid?: string | null;
  sessionId?: string | null; sessionCostUsd?: number | null;
  /** Where the turn's Claude Code compacted (agent chat-runner.js autoCompactWindowOf); null for the model's window, absent from an older box. */
  compactWindow?: number | null;
  /** A backend model's window as the turn launched Claude Code with it (chat-runner.js launchWindowOf); absent otherwise. */
  modelWindow?: number | null;
  /** Claude's context breakdown after the turn (chat-context-breakdown-enabled); the box keeps it on the newest record only. */
  context?: unknown;
}

export interface ChatState {
  items: ChatItem[];
  goal?: ChatGoal | null;
  /** The chat is goal-capable (the engine, the viewer's trust, the box's agent): a typed `/goal` message refuses attachments. */
  goalControls?: boolean;
  /** The composer may open the goal editor (goalControls, and Codex on for a chat stored on Codex). Absent from an older backend. */
  goalEditing?: boolean;
  /** The box's agent takes a queued message's edit and delete (chat-queue-edit-v1): the queued bubbles' pencil and trash show. */
  queueEdit?: boolean;
  sessionId: string | null;
  running: boolean;
  phase: ChatPhase;
  /** The model API is being retried (Claude Code's or Codex's system/api_retry): what it said, until the turn goes on. */
  retrying?: string | null;
  /** The tool call running now, for the status line. */
  activeTool: { name: string; input: unknown } | null;
  /** Each finished turn's cost, by the key of the prompt that started it. */
  costs: Record<string, TurnCost>;
  /** Cost of turns whose transcript entry is not in this view (the history tail, or a prompt Claude never wrote). */
  extraCostUsd: number;
  /** Their main threads' share (TurnCost.mainCostUsd); null once one of them has none to tell. Absent: none yet. */
  extraMainCostUsd?: number | null;
  /** Those turns' records, with when each ended, so the since-cleared cost can count the ones after a clear. */
  unplacedCosts?: UnplacedCost[];
  /** Those turns' count, tokens and models, for the ring's Usage rows (chat/sessionUsage.ts). */
  extraUsage?: ExtraUsage;
  /** The newest finished turn's numbers, for the ring's Last turn row. */
  lastTurn?: TurnCost | null;
  /**
   * The newest turn's first main-thread call (chat/tips/idleCompactionTip.ts): its prompt's key, the context before
   * it (the last call's, as the idle sweep saw it), and what that first call wrote to the cache. Unset until a call.
   */
  turnFirstCall?: TurnFirstCall | null;
  /** When each of the chat's recorded turns ended, priced or not (a stopped turn's too), from its records. */
  turnEnds?: string[];
  /** That call when the context was last cleared, for a Resume to put back. */
  clearedTurnFirstCall?: TurnFirstCall | null;
  /** The prompt of the turn running now, and the cost its result reported (an agent without turn-end costs). */
  turnUserKey: string | null;
  lastResult: TurnCost | null;
  /**
   * What the session has cost so far, as its last turn said (Claude's total_cost_usd, which a
   * resume carries on): the next turn costs what it grows by (turnCost). Null in a new session.
   */
  sessionCostUsd?: number | null;
  /** That total when the context was last cleared, for a Resume to put back. */
  clearedSessionCostUsd?: number | null;
  /** The goal the cleared session held, for a Resume to put back with it. */
  clearedGoal?: ChatGoal | null;
  /** The assistant message being streamed: its id and which item each content index fills. */
  stream: { messageId: string | null; byIndex: Record<number, string>; textStarted: number };
  /** Per assistant message, how many final text blocks have arrived (their keys). */
  textFinal: Record<string, number>;
  seq: number;
  /** The last turn event folded in, by its turn and line: replays and resent frames are skipped. */
  cursor: FrameCursor;
  /** This view asked the running turn to stop (`user-stop`): its end is the user's, not a failure. */
  stopRequested?: boolean;
  /**
   * How the last turn-end frame ended its turn: stopped (here or in another view: SIGINT or 130) or on its own.
   * A new object for each, so a reader can tell a fresh end from one it has seen; an end this view settled any
   * other way (a poll, an error) leaves it as it was. Queue's flush reads it (chat/heldMessages.ts).
   */
  lastTurnEnd?: { stopped: boolean } | null;
  /** The turn's own prompt (its messageKey), which a live turn replays once more when Claude takes it in: turn-start already showed it. */
  replaySkip?: string | null;
  /** The running turn reads messages while it runs (its turn-start's `live`, agent chat-live-v1). */
  liveTurn?: boolean;
  /** The box asks Haiku for this turn's tool-group headings (its turn-start's `headings`): only then may a run wait for one. */
  turnHeadings?: boolean;
  /**
   * The latest turn's turn-start said it ran a review chat's review tier or No prompts: the
   * composer's trust note follows it as the turn starts, before a history answer says the same.
   */
  reviewTier?: boolean;
  /** This view, or another, stopped only the running turn's current work (`user-stop` scope `turn`): its result says so. */
  stopTurnOnly?: boolean;
  /** The running turn's background tasks (Claude's `background_tasks_changed`). Stop everything ends them; a turn-only stop ends only the subagents. */
  background?: BackgroundTask[];
  /**
   * Each Agent call's subagent, by the call's id (chat/subagents.ts): what Claude Code said about it, and its own
   * messages (they name the call as `parent_tool_use_id`), folded by this reducer apart from the chat's.
   */
  subagents?: Record<string, SubagentRecord>;
  /**
   * How the newest turn ran, by its turn-start: read-only (its `readOnly` and `readOnlyFix`), or null for
   * full tools; undefined before any turn-start. The composer's Read-only chip reads it. History has no
   * turn-starts but the running turn's, so a reload keeps it (withKeptReadOnly).
   */
  readOnly?: ReadOnlyTurn | null;
  /** How the turn before the newest one ran (`readOnly` as its turn-start found it): what a replay of the newest turn is a repeat of. */
  readOnlyBefore?: ReadOnlyTurn | null;
  /** The context ring's numbers (chat/contextUsage.ts). History carries each call's prompt size only, so a reload keeps the rest (withKeptUsage). */
  usage?: ChatUsage;
  /** The running turn is dedicated to compaction (its turn-start's `compact`) and has no reply bubble. */
  compacting?: boolean;
  /** A compact operation is active, including within an ordinary reply turn. */
  compactionActive?: boolean;
  /** The ring's numbers when the context was last cleared, for a Resume to put back. */
  clearedUsage?: ChatUsage | null;
  /**
   * Claude's context breakdown after the newest reply (chat/contextReading.ts, chat-context-breakdown-enabled): a
   * `context-breakdown` event, or on a reload the newest turn record's, with the session it measured. Shown only
   * while that session is the chat's (currentReading): a clear, a switch to another engine's session and a Resume
   * need nothing else. A compaction drops it: the same session, another context.
   */
  contextReading?: ContextReading | null;
  /** A Restart's source: where this session continued, live (the box's `handed-off`), before a history says so. */
  handedOff?: { id: string; at: string; to: { workstream: string; workstreamId?: string } } | null;
  /** The context size the last compaction started from (its boundary's pre_tokens), until a reply says the new one. */
  compactedFrom?: number | null;
  /**
   * Claude answered, then a background task's end set it going again in the
   * same process, with no message from anyone: the status says so. Cleared
   * by its next answer, a message and the turn's end.
   */
  woken?: boolean;
  /** The seq of the last turn that failed on Claude's sign-in, until Claude answers again (the sign-in card reads it). */
  authFailure?: number | null;
  /**
   * The newest time an event carried (ISO: an entry's `timestamp`, a box
   * line's `at`): the time of an event that has none of its own, such as a
   * streamed tool call or a turn-end from an older agent.
   */
  clock?: string | null;
}

/** Why a turn ran read-only, and the box's fix when there is one (agent chat-runner.js settleTurnMode). */
export interface ReadOnlyTurn { reason: string; fix?: string }

/** Two turns read-only for the same reason and fix. */
export function sameReadOnly(a: ReadOnlyTurn | null | undefined, b: ReadOnlyTurn | null | undefined): boolean {
  return a != null && b != null && a.reason === b.reason && a.fix === b.fix;
}

export interface BackgroundTask { description: string; subagent: boolean; id?: string }

/** Where a background call is: still running, or how it ended (`stopped` also when its turn ended with it unreported). */
export type BackgroundState = 'running' | 'done' | 'failed' | 'stopped';

export interface FrameCursor { turnId: string | null; seq: number }

export const emptyChat: ChatState = {
  items: [], sessionId: null, running: false, phase: 'idle', activeTool: null,
  costs: {}, extraCostUsd: 0, turnUserKey: null, lastResult: null,
  stream: { messageId: null, byIndex: {}, textStarted: 0 }, textFinal: {}, seq: 0,
  cursor: { turnId: null, seq: 0 },
};

type AnyEvent = Record<string, any>;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const MAX_RESULT = 20_000;

/** Tool output as text: a string, or the text parts of a content array. */
export function resultText(content: unknown): string {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.map(part => (part && typeof part === 'object' && typeof part.text === 'string'
      ? part.text
      : part?.type === 'image' ? '[image]' : part?.type === 'document' ? '[PDF]' : '')).filter(Boolean).join('\n');
  }
  return text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n… (${text.length - MAX_RESULT} more characters)` : text;
}

/** The box's reference to a tool_result body it cut short (agent chat-tool-result-v1), if this result carries one. */
function resultRefOf(part: AnyEvent): ToolResultRef | undefined {
  const t = part.termag;
  if (!t || t.kind !== 'tool-result') return undefined;
  const { sessionId, uuid, toolUseId } = t;
  if (typeof sessionId !== 'string' || typeof uuid !== 'string' || typeof toolUseId !== 'string') return undefined;
  return { sessionId, uuid, toolUseId, chars: typeof t.chars === 'number' && Number.isFinite(t.chars) ? t.chars : 0 };
}

/** A user message's prompt text ('' for images alone), or null when it carries only tool results. */
function promptText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text as string);
  if (texts.length) return texts.join('\n');
  return content.some(p => p?.type === 'image' || p?.type === 'document') ? '' : null;
}

/** A user message's own images (not a tool result's): the box's stored copies, or inline data. */
export function promptImages(content: unknown): ChatImage[] {
  if (!Array.isArray(content)) return [];
  const out: ChatImage[] = [];
  for (const p of content) {
    const doc = p?.type === 'document';
    const src = p?.type === 'image' || doc ? p.source : null;
    if (!src || typeof src !== 'object') continue;
    const mediaType = typeof src.media_type === 'string' ? src.media_type : doc ? 'application/pdf' : 'image/png';
    const named = doc && typeof p.title === 'string' && p.title ? { name: p.title as string } : {};
    if (src.type === 'termag' && typeof src.path === 'string') out.push({ mediaType, path: src.path, ...named });
    else if (src.type === 'base64' && typeof src.data === 'string') out.push({ mediaType, src: `data:${mediaType};base64,${src.data}`, ...named });
    else out.push({ mediaType, ...named });
  }
  return out;
}

/** turn-start's `images` (agent chat-images-v1): the references the box kept. */
function refImages(raw: unknown): ChatImage[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(r => r && typeof r.path === 'string')
    .map(r => ({ mediaType: typeof r.mediaType === 'string' ? r.mediaType : 'image/png', path: r.path as string, ...(typeof r.name === 'string' && r.name ? { name: r.name as string } : {}) }));
}

const withImages = (images: ChatImage[]) => (images.length ? { images } : {});

/**
 * A sent message's identity: its text and the box's references to its
 * images. A message may be images alone, so two image-only messages differ
 * only by their images. Text alone keeps its plain text as the key.
 */
function messageKey(text: string, images: readonly ChatImage[] = []): string {
  return images.length ? `${text}\u0000${images.map(i => i.path ?? '').join('\u0000')}` : text;
}

/** The same message: its text, and as many images. */
/**
 * A message's text as typed, from what the box says it took: the orchestrator defuses a typed termag tag (a sender
 * line, a people-only block, a summary card's tag; backend services/chatSender.ts) by turning its hyphen into U+2011,
 * so a sent message is matched to its pending bubble with that undone (Devin, #2841).
 */
export function typedText(text: string): string {
  return text.replace(/(termag)\u2011(from|people|aside|summary)/gi, '$1-$2');
}

function sameMessage(it: ChatItem, text: string, count: number): boolean {
  return it.kind === 'user' && typedText(it.text) === typedText(text) && (it.images?.length ?? 0) === count;
}

/**
 * Where a fold's items are, so a long transcript folds in linear time rather
 * than a scan per event (`fromHistory` folds up to 600 entries): the position
 * of each item by key, and of each tool call by its id. A fold only appends
 * (and replaces in place), which moves nothing, so a position registered when
 * its item is added stays right; a fold that takes one out (a live frame's
 * pending bubble) is caught by the position check, which rebuilds the map.
 * Only keys `upsert` makes are looked up here: an item appended directly has
 * a key of its own kind, and is searched as before.
 */
export interface FoldIndex { keys: Map<string, number>; tools: Map<string, number> }

/** A fresh index for one fold (fromHistory keeps one across its entries and the replay). */
export function foldIndex(): FoldIndex { return { keys: new Map(), tools: new Map() }; }

function indexItems(idx: FoldIndex, items: readonly ChatItem[]): void {
  idx.keys.clear();
  idx.tools.clear();
  items.forEach((it, i) => { idx.keys.set(it.key, i); if (it.kind === 'tool') idx.tools.set(it.id, i); });
}

/**
 * Where a key `upsert` made is, from the index alone: absent is absent, with
 * no search. Kept separate from keyAt so the fold stays linear: upsert asks
 * before every new item, and a scan for a key that cannot be there yet would
 * make folding N distinct items quadratic (Devin on #1974).
 */
function upsertAt(items: readonly ChatItem[], key: string, idx: FoldIndex): number {
  const i = idx.keys.get(key);
  if (i === undefined) return -1;
  if (i < items.length && items[i].key === key) return i;
  // Something before this item was taken out: positions moved. Rebuild once, then look again.
  indexItems(idx, items);
  const j = idx.keys.get(key);
  return j !== undefined && j < items.length && items[j].key === key ? j : -1;
}

/** Where an item with this key is: the index's, once checked, else a search. */
function keyAt(items: readonly ChatItem[], key: string, idx?: FoldIndex): number {
  if (!idx) return items.findIndex(it => it.key === key);
  const i = upsertAt(items, key, idx);
  if (i >= 0) return i;
  // The index knows what `upsert` made. An item appended straight into the
  // array — a user bubble, a divider, a note — is not in it: search for it,
  // and register the hit so the next look is the index's. Only these lookups,
  // the uuid dedupe's, pay for the scan (Devin on #1974).
  const found = items.findIndex(it => it.key === key);
  if (found >= 0) {
    const it = items[found];
    idx.keys.set(key, found);
    if (it.kind === 'tool') idx.tools.set(it.id, found);
  }
  return found;
}

/** Where the tool call with this id is: the index's, once checked, else a search. */
function toolAt(items: readonly ChatItem[], id: string, idx?: FoldIndex): number {
  if (!idx) return items.findIndex(it => it.kind === 'tool' && it.id === id);
  const i = idx.tools.get(id);
  if (i === undefined) return -1;
  const at = items[i];
  if (at?.kind === 'tool' && at.id === id) return i;
  indexItems(idx, items);
  const j = idx.tools.get(id);
  const again = j !== undefined ? items[j] : undefined;
  return j !== undefined && again?.kind === 'tool' && again.id === id ? j : -1;
}

function upsert(items: ChatItem[], key: string, make: () => ChatItem, change: (item: ChatItem) => ChatItem, idx?: FoldIndex): ChatItem[] {
  const i = idx ? upsertAt(items, key, idx) : items.findIndex(it => it.key === key);
  if (i === -1) {
    const made = make();
    if (idx) {
      idx.keys.set(made.key, items.length);
      if (made.kind === 'tool') idx.tools.set(made.id, items.length);
    }
    return [...items, made];
  }
  const next = items.slice();
  next[i] = change(items[i]);
  return next;
}

function setTool(items: ChatItem[], id: string, change: (tool: Extract<ChatItem, { kind: 'tool' }>) => ChatItem, idx?: FoldIndex): ChatItem[] {
  const i = toolAt(items, id, idx);
  if (i === -1) return items;
  const next = items.slice();
  next[i] = change(items[i] as Extract<ChatItem, { kind: 'tool' }>);
  return next;
}

function newTool(id: string, name: string, input: unknown, when: Stamp = { at: null, guessed: false }): ChatItem {
  return {
    kind: 'tool', key: `tool:${id}`, id, name, input, inputJson: '', result: null, isError: false, done: false,
    ...(when.at && { startedAt: when.at }), ...(when.at && when.guessed && { startGuessed: true as const }),
  };
}

/** An event's time: its own (`guessed: false`), else the chat's clock, the nearest earlier one. */
interface Stamp { at: string | null; guessed: boolean }

/** The time an event carries: a transcript or stream entry's `timestamp`, a box line's `at`. */
function eventTime(e: AnyEvent): string | null {
  const at = typeof e.timestamp === 'string' ? e.timestamp : typeof e.at === 'string' ? e.at : null;
  return at && Number.isFinite(Date.parse(at)) ? at : null;
}

function stampOf(state: ChatState, e: AnyEvent): Stamp {
  const own = eventTime(e);
  return own ? { at: own, guessed: false } : { at: state.clock ?? null, guessed: true };
}

/** A call that has just ended: when, unless it already knows. */
function ended(t: Extract<ChatItem, { kind: 'tool' }>, when: Stamp): Extract<ChatItem, { kind: 'tool' }> {
  if (t.endedAt || !when.at) return t;
  return { ...t, endedAt: when.at, ...(when.guessed && { endGuessed: true as const }) };
}

/** The user item `key` with its send time, when it has none yet: the first own time it is given wins. */
function userTime(items: ChatItem[], key: string, at: string | null, idx?: FoldIndex): ChatItem[] {
  if (!at) return items;
  const i = keyAt(items, key, idx);
  const it = i >= 0 ? items[i] : undefined;
  if (it?.kind !== 'user' || it.at) return items;
  const next = items.slice();
  next[i] = { ...it, at };
  return next;
}

/** Show a message the user just sent, before its turn starts. */
/**
 * What the send's answer said of the pending message `key`: the running turn took it (`live`, shown as read at its
 * next step), or the box holds it behind the turn (`queued`). Either way it is no longer `sending`.
 */
export function markPendingLive(state: ChatState, key: string, how: 'live' | 'queued' = 'live', sendId?: string): ChatState {
  let hit = false;
  const items = state.items.map(it => {
    if (it.kind !== 'user' || !it.pending || it.key !== key) return it;
    hit = true;
    const { sending: _sending, ...rest } = it;
    // The send id (chat-send-ids.js) rides with the bubble: it is what the box still names while it
    // holds the message (chat-queue-edit-v1), so the bubble's edit and delete can address it.
    return how === 'live' ? { ...rest, live: true } : { ...rest, queued: true, ...(sendId && { sendId }) };
  });
  return hit ? { ...state, items } : state;
}

export function addPending(state: ChatState, text: string, images: ChatImage[] = [], key?: string, how?: 'sending' | 'queued', sendId?: string, inbox?: boolean): ChatState {
  const seq = state.seq + 1;
  return { ...state, seq, items: [...state.items, { kind: 'user', key: key ?? `pending:${seq}`, text, pending: true, ...withImages(images), ...(how === 'sending' && { sending: true }), ...(how === 'queued' && { queued: true }), ...(sendId && { sendId }), ...(inbox && { inbox: true }) }] };
}

/**
 * The messages the box holds behind the running turn (history's `waiting`),
 * as queued bubbles: a reload or a switch back starts from an empty chat, so
 * without them a queued message is gone from the view until its turn starts.
 */
export function withWaiting(state: ChatState, waiting: unknown): ChatState {
  if (!Array.isArray(waiting)) return state;
  return waiting.reduce<ChatState>((s, w) => {
    if (!(w && typeof w.text === 'string')) return s;
    // The text is what the person typed, and a multiplayer chat's entry says who as a field (#2688): never parsed from the text.
    const from = senderField(w.from);
    // The entry's send id and inbox mark (chat-queue-edit-v1) ride in with the bubble: the
    // pencil and trash address the queue by the id, and an inbox one offers neither.
    // A queued send's text carries the people-only block the orchestrator put ahead of the words:
    // the bubble, its edit and its match at turn-start are the words alone (Devin, #2800).
    const { text, asides } = splitAsides(w.text);
    const next = addPending(s, text, refImages(w.images), undefined, 'queued', typeof w.sendId === 'string' ? w.sendId : undefined, w.inbox === true);
    const last = next.items[next.items.length - 1];
    return last?.kind === 'user' ? { ...next, items: [...next.items.slice(0, -1), { ...last, fromQueue: true, ...(from && { from }), ...(asides && { asides }) }] } : next;
  }, state);
}

function streamEvent(state: ChatState, ev: AnyEvent, idx?: FoldIndex): ChatState {
  const e = ev.event ?? {};
  switch (e.type) {
    case 'message_start':
      return { ...state, stream: { messageId: e.message?.id ?? null, byIndex: {}, textStarted: 0 } };
    case 'content_block_start': {
      const block = e.content_block ?? {};
      const mid = state.stream.messageId ?? `m${state.seq}`;
      if (block.type === 'text') {
        const key = `${mid}:t${state.stream.textStarted}`;
        return {
          ...state,
          phase: 'writing',
          activeTool: null,
          items: upsert(state.items, key, () => ({ kind: 'text', key, text: block.text ?? '', streaming: true }), it => it, idx),
          stream: { ...state.stream, byIndex: { ...state.stream.byIndex, [e.index]: key }, textStarted: state.stream.textStarted + 1 },
        };
      }
      if (block.type === 'tool_use' && typeof block.id === 'string') {
        const key = `tool:${block.id}`;
        return {
          ...state,
          phase: 'tool',
          activeTool: { name: block.name, input: block.input ?? {} },
          items: upsert(state.items, key, () => newTool(block.id, block.name ?? 'tool', block.input ?? {}, stampOf(state, ev)), it => it, idx),
          stream: { ...state.stream, byIndex: { ...state.stream.byIndex, [e.index]: key } },
        };
      }
      return state;
    }
    case 'content_block_delta': {
      const key = state.stream.byIndex[e.index];
      if (!key) return state;
      const d = e.delta ?? {};
      if (d.type === 'text_delta' && typeof d.text === 'string') {
        return { ...state, items: upsert(state.items, key, () => ({ kind: 'text', key, text: d.text, streaming: true }), it => (it.kind === 'text' ? { ...it, text: it.text + d.text } : it), idx) };
      }
      if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        const items = upsert(state.items, key, () => newTool(key.slice(5), 'tool', {}, stampOf(state, ev)), it => {
          if (it.kind !== 'tool') return it;
          const inputJson = it.inputJson + d.partial_json;
          let input = it.input;
          try { input = JSON.parse(inputJson); } catch { /* not whole yet */ }
          return { ...it, inputJson, input };
        }, idx);
        const at = keyAt(items, key, idx);
        const tool = at >= 0 ? items[at] : undefined;
        return { ...state, items, activeTool: tool?.kind === 'tool' ? { name: tool.name, input: tool.input } : state.activeTool };
      }
      return state;
    }
    case 'content_block_stop': {
      const key = state.stream.byIndex[e.index];
      if (!key) return state;
      return { ...state, items: upsert(state.items, key, () => ({ kind: 'text', key, text: '', streaming: false }), it => (it.kind === 'text' ? { ...it, streaming: false } : it), idx) };
    }
    default:
      return state;
  }
}

function assistantEvent(state: ChatState, ev: AnyEvent, idx?: FoldIndex): ChatState {
  const message = ev.message ?? {};
  const mid: string = message.id ?? `m${state.seq}`;
  const blocks: AnyEvent[] = Array.isArray(message.content) ? message.content : [];
  let { items, phase, activeTool } = state;
  let n = state.textFinal[mid] ?? 0;
  for (const block of blocks) {
    const refused = message.model === '<synthetic>' && block?.type === 'text' && typeof block.text === 'string'
      ? REMOTE_REFUSAL.exec(block.text.trim()) : null;
    if (refused) {
      // A command Claude Code refused (a mod's, in a session with no person at the prompt): its row, not Claude's words.
      items = commandItems(items, { name: refused[1], args: '', output: commandOutput(block.text) }, `${mid}:c${n++}`);
    } else if (block?.type === 'text' && typeof block.text === 'string') {
      const key = `${mid}:t${n++}`;
      const at = eventTime(ev);
      items = upsert(items, key, () => ({ kind: 'text', key, text: block.text, streaming: false, ...(at && { at }) }),
        it => ({ ...it, kind: 'text', text: block.text, streaming: false, ...(at && !(it.kind === 'text' && it.at) && { at }) } as ChatItem), idx);
      if (state.running) { phase = 'writing'; activeTool = null; }
    } else if (block?.type === 'tool_use' && typeof block.id === 'string') {
      const key = `tool:${block.id}`;
      // A call first seen streaming has only a guessed start; its message's own time replaces it.
      const when = stampOf(state, ev);
      items = upsert(items, key, () => newTool(block.id, block.name ?? 'tool', block.input ?? {}, when),
        it => (it.kind === 'tool' ? {
          ...it, name: block.name ?? it.name, input: block.input ?? it.input,
          ...(!when.guessed && (it.startGuessed || !it.startedAt) && { startedAt: when.at, startGuessed: undefined }),
        } : it), idx);
      if (state.running) { phase = 'tool'; activeTool = { name: block.name ?? 'tool', input: block.input ?? {} }; }
    }
  }
  return { ...state, items, phase, activeTool, textFinal: { ...state.textFinal, [mid]: n } };
}

const SKILL_BASE = /^\s*Base directory for this skill: (.+)/;

/**
 * Where a synthetic message's text goes: the Skill call it belongs to (by the
 * transcript's `sourceToolUseID`, else the newest Skill call still without
 * instructions in the trailing run of calls), a skill row of its own when it
 * is a skill's instructions with no call, or nowhere. Never a user bubble.
 */
function syntheticText(items: ChatItem[], ev: AnyEvent, text: string, idx?: FoldIndex): ChatItem[] {
  const isSkillTool = (it: ChatItem): it is Extract<ChatItem, { kind: 'tool' }> => it.kind === 'tool' && it.name === 'Skill';
  let target = -1;
  if (typeof ev.sourceToolUseID === 'string') {
    target = toolAt(items, ev.sourceToolUseID, idx);
  } else {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === 'text' && !it.text.trim()) continue;
      if (it.kind !== 'tool') break;
      if (isSkillTool(it) && it.skill == null) { target = i; break; }
    }
  }
  if (target >= 0 && isSkillTool(items[target])) {
    const next = items.slice();
    const tool = items[target] as Extract<ChatItem, { kind: 'tool' }>;
    next[target] = { ...tool, skill: tool.skill ? `${tool.skill}\n\n${text}` : text };
    return next;
  }
  const base = SKILL_BASE.exec(text);
  if (!base) return items;
  // A live replay over a snapshot that already holds it.
  if (items.some(it => (it.kind === 'tool' && it.skill === text) || (it.kind === 'skill' && it.text === text))) return items;
  const name = base[1].trim().replace(/\/+$/, '').split('/').pop() || 'skill';
  const key = typeof ev.uuid === 'string' ? `skill:${ev.uuid}` : `skill:${items.length}`;
  return [...items, { kind: 'skill', key, name, text }];
}

const INTERRUPT_MARK = /^\[Request interrupted by user\b/;

// What a background call's tool_result says (Claude Code's Bash with run_in_background).
const BACKGROUND_STARTED = /^Command running in background with ID: ([A-Za-z0-9_-]+)/;
const TASK_NOTIFICATION = /^\s*<task-notification>/;
// A user-role message that is only a reminder Claude Code adds for the model.
const SYSTEM_REMINDER_ONLY = /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/;

interface TaskNote { taskId: string | null; toolUseId: string | null; status: string | null; summary: string | null }

/**
 * A background task's notification as a user-role message holds it (the
 * transcript's entry, its queued_command, or a live turn's replay of it,
 * each marked `origin.kind: task-notification`): the task, its call, how it
 * ended and Claude Code's summary. Null for anything else.
 */
function taskNotification(text: string, origin?: unknown): TaskNote | null {
  const marked = (origin as { kind?: unknown } | null)?.kind === 'task-notification';
  if (!TASK_NOTIFICATION.test(text) && !marked) return null;
  const tag = (name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1]?.trim() || null;
  return { taskId: tag('task-id'), toolUseId: tag('tool-use-id'), status: tag('status'), summary: tag('summary') };
}

/** What a task's line says: its description (the summary's quoted name), and its exit code when the summary has one. */
function taskEnd(note: TaskNote, status: BackgroundState): TaskEnd {
  const summary = (note.summary ?? '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const quoted = /"([^"]+)"/.exec(summary)?.[1] ?? null;
  const code = /exit code (-?\d+)/i.exec(summary);
  return { taskId: note.taskId ?? '', status, label: quoted ?? (summary || 'a background task'), exitCode: code ? Number(code[1]) : null };
}

/** "✓ Background command finished: npm test (exit 0)" for one end; a run of them is counted. */
export function tasksLine(item: Extract<ChatItem, { kind: 'tasks' }>): { mark: string; text: string; warn: boolean } {
  const warn = item.ended.some(t => t.status !== 'done');
  const one = (t: TaskEnd) => {
    const verb = t.status === 'done' ? 'finished' : t.status === 'failed' ? 'failed' : 'stopped';
    return `Background ${t.agent ? 'agent' : 'command'} ${verb}: ${t.label}${t.exitCode != null ? ` (exit ${t.exitCode})` : ''}`;
  };
  if (item.ended.length === 1) return { mark: warn ? '✗' : '✓', text: one(item.ended[0]), warn };
  const bad = item.ended.filter(t => t.status !== 'done').length;
  const noun = item.ended.every(t => t.agent) ? 'agents' : item.ended.some(t => t.agent) ? 'tasks' : 'commands';
  const counted = `${item.ended.length} background ${noun} ended${bad ? `, ${bad} without finishing` : ''}`;
  return { mark: warn ? '✗' : '✓', text: `${counted}: ${item.ended.map(t => t.label).join(' · ')}`, warn };
}

function backgroundState(status: unknown): BackgroundState {
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'failed';
  return 'stopped';
}

/**
 * A background task ended: its card says how, a line says so where the
 * notification fell (one line per task, a run of them folded into one), and
 * a turn that only waited on it is working again, since Claude Code takes
 * the notification as its next step (a task that ends while Claude works
 * waits for that work). `background` is false for a live notification of a
 * foreground call (Claude Code reports those too): it changes nothing.
 */
function backgroundEnded(state: ChatState, note: TaskNote, background: boolean, idx?: FoldIndex): ChatState {
  const at = note.toolUseId ? toolAt(state.items, note.toolUseId, idx) : -1;
  const call = at >= 0 ? state.items[at] as Extract<ChatItem, { kind: 'tool' }> : undefined;
  // A task a subagent started (its own subagent, its own background command): the subagent's, not the chat's.
  if (note.toolUseId && !call && Object.values(state.subagents ?? {}).some(r => knowsCall(r.chat, note.toolUseId!))) return state;
  // A subagent reports its end with an output file in the foreground too: its call's result says how it went.
  const agent = call?.kind === 'tool' && isAgentTool(call.name) ? call : null;
  if (agent && !agentInBackground(state, agent)) return state;
  if (!background && !(call?.kind === 'tool' && call.background)) return state;
  const status = backgroundState(note.status);
  let items = note.toolUseId
    ? setTool(state.items, note.toolUseId, t => ({ ...t, background: status }), idx)
    : state.items;
  const seen = note.taskId != null && items.some(it => it.kind === 'tasks' && it.ended.some(t => t.taskId === note.taskId));
  if (!seen) {
    const description = agent ? str((agent.input as AnyEvent | null)?.description) : null;
    const end: TaskEnd = agent ? { ...taskEnd(note, status), ...(description && { label: description }), agent: true } : taskEnd(note, status);
    const last = items[items.length - 1];
    items = last?.kind === 'tasks'
      ? [...items.slice(0, -1), { ...last, ended: [...last.ended, end] }]
      : [...items, { kind: 'tasks', key: `tasks:${note.taskId ?? state.seq + 1}`, ended: [end] }];
  }
  return { ...wake(state), items };
}

/** Claude, which had answered, is going again on its own: a background task set it off. */
function wake(state: ChatState): ChatState {
  return state.running && state.phase === 'waiting' ? { ...state, phase: 'thinking', activeTool: null, woken: true } : state;
}

/** The turn went on (words, a tool): a retry it said it was in is over. */
function retried(state: ChatState): ChatState {
  return state.retrying ? { ...state, retrying: null } : state;
}

/**
 * Calls still running in the background when nothing will report them
 * again (the process they ran in is gone): all of them, or with `running`
 * (the box's task ids now), those it no longer lists. A call with no task
 * id stays as it is then: nothing says it ended.
 */
/** What answered an approval (agent/chat-approvals.js `by`): the person, its timeout, a stop, the turn's end, the agent withdrawing it. */
export type ApprovalBy = 'person' | 'timeout' | 'stopped' | 'ended' | 'cancelled' | 'oversize' | 'unseen' | 'always-only';
const APPROVAL_BY: readonly ApprovalBy[] = ['person', 'timeout', 'stopped', 'ended', 'cancelled', 'oversize', 'unseen', 'always-only'];
const APPROVAL_ID = /^p[0-9]{1,6}$/;

export interface ApprovalItem {
  kind: 'approval'; key: string; id: string; turnId?: string; engine: string; tool: string; title: string;
  /** What it would run, whole (agent/chat-approvals.js: never clipped): the command or file it leads with, and its tool's whole input as JSON. */
  command?: string; path?: string; input?: string; expiresAt?: string;
  /** Too big to show, so the turn denied it unseen: the card carries none of it. */
  oversize?: true;
  state: 'waiting' | 'allowed' | 'denied'; by?: ApprovalBy;
  /** Who gave a person's answer, when the orchestrator said (a multiplayer chat: the owner, or a member with Can approve). */
  answeredBy?: { userId: string; name: string };
}

/** What settled a question (agent/chat-questions.js `by`): the person's answer or skip, or the turn going on without one. */
export type QuestionBy = 'person' | 'skipped' | 'timeout' | 'stopped' | 'ended' | 'cancelled' | 'superseded';
const QUESTION_BY: readonly QuestionBy[] = ['person', 'skipped', 'timeout', 'stopped', 'ended', 'cancelled', 'superseded'];
const QUESTION_ID = /^q[0-9]{1,6}$/;

export interface QuestionOption { label: string; description: string }
export interface Question { id: string; header: string; question: string; options: QuestionOption[]; secret: boolean }
export interface QuestionItem {
  kind: 'question'; key: string; id: string; turnId?: string; engine: string; questions: Question[]; expiresAt?: string;
  state: 'waiting' | 'answered'; by?: QuestionBy;
  /** The answers the turn said it gave (never a secret question's), by question id. */
  answers?: Record<string, string[]>;
}

/** Codex's questions from a question-request event, or null when none is one the card can draw. */
function questionsOf(raw: unknown): Question[] | null {
  if (!Array.isArray(raw)) return null;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const out = raw.filter(q => q && typeof q === 'object' && typeof q.id === 'string' && typeof q.question === 'string' && q.question.trim())
    .slice(0, 10)
    .map((q): Question => ({
      id: q.id, header: str(q.header), question: q.question, secret: q.secret === true,
      options: (Array.isArray(q.options) ? q.options : []).filter((o: unknown) => o && typeof (o as QuestionOption).label === 'string')
        .map((o: QuestionOption) => ({ label: o.label, description: str(o.description) })),
    }));
  return out.length ? out : null;
}

/** Approvals and questions still waiting when their turn ends: settled as the turn's process settles them (`ended`). */
export function settleApprovals(items: ChatItem[]): ChatItem[] {
  if (!items.some(it => (it.kind === 'approval' || it.kind === 'question') && it.state === 'waiting')) return items;
  return items.map(it => (it.kind === 'approval' && it.state === 'waiting' ? { ...it, state: 'denied' as const, by: 'ended' as const }
    : it.kind === 'question' && it.state === 'waiting' ? { ...it, state: 'answered' as const, by: 'ended' as const } : it));
}

/** The question the turn waits on now, if any: the newest still waiting. */
export function waitingQuestion(items: readonly ChatItem[]): QuestionItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'question' && it.state === 'waiting') return it;
  }
  return null;
}

/** The approval the turn waits on now, if any: the newest still waiting. */
export function waitingApproval(items: readonly ChatItem[]): ApprovalItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'approval' && it.state === 'waiting') return it;
  }
  return null;
}

export function settleBackground(items: ChatItem[], running?: ReadonlySet<string>): ChatItem[] {
  const ended = (it: ChatItem) => it.kind === 'tool' && it.background === 'running'
    && (!running || (it.taskId != null && !running.has(it.taskId)));
  return items.some(ended)
    ? items.map(it => (ended(it) ? { ...(it as Extract<ChatItem, { kind: 'tool' }>), background: 'stopped' as const } : it))
    : items;
}

/**
 * A kept transcript's live bits, cleared when the box refuses to say whether
 * they still stand (a first load after a restore that failed): the message
 * that was streaming is not arriving any more and an open call's outcome is
 * unknown, so both are settled where they stand, and the turn is over as far
 * as this view can tell (running, and Stop with it, are the caller's). A
 * restored chat draws this before its revalidation, and nothing else clears
 * it: a spinner over an error, or a call that never ends.
 */
export function settleKept(state: ChatState): ChatState {
  const when: Stamp = { at: state.clock ?? null, guessed: true };
  const open = (it: ChatItem) => it.kind === 'text' ? it.streaming : it.kind === 'tool' ? !it.done : false;
  const items = state.items.some(open)
    ? state.items.map(it => (it.kind === 'text' && it.streaming ? { ...it, streaming: false }
      : it.kind === 'tool' && !it.done ? ended({ ...it, done: true }, when) : it))
    : state.items;
  // A call still said to run in the background would keep its in-flight card
  // too, with nothing left to report it: settleBackground marks it stopped.
  // The subagents go with `running` below (subagentsOf reads their status
  // against it), so a restored record cannot keep a spinner either.
  return { ...state, items: settleBackground(items), running: false, phase: 'idle', activeTool: null, compactionActive: false };
}

// A local command's echo in the transcript: `<command-name>/x</command-name>`
// with its message and args, its output in `<local-command-stdout>`, and the
// caveat Claude Code records before it. Markup for Claude Code, not words.
const LOCAL_COMMAND_TAGS = ['command-name', 'command-message', 'command-args', 'local-command-stdout', 'local-command-stderr', 'local-command-caveat'];
const LOCAL_COMMAND_PART = new RegExp(`<(${LOCAL_COMMAND_TAGS.join('|')})>([\\s\\S]*?)</\\1>`, 'g');
// What a session with no person at the prompt (`claude -p`, the chat runner)
// answers a command it refuses, as a synthetic assistant message.
const REMOTE_REFUSAL = /^\/(\S+) isn't available over a remote connection\b/;
const MAX_COMMAND_OUTPUT = 160;

interface LocalCommand { name: string | null; args: string; output: string | null }

/** The command a user message is only the echo of (its name, its output), or null when it holds words of its own. */
export function localCommand(text: string): LocalCommand | null {
  let name: string | null = null;
  let args = '';
  let output: string | null = null;
  let any = false;
  const rest = text.replace(LOCAL_COMMAND_PART, (_, tag: string, body: string) => {
    any = true;
    if (tag === 'command-name') name = body.trim().replace(/^\//, '') || null;
    else if (tag === 'command-args') args = commandArgs(body);
    else if (tag === 'local-command-stdout' || tag === 'local-command-stderr') output = commandOutput(body) ?? output;
    return '';
  });
  return any && !rest.trim() ? { name, args, output } : null;
}

function commandArgs(text: string): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, MAX_COMMAND_OUTPUT);
}

/** The command a bubble the person sent is, spelled as its echo spells it, or null when it is no slash command. */
function typedCommand(item: ChatItem | undefined): { name: string; args: string } | null {
  if (item?.kind !== 'user') return null;
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(item.text.trim());
  return m ? { name: m[1], args: commandArgs(m[2] ?? '') } : null;
}

/** A command's output as a short line: its first, with the remote refusal said plainly. */
function commandOutput(text: string): string | null {
  // eslint-disable-next-line no-control-regex
  const line = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').map(l => l.trim()).find(Boolean);
  if (!line) return null;
  if (REMOTE_REFUSAL.test(line)) return 'not available over a remote connection';
  return line.length > MAX_COMMAND_OUTPUT ? `${line.slice(0, MAX_COMMAND_OUTPUT - 1)}…` : line;
}

/**
 * A local command into the session: its own row, the output joined to the row of
 * the echo just before it, and a repeat of that row (the same command, the
 * same answer, as a mod's retries leave them) folded into it. An output with
 * no command to name is dropped. A command typed in this session keeps its
 * bubble: its echo adds nothing, its answer adds a row under it. A row keeps
 * the keys of the events folded into it, so a live frame over a snapshot that
 * already holds one adds nothing.
 */
function commandItems(items: ChatItem[], cmd: LocalCommand, key: string): ChatItem[] {
  if (items.some(it => it.key === key || (it.kind === 'command' && it.folded.includes(key)))) return items;
  const last = items[items.length - 1];
  const typed = typedCommand(last);
  if (typed && (cmd.name == null || (cmd.name === typed.name && cmd.args === typed.args))) {
    return cmd.output == null ? items : [...items, { kind: 'command', key, name: typed.name, args: typed.args, output: cmd.output, folded: [] }];
  }
  if (last?.kind === 'command' && (cmd.name == null || (cmd.name === last.name && cmd.args === last.args))) {
    const folded = [...last.folded, key];
    if (last.output == null && cmd.output != null) return [...items.slice(0, -1), { ...last, output: cmd.output, folded }];
    if (cmd.output == null || cmd.output === last.output) return [...items.slice(0, -1), { ...last, folded }];
  }
  if (cmd.name == null) return items;
  return [...items, { kind: 'command', key, name: cmd.name, args: cmd.args, output: cmd.output, folded: [] }];
}

/** The line a command row shows. */
export function commandLine(item: Extract<ChatItem, { kind: 'command' }>): string {
  const ran = `Ran /${item.name}${item.args ? ` ${item.args}` : ''}`;
  return item.output ? `${ran}: ${item.output}` : ran;
}

function userEvent(state: ChatState, ev: AnyEvent, idx?: FoldIndex): ChatState {
  const content = ev.message?.content;
  const when = stampOf(state, ev);
  let items = state.items;
  let phase = state.phase;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type !== 'tool_result' || typeof part.tool_use_id !== 'string') continue;
      // A page's body arrives as a head and this reference; a live result is whole and clears any kept from a page.
      const resultRef = resultRefOf(part);
      items = setTool(items, part.tool_use_id, t => {
        const result = resultText(part.content);
        const isError = part.is_error === true;
        const started = !isError ? BACKGROUND_STARTED.exec(result) : null;
        const background = started ? 'running' as const : t.background;
        return ended({ ...t, result, isError, done: true, ...(background && { background }), ...(started?.[1] && { taskId: started[1] }), resultRef }, when);
      }, idx);
      if (state.running) phase = 'thinking';
    }
  }
  // A multiplayer chat's sender line (chat/chatSender.ts) is the runner's, not the message's.
  const senderSplit = splitSender(promptText(content) ?? '');
  const prompt = promptText(content) == null ? null : senderSplit.text;
  const from = { ...(senderSplit.from ? { from: senderSplit.from } : {}), ...(senderSplit.asides ? { asides: senderSplit.asides } : {}) };
  const note = prompt != null ? taskNotification(prompt, ev.origin) : null;
  if (note) {
    // A background task's end as a user-role message (the transcript's, or
    // a live turn's replay when it fell mid-work): Claude Code's words to the
    // model, never a bubble. An idle wake-up comes live as task_notification.
    // A subagent's also carries its report and usage.
    const told = note.toolUseId ? withSubagentInfo({ ...state, items }, note.toolUseId, null, { status: taskStatus(note.status) ?? 'stopped', ...notificationInfo(prompt!) }, false, idx) : { ...state, items };
    return { ...backgroundEnded(told, note, true, idx), seq: state.seq + 1 };
  }
  if (prompt != null && SYSTEM_REMINDER_ONLY.test(prompt)) return { ...state, items, phase, seq: state.seq + 1 };
  if (prompt != null && INTERRUPT_MARK.test(prompt)) {
    // Claude took a turn-only stop: the result after it is the stop's, also
    // in a view that did not send it and in a reloaded history. A stop of
    // everything stays one: the turn ends with the process.
    const turnOnly = state.running && !(state.stopRequested && !state.stopTurnOnly);
    return { ...state, items, phase, stopTurnOnly: turnOnly || state.stopTurnOnly, seq: state.seq + 1 };
  }
  const images = promptImages(content);
  const command = prompt != null && !images.length ? localCommand(prompt) : null;
  // /compact's echo: the compacted divider says it.
  if (command?.name === 'compact' || (command && command.name == null && command.output === 'Compacted')) return { ...state, items, phase, seq: state.seq + 1 };
  if (command) {
    const key = typeof ev.uuid === 'string' ? `command:${ev.uuid}` : `command:${state.seq + 1}`;
    return { ...state, items: commandItems(items, command, key), phase, seq: state.seq + 1 };
  }
  // Text Claude Code adds itself (a skill's SKILL.md, a caveat): `isSynthetic` live, `isMeta` in the transcript.
  if (prompt != null && (ev.isSynthetic === true || ev.isMeta === true)) {
    items = syntheticText(items, ev, prompt, idx);
  } else if (prompt != null && ev.isReplay === true) {
    // A live turn took a message in: the turn's own prompt (already shown),
    // or one sent while it ran, whose queued bubble moves here, where Claude read it.
    if (!ev.midTurn && state.replaySkip === messageKey(prompt, images)) {
      if (state.turnUserKey) items = userTime(items, state.turnUserKey, eventTime(ev), idx);
      // The turn-start's text may not carry the sender line its prompt does.
      if (state.turnUserKey) items = withSender(items, state.turnUserKey, senderSplit.from);
      return { ...state, items, phase: state.running ? 'thinking' : phase, activeTool: null, replaySkip: null, woken: false, seq: state.seq + 1 };
    }
    const key = typeof ev.uuid === 'string' ? `user:${ev.uuid}` : `user:${state.seq + 1}`;
    // The same message the history already holds (a transcript line keeps the message's uuid).
    if (typeof ev.uuid === 'string' && keyAt(items, key, idx) >= 0) {
      items = withSender(userTime(items, key, eventTime(ev), idx), key, senderSplit.from);
      return { ...state, items, phase: state.running ? 'thinking' : phase, activeTool: null, woken: false, seq: state.seq + 1 };
    }
    const sentAt = eventTime(ev);
    // The bubble this message had: a steered one was marked live when the box took it (markPendingLive), so take it
    // rather than an identical queued message's bubble sent before it, which Stop must still be able to recover.
    const taken = (it: ChatItem) => it.kind === 'user' && it.pending === true && sameMessage(it, prompt, images.length);
    const live = items.findIndex(it => it.kind === 'user' && it.pending === true && it.live === true && sameMessage(it, prompt, images.length));
    const i = live >= 0 ? live : items.findIndex(taken);
    items = [...(i >= 0 ? [...items.slice(0, i), ...items.slice(i + 1)] : items), { kind: 'user', key, text: prompt, midTurn: true, ...from, ...(sentAt && { at: sentAt }), ...withImages(images) }];
    return { ...state, items, phase: state.running ? 'thinking' : phase, activeTool: null, woken: false, seq: state.seq + 1 };
  } else if (prompt != null) {
    const last = items[items.length - 1];
    // The live turn already showed it (turn-start); a transcript replays it.
    // A mid-turn message is in the view already under its live uuid.
    const shown = typeof ev.uuid === 'string' && keyAt(items, `user:${ev.uuid}`, idx) >= 0;
    const sentAt = eventTime(ev);
    if (!shown && (ev.queued === true || !(last && sameMessage(last, prompt, images.length)))) {
      const uuid = typeof ev.uuid === 'string' ? ev.uuid : undefined;
      const key = uuid ? `user:${uuid}` : `user:${state.seq + 1}`;
      items = [...items, { kind: 'user', key, text: prompt, uuid, ...from, ...(ev.queued === true && { midTurn: true }), ...(sentAt && { at: sentAt }), ...withImages(images) }];
    } else if (shown) {
      items = withSender(userTime(items, `user:${ev.uuid}`, sentAt, idx), `user:${ev.uuid}`, senderSplit.from);
    } else if (last?.kind === 'user') {
      // The bubble its live turn-start drew: a turn-start from an older box has no time, and this line does. Nor may
      // it have the sender line this one carries (Bugbot, #2687).
      items = withSender(userTime(items, last.key, sentAt, idx), last.key, senderSplit.from);
    }
  }
  return { ...state, items, phase, activeTool: phase === 'thinking' ? null : state.activeTool, seq: state.seq + 1 };
}

/** The user bubble `key` with the sender a later copy of its message names, where it has none of its own. */
function withSender(items: ChatItem[], key: string, from: ChatSender | null | undefined): ChatItem[] {
  if (!from) return items;
  return items.map(it => (it.kind === 'user' && it.key === key && !it.from ? { ...it, from } : it));
}

export interface TurnFirstCall {
  /** The turn's prompt (its user item's key): the newest of `keys`. */
  key: string;
  /** Every bubble the call was seen under: a replay's turn-start draws its prompt again, under a new key. */
  keys: string[];
  /** The call's message id, so its final usage replaces what its stream's start said. */
  messageId: string | null;
  /** The context before the call (tokens): the last main-thread call's, or null after a clear or compact. */
  before: number | null;
  /** What the call wrote to the cache (tokens). */
  cacheWrite: number;
}

/**
 * A turn's first main-thread call, kept once per turn: a later call in it, or a subagent's, leaves it as it was. The
 * same call's final usage (its `assistant` event) replaces what its stream's start said, keeping the context from
 * before it; a call that reports no prompt tokens (a stream's placeholder) is skipped, as withMessageUsage skips it.
 */
function withFirstCall(state: ChatState, before: ChatUsage, message: unknown, parentToolUseId: unknown): ChatState {
  if (parentToolUseId || !message || typeof message !== 'object') return state;
  const m = message as AnyEvent;
  if (m.model === '<synthetic>' || !m.usage || typeof m.usage !== 'object' || !promptTokens(m.usage)) return state;
  const write = Number(m.usage.cache_creation_input_tokens ?? 0);
  if (!Number.isFinite(write) || write < 0) return state;
  let key: string | null = null;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const it = state.items[i];
    if (it.kind === 'user' && !it.midTurn) { key = it.key; break; }
  }
  if (!key) return state;
  const messageId = typeof m.id === 'string' ? m.id : null;
  const had = state.turnFirstCall;
  if (had?.key === key) {
    if (!messageId || had.messageId !== messageId || had.cacheWrite === write) return state;
    return { ...state, turnFirstCall: { ...had, cacheWrite: write } };
  }
  // The same call under a new bubble (a replay's turn-start drew the prompt again, after the transcript's reply moved
  // the ring): it keeps the context from before it, and the new key joins the old (Bugbot, #2667).
  if (had && messageId && had.messageId === messageId) {
    return { ...state, turnFirstCall: { ...had, key, keys: [...had.keys, key], cacheWrite: write } };
  }
  return { ...state, turnFirstCall: { key, keys: [key], messageId, before: before.contextTokens ?? null, cacheWrite: write } };
}

/** The context ring's numbers, from the events that carry them: a call's usage, a result's windows, the plan's limits. */
function withUsage(state: ChatState, e: AnyEvent): ChatState {
  const prior = state.usage ?? emptyUsage;
  if (e.type === 'assistant') state = withFirstCall(state, prior, e.message, e.parent_tool_use_id);
  else if (e.type === 'stream_event' && e.event?.type === 'message_start') state = withFirstCall(state, prior, e.event.message, e.parent_tool_use_id);
  const before = state.usage ?? emptyUsage;
  let usage = before;
  if (e.type === 'system' && !e.parent_tool_use_id && e.subtype === 'codex_context' && Number.isSafeInteger(e.tokens) && e.tokens >= 0 && Number.isSafeInteger(e.window) && e.window > 0) {
    // History snapshots carry the reading's own limit. Live readings use their turn-start.
    const cap = e.compactWindow !== undefined ? withCompactWindow(before, e.compactWindow).compactWindow : before.compactWindow;
    usage = { ...before, contextTokens: e.tokens, contextWindow: e.window, model: e.model, compactWindow: cap ?? null, contextFrom: 'codex' };
  } else if (e.type === 'assistant') usage = withMessageUsage(before, e.message, e.parent_tool_use_id);
  else if (e.type === 'stream_event' && e.event?.type === 'message_start') usage = withMessageUsage(before, e.event.message, e.parent_tool_use_id);
  else if (e.type === 'result') usage = withResultUsage(before, e.modelUsage);
  else if (e.type === 'rate_limit_event') usage = withRateLimit(before, e.rate_limit_info);
  // The box's notice after an answer (agent/claude-plan-usage.js): a seat's monthly spend.
  else if (e.type === 'plan-usage') usage = withPlanSpend(before, e.spend);
  // Where the turn's Claude Code compacts (agent chat-runner.js autoCompactWindowOf); none named is the model's window.
  // A backend model's window, as the turn launched Claude Code with it (chat-runner.js launchWindowOf).
  else if (e.type === 'turn-start') usage = withLaunchWindow(withCompactWindow(before, e.compactWindow), e.modelWindow);
  if (usage === before) return state;
  // A reply says the context's size again: what it was compacted from is history.
  return usage.contextTokens != null && usage.contextTokens !== before.contextTokens ? { ...state, usage, compactedFrom: null } : { ...state, usage };
}

/**
 * Where a compaction happened: one divider per boundary (by its uuid, so a
 * live frame over a history that holds it adds none), and the ring's context
 * empties until the next reply says how big the summary left it.
 */
function compactedDivider(state: ChatState, uuid: string | null, at: string | null, preTokens: number | null, promptUuid: string | null = null): ChatState {
  if (state.compactionActive) state = { ...state, compactionActive: false };
  const key = `compacted:${uuid ?? at ?? state.seq + 1}`;
  // The compact turn has no bubble: its cost is the divider's, so it counts since a clear and in the total.
  const turnUserKey = state.compacting && state.running && !state.turnUserKey ? key : state.turnUserKey;
  // Already folded (a live frame over a history that holds it): a reply since may have filled the
  // ring again, so leave the rest, but the running compact turn still files its cost here.
  if (state.items.some(it => it.key === key)) return turnUserKey === state.turnUserKey ? state : { ...state, turnUserKey };
  const items = [...state.items, { kind: 'divider' as const, key, at, variant: 'compacted' as const, preTokens, ...(promptUuid ? { promptUuid } : {}) }];
  const usage = state.usage ? { ...state.usage, contextTokens: null } : state.usage;
  return { ...state, items, usage, compactedFrom: preTokens, turnUserKey, contextReading: null, seq: state.seq + 1 };
}

/**
 * A turn that failed on Claude's sign-in marks the chat until Claude answers
 * again: Claude Code's `authentication_failed` assistant message (its text in
 * a transcript), or a failed result saying so.
 */
function withAuthFailure(state: ChatState, e: AnyEvent): ChatState {
  const texts = (blocks: unknown) => (Array.isArray(blocks) ? blocks : [])
    .map((b: AnyEvent) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join(' ');
  if (e.type === 'assistant') {
    const message = e.message ?? {};
    const synthetic = message.model === '<synthetic>' || e.isApiErrorMessage === true;
    if (e.error === 'authentication_failed' || (synthetic && isClaudeAuthError(texts(message.content)))) {
      return { ...state, authFailure: state.seq + 1 };
    }
    return !synthetic && state.authFailure != null ? { ...state, authFailure: null } : state;
  }
  if (e.type === 'result' && e.is_error === true && typeof e.result === 'string' && isClaudeAuthError(e.result)) {
    return { ...state, authFailure: state.seq + 1 };
  }
  return state;
}

/**
 * Fold one event (live or from the transcript) into the chat. `idx` is a
 * fold's item index (foldIndex): fromHistory keeps one across its entries and
 * the replay, so a long transcript folds in linear time. Omitted, a lookup is
 * a search, as it always was.
 */
export function applyEvent(state: ChatState, ev: unknown, idx?: FoldIndex): ChatState {
  if (!ev || typeof ev !== 'object') return state;
  const e = ev as AnyEvent;
  state = withAuthFailure(withUsage(state, e), e);
  // A subagent's own message is its transcript, never the chat's: its words, and
  // the context readings and compactions of its own thread.
  const childSystem = e.type === 'system' && (e.subtype === 'codex_context' || e.subtype === 'compact_boundary' || e.subtype === 'status');
  if (typeof e.parent_tool_use_id === 'string' && e.parent_tool_use_id && (e.type === 'assistant' || e.type === 'user' || e.type === 'stream_event' || childSystem)) {
    return withClock(subagentMessage(state, e.parent_tool_use_id, e, idx), e);
  }
  const task = taskEvent(e);
  if (task) state = withSubagentInfo(state, task.toolUseId, task.taskId, task.info, e.subtype === 'task_started', idx);
  return withClock(withAgentResults(foldEvent(state, e, idx), e, idx), e);
}

// ── Subagents (chat/subagents.ts) ──

/** The chat a subagent's own messages fold into: one whose turn runs, so its calls and words stream as the chat's do. */
const subagentChat: ChatState = { ...emptyChat, running: true, phase: 'thinking' };

/** Whether `chat` (or a subagent under it) made the call `id`. */
function knowsCall(chat: ChatState, id: string, idx?: FoldIndex): boolean {
  if (chat.subagents?.[id] || toolAt(chat.items, id, idx) >= 0) return true;
  return Object.values(chat.subagents ?? {}).some(r => knowsCall(r.chat, id));
}

/** The chat's own subagent (its call's id) whose tree holds the call `id`: the call itself, or the subagent that made it. */
function ownerOf(state: ChatState, id: string, idx?: FoldIndex): string | null {
  if (state.subagents?.[id] || toolAt(state.items, id, idx) >= 0) return id;
  for (const [key, rec] of Object.entries(state.subagents ?? {})) if (knowsCall(rec.chat, id)) return key;
  return null;
}

function withRecord(state: ChatState, key: string, change: (rec: SubagentRecord) => SubagentRecord): ChatState {
  const rec = state.subagents?.[key] ?? { info: {}, chat: subagentChat };
  return { ...state, subagents: { ...state.subagents, [key]: change(rec) } };
}

/**
 * A message of a subagent's own: into its chat, the call it names (one a
 * subagent made, for a subagent of a subagent, goes down to that one's).
 */
function subagentMessage(state: ChatState, parent: string, e: AnyEvent, idx?: FoldIndex): ChatState {
  const key = ownerOf(state, parent, idx) ?? parent;
  const inner = key === parent ? { ...e, parent_tool_use_id: null } : e;
  return withRecord(state, key, rec => ({ ...rec, chat: applyEvent(rec.chat, inner) }));
}

/**
 * What an event says about a subagent, kept on its call's record: by the call
 * it names, else (task_updated names only its task) by the subagent's id.
 */
function withSubagentInfo(state: ChatState, toolUseId: string | null, taskId: string | null, info: SubagentInfo, starts = false, idx?: FoldIndex): ChatState {
  const key = toolUseId ? ownerOf(state, toolUseId, idx) ?? toolUseId
    : taskId ? Object.keys(state.subagents ?? {}).find(k => state.subagents![k].info.agentId === taskId || hasAgent(state.subagents![k].chat, taskId)) ?? null
    : null;
  if (!key) return state;
  if (toolUseId && key !== toolUseId) return withRecord(state, key, rec => ({ ...rec, chat: withSubagentInfo(rec.chat, toolUseId, taskId, info, starts) }));
  if (!toolUseId && state.subagents?.[key]?.info.agentId !== taskId) return withRecord(state, key, rec => ({ ...rec, chat: withSubagentInfo(rec.chat, null, taskId, info) }));
  // A background command's task events name its Bash call: no subagent there.
  const callAt = toolAt(state.items, key, idx);
  const call = callAt >= 0 ? state.items[callAt] as Extract<ChatItem, { kind: 'tool' }> : undefined;
  if (call?.kind === 'tool' && !isAgentTool(call.name)) return state;
  // Only an Agent call, or a subagent's own start (its call cut from the history), makes a record.
  if (!call && !state.subagents?.[key] && !starts) return state;
  return withRecord(state, key, rec => ({ ...rec, info: mergeInfo(rec.info, info) }));
}

function hasAgent(chat: ChatState, taskId: string): boolean {
  return Object.values(chat.subagents ?? {}).some(r => r.info.agentId === taskId || hasAgent(r.chat, taskId));
}

/** A background subagent: its call asked for one, or its events or its result said so. */
function agentInBackground(state: ChatState, call: Extract<ChatItem, { kind: 'tool' }>): boolean {
  return (call.input as AnyEvent | null)?.run_in_background === true || call.background != null || state.subagents?.[call.id]?.info.background === true;
}

/**
 * An Agent call's result: its subagent's id and, run in the foreground, its
 * report. One sent to the background is running there: its call follows the
 * task until its notification says how it ended, as a background command's does.
 */
function withAgentResults(state: ChatState, e: AnyEvent, idx?: FoldIndex): ChatState {
  if (e.type !== 'user' || !Array.isArray(e.message?.content)) return state;
  let next = state;
  for (const part of e.message.content as AnyEvent[]) {
    if (part?.type !== 'tool_result' || typeof part.tool_use_id !== 'string') continue;
    const at = toolAt(next.items, part.tool_use_id, idx);
    const call = at >= 0 ? next.items[at] as Extract<ChatItem, { kind: 'tool' }> : undefined;
    if (call?.kind !== 'tool' || !isAgentTool(call.name) || call.result == null) continue;
    const info = agentResult(call.result, call.isError, e.tool_use_result);
    next = withSubagentInfo(next, call.id, null, info, false, idx);
    if (info.background && !call.isError && !call.background) {
      next = { ...next, items: setTool(next.items, call.id, t => ({ ...t, background: 'running' as const, ...(info.agentId && { taskId: info.agentId }) }), idx) };
    }
  }
  return next;
}

/** The chat's clock moves on to an event's own time; a replayed older event leaves it. */
function withClock(state: ChatState, e: AnyEvent): ChatState {
  const at = eventTime(e);
  return at && (!state.clock || at > state.clock) ? { ...state, clock: at } : state;
}

function foldEvent(state: ChatState, e: AnyEvent, idx?: FoldIndex): ChatState {
  switch (e.type) {
    case 'turn-start': {
      // A compact turn (agent chat-context-v1) is no message: its divider comes with the compaction.
      if (e.compact === true) {
        return { ...state, running: true, phase: 'thinking', activeTool: null, turnUserKey: null, lastResult: null, stopRequested: false, stopTurnOnly: false, replaySkip: null, liveTurn: false, turnHeadings: false, background: [], compacting: true, compactionActive: e.notStarted !== true, seq: state.seq + 1 };
      }
      const started = splitSender(typeof e.text === 'string' ? e.text : '');
      const text = started.text;
      const from = { ...(started.from ? { from: started.from } : {}), ...(started.asides ? { asides: started.asides } : {}) };
      const images = refImages(e.images);
      const i = state.items.findIndex(it => it.kind === 'user' && it.pending && sameMessage(it, text, images.length));
      let items: ChatItem[];
      let turnUserKey: string;
      if (i >= 0) {
        // The pending bubble keeps its local copies: the same pixels, already loaded.
        items = state.items.slice();
        // The box's clock when the turn started (agent chat-turn.js turnStartEvent's `at`): when the message was sent.
        const sent = items[i] as Extract<ChatItem, { kind: 'user' }>;
        const at = eventTime(e);
        // With the box's text: a tag defused in what was typed stays defused here too.
        items[i] = { ...sent, text, pending: false, ...from, ...(at && !sent.at && { at }) };
        turnUserKey = items[i].key;
      } else {
        turnUserKey = `turn:${state.seq + 1}`;
        const at = eventTime(e);
        items = [...state.items, { kind: 'user', key: turnUserKey, text, ...from, ...(at && { at }), ...withImages(images) }];
      }
      // The box refused the turn's trusted mode (agent chat-runner.js settleTurnMode), so it can only read: say so, and
      // why. A turn read-only as the one before it was, for the same reason and fix, is a repeat the transcript leaves out.
      const readOnly: ReadOnlyTurn | null = typeof e.readOnly === 'string' && e.readOnly
        ? { reason: e.readOnly, ...(typeof e.readOnlyFix === 'string' && e.readOnlyFix ? { fix: e.readOnlyFix } : {}) }
        : null;
      if (readOnly) {
        const repeat = sameReadOnly(state.readOnly, readOnly);
        items = [...items, { kind: 'readonly', key: `readonly:${state.seq + 1}`, ...readOnly, ...(repeat ? { repeat: true as const } : {}) }];
      }
      // No prompts was on for this review chat, and this turn asks instead (the box's or the server's reason).
      if (typeof e.reviewBypassRefused === 'string' && e.reviewBypassRefused.trim()) {
        // The server's reason is a sentence; the box's a clause.
        const why = e.reviewBypassRefused.trim();
        const text = /[.!?]$/.test(why) ? `No prompts is off for this turn. ${why}` : `No prompts is off for this turn: ${why}, so it asks before running things.`;
        items = [...items, { kind: 'note', key: `bypass-refused:${state.seq + 1}`, text, info: true }];
      }
      // The box had no transcript for the chat's session, so this turn started a new one (agent chat-runner.js, chat-session-heal-v1).
      // Not for a turn that never started (notStarted): the chat still names the old session, and the next send heals it.
      if (e.sessionLost === true && e.notStarted !== true) items = [...items, { kind: 'note', key: `session-lost:${state.seq + 1}`, text: SESSION_LOST_NOTE, info: true }];
      // The chat's tier, for the trust note: the owner's turns alone say it (ownerTurn, or the tier's own flags, which only
      // theirs carry). A sharee's turn, or an ask's finish notice an agent wrote, leaves it as it was (Security Agent, #1927).
      const tierSaid = e.approvals === true || e.reviewBypass === true;
      const reviewTier = e.ownerTurn === true || tierSaid ? tierSaid : state.reviewTier;
      // A lost compact turn's state must not carry into the next reply.
      return { ...state, items, running: true, phase: 'thinking', activeTool: null, turnUserKey, lastResult: null, stopRequested: false, stopTurnOnly: false, replaySkip: messageKey(text, images), liveTurn: e.live === true, turnHeadings: e.headings === true, reviewTier, background: [], compacting: false, compactionActive: false, woken: false, readOnly, readOnlyBefore: state.readOnly, seq: state.seq + 1 };
    }
    case 'system':
      if (e.subtype === 'background_tasks_changed' && Array.isArray(e.tasks)) {
        const background: BackgroundTask[] = e.tasks.map((t: AnyEvent) => ({
          description: typeof t?.description === 'string' && t.description.trim() ? t.description.trim() : 'a background task',
          subagent: t?.task_type === 'local_agent',
          ...(typeof t?.task_id === 'string' && { id: t.task_id }),
        }));
        return { ...state, background };
      }
      if (e.subtype === 'status' && state.running) {
        if (e.status === 'compacting') return { ...state, compactionActive: !state.stopRequested };
        if (e.status === null && state.compactionActive) return { ...state, compactionActive: false };
      }
      if (e.subtype === 'compact_boundary') {
        const pre = typeof e.compact_metadata?.pre_tokens === 'number' ? e.compact_metadata.pre_tokens : null;
        return compactedDivider(state, typeof e.uuid === 'string' ? e.uuid : null, typeof e.timestamp === 'string' ? e.timestamp : null, pre);
      }
      if (e.subtype === 'task_notification' && e.engine === 'codex') return wake(state);
      if (e.subtype === 'task_notification') {
        // A background task has an output file; a foreground call's notification has none.
        const note: TaskNote = { taskId: str(e.task_id), toolUseId: str(e.tool_use_id), status: str(e.status), summary: str(e.summary) };
        return backgroundEnded(state, note, typeof e.output_file === 'string' && e.output_file !== '', idx);
      }
      // Claude Code starts each query with an init, a wake-up's too.
      if (e.subtype === 'init') {
        if (typeof e.session_id !== 'string' || e.session_id === state.sessionId) return wake(state);
        const usage = state.usage;
        const replacedCodex = state.sessionId && usage?.contextFrom === 'codex';
        return wake({
          ...state, sessionId: e.session_id, goal: null,
          ...(state.sessionId && { compactionActive: false }),
          ...(replacedCodex && {
            compactedFrom: null,
            usage: { ...emptyUsage, compactWindow: usage.compactWindow, launchWindow: usage.launchWindow, limits: usage.limits },
          }),
        });
      }
      // The model API is being retried (Codex reconnecting, Claude Code's own retries): the status line says so.
      if (e.subtype === 'api_retry' && state.running) return { ...state, retrying: typeof e.error === 'string' && e.error.trim() ? e.error.trim().slice(0, 120) : 'the model API' };
      return state;
    case 'stream_event':
      return streamEvent(wake(retried(state)), e, idx);
    case 'assistant': {
      const command = e.local_command_run;
      if (command?.command === 'goal' && e.message?.model === '<synthetic>' && typeof command.args === 'string') {
        const at = state.items.findIndex(item => {
          if (item.kind !== 'user' || !item.pending) return false;
          const typed = typedCommand(item);
          return typed?.name === 'goal' && typed.args === commandArgs(command.args);
        });
        if (at >= 0) {
          state = { ...state, items: state.items.map((item, i) => i === at ? { ...item, pending: false } : item) };
        }
      }
      return assistantEvent(wake(retried(state)), e, idx);
    }
    case 'user':
      // What a compaction says as a user (its summary, its "Compacted" echo) is Claude Code's, not the person's.
      if (state.compacting && state.running) return { ...state, seq: state.seq + 1 };
      return userEvent(state, e, idx);
    case 'user-stop':
      return state.running ? { ...state, stopRequested: true, compactionActive: false, stopTurnOnly: e.scope === 'turn' } : state;
    case 'chat-goal':
      return { ...state, goal: chatGoal(e.goal) };
    case 'chat-goal-error':
      return { ...state, items: [...state.items, { kind: 'error', key: `error:${state.seq + 1}`, text: str(e.message) || 'The goal could not be updated' }], seq: state.seq + 1 };
    case 'result': {
      if (state.compactionActive) state = { ...state, compactionActive: false };
      const lastResult: TurnCost = {
        costUsd: typeof e.total_cost_usd === 'number' ? e.total_cost_usd : null,
        durationMs: typeof e.duration_ms === 'number' ? e.duration_ms : null,
      };
      // A stop ends in Claude's "Interrupted" error; the turn-end says it neutrally instead.
      const stopped = state.stopRequested || (typeof e.result === 'string' && /^interrupted\b/i.test(e.result.trim()));
      const failed = e.is_error === true && e.subtype !== 'success' && !stopped;
      const items = failed
        ? [...state.items, { kind: 'error' as const, key: `error:${state.seq + 1}`, text: typeof e.result === 'string' && e.result ? e.result : `The turn stopped (${e.subtype ?? 'error'})` }]
        : state.items;
      // A turn-only stop ends with this result while background commands go
      // on: what was open is cut off, and the stop is said here, not at turn-end.
      if (state.stopTurnOnly && state.running) {
        const when = stampOf(state, e);
        const settled: ChatItem[] = state.items.map(it => (it.kind === 'text' && it.streaming ? { ...it, streaming: false }
          : it.kind === 'tool' && !it.done ? ended({ ...it, done: true }, when) : it));
        if (!isStopNote(settled[settled.length - 1])) settled.push({ kind: 'note', key: `note:${state.seq + 1}`, text: 'Stopped by you' });
        return {
          ...state, items: settled, lastResult, phase: 'waiting', activeTool: null, stopRequested: false, stopTurnOnly: false, retrying: null,
          stream: { messageId: null, byIndex: {}, textStarted: 0 }, seq: state.seq + 1,
        };
      }
      // A live turn stays open after its answer while a background task runs.
      return { ...state, items, lastResult, phase: state.running ? 'waiting' : state.phase, activeTool: state.running ? null : state.activeTool, woken: false, retrying: null, seq: state.seq + 1 };
    }
    case 'queue-dropped': {
      // Stop dropped messages queued behind the turn: their bubbles come down.
      const texts: string[] = Array.isArray(e.texts) ? e.texts.filter((t: unknown): t is string => typeof t === 'string') : [];
      if (!texts.length) return state;
      const left = [...texts];
      const items = state.items.filter(it => {
        // A bubble the running turn already took (a steered one, markPendingLive) is not a dropped message: its
        // screenshot went with the turn, and captionless screenshots all read as empty text, so matching on text
        // alone would take that bubble and leave the queued one (the stop path's image snapshot skips `live` too).
        if (it.kind !== 'user' || !it.pending || it.live === true) return true;
        const i = left.indexOf(it.text);
        if (i === -1) return true;
        left.splice(i, 1);
        return false;
      });
      return { ...state, items };
    }
    case 'context-cleared': {
      if (state.compactionActive) state = { ...state, compactionActive: false };
      // The box's word (live, and in the history) that the next turn starts a
      // new session. The ring empties; plan windows are the account's, so they
      // stay. The requesting view folds the answer in, then its own frame: one
      // divider. A history line with `resumedAt` is a clear Resume undid: its
      // divider says so, and the context carried on.
      const at = typeof e.at === 'string' ? e.at : null;
      const key = `cleared:${at ?? state.seq + 1}`;
      const handoff = typeof e.handoff === 'string' && /^ho_[a-z0-9]{8,40}$/.test(e.handoff) ? { handoff: e.handoff } : {};
      if (typeof e.resumedAt === 'string') {
        const items = state.items.some(it => it.key === key) ? state.items : [...state.items, { kind: 'divider' as const, key, at, variant: 'cleared' as const, undone: true, ...handoff }];
        return { ...state, items, seq: state.seq + 1 };
      }
      // Already folded (the answer, then the frame): the stash must keep what the ring had before.
      if (state.items.some(it => it.key === key)) return state;
      const switched = e.engineSwitch as { to?: unknown; carriedText?: unknown } | null | undefined;
      const to = switched?.to;
      const engineSwitch = to === 'claude' || to === 'codex' ? { engineSwitch: { to, carriedText: switched?.carriedText === true } } as const : {};
      const items = [...state.items, { kind: 'divider' as const, key, at, variant: 'cleared' as const, ...handoff, ...engineSwitch }];
      return {
        ...state, items, sessionId: null, goal: null, clearedGoal: state.goal ?? null, clearedUsage: state.usage ?? null, compactedFrom: null,
        usage: { ...emptyUsage, limits: state.usage?.limits ?? {} }, seq: state.seq + 1,
        // A cleared session's calls aren't the next turn's: the idle compaction tip reads none until a call (Devin, #2667).
        turnFirstCall: null, clearedTurnFirstCall: state.turnFirstCall ?? null,
        sessionCostUsd: null, clearedSessionCostUsd: state.sessionCostUsd ?? null,
      };
    }
    case 'context-resumed': {
      if (state.compactionActive) state = { ...state, compactionActive: false };
      // Resume put the cleared session back: its divider is marked undone, and the ring shows what it had.
      const key = `cleared:${typeof e.at === 'string' ? e.at : ''}`;
      const items = state.items.map(it => (it.kind === 'divider' && it.key === key ? { ...it, undone: true } : it));
      const usage = state.clearedUsage ? { ...state.clearedUsage, limits: { ...state.clearedUsage.limits, ...(state.usage?.limits ?? {}) } } : state.usage;
      return {
        ...state, items, sessionId: typeof e.sessionId === 'string' ? e.sessionId : state.sessionId, usage, clearedUsage: null, seq: state.seq + 1,
        // The restored session's goal comes back too, so an undo-clear does not leave the chip hidden (Cursor Bugbot, #2205).
        goal: state.clearedGoal !== undefined ? state.clearedGoal : state.goal, clearedGoal: undefined,
        turnFirstCall: state.clearedTurnFirstCall !== undefined ? state.clearedTurnFirstCall : state.turnFirstCall, clearedTurnFirstCall: undefined,
        sessionCostUsd: state.clearedSessionCostUsd ?? null, clearedSessionCostUsd: null,
      };
    }
    case 'handoff-not-written': {
      // The box's word that a handoff's write turn wrote none (agent/chat-handoff.js): where that turn ended, even with no
      // output or error of its own, so a message sent meanwhile keeps its own reply (chat/handoff.ts, Devin #2323).
      const id = typeof e.id === 'string' ? e.id : '';
      return { ...state, items: [...state.items, { kind: 'note' as const, key: `handoff-not-written:${id}:${state.seq + 1}`, text: 'No handoff was written; the context stays as it was.', info: true }], seq: state.seq + 1 };
    }
    case 'handed-off': {
      // A Restart's write turn is done (agent/chat-handoff.js): this session's work continues in another one.
      const to = e.to && typeof e.to === 'object' && typeof (e.to as AnyEvent).workstream === 'string' ? e.to as { workstream: string; workstreamId?: string } : null;
      return to && typeof e.id === 'string' ? { ...state, handedOff: { id: e.id, at: typeof e.at === 'string' ? e.at : '', to }, seq: state.seq + 1 } : state;
    }
    case 'context-breakdown': {
      // The box's reading after a reply (agent chat-runner.js contextBreakdownEvent); one that failed changes nothing.
      const reading = contextReadingOf(e);
      return reading ? { ...state, contextReading: { ...reading, sessionId: state.sessionId ?? null } } : state;
    }
    case 'context-usage': {
      // A stored /context answer (agent chat-runner.js contextUsageEntry): drawn as the markdown Claude writes for a
      // live one, which the context ring's breakdown reads (chat/contextBreakdown.ts).
      const usage = e.usage && typeof e.usage === 'object' ? e.usage as StoredContextUsage : null;
      const text = usage && Array.isArray(usage.categories) ? contextUsageMarkdown(usage) : null;
      const key = `context-usage:${typeof e.uuid === 'string' ? e.uuid : state.seq + 1}`;
      if (!text || state.items.some(it => it.key === key)) return state;
      return { ...state, items: [...state.items, { kind: 'text', key, text, streaming: false }], seq: state.seq + 1 };
    }
    case 'context-compacted': {
      // The history's compact boundary (agent chat-runner.js historyEntries).
      return compactedDivider(state, typeof e.uuid === 'string' ? e.uuid : null, typeof e.at === 'string' ? e.at : null, typeof e.preTokens === 'number' ? e.preTokens : null,
        typeof e.summaryUuid === 'string' ? e.summaryUuid : null);
    }
    case 'permission-request': {
      const id = typeof e.id === 'string' && APPROVAL_ID.test(e.id) ? e.id : null;
      // A request replayed while it still waits (a catch-up) is drawn once.
      if (!id || state.items.some(it => it.kind === 'approval' && it.id === id && it.state === 'waiting')) return state;
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
      const item: ApprovalItem = {
        kind: 'approval', key: `approval:${state.seq + 1}:${id}`, id, engine: str(e.engine) ?? 'claude', tool: str(e.tool) ?? 'tool',
        title: str(e.title) ?? str(e.command) ?? 'a tool call', state: 'waiting',
        ...(str(e.command) && { command: str(e.command) }), ...(str(e.path) && { path: str(e.path) }),
        ...(str(e.input) && { input: str(e.input) }), ...(str(e.expiresAt) && { expiresAt: str(e.expiresAt) }),
        ...(e.oversize === true && { oversize: true as const }),
      };
      return { ...state, items: [...state.items, item], seq: state.seq + 1 };
    }
    case 'permission-answer': {
      const id = typeof e.id === 'string' ? e.id : null;
      let at = -1;
      for (let i = state.items.length - 1; i >= 0 && id; i--) {
        const it = state.items[i];
        if (it.kind === 'approval' && it.id === id) { at = i; break; }
      }
      const was = at >= 0 ? state.items[at] : null;
      if (!was || was.kind !== 'approval' || was.state !== 'waiting') return state;
      const by = APPROVAL_BY.find(b => b === e.by) ?? 'person';
      const items = [...state.items];
      const who = e.answeredBy as { userId?: unknown; name?: unknown } | undefined;
      const answeredBy = by === 'person' && typeof who?.userId === 'string' && typeof who.name === 'string' ? { userId: who.userId, name: who.name } : null;
      items[at] = { ...was, state: e.allow === true ? 'allowed' : 'denied', by, ...(answeredBy ? { answeredBy } : {}) };
      return { ...state, items, seq: state.seq + 1 };
    }
    case 'question-request': {
      const id = typeof e.id === 'string' && QUESTION_ID.test(e.id) ? e.id : null;
      const questions = questionsOf(e.questions);
      // A request replayed while it still waits (a catch-up) is drawn once.
      if (!id || !questions || state.items.some(it => it.kind === 'question' && it.id === id && it.state === 'waiting')) return state;
      const item: QuestionItem = {
        kind: 'question', key: `question:${state.seq + 1}:${id}`, id, engine: typeof e.engine === 'string' ? e.engine : 'codex', questions, state: 'waiting',
        ...(typeof e.expiresAt === 'string' && { expiresAt: e.expiresAt }),
      };
      return { ...state, items: [...state.items, item], seq: state.seq + 1 };
    }
    case 'question-answer': {
      const id = typeof e.id === 'string' ? e.id : null;
      let at = -1;
      for (let i = state.items.length - 1; i >= 0 && id; i--) {
        const it = state.items[i];
        if (it.kind === 'question' && it.id === id) { at = i; break; }
      }
      const was = at >= 0 ? state.items[at] : null;
      if (!was || was.kind !== 'question' || was.state !== 'waiting') return state;
      const by = QUESTION_BY.find(b => b === e.by) ?? 'person';
      const answers = e.answers && typeof e.answers === 'object' && !Array.isArray(e.answers) ? e.answers as Record<string, string[]> : undefined;
      const items = [...state.items];
      items[at] = { ...was, state: 'answered', by, ...(answers && { answers }) };
      return { ...state, items, seq: state.seq + 1 };
    }
    case 'runner-error':
      // The turn is over (a failed spawn may never send turn-end), so settle
      // like one: stop the spinner and let the composer send again.
      return {
        ...state,
        items: settleApprovals(settleBackground([...state.items, { kind: 'error', key: `error:${state.seq + 1}`, text: String(e.message ?? 'The chat runner failed') }])),
        running: false, phase: 'idle', activeTool: null, liveTurn: false, background: [], compacting: false, compactionActive: false, woken: false, seq: state.seq + 1,
      };
    case 'turn-end': {
      // Nothing streams once the turn is over; a tool still open was cut off.
      const when = stampOf(state, e);
      const items: ChatItem[] = settleApprovals(settleBackground(state.items.map(it => (it.kind === 'text' && it.streaming ? { ...it, streaming: false }
        : it.kind === 'tool' && !it.done ? ended({ ...it, done: true }, when) : it))));
      // Stopped here, or in another view (Claude exits on the SIGINT: signal or 130).
      const stopped = state.stopRequested || e.signal === 'SIGINT' || e.exitCode === 130;
      if (stopped && state.running && !isStopNote(items[items.length - 1])) {
        items.push({ kind: 'note', key: `note:${state.seq + 1}`, text: 'Stopped by you' });
      }
      // The runner's record of the turn; an agent without one leaves the result's numbers. Both
      // are the session's total, unless the record says that beside its cost (sessionCostUsd): then
      // the cost is the turn's own. Otherwise the turn's own is what the total grew by.
      const priced = 'sessionCostUsd' in e;
      const total: number | null = priced ? (typeof e.sessionCostUsd === 'number' ? e.sessionCostUsd : null)
        : typeof e.costUsd === 'number' ? e.costUsd : e.costUsd === null ? null : state.lastResult?.costUsd ?? null;
      const cost: TurnCost = {
        costUsd: priced ? (typeof e.costUsd === 'number' ? e.costUsd : null) : turnCost(total, state.sessionCostUsd ?? null),
        ...('mainCostUsd' in e && { mainCostUsd: typeof e.mainCostUsd === 'number' ? e.mainCostUsd : null }),
        durationMs: typeof e.durationMs === 'number' ? e.durationMs : state.lastResult?.durationMs ?? null,
        // The agent's record says when (`at`); an older agent's turn-end has no time, so its last event's.
        ...(when.at && { endedAt: when.at }),
        ...turnUsageOf(e),
      };
      const costs = state.turnUserKey ? { ...state.costs, [state.turnUserKey]: cost } : state.costs;
      const extraCostUsd = state.turnUserKey ? state.extraCostUsd : state.extraCostUsd + (cost.costUsd ?? 0);
      const extraUsage = state.turnUserKey ? state.extraUsage : withExtraTurn(state.extraUsage, cost);
      const extraMainCostUsd = state.turnUserKey || cost.costUsd == null ? state.extraMainCostUsd : addMain(state.extraMainCostUsd, cost.mainCostUsd);
      return {
        ...state, items, costs, extraCostUsd, extraMainCostUsd, ...(extraUsage && { extraUsage }), lastTurn: cost, running: false, phase: 'idle', activeTool: null,
        sessionCostUsd: total ?? state.sessionCostUsd ?? null,
        turnUserKey: null, lastResult: null, stopRequested: false, stopTurnOnly: false, liveTurn: false, background: [], compacting: false, compactionActive: false, woken: false,
        // The stale-turn poll's settle (`polled`) is no frame: it doesn't say how the turn ended.
        ...(e.polled === true ? {} : { lastTurnEnd: { stopped: Boolean(stopped) } }),
        seq: stopped ? state.seq + 1 : state.seq, stream: { messageId: null, byIndex: {}, textStarted: 0 },
      };
    }
    default:
      return state;
  }
}

/**
 * Pin each turn record to the bubble it belongs to. A record matches the
 * replayed turn by `turnId`, or the transcript entry Claude wrote for it by
 * `userUuid`. Prompt text is not a key: history is only a tail, so the same
 * words can be an older turn or a terminal turn, and those must not take
 * this turn's cost. A record nothing in view matches still counts in the total.
 */
export function alignTurnCosts(
  users: ReadonlyArray<{ key: string; uuid?: string; turnId?: string }>,
  records: ReadonlyArray<TurnRecord>,
): { costs: Record<string, TurnCost>; extraCostUsd: number; extraMainCostUsd?: number | null; unplaced: UnplacedCost[]; extraUsage?: ExtraUsage } {
  const costs: Record<string, TurnCost> = {};
  const used = new Set<number>();
  let extraCostUsd = 0;
  let extraUsage: ExtraUsage | undefined;
  let extraMainCostUsd: number | null | undefined;
  const unplaced: UnplacedCost[] = [];
  for (const r of records) {
    let j = r.turnId ? users.findIndex((u, i) => !used.has(i) && u.turnId === r.turnId) : -1;
    if (j < 0 && r.userUuid) j = users.findIndex((u, i) => !used.has(i) && u.uuid === r.userUuid);
    if (j >= 0) {
      costs[users[j].key] = { costUsd: r.costUsd, durationMs: r.durationMs, ...(r.at && { endedAt: r.at }), ...('mainCostUsd' in r && { mainCostUsd: r.mainCostUsd }), ...turnUsageOf(r) };
      used.add(j);
    } else {
      extraCostUsd += r.costUsd ?? 0;
      extraUsage = withExtraTurn(extraUsage, r);
      if (r.costUsd != null) extraMainCostUsd = addMain(extraMainCostUsd, r.mainCostUsd);
      if (r.costUsd != null) unplaced.push({ at: r.at ?? null, costUsd: r.costUsd });
    }
  }
  return { costs, extraCostUsd, ...(extraMainCostUsd !== undefined && { extraMainCostUsd }), unplaced, ...(extraUsage && { extraUsage }) };
}

/** A record's or turn-end's tokens, model and asked-for model, as TurnCost keeps them: each key only when it said one (an older agent's say none). */
function turnUsageOf(r: { tokens?: unknown; model?: unknown; requestedModel?: unknown }): Pick<TurnCost, 'tokens' | 'model' | 'requestedModel'> {
  return {
    ...('tokens' in r && { tokens: tokensOf(r.tokens) }),
    ...('model' in r && { model: typeof r.model === 'string' && r.model ? r.model : null }),
    ...('requestedModel' in r && { requestedModel: typeof r.requestedModel === 'string' && r.requestedModel ? r.requestedModel : null }),
  };
}

/** A running main-thread total plus one turn's: unknown (null) once any turn's is, as an older agent's record is. */
function addMain(sum: number | null | undefined, main: number | null | undefined): number | null {
  if (sum === null || main == null) return null;
  return (sum ?? 0) + main;
}


/**
 * A turn's own cost from its session's total and the total after the session's turn before it.
 * `claude -p --resume` carries the session's cost on, so total_cost_usd is all the session has
 * cost so far. A total lower than the one before is a counter that started again (a resume that
 * did not restore it, another config dir or box): all of it is this turn's.
 */
export function turnCost(total: number | null, previous: number | null): number | null {
  if (total == null) return null;
  // Rounded past Claude's own precision, so a difference of totals is no float noise.
  return previous == null || total < previous ? total : Math.round((total - previous) * 1e10) / 1e10;
}

/**
 * The turn records with each turn's own cost, the current session's total after its last turn
 * (which the next turn counts from), and the total when the context was last cleared (which a
 * Resume puts back). An agent that sends `sessionCostUsd` took the costs itself, per session.
 * An older one sends each session's total as the cost and no session, so the totals are taken
 * in order as one session, which a clear (`clears`: when each was, a divider's ISO time) starts
 * again. A just-cleared chat has no session yet (resetContext): its turns are those after the clear.
 */
export function turnCosts(
  records: ReadonlyArray<TurnRecord>, clears: ReadonlyArray<string> = [], sessionId: string | null = null,
): { records: TurnRecord[]; sessionCostUsd: number | null; clearedSessionCostUsd: number | null } {
  const lastClear = clears.reduce<string | null>((a, c) => (a == null || c > a ? c : a), null);
  if (records.some(r => r.sessionCostUsd !== undefined)) {
    const last = (rs: TurnRecord[]) => (rs.length ? rs[rs.length - 1].sessionCostUsd ?? null : null);
    const totals = records.filter(r => r.sessionCostUsd != null);
    const current = totals.filter(r => (sessionId
      ? !r.sessionId || r.sessionId === sessionId
      : lastClear == null || (r.at != null && r.at > lastClear)));
    // The session the last clear left: its turns are the ones before it, after any clear before that.
    const earlier = lastClear == null ? null : clears.filter(c => c < lastClear).reduce<string | null>((a, c) => (a == null || c > a ? c : a), null);
    const cleared = lastClear == null ? [] : totals.filter(r => r.at != null && r.at < lastClear && (earlier == null || r.at > earlier));
    return { records: [...records], sessionCostUsd: last(current), clearedSessionCostUsd: last(cleared) };
  }
  let previous: number | null = null;
  let previousAt: string | null = null;
  let clearedSessionCostUsd: number | null = null;
  let clearedAt: string | null = null;
  const clearedSince = (at: string | null | undefined) => previousAt != null && clears.some(c => c > previousAt! && (at == null || c < at));
  const out = records.map(r => {
    if (clearedSince(r.at)) previous = null;
    const own = turnCost(r.costUsd, previous);
    if (r.costUsd != null) { previous = r.costUsd; previousAt = r.at ?? previousAt; }
    // The running total as the last clear found it.
    if (lastClear != null && r.at != null && r.at < lastClear) { clearedSessionCostUsd = previous; clearedAt = previousAt; }
    return { ...r, costUsd: own };
  });
  // A clear between that turn and the last one left an empty session there.
  if (clearedAt != null && clears.some(c => c > clearedAt! && c < lastClear!)) clearedSessionCostUsd = null;
  return { records: out, sessionCostUsd: clearedSince(null) ? null : previous, clearedSessionCostUsd };
}

/** A turn record no bubble in view took (the history tail cut it): when it ended, and what it cost. */
export interface UnplacedCost { at: string | null; costUsd: number }

/** What the whole chat has cost so far, or null before any turn reported a cost. */
/**
 * The chat's cost split: its main thread's own and the whole, with subagents. Null unless every turn the
 * total counts says its main thread's share (an older box agent's records don't).
 */
export function chatCostSplit(state: Pick<ChatState, 'costs' | 'extraCostUsd' | 'extraMainCostUsd'>): { mainUsd: number; totalUsd: number } | null {
  const total = chatCostTotal(state);
  if (total == null) return null;
  let main = 0;
  for (const c of Object.values(state.costs)) {
    if (c.costUsd == null) continue;
    if (typeof c.mainCostUsd !== 'number') return null;
    main += c.mainCostUsd;
  }
  if (state.extraCostUsd > 0) {
    if (typeof state.extraMainCostUsd !== 'number') return null;
    main += state.extraMainCostUsd;
  }
  return { mainUsd: main, totalUsd: total };
}

export function chatCostTotal(state: Pick<ChatState, 'costs' | 'extraCostUsd'>): number | null {
  const known = Object.values(state.costs).map(c => c.costUsd).filter((c): c is number => c != null);
  if (known.length === 0 && state.extraCostUsd === 0) return null;
  return known.reduce((a, b) => a + b, 0) + state.extraCostUsd;
}

/**
 * What the chat has cost since its context was last cleared: the replies after
 * the last divider. Null when it was never cleared (the total says it all).
 * `extraUsd` adds what a turn's record doesn't carry as engine dollars (the ring
 * passes a Fireworks Auto turn's token-priced estimate, as in the lifetime total).
 */
export function costSinceCleared(state: Pick<ChatState, 'items' | 'costs' | 'unplacedCosts'>, extraUsd?: (turn: TurnCost | undefined) => number): number | null {
  let last = -1;
  state.items.forEach((it, i) => { if (it.kind === 'divider' && it.variant === 'cleared' && !it.undone) last = i; });
  if (last < 0) return null;
  // A prompt's turn, or a compact turn's (its divider holds the cost).
  const inView = state.items.slice(last + 1).reduce((sum, it) => sum + (it.kind === 'user' || (it.kind === 'divider' && it.variant === 'compacted')
    ? (state.costs[it.key]?.costUsd ?? 0) + (extraUsd?.(state.costs[it.key]) ?? 0) : 0), 0);
  // And the turns after the clear whose bubbles the history cap cut: by when they ended (both ISO times).
  const clearedAt = (state.items[last] as Extract<ChatItem, { kind: 'divider' }>).at;
  const cut = clearedAt ? (state.unplacedCosts ?? []).filter(u => u.at != null && u.at > clearedAt).reduce((sum, u) => sum + u.costUsd, 0) : 0;
  return inView + cut;
}

/** "$0.04", "<$0.01", "$12.30". */
export function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.005) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

/** "<1s", "12s", "3m 5s", "1h 2m". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return '<1s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/**
 * The gateway's routing ids, bare or as a router alias (`auto`, `auto-us`, `firerouter`, `firerouter-us`, and a
 * future region's `auto-eu`): a route, never a picked model (backend services/usageSpend.ts and
 * services/modelPricing.ts treat both as unpriced routers).
 */
const AUTO_SERVING_ID = /^(?:auto|firerouter)(?:-[a-z]+)?$/i;

/**
 * A turn's serving model as people say it: its last path segment — "glm-5p3-flash", whether the record names it bare
 * (an Auto turn's transcript does, #2599) or as the full `accounts/fireworks/models/…` id. Null when the record names
 * no model: absent from an older agent's record, or only Auto itself, which is the routing id rather than a pick.
 */
export function servingModelLabel(model: string | null | undefined): string | null {
  if (!model) return null;
  const bare = model.split('/').pop() || model;
  return AUTO_SERVING_ID.test(bare) ? null : bare;
}

/** Whether a model id is the gateway's routing id — `auto` or `firerouter`, bare or a region alias: a route, not a model. */
export function isAutoServingId(model: string | null | undefined): boolean {
  if (!model) return false;
  return AUTO_SERVING_ID.test(model.split('/').pop() || model);
}

/**
 * The serving model a reply's footnote names, decided turn by turn from its record rather than from the model the
 * session runs on now: a chat switched to Sonnet keeps its earlier Auto replies' names, and an older Sonnet reply in
 * a chat switched to Auto names nothing. Null when the record names no model (an older agent's, or only Auto itself),
 * when the engine priced the turn (a Claude or Codex one; only the Fireworks gateway reports no cost), or when the
 * turn wasn't Auto's.
 *
 * A record that says what the turn was asked for (`requestedModel`) decides it: Auto's reply names the model it
 * routed to, even one the rate table has no row for (Auto can route to a model without Fireworks list rates), and
 * any other request names nothing however unpriced. An older agent's record has no asked-for model: then only a
 * Fireworks serving model's own shape — or a price row, for a bare pick — says the turn was Fireworks'.
 */
export function turnServingModel(cost: TurnCost | undefined, prices?: ModelPrices | null): string | null {
  if (!cost || cost.costUsd != null || !cost.model) return null;
  const label = servingModelLabel(cost.model);
  if (!label) return null;
  if (cost.requestedModel !== undefined) return isAutoServingId(cost.requestedModel) ? label : null;
  return isFireworksServingId(cost.model) || modelPriceRow(cost.model, prices) ? label : null;
}

/**
 * A reply's muted footnote: "$0.04 · 12s", or null with nothing known. `prices` (the rows GET /api/usage/prices
 * serves) lets an engine-unpriced turn — a Fireworks Auto turn's — show its token-priced estimate, the same one
 * the ring's Last turn row uses, under the same ≈.
 */
export function turnMeta(cost: TurnCost | undefined, prices?: ModelPrices | null): string | null {
  if (!cost) return null;
  const estimated = cost.costUsd == null ? estimatedFireworksCost(cost, prices) : null;
  const usd = estimated ?? cost.costUsd;
  const parts = [usd != null ? `${estimated != null || estimatedErgoCost(cost) ? '≈' : ''}${formatCost(usd)}` : null, cost.durationMs != null ? formatDuration(cost.durationMs) : null]
    .filter((p): p is string => p != null);
  return parts.length ? parts.join(' · ') : null;
}

export type ChatGroup =
  | { kind: 'user'; item: Extract<ChatItem, { kind: 'user' }> }
  | { kind: 'divider'; item: Extract<ChatItem, { kind: 'divider' }> }
  | { kind: 'reply'; key: string; userKey: string | null; items: ChatItem[] };

/**
 * How many of a chat's newest groups (prompts and replies, `groupTurns`) a
 * view renders at first. A long session's history is hundreds of markdown
 * and tool blocks; drawing only the newest keeps a switch to it quick, and
 * the earlier ones come in as the reader scrolls up to them
 * (`windowStart`, `transcriptWindow`, `loadsEarlier`).
 */
export const TRANSCRIPT_WINDOW = 40;

/** How close to the top of the transcript a scroll up brings in the next earlier groups. */
export const EARLIER_EDGE_PX = 400;

/**
 * Whether a scroll event brings in earlier groups: the reader moved up (so
 * the first event, the scroll to the bottom when a chat opens, and the
 * anchoring jump after earlier groups came in never count), to within
 * EARLIER_EDGE_PX of the top, with groups left out and none on their way.
 */
export function loadsEarlier(i: { scrollTop: number; prevScrollTop: number | null; hidden: number; pending: boolean }): boolean {
  if (i.hidden <= 0 || i.pending || i.prevScrollTop == null) return false;
  return i.scrollTop < i.prevScrollTop && i.scrollTop <= EARLIER_EDGE_PX;
}

/** A group's key: its prompt's, or its reply's. */
export function chatGroupKey(g: ChatGroup): string {
  return g.kind === 'reply' ? g.key : g.item.key;
}

/** A page of earlier history: its entries, and the entry of the history it joins below. */
export type Earlier = { before: string; entries: unknown[] };
export const uuidOf = (e: unknown): string | null => {
  const uuid = (e as { uuid?: unknown } | null)?.uuid;
  return typeof uuid === 'string' && uuid ? uuid : null;
};
/**
 * The uuid paging names: a steering entry's `anchor` (the uuid of its transcript line), else its `uuid`.
 * A Claude steering entry's `uuid` is the live message's, which is no transcript line, so it cannot page.
 */
export const pagingUuidOf = (e: unknown): string | null => {
  const anchor = (e as { anchor?: unknown } | null)?.anchor;
  return typeof anchor === 'string' && anchor ? anchor : uuidOf(e);
};
const isMarker = (e: unknown): boolean => {
  const type = (e as { type?: unknown } | null)?.type;
  return type === 'context-cleared' || type === 'context-compacted';
};
/** A clear or compact divider's identity, to tell one a page brings from one the history kept. */
const markerKey = (e: unknown): string => {
  const m = e as { type?: unknown; uuid?: unknown; at?: unknown };
  return `${String(m.type)}:${typeof m.uuid === 'string' ? m.uuid : ''}:${String(m.at ?? '')}`;
};

/**
 * The uuid of the oldest entry that has one, dividers aside: where the page
 * before a history starts from. A divider the history's cap kept (capHistory)
 * sits ahead of entries it is not next to, so paging from it would skip them.
 */
export function firstUuid(entries: readonly unknown[]): string | null {
  for (const e of entries) {
    if (isMarker(e)) continue;
    const uuid = pagingUuidOf(e);
    if (uuid) return uuid;
  }
  return null;
}

/**
 * A history with the earlier pages paged in before it (chatApi.earlier):
 * `earlier.entries` are the ones before the entry `earlier.before`, so they
 * go on from where it is in this snapshot. The dividers the snapshot kept
 * ahead of that entry stay, above the pages, until a page brings them in
 * itself. Null when the entry is not there any more: the pages no longer join up.
 */
export function withEarlier(entries: unknown[], earlier: Earlier | null): unknown[] | null {
  if (!earlier) return entries;
  const at = entries.findIndex(e => pagingUuidOf(e) === earlier.before);
  if (at < 0) return null;
  const paged = new Set(earlier.entries.filter(isMarker).map(markerKey));
  const kept = entries.slice(0, at).filter(e => isMarker(e) && !paged.has(markerKey(e)));
  return [...kept, ...earlier.entries, ...entries.slice(at)];
}

/** The agent's entry cap (agent/chat-runner.js HISTORY_MAX_ENTRIES): a delta is capped as a whole read would be. */
export const HISTORY_MAX_ENTRIES = 600;

/**
 * A history's entries with a delta refetch's appended to them (ChatHistory.delta):
 * the same list a whole read would have answered with, so the rest of the fold
 * can go on as before. Capped as the agent caps a whole read (capHistory): the
 * newest HISTORY_MAX_ENTRIES, with the clear and compact dividers the cap would
 * have dropped kept ahead of them. `cut` says a real entry was dropped (not just
 * a divider kept ahead of the cap): then older lines exist that paging fetches.
 * `dropped` is those real entries, for the caller to take their weight off what
 * it keeps once nothing (no earlier pages) still shows them.
 */
export function appendHistory(entries: readonly unknown[], delta: readonly unknown[], max = HISTORY_MAX_ENTRIES): { entries: unknown[]; cut: boolean; dropped: unknown[] } {
  const all = [...entries, ...delta];
  if (all.length <= max) return { entries: all, cut: false, dropped: [] };
  const dropped = all.slice(0, all.length - max);
  // The markers above the cap are kept ahead of it, so only the other entries are really gone; `dropped` is
  // those, for the caller to take their weight off what it keeps (useSdkChat folds it into the snapshot bound).
  const gone = dropped.filter(e => !isMarker(e));
  return { entries: [...dropped.filter(isMarker), ...all.slice(dropped.length)], cut: gone.length > 0, dropped: gone };
}

/**
 * The earlier pages carried onto a history that moved on past the entry they
 * joined (a long chat's cap dropped it as the chat grew): the entries the last
 * history had from that entry up to this history's own first entry go onto
 * the pages, so they join this one. Null when the two histories do not overlap.
 */
export function carryEarlier(prev: readonly unknown[], entries: readonly unknown[], earlier: Earlier): Earlier | null {
  const before = firstUuid(entries);
  if (!before) return null;
  const from = prev.findIndex(e => pagingUuidOf(e) === earlier.before);
  const to = prev.findIndex(e => pagingUuidOf(e) === before);
  if (from < 0 || to < from) return null;
  return { before, entries: [...earlier.entries, ...prev.slice(from, to)] };
}

/**
 * Where a chat's window starts: at the group it was fixed to (`from`, a
 * group key), so new prompts and replies append below without pushing the
 * oldest drawn one out. Before it is fixed, or once that group is gone (a
 * history reload that dropped it), the window is the newest TRANSCRIPT_WINDOW
 * groups, which is the whole chat when it is no longer than that.
 */
export function windowStart(keys: readonly string[], from: string | null): number {
  const at = from == null ? -1 : keys.indexOf(from);
  return at >= 0 ? at : Math.max(0, keys.length - TRANSCRIPT_WINDOW);
}

/**
 * Where the window was once a page of older history came in above it: at the
 * group it was fixed to, or, when that group's key changed (a page that ends
 * mid-turn joins onto it), `tail` groups from the end.
 */
export function windowStartAfterPage(keys: readonly string[], from: string | null, tail: number): number {
  const at = from == null ? -1 : keys.indexOf(from);
  return at >= 0 ? at : Math.max(0, keys.length - tail);
}

/** Where the window starts once the next earlier groups come in. */
export function earlierStart(start: number): number {
  return Math.max(0, start - TRANSCRIPT_WINDOW);
}

/** The groups from `start` on, and how many earlier ones are left out. */
export function transcriptWindow<T>(groups: readonly T[], start: number): { groups: readonly T[]; hidden: number } {
  const hidden = Math.min(Math.max(0, start), groups.length);
  return { groups: hidden ? groups.slice(hidden) : groups, hidden };
}

/** The chat as prompts and the replies after them: what a reply's cost footnote hangs on. A divider stands alone. */
export function groupTurns(items: readonly ChatItem[]): ChatGroup[] {
  const groups: ChatGroup[] = [];
  let userKey: string | null = null;
  for (const item of items) {
    if (item.kind === 'user') {
      groups.push({ kind: 'user', item });
      userKey = item.key;
      continue;
    }
    if (item.kind === 'divider') {
      groups.push({ kind: 'divider', item });
      userKey = null;
      continue;
    }
    const last = groups[groups.length - 1];
    if (last?.kind === 'reply') last.items.push(item);
    else groups.push({ kind: 'reply', key: `reply:${item.key}`, userKey, items: [item] });
  }
  return groups;
}

/**
 * What a live frame does while a view is open. During a history load the
 * cursor is still empty, so a line past seq 1 looks like a gap and would
 * start another load before this one finishes. Buffer those frames and judge
 * them once the snapshot is in.
 */
export function liveFrameAction(
  loading: boolean,
  cursor: FrameCursor,
  frame: { turnId?: string | null; seq?: number | null; event: unknown },
): 'buffer' | 'parked' | 'skip' | 'gap' | 'apply' {
  if (loading) return 'buffer';
  if ((frame.event as { type?: unknown } | null)?.type === 'queue-parked') return 'parked';
  return frameDisposition(cursor, frame.turnId ?? null, frame.seq);
}

/**
 * What to do with a numbered turn event: fold it in, skip it (already
 * folded: a replay, or an agent resending after a restart), or note a gap
 * (frames went missing, so the view loads the history again). An event with
 * no number (an agent before durable turns) is always folded in.
 */
export function frameDisposition(cursor: FrameCursor, turnId: string | null, seq: number | null | undefined): 'apply' | 'skip' | 'gap' {
  if (seq == null || turnId == null) return 'apply';
  if (turnId !== cursor.turnId) return seq === 1 ? 'apply' : 'gap';
  if (seq <= cursor.seq) return 'skip';
  return seq === cursor.seq + 1 ? 'apply' : 'gap';
}

/** Fold in one turn event from the socket or a replay; `gap` says frames before it are missing. */
export function applyFrame(state: ChatState, frame: { turnId?: string | null; seq?: number | null; event: unknown }, idx?: FoldIndex): { state: ChatState; gap: boolean } {
  const turnId = frame.turnId ?? null;
  const how = frameDisposition(state.cursor, turnId, frame.seq);
  if (how === 'skip') return { state, gap: false };
  if (how === 'gap') return { state, gap: true };
  let next = applyEvent(state, frame.event, idx);
  // The replayed bubble is this turn's, even when its text matches an older one.
  const ev = frame.event as { type?: unknown } | null;
  if (turnId && ev?.type === 'turn-start' && next.turnUserKey) {
    const key = next.turnUserKey;
    next = { ...next, items: next.items.map(it => it.kind === 'user' && it.key === key ? { ...it, turnId } : it) };
  }
  // An approval is answered by its turn and id (POST …/chat/approvals): the frame says which turn.
  if (turnId && ev?.type === 'permission-request' && next !== state) {
    next = { ...next, items: next.items.map(it => (it.kind === 'approval' && !it.turnId ? { ...it, turnId } : it)) };
  }
  // A question too (POST …/chat/questions).
  if (turnId && ev?.type === 'question-request' && next !== state) {
    next = { ...next, items: next.items.map(it => (it.kind === 'question' && !it.turnId ? { ...it, turnId } : it)) };
  }
  return { state: frame.seq != null && turnId != null ? { ...next, cursor: { turnId, seq: frame.seq } } : next, gap: false };
}

/**
 * The turn record that goes with the transcript's newest usage reading: the turn that made it,
 * found through the user entry it started at (the record's `userUuid`). Not the newest record:
 * a later turn can stop before recording any usage (a model switch, then Stop), and its launch
 * window describes no reading the ring shows. A history page keeps the newest lines, so a long
 * turn's starting prompt can be cut while its reading and record remain: with no record-named
 * prompt on either side of the reading, it is the last turn's, which the last record names. A
 * prompt after the reading (a later turn) with no match before it means the reading's own turn's
 * prompt was cut: undefined, rather than lend the later turn's window to this reading. Only a
 * completed, non-error record that reported a session total may stand in: one that got a result,
 * hence made a call. A turn stopped or refused right after launch can leave no user entry and no
 * result either, and its window must not be lent to the reading before it.
 */
function recordForUsage(entries: ReadonlyArray<unknown>, records: ReadonlyArray<TurnRecord>, sessionId: string | null): TurnRecord | undefined {
  // The newest main-thread reading whose numbers the ring took: a call's usage (withMessageUsage skips a
  // subagent's and a synthetic one) or a Codex turn's own measure (a codex_context event, which sets the
  // ring's numbers too). A Codex reading must count, or a reopened Fireworks-then-Codex chat would take the
  // earlier Fireworks record's launch window and clear Codex's own window.
  let at = -1;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as AnyEvent | null;
    if (!e || e.parent_tool_use_id) continue;
    if (e.type === 'system' && e.subtype === 'codex_context' && Number.isSafeInteger(e.tokens) && e.tokens >= 0 && Number.isSafeInteger(e.window) && e.window > 0) { at = i; continue; }
    if (e.type !== 'assistant') continue;
    const m = e.message as AnyEvent | undefined;
    if (!m || m.model === '<synthetic>' || promptTokens(m.usage) == null) continue;
    at = i;
  }
  if (at < 0) return undefined;
  const reading = entries[at] as AnyEvent;
  // A newer snapshot carries its own threshold, including for a compact turn with no user entry.
  if (reading.subtype === 'codex_context' && reading.compactWindow !== undefined) return undefined;
  const turns = new Map(records.flatMap(r => (typeof r.userUuid === 'string' && r.userUuid ? [[r.userUuid, r] as const] : [])));
  // The turn's user entry is the newest transcript entry before the call that a record names.
  for (let i = at - 1; i >= 0; i--) {
    const entry = entries[i] as AnyEvent | null;
    if (reading.subtype === 'codex_context' && entry?.type === 'context-compacted' && typeof entry.at === 'string' && sessionId) {
      // Legacy snapshots omit the threshold. A manual compact has a boundary timestamp and no user entry.
      const compactAt = records.findIndex(r => r.sessionId === sessionId && r.at && r.at >= entry.at);
      const compact = records[compactAt];
      if (compact?.prompt === '/compact' && !compact.userUuid && compact.isError !== true) {
        // A later turn that made a call appended its own reading after this compact's, so the newest reading is
        // that turn's: a capped history that cut its prompt must not pair it with the older manual compact.
        if (records.slice(compactAt + 1).some(r => r.sessionId === sessionId && r.sessionCostUsd != null)) break;
        return compact;
      }
    }
    const uuid = entry?.uuid;
    if (typeof uuid === 'string' && turns.has(uuid)) return turns.get(uuid);
  }
  // No prompt before it survives the cut. A record-named prompt after it is a later turn: the reading is not that
  // turn's, and its own turn's prompt was cut, so there is no reliable match.
  for (let i = at + 1; i < entries.length; i++) {
    const uuid = (entries[i] as AnyEvent | null)?.uuid;
    if (typeof uuid === 'string' && turns.has(uuid)) return undefined;
  }
  // None after it either: the reading is the transcript's last, so the last record may be its turn — but only one
  // that finished with a result. A turn stopped or refused right after launch has no user entry, and its record
  // (no result: no session total) has the same shape, so it cannot account for the reading.
  const last = records[records.length - 1];
  return last && last.isError !== true && last.sessionCostUsd != null ? last : undefined;
}

/**
 * The chat from its transcript entries, then the turn still running (or lost)
 * replayed from its log, then the runner's turn records. Records are aligned
 * after the replay, so a lost turn's prompt is in the list and is not also
 * counted as extra. A cost the replay already pinned, and no record claimed,
 * stays: the record may not be written until the next poll.
 *
 * `box` is what the history says beside the replay: whether a turn runs, and
 * whether it is live. A long turn's replay is only its newest lines, with no
 * turn-start to say it runs; the box's `head` (agent chat-runner.js
 * eventsFromLog: the turn-start, background tasks and compaction status as of
 * the cut) goes first. Without one (an older agent) `running` marks the turn
 * open, or the chat said "Idle" over a turn still at work.
 */
export function fromHistory(
  entries: unknown[],
  sessionId: string | null = null,
  turn: { turnId: string; events: Array<{ seq: number; event: unknown }>; head?: unknown[] } | null = null,
  records: ReadonlyArray<TurnRecord> = [],
  box: { running?: boolean; liveInput?: boolean } = {},
): ChatState {
  // One item index across the entries and the replay: each upsert and tool
  // result finds its item from it instead of scanning the growing list.
  const idx = foldIndex();
  // The snapshot's session is the current one: a divider among the entries is an earlier clear.
  let state: ChatState = { ...entries.reduce<ChatState>((s, e) => applyEvent(s, e, idx), emptyChat), sessionId };
  // Each record's own cost, and the session's total the replayed turn counts from (not its own record's).
  const clears = state.items.flatMap(it => (it.kind === 'divider' && it.variant === 'cleared' && !it.undone && it.at ? [it.at] : []));
  const priced = turnCosts(records, clears, sessionId);
  const before = turn ? turnCosts(records.filter(r => r.turnId !== turn.turnId), clears, sessionId) : priced;
  state = { ...state, sessionCostUsd: before.sessionCostUsd, clearedSessionCostUsd: before.clearedSessionCostUsd };
  // For a reading without a threshold in the transcript, use the record of the turn that measured it
  // (also the source of its launch window). A later Codex, pi or other-engine turn stores a null
  // one — it compacts by its model's window — and that must not clear a cap the session still has, so fall
  // back to the newest record that did report one. A Codex reading's ring turns on Codex's own window
  // (contextFrom), so an older Claude/Fireworks cap must not be lent to it. The replayed turn's own
  // turn-start (in its events, or in the head of a capped replay) is applied after this and takes over.
  const usageTurn = recordForUsage(entries, records, sessionId);
  let compactWindow = usageTurn?.compactWindow ?? null;
  if (compactWindow == null && state.usage?.contextFrom !== 'codex') {
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].compactWindow != null) { compactWindow = records[i].compactWindow!; break; }
    }
  }
  if (compactWindow != null) state = { ...state, usage: withCompactWindow(state.usage ?? emptyUsage, compactWindow) };
  // And its backend model's window, from the turn that made the transcript's newest reading: a later turn that
  // stopped before recording usage (a model switch) names its own window, not the one those tokens ran under.
  if (usageTurn && usageTurn.modelWindow != null) state = { ...state, usage: withLaunchWindow(state.usage ?? emptyUsage, usageTurn.modelWindow) };
  // With a replay, the entries are the turns before it, which have ended:
  // no background call of theirs is still running, whatever their last
  // word was (a Stop, a notification the history cut).
  if (turn) state = { ...state, items: settleBackground(state.items) };
  // A replay capped to its newest lines starts mid-turn: take it from there.
  if (turn && turn.events.length) {
    if (turn.events[0].seq > 1) {
      for (const ev of turn.head ?? []) state = applyEvent(state, ev);
      // The prompt's replay is before the cut: nothing left to skip.
      state = { ...state, replaySkip: null };
      if (box.running && !state.running) {
        state = { ...state, running: true, phase: 'thinking', activeTool: null, lastResult: null, liveTurn: box.liveInput === true, background: [] };
      }
    }
    state = { ...state, cursor: { turnId: turn.turnId, seq: turn.events[0].seq - 1 } };
  }
  for (const e of turn?.events ?? []) state = applyFrame(state, { turnId: turn!.turnId, seq: e.seq, event: e.event }, idx).state;
  // Nothing runs on the box, so nothing will say a background call ended.
  if (box.running === false && !state.running) state = { ...state, items: settleBackground(state.items) };
  // The running turn's own calls: those the box's latest task list (in the
  // replay, or the cut's head) no longer names have ended.
  else if (state.running && turn) {
    const lists = [...(turn.head ?? []), ...turn.events.map(e => e.event)]
      .filter((ev): ev is AnyEvent => (ev as AnyEvent)?.type === 'system' && (ev as AnyEvent).subtype === 'background_tasks_changed' && Array.isArray((ev as AnyEvent).tasks));
    const latest = lists[lists.length - 1];
    if (latest) state = { ...state, items: settleBackground(state.items, new Set(latest.tasks.map((t: AnyEvent) => t?.task_id).filter((id: unknown): id is string => typeof id === 'string'))) };
  }
  // And no card can still be answered (a lost turn's, whose log never got its end): the box answers only a running turn.
  if (box.running === false) state = { ...state, compactionActive: false, items: settleApprovals(state.items) };
  if (!records.length) return state;
  // A compact turn's record names its summary, which a compacted divider carries.
  const users = state.items.flatMap<{ key: string; uuid?: string; turnId?: string }>(it => (it.kind === 'user' ? [it]
    : it.kind === 'divider' && it.variant === 'compacted' && it.promptUuid ? [{ key: it.key, uuid: it.promptUuid }] : []));
  const aligned = alignTurnCosts(users, priced.records);
  const costs = { ...aligned.costs };
  for (const [key, value] of Object.entries(state.costs)) {
    if (!(key in costs)) costs[key] = value;
  }
  // The newest record's own numbers (its cost as turnCosts priced it), for the ring's Last turn row. A replayed turn
  // that has ended is newer still: its turn-end, folded above, set lastTurn, and its record may not be written yet.
  const newest = priced.records[priced.records.length - 1];
  const lastTurn: TurnCost = { costUsd: newest.costUsd, durationMs: newest.durationMs, ...(newest.at && { endedAt: newest.at }), ...('mainCostUsd' in newest && { mainCostUsd: newest.mainCostUsd }), ...turnUsageOf(newest) };
  return {
    ...state, costs, extraCostUsd: aligned.extraCostUsd, extraMainCostUsd: aligned.extraMainCostUsd, unplacedCosts: aligned.unplaced,
    // Every record's end, even one with no prompt loaded or no price: the idle compaction tip's gap is from the turn
    // just before, and a stopped turn's end counts (Devin, #2667).
    turnEnds: records.flatMap(r => (typeof r.at === 'string' && r.at ? [r.at] : [])),
    extraUsage: aligned.extraUsage, lastTurn: state.lastTurn ?? lastTurn,
    contextReading: state.contextReading ?? recordedReading(state.items, records),
  };
}

/**
 * The newest turn record's breakdown (the box keeps it on that one only), with its session, unless a compaction since
 * started another context in that session (its divider is newer than the record). Null with none.
 */
function recordedReading(items: readonly ChatItem[], records: ReadonlyArray<TurnRecord>): ContextReading | null {
  const rec = [...records].reverse().find(r => r.context != null);
  const reading = rec ? contextReadingOf(rec.context) : null;
  if (!reading) return null;
  const compacted = items.some(it => it.kind === 'divider' && it.variant === 'compacted' && (it.at == null || rec!.at == null || it.at > rec!.at));
  return compacted ? null : { ...reading, sessionId: rec!.sessionId ?? null };
}

/** The breakdown the ring shows: the newest one, while the session it measured is still the chat's. */
export function currentReading(state: Pick<ChatState, 'contextReading' | 'sessionId'>): ContextReading | null {
  const r = state.contextReading;
  return r && r.sessionId != null && r.sessionId === state.sessionId ? r : null;
}

/**
 * A history load keeps the context ring's numbers. A box's history carries
 * each call's prompt size (agent/chat-runner.js promptUsage), so a reopened
 * chat fills the ring again, but not the context window a result reported
 * or the plan's windows; an older box's history carries none of it, and no
 * replay carries a seat's monthly spend. So the
 * snapshot keeps what this chat had: in this view (`prev`, a reload of the
 * same chat) or when it was last open in this tab (`remembered`). Plan
 * windows merge by type, as live events do (withRateLimit): a replay that
 * carries one window does not drop the others.
 */
export function withKeptUsage(prev: ChatState, next: ChatState, remembered: ChatUsage | null = null): ChatState {
  const kept = prev.usage ?? remembered;
  if (!kept) return next;
  // A new Codex thread or a compaction with no new measurement invalidates the old footprint.
  if (kept.contextFrom === 'codex' && next.usage?.contextTokens == null && (
    (prev.sessionId != null && prev.sessionId !== next.sessionId) ||
    next.items.some(item => item.kind === 'divider' && (item.variant === 'compacted' || (item.variant === 'cleared' && !item.undone)))
  )) return next;
  const got = next.usage;
  if (!got) return { ...next, usage: kept };
  // A history whose calls carry no sizes (an older box's) may still name the compact window (its turn records),
  // and a running turn's replay its launch window: both are the window to read the kept tokens against.
  if (got.contextTokens == null && got.model == null) {
    return {
      ...next,
      usage: {
        ...kept,
        // Only a launch setting that changed drops the result: a result may differ from its own setting.
        ...(launchChanged(got, kept) && { contextWindow: null }),
        ...(got.compactWindow !== undefined ? { compactWindow: got.compactWindow } : {}),
        ...(got.launchWindow !== undefined ? { launchWindow: got.launchWindow } : {}),
        limits: withSpendReset({ ...kept.limits, ...got.limits }),
      },
    };
  }
  // A history cut before its last turn-start says nothing about this state: keep what the chat had.
  const launched = got.launchWindow !== undefined ? got.launchWindow : (got.model === kept.model ? kept.launchWindow : undefined);
  return {
    ...next,
    usage: {
      ...got,
      contextWindow: got.contextWindow ?? (!launchChanged(got, kept) && got.model === kept.model ? kept.contextWindow : null),
      // A history cut before its last turn-start says nothing about the compact window: keep what the chat had.
      compactWindow: got.compactWindow !== undefined ? got.compactWindow : kept.compactWindow,
      launchWindow: launched,
      // Merged by type; the live-only spend's reset follows the merged overage window (withSpendReset).
      limits: withSpendReset({ ...kept.limits, ...got.limits }),
    },
  };
}

/**
 * Whether a history load's launch setting is a different one from the chat's: both are known windows and they
 * differ, or a known window was replaced by none (a Claude, Codex or pi turn-start), as withLaunchWindow counts
 * it — the live ring clears the result window on that change too, so a reopen must not resurrect it. History that
 * omits the setting (undefined) says nothing about a change, and a result's own window differing from the setting
 * it launched with is not one either (the result is the authority).
 */
function launchChanged(got: ChatUsage, kept: ChatUsage): boolean {
  return got.launchWindow !== undefined && got.launchWindow !== kept.launchWindow && (got.launchWindow != null || kept.launchWindow != null);
}

/**
 * A history load keeps how the newest turn ran. A history's entries carry no
 * turn-starts, only a running turn's replay does, so a snapshot without one
 * says nothing about it: the chat keeps what this view had (`prev`), else what
 * it had when last open in this tab (`remembered`). Keeping it also keeps the
 * next turn's read-only notice a repeat when nothing changed.
 *
 * A snapshot that replays its running turn's turn-start reduced it from an
 * empty chat, so its notice never reads as a repeat. How the turn before it
 * ran is this view's: the same turn's `readOnlyBefore`, else the view's newest
 * turn; else the tab's. Against that, the replayed notice is marked again
 * (Bugbot, #1912), and kept as the snapshot's `readOnlyBefore` for the next load.
 */
/**
 * A history reload rebuilds the chat from its reply, which carries no past turn-starts: the owner's live review tier
 * (`reviewTier`, set by their turn-starts) is kept unless the reload's own replayed turn says it again, so a reply
 * asked for before the owner's latest turn can't hide or show the trust note against it (Bugbot, #1927).
 */
export function withKeptReviewTier(prev: ChatState, next: ChatState): ChatState {
  return next.reviewTier === undefined && prev.reviewTier !== undefined ? { ...next, reviewTier: prev.reviewTier } : next;
}

export function withKeptReadOnly(prev: ChatState, next: ChatState, remembered: RememberedReadOnly | null = null): ChatState {
  if (next.readOnly === undefined) {
    const kept = prev.readOnly !== undefined ? prev.readOnly : remembered?.readOnly;
    return kept === undefined ? next : { ...next, readOnly: kept };
  }
  // The replayed turn is the one this view (or the tab) last saw start, or a later one.
  const turnId = next.cursor.turnId;
  const before = prev.readOnly !== undefined
    ? (turnId != null && prev.cursor.turnId === turnId ? prev.readOnlyBefore : prev.readOnly)
    : remembered ? (turnId != null && remembered.turnId === turnId ? remembered.before : remembered.readOnly) : undefined;
  if (before === undefined) return next;
  let items = next.items;
  let at = items.length - 1;
  while (at >= 0 && items[at].kind !== 'readonly') at--;
  const notice = at >= 0 ? items[at] : null;
  if (next.readOnly && notice?.kind === 'readonly') {
    const { repeat: _was, ...rest } = notice;
    items = items.slice();
    items[at] = sameReadOnly(before, next.readOnly) ? { ...rest, repeat: true } : rest;
  }
  return { ...next, items, readOnlyBefore: before };
}

/**
 * How a read-only chat's newest turn ran, as this tab last saw it: the turn's
 * id, and how the turn before it ran, so a replay of that same turn is
 * judged against its predecessor (Devin, #1912), and a later one against it.
 */
export interface RememberedReadOnly { readOnly: ReadOnlyTurn; before: ReadOnlyTurn | null | undefined; turnId: string | null }

// How each chat opened in this tab last ran, so going back to a read-only one
// shows its chip at once, and its next turn's notice only if something changed.
const readOnlyByChat = new Map<string, RememberedReadOnly>();
export function rememberReadOnly(chatId: string, s: Pick<ChatState, 'readOnly' | 'readOnlyBefore' | 'cursor'>): void {
  if (s.readOnly) readOnlyByChat.set(chatId, { readOnly: s.readOnly, before: s.readOnlyBefore, turnId: s.cursor.turnId });
  else if (s.readOnly === null) readOnlyByChat.delete(chatId);
}
export function rememberedReadOnly(chatId: string): RememberedReadOnly | null {
  return readOnlyByChat.get(chatId) ?? null;
}

// The ring's numbers for each chat opened in this tab, so going back to one
// shows them at once instead of waiting for its next reply.
const usageByChat = new Map<string, ChatUsage>();
export function rememberUsage(chatId: string, usage: ChatUsage | undefined): void {
  if (usage) usageByChat.set(chatId, usage);
}
export function rememberedUsage(chatId: string): ChatUsage | null {
  return usageByChat.get(chatId) ?? null;
}

/**
 * A path inside a chat's checkout, relative to it: termag keeps projects at
 * …/termag/projects/<name>/ and workstreams under its .worktrees/<name>/.
 */
export function shortPath(p: string): string {
  const m = /\/termag\/projects\/[^/]+\/(?:\.worktrees\/[^/]+\/)?(.+)$/.exec(p);
  return m ? m[1] : p;
}

/** "Bash" + "npm test": a tool call's name and its main argument, for a card or the status line. */
export function toolSummary(name: string, input: unknown): { title: string; detail: string | null } {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const file = (v: unknown) => { const p = str(v); return p ? shortPath(p) : null; };
  switch (name) {
    case 'Bash': return { title: 'Bash', detail: str(i.command) };
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      return { title: name, detail: file(i.file_path) ?? file(i.notebook_path) };
    case 'Grep': case 'Glob': return { title: name, detail: str(i.pattern) };
    case 'WebFetch': return { title: name, detail: str(i.url) };
    case 'WebSearch': return { title: name, detail: str(i.query) };
    case 'Task': case 'Agent': return { title: name, detail: str(i.description) };
    case 'TodoWrite': return { title: 'Todos', detail: Array.isArray(i.todos) ? `${i.todos.length} items` : null };
    case 'Skill': return { title: 'Skill', detail: str(i.skill)?.replace(/^\//, '') ?? null };
    // A question put to the person (Claude's tool, and a Codex question's record: agent/codex-events.js).
    case 'AskUserQuestion': {
      const qs = Array.isArray(i.questions) ? i.questions as Array<{ question?: unknown }> : [];
      return { title: 'Asked you', detail: str(qs[0]?.question) };
    }
    default: {
      const first = Object.values(i).map(str).find(Boolean) ?? null;
      return { title: name, detail: first };
    }
  }
}

/** `off`: no agent runs for the chat (its box is down); its row reads Not running. */
/** `approval`: the turn waits on the person's Allow or Deny (an approval card), which the sidebar shows as needing them. */
export interface ChatStatusLine {
  tone: 'idle' | 'working' | 'error' | 'off' | 'approval';
  text: string;
  /** What an `approval` tone waits on: an Allow or Deny, or an answer to a Codex question (only the owner's). */
  needs?: 'approval' | 'question';
}

/**
 * Whether a message sent now goes into the running turn: a live turn, and a
 * viewer whose sends are live (`sendsLive` from the history: their flag, the
 * box's agent). Otherwise it waits for the turn to end.
 */
export function sendGoesLive(state: ChatState, sendsLive: boolean): boolean {
  return state.running && state.liveTurn === true && sendsLive;
}

/**
 * Which Stop the composer offers. `plain`: one Stop that ends the turn and
 * its background tasks (a turn that is not live, or an agent without
 * chat-interrupt-v1). `split`: Stop ends only Claude's current work, and
 * Stop everything is in its menu. `background`: Claude has answered and the
 * turn only waits on background work, which a turn-only stop would not end.
 */
export type StopControl = 'plain' | 'split' | 'background';

export function stopControl(state: ChatState, stopsTurn: boolean): StopControl {
  if (!stopsTurn || state.liveTurn !== true) return 'plain';
  return state.phase === 'waiting' ? 'background' : 'split';
}

const tasksPhrase = (n: number, noun: string) => (n === 1 ? `the background ${noun}` : `the ${n} background ${noun}s`);

/** The Stop button's tooltip: what a stop ends. */
export function stopTitle(background: number | readonly BackgroundTask[], control: StopControl = 'plain', agentName = 'Claude'): string {
  const tasks = typeof background === 'number' ? background : background.length;
  const subagents = typeof background === 'number' ? 0 : background.filter(t => t.subagent).length;
  if (control === 'split') {
    return subagents
      ? `Stop what ${agentName} is doing now. Background commands keep running; ${tasksPhrase(subagents, 'subagent')} ${subagents === 1 ? 'ends' : 'end'} (Esc)`
      : `Stop what ${agentName} is doing now. Background commands keep running (Esc)`;
  }
  if (control === 'background') return tasks ? `Stop ${tasksPhrase(tasks, 'task')} and end the turn (Esc)` : 'End the turn (Esc)';
  if (!tasks) return `Stop ${agentName} (Esc)`;
  return `Stop ${agentName} and ${tasksPhrase(tasks, 'task')} it started (Esc)`;
}

/** One way to stop, as the chrome refresh's Stop menu offers it. */
export interface StopChoice { scope: 'turn' | 'all'; label: string; hint: string }

/** What a stop also ends, by Claude's own descriptions of the tasks where it gave them: "Also ends: Run the tests, Build". */
const ending = (lead: string, tasks: readonly BackgroundTask[]) => {
  const names = tasks.map(t => t.description.trim());
  if (!names.length || names.some(n => !n)) return `${lead} ${tasksPhrase(tasks.length, 'task')}`;
  return `${lead}: ${names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`}`;
};

/**
 * The chrome refresh's Stop menu (pages/chat/ComposerStop.tsx). Empty when a
 * click should just stop: nothing runs in the background that a stop would
 * either keep or end (a subagent ends with any stop). Otherwise each stop the
 * turn allows: Claude alone, where it can stop on its own (`split`), and
 * Claude with its background commands.
 */
export function stopChoices(background: readonly BackgroundTask[], control: StopControl, agentName = 'Claude'): StopChoice[] {
  const commands = background.filter(t => !t.subagent);
  if (!commands.length) return [];
  const subagents = background.length - commands.length;
  const all: StopChoice = control === 'background'
    ? { scope: 'all', label: 'Stop background tasks', hint: ending(`${agentName} has answered. Ends`, background) }
    : { scope: 'all', label: `Stop ${agentName} and background tasks`, hint: ending('Also ends', background) };
  if (control !== 'split') return [all];
  const keeps = commands.length === 1 ? 'Its background task keeps running' : `Its ${commands.length} background tasks keep running`;
  const ends = subagents ? `; ${tasksPhrase(subagents, 'subagent')} ${subagents === 1 ? 'ends' : 'end'}` : '';
  return [{ scope: 'turn', label: `Stop ${agentName}`, hint: `${keeps}${ends}` }, all];
}

/** The history's word that the running turn is live, for a log whose turn-start does not say. */
export function seedLiveTurn(state: ChatState, liveInput: boolean | undefined): ChatState {
  return state.running && liveInput === true && !state.liveTurn ? { ...state, liveTurn: true } : state;
}

/** The "Stopped by you" note, not an informational one (a read-only turn's). */
export function isStopNote(it: ChatItem | undefined): boolean {
  return it?.kind === 'note' && it.info !== true;
}

/**
 * The line under a chat whose session the desktop app's thread is working on:
 * the session's status
 * comes from that thread's hooks (source `t3:…`), not from this chat's runner,
 * so the chat itself looks done. Null otherwise.
 */
export function desktopTurnStatus(status: { status?: string; source?: string | null } | undefined): ChatStatusLine | null {
  if (!status || typeof status.source !== 'string' || !status.source.startsWith('t3:')) return null;
  if (status.status === 'working') return { tone: 'working', text: statusText('Working', 'in the desktop app') };
  // Waiting on an approval or an answer there: still the desktop's turn, and a send here is refused. The
  // open chat publishes no live status for it (useSdkChat), so its row reads the pipeline's Needs you.
  if (status.status === 'waiting') return { tone: 'working', text: statusText('Needs you', 'in the desktop app') };
  return null;
}

/**
 * A step of a turn the desktop app's thread runs on this chat's session: that
 * thread's hook post (a prompt, a tool), keyed by when it came, and one step
 * for its rest after. The turn writes the session file, not this chat's runner,
 * so no chat frame carries it; each step is a reason to read the history
 * again. At rest it stays one step: a status push that changes only its
 * metadata reads nothing. Null for anything else.
 */
export function desktopTurnStep(status: { status?: string; source?: string | null; updatedAt?: string } | undefined): string | null {
  if (!status || typeof status.source !== 'string' || !status.source.startsWith('t3:')) return null;
  if (status.status !== 'working' && status.status !== 'waiting') return 'rest';
  return `${status.status}|${status.updatedAt ?? ''}`;
}

/**
 * Whether a desktop turn's step reads the history again: a new step for the
 * chat already on screen. The step a chat opens with is what its first load
 * already read, so a switch or an open never reads twice.
 */
export function desktopStepReloads(shown: { chatId: string; step: string | null } | null, chatId: string, step: string | null): boolean {
  if (step === null) return false;
  return shown !== null && shown.chatId === chatId && shown.step !== step;
}

/**
 * The single line under the chat saying what Claude is doing now, leading
 * with one of the four status words (chat/statusWords.ts): a failed turn
 * needs you, and every way a turn ends is Idle.
 */
export function chatStatus(state: ChatState, sendsLive = false): ChatStatusLine {
  if (!state.running) {
    const last = state.items[state.items.length - 1];
    if (last?.kind === 'error') return { tone: 'error', text: statusText('Needs you', 'failed') };
    if (isStopNote(last)) return { tone: 'idle', text: statusText('Idle', 'stopped') };
    if (last?.kind === 'divider') {
      const what = last.variant === 'compacted' ? 'context compacted' : last.undone ? 'context resumed' : last.handoff ? 'handed off' : 'context cleared';
      return { tone: 'idle', text: statusText('Idle', what) };
    }
    // Sent, and its turn not started yet: not the last turn's "Idle".
    if (last?.kind === 'user' && last.pending) return { tone: 'working', text: statusText('Working', 'sending…') };
    return { tone: 'idle', text: state.items.length ? DONE_YOUR_TURN : statusText('Idle', 'no messages yet') };
  }
  // The turn waits on the person's Allow or Deny (an approval): it needs them, whatever it was doing.
  const approval = waitingApproval(state.items);
  if (approval) return { tone: 'approval', needs: 'approval', text: statusText('Needs you', `allow or deny: ${approval.title.length > 70 ? `${approval.title.slice(0, 69)}…` : approval.title}`) };
  // A Codex question waits on the person's answer.
  const question = waitingQuestion(state.items);
  if (question) {
    const q = question.questions[0].question;
    return { tone: 'approval', needs: 'question', text: statusText('Needs you', `answer: ${q.length > 70 ? `${q.slice(0, 69)}…` : q}`) };
  }
  if (state.compactionActive && !state.stopRequested) return { tone: 'working', text: statusText('Working', 'compacting context…') };
  if (state.retrying) return { tone: 'working', text: statusText('Working', `retrying · ${state.retrying}`) };
  if (state.phase === 'tool' && state.activeTool) {
    const { title, detail } = toolSummary(state.activeTool.name, state.activeTool.input);
    return { tone: 'working', text: statusText('Working', detail ? `${title} · ${detail.length > 70 ? `${detail.slice(0, 69)}…` : detail}` : title) };
  }
  // A handoff's write turn: after a tool it runs (above, as any turn's), what it does is the thing to say.
  const turnUser = state.turnUserKey ? state.items.find(it => it.key === state.turnUserKey) : null;
  if (turnUser?.kind === 'user' && handoffRequestOf(turnUser.text)) return { tone: 'working', text: statusText('Working', 'writing a handoff…') };
  if (state.phase === 'writing') return { tone: 'working', text: statusText('Working', 'writing…') };
  if (state.phase === 'waiting') {
    // Claude has answered and only its background tasks run: idle, as the
    // session's status says (backend statusForChatEvent), with what is left.
    const n = state.background?.length ?? 0;
    // Subagents alone are agents; with a command among them, tasks.
    const agents = n > 0 && state.background!.every(t => t.subagent);
    const tasks = n === 0 ? 'background work' : agents ? (n === 1 ? '1 agent' : `${n} agents`) : n === 1 ? '1 background task' : `${n} background tasks`;
    const left = `${tasks} still running`;
    return sendGoesLive(state, sendsLive)
      ? { tone: 'idle', text: statusText('Idle', left) }
      : { tone: 'idle', text: statusText('Idle', `${left} · a message waits until ${n > 1 ? 'they end' : 'it ends'}`) };
  }
  if (state.woken) return { tone: 'working', text: statusText('Working', 'background task finished') };
  return { tone: 'working', text: statusText('Working', 'thinking…') };
}

/** The message Retry sends again: the last prompt, when the chat ended on an error. */
export function retryText(state: ChatState): string | null {
  if (state.running || state.items[state.items.length - 1]?.kind !== 'error') return null;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const it = state.items[i];
    if (it.kind === 'user') return it.text;
  }
  return null;
}

/**
 * The message Retry sends again with its images: the ones this browser still
 * holds (a message sent from it in this page). Null when there is nothing to
 * send: no error to retry, or an image-only message whose images it lacks.
 */
export function retryMessage(state: ChatState): { text: string; images: Array<{ mediaType: string; data: string; src: string }> } | null {
  const text = retryText(state);
  if (text == null) return null;
  // A handoff's write turn is the box's own request: sent again as a message it would do nothing (Devin, #2323).
  if (handoffRequestOf(text)) return null;
  const last = [...state.items].reverse().find(it => it.kind === 'user') as Extract<ChatItem, { kind: 'user' }>;
  const images = (last.images ?? []).flatMap(i => {
    const m = i.src ? /^data:([^;,]+);base64,(.+)$/.exec(i.src) : null;
    return m ? [{ mediaType: m[1], data: m[2], src: i.src as string }] : [];
  });
  return text.trim() || images.length ? { text, images } : null;
}

/** Plain words for an API error that passes on its own, or null. */
export function errorHint(text: string): string | null {
  // Devin's own refusal mid-turn when it isn't signed in: from a box whose agent predates the check before a turn
  // (agent chat-runner.js DEVIN_SIGNED_OUT, the same words), or a login that lapsed. The fix, not Devin's `/login`.
  if (/Please log in to use Devin/i.test(text)) return "Devin isn't signed in on this box. Run `devin auth login` in a terminal there, then Retry.";
  if (/\b529\b|overloaded/i.test(text)) return 'The model is overloaded right now. Try again in a minute.';
  if (/\b429\b|rate.?limit/i.test(text)) return 'The model is rate-limited right now. Try again in a minute.';
  return null;
}

const PREVIEW_MAX = 120;

/** The last thing Claude wrote, as one plain line for the sidebar; null before it has written. */
export function lastAssistantText(items: readonly ChatItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'text') continue;
    const line = it.text.split('\n').map(l => l.replace(/^[#>*\-\s`]+/, '').replace(/[*_`]/g, '').trim()).find(Boolean);
    if (line) return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX - 1)}…` : line;
  }
  return null;
}

export type HistoryLoad = 'loading' | 'ok' | 'setup' | 'error';

/**
 * Where an SDK chat is on its way up. The runner is ready once the project
 * is set up, the box answered with the chat's history, and a repo chat's
 * checkout is there (a box that clones in the pane reports setup done before
 * its checkout finishes). Until then the history is asked again, and the
 * setup steps show; they also show while a first message waits to be sent.
 *
 * The first answer is still out on every open and every switch, which is
 * not setup by itself: the steps show then only when something says the
 * chat really is coming up (the project is held for its box or clone, a
 * message waits, or `comingUp`: its box is launching or starting). An
 * existing chat whose history is on its way is `loading`, a placeholder
 * shaped like the transcript, not "Starting Claude". Should the answer
 * turn out to be setup, the steps take over then.
 */
export function sdkReadiness(i: { held: boolean; history: HistoryLoad; checkoutReady: boolean; queued: boolean; comingUp?: boolean }): {
  runnerReady: boolean; pollHistory: boolean; showSteps: boolean; loading: boolean;
} {
  const runnerReady = !i.held && i.history === 'ok' && i.checkoutReady;
  const pollHistory = !i.held && (i.history === 'setup' || (i.history === 'ok' && !i.checkoutReady));
  const showSteps = i.held || i.queued || i.history === 'setup' || (i.history === 'ok' && !i.checkoutReady)
    || (i.history === 'loading' && i.comingUp === true);
  const loading = !showSteps && i.history === 'loading';
  return { runnerReady, pollHistory, showSteps, loading };
}

/**
 * The chat from a history snapshot plus the live events that arrived while
 * it loaded. The snapshot alone would drop those events and, if a turn ended
 * in the meantime, bring back its stale `running`. Replayed on top, they win;
 * an assistant block the snapshot already has is skipped (with the stream of
 * a message it holds, whose deltas would repeat final text), and a turn-start
 * whose prompt is the snapshot's last one marks the turn running without a
 * second bubble.
 */
/**
 * Where the running turn starts in a snapshot with no replay of it, at the
 * latest: everything before is from turns that ended. A turn's prompt is a
 * user line no other turn took in (not `midTurn`), but a message a live
 * turn took in while it only waited is a plain user line too, so the last
 * one cannot be told from a prompt. The finished turns' records can: the
 * running turn's prompt comes after the last finished turn's prompt, and the
 * first turn-starting line after that is at or before it. With no record
 * to go by, 0: leave a card running rather than end one that still runs.
 */
function runningTurnStart(items: readonly ChatItem[], records: ReadonlyArray<TurnRecord>): number {
  const finished = new Set(records.map(r => r.userUuid).filter((u): u is string => typeof u === 'string'));
  let last = -1;
  items.forEach((it, i) => { if (it.kind === 'user' && it.uuid && finished.has(it.uuid)) last = i; });
  if (last < 0) return 0;
  const next = items.findIndex((it, i) => i > last && it.kind === 'user' && !it.midTurn);
  return next < 0 ? last : next;
}

export function mergeHistory(
  snapshot: { entries: unknown[]; sessionId: string | null; running: boolean; turns?: readonly TurnRecord[]; waiting?: unknown; goal?: ChatGoal | null },
  live: readonly unknown[],
): ChatState {
  // A snapshot that names no goal (the stored transcript a box-down reply comes from, or an older box) leaves the
  // goal the entries carry: overwriting it with `undefined` would hide the chip until the box is back (Cursor Bugbot, #2205).
  const fromEntries = { ...fromHistory(snapshot.entries, snapshot.sessionId, null, snapshot.turns ?? []),
    ...(snapshot.goal !== undefined ? { goal: snapshot.goal } : {}) };
  // The last prompt, which a turn-start may be the replay of: a message taken in mid-turn never is.
  const lastUser = [...fromEntries.items].reverse().find(it => it.kind === 'user' && !it.midTurn);
  // An older agent's snapshot holds the running turn too, from its prompt on:
  // only that turn's background calls can still run.
  const cut = snapshot.running ? runningTurnStart(fromEntries.items, snapshot.turns ?? []) : fromEntries.items.length;
  const base = cut > 0 ? { ...fromEntries, items: [...settleBackground(fromEntries.items.slice(0, cut)), ...fromEntries.items.slice(cut)] } : fromEntries;
  // Queued bubbles before the live events: a turn-start among them takes its own.
  let state: ChatState = withWaiting(snapshot.running ? { ...base, running: true, phase: 'thinking' } : base, snapshot.waiting);
  // Assistant blocks the snapshot already holds, by message id and content.
  const sig = (e: AnyEvent) => `${e.message?.id ?? ''}|${JSON.stringify(e.message?.content ?? null)}`;
  const assistants = (snapshot.entries as AnyEvent[]).filter(e => e?.type === 'assistant');
  const seen = new Set(assistants.map(sig));
  // A message the snapshot has: its stream would append to text already final.
  const seenIds = new Set(assistants.map(e => e.message?.id).filter(Boolean));
  let skipStream = false;
  // A turn-start whose text matches an already-answered prompt is a new turn.
  // Its cost must not land on that older bubble.
  let repeatTurn = false;
  for (const ev of live) {
    const e = ev as AnyEvent | null;
    if (e?.type === 'stream_event' && e.event?.type === 'message_start') skipStream = seenIds.has(e.event.message?.id);
    if (e?.type === 'stream_event' && skipStream) continue;
    if (e?.type === 'assistant' && seen.has(sig(e))) continue;
    const startKey = e?.type === 'turn-start' && e.compact !== true ? messageKey(splitSender(typeof e.text === 'string' ? e.text : '').text, refImages(e.images)) : null;
    if (startKey != null && lastUser?.kind === 'user' && startKey === messageKey(lastUser.text, lastUser.images)) {
      // The prompt still unanswered in the snapshot is this turn's, so its replay is too; an answered one may be a repeat ("yes"), whose replay is its only bubble.
      const unanswered = base.items[base.items.length - 1] === lastUser;
      repeatTurn = !unanswered;
      state = {
        ...state, running: true, phase: 'thinking', activeTool: null, lastResult: null, liveTurn: e?.live === true, turnHeadings: e?.headings === true, compacting: false, compactionActive: false,
        // Only the unanswered prompt is this turn. Pointing a repeat at it would replace that reply's cost.
        turnUserKey: unanswered ? lastUser.key : null,
        replaySkip: unanswered ? startKey : null,
      };
      continue;
    }
    // The replay of a repeated prompt is the new turn's bubble. Pin the cost there, not on the older one.
    if (repeatTurn && e?.type === 'user' && e.isReplay === true && state.turnUserKey == null) {
      const before = state.items.filter(it => it.kind === 'user').length;
      state = applyEvent(state, ev);
      const users = state.items.filter(it => it.kind === 'user');
      if (users.length > before) state = { ...state, turnUserKey: users[users.length - 1].key };
      continue;
    }
    if (e?.type === 'turn-end' && !state.turnUserKey && lastUser?.kind === 'user' && !repeatTurn) {
      if (!(lastUser.key in state.costs)) {
        state = { ...state, turnUserKey: lastUser.key };
      } else {
        // The snapshot already priced this prompt. Settle the turn without writing over that footnote.
        state = applyEvent({ ...state, lastResult: null }, { ...e, costUsd: null, durationMs: null });
        continue;
      }
    }
    state = applyEvent(state, ev);
  }
  // Nothing runs on the box, so nothing will say a background call ended, or answer a card.
  return state.running ? state : { ...state, items: settleApprovals(settleBackground(state.items)) };
}

export type ContextAction = 'clear' | 'compact' | 'resume';

export interface ActionState { enabled: boolean; reason: string | null }

/**
 * What the context popover's actions say now (agent chat-context-v1): hidden
 * (null), or Clear and Compact each enabled or disabled with why (null when
 * this chat can never do it: hidden, not disabled), and whether Resume
 * previous context is on offer (it is hidden otherwise). `offered` is the history's
 * contextActions (backend services/chatRunner.ts chatContextActions):
 * `update` is a box whose runner predates chat-context-v1. `refusals` is what
 * this chat can never do (chatContextRefusals: another engine or backend).
 * Resume is there from a clear until the first message after it: once that
 * turn has started a new session, the two would have to be merged. Compact
 * has no threshold: with a session and Claude idle it is always allowed (the
 * person's call), so it is disabled only where it cannot run at all.
 */
export function contextActions(i: {
  offered: 'ready' | 'update' | null | undefined;
  agentName?: string;
  refusals?: Partial<Record<ContextAction, string>>;
  runnerReady: boolean;
  running: boolean;
  held: boolean;
  sessionId: string | null;
  items: readonly ChatItem[];
}): { clear: ActionState | null; compact: ActionState | null; resume: boolean } | null {
  if (!i.offered) return null;
  const off = (reason: string): ActionState => ({ enabled: false, reason });
  if (i.offered === 'update') {
    const why = off("This box's agent needs an update before it can do this.");
    return { clear: why, compact: why, resume: false };
  }
  const name = i.agentName ?? 'Claude';
  const busy = !i.runnerReady ? `${name} is still starting.`
    : i.running ? `Wait for ${name} to finish, or stop it, first.`
    : i.held ? `${name} is open in Lab. Return it to this chat first.`
    : null;
  let lastDivider = -1;
  i.items.forEach((it, k) => { if (it.kind === 'divider') lastDivider = k; });
  const divider = lastDivider >= 0 ? i.items[lastDivider] as Extract<ChatItem, { kind: 'divider' }> : null;
  const sinceDivider = i.items.slice(lastDivider + 1);
  const resume = !busy && !i.sessionId && !i.refusals?.resume && divider?.variant === 'cleared' && !divider.undone && !sinceDivider.some(it => it.kind === 'user');
  // What this chat can never do (another engine or backend) is hidden (null), not disabled.
  const clear: ActionState | null = i.refusals?.clear ? null
    : busy ? off(busy)
    : !i.sessionId ? off(divider?.variant === 'cleared' && !divider.undone ? 'Context is already clear.' : 'Nothing to clear yet.')
    : { enabled: true, reason: null };
  const compact: ActionState | null = i.refusals?.compact ? null
    : busy ? off(busy)
    : !i.sessionId ? off('Nothing to compact yet.')
    : { enabled: true, reason: null };
  return { clear, compact, resume };
}
