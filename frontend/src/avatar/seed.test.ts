import { describe, expect, it } from 'vitest';
import { hash32, pick, seededRng } from './seed';

describe('seededRng', () => {
  it('gives the same sequence for the same seed, and a different one for another', () => {
    const a = seededRng('Kit'), b = seededRng('Kit'), c = seededRng('Kat');
    const take = (r: () => number) => Array.from({ length: 8 }, r);
    const seqA = take(a);
    expect(take(b)).toEqual(seqA);
    expect(take(c)).not.toEqual(seqA);
    for (const v of seqA) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThan(1); }
  });

  // The designer's astro3d.js draws with exactly this hash and generator; if
  // these change, every name gets a different avatar than the approved ones.
  it('is pinned to the values the approved heads were seeded with', () => {
    expect(hash32('Kit')).toBe(3523001303);
    const r = seededRng('Kit');
    expect([r(), r()].map(v => v.toFixed(6))).toEqual(['0.502141', '0.938553']);
  });
});

describe('pick', () => {
  it('draws exactly one value whatever the options', () => {
    let n = 0;
    const counting = () => { n++; return 0.5; };
    pick(counting, ['a', 'b', 'c']);
    pick(counting, ['a', 'b'], [1, 3]);
    expect(n).toBe(2);
  });

  it('follows the weights', () => {
    const r = seededRng('weights');
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 4000; i++) counts[pick(r, ['a', 'b'] as const, [7, 3])]++;
    expect(counts.a / 4000).toBeGreaterThan(0.66);
    expect(counts.a / 4000).toBeLessThan(0.74);
  });

  it('never picks a zero-weight option', () => {
    const r = seededRng('zero');
    for (let i = 0; i < 500; i++) expect(pick(r, ['a', 'b', 'c'], [1, 0, 1])).not.toBe('b');
  });

  it('rejects mismatched weights and empty options', () => {
    expect(() => pick(seededRng('x'), ['a', 'b'], [1])).toThrow();
    expect(() => pick(seededRng('x'), [])).toThrow();
  });
});
