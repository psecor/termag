/**
 * What an ask's turn runs on
 * as one string: a Claude tier (`opus`,
 * `sonnet`, `haiku`) on the default backend, or a backend-prefixed model.
 * `termag ask --model` sends it, `AgentMessage.model` keeps it, and
 * the inbox's MODEL column shows it, so the backend is always visible next to
 * the model. The thread's chat keeps the same choice as a chat does
 * (Workflow.backend and Workflow.model, `askChoiceOf` / `askModelOf`).
 *
 * Pure: the flag reads and the box's capabilities come in as arguments.
 */
import { ASK_CHAT_CAPABILITY, ASK_MODEL_CAPABILITY } from './agentMessages';
import { CHAT_BACKEND_CAPABILITY, CHAT_CODEX_CAPABILITY } from './chatRunner';
import { parseClaudeChatModel, type ChatChoice, type ClaudeChatTier } from './claudeChatModel';
import { FIREWORKS_CAPABILITY, normalizeFireworksModelId, type FireworksModels } from './fireworksGateway';
import { CODEX_CHAT_BACKEND, type CodexBedrockConfig } from './codexChatModel';
import { VERCEL_CAPABILITY, VERCEL_DEFAULT_MODEL, vercelModel } from './vercelModels';

/** The agent's ask-chat.js passes an ask-run's backend (and a person's message's) to the chat runner, which runs an ask's turn on it. */
export const ASK_BACKEND_CAPABILITY = 'ask-backend-v1';

/**
 * The agent's ask-chat.js passes an ask-run's `backendFallback` through to the chat runner, so an ask turn
 * that termag defaulted to Fireworks runs on Claude when the box's Fireworks isn't ready, instead of ending
 * (services/inferenceDefault.ts; no agent advertises it yet). Explicit Fireworks asks are still refused.
 */
export const ASK_BACKEND_FALLBACK_CAPABILITY = 'ask-backend-fallback-v1';

/** The rejection code of every Fireworks ask that cannot run as asked (never run on Claude instead). */
export const FIREWORKS_UNAVAILABLE_CODE = 'fireworks_unavailable';

export const FIREWORKS_PREFIX = 'fireworks:';

/**
 * The agent's ask-chat.js passes an ask-run's `engine: 'codex'` (and a person's message's) to the chat runner, which
 * runs the ask's turn on Codex (agent/codex-app.js) with the ask's system prompt as its developer instructions.
 */
export const ASK_CODEX_CAPABILITY = 'ask-codex-v1';
/** The rejection code of every Codex ask that cannot run as asked (never run on Claude instead). */
export const CODEX_UNAVAILABLE_CODE = 'codex_unavailable';
export const CODEX_PREFIX = 'codex:';
/** A Codex model id as an ask names it (services/codexChatModel.ts CODEX_CATALOG's shape); the catalog decides. */
const CODEX_ASKED = /^[a-z0-9][a-z0-9.-]{0,80}$/;

/** `fireworks:<id>` as the CLI may send it: a full id, or its last segment (`kimi-k3`), resolved against the flag's list. */
const FIREWORKS_ASKED = /^[A-Za-z0-9._/-]{1,200}$/;

export type AskModel = ClaudeChatTier | `fireworks:${string}` | 'fireworks' | `vercel:${string}` | `codex:${string}` | 'codex';

export const ASK_MODEL_ERROR = 'model must be opus, sonnet or haiku, fireworks:<model> for Fireworks, vercel:<provider/model> for Vercel AI Gateway, or codex:<model> for Codex';
export const VERCEL_UNAVAILABLE_CODE = 'vercel_unavailable';

