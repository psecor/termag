import { describe, it, expect } from 'vitest';
import { codexBedrockUsd, codexFireworksUsd, estimateUsd, eventModelName, FALLBACK_PRICE, FIREWORKS_MODELS, FIREWORKS_PRICES, FIREWORKS_ROUTER_IDS, fireworksServingPrice, isFireworksModelId, isFireworksRouterId, isUnpricedFireworksRouter, isRepriced, priceFor, usdAt } from './modelPricing';

it('prices Claude Bedrock profiles at their existing rates under Codex at either request size', () => {
  const tokens = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheCreation: 0 };
  const models = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5-20251001-v1:0'];
  for (const name of models) {
    for (const long of [true, false]) {
      expect(codexBedrockUsd('bedrock', `us.anthropic.${name}`, long, tokens)).toBe(estimateUsd(name, tokens));
    }
  }
  expect(codexBedrockUsd('vercel', 'us.anthropic.claude-opus-5-5', false, tokens)).toBeNull();
  expect(codexBedrockUsd('bedrock', 'us.anthropic.claude-unknown', false, tokens)).toBeNull();
});

it('prices the measured US Ergo cache mix at the same rate in both context buckets', () => {
  const tokens = { input: 8, output: 184, cacheRead: 10_091, cacheCreation: 10_315 };
  const profile = 'us.amazon.ergo-1.0';
  // Two requests: $0.014443825 for the cold write plus $0.000688303 for the cache hit with a small write.
  expect(codexBedrockUsd('bedrock', profile, false, tokens)).toBeCloseTo(0.015132128, 10);
  expect(codexBedrockUsd('bedrock', profile, true, tokens)).toBeCloseTo(0.015132128, 10);
  expect(codexBedrockUsd('custom', profile, false, tokens)).toBeNull();
  expect(codexBedrockUsd('bedrock', 'global.amazon.ergo-1.0', false, tokens)).toBeNull();
});

describe('Codex on Fireworks', () => {
  const tokens = { input: 150_000, output: 100_000, cacheRead: 800_000, cacheCreation: 50_000 };
  const expected = (150_000 * 0.15 + 100_000 * 0.5 + 800_000 * 0.03 + 50_000 * 0.15) / 1e6;

  it('prices a direct model at its own Fireworks list row', () => {
    expect(codexFireworksUsd('accounts/fireworks/models/glm-5p3-flash', '', tokens)).toBeCloseTo(expected, 12);
    expect(codexFireworksUsd('glm-5p3-flash', '', tokens)).toBeCloseTo(expected, 12);
  });

  it('prices a direct model by its requested id even when the response names another spelling', () => {
    // The response's model is the serving model only for a router; a direct
    // request bills the model it named.
    expect(codexFireworksUsd('accounts/fireworks/models/glm-5p3-flash', 'accounts/fireworks/routers/glm-5p3-us', tokens)).toBeCloseTo(expected, 12);
    expect(codexFireworksUsd('glm-5p3-flash', 'glm-5p3', tokens)).toBeCloseTo(expected, 12);
  });

  it('prices Auto from the response serving model, never the router name', () => {
    for (const requested of ['auto', 'accounts/fireworks/routers/auto']) {
      expect(codexFireworksUsd(requested, 'accounts/fireworks/routers/glm-5p3-flash-us', tokens)).toBeCloseTo(expected, 12);
    }
  });

  it('leaves missing and unknown models unpriced, including object-property names', () => {
    for (const [requested, serving] of [
      ['auto', ''], ['auto', 'some-new-model'], ['auto', 'claude-opus-5-5'],
      ['accounts/fireworks/models/some-new-model', ''], ['constructor', ''],
    ]) expect(codexFireworksUsd(requested, serving, tokens)).toBeNull();
  });
});

