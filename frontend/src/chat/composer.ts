// The simple UI's new-chat composer: which repository and which model a
// start carries. The tiers are the ones termag's gateway and Claude Code
// both accept (backend services/claudeChatModel.ts).
// There is no Auto: it was never a router termag owns, only an omitted
// `--model` flag. A start with no chosen tier runs on Sonnet.
// A viewer with Fireworks on also gets their fireworks-models, and
// one with chat-codex-enabled Codex's GPT models.
import type { ModelChoice, VercelModelDetails } from '../services/api';
import { createBody, repoKey, type RepoCatalog, type RepoPick } from '../utils/repoPick';

export const CHAT_MODELS = [
  { id: 'opus', label: 'Opus 5.5' },
  { id: 'sonnet', label: 'Sonnet 5.5' },
  { id: 'haiku', label: 'Haiku 4.5' },
] as const;

type ClaudeTier = (typeof CHAT_MODELS)[number]['id'];

/**
 * A Claude tier, `fireworks:<model id>` for one of the viewer's Fireworks models, or `codex:<model id>` for one of
 * Codex's Bedrock or Vercel models.
 */
export type ChatModelId = string;

const FIREWORKS = 'fireworks:';
const VERCEL = 'vercel:';
export type VercelHarness = 'claude' | 'codex';
const VERCEL_ID = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const FIREWORKS_ID = /^(?:accounts\/[a-z0-9-]+\/(?:models|routers)\/[A-Za-z0-9._-]+|auto)$/;
const CODEX = 'codex:';
const SELFHOST = 'selfhost:';
export const SELFHOST_CHAT_PROVIDER = 'pi-chat';
const SELFHOST_MODEL = `${SELFHOST}glm-5.3-flash`;
/** The provider a chat on Codex runs as (backend services/codexChatModel.ts). */
export const CODEX_CHAT_PROVIDER = 'codex-chat';
/** A GPT model's short id (`gpt-6.2-sol`); the backend sends the box its Bedrock profile (services/codexChatModel.ts). */
const CODEX_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** A pick of one of Codex's Bedrock or Vercel models. */
export function isCodexModel(id: ChatModelId | null | undefined): boolean {
  if (typeof id !== 'string' || !id.startsWith(CODEX)) return false;
  const model = id.slice(CODEX.length);
  return CODEX_ID.test(model) || VERCEL_ID.test(model);
}

export function isSelfhostModel(id: ChatModelId | null | undefined): boolean {
  return id === SELFHOST_MODEL;
}

export function isVercelCodexModel(id: ChatModelId | null): boolean {
  return !!id?.startsWith(CODEX) && VERCEL_ID.test(id.slice(CODEX.length));
}

export function isVercelModel(id: ChatModelId | null): boolean {
  return isVercelCodexModel(id) || (!!id?.startsWith(VERCEL) && VERCEL_ID.test(id.slice(VERCEL.length)));
}

/**
 * A pending Codex, Gateway or Self-hosted pick the picker can no longer use: one to drop. All come from a remote
 * catalog the server only lists while the viewer may run them (chat-codex-enabled, Gateway access, Self-hosted
 * access), so a pick saved before that access went away would otherwise be restored by parseChatModelId and refused
 * on its next send.
 */
export function staleCodexPick(pick: ChatModelId | null, options: readonly ChatModelOption[]): boolean {
  if (!isCodexModel(pick) && !isVercelModel(pick) && !isSelfhostModel(pick)) return false;
  return !options.some(o => o.id === pick && !o.vercelDetails?.unavailableReason);
}

function isClaudeTier(id: string): id is ClaudeTier {
  return CHAT_MODELS.some(m => m.id === id);
}

export function isChatModel(id: string): boolean {
  return isClaudeTier(id) || (id.startsWith(FIREWORKS) && FIREWORKS_ID.test(id.slice(FIREWORKS.length))) || (id.startsWith(VERCEL) && VERCEL_ID.test(id.slice(VERCEL.length))) || isCodexModel(id) || isSelfhostModel(id);
}