/** A `model` as `POST /ask` takes it: null for none, a tier, `fireworks` (the flag's default), `fireworks:<id>`, `codex` (Codex's default) or `codex:<id>`. */
export function parseAskModel(value: unknown): { ok: true; model: AskModel | null } | { ok: false; error: string } {
  if (isVercelAskModel(value)) {
    const id = vercelModel(value.slice('vercel:'.length));
    return id ? { ok: true, model: `vercel:${id}` } : { ok: false, error: ASK_MODEL_ERROR };
  }
  if (typeof value === 'string' && (value === 'codex' || value.startsWith(CODEX_PREFIX))) {
    if (value === 'codex') return { ok: true, model: 'codex' };
    const id = value.slice(CODEX_PREFIX.length);
    if (!CODEX_ASKED.test(id)) return { ok: false, error: ASK_MODEL_ERROR };
    return { ok: true, model: `codex:${id}` };
  }
  if (typeof value === 'string' && (value === 'fireworks' || value.startsWith(FIREWORKS_PREFIX))) {
    if (value === 'fireworks') return { ok: true, model: 'fireworks' };
    const id = value.slice(FIREWORKS_PREFIX.length);
    if (!FIREWORKS_ASKED.test(id)) return { ok: false, error: ASK_MODEL_ERROR };
    return { ok: true, model: `fireworks:${id}` };
  }
  const tier = parseClaudeChatModel(value);
  if (!tier.ok) return { ok: false, error: ASK_MODEL_ERROR };
  return { ok: true, model: tier.model };
}

export function isFireworksAskModel(model: string | null | undefined): model is 'fireworks' | `fireworks:${string}` {
  return typeof model === 'string' && (model === 'fireworks' || model.startsWith(FIREWORKS_PREFIX));
}

export function isCodexAskModel(model: string | null | undefined): model is 'codex' | `codex:${string}` {
  return typeof model === 'string' && (model === 'codex' || model.startsWith(CODEX_PREFIX));
}

export function isVercelAskModel(model: unknown): model is `vercel:${string}` {
  return typeof model === 'string' && model.startsWith('vercel:');
}

/**
 * An ask model as a chat's choice: a tier on the default backend, Fireworks and its id (null: the flag's default), or
 * Codex and its GPT model (`backend: 'codex'`, the wire's shape; stored, a codex-chat row with no backend).
 */
export function askChoiceOf(model: string | null | undefined): ChatChoice | null {
  if (model == null || model === '') return null;
  if (model === 'codex') return { backend: CODEX_CHAT_BACKEND, model: null };
  if (model.startsWith(CODEX_PREFIX)) return { backend: CODEX_CHAT_BACKEND, model: model.slice(CODEX_PREFIX.length) || null };
  if (model === 'fireworks') return { backend: 'fireworks', model: null };
  if (model.startsWith(FIREWORKS_PREFIX)) return { backend: 'fireworks', model: model.slice(FIREWORKS_PREFIX.length) || null };
  if (isVercelAskModel(model)) return { backend: 'vercel', model: vercelModel(model.slice('vercel:'.length)) };
  const tier = parseClaudeChatModel(model);
  return tier.ok && tier.model ? { backend: null, model: tier.model } : null;
}

/** A chat's choice as an ask model, the inverse of askChoiceOf: null for no tier on the default backend. */
export function askModelOf(choice: ChatChoice | null | undefined): AskModel | null {
  if (!choice) return null;
  if (choice.backend === CODEX_CHAT_BACKEND) return choice.model ? `codex:${choice.model}` : 'codex';
  if (choice.backend === 'fireworks') return choice.model ? `fireworks:${choice.model}` : 'fireworks';
  if (choice.backend === 'vercel') return `vercel:${choice.model ?? VERCEL_DEFAULT_MODEL}`;
  const tier = parseClaudeChatModel(choice.model);
  return tier.ok ? tier.model : null;
}

/** The ids a refusal lists, short: each model's last segment, as `--model fireworks:<it>` takes it. */
function offeredList(fw: FireworksModels): string {
  return fw.models.map(m => `fireworks:${m.id.split('/').pop()}`).join(', ');
}

