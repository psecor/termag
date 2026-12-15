// The month chart's date labels: on a narrow chart, the ones that would overlap are dropped.
import { describe, expect, it } from 'vitest';
import { fittingTicks } from './UsageChart';

describe('fittingTicks', () => {
  it('keeps every date on a wide chart', () => {
    // 760px, a 30-day month: day 0, 7, 14, 21 and the last day.
    const xs = [0, 7, 14, 21, 29].map(d => 44 + 702 * (d / 30));
    expect(fittingTicks(xs)).toEqual([0, 1, 2, 3, 4]);
  });

  it('drops the ones that would overlap on a phone, keeping the first and the last', () => {
    // A 200px plot in a 28-day February: day 21's label (Feb 22) would run into the last (Feb 28).
    const xs = [0, 7, 14, 21, 27].map(d => 44 + 200 * (d / 28));
    const kept = fittingTicks(xs);
    expect(kept[0]).toBe(0);
    expect(kept[kept.length - 1]).toBe(4);
    expect(kept).not.toContain(3);
    // No two kept labels overlap (40px labels: the first starts at its tick, the last ends at its own, the rest centre).
    const span = (i: number) => i === 0 ? [xs[i], xs[i] + 40] : i === 4 ? [xs[i] - 40, xs[i]] : [xs[i] - 20, xs[i] + 20];
    for (let k = 1; k < kept.length; k++) expect(span(kept[k])[0]).toBeGreaterThanOrEqual(span(kept[k - 1])[1]);
  });

  it('keeps only the first on a chart too narrow for both ends', () => {
    expect(fittingTicks([10, 60, 90])).toEqual([0]);
    expect(fittingTicks([10, 96])).toEqual([0, 1]);
    expect(fittingTicks([10, 80])).toEqual([0]);
  });
});
