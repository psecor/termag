/**
 * Fireworks through the termag gateway. Boxes' pi and
 * Claude Code reach Fireworks' open-weight models at the gateway's /fireworks
 * route with the box's own agent token; the gateway checks that token, and the
 * call's model, with the orchestrator on every call (routes/fireworksAuthz.ts),
 * and puts the shared inference key in its place, so no box holds it.
 *
 * Off unless FIREWORKS_GATEWAY_URL is set. Which models are offered and allowed is the
 * fireworks-models flag (parseFireworksModels), not deployment config, so a
 * model change is a flag edit.
 */

export const FIREWORKS_MODELS_FLAG = 'fireworks-models';

/**
 * MCP tool search for Claude Code on Fireworks ("MCP tool
 * search"): on, a launch types TOOL_SEARCH_ENV ahead of `termag-credentials
 * launch-settings`, which then leaves Claude Code's experimental betas on.
 * Environment, so a box script that predates it ignores it; no capability.
 */
export const FIREWORKS_TOOL_SEARCH_FLAG = 'fireworks-tool-search-enabled';
export const TOOL_SEARCH_ENV = 'TERMAG_TOOL_SEARCH=1 ';

// The box takes the fireworks delivery, and has `termag-credentials
// launch-settings` and termag-pi-fireworks to start agents on it.
export const FIREWORKS_CAPABILITY = 'fireworks-v1';

export interface FireworksGatewayConfig {
  // https://<gateway>/fireworks; Fireworks' own paths go under it (/inference/v1/...).
  baseUrl: string;
}

export function getFireworksGatewayConfig(env: NodeJS.ProcessEnv = process.env): FireworksGatewayConfig | null {
  const baseUrl = env.FIREWORKS_GATEWAY_URL?.trim().replace(/\/+$/, '');
  return baseUrl?.startsWith('https://') ? { baseUrl } : null;
}

export const FIREWORKS_CODEX_CAPABILITY = 'chat-codex-fireworks-v1';

/** Resolve an exact resource from the owner/box list. A removed explicit choice must be reselected. */
export function fireworksCodexLaunch(
  cfg: FireworksGatewayConfig | null,
  offered: FireworksModels | null,
  model: string | null,
): { model: string; codexGateway: string; context?: number } | null {
  if (!cfg || !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/fireworks$/.test(cfg.baseUrl)) return null;
  const resource = model ?? offered?.defaultModel;
  const entry = offered?.models.find(item => item.id === resource);
  if (!entry || !FIREWORKS_MODEL_ID.test(entry.id) || entry.id.split('/').at(-1)!.length > 120) return null;
  return { model: entry.id, codexGateway: `${cfg.baseUrl}/inference/v1`, ...(entry.context && { context: entry.context }) };
}

/** What a box gets (termag-credentials apply fireworks): the gateway's base, nothing secret, no model list. */
export function fireworksDelivery(cfg: FireworksGatewayConfig): Record<string, unknown> {
  return { baseUrl: cfg.baseUrl };
}

// The shape the gateway's Lua filter passes on and the box script accepts:
// a Fireworks model or router id, or Nexus Auto's documented `auto`.
export const FIREWORKS_MODEL_ID = /^(?:accounts\/[a-z0-9-]+\/(?:models|routers)\/[A-Za-z0-9._-]+|auto)$/;

/**
 * Fireworks Nexus Auto: one router id that
 * picks the model for each user turn. It is a model choice like any other, not
 * a Termag-owned router; the rest of the launch path only needs to know that
 * the label is a mode and that Claude Code's small/fast calls should use it too.
 *
 * `auto` is the id Fireworks documents for the Messages, Chat Completions and
 * Responses APIs, and the one a US-only account maps to its US twin. The
 * canonical resource id is the LiteLLM/global-API spelling; Termag accepts it
 * in a flag and normalizes it to `auto`, which is what it stores and sends.
 */
export const FIREWORKS_AUTO_MODEL_ID = 'auto';
export const FIREWORKS_AUTO_RESOURCE_ID = 'accounts/fireworks/routers/auto';
export const FIREWORKS_AUTO_LABEL = 'Fireworks Auto';
export const FIREWORKS_AUTO_DESCRIPTION = 'Fireworks picks the model for each turn; that model handles the whole turn, including tool calls.';

/** The id Termag stores for a Fireworks model, including Nexus Auto's canonical resource id. */
export function normalizeFireworksModelId(id: string): string {
  return id === FIREWORKS_AUTO_RESOURCE_ID ? FIREWORKS_AUTO_MODEL_ID : id;
}

export type FireworksModelKind = 'auto';

