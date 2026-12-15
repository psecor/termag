/**
 * The Claude models a simple-UI chat may launch with.
 *
 * Termag's gateway allows one model per family, pinned in CLAUDE_BEDROCK_MODELS
 * and these are the models:
 *   opus   Claude Opus 5.5    us.anthropic.claude-opus-5-5
 *   sonnet Claude Sonnet 5.5  us.anthropic.claude-sonnet-5-5
 *   haiku  Claude Haiku 4.5   us.anthropic.claude-haiku-4-5-20251001-v1:0
 * Claude Code accepts `--model opus|sonnet|haiku` and resolves each alias
 * through ANTHROPIC_DEFAULT_*_MODEL, which the gateway settings set to those
 * profiles. It also accepts the profile id itself. Off the gateway (its owner
 * turned "Claude through the termag gateway" off, or the box ran
 * `termag-credentials skip claude-gateway`) Claude Code talks to Anthropic's
 * own API, which knows only the alias: a profile id there fails every turn.
 *
 * There is no Auto: it was never a router termag owns, only an omitted
 * `--model` flag that let Claude Code fall back to its own default. Every
 * turn now launches on one of the three tiers. A project with no stored
 * tier (never chosen, or made before this) starts on Sonnet
 * (DEFAULT_CLAUDE_CHAT_TIER), resolved here, not written back until a
 * message actually picks one.
 */
import { getClaudeGatewayConfig } from './claudeGateway';
import { normalizeFireworksModelId, type FireworksModels } from './fireworksGateway';
import { VERCEL_DEFAULT_MODEL, vercelModel } from './vercelModels';
import { SELFHOST_BACKEND, SELFHOST_MODEL } from './selfhost';

export const CLAUDE_CHAT_TIERS = ['opus', 'sonnet', 'haiku'] as const;
export type ClaudeChatTier = (typeof CLAUDE_CHAT_TIERS)[number];

/** What a session with no stored tier runs on. */
export const DEFAULT_CLAUDE_CHAT_TIER: ClaudeChatTier = 'sonnet';

/** A `--model` value the chat runner may put on `claude -p`: a tier alias or a US Anthropic profile id. */
const LAUNCH_MODEL = /^(opus|sonnet|haiku|us\.anthropic\.claude-[A-Za-z0-9._:-]{1,80})$/;

/** `null`/absent means no tier is stored, not Auto: resolve it with `resolvedChatTier`. */
export function parseClaudeChatModel(value: unknown): { ok: true; model: ClaudeChatTier | null } | { ok: false; error: string } {
  if (value == null || value === '') return { ok: true, model: null };
  if (typeof value === 'string' && (CLAUDE_CHAT_TIERS as readonly string[]).includes(value)) {
    return { ok: true, model: value as ClaudeChatTier };
  }
  return { ok: false, error: 'model must be opus, sonnet or haiku' };
}

/** A stored value (possibly unset or unreadable) as a concrete tier: Sonnet when there is none. */
export function resolvedChatTier(stored: unknown): ClaudeChatTier {
  const parsed = parseClaudeChatModel(stored);
  return parsed.ok && parsed.model ? parsed.model : DEFAULT_CLAUDE_CHAT_TIER;
}

/**
 * The tier a turn that names no `--model` runs on: on the gateway, its
 * CLAUDE_DEFAULT_MODEL tier (the box settings' ANTHROPIC_MODEL,
 * claudeGateway.ts gatewaySettings); else, or with none configured, Sonnet.
 * An ask's turn names none when its thread has no tier (askService
 * askTurnModel), so that turn ran on this, not on a chat's Sonnet.
 */
export function defaultLaunchTier(onGateway: boolean, env: NodeJS.ProcessEnv = process.env): ClaudeChatTier {
  if (!onGateway || !getClaudeGatewayConfig(env)) return DEFAULT_CLAUDE_CHAT_TIER;
  const tier = parseClaudeChatModel(env.CLAUDE_DEFAULT_MODEL?.trim());
  return tier.ok && tier.model ? tier.model : DEFAULT_CLAUDE_CHAT_TIER;
}

