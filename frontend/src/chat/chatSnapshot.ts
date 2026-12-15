// The transcript this tab last showed for a chat, kept so a switch back draws
// it at once and the load that follows only revalidates it (stale-while-
// revalidate). ChatRoute keys the view by chat, so a switch remounts it: what
// it kept here is the difference between that and an empty chat.
//
// This is the one browser cache of a chat's transcript: change B (#1969)
// removes the history cache it added rather than keeping it beside this one,
// so what a revalidation may answer from is decided here and nowhere else.
//
// Outlives the view for the same reason the composer's chrome does
// (composerChrome.ts) and the usage ring's numbers do (useSdkChat's
// rememberUsage): it is per tab, per page load, and bounded, so opening many
// chats does not keep every one of them in memory.
import type { ChatContinuation, ChatHistory, ChatTrust } from '../services/api';
import type { ChatState } from './sdkChat';

/**
 * What the history reply said about the chat besides its transcript: the
 * composer's capabilities, the context actions, trust, the model, whether the
 * transcript is stored, a continuation. A restored chat shows these before the
 * box answers again (`useSdkChat`'s reset effect), and a 304 then certifies
 * them: the orchestrator's half of the ETag is a digest of exactly these parts
 * (backend services/chatHistoryVersion.ts), and the box's half covers the
 * state the rest are read from.
 */
export interface ChatSnapshotAside {
  sendsLive?: boolean;
  /** Multiplayer chat: whether this viewer answers the approvals or watches them. */
  approvalsYou?: 'answer' | 'watch';
  codexSteer?: boolean;
  contextActions?: 'ready' | 'update';
  contextRefusals?: Partial<Record<'clear' | 'compact' | 'resume', string>>;
  /** Hand off… is offered, part of the orchestrator's half, and how. */
  handoff?: 'ready' | 'update';
  handoffModes?: Array<'clear' | 'restart'>;
  continues?: { workstream: string; title: string | null };
  continuedIn?: { workstream: string; title: string | null };
  handoffFrom?: { id: string; at: string; body?: string; failed?: true; from: { workstream: string; workstreamId?: string } };
  handedOff?: { id: string; at: string; to: { workstream: string; workstreamId?: string } };
  imageInput?: boolean;
  /** A GPT pick here would take images too (the box's runner hands them to Codex). */
  codexImageInput?: boolean;
  /** An ask's chat may run its next turn on Codex's GPT models (backend askCodexTurnRefusal): its menu offers them. */
  askCodex?: boolean;
  askVercel?: boolean;
  automationVercel?: boolean;
  pdfInput?: boolean;
  effortInput?: boolean;
  fileInput?: boolean;
  fileRefusal?: string;
  /** The pane's Claude is live and holds the session (chat/terminalHold.ts). */
  terminalHolds?: boolean;
  stored?: boolean;
  continuation?: ChatContinuation;
  model?: string;
  backend?: 'fireworks' | 'vercel' | 'codex';
  modelDefaulted?: true;
  trust?: ChatTrust;
  canTrust?: boolean;
  /** A review chat's No prompts switch, part of the orchestrator's half. */
  reviewBypass?: { on: boolean };
  /** The owner's last turn ran the review tier or No prompts, as the box said (the box's half): no trust note. */
  reviewApprovals?: true;
  /** The tier can run here at all (the orchestrator's half). */
  reviewApprovalsOn?: true;
  /** An ask thread's kept effort (termag ask --effort), for the composer's note; absent for none. */
  keptEffort?: string;
}

/** The aside of a history reply: everything it said besides its transcript. */
export function asideFromHistory(h: ChatHistory): ChatSnapshotAside {
  return {
    sendsLive: h.sendsLive,
    ...(h.approvalsYou ? { approvalsYou: h.approvalsYou } : {}),
    codexSteer: h.codexSteer,
    contextActions: h.contextActions,
    contextRefusals: h.contextRefusals,
    ...(h.handoff ? { handoff: h.handoff } : {}),
    ...(h.handoffModes ? { handoffModes: h.handoffModes } : {}),
    ...(h.continues ? { continues: h.continues } : {}),
    ...(h.continuedIn ? { continuedIn: h.continuedIn } : {}),
    ...(h.handoffFrom ? { handoffFrom: h.handoffFrom } : {}),
    ...(h.handedOff ? { handedOff: h.handedOff } : {}),
    imageInput: h.imageInput,
    codexImageInput: h.codexImageInput,
    askCodex: h.askCodex,
    askVercel: h.askVercel,
    automationVercel: h.automationVercel,
    pdfInput: h.pdfInput,
    effortInput: h.effortInput,
    fileInput: h.fileInput,
    fileRefusal: h.fileRefusal,
    terminalHolds: h.terminalHolds,
    stored: h.stored,
    continuation: h.continuation,
    model: h.model,
    backend: h.backend,
    ...(h.modelDefaulted === true && { modelDefaulted: true as const }),
    trust: h.trust,
    canTrust: h.canTrust,
    reviewBypass: h.reviewBypass,
    ...(h.reviewApprovals === true && { reviewApprovals: true as const }),
    ...(h.reviewApprovalsOn === true && { reviewApprovalsOn: true as const }),
    ...(h.keptEffort ? { keptEffort: h.keptEffort } : {}),
  };
}

