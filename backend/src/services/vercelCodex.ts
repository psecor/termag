import { CHAT_EFFORTS } from './chatEffort';
import type { ModelChoice } from './modelChoices';
import { VERCEL_ORIGIN, vercelCatalog, vercelModel } from './vercelModels';

export const VERCEL_CODEX_CAPABILITY = 'chat-codex-vercel-v1';
export const VERCEL_CODEX_BASE = '/codex/v1';
export const VERCEL_CODEX_PROXY = `/api/cli/v1/inference/vercel${VERCEL_CODEX_BASE}`;
export const VERCEL_CODEX_RESPONSES = `${VERCEL_CODEX_BASE}/responses`;
export const VERCEL_CODEX_MODELS = `${VERCEL_CODEX_BASE}/models`;

export function isVercelCodexModel(value: unknown): value is string {
  // Codex's workflow model is a short id on Bedrock and a fully qualified id on Vercel.
  return typeof value === 'string' && vercelModel(value) === value;
}

export function vercelCodexGateway(wsUrl = process.env.AGENT_WS_URL): string | null {
  if (!wsUrl) return null;
  try {
    const url = new URL(wsUrl);
    if (url.username || url.password || !url.pathname.endsWith('/ws/agent')) return null;
    if (url.protocol === 'wss:') url.protocol = 'https:';
    else if (url.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(url.hostname)) url.protocol = 'http:';
    else return null;
    return url.origin + url.pathname.replace(/\/ws\/agent$/, VERCEL_CODEX_PROXY);
  } catch {
    return null;
  }
}

type CodexCatalogEntry = {
  slug: string;
  supported_reasoning_levels?: { effort: string }[];
  supported_in_api?: boolean;
  input_modalities?: string[];
  tool_mode?: string;
};

let cache: { models: readonly CodexCatalogEntry[]; expires: number } | undefined;
let pending: Promise<readonly CodexCatalogEntry[]> | undefined;

/** The public Codex catalog carries the app-server's model metadata and never needs the owner's key. */
export function vercelCodexCatalog(): Promise<readonly CodexCatalogEntry[]> {
  if (cache && Date.now() < cache.expires) return Promise.resolve(cache.models);
  return pending ??= (async () => {
    try {
      const result = await fetch(VERCEL_ORIGIN + VERCEL_CODEX_MODELS, { redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (!result.ok) throw new Error('Codex catalog unavailable');
      const { models } = await result.json() as { models?: CodexCatalogEntry[] };
      if (!Array.isArray(models)) throw new Error('Invalid Codex catalog');
      cache = { models: models.filter(isCodexTextModel), expires: Date.now() + 5 * 60_000 };
    } catch {
      cache = { models: cache?.models ?? [], expires: Date.now() + 30_000 };
    }
    return cache.models;
  })().finally(() => { pending = undefined; });
}

/** A model must be offered by the Codex catalog and eligible for Termag's Vercel policy. */
export function vercelCodexModels(catalog: readonly ModelChoice[], codexCatalog: readonly CodexCatalogEntry[], { includeUnavailable = false } = {}) {
  const byId = new Map(catalog.map(model => [model.id, model]));
  return codexCatalog.flatMap(entry => {
    if (!isCodexTextModel(entry)) return [];
    const model = byId.get(entry.slug);
    if (!model?.vercel?.tags?.includes('tool-use')) return [];
    if (!model.vercel.privacyEligible && !(includeUnavailable && model.vercel.unavailableReason)) return [];
    const { id, label, context, vercel } = model;
    const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
    return [{
      id, label, context, vercel, imageInput: entry.input_modalities.includes('image'),
      efforts: CHAT_EFFORTS.filter(effort => levels.some(level => level?.effort === effort)),
    }];
  });
}

export async function findVercelCodexModel(id: string) {
  const [catalog, codexCatalog] = await Promise.all([vercelCatalog(), vercelCodexCatalog()]);
  return vercelCodexModels(catalog, codexCatalog).find(model => model.id === id);
}

function isCodexTextModel(entry: CodexCatalogEntry): entry is CodexCatalogEntry & { input_modalities: string[] } {
  return entry?.supported_in_api === true && isVercelCodexModel(entry.slug) &&
    Array.isArray(entry.input_modalities) && entry.input_modalities.includes('text');
}

/**
 * The fields Codex reads to describe a model. Everything else the public catalog carries is dropped. Two of those
 * dropped fields are still required to decode: Codex 0.170–0.172's catalog entry needs an
 * `experimental_supported_tools` array, and its model-info builder rejects an entry with neither
 * `base_instructions` nor `model_messages.instructions_template`. The public values are prompts Codex would send as
 * the model's hidden Responses `instructions`, running unsandboxed as the box user, so they are never copied;
 * `vercelCodexToolCatalog` serves these Termag-owned constants instead.
 */
export const CODEX_EXPERIMENTAL_SUPPORTED_TOOLS: readonly string[] = Object.freeze([]);
export const CODEX_BASE_INSTRUCTIONS = "You are Codex, a coding agent working in the user's workspace. Follow the user's instructions and the project's AGENTS.md.";
const CODEX_CATALOG_FIELDS = [
  'slug', 'display_name', 'description', 'context_window', 'max_context_window', 'input_modalities',
  'supported_in_api', 'supported_reasoning_levels', 'default_reasoning_level', 'supports_reasoning_summaries',
  'default_reasoning_summary', 'supports_parallel_tool_calls', 'supports_image_detail_original',
  'truncation_policy', 'priority', 'visibility', 'service_tiers', 'additional_speed_tiers', 'support_verbosity',
  'default_verbosity', 'supports_search_tool', 'web_search_tool_type', 'multi_agent_reasoning_effort',
  'multi_agent_version',
] as const;

/**
 * Use the Responses API's standard top-level tools for these third-party routes.
 * `supports_search_tool: true` lets Codex defer an MCP server's tools behind its own client-side `tool_search`
 * instead of inlining every connector schema in each request (the same switch the Bedrock paths set through
 * codexToolSearch in agent/chat-runner.js). Vercel's catalog is served here as the provider's `model_catalog_url`,
 * so this entry is the catalog Codex reads.
 */
export function vercelCodexToolCatalog(entries: readonly CodexCatalogEntry[], offered: ReadonlySet<string>) {
  return entries.filter(entry => offered.has(entry?.slug)).map(entry => {
    // The narrow type hides the remote JSON's other keys, but they are read here to be filtered out.
    const source = entry as unknown as Record<string, unknown>;
    const served: Record<string, unknown> = {};
    for (const field of CODEX_CATALOG_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(source, field)) served[field] = source[field];
    }
    return {
      ...served,
      // Fixed Termag capabilities; never inherited from the public catalog.
      shell_type: 'shell_command',
      apply_patch_tool_type: 'freeform',
      use_responses_lite: false,
      supports_search_tool: true,
      // Decode-required presence fields, Termag's own values; never the public catalog's prompts (see above).
      experimental_supported_tools: CODEX_EXPERIMENTAL_SUPPORTED_TOOLS,
      base_instructions: CODEX_BASE_INSTRUCTIONS,
    };
  });
}
