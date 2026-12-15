import { describe, it, expect } from 'vitest';
import { fillTrend, reasonKey, shapeByKind, shapeEvents, trendBucket } from './previewAdoption';
import { parseRange, type Range } from './range';

// The pure halves of the preview adoption report (previewAdoption.ts); its SQL
// is previewAdoption.integration.test.ts, against Postgres.
const NOW = new Date('2026-11-17T12:00:00Z');

describe('trend buckets', () => {
  it('days up to 62 days, Monday weeks beyond', () => {
    expect(trendBucket({ days: 30 })).toBe('day');
    expect(trendBucket({ days: 63 })).toBe('week');
  });
  it('fills every bucket of the range, each kind zero until counted, and ignores unknown kinds', () => {
    const r = parseRange({ range: '7d' }, NOW) as Range;
    const pts = fillTrend(r, [{ bucket: '2026-11-12', kind: 'pr', n: 2 }, { bucket: '2026-11-12', kind: 'bogus', n: 9 }, { bucket: '2026-10-01', kind: 'pr', n: 9 }]);
    expect(pts).toHaveLength(7);
    expect(pts[1]).toEqual({ bucket: '2026-11-12', person: 0, open: 0, pr: 2, preview: 0 });
    expect(pts.reduce((a, p) => a + p.pr, 0)).toBe(2);
  });
  it('a long range starts at the Monday of its first week', () => {
    const r = parseRange({ from: '2026-08-05', to: '2026-11-17' }, NOW) as Range; // a Wednesday
    const pts = fillTrend(r, [{ bucket: '2026-08-03', kind: 'open', n: 1 }]);
    expect(pts[0]).toEqual({ bucket: '2026-08-03', person: 0, open: 1, pr: 0, preview: 0 });
    expect(pts[pts.length - 1].bucket).toBe('2026-11-16');
  });
});

describe('reasons', () => {
  it('groups a message under its prefix and names an empty one', () => {
    expect(reasonKey('guest-stack: the dev stack is down')).toBe('guest-stack');
    expect(reasonKey('checkout-moved')).toBe('checkout-moved');
    expect(reasonKey(null)).toBe('unknown');
    expect(reasonKey('  ')).toBe('unknown');
  });
});

describe('shaping', () => {
  it('the ROLLUP total is the all row, distinct across kinds', () => {
    const k = shapeByKind([
      { kind: 'person', shares: 2, sharers: 1, projects: 1, prs: 0, opened: 1, opens: 3, median: 59.6 },
      { kind: 'pr', shares: 1, sharers: 1, projects: 1, prs: 1, opened: 0, opens: 0, median: null },
      { kind: null, shares: 3, sharers: 1, projects: 1, prs: 1, opened: 1, opens: 3, median: 59.6 },
    ]);
    expect(k.all).toEqual({ shares: 3, sharers: 1, projects: 1, prs: 1, opened: 1, opens: 3, medianFirstOpenSec: 60 });
    expect(k.open.shares).toBe(0);
    expect(k.pr.medianFirstOpenSec).toBeNull();
  });
  it('splits owner opens off, counts a revoke as an end and both viewer removals together', () => {
    const e = shapeEvents([
      { source: 'share', kind: 'opened', reason: null, own: false, n: 4 },
      { source: 'link', kind: 'opened', reason: null, own: true, n: 1 },
      { source: 'link', kind: 'opened', reason: null, own: null, n: 2 }, // no actor: not the owner
      { source: 'share', kind: 'revoked', reason: null, own: true, n: 1 },
      { source: 'share', kind: 'ended', reason: 'merged', own: null, n: 2 },
      { source: 'link', kind: 'ended', reason: 'expired', own: null, n: 1 },
      { source: 'share', kind: 'viewer-revoked', reason: null, own: true, n: 1 },
      { source: 'link', kind: 'viewer-removed', reason: null, own: true, n: 1 },
      { source: 'share', kind: 'refused', reason: 'guest-stack: down', own: false, n: 1 },
      { source: 'share', kind: 'refused', reason: 'guest-stack: busy', own: false, n: 2 },
    ]);
    expect(e.opens).toBe(6);
    expect(e.ownerOpens).toBe(1);
    expect(e.viewerRemovals).toBe(2);
    expect(e.ends).toEqual([{ key: 'merged', source: 'share', n: 2 }, { key: 'expired', source: 'link', n: 1 }, { key: 'revoked', source: 'share', n: 1 }]);
    expect(e.refused).toEqual([{ key: 'guest-stack', source: 'share', n: 3 }]);
  });
});
