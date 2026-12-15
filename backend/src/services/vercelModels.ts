import type { ModelChoice } from './modelChoices';

export const VERCEL_ORIGIN = 'https://ai-gateway.vercel.sh';
export const VERCEL_MODELS_PATH = '/claude-code/v1/models';
export const VERCEL_CAPABILITY = 'vercel-gateway-v1';
const MODEL_ID = /^[a-z0-9-]+\/[a-z0-9._-]{1,120}$/;

export interface VercelModelDetails {
  description?: string;
  maxOutput?: number;
  tags?: string[];
  pricing?: { input?: number; output?: number; varies?: boolean };
  unavailableReason?: 'no-zdr' | 'no-training-protection';
  providerDependent?: boolean;
  privacyEligible?: boolean;
}

export interface VercelModel extends ModelChoice {
  claudeCodeId: string;
}

// Keep the pilot's models usable if the first catalog request fails. They carry the same eligibility the live catalog
// gives them, so a Codex-on-Vercel picker and in-flight Responses calls still see them (vercelCodexModels requires
// privacyEligible and a `tool-use` tag; without these a cold miss offered no Codex model at all).
const FALLBACK_MODELS: VercelModel[] = [
  { id: 'anthropic/claude-sonnet-5.5', label: 'Sonnet 5.5', context: 1_000_000 },
  { id: 'anthropic/claude-haiku-5.5', label: 'Haiku 5.5', context: 1_000_000 },
  { id: 'moonshotai/kimi-k3', label: 'Kimi K3', context: 1_000_000 },
  { id: 'meta/muse-ember', label: 'Muse Ember', context: 1_048_576 },
].map(model => ({
  ...model, claudeCodeId: `claude-code/${model.id}[1m]`,
  vercel: { privacyEligible: true, tags: ['tool-use'] },
}));
export const VERCEL_DEFAULT_MODEL = FALLBACK_MODELS[0].id;

/** Claude Code adds a display prefix and optional context suffix. */
export function vercelModel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const model = value.replace(/^claude-code\//, '').replace(/\[1m\]$/, '');
  return model === model.trim() && MODEL_ID.test(model) ? model : null;
}

function tokenLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Vercel's public catalog gives base USD prices per token. */
function tokenPrice(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?(?:e-?\d+)?$/i.test(value)) return undefined;
  const price = Number(value) * 1_000_000;
  return Number.isFinite(price) ? price : undefined;
}

function modelDetails(row: {
  description?: unknown; max_tokens?: unknown; tags?: unknown; pricing?: unknown; zdr?: unknown; no_training?: unknown;
}): VercelModelDetails {
  const description = typeof row.description === 'string' ? row.description.trim().slice(0, 1200) : undefined;
  const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string' && /^[a-z-]{1,40}$/.test(tag)) : [];
  const raw = row.pricing as { input?: unknown; output?: unknown; varies_by_provider?: unknown; input_tiers?: unknown; output_tiers?: unknown } | null;
  const input = tokenPrice(raw?.input);
  const output = tokenPrice(raw?.output);
  const pricing = input != null || output != null ? {
    input, output, varies: raw?.varies_by_provider === true || Array.isArray(raw?.input_tiers) || Array.isArray(raw?.output_tiers),
  } : undefined;
  return {
    description, maxOutput: tokenLimit(row.max_tokens), tags, pricing,
    unavailableReason: row.zdr === 'none' ? 'no-zdr' : row.no_training === 'none' ? 'no-training-protection' : undefined,
    providerDependent: row.zdr === 'some' || row.no_training === 'some',
    privacyEligible: (row.zdr === 'all' || row.zdr === 'some') && (row.no_training === 'all' || row.no_training === 'some'),
  };
}

export function parseVercelCatalog(value: unknown): VercelModel[] {
  const data = (value as { data?: unknown[] } | null)?.data;
  if (!Array.isArray(data)) return [];
  const models = new Map<string, VercelModel>();
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Parameters<typeof modelDetails>[0] & {
      id?: string; type?: string; display_name?: string; name?: string; context_window?: unknown;
    };
    const id = vercelModel(row.id);
    if (!id || (row.type && row.type !== 'language') || models.has(id)) continue;
    const label = [row.display_name, row.name].find(name => typeof name === 'string' && name.trim())?.trim().slice(0, 200) ?? id;
    const context = tokenLimit(row.context_window);
    const claudeCodeId = `claude-code/${id}${row.id?.endsWith('[1m]') ? '[1m]' : ''}`;
    models.set(id, { id, label, claudeCodeId, ...(context ? { context } : {}), vercel: modelDetails(row) });
  }
  return [...models.values()];
}

const CATALOG_TTL = 5 * 60_000;
const RETRY_TTL = 30_000;

/** One refresh at a time. An outage keeps the last usable catalog. */
export function createVercelCatalog(fetcher: typeof fetch = (...args) => fetch(...args), now = Date.now) {
  let models: readonly VercelModel[] = FALLBACK_MODELS;
  let expires = 0;
  let pending: Promise<readonly VercelModel[]> | undefined;
  async function refresh() {
    try {
      const response = await fetcher(VERCEL_ORIGIN + VERCEL_MODELS_PATH, { redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (!response.ok) throw new Error(`Vercel catalog HTTP ${response.status}`);
      const catalog = parseVercelCatalog(await response.json());
      if (!catalog.length) throw new Error('Empty Vercel catalog');
      models = catalog;
      expires = now() + CATALOG_TTL;
    } catch {
      expires = now() + RETRY_TTL;
    }
    return models;
  }
  return () => {
    if (now() < expires) return Promise.resolve(models);
    return pending ??= refresh().finally(() => { pending = undefined; });
  };
}

export const vercelCatalog = createVercelCatalog();

export async function vercelLaunchModel(model: string | null | undefined) {
  const id = vercelModel(model ?? VERCEL_DEFAULT_MODEL);
  const entry = id && (await vercelCatalog()).find(candidate => candidate.id === id);
  if (!entry || entry.vercel?.unavailableReason) return null;
  // Keep auxiliary requests on the selected model. Pass its display ID without
  // putting the full catalog into tmux or a box's launch command.
  const { label, claudeCodeId } = entry;
  const models = Buffer.from(JSON.stringify([{ id: entry.id, label, claudeCodeId }]), 'utf8').toString('base64');
  return { model: entry.id, fastModel: entry.id, context: entry.context, models };
}
