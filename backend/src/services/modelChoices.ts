/**
 * The models a workstream's agent can be started on: the
 * third choice after the harness (agent provider) and its model backend.
 * Workflow.model holds the pick; null is the backend's own default.
 *
 * - Claude Code (a pane's or the simple UI chat's) on its default backend:
 *   the opus, sonnet and haiku aliases,
 *   which Claude Code resolves itself (through the gateway's pinned profiles
 *   when the box is on the Bedrock gateway, or the owner's own login). The
 *   same ids and labels as the simple UI's model picker.
 * - Claude Code or pi on fireworks: the fireworks-models flag for the viewer
 *   or box, the same list the gateway's check allows.
 * - Codex as the simple UI chat (codex-chat): the GPT models on Bedrock this orchestrator's env offers
 *   (services/codexChatModel.ts CODEX_BEDROCK_MODELS), none without it; no backend here (Codex isn't one Claude Code runs on).
 * - Anything else: the default only. pi's own model configuration lives in its
 *   broker, where the orchestrator cannot see it.
 *
 * Pure: the caller reads the flag (services/fireworksFlag.ts) and passes it.
 */

import { CHAT_PROVIDER_ID, MODEL_BACKENDS, SELECTABLE_PROVIDER_IDS, backendsFor } from '../providers/registry';
import { CLAUDE_CHAT_TIERS } from './claudeChatModel';
import { CODEX_CHAT_PROVIDER_ID, offeredCodexBedrockConfig } from './codexChatModel';
import { getClaudeGatewayConfig } from './claudeGateway';
import { normalizeFireworksModelId, type FireworksModelKind, type FireworksModels } from './fireworksGateway';
import type { VercelModelDetails } from './vercelModels';
import { SELFHOST_BACKEND, SELFHOST_CHAT_PROVIDER, SELFHOST_MODEL, SELFHOST_MODEL_LABEL, selfhostConfig } from './selfhost';

export interface ModelChoice {
  // What `--model` gets.
  id: string;
  label: string;
  // Context window in tokens, when known.
  context?: number;
  // The chat's efforts the model takes, where they differ by model (Codex's GPT models).
  efforts?: readonly string[];
  imageInput?: boolean;
  vercel?: VercelModelDetails;
  // Nexus Auto, so a picker can explain that Fireworks chooses the model.
  kind?: FireworksModelKind;
  description?: string;
}

const TIER_NAMES: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };

/** "Opus 5.5" from the pinned profile us.anthropic.claude-opus-5-5, "Haiku 4.5" from …-haiku-4-5-20251001-v1:0; the bare name without one. */
export function claudeTierLabel(tier: string, profile: string | undefined): string {
  const name = TIER_NAMES[tier] ?? tier;
  const m = profile ? new RegExp(`claude-${tier}-(\\d+)(?:-(\\d))?(?:-\\d{8})?(?:-|$|:)`).exec(profile) : null;
  return m ? `${name} ${m[1]}${m[2] ? `.${m[2]}` : ''}` : name;
}

/** Claude Code, in a pane (claude) or as the simple UI's chat (claude-chat): one set of models and settings. */
export function isClaudeCode(provider: string): boolean {
  return provider === 'claude' || provider === CHAT_PROVIDER_ID;
}

