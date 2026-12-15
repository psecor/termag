import type { VercelModelDetails, VercelModelPerformance } from '../services/api';

export const VERCEL_MODEL_SORTS = {
  catalog: 'Catalog order',
  name: 'Name A–Z',
  input: 'Lowest input price',
  output: 'Lowest output price',
  speed: 'Highest tokens/sec',
  latency: 'Lowest first-token latency',
  context: 'Largest context window',
  maxOutput: 'Largest output limit',
};

export type VercelModelSort = keyof typeof VERCEL_MODEL_SORTS;
export type VercelPerformanceByModel = Record<string, VercelModelPerformance>;

export const vercelPerformanceSort = (sort: VercelModelSort) => sort === 'speed' || sort === 'latency';

type SortableModel = { id: string; label: string; context?: number };

export function sortVercelModels<T extends SortableModel>(
  models: T[], sort: VercelModelSort, performance: VercelPerformanceByModel, details: (model: T) => VercelModelDetails | undefined,
): T[] {
  if (sort === 'catalog') return models;
  if (sort === 'name') return [...models].sort((a, b) => a.label.localeCompare(b.label));
  const rank = (model: T): number => {
    const info = details(model);
    const measured = performance[model.id.replace(/^(?:vercel|codex):/, '')];
    switch (sort) {
      case 'input': return info?.pricing?.input ?? Infinity;
      case 'output': return info?.pricing?.output ?? Infinity;
      case 'speed': return measured?.tokensPerSecond != null ? -measured.tokensPerSecond : Infinity;
      case 'latency': return measured?.firstTokenMs ?? Infinity;
      case 'context': return model.context != null ? -model.context : Infinity;
      case 'maxOutput': return info?.maxOutput != null ? -info.maxOutput : Infinity;
    }
  };
  return models.map(model => ({ model, rank: rank(model) }))
    .sort((a, b) => a.rank === b.rank ? 0 : a.rank - b.rank)
    .map(item => item.model);
}