/** Restore a saved pick, including the old prefix used by Claude Code on Vercel. */
export function parseChatModelId(value: unknown, vercelHarness: VercelHarness = 'codex'): ChatModelId | null {
  if (typeof value !== 'string') return null;
  if (value.startsWith(VERCEL) || isVercelCodexModel(value)) {
    return chatModelFromWire(value.slice(value.indexOf(':') + 1), 'vercel', vercelHarness);
  }
  // Anything else is a current id (Self-hosted's included): the same test the picker uses.
  return isChatModel(value) ? value : null;
}

/**
 * What a send carries for the model (backend routes/chat.ts): a tier, a Fireworks model with its backend, or a GPT
 * model with `backend: 'codex'`, which puts the chat on Codex (and a tier or Fireworks pick takes it back).
 * `vercel:` is a Gateway pick on Claude Code for asks and automations.
 */
export function chatModelWire(id: ChatModelId): { model: string; backend?: 'fireworks' | 'vercel' | 'codex' | 'selfhost' } {
  if (id.startsWith(FIREWORKS)) return { model: id.slice(FIREWORKS.length), backend: 'fireworks' };
  if (id.startsWith(VERCEL)) return { model: id.slice(VERCEL.length), backend: 'vercel' };
  if (id.startsWith(CODEX)) return { model: id.slice(CODEX.length), backend: 'codex' };
  if (isSelfhostModel(id)) return { model: id.slice(SELFHOST.length), backend: 'selfhost' };
  return { model: id };
}

/** The model runs on Claude's own backend (PDFs go to Claude only, backend services/chatImages.ts). */
export function chatModelTakesPdfs(id: ChatModelId | null): boolean {
  return !chatModelWire(id ?? '').backend;
}

/** Text files and references to uploaded files go in the message text. */
export function chatModelTakesFiles(id: ChatModelId | null): boolean {
  return !isSelfhostModel(id);
}

/** Why a draft's attachments can't go to this model, including native PDFs held before a model switch. */
export function chatAttachmentsRefusal(id: ChatModelId | null, held: { images: readonly { mediaType: string }[]; files?: readonly unknown[]; boxFiles?: readonly unknown[] }, options: readonly ChatModelOption[] = []): string | null {
  if (isSelfhostModel(id) && (held.images.length || held.files?.length || held.boxFiles?.length)) return 'Self-hosted chat accepts text messages. Remove the attachments.';
  if (held.images.some(i => i.mediaType === 'application/pdf') && !chatModelTakesPdfs(id)) return 'Remove the PDFs or choose a Claude model.';
  if (held.images.length && !chatModelTakesImages(id, options)) {
    return 'This model only accepts text. Remove the images or choose a model with image support.';
  }
  return null;
}

/** A Fireworks chat whose model the history could not say: no option, so any pick switches it. */
export const FIREWORKS_UNKNOWN: ChatModelId = FIREWORKS;

