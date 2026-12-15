// What an SDK chat's history answer draws above and in its composer: the
// trust note, the model and effort in the picker, the attach button. Each
// arrives with GET …/chat, so drawn from the answer alone they pop in when
// it lands and push the composer. Kept per chat for this page load, a switch
// back draws them at once and the answer only corrects them; a chat opened
// the first time reserves their space while it loads instead.
import type { ChatTrust } from '../services/api';
import { chatModelFromWire, type VercelHarness, isChatEffort, type ChatModelId } from './composer';

export interface ComposerChrome {
  trust: ChatTrust | null;
  canTrust: boolean;
  imageInput: boolean;
  /** A GPT pick here would take images too: the box's runner hands them to Codex (chat-codex-images-v1). */
  codexImageInput: boolean;
  /** An ask thread's chat may switch to Codex's GPT models: its box, its access and the flags let it (backend askCodexTurnRefusal). */
  askCodex: boolean;
  askVercel: boolean;
  automationVercel: boolean;
  /** The attach button takes PDFs too (an agent with chat-pdfs-v1). */
  pdfInput: boolean;
  effortInput: boolean;
  /** The model the history said the chat runs on. */
  model: ChatModelId | null;
  /** A review chat's No prompts, offered to its owner; null where it isn't offered. */
  reviewBypass: { on: boolean } | null;
  /** This viewer's turns in a review chat run the review tier or No prompts, never read-only. */
  reviewApprovals: boolean;
  /** This viewer's turns can run the review tier here at all (the flag on, the owner): reviewApprovalsNow's gate. */
  reviewApprovalsOn: boolean;
  /** An ask thread's kept effort (termag ask --effort): what its asks run at; null for none. */
  keptEffort: string | null;
}

export const noChrome: ComposerChrome = { trust: null, canTrust: false, imageInput: false, codexImageInput: false, askCodex: false, askVercel: false, automationVercel: false, pdfInput: false, effortInput: false, model: null, reviewBypass: null, reviewApprovals: false, reviewApprovalsOn: false, keptEffort: null };

const byChat = new Map<string, ComposerChrome>();

/** The composer's part of a history answer (`model` as useChatModel reads it: absent is Sonnet). */
export function chromeFromHistory(h: { trust?: ChatTrust | null; canTrust?: boolean; imageInput?: boolean; codexImageInput?: boolean; askCodex?: boolean; askVercel?: boolean; automationVercel?: boolean; pdfInput?: boolean; effortInput?: boolean; model?: unknown; backend?: unknown; reviewBypass?: { on?: unknown } | null; reviewApprovals?: unknown; reviewApprovalsOn?: unknown; keptEffort?: unknown }, vercelHarness?: VercelHarness): ComposerChrome {
  return {
    trust: h.trust ?? null,
    canTrust: Boolean(h.canTrust),
    imageInput: h.imageInput === true,
    codexImageInput: h.codexImageInput === true,
    askCodex: h.askCodex === true,
    askVercel: h.askVercel === true,
    automationVercel: h.automationVercel === true,
    pdfInput: h.imageInput === true && h.pdfInput === true,
    effortInput: h.effortInput === true,
    model: chatModelFromWire(h.model, h.backend, vercelHarness) ?? 'sonnet',
    reviewBypass: h.reviewBypass && typeof h.reviewBypass.on === 'boolean' ? { on: h.reviewBypass.on } : null,
    reviewApprovals: h.reviewApprovals === true,
    reviewApprovalsOn: h.reviewApprovalsOn === true,
    keptEffort: isChatEffort(h.keptEffort) && h.keptEffort !== 'default' ? h.keptEffort : null,
  };
}

/**
 * Whether the composer shows the trust note ("… can't run commands or edit files in this session until the repository
 * is trusted"): an untrusted chat, or its reserved line while a first open loads. Not where this viewer's turns run
 * a review chat's review tier or No prompts, which run commands (after asking, or not at all asking): the note
 * would say the opposite of what happens.
 */
/**
 * The tier the trust note follows for this viewer: the owner's latest live turn-start once one has said (sdkChat
 * `reviewTier`, set only by the owner's turns), else what history last said (`reviewApprovals`). The live word wins
 * either way, so an owner's read-only turn after a review-tier history brings the note back (Bugbot, #1927). A
 * sharee's own turns stay read-only, whatever the owner's ran: for them, only history (which tells them nothing).
 */
export function reviewApprovalsNow(history: boolean, live: boolean | undefined, owner: boolean, on = true): boolean {
  // The flag off (or not the owner's turns): nothing runs the tier, whatever a turn this tab saw said (Bugbot, #1927).
  if (!on) return false;
  return owner && typeof live === 'boolean' ? live : history;
}

export function showsTrustNote(i: { reserve: boolean; noReserve?: boolean; trust: ChatTrust | null; reviewApprovals: boolean }): boolean {
  // A session kept read-only on its own (sessionReadOnly) never runs the review tier (backend sendsApprovals), so its
  // note, and its own way to lift the ceiling, always show (Bugbot, #1927).
  if (i.reviewApprovals && !i.trust?.sessionReadOnly) return false;
  return (i.reserve && !i.noReserve) || Boolean(i.trust && !i.trust.trusted);
}

/** How much a trust allows: 0 untrusted, 1 the project trusted (a session's own Read only still holds), 2 the session trusted. */
export function trustRank(t: ChatTrust | null): number {
  if (!t) return 0;
  if (t.trusted) return 2;
  return t.projectTrusted === true ? 1 : 0;
}

/**
 * The trust to draw after this view granted one (chat/useSdkChat.ts `grantedTrust`): the grant, unless the reply
 * allows more. A history reply can be one the box read before it took the grant, and must not put the note back;
 * a reply read after another tab lifted the session's Read only is fresher and wins. A reply that says less than
 * the grant is the stale one, so the grant stands (Devin, #2205).
 */
export function keepGrantedTrust(reply: ChatTrust | null, granted: ChatTrust | null): ChatTrust | null {
  if (!granted) return reply;
  return trustRank(reply) > trustRank(granted) ? reply : granted;
}

export function rememberChrome(chatId: string, chrome: ComposerChrome): void {
  byChat.set(chatId, chrome);
}

/** Updates what is kept for a chat already kept (say, trusted from this view). */
export function updateRememberedChrome(chatId: string, patch: Partial<ComposerChrome>): void {
  const prev = byChat.get(chatId);
  if (prev) byChat.set(chatId, { ...prev, ...patch });
}

export function rememberedChrome(chatId: string): ComposerChrome | null {
  return byChat.get(chatId) ?? null;
}

/** For tests: forget every chat. */
export function forgetChrome(): void {
  byChat.clear();
}

/**
 * What the composer draws before and after a history answer: the answer's
 * once there is one, else what this page kept for the chat. `reserve` is a
 * first open's load (nothing kept): the trust note's line and the attach
 * button hold their space, empty, so the answer fills them in place.
 */
export function composerChrome(i: { live: ComposerChrome | null; remembered: ComposerChrome | null; loading: boolean }): { chrome: ComposerChrome; reserve: boolean } {
  const chrome = i.live ?? i.remembered ?? noChrome;
  return { chrome, reserve: i.loading && !i.live && !i.remembered };
}