/**
 * Where the transcript's history still has more to load (chatApi.earlier):
 * the reply's own entries, and the pages already loaded in front of them. A
 * 304 has no entries to page from, so a restored chat keeps these with the
 * transcript, or "Load earlier" would be gone until a whole reply arrived.
 */
export interface ChatSnapshotPages {
  /** The last reply's entries (`useSdkChat`'s snapshotEntries), oldest first. */
  entries: unknown[];
  /** The pages loaded in front of them, as `older` held them. */
  older: { before: string; entries: unknown[]; done: boolean; cursor?: string } | null;
  /** Whether the box has more before them. */
  more: boolean;
  /** Paging gave up (a page that can't load): `more` is false with the chat's start still missing. */
  stopped?: true;
  /** What those pages weighed, for the kept transcript's byte bound. */
  earlierBytes: number;
}

export interface ChatSnapshot {
  /** The folded transcript, as the chat last stood. */
  chat: ChatState;
  /** The last history's checkoutReady, so a restored chat shows no setup steps and its composer stays usable. */
  checkoutReady: boolean;
  /** Whether the stop button stops the turn (not just the whole session). */
  stopsTurn: boolean;
  /** The box's tool-group heading answers the history carried (toolGroupHeadings.ts). */
  headings: unknown;
  /**
   * The ETag of the reply this transcript is, for revalidating a switch back
   * with `If-None-Match` (change B, #1969). It belongs to `chat` and nothing
   * else: an entry whose transcript moved on without a newer reply (a live
   * frame, a queued line) carries no `etag`, so the next open loads whole.
   * The box half of the ETag covers the agent's reply schema
   * (`HISTORY_VERSION_SCHEMA`), so a box that changed what it answers with
   * cannot match an old one, and a box without `chat-history-version-v1`
   * answers no ETag at all, which is why nothing here checks the box.
   */
  etag?: string;
  /** What the reply said besides its transcript, which a 304 then certifies (ChatSnapshotAside). */
  aside?: ChatSnapshotAside;
  /** Where the history can still page in front of this transcript (ChatSnapshotPages). */
  pages?: ChatSnapshotPages;
}

/** How many chats' transcripts this tab keeps; opening another one forgets the oldest. */
export const SNAPSHOT_CHATS = 10;

/**
 * How much the kept transcripts together may weigh, estimated from the
 * history replies they were folded from (see `rememberSnapshot`'s `bytes`).
 * A reply is 2.1 MB median, 3.6 MB p90, 7.3 MB p99 and 18.6 MB at its worst
 * as JSON, and a transcript that paged earlier history in folded several
 * replies, so ten of them with no bound would be well over 100 MB in the
 * tail. 32 MiB is about fifteen ordinary chats, eight at p90 and four at
 * p99. One chat is always kept, even one over the bound on its own: a tab
 * that opened just that chat still switches back to it at once.
 */
export const SNAPSHOT_BYTES = 32 * 1024 * 1024;

interface Kept {
  snap: ChatSnapshot;
  bytes: number;
}

// Insertion order is least to most recently looked at: a read re-inserts.
const byChat = new Map<string, Kept>();

/**
 * A transcript's weight when the caller has no reply size to give: the JSON
 * of the folded chat, which is the same order as the reply it came from.
 */
function foldedBytes(snapshot: ChatSnapshot): number {
  try { return JSON.stringify(snapshot.chat).length; } catch { return 0; }
}

/**
 * Keep `snapshot` as chatId's transcript, forgetting the oldest past
 * SNAPSHOT_CHATS or SNAPSHOT_BYTES.
 *
 * `bytes` is the size of the history reply (or replies: the earlier pages the
 * view merged in) this transcript was folded from, counted by the caller as
 * each arrived. It is what bounds memory, because a folded transcript keeps the
 * same item objects the reply carried; without one — a test, or an older
 * reply the box gave no size for — the folded chat is measured instead.
 */
export function rememberSnapshot(chatId: string, snapshot: ChatSnapshot, bytes?: number): void {
  const weight = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : foldedBytes(snapshot);
  byChat.delete(chatId);
  byChat.set(chatId, { snap: snapshot, bytes: weight });
  let total = 0;
  for (const kept of byChat.values()) total += kept.bytes;
  while (byChat.size > 1 && (byChat.size > SNAPSHOT_CHATS || total > SNAPSHOT_BYTES)) {
    const oldest = byChat.keys().next().value as string;
    total -= byChat.get(oldest)!.bytes;
    byChat.delete(oldest);
  }
}

/** The transcript kept for chatId, marked the most recently used; null when this tab has none. */
export function rememberedSnapshot(chatId: string): ChatSnapshot | null {
  const found = byChat.get(chatId);
  if (!found) return null;
  byChat.delete(chatId);
  byChat.set(chatId, found);
  return found.snap;
}

/** Forget every kept transcript (tests). */
export function forgetSnapshots(): void {
  byChat.clear();
}
