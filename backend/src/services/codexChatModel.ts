/**
 * The Bedrock models a simple-UI chat on Codex (the codex-chat provider, the runner's codex engine,
 * agent/codex-app.js) may run on, and how a send picks one.
 *
 * Codex reaches them on Amazon Bedrock through termag's Claude gateway: Codex's
 * built-in `amazon-bedrock-runtime` provider, `base_url` the gateway's `/openai/v1` route, and the box's agent token
 * as its bearer, which the gateway checks (services/claudeAuthz.ts) and drops before it signs for Bedrock. No box
 * user's OpenAI login is used.
 *
 * Which models: the orchestrator's environment, set by terraform from the gateway's own allowlist
 * (example-org/terraform projects/termag/root-modules/orchestrator/codex-models.json):
 *   CODEX_BEDROCK_MODELS  `<id>=<us. inference profile>,…` (key order, not the picker's)
 *   CODEX_DEFAULT_MODEL   the id a chat with no model runs on
 *   CODEX_GATEWAY_URL     the gateway's OpenAI-compatible base URL (`https://<gateway>/openai/v1`)
 * With no models (or no gateway URL), no Codex model is offered and a Codex send is refused (codex-unconfigured).
 *
 * What each model is (name, efforts) is CODEX_CATALOG: Codex's Bedrock catalog for GPT and AWS's model card for Ergo. An id the env names that isn't in it is not offered: termag wouldn't know
 * its efforts. Efforts are the chat's levels (services/chatEffort.ts) the model takes; Codex's `ultra` is not
 * offered, as the chat has no such level. A send's effort a model doesn't take is dropped (the model's own default).
 *
 * On the wire a codex choice is `{ backend: 'codex', model: <id> }` (frontend/src/chat/composer.ts `codex:<id>`);
 * stored, it is the workflow's provider (codex-chat) and the id, with no backend. The box gets the id's `us.`
 * profile, never the id, and never a `global.` profile (the gateway refuses those): Codex 0.170's catalog starts
 * with `global.openai.gpt-6.2-sol`, so the model is always pinned.
 */
import { CHAT_EFFORTS, type ChatEffort } from './chatEffort';

/** The wire's backend for a Codex pick (never stored as Workflow.backend). */
export const CODEX_CHAT_BACKEND = 'codex';
/** The provider a Codex chat's workflow is on. */
export const CODEX_CHAT_PROVIDER_ID = 'codex-chat';
/** The flag that offers Codex in the chat (backend/src/flags.ts), and lets a box's Codex use the gateway. */
export const CHAT_CODEX_FLAG = 'chat-codex-enabled';
export const CODEX_ERGO_ID = 'ergo-1.0';
const CODEX_ERGO_PROFILE = `us.amazon.${CODEX_ERGO_ID}`;
export const CODEX_ASTRA_ID = 'gpt-6.2-astra';
const CODEX_ASTRA_PROFILE = `us.openai.${CODEX_ASTRA_ID}`;
/** The Codex that knows the four models (GPT-6.2 Sol and Astra are first in 0.170.0's Bedrock catalog). */
export const CODEX_MIN_VERSION = '0.170.0';

export interface CodexChatModel {
  id: string;
  name: string;
  description: string;
  efforts: readonly ChatEffort[];
  /** The Bedrock inference profile the box's Codex sends as `model` (for example, `us.openai.gpt-6.2-sol`). */
  profile: string;
  imageInput?: false;
}

type CatalogEntry = Omit<CodexChatModel, 'profile'>;

const takes = (codex: readonly string[]): readonly ChatEffort[] => CHAT_EFFORTS.filter(e => codex.includes(e));
const LOW_TO_ULTRA = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const LOW_TO_MAX = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Bedrock models in picker order. */
export const CODEX_CATALOG: readonly CatalogEntry[] = [
  { id: CODEX_ASTRA_ID, name: 'GPT-6.2 Astra', description: 'Most capable model for complex coding and professional work', efforts: takes(LOW_TO_ULTRA) },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', description: 'Fast, go-to model for coding and everyday work', efforts: takes(LOW_TO_ULTRA) },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', description: 'Efficient model, strong at visual understanding', efforts: takes(LOW_TO_ULTRA) },
  // Luna's catalog stops at max (no ultra).
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', description: 'Fast and affordable model for easier tasks', efforts: takes(LOW_TO_MAX) },
  { id: CODEX_ERGO_ID, name: 'Amazon Ergo-1.0', description: 'Amazon’s text-only coding model', efforts: takes(LOW_TO_MAX), imageInput: false },
];

/** A US cross-region inference profile for an OpenAI model: what the gateway allows (never `global.`). */
const PROFILE = /^us\.openai\.[a-z0-9][a-z0-9.-]{0,80}$/;

export interface CodexBedrockConfig {
  gatewayUrl: string;
  /** In the picker's order (CODEX_CATALOG). */
  models: readonly CodexChatModel[];
  defaultModel: string;
}

const warned = new Set<string>();
function warnOnce(msg: string): void {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.warn(`[codex] ${msg}`);
}

