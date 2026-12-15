import { describe, expect, it } from 'vitest';
import { backendWords, compareView, savingWords } from './spendCompare';

const COMPARE = {
  classes: { input: 0.8, cacheRead: 16, cacheWrite: 28, output: 8 },
  alt: [
    { model: 'us.anthropic.claude-opus-5-5', label: 'Opus 5.5', backend: null, usd: 52.8 },
    { model: 'us.anthropic.claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null, usd: 34.4 },
    { model: 'accounts/fireworks/models/glm-5p3-flash', label: 'GLM 5.3 Flash', backend: 'fireworks', usd: 3.15 },
  ],
};

describe('compareView', () => {
  it('lists the classes cache first, with their shares, and only the models that cost less, in the picker\'s order', () => {
    const v = compareView(52.8, COMPARE)!;
    expect(v.classes.map(c => [c.label, c.usd])).toEqual([['Cache reads', 16], ['Cache writes', 28], ['Output', 8], ['Fresh input', 0.8]]);
    expect(v.classes[1].share).toBeCloseTo(28 / 52.8, 9);
    expect(v.alts.map(a => a.label)).toEqual(['Sonnet 5.5', 'GLM 5.3 Flash']);
    expect(savingWords(v.alts[0].saving)).toBe('−35%');
    expect(savingWords(v.alts[1].saving)).toBe('−94%');
    // A saving that rounds to no percent still reads as one.
    expect(savingWords(0.004)).toBe('−<1%');
  });

  it('drops a class that cost nothing, and a model within half a cent of the figure', () => {
    const v = compareView(10, { classes: { input: 0, cacheRead: 10, cacheWrite: 0, output: 0 }, alt: [{ model: 'm', label: 'M', backend: null, usd: 9.996 }] })!;
    expect(v.classes.map(c => c.key)).toEqual(['cacheRead']);
    expect(v.alts).toEqual([]);
  });

  it('is null without a comparison or a figure', () => {
    expect(compareView(10, undefined)).toBeNull();
    expect(compareView(0, COMPARE)).toBeNull();
  });
});

describe('backendWords', () => {
  it('names Fireworks, and nothing for the default backend', () => {
    expect(backendWords('fireworks')).toBe('Fireworks');
    expect(backendWords(null)).toBeNull();
  });
});
