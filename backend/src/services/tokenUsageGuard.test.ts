import { describe, it, expect } from 'vitest';
import { mayReplace, largerSet, priceModels, UNVERSIONED_SCANNER, type GuardSet, type GuardTokens, type GuardModel } from './tokenUsageGuard';
import { isPriced, priceRow } from './usageSpend';

// One test per path that lowers a priced day on main
// (fix 4), at the decision level; tokenUsageSampler.integration.test.ts
// runs the same paths through Postgres.

const t = (p: Partial<GuardTokens> = {}): GuardTokens => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, ...p });
const m = (model: string, p: Partial<GuardTokens>, backend = 'anthropic'): GuardModel => ({ model, backend, day: t(p) });
const sumOf = (ms: GuardModel[]) => ms.reduce((a, x) => t({ input: a.input + x.day.input, output: a.output + x.day.output, cacheRead: a.cacheRead + x.day.cacheRead, cacheCreate: a.cacheCreate + x.day.cacheCreate, cacheCreate1h: a.cacheCreate1h + x.day.cacheCreate1h, reasoning: a.reasoning + x.day.reasoning }), t());
const set = (models: GuardModel[], extra: Partial<GuardSet> = {}): GuardSet => ({ day: sumOf(models), models, scannerVersion: UNVERSIONED_SCANNER, filesHash: null, filesCount: extra.filesHash ? 1 : null, ...extra });
const OPUS = 'claude-opus-5-5';
const HAIKU = 'claude-haiku-5-5';

