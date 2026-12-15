import { VERCEL_ORIGIN, type VercelModel } from './vercelModels';

interface ModelPerformance {
  tokensPerSecond?: number;
  firstTokenMs?: number;
}

type PerformanceByModel = Record<string, ModelPerformance>;
interface PerformanceResult {
  models: PerformanceByModel;
  refreshAfterMs: number;
}
const REFRESH_MS = 15 * 60_000;
const RETRY_MS = 60_000;
const CONCURRENT_REQUESTS = 8;
const DEADLINE_MS = 15_000;

function positiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function parseVercelPerformance(value: unknown): ModelPerformance {
  const result: ModelPerformance = {};
  const endpoints = (value as { data?: { endpoints?: unknown } } | null)?.data?.endpoints;
  if (!Array.isArray(endpoints)) return result;
  for (const endpoint of endpoints) {
    if (endpoint?.has_zdr !== true || endpoint.has_no_training !== true) continue;
    if (endpoint.status != null && endpoint.status !== 0) continue;
    const speed: unknown = endpoint.throughput_last_1h?.p50;
    const latency: unknown = endpoint.latency_last_1h?.p50;
    if (positiveNumber(speed)) result.tokensPerSecond = Math.max(result.tokensPerSecond ?? 0, speed);
    if (positiveNumber(latency)) result.firstTokenMs = Math.min(result.firstTokenMs ?? Infinity, latency);
  }
  return result;
}

/** Fetch public route metrics only when a picker requests performance sorting. */
export function createVercelPerformance(fetcher: typeof fetch = (...args) => fetch(...args), now = Date.now, deadlineMs = DEADLINE_MS) {
  let cached: PerformanceByModel | undefined;
  let expires = 0;
  let pending: Promise<PerformanceResult> | undefined;
  // Where the next refresh's queue starts. A catalog too large for one deadline measures
  // its tail on the next refresh instead of re-reading the same head and never reaching it.
  let cursor = 0;

  function result(models: PerformanceByModel): PerformanceResult {
    return { models, refreshAfterMs: Math.max(0, expires - now()) };
  }

  async function refresh(models: readonly VercelModel[]) {
    const eligible = models.filter(model => !model.vercel?.unavailableReason);
    const deadline = AbortSignal.timeout(deadlineMs);
    const start = eligible.length ? cursor % eligible.length : 0;
    const queue = [...eligible.slice(start), ...eligible.slice(0, start)].values();
    const latest: PerformanceByModel = {};
    let checked = 0;
    let started = 0;
    async function worker() {
      for (const { id } of queue) {
        if (deadline.aborted) return;
        started++;
        try {
          const response = await fetcher(`${VERCEL_ORIGIN}/v1/models/${id}/endpoints`, {
            redirect: 'error', signal: AbortSignal.any([deadline, AbortSignal.timeout(3000)]),
          });
          if (response.ok) {
            const metrics = parseVercelPerformance(await response.json());
            if (metrics.tokensPerSecond != null || metrics.firstTokenMs != null) latest[id] = metrics;
            checked++;
          } else {
            await response.body?.cancel();
          }
        } catch {
          // Keep successfully measured models sortable when individual lookups time out.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENT_REQUESTS, eligible.length) }, worker));
    cursor = eligible.length ? (start + started) % eligible.length : 0;
    expires = now() + (checked === eligible.length ? REFRESH_MS : RETRY_MS);
    // A complete refresh is authoritative. A partial one (a timeout or the deadline) merges into
    // the last snapshot instead of replacing it, so a model it did not re-measure keeps its numbers.
    if (checked === eligible.length) cached = latest;
    else if (checked > 0) cached = { ...(cached ?? {}), ...latest };
    if (!cached) throw new Error('Vercel performance metrics unavailable.');
    return result(cached);
  }

  return (models: readonly VercelModel[]) => {
    if (now() < expires) return cached ? Promise.resolve(result(cached)) : Promise.reject(new Error('Vercel performance metrics unavailable.'));
    return pending ??= refresh(models).finally(() => { pending = undefined; });
  };
}

export const vercelPerformance = createVercelPerformance();
