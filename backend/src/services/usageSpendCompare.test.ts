/**
 * The adapter's comparison: a row split by token class, and the same tokens priced on
 * another model, never above what the row cost, Codex kept at its own price, and nothing for an unpriced side.
 */
import { describe, expect, it } from 'vitest';
import { isComparable, priceRow, priceRowAs, priceRowClasses, SYNTHETIC_MODEL, type PricedTokens } from './usageSpend';

const DAY = '2026-12-08';
const M = 1_000_000;
/** The mock's chat: 200k fresh input, 80M cache reads, 3.5M one-hour writes, 400k output, on Opus 5.5 ($52.80). */
const OPUS: PricedTokens = { provider: 'claude', model: 'claude-opus-5-5', input: 0.2 * M, cacheRead: 80 * M, cacheCreate: 3.5 * M, cacheCreate1h: 3.5 * M, output: 0.4 * M, reasoning: 0 };
const FW = 'accounts/fireworks/models/';

describe('priceRowClasses', () => {
  it('splits a row by token class, the four adding up to its price', () => {
    const c = priceRowClasses(OPUS, DAY)!;
    expect(c.input).toBeCloseTo(0.8, 9);
    expect(c.cacheRead).toBeCloseTo(16, 9);
    expect(c.cacheWrite).toBeCloseTo(28, 9);
    expect(c.output).toBeCloseTo(8, 9);
    expect(c.input + c.cacheRead + c.cacheWrite + c.output).toBeCloseTo(priceRow(OPUS, DAY)!, 9);
  });

  it('prices a write\'s 5-minute part at 1.25 × input and its 1-hour part at 2 ×', () => {
    const c = priceRowClasses({ ...OPUS, cacheCreate: 2 * M, cacheCreate1h: 1 * M }, DAY)!;
    expect(c.cacheWrite).toBeCloseTo(1 * 5 + 1 * 8, 9);
  });

  it('counts reasoning as output', () => {
    expect(priceRowClasses({ ...OPUS, output: 0, reasoning: 1 * M }, DAY)!.output).toBeCloseTo(20, 9);
  });

  it('splits a Codex row on its own card, its cached input taken out of input', () => {
    const row: PricedTokens = { provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', input: 600_000, output: 35_000, cacheRead: 300_000, cacheCreate: 0, reasoning: 0 };
    const c = priceRowClasses(row, DAY)!;
    expect(c.input).toBeCloseTo(300_000 * 2.2 / M, 9);
    expect(c.input + c.cacheRead + c.cacheWrite + c.output).toBeCloseTo(priceRow(row, DAY)!, 9);
  });

  it('is null for a row with no price', () => {
    expect(priceRowClasses({ ...OPUS, model: `${FW}auto` }, DAY)).toBeNull();
  });
});

describe('priceRowAs', () => {
  it('prices the same tokens on Sonnet 5.5: $26.40, half of Opus on every class, cache reads $0.10/M', () => {
    expect(priceRowAs(OPUS, 'claude-sonnet-5-5', DAY)).toBeCloseTo(0.4 + 8 + 14 + 4, 9);
    expect(priceRowAs(OPUS, 'us.anthropic.claude-sonnet-5-5', DAY)).toBeCloseTo(26.4, 9);
    expect(priceRowAs(OPUS, 'claude-sonnet-5-5', DAY)! * 2).toBeCloseTo(priceRow(OPUS, DAY)!, 9);
  });

  it('bills Fireworks writes as input, so GLM 5.3 comes to $27.74 though its cache reads cost more', () => {
    expect(priceRowAs(OPUS, `${FW}glm-5p3`, DAY)).toBeCloseTo(0.28 + 20.8 + 4.9 + 1.76, 9);
    expect(priceRowAs(OPUS, `${FW}glm-5p3-flash`, DAY)).toBeCloseTo(0.03 + 2.4 + 0.525 + 0.2, 9);
  });

  it('never raises a row already cheaper than the target', () => {
    const haiku: PricedTokens = { ...OPUS, model: 'claude-haiku-5-5' };
    expect(priceRowAs(haiku, 'claude-sonnet-5-5', DAY)).toBeCloseTo(priceRow(haiku, DAY)!, 9);
    expect(priceRowAs(OPUS, 'claude-opus-5-5', DAY)).toBeCloseTo(priceRow(OPUS, DAY)!, 9);
  });

  it('keeps a Codex row at its own price', () => {
    const row: PricedTokens = { provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', input: 600_000, output: 35_000, cacheRead: 300_000, cacheCreate: 0, reasoning: 0 };
    expect(priceRowAs(row, `${FW}glm-5p3-flash`, DAY)).toBeCloseTo(priceRow(row, DAY)!, 12);
  });

  it('is null when either side has no price: an unpriced row, Fireworks Auto, an unknown model', () => {
    expect(priceRowAs({ ...OPUS, model: `${FW}auto` }, 'claude-sonnet-5-5', DAY)).toBeNull();
    expect(priceRowAs(OPUS, 'auto', DAY)).toBeNull();
    expect(priceRowAs(OPUS, `${FW}auto`, DAY)).toBeNull();
    expect(priceRowAs(OPUS, 'not-a-model', DAY)).toBeNull();
    expect(priceRowAs(OPUS, SYNTHETIC_MODEL, DAY)).toBeNull();
  });

  it('prices a synthetic row at $0 on any target', () => {
    expect(priceRowAs({ ...OPUS, model: SYNTHETIC_MODEL }, 'claude-sonnet-5-5', DAY)).toBe(0);
  });
});

describe('isComparable', () => {
  it('takes Claude models, Fireworks rows and bare Fireworks ids; not Auto, synthetic or unknown ids', () => {
    expect(isComparable('us.anthropic.claude-sonnet-5-5')).toBe(true);
    expect(isComparable(`${FW}kimi-k3`)).toBe(true);
    expect(isComparable('glm-5p3')).toBe(true);
    expect(isComparable('auto')).toBe(false);
    expect(isComparable(SYNTHETIC_MODEL)).toBe(false);
    expect(isComparable('mystery-1')).toBe(false);
  });
});
