import { describe, it, expect, vi } from 'vitest';

// The guard prices both sides of a comparison at the bucket's own date, so a
// dated price table (T4a) behind services/usageSpend.ts prices the right day.
const days: string[] = [];
vi.mock('./usageSpend', () => ({ priceRow: (row: { output: number }, day: string) => { days.push(day); return row.output; } }));
const { mayReplace, largerSet } = await import('./tokenUsageGuard');

const t = (output: number) => ({ input: 0, output, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0 });
const set = (output: number) => ({ day: t(output), models: [{ model: 'm', backend: 'anthropic', day: t(output) }], scannerVersion: 1, filesHash: null, filesCount: null });

describe('the guard prices at the bucket\'s date', () => {
  it('mayReplace and largerSet hand the date to priceRow for both sides', () => {
    days.length = 0;
    mayReplace('claude', set(5), set(6), '2026-12-02');
    largerSet(set(5), set(6), '2025-01-03');
    expect(days).toEqual(['2026-12-02', '2026-12-02', '2025-01-03', '2025-01-03']);
  });
});