/** A history's `model` and `backend` as a ChatModelId; null for one this page cannot show. */
export function chatModelFromWire(model: unknown, backend?: unknown, vercelHarness: VercelHarness = 'codex'): ChatModelId | null {
  if (backend === 'selfhost') return SELFHOST_MODEL;
  if (backend === 'vercel') {
    const id = typeof model === 'string' ? model.replace(/^claude-code\//, '').replace(/\[1m\]$/, '') : '';
    return VERCEL_ID.test(id) ? (vercelHarness === 'claude' ? VERCEL : CODEX) + id : null;
  }
  if (backend === 'fireworks') return typeof model === 'string' && FIREWORKS_ID.test(model) ? FIREWORKS + model : FIREWORKS_UNKNOWN;
  // A Codex chat's history always names its model (Codex's default when none is stored).
  if (backend === 'codex') return typeof model === 'string' && isCodexModel(CODEX + model) ? CODEX + model : null;
  return typeof model === 'string' && isClaudeTier(model) ? model : null;
}

export interface ChatModelOption {
  id: ChatModelId;
  label: string;
  /** Fireworks' models, under their own heading. */
  fireworks?: boolean;
  vercel?: boolean;
  vercelDetails?: VercelModelDetails;
  context?: number;
  /** Models run by Codex. */
  codex?: boolean;
  selfhost?: boolean;
  imageInput?: boolean;
  /** The efforts the model takes, where they differ by model (Codex's); absent, all of them. */
  efforts?: readonly string[];
  /** Fireworks Nexus Auto: Fireworks picks the model for the turn. */
  kind?: 'auto';
  description?: string;
}

/** Claude's tiers, then the viewer's Fireworks models, then Codex's GPT models. */
export function chatModelOptions(fireworks: ModelChoice[], codex: ModelChoice[] = [], vercel: ModelChoice[] = [], vercelHarness: VercelHarness = 'codex', selfhost: ModelChoice[] = []): ChatModelOption[] {
  return [
    ...CHAT_MODELS.map(m => ({ id: m.id, label: m.label })),
    ...fireworks.map(m => ({
      id: FIREWORKS + m.id,
      label: m.label,
      fireworks: true,
      ...(m.imageInput === false && { imageInput: false }),
      ...(m.kind ? { kind: m.kind } : {}),
      ...(m.description ? { description: m.description } : {}),
    })),
    ...codex.map(m => ({ id: CODEX + m.id, label: m.label, codex: true, ...(m.imageInput === false && { imageInput: false }), ...(m.efforts ? { efforts: m.efforts } : {}) })),
    ...selfhost.map(m => ({ id: SELFHOST + m.id, label: m.label, selfhost: true, context: m.context, imageInput: m.imageInput })),
    ...vercel.map(m => ({
      id: (vercelHarness === 'claude' ? VERCEL : CODEX) + m.id, label: m.label,
      codex: vercelHarness === 'codex', vercel: true,
      context: m.context, vercelDetails: m.vercel, efforts: m.efforts, imageInput: m.imageInput,
    })),
  ];
}

/**
 * Whether the model takes images. The backend's catalog says so (`imageInput`, absent on every model that does). A
 * Self-hosted row is GLM, which takes none, even from a catalog that omits the flag (an older one, a restored pick).
 */
export function chatModelTakesImages(id: ChatModelId | null, options: readonly ChatModelOption[]): boolean {
  const option = options.find(o => o.id === id);
  if (option?.imageInput === true) return true;
  if (option?.imageInput === false) return false;
  return !option?.selfhost && !isSelfhostModel(id);
}

/**
 * A menu's options, with the chat's own GPT model kept from the full catalog where the menu offers Codex's models no
 * more (an ask's chat its box, access or flags can't switch to Codex): the pill names it as a chat's does, "GPT-6.2 Sol",
 * not its id, and the menu shows the row it is on, while no other GPT model is offered.
 */
export function withOwnCodexModel(options: ChatModelOption[], catalog: readonly ChatModelOption[], own: ChatModelId | null): ChatModelOption[] {
  if (!isCodexModel(own) || options.some(o => o.id === own)) return options;
  const known = catalog.find(o => o.id === own);
  return known ? [...options, known] : options;
}

/**
 * A menu's options, with the chat's own Self-hosted model kept where the backend no longer offers it (its gateway
 * settings went away): the menu shows the row the chat is on instead of dropping GLM from the picker.
 */
export function withOwnSelfhostModel(options: ChatModelOption[], own: ChatModelId | null): ChatModelOption[] {
  if (own === null || !isSelfhostModel(own) || options.some(o => o.id === own)) return options;
  return [...options, { id: own, label: 'GLM 5.3 Flash', selfhost: true, imageInput: false }];
}

/**
 * Claude Code's effort levels (`--effort`), offered beside the model where the
 * chat takes one (backend services/chatEffort.ts). Default sends nothing, so the
 * turn runs at what Claude Code picks for the model.
 */
export const CHAT_EFFORTS = [
  { id: 'default', label: 'Default', hint: "The model's own default" },
  { id: 'low', label: 'Low', hint: 'Quickest, for small asks' },
  { id: 'medium', label: 'Medium', hint: 'Quick, with some thought' },
  { id: 'high', label: 'High', hint: 'Thinks it through' },
  { id: 'xhigh', label: 'Extra high', hint: 'Thinks longer, for hard problems' },
  { id: 'max', label: 'Max', hint: 'Deepest thinking, slowest' },
] as const;

/** The slider's stops, low to max. Default is not an intensity: it has its own control. */
export const EFFORT_LEVELS = CHAT_EFFORTS.filter((e): e is Exclude<(typeof CHAT_EFFORTS)[number], { id: 'default' }> => e.id !== 'default');

export type ChatEffortId = (typeof CHAT_EFFORTS)[number]['id'];
/** What a send carries as `effort`: a level the CLI takes. Default is no value. */
export type ChatEffortWire = Exclude<ChatEffortId, 'default'>;

export function isChatEffort(id: unknown): id is ChatEffortId {
  return typeof id === 'string' && CHAT_EFFORTS.some(e => e.id === id);
}

export function chatEffortWire(id: ChatEffortId): ChatEffortWire | null {
  return id === 'default' ? null : id;
}

export function chatEffortLabel(id: ChatEffortId): string {
  return CHAT_EFFORTS.find(e => e.id === id)?.label ?? 'Default';
}

/** Fireworks' models run at their own effort: the picker offers none for them. Codex's GPT models take the chat's. */
export function chatModelTakesEffort(id: ChatModelId | null): boolean {
  return id == null || (!id.startsWith(FIREWORKS) && !isSelfhostModel(id));
}

/**
 * The effort levels a model takes: all of them, but for a GPT model the ones Codex's Bedrock catalog offers it. The backend drops any other (services/codexChatModel.ts codexEffortFor).
 */
export function chatModelEffortLevels(id: ChatModelId | null, options: ChatModelOption[] = []): typeof EFFORT_LEVELS {
  const takes = options.find(o => o.id === id)?.efforts;
  return takes ? EFFORT_LEVELS.filter(l => takes.includes(l.id)) : EFFORT_LEVELS;
}

/** The effort a model runs at for a pick: the pick, or Default where the model doesn't take it. */
export function chatEffortFor(id: ChatModelId | null, effort: ChatEffortId, options: ChatModelOption[] = []): ChatEffortId {
  return effort === 'default' || chatModelEffortLevels(id, options).some(l => l.id === effort) ? effort : 'default';
}

export function chatModelLabel(id: ChatModelId, options: ChatModelOption[] = []): string {
  const known = options.find(o => o.id === id) ?? CHAT_MODELS.find(m => m.id === id);
  if (known) return known.label;
  if (id === FIREWORKS_UNKNOWN) return 'Fireworks';
  if (id.startsWith(CODEX)) return id.slice(CODEX.length);
  if (isSelfhostModel(id)) return 'GLM 5.3 Flash';
  if (id.startsWith(VERCEL)) return id.slice(VERCEL.length) || 'Vercel AI Gateway';
  return id.startsWith(FIREWORKS) ? id.split('/').pop() ?? id : 'Sonnet 5.5';
}

/**
 * A model's name without its version, for the placeholder (the picker keeps
 * the full label): the words before the first one with a digit, "Kimi K3" →
 * "Kimi", "DeepSeek V4.1 Flash" → "DeepSeek"; a version fused to the name
 * comes off it, "Qwen3 Coder" → "Qwen".
 */
export function modelFamily(label: string): string {
  const words = label.trim().split(/[\s_-]+/).filter(Boolean);
  const versioned = words.findIndex(w => /\d/.test(w));
  if (versioned !== 0) return (versioned < 0 ? words : words.slice(0, versioned)).join(' ') || label;
  return words[0].replace(/\d[\d.]*[a-z]*$/i, '') || label;
}

/**
 * Who the composer's placeholder addresses: Claude on its tiers, Codex on a GPT
 * model, a Fireworks model by its name without the version. Null while the chat's model is
 * unknown, so a Kimi chat never reads "Message Claude…" before its history
 * reports.
 */
export function chatAgentName(id: ChatModelId | null, options: ChatModelOption[] = []): string | null {
  if (id == null || id === FIREWORKS_UNKNOWN) return null;
  if (isCodexModel(id)) return 'Codex';
  return isClaudeTier(id) ? 'Claude' : modelFamily(chatModelLabel(id, options));
}

/**
 * Who a notice about the chat's turns names (ReadOnlyTurnNotice.tsx): the placeholder's
 * chatAgentName when the model is known, "Fireworks" for a Fireworks chat whose model the
 * history could not say, else the engine's agent. Only Claude Code runs another backend's
 * models, so every other engine keeps its own name — and a Kimi chat's read-only turn never
 * reads "Claude can only read…".
 */
export function chatNoticeAgentName(id: ChatModelId | null, options: ChatModelOption[], engine: { name: string; claudeCode: boolean }): string {
  if (!engine.claudeCode) return engine.name;
  return chatAgentName(id, options) ?? (id === FIREWORKS_UNKNOWN ? chatModelLabel(id, options) : engine.name);
}

/** The tier a create carries as claudeModel; a Fireworks model is null. */
export function claudeModelForCreate(id: ChatModelId): 'opus' | 'sonnet' | 'haiku' | null {
  return isClaudeTier(id) ? id : null;
}

export interface NewChatCreateFields {
  repoUrl: string;
  defaultBranch: string | null;
  claudeModel: 'opus' | 'sonnet' | 'haiku' | null;
  /** A Fireworks model: the chat's agent starts on that backend. */
  backend?: 'fireworks' | 'vercel' | 'selfhost';
  model?: string;
  /** A GPT model: the chat's agent is Codex's (codex-chat), on `model`. */
  provider?: typeof CODEX_CHAT_PROVIDER | typeof SELFHOST_CHAT_PROVIDER;
}

/** A create's model half: a Fireworks model's backend, or a GPT model's provider; nothing for a Claude tier. */
function createModelFields(model: ChatModelId): Pick<NewChatCreateFields, 'backend' | 'model' | 'provider'> {
  const wire = chatModelWire(model);
  if (wire.backend === 'codex') return { provider: CODEX_CHAT_PROVIDER, model: wire.model };
  if (wire.backend === 'selfhost') return { provider: SELFHOST_CHAT_PROVIDER, backend: wire.backend, model: wire.model };
  return wire.backend === 'fireworks' ? { backend: wire.backend, model: wire.model } : {};
}

/**
 * The repository and model half of a new-chat create. Null until a repository
 * is chosen: a listed repo, or a pasted GitHub URL. An empty directory is not
 * a start.
 */
export function newChatCreateFields(pick: RepoPick, model: ChatModelId): NewChatCreateFields | null {
  if (pick.kind === 'empty' || pick.kind === 'starter') return null;
  if (pick.kind === 'pasted' && !repoKey(pick.url)) return null;
  const body = createBody(pick);
  if (!body || body.repoUrl == null) return null;
  return {
    repoUrl: body.repoUrl,
    defaultBranch: body.defaultBranch,
    claudeModel: claudeModelForCreate(model),
    ...createModelFields(model),
  };
}

/**
 * A project with no repository's create fields: the model's, and
 * no repoUrl, so its checkout clones nothing and its session's steps skip the clone.
 */
export function noRepoCreateFields(model: ChatModelId): Omit<NewChatCreateFields, 'repoUrl'> & { repoUrl: null } {
  return {
    repoUrl: null,
    defaultBranch: null,
    claudeModel: claudeModelForCreate(model),
    ...createModelFields(model),
  };
}

export function repoTriggerLabel(pick: RepoPick): string {
  if (pick.kind === 'listed') return pick.fullName;
  if (pick.kind === 'pasted') return repoKey(pick.url) ?? (pick.url.trim() || 'Choose a repository');
  return 'Choose a repository';
}

export const REPO_LOAD_ERROR = 'Could not load repositories. Paste a URL, or try again.';
export const REPO_EMPTY = 'No repositories on this account. Paste a URL to use one that is not listed.';
/** A started session's pill has no paste field, so its texts do not offer one. */
export const REPO_LOAD_ERROR_NO_PASTE = 'Could not load repositories.';
export const REPO_EMPTY_NO_PASTE = 'No repositories on this account.';

export type RepoListView =
  | { kind: 'loading' }
  | { kind: 'error'; text: string }
  | { kind: 'empty' }
  | { kind: 'ready' };

export function repoListView(catalog: RepoCatalog | null, pasteable = true): RepoListView {
  if (!catalog) return { kind: 'loading' };
  if (!catalog.ok) {
    const notice = catalog.notice ?? '';
    const loadError = pasteable ? REPO_LOAD_ERROR : REPO_LOAD_ERROR_NO_PASTE;
    const text = notice.startsWith('Could not load') || notice === '' ? loadError : notice;
    return { kind: 'error', text };
  }
  const any = catalog.groups.some(g => g.repos.length > 0 || g.status !== 'ok');
  return any ? { kind: 'ready' } : { kind: 'empty' };
}
