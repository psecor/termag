import { expect, it } from 'vitest';
import type { VercelModelDetails } from '../services/api';
import { sortVercelModels, type VercelModelSort } from './vercelModelSort';

const models: { id: string; label: string; context?: number; details?: VercelModelDetails }[] = [
  { id: 'example/unknown', label: 'Unknown' },
  { id: 'vercel:example/fast', label: 'Fast', context: 128_000, details: { pricing: { input: 2, output: 0 } } },
  { id: 'example/long', label: 'Long', context: 1_000_000, details: { pricing: { input: 0, output: 4 } } },
];
const performance = {
  'example/fast': { tokensPerSecond: 80, firstTokenMs: 500 },
  'example/long': { tokensPerSecond: 46, firstTokenMs: 300 },
};

it.each<{ sort: VercelModelSort; first: string }>([
  { sort: 'input', first: 'Long' },
  { sort: 'output', first: 'Fast' },
  { sort: 'speed', first: 'Fast' },
  { sort: 'latency', first: 'Long' },
  { sort: 'context', first: 'Long' },
])('sorts by $sort and puts missing values last', ({ sort, first }) => {
  const result = sortVercelModels(models, sort, performance, model => model.details);
  expect(result[0].label).toBe(first);
  expect(result.at(-1)?.label).toBe('Unknown');
  expect(models[0].label).toBe('Unknown');
});
