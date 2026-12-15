import { describe, it, expect } from 'vitest';
import { concentration, coreThreshold, distribution, percentile, median, parseChoice, VIEWS } from './stats';

describe('percentile', () => {
  it('interpolates like percentile_cont', () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBeCloseTo(9.55);
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([], 0.5)).toBe(0);
  });
});

describe('distribution', () => {
  it('summarises PRs per person over people with at least one', () => {
    expect(distribution([0, 1, 1, 2, 4, 12])).toEqual({ contributors: 5, p50: 2, p95: 10.4, mean: 4, max: 12 });
  });
  it('is all zeros with no contributors', () => {
    expect(distribution([0, 0])).toEqual({ contributors: 0, p50: 0, p95: 0, mean: 0, max: 0 });
  });
});

describe('concentration', () => {
  // The termag 1-day row of 2026-11-17: two people with 31 of 37 PRs, six with one each.
  const day = [17, 14, 1, 1, 1, 1, 1, 1];
  it('finds the fewest people with 80% of the PRs, and the rest', () => {
    expect(concentration(day)).toEqual({ core: 2, corePrs: 31, occasional: 6, occasionalPrs: 6, effective: 2.8, top2Share: 31 / 37 });
  });
  it('counts everyone tied at the cut-off as core', () => {
    // 5 + 5 = 10 of 15 is short of 80%; the third 5 reaches it, so all three are core.
    expect(concentration([5, 5, 5])).toMatchObject({ core: 3, occasional: 0, effective: 3 });
    expect(coreThreshold([9, 3, 3, 1])).toBe(3);
    expect(concentration([9, 3, 3, 1])).toMatchObject({ core: 3, corePrs: 15, occasional: 1, occasionalPrs: 1 });
  });
  it('is one person when one person has 80%', () => {
    expect(concentration([8, 1, 1])).toMatchObject({ core: 1, occasional: 2, top2Share: 0.9 });
    expect(concentration([4])).toEqual({ core: 1, corePrs: 4, occasional: 0, occasionalPrs: 0, effective: 1, top2Share: 1 });
  });
  it('ignores zeros (a team roster) and is all zeros with no PRs', () => {
    expect(concentration([0, 3, 0, 1])).toMatchObject({ core: 2, effective: 1.6 });
    expect(concentration([0, 0])).toEqual({ core: 0, corePrs: 0, occasional: 0, occasionalPrs: 0, effective: 0, top2Share: 0 });
    expect(coreThreshold([])).toBe(0);
  });
});

describe('median and parseChoice', () => {
  it('medians sizes', () => { expect(median([30, 10, 20])).toBe(20); expect(median([])).toBe(0); });
  it('defaults when absent and rejects unknown values', () => {
    expect(parseChoice(undefined, VIEWS, 'credited')).toBe('credited');
    expect(parseChoice('humans', VIEWS, 'credited')).toBe('humans');
    expect(parseChoice('robots', VIEWS, 'credited')).toBeNull();
    expect(parseChoice(['humans'], VIEWS, 'credited')).toBeNull();
  });
});