/**
 * A Fireworks ask model as its full id, against the models listed for the
 * asker and the target box (`fireworks-models`): `fireworks` is the list's
 * default, `fireworks:<id>` must be one of them, named by its full id or — as
 * a short name only — its last segment. A full id is matched exactly: another
 * account's model that ends the same way is a different model, and a thread's
 * stored full id must not pass on it. Refused when none are listed, or with
 * the ones that are.
 */
export function resolveFireworksAskModel(
  model: string,
  fireworks: FireworksModels | null,
  box: string,
): { ok: true; model: `fireworks:${string}`; id: string } | { ok: false; error: string } {
  if (!fireworks || !fireworks.models.length) {
    return { ok: false, error: `fireworks-models lists no Fireworks models for you on ${box}; use a Claude model (--model opus|sonnet|haiku)` };
  }
  const asked = model === 'fireworks' ? null : model.slice(FIREWORKS_PREFIX.length);
  if (asked === null) {
    const id = fireworks.defaultModel;
    return { ok: true, model: `fireworks:${id}`, id };
  }
  // The canonical resource id is Auto's alias; match the id Termag stores. A full
  // id is matched exactly, as asked: normalizeFireworksModelId would turn Auto's
  // resource id into the short `auto`, which a last-segment match could then pair
  // with another account's model that ends the same way.
  const wanted = normalizeFireworksModelId(asked);
  const found = fireworks.models.find(m => normalizeFireworksModelId(m.id) === wanted)
    ?? (asked.includes('/') ? undefined : fireworks.models.find(m => m.id.split('/').pop() === wanted));
  if (!found) return { ok: false, error: `${asked} is not one of your Fireworks models on ${box}: ${offeredList(fireworks)}` };
  const id = normalizeFireworksModelId(found.id);
  return { ok: true, model: `fireworks:${id}`, id };
}

/** What decides whether an ask may run on Fireworks, read by the caller. `caps` null: the box isn't connected, so not known yet. */
export interface AskFireworksFacts {
  box: string;
  /** ask-model-choice-enabled for the asker and box: `--model` at all. */
  modelChoiceOn: boolean;
  /** ask-fireworks-enabled for the asker and box. */
  fireworksOn: boolean;
  /** The orchestrator has the gateway's Fireworks route (FIREWORKS_GATEWAY_URL). */
  gatewayConfigured: boolean;
  caps: readonly string[] | null;
}

/**
 * Why this ask cannot run on Fireworks, or null when it can as far as the
 * orchestrator knows (the box still checks its own setup: a box where
 * `termag-credentials` has no Fireworks settings ends the turn with the
 * reason). Each case is a refusal, never a run on Claude instead.
 */
export function askFireworksRefusal(f: AskFireworksFacts): string | null {
  const back = 'or ask on a Claude model (--model opus|sonnet|haiku)';
  if (!f.modelChoiceOn) return `choosing the model is not on for you on ${f.box} yet (flag ask-model-choice-enabled); ask without --model, ${back}`;
  if (!f.fireworksOn) return `asks on Fireworks are not on for you on ${f.box} yet (flag ask-fireworks-enabled); ${back.replace(/^or /, '')}`;
  if (!f.gatewayConfigured) return `this orchestrator has no Fireworks gateway (FIREWORKS_GATEWAY_URL), so no box can run Fireworks; ${back.replace(/^or /, '')}`;
  if (!f.caps) return null;
  const missing = [
    !f.caps.includes(ASK_CHAT_CAPABILITY) && ASK_CHAT_CAPABILITY,
    !f.caps.includes(ASK_BACKEND_CAPABILITY) && ASK_BACKEND_CAPABILITY,
    !f.caps.includes(CHAT_BACKEND_CAPABILITY) && CHAT_BACKEND_CAPABILITY,
    !f.caps.includes(FIREWORKS_CAPABILITY) && FIREWORKS_CAPABILITY,
  ].filter(Boolean);
  if (missing.length) {
    return `${f.box}'s agent cannot run an ask on Fireworks yet (it lacks ${missing.join(', ')}); update the box (\`termag box update ${f.box}\`), ${back}`;
  }
  return null;
}