describe('mayReplace', () => {
  it('writes anything over nothing stored', () => {
    expect(mayReplace('claude', { day: null, models: [], scannerVersion: 1, filesHash: null, filesCount: null }, set([m(OPUS, { output: 1 })]))).toMatchObject({ replace: true, reason: 'nothing-stored' });
  });

  it('writes a set that only grows (today\'s day, a subagent fold)', () => {
    const old = set([m(OPUS, { input: 10, output: 5 })]);
    expect(mayReplace('claude', old, set([m(OPUS, { input: 10, output: 5 })]))).toMatchObject({ replace: true, reason: 'not-lower' });
    expect(mayReplace('claude', old, set([m(OPUS, { input: 10, output: 50 }), m('claude-fable-5-2', { output: 9 })]))).toMatchObject({ replace: true });
  });

  it('prune: a day that lost a session file keeps its stored set', () => {
    const old = set([m(OPUS, { input: 100, output: 100 })]);
    expect(mayReplace('claude', old, set([m(OPUS, { input: 40, output: 30 })]))).toMatchObject({ replace: false, reason: 'category-lower' });
  });

  it('model-set shrink: a model the scan no longer names keeps the whole set', () => {
    const old = set([m(OPUS, { output: 100 }), m(HAIKU, { output: 10 })]);
    expect(mayReplace('claude', old, set([m(OPUS, { output: 100 })]))).toMatchObject({ replace: false, reason: 'category-lower' });
  });

  it('a lower day row alone (an agent from before the model split) is refused', () => {
    const old: GuardSet = { day: t({ input: 50 }), models: [], scannerVersion: 1, filesHash: null, filesCount: null };
    expect(mayReplace('mistral', old, { ...old, day: t({ input: 49 }) })).toMatchObject({ replace: false });
    expect(mayReplace('mistral', old, { ...old, day: t({ input: 51 }) })).toMatchObject({ replace: true });
  });

  it('refuses a same-token-total swap of expensive tokens for cheap ones', () => {
    // 1M Opus output for 1M Haiku output: every category total is equal, spend is not.
    const old = set([m(OPUS, { output: 1_000_000 })]);
    const next = set([m(HAIKU, { output: 1_000_000 })]);
    expect(mayReplace('claude', old, next)).toMatchObject({ replace: false, reason: 'priced-lower' });
  });

  it('reclassification: the same tokens under a new key replace the set whole, so nothing counts twice', () => {
    // #2500 moves `auto` from the default backend to `fireworks`: both unpriced, same tokens.
    const old = set([m('auto', { input: 500 }, 'anthropic')]);
    expect(mayReplace('claude', old, set([m('auto', { input: 500 }, 'fireworks')]))).toMatchObject({ replace: true });
    // Moving priced tokens to an unpriced model lowers spend, so it is refused.
    const priced = set([m('accounts/fireworks/models/glm-5p3-flash', { input: 1_000_000 }, 'fireworks')]);
    expect(mayReplace('claude', priced, set([m('auto', { input: 1_000_000 }, 'fireworks')]))).toMatchObject({ replace: false, reason: 'priced-lower' });
  });

  it('a higher scannerVersion over the same files may lower a Claude day', () => {
    const old = set([m(OPUS, { output: 200 })], { filesHash: 'h1' });
    expect(mayReplace('claude', old, set([m(OPUS, { output: 100 })], { scannerVersion: 2, filesHash: 'h1' }))).toMatchObject({ replace: true, reason: 'newer-scanner-same-files' });
  });

  it('a higher scannerVersion whose parser zeros one file\'s contribution still lowers it: the file stays in the hash', () => {
    // Two files on the day; the fix stops counting file b's lines, but b still has a line that day.
    const old = set([m(OPUS, { output: 300 })], { filesHash: 'a+b' });
    const next = set([m(OPUS, { output: 100 })], { scannerVersion: 2, filesHash: 'a+b' });
    expect(mayReplace('claude', old, next).replace).toBe(true);
  });

  it('a higher scannerVersion does not lower a day that lost one session file while others remain', () => {
    const old = set([m(OPUS, { output: 300 })], { filesHash: 'a+b' });
    expect(mayReplace('claude', old, set([m(OPUS, { output: 100 })], { scannerVersion: 2, filesHash: 'a' })).replace).toBe(false);
  });

  it('a higher scannerVersion never lowers a vibe, Codex or pi day, nor a day with an empty hash', () => {
    for (const provider of ['mistral', 'codex', 'pi']) {
      const old = set([m('x', { input: 300 })], { filesHash: 'h' });
      expect(mayReplace(provider, old, set([m('x', { input: 1 })], { scannerVersion: 9, filesHash: 'h' })).replace, provider).toBe(false);
    }
    for (const [a, b] of [[null, null], ['', ''], ['h', null], [null, 'h']] as const) {
      const old = set([m(OPUS, { output: 300 })], { filesHash: a });
      expect(mayReplace('claude', old, set([m(OPUS, { output: 1 })], { scannerVersion: 2, filesHash: b })).replace, `${a}/${b}`).toBe(false);
    }
  });

  it('a higher scannerVersion over the same hash proves nothing when either side counts 0 files or none', () => {
    for (const [a, b] of [[0, 1], [1, 0], [null, 1], [1, null], [0, 0]] as const) {
      const old = set([m(OPUS, { output: 300 })], { filesHash: 'h', filesCount: a });
      expect(mayReplace('claude', old, set([m(OPUS, { output: 1 })], { scannerVersion: 2, filesHash: 'h', filesCount: b })).replace, `${a}/${b}`).toBe(false);
    }
  });

  it('the first versioned scan is not "newer" than rows backfilled to version 1', () => {
    const backfilled = set([m(OPUS, { output: 300 })], { scannerVersion: 1, filesHash: 'h' });
    expect(mayReplace('claude', backfilled, set([m(OPUS, { output: 100 })], { scannerVersion: 1, filesHash: 'h' })).replace).toBe(false);
  });
});

describe('pricing for the guard', () => {
  it('prices listed models, and counts unpriced ones (Fireworks Auto, an unknown Fireworks id) at $0, never the fallback', () => {
    expect(isPriced(OPUS)).toBe(true);
    expect(isPriced('accounts/fireworks/models/glm-5p3-flash')).toBe(true);
    expect(isPriced('auto')).toBe(false);
    expect(isPriced('accounts/fireworks/models/not-a-model')).toBe(false);
    expect(priceRow({ model: 'auto', input: 1, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 }, '2026-12-02')).toBeNull();
    expect(priceModels([m('auto', { input: 1_000_000, output: 1_000_000 })])).toBe(0);
    expect(priceModels([m(OPUS, { output: 1_000_000 })])).toBeCloseTo(20, 9);
  });
});