/**
 * The `--model` argument for a chat turn, always a concrete tier: when the
 * gateway is configured and on for the owner (`onGateway`, the condition
 * credentialDelivery delivers it on), its pinned profile id, which is what
 * the gateway allowlist accepts; otherwise the tier alias, which Claude Code
 * accepts on its own. The box has the last word: its runner turns a profile
 * id back into the alias where its Claude settings are not on the gateway
 * (agent/chat-runner.js claudeLaunchArg), which a box-level skip needs.
 */
export function claudeLaunchModel(tier: ClaudeChatTier, onGateway: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const pinned = onGateway ? getClaudeGatewayConfig(env)?.models[tier] : undefined;
  return pinned ?? tier;
}

/** What a chat runs on (its Workflow.backend and Workflow.model): null and a tier or null, or a backend and one of its models. */
export interface ChatChoice {
  backend: string | null;
  model: string | null;
}

/** A stored choice as the chat reads it: a default-backend model that is not a tier is Auto. */
export function storedChatChoice(backend: string | null | undefined, model: string | null | undefined): ChatChoice {
  if (backend === SELFHOST_BACKEND) return { backend, model: SELFHOST_MODEL };
  if (backend === 'fireworks' || backend === 'vercel') return { backend, model: model ?? null };
  const tier = parseClaudeChatModel(model);
  return { backend: null, model: tier.ok ? tier.model : null };
}

/**
 * What a chat message's turn runs on. A send with neither
 * `model` nor `backend` keeps the chat's stored choice; a send with either
 * switches to it from this turn on (`changed` says the workflow row should be
 * updated). No `backend` is the default backend, whose `model` is a tier;
 * none (or an empty one) keeps the stored tier, or on a chat coming back from
 * Fireworks is no tier, which launches on Sonnet. "auto" is a 400 there. On
 * fireworks, `model` must be one of the sender's fireworks-models
 * (`fireworks`, null when Fireworks is off for them); none or an empty one is
 * its default. Nexus Auto is the listed `auto` id, not the default: it is a
 * model choice like any other. Turns already run are not touched.
 */
export function chatTurnChoice(
  stored: ChatChoice,
  sent: { model?: unknown; backend?: unknown },
  fireworks: FireworksModels | null,
  claudeVercel = false,
): { ok: true; choice: ChatChoice; changed: boolean } | { ok: false; error: string } {
  if (sent.model === undefined && sent.backend === undefined) return { ok: true, choice: stored, changed: false };
  let choice: ChatChoice;
  if (sent.backend == null || sent.backend === '') {
    const picked = parseClaudeChatModel(sent.model);
    if (!picked.ok) return picked;
    choice = { backend: null, model: picked.model ?? (stored.backend ? null : stored.model) };
  } else if (sent.backend === 'fireworks') {
    if (!fireworks) return { ok: false, error: 'Fireworks models are not on for you' };
    // `auto` is Nexus Auto's documented id now, not the old "default" word:
    // an explicit Auto pick must stay Auto. Empty or absent is the default.
    const raw = sent.model == null || sent.model === '' ? null : sent.model;
    const id = typeof raw === 'string' ? normalizeFireworksModelId(raw) : raw;
    // The list is normally parsed (its ids are normalized), but a caller can
    // build one from a stored choice: compare both by the id Termag stores.
    const listed = typeof id === 'string' && fireworks.models.some(m => normalizeFireworksModelId(m.id) === id);
    if (id !== null && !listed) return { ok: false, error: 'that model is not one of your Fireworks models' };
    choice = { backend: 'fireworks', model: id as string | null };
  } else if (sent.backend === 'vercel') {
    // Asks and automations use claude-chat's Gateway backend.
    if (!claudeVercel) return { ok: false, error: 'Vercel AI Gateway is off for you.' };
    const model = vercelModel(sent.model ?? VERCEL_DEFAULT_MODEL);
    if (!model) return { ok: false, error: 'Choose a valid Vercel AI Gateway model.' };
    choice = { backend: 'vercel', model };
  } else {
    return { ok: false, error: 'Unsupported chat inference backend' };
  }
  return { ok: true, choice, changed: choice.backend !== stored.backend || choice.model !== stored.model };
}

/** The model string a chat-send may hand the box, or null if it is somehow not one of the three tiers or a pinned profile. */
export function claudeModelArg(model: string | null | undefined): string | null {
  return typeof model === 'string' && LAUNCH_MODEL.test(model) ? model : null;
}