/** Vercel also needs the regular chat launch checks, once the target box is connected. */
export function askVercelRefusal(box: string, modelChoiceOn: boolean, caps: readonly string[] | null): string | null {
  if (!modelChoiceOn) return `choosing the model is not on for you on ${box} yet (flag ask-model-choice-enabled)`;
  if (!caps) return null;
  const needed = [ASK_CHAT_CAPABILITY, ASK_MODEL_CAPABILITY, ASK_BACKEND_CAPABILITY, CHAT_BACKEND_CAPABILITY, VERCEL_CAPABILITY];
  if (needed.some(cap => !caps.includes(cap))) return `Update ${box} to run asks on Vercel AI Gateway.`;
  return null;
}

/**
 * A Codex ask model against this orchestrator's GPT models (CODEX_BEDROCK_MODELS, services/codexChatModel.ts):
 * `codex` is the default, `codex:<id>` must be one of them. Refused when none are set up, or with the ones that are.
 * `profile` is the us.openai inference profile the box's Codex sends.
 */
export function resolveCodexAskModel(
  model: string,
  codex: CodexBedrockConfig | null,
): { ok: true; model: `codex:${string}`; id: string; profile: string; gatewayUrl: string } | { ok: false; error: string } {
  if (!codex) return { ok: false, error: "this termag has no GPT models set up for Codex (CODEX_BEDROCK_MODELS); use a Claude model (--model opus|sonnet|haiku)" };
  const asked = model === 'codex' ? codex.defaultModel : model.slice(CODEX_PREFIX.length);
  const found = codex.models.find(m => m.id === asked);
  if (!found) return { ok: false, error: `${asked} is not one of this termag's GPT models on Codex: ${codex.models.map(m => `codex:${m.id}`).join(', ')}` };
  return { ok: true, model: `codex:${found.id}`, id: found.id, profile: found.profile, gatewayUrl: codex.gatewayUrl };
}

/** What decides whether an ask may run on Codex, read by the caller. `caps` null: the box isn't connected, so not known yet. */
export interface AskCodexFacts {
  box: string;
  /** ask-model-choice-enabled for the asker and box: a model at all. */
  modelChoiceOn: boolean;
  /** chat-codex-enabled for the asker: Codex in the chat, and the gateway's /openai/ route for their box. */
  codexOn: boolean;
  caps: readonly string[] | null;
  /** The effective cap, or true when a cap is required but the queued box's capabilities are unknown. */
  capped: string | true | null;
}

/**
 * Why this ask cannot run on Codex, or null when it can as far as the orchestrator knows (the box still checks its
 * own Codex, token helper and checkout: a turn it refuses ends with the reason, docs/agents/gotchas.md, the Codex chat
 * turn). Each case is a refusal, never a run on Claude instead.
 */
export function askCodexRefusal(f: AskCodexFacts): string | null {
  const back = 'ask on a Claude model (--model opus|sonnet|haiku)';
  if (!f.modelChoiceOn) return `choosing the model is not on for you on ${f.box} yet (flag ask-model-choice-enabled); ${back}`;
  if (!f.codexOn) return `Codex is not on for you yet (flag chat-codex-enabled); ${back}`;
  if (f.capped === true) return `this ask requires a permission cap for its project's decisions files, and termag runs Codex only with Full access; ${back}`;
  if (f.capped) return `this ask runs capped at ${f.capped}, and termag runs Codex only with Full access; ${back}`;
  if (!f.caps) return null;
  const missing = [ASK_CHAT_CAPABILITY, ASK_MODEL_CAPABILITY, CHAT_CODEX_CAPABILITY, ASK_CODEX_CAPABILITY].filter(c => !f.caps!.includes(c));
  if (missing.length) {
    return `${f.box}'s agent cannot run an ask on Codex yet (it lacks ${missing.join(', ')}); update the box (\`termag box update ${f.box}\`), or ${back}`;
  }
  return null;
}