export interface FireworksModel {
  id: string;
  label: string;
  // Context window in tokens, when the flag gives one.
  context: number | null;
  // False when the flag says the model takes no image input (a text-only model
  // like GLM 5.3: Fireworks answers any image block with a 400 "Invalid image
  // or video input"). Absent, the model takes images.
  imageInput?: boolean;
  // Nexus Auto, when this entry is its canonical router id.
  kind?: FireworksModelKind;
  description?: string;
}

/** The fireworks-models flag's value, for one viewer or box. */
export interface FireworksModels {
  models: FireworksModel[];
  // What a launch with no model picked starts on, and Claude Code's small/fast model.
  defaultModel: string;
  fastModel: string;
}

/**
 * The fireworks-models flag value:
 *   { "default": "<id>", "fast": "<id>", "models": [{ "id": "<id>", "label"?: "...", "context"?: <tokens>, "imageInput"?: <bool> }] }
 * A model with a bad id is dropped; `auto` is accepted as Nexus Auto's alias.
 * `imageInput: false` marks a model that takes no images (Fireworks answers
 * its image blocks with a 400); absent or true, it takes them.
 * default is the first model when missing or not listed, fast the default when
 * missing or not listed. Null when nothing
 * usable is left (or the flag is off, its fallback): then no model is allowed.
 */
export function parseFireworksModels(value: unknown): FireworksModels | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { default?: unknown; fast?: unknown; models?: unknown };
  if (!Array.isArray(v.models)) return null;
  const models: FireworksModel[] = [];
  for (const m of v.models as unknown[]) {
    const { id: rawId, label, context, imageInput } = (m ?? {}) as { id?: unknown; label?: unknown; context?: unknown; imageInput?: unknown };
    if (typeof rawId !== 'string') continue;
    const id = normalizeFireworksModelId(rawId);
    if (!FIREWORKS_MODEL_ID.test(id) || models.some(x => x.id === id)) continue;
    const ctx = typeof context === 'number' && Number.isInteger(context) && context >= 1000 && context <= 100_000_000 ? context : null;
    const auto = id === FIREWORKS_AUTO_MODEL_ID;
    models.push({
      id,
      label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 60) : auto ? FIREWORKS_AUTO_LABEL : id.split('/').pop()!,
      context: ctx,
      ...(imageInput === false ? { imageInput: false } : {}),
      ...(auto ? { kind: 'auto' as const, description: FIREWORKS_AUTO_DESCRIPTION } : {}),
    });
  }
  if (models.length === 0) return null;
  const listed = (x: unknown) => {
    if (typeof x !== 'string') return null;
    const id = normalizeFireworksModelId(x);
    return models.some(m => m.id === id) ? id : null;
  };
  const defaultModel = listed(v.default) ?? models[0].id;
  return { models, defaultModel, fastModel: listed(v.fast) ?? defaultModel };
}

/** A model's context window from the list, or null. Auto's canonical resource id is its alias. */
export function fireworksContext(fw: FireworksModels, id: string): number | null {
  const wanted = normalizeFireworksModelId(id);
  return fw.models.find(m => normalizeFireworksModelId(m.id) === wanted)?.context ?? null;
}

/**
 * The box takes Fireworks' model list with a Claude Code launch: `launch-settings
 * --models <list>`, and a chat send's or claim's `models`, become the /model
 * menu. Advertised by an agent
 * whose credentials script carries the marker (agent/credentials.js); an older
 * script would read `--models` as the replay id.
 */
export const FIREWORKS_MENU_CAPABILITY = 'fireworks-menu-v1';

/**
 * The same list with a pi launch: `termag-pi-fireworks --models <list>` writes
 * every model into pi's `termag-fireworks` provider, by label and with its
 * window, for pi's /model. Advertised only
 * while both box scripts carry their marker (agent/credentials.js): an older
 * launcher would pass `--models` to pi, and an older pi-model refuses it.
 */
export const FIREWORKS_PI_MENU_CAPABILITY = 'fireworks-pi-menu-v1';

// The most models a launch carries: the list is typed into the pane.
const MENU_MAX = 32;

/**
 * The flag's models as `--models` carries them: base64 of
 * `[{ "id", "label", "context"?, "description"? }]`, in the flag's order
 * (parseFireworksModels has dropped bad and repeated ids and filled missing
 * labels). Base64 because labels have spaces and the value is typed into a shell.
 */
export function fireworksMenuArg(models: readonly FireworksModel[]): string {
  const list = models.slice(0, MENU_MAX).map(m => ({
    id: m.id,
    label: m.label,
    ...(m.context ? { context: m.context } : {}),
    ...(m.description ? { description: m.description } : {}),
  }));
  return Buffer.from(JSON.stringify(list), 'utf8').toString('base64');
}