/** The gateway's `/openai/v1`: CODEX_GATEWAY_URL, else the Claude gateway's own host (CLAUDE_GATEWAY_URL). */
function gatewayUrlOf(env: NodeJS.ProcessEnv): string | null {
  const own = env.CODEX_GATEWAY_URL?.trim().replace(/\/+$/, '');
  if (own) return /^https:\/\/[A-Za-z0-9.:-]+(\/[A-Za-z0-9._-]+)*$/.test(own) ? own : null;
  const claude = env.CLAUDE_GATEWAY_URL?.trim().replace(/\/+$/, '');
  return claude && /^https:\/\/[A-Za-z0-9.:-]+$/.test(claude) ? `${claude}/openai/v1` : null;
}

/** The Codex models this orchestrator offers, or null for none (see the header). */
export function getCodexBedrockConfig(env: NodeJS.ProcessEnv = process.env): CodexBedrockConfig | null {
  const raw = env.CODEX_BEDROCK_MODELS?.trim();
  if (!raw) return null;
  const gatewayUrl = gatewayUrlOf(env);
  if (!gatewayUrl) {
    warnOnce('CODEX_BEDROCK_MODELS is set but there is no https CODEX_GATEWAY_URL (or CLAUDE_GATEWAY_URL): no Codex model is offered');
    return null;
  }
  const profiles = new Map<string, string>();
  for (const part of raw.split(',')) {
    const [id, profile] = part.split('=').map(s => s?.trim());
    if (!id || !profile) continue;
    if (id === CODEX_ERGO_ID ? profile !== CODEX_ERGO_PROFILE : !PROFILE.test(profile)) { warnOnce(`CODEX_BEDROCK_MODELS: ${id}'s profile ${profile.slice(0, 80)} is not a supported US inference profile for that model; not offered`); continue; }
    if (!CODEX_CATALOG.some(m => m.id === id)) { warnOnce(`CODEX_BEDROCK_MODELS: ${id.slice(0, 80)} is not in termag's Codex catalog (services/codexChatModel.ts); not offered`); continue; }
    profiles.set(id, profile);
  }
  const models = CODEX_CATALOG.filter(m => profiles.has(m.id)).map(m => ({ ...m, profile: profiles.get(m.id)! }));
  if (!models.length) return null;
  const wanted = env.CODEX_DEFAULT_MODEL?.trim();
  const defaultModel = models.find(model => model.id === wanted)?.id
    ?? models.find(model => model.id === 'gpt-6.2-sol')?.id
    ?? models[0].id;
  return { gatewayUrl, models, defaultModel };
}

/** The launch catalog, with a usable default even if the configured default is Astra. */
export function offeredCodexBedrockConfig(astraEnabled: boolean, env: NodeJS.ProcessEnv = process.env): CodexBedrockConfig | null {
  const config = getCodexBedrockConfig(env);
  if (!config || astraEnabled) return config;
  const models = config.models.filter(model => model.id !== CODEX_ASTRA_ID && model.profile !== CODEX_ASTRA_PROFILE);
  if (!models.length) return null;
  const defaultModel = models.find(model => model.id === config.defaultModel)?.id ?? models[0].id;
  return { ...config, models, defaultModel };
}

/** The models offered, in the picker's order; none without the env. */
export function codexChatModels(env: NodeJS.ProcessEnv = process.env): readonly CodexChatModel[] {
  return getCodexBedrockConfig(env)?.models ?? [];
}

/** What a chat with no model runs on, or null when no Codex model is offered. */
export function defaultCodexChatModel(env: NodeJS.ProcessEnv = process.env): string | null {
  return getCodexBedrockConfig(env)?.defaultModel ?? null;
}

export function codexChatModel(id: unknown, env: NodeJS.ProcessEnv = process.env): CodexChatModel | undefined {
  return typeof id === 'string' ? codexChatModels(env).find(m => m.id === id) : undefined;
}

/** A sent or stored model: one of the offered ones, or null for the default. */
export function parseCodexChatModel(value: unknown, env: NodeJS.ProcessEnv = process.env): { ok: true; model: string | null } | { ok: false; error: string } {
  if (value == null || value === '' || value === 'auto') return { ok: true, model: null };
  if (codexChatModel(value, env)) return { ok: true, model: value as string };
  return { ok: false, error: 'that model is not one of the Bedrock models Codex is offered with' };
}

/** A stored model as the chat reads it: one no longer offered (a list that moved on) is the default. */
export function storedCodexModel(model: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  return codexChatModel(model, env) ? model! : null;
}

/** The model a chat's turn runs on: its own, else the default (null with none offered). */
export function codexModelOrDefault(model: string | null | undefined, env: NodeJS.ProcessEnv = process.env): CodexChatModel | null {
  return codexChatModel(model, env) ?? codexChatModel(defaultCodexChatModel(env), env) ?? null;
}

/** The effort a Codex turn takes: one its model takes, else none (the model's default). */
export function codexEffortFor(model: string | null, effort: ChatEffort | null, env: NodeJS.ProcessEnv = process.env): ChatEffort | null {
  if (!effort) return null;
  const m = codexModelOrDefault(model, env);
  return m && m.efforts.includes(effort) ? effort : null;
}