describe('eventModelName', () => {
  it('names a span\'s model the way the api_request events do', () => {
    // Pairs seen on 2026-10-29: spans' model, events' model.
    expect(eventModelName('us.anthropic.claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(eventModelName('us.anthropic.claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(eventModelName('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(eventModelName('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(eventModelName('accounts/fireworks/models/kimi-k3')).toBe('accounts/fireworks/models/kimi-k3');
  });
});

describe('estimateUsd', () => {
  it('reproduces Claude Code\'s cost_usd for the api_request events it was checked against (2026-10-29)', () => {
    // Sums of the events' tokens and cost_usd by model, 00:00-20:00 UTC.
    const near = (model: string, t: [number, number, number, number], costUsd: number, tolerance: number) =>
      expect(Math.abs(estimateUsd(model, { input: t[0], output: t[1], cacheRead: t[2], cacheCreation: t[3] }) / costUsd - 1)).toBeLessThan(tolerance);
    near('claude-opus-5-5', [231_064, 14_647_921, 4_383_989_483, 196_387_969], 2164.0205, 0.01);
    near('anthropic.claude-haiku-4-5-20251001-v1:0', [727_641, 14_430, 54_587, 51_524], 0.8697, 0.001);
  });
  it('FALLBACK_PRICE is what Claude Code\'s cost_usd charged the gateway\'s Fireworks models (2026-10-29)', () => {
    const at = (t: [number, number, number, number]) => usdAt(FALLBACK_PRICE, { input: t[0], output: t[1], cacheRead: t[2], cacheCreation: t[3] });
    expect(Math.abs(at([399_100, 93_976, 16_850_866, 0]) / 12.7703 - 1)).toBeLessThan(0.001); // deepseek-v4p1-flash
    expect(Math.abs(at([260_393, 23_533, 3_547_297, 0]) / 3.6639 - 1)).toBeLessThan(0.001);   // kimi-k3
  });
  it('prices cache writes at the five-minute rate unless they say one-hour, and an unknown model at Claude Code\'s fallback', () => {
    expect(priceFor('claude-opus-5-5')).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 });
    expect(priceFor('claude-sonnet-5-5')).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 4 });
    expect(priceFor('some/new-model')).toBe(FALLBACK_PRICE);
    expect(estimateUsd('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheCreation: 1_000_000 })).toBe(5);
    // A million written, a quarter of it to the one-hour cache: 750k at $5 and 250k at $8.
    expect(estimateUsd('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheCreation: 1_000_000, cacheCreation1h: 250_000 })).toBeCloseTo(5.75, 9);
    // A one-hour figure larger than the writes (a source that disagrees with itself) prices no more than all of them.
    expect(estimateUsd('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheCreation: 1_000_000, cacheCreation1h: 2_000_000 })).toBeCloseTo(8, 9);
  });
  it('reproduces Claude Code\'s cost-state for Fable 5.2 (session 05ded2e7, 2026-12-03)', () => {
    // The session's Fable 5.2 tokens, equal in the transcript and cost-state: 124 in, 78,415 out,
    // 9,070,628 cache read, 218,050 five-minute and 227,183 one-hour writes. cost-state: $10.77.
    // At $8 / $40 / $0.20 / $10 / $16: 0.000992 + 3.1366 + 1.8141256 + 2.1805 + 3.634928 = 10.7671456.
    expect(priceFor('claude-fable-5-2')).toEqual({ input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16 });
    const t = { input: 124, output: 78_415, cacheRead: 9_070_628, cacheCreation: 218_050 + 227_183, cacheCreation1h: 227_183 };
    expect(estimateUsd('claude-fable-5-2', t)).toBeCloseTo(10.7671456, 6);
    expect(Math.abs(estimateUsd('claude-fable-5-2', t) / 10.77 - 1)).toBeLessThan(0.001);
    // Earlier Fables keep their own list.
    expect(priceFor('claude-fable-5-1')).toEqual({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, cacheWrite1h: 20 });
  });
  it('reproduces cost_usd for one-hour cache writes (2026-11-24 events)', () => {
    // A cold rewrite on the one-hour cache, as Claude Code 2.1.330 priced it: 151,140 written at $8, not $5.
    const t = { input: 4, output: 802, cacheRead: 12_652, cacheCreation: 151_140, cacheCreation1h: 151_140 };
    expect(estimateUsd('claude-opus-5-5', t)).toBeCloseTo(1.2277064, 6);
    // A compaction, whose writes are all five-minute ones.
    expect(estimateUsd('claude-opus-5-5', { input: 2263, output: 8862, cacheRead: 280_936, cacheCreation: 352, cacheCreation1h: 0 })).toBeCloseTo(0.2442392, 6);
  });
});

describe('Fireworks prices', () => {
  const m = (id: string) => `accounts/fireworks/models/${id}`;
  it('prices a Fireworks model at its standard serverless row (what Fireworks bills), cache writes as input', () => {
    expect(priceFor(m('kimi-k3'))).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, cacheWrite1h: 3 });
    expect(priceFor(m('glm-5p3'))).toEqual({ input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4, cacheWrite1h: 1.4 });
    expect(priceFor(m('glm-5p3-flash'))).toEqual({ input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0.15, cacheWrite1h: 0.15 });
    // 1M cached, 10k uncached, 100k out on DeepSeek V4.1 Flash: $0.006 + $0.003 + $0.12.
    expect(estimateUsd(m('deepseek-v4p1-flash-1017'), { input: 10_000, output: 100_000, cacheRead: 1_000_000, cacheCreation: 0 })).toBeCloseTo(0.129, 6);
  });
  it('a Fireworks model without a price keeps Claude Code\'s fallback, and is not repriced', () => {
    expect(priceFor(m('qwen3p8-2p4t-a95b'))).toBe(FALLBACK_PRICE);
    expect(isRepriced(m('qwen3p8-2p4t-a95b'))).toBe(false);
    expect(isRepriced(m('glm-5p3'))).toBe(true);
    expect(isRepriced('claude-opus-5-5')).toBe(false);
    expect(isRepriced('glm-5p3')).toBe(false);
  });
  it('recognizes Nexus Auto as a Fireworks router without inventing a price for it', () => {
    for (const auto of ['auto', 'accounts/fireworks/routers/auto']) {
      expect(isFireworksModelId(auto)).toBe(true);
      expect(isFireworksRouterId(auto)).toBe(true);
      expect(priceFor(auto)).toBe(FALLBACK_PRICE);
      expect(isRepriced(auto)).toBe(false);
    }
    expect(isFireworksModelId('accounts/fireworks/routers/kimi-k3-fast')).toBe(true);
    expect(isFireworksRouterId('accounts/fireworks/routers/kimi-k3-fast')).toBe(true);
    // A router's id is not an attribution: like Auto, it is unpriced until the
    // response names the model that served it.
    expect(isUnpricedFireworksRouter('accounts/fireworks/routers/kimi-k3-fast')).toBe(true);
    expect(isUnpricedFireworksRouter('auto')).toBe(true);
    expect(isUnpricedFireworksRouter('accounts/fireworks/routers/auto')).toBe(true);
    expect(isFireworksModelId('accounts/fireworks/models/kimi-k3')).toBe(true);
    expect(isFireworksRouterId('accounts/fireworks/models/kimi-k3')).toBe(false);
    expect(isFireworksModelId('claude-opus-5-5')).toBe(false);
  });
  it('prices the model that served an Auto turn, from the response model', () => {
    // Auto's response names a bare model, a full model id, or the US-only router
    // the gateway's host maps it to; all are the same serverless model.
    for (const serving of ['glm-5p3', 'accounts/fireworks/models/glm-5p3', 'accounts/fireworks/routers/glm-5p3-us']) {
      expect(fireworksServingPrice(serving)).toEqual(FIREWORKS_PRICES['glm-5p3']);
    }
    expect(fireworksServingPrice('kimi-k3-fast')).toEqual({ input: 4.5, output: 22.5, cacheRead: 0.45, cacheWrite: 4.5, cacheWrite1h: 4.5 });
    expect(fireworksServingPrice('accounts/fireworks/routers/glm-5p3-fast-us')).toEqual(FIREWORKS_PRICES['glm-5p3-fast']);
    // Auto itself, a closed model (not a Fireworks charge) and an unknown model have no rate.
    for (const serving of ['auto', 'accounts/fireworks/routers/auto', 'claude-opus-5-5', 'gpt-6.1-sol', 'some-new-model', '']) {
      expect(fireworksServingPrice(serving)).toBeNull();
    }
  });
  it('FIREWORKS_MODELS names every priced model in full', () => {
    expect(FIREWORKS_MODELS).toHaveLength(Object.keys(FIREWORKS_PRICES).length);
    expect(FIREWORKS_MODELS).toContain(m('glm-5p3'));
    for (const id of FIREWORKS_MODELS) expect(isRepriced(id)).toBe(true);
  });
  it('a router id is never priced from its name: it proves nothing about what billed', () => {
    // Fireworks' Router docs (docs.fireworks.ai/deployments/routers): the id is
    // chosen by whoever creates it (or random), and one router can spread traffic
    // across deployments of different models. Even a router named after a priced
    // model stays unpriced on its own row; only the reported serving model prices it.
    for (const router of ['accounts/fireworks/routers/kimi-k3-fast', 'accounts/fireworks/routers/glm-5p3-us']) {
      expect(priceFor(router)).toBe(FALLBACK_PRICE);
      expect(isRepriced(router)).toBe(false);
      expect(isUnpricedFireworksRouter(router)).toBe(true);
      expect(isFireworksModelId(router)).toBe(true);
      expect(isFireworksRouterId(router)).toBe(true);
    }
    // Auto stays unpriced on its own row (its serving spans price it), as before.
    expect(isRepriced('accounts/fireworks/routers/auto')).toBe(false);
    expect(isUnpricedFireworksRouter('accounts/fireworks/routers/auto')).toBe(true);
  });
  it('a router spelling the read cannot select passes through like any unpriced model', () => {
    // A custom-named router, or one of a model the table does not know: the
    // aggregate read cannot pick it out, so no correction reaches it and it keeps
    // Claude Code's fallback, charted under its id — the documented treatment of
    // an unpriced Fireworks model — rather than a one-sided edit to the totals.
    for (const router of ['accounts/fireworks/routers/some-new-model', 'accounts/fireworks/routers/some-new-model-us', 'accounts/fireworks/routers/firerouter']) {
      expect(priceFor(router)).toBe(FALLBACK_PRICE);
      expect(isRepriced(router)).toBe(false);
      expect(isUnpricedFireworksRouter(router)).toBe(false);
    }
  });
  it('FIREWORKS_ROUTER_IDS names both spellings of every priced model\'s router, none repriced by name', () => {
    expect(FIREWORKS_ROUTER_IDS).toHaveLength(Object.keys(FIREWORKS_PRICES).length * 2);
    expect(FIREWORKS_ROUTER_IDS).toContain('accounts/fireworks/routers/kimi-k3-fast');
    expect(FIREWORKS_ROUTER_IDS).toContain('accounts/fireworks/routers/glm-5p3-us');
    for (const id of FIREWORKS_ROUTER_IDS) {
      expect(isFireworksRouterId(id)).toBe(true);
      expect(isRepriced(id)).toBe(false);
      expect(isUnpricedFireworksRouter(id)).toBe(true);
    }
  });
});