export function modelChoicesFor(
  provider: string, backend: string | null | undefined, fireworks: FireworksModels | null, env: NodeJS.ProcessEnv = process.env,
  vercel: readonly ModelChoice[] = [], astra = false,
): ModelChoice[] {
  if (provider === SELFHOST_CHAT_PROVIDER && backend === SELFHOST_BACKEND && selfhostConfig(env)) {
    // GLM is text-only: the picker reads imageInput (the send refuses images before it can be held).
    return [{ id: SELFHOST_MODEL, label: SELFHOST_MODEL_LABEL, context: 1_048_576, imageInput: false }];
  }
  if (backend === 'vercel' && isClaudeCode(provider)) return vercel.map(({ id, label, context, vercel }) => ({ id, label, context, vercel }));
  if (backend === 'fireworks' && (isClaudeCode(provider) || provider === 'pi')) {
    return (fireworks?.models ?? []).map(m => ({
      id: m.id,
      label: m.label,
      ...(m.context ? { context: m.context } : {}),
      ...(m.imageInput === false && { imageInput: false }),
      ...(m.kind ? { kind: m.kind } : {}),
      ...(m.description ? { description: m.description } : {}),
    }));
  }
  if (backend == null && provider === CODEX_CHAT_PROVIDER_ID) {
    return (offeredCodexBedrockConfig(astra, env)?.models ?? []).map(m => ({ id: m.id, label: m.name, efforts: m.efforts, ...(m.imageInput === false && { imageInput: false }) }));
  }
  if (backend == null && isClaudeCode(provider)) {
    const pins = getClaudeGatewayConfig(env)?.models;
    return CLAUDE_CHAT_TIERS.map(t => ({ id: t, label: claudeTierLabel(t, pins?.[t]) }));
  }
  return [];
}

/**
 * The id a model choice is stored as. Nexus Auto's canonical resource id is
 * accepted as an alias for the documented `auto` on Fireworks, so a flag, an
 * API body or a stored row that names it launches and displays as Auto.
 */
export function normalizeModelChoice(backend: string | null | undefined, model: string | null): string | null {
  return model !== null && backend === 'fireworks' ? normalizeFireworksModelId(model) : model;
}

/** Null (the backend's default) is valid everywhere; anything else must be one of modelChoicesFor. */
export function isModelFor(
  provider: string, backend: string | null | undefined, model: string | null | undefined, fireworks: FireworksModels | null,
  env: NodeJS.ProcessEnv = process.env, vercel: readonly ModelChoice[] = [], astra = false,
): boolean {
  const wanted = normalizeModelChoice(backend, model ?? null);
  const listed = (id: string) => (backend === 'fireworks' ? normalizeFireworksModelId(id) : id);
  return wanted == null || modelChoicesFor(provider, backend, fireworks, env, vercel, astra)
    .some(m => listed(m.id) === wanted && !m.vercel?.unavailableReason);
}

export interface BackendChoice {
  // null = the harness's default.
  id: string | null;
  label: string;
  models: ModelChoice[];
}

/**
 * What the pickers offer for each selectable harness that has a choice to
 * make (GET /api/providers/models): its default backend with that backend's
 * models, then each backend it can run on that offers this viewer a model. A
 * harness with only its default and no models is left out. Codex's chat (codex-chat) only with `codex`, the viewer's
 * chat-codex-enabled.
 */
export function backendChoices(fireworks: FireworksModels | null, env: NodeJS.ProcessEnv = process.env, codex = false, vercel: readonly ModelChoice[] = [], selfhost = false, astra = false): Record<string, BackendChoice[]> {
  const out: Record<string, BackendChoice[]> = {};
  // The chat's own too: the simple UI's model picker reads it.
  for (const provider of [...SELECTABLE_PROVIDER_IDS, CHAT_PROVIDER_ID, ...(selfhost ? [SELFHOST_CHAT_PROVIDER] : []), ...(codex ? [CODEX_CHAT_PROVIDER_ID] : [])]) {
    const choices: BackendChoice[] = [{ id: null, label: 'Default', models: modelChoicesFor(provider, null, fireworks, env, [], astra) }];
    for (const backend of backendsFor(provider)) {
      // Chat uses the Codex Gateway catalog. Claude Code panes keep their own Vercel models.
      if (provider === CHAT_PROVIDER_ID && backend === 'vercel') continue;
      const models = modelChoicesFor(provider, backend, fireworks, env, vercel);
      if (models.length > 0) choices.push({ id: backend, label: MODEL_BACKENDS[backend]?.displayName ?? backend, models });
    }
    if (choices.length > 1 || choices[0].models.length > 0) out[provider] = choices;
  }
  return out;
}