describe('T2: the 1-hour column', () => {
  it('a 1-hour write that drops is a lowered category, even with the same total cache writes', () => {
    const old = set([m(OPUS, { cacheCreate: 1000, cacheCreate1h: 600 })]);
    expect(mayReplace('claude', old, set([m(OPUS, { cacheCreate: 1000, cacheCreate1h: 0 })]))).toMatchObject({ replace: false, reason: 'category-lower', detail: 'cacheCreate1h 600 → 0' });
  });

  it('rows stored before T2 (1-hour 0) are replaced by the same tokens with the split', () => {
    const old = set([m(OPUS, { cacheCreate: 1000 })]);
    expect(mayReplace('claude', old, set([m(OPUS, { cacheCreate: 1000, cacheCreate1h: 600 })])).replace).toBe(true);
  });

  it('prices the 1-hour share at 2 × input and the rest at 1.25 × input', () => {
    // Opus 5.5: $4 input → $5 5-minute writes, $8 1-hour writes, per million.
    expect(priceRow({ model: OPUS, input: 0, output: 0, cacheRead: 0, cacheCreate: 1_000_000, cacheCreate1h: 600_000, reasoning: 0 }, '2026-12-02')).toBeCloseTo(0.4 * 5 + 0.6 * 8, 9);
  });
});

describe('Codex buckets are priced by the bucket\'s provider (T4)', () => {
  const SOL = 'us.openai.gpt-6.2-sol';
  it('priceModels prices a Codex set with its Bedrock card, net of cached input, only when told the provider', () => {
    const models = [m(SOL, { input: 600_000, output: 35_000, cacheRead: 300_000 }, 'bedrock')];
    expect(priceModels(models, '2026-12-02', 'codex')).toBeCloseTo(1.078, 9);
    expect(priceModels(models, '2026-12-02')).toBe(0);
  });
  it('mayReplace refuses a Codex rescan that moves input into cached input (same input, priced lower), and writes one that only grows', () => {
    const old = set([m(SOL, { input: 600_000, output: 35_000, cacheRead: 300_000 }, 'bedrock')]);
    const moved = set([m(SOL, { input: 600_000, output: 35_000, cacheRead: 400_000 }, 'bedrock')]);
    expect(mayReplace('codex', old, moved)).toMatchObject({ replace: false, reason: 'priced-lower' });
    const grown = set([m(SOL, { input: 700_000, output: 35_000, cacheRead: 300_000 }, 'bedrock')]);
    expect(mayReplace('codex', old, grown)).toMatchObject({ replace: true, reason: 'not-lower' });
  });
  it('largerSet compares two Codex names for a day in dollars at the Codex card', () => {
    const net = set([m(SOL, { input: 600_000, cacheRead: 0 }, 'bedrock')]); // $1.32
    const cached = set([m(SOL, { input: 700_000, cacheRead: 600_000 }, 'bedrock')]); // $0.22 + $0.066
    expect(largerSet(net, cached, '2026-12-02', 'codex')).toBe(true);
    // Unpriced (no provider), the one with more tokens wins instead.
    expect(largerSet(net, cached, '2026-12-02')).toBe(false);
  });
});

describe('largerSet (a rename\'s two names for one day)', () => {
  it('more dollars wins, then more tokens; a tie keeps the one in place', () => {
    const big = set([m(OPUS, { output: 100 })]);
    const small = set([m(OPUS, { output: 50 })]);
    expect(largerSet(big, small)).toBe(true);
    expect(largerSet(small, big)).toBe(false);
    expect(largerSet(big, big)).toBe(false);
    const unpricedMore = set([m('auto', { input: 9 })]);
    const unpricedLess = set([m('auto', { input: 3 })]);
    expect(largerSet(unpricedMore, unpricedLess)).toBe(true);
  });
});

describe('totalTokens', () => {
  it('does not add the 1-hour writes on top of the cache writes they are part of', async () => {
    const { totalTokens } = await import('./tokenUsageGuard');
    expect(totalTokens(t({ input: 1, cacheCreate: 10, cacheCreate1h: 6 }))).toBe(11);
  });
});
