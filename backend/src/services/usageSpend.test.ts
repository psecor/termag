/**
 * The price adapter's Codex card (T4): Codex rows priced with the analytics source's Bedrock
 * card, input net of the cached input it already holds; any other Codex backend
 * unpriced; and the fallback-rate policy unchanged for everything else.
 */
import { describe, expect, it } from 'vitest';
import { codexBedrockUsd } from './modelPricing';
import { isPriced, listPriceRows, priceRow, rowTokens, SYNTHETIC_MODEL } from './usageSpend';

const DAY = '2026-12-02';
const round = (v: number | null) => (v === null ? null : Math.round(v * 1e6) / 1e6);
/** The Codex ask turn of the golden fixture with chats scanned (T15, #2517: expected.json codex …/threads/T1/repo withChats). */
const CHAT_ROW = { provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', input: 600_000, output: 35_000, cacheRead: 300_000, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0 };

describe('priceRow: Codex', () => {
  it('prices Fireworks direct models at their own list rows and leaves routers and unknown models unpriced', () => {
    const row = { ...CHAT_ROW, backend: 'fireworks', input: 1_000_000, output: 100_000, cacheRead: 800_000, cacheCreate: 50_000 };
    // 150k fresh input + 50k written at $0.15, 800k cached at $0.03, 100k output at $0.50.
    for (const model of ['glm-5p3-flash', 'accounts/fireworks/models/glm-5p3-flash']) {
      expect(round(priceRow({ ...row, model }, DAY))).toBe(0.104);
      expect(isPriced(model, 'codex', 'fireworks')).toBe(true);
    }
    // The ledger has no response-serving-model column: Auto remains honestly
    // unpriced here; the analytics source prices it from gen_ai.response.model.
    for (const model of ['auto', 'accounts/fireworks/routers/auto', 'accounts/fireworks/routers/glm-5p3-flash-us', 'accounts/fireworks/models/some-new-model', 'constructor']) {
      expect(priceRow({ ...row, model }, DAY)).toBeNull();
      expect(isPriced(model, 'codex', 'fireworks')).toBe(false);
    }
  });

  it('prices the golden Codex chat row at its recorded Bedrock card figure, $1.078, cached input taken out of input', () => {
    // (600k − 300k cached) × $2.20 + 35k × $11 + 300k × $0.11, per million.
    expect(round(priceRow(CHAT_ROW, DAY))).toBe(1.078);
    expect(isPriced(CHAT_ROW.model, 'codex', 'bedrock')).toBe(true);
  });

  it('agrees with the analytics source\'s own Codex pricing, which nets cached input the same way', () => {
    const insights = codexBedrockUsd('bedrock', CHAT_ROW.model, false, { input: 300_000, output: 35_000, cacheRead: 300_000, cacheCreation: 0 });
    expect(priceRow(CHAT_ROW, DAY)).toBeCloseTo(insights!, 12);
  });

  it('without netting it would count cached input twice: the un-netted figure is higher by exactly the cached tokens at the input rate', () => {
    const unNetted = codexBedrockUsd('bedrock', CHAT_ROW.model, false, { input: 600_000, output: 35_000, cacheRead: 300_000, cacheCreation: 0 })!;
    expect(unNetted - priceRow(CHAT_ROW, DAY)!).toBeCloseTo(300_000 * 2.2 / 1e6, 12);
  });

  it('never prices input below zero when a row reports more cached than input', () => {
    expect(priceRow({ ...CHAT_ROW, input: 100, cacheRead: 1000, output: 0 }, DAY)).toBeCloseTo(1000 * 0.11 / 1e6, 12);
  });

  it('counts reasoning as output, as every other row', () => {
    expect(priceRow({ ...CHAT_ROW, input: 0, cacheRead: 0, output: 0, reasoning: 1_000_000 }, DAY)).toBeCloseTo(11, 9);
  });

  it('leaves Codex on its own OpenAI login, an unknown Bedrock model and an unknown backend unpriced (null, never a fallback)', () => {
    expect(priceRow({ ...CHAT_ROW, backend: 'openai' }, DAY)).toBeNull();
    expect(priceRow({ ...CHAT_ROW, backend: '' }, DAY)).toBeNull();
    expect(priceRow({ ...CHAT_ROW, model: 'us.openai.not-a-model' }, DAY)).toBeNull();
    expect(isPriced(CHAT_ROW.model, 'codex', 'openai')).toBe(false);
  });

  it('prices the managed chat\'s Amazon Ergo profile on Bedrock with its own card (main\'s ERGO_PRICE), input net of cached too', () => {
    const ergo = { ...CHAT_ROW, model: 'us.amazon.ergo-1.0', input: 1_000_000, output: 0, cacheRead: 1_000_000 };
    expect(priceRow(ergo, DAY)).toBeCloseTo(0.033, 9);
    expect(priceRow({ ...ergo, backend: 'openai' }, DAY)).toBeNull();
  });

  it('prices Ergo cache writes at the write rate, not as input: the two measured requests are $0.015132128', () => {
    // fixtures/codex/ergo-default-usage.json summed: input 20,414 gross, 10,091 read, 10,315 written, output 184.
    const ergo = { ...CHAT_ROW, model: 'us.amazon.ergo-1.0', input: 20_414, cacheRead: 10_091, cacheCreate: 10_315, output: 184 };
    expect(priceRow(ergo, DAY)).toBeCloseTo(0.015132128, 12);
    // Before the scanner kept the writes (cacheCreate 0), the same tokens priced as input: lower.
    expect(priceRow({ ...ergo, cacheCreate: 0 }, DAY)).toBeCloseTo(0.012295503, 12);
    expect(rowTokens(ergo)).toBe(20_414 + 184);
  });

  it('prices a Codex model name only on a Codex row: the same id on another provider is not on any card', () => {
    expect(priceRow({ ...CHAT_ROW, provider: 'claude' }, DAY)).toBeNull();
    expect(isPriced(CHAT_ROW.model)).toBe(false);
  });

  it('counts a Codex row\'s tokens once (cached input is part of input), every other row as stored', () => {
    expect(rowTokens(CHAT_ROW)).toBe(300_000 + 35_000 + 300_000);
    expect(rowTokens({ ...CHAT_ROW, provider: 'claude' })).toBe(600_000 + 35_000 + 300_000);
  });
});

describe('priceRow: other providers are unchanged (fallback-rate policy)', () => {
  it('prices Claude and Fireworks rows by model whatever the provider field says, and leaves Auto unpriced', () => {
    const opus = { model: 'claude-opus-5-5', input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 };
    expect(priceRow(opus, DAY)).toBeCloseTo(4, 9);
    expect(priceRow({ ...opus, provider: 'claude-cloud', backend: 'anthropic' }, DAY)).toBeCloseTo(4, 9);
    expect(priceRow({ ...opus, model: 'auto', provider: 'claude' }, DAY)).toBeNull();
    expect(priceRow({ ...opus, model: '' }, DAY)).toBeNull();
  });

  it('prices a bare Fireworks id at its row, the same dollars as the full id: an Auto turn\'s transcript names the model that served it bare', () => {
    // 500k input, 300k cache read, 100k output at glm-5p3-flash's serverless row ($0.15 / $0.03 / $0.50).
    const turn = { provider: 'claude', input: 500_000, output: 100_000, cacheRead: 300_000, cacheCreate: 0, reasoning: 0 };
    const expected = (500_000 * 0.15 + 300_000 * 0.03 + 100_000 * 0.5) / 1e6;
    expect(priceRow({ model: 'glm-5p3-flash', ...turn }, DAY)).toBeCloseTo(expected, 12);
    expect(priceRow({ model: 'accounts/fireworks/models/glm-5p3-flash', ...turn }, DAY)).toBeCloseTo(expected, 12);
    expect(isPriced('glm-5p3-flash', 'claude')).toBe(true);
    expect(isPriced('deepseek-v4p1-flash-1017', 'claude')).toBe(true);
  });

  it('prices a bare Fireworks id on a Claude row only: the internal Self-hosted pool\'s aliases share the names and are not Fireworks-billed', () => {
    // The admin spend fixture keeps its bare `kimi-k3` (provider selfhost, the pool's own
    // tokens) apart from the Fireworks row; the bare lookup must not price the pool's.
    const turn = { input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 };
    expect(priceRow({ model: 'kimi-k3', provider: 'pi', ...turn }, DAY)).toBeNull();
    expect(isPriced('kimi-k3', 'pi')).toBe(false);
    // The pool's Fireworks rows keep pricing (the full-id branch never checked the provider).
    expect(priceRow({ model: 'accounts/fireworks/models/kimi-k3', provider: 'pi', ...turn }, DAY)).not.toBeNull();
  });

  it('prices the full id and the US router id Auto can return at the same row as the bare id', () => {
    // The gateway's host maps a serving model to `accounts/fireworks/routers/<id>-us`; its
    // response may name either form, and both are the serverless row the bare id has.
    const turn = { provider: 'claude', input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 };
    expect(priceRow({ model: 'accounts/fireworks/routers/glm-5p3-flash-us', ...turn }, DAY)).toBeCloseTo(0.15, 9);
    expect(priceRow({ model: 'accounts/fireworks/models/glm-5p3-flash-us', ...turn }, DAY)).toBeCloseTo(0.15, 9);
    // The wire ids still name no model.
    expect(priceRow({ model: 'accounts/fireworks/routers/auto', ...turn }, DAY)).toBeNull();
    expect(priceRow({ model: 'accounts/fireworks/routers/firerouter', ...turn }, DAY)).toBeNull();
  });

  it('a bare id no Fireworks row prices stays unpriced, and `auto` never becomes a table lookup', () => {
    const turn = { provider: 'claude', input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 };
    expect(priceRow({ model: 'glm-9p9-unknown', ...turn }, DAY)).toBeNull();
    expect(priceRow({ model: 'auto', ...turn }, DAY)).toBeNull();
    expect(priceRow({ model: 'accounts/fireworks/models/glm-9p9-unknown', ...turn }, DAY)).toBeNull();
  });
});

/**
 * Codex's four GPT models on Bedrock at the AWS Price List's US "standard" rows, re-read 2026-12-07
 * (AmazonBedrockFoundationModels, us-east-2, publication 2026-12-03): input / cached input / output / 30-minute write.
 * One mix for each: 1M gross input of which 400k cached and 100k written, 50k output and 10k reasoning.
 */
describe('priceRow: every Codex GPT model on Bedrock, at its cited rate', () => {
  const MIX = { provider: 'codex', backend: 'bedrock', input: 1_000_000, cacheRead: 400_000, cacheCreate: 100_000, cacheCreate1h: 0, output: 50_000, reasoning: 10_000 };
  const cases: Array<[string, number, number, number, number]> = [
    // model, input, cached input, output, 30-minute cache write ($ per million)
    ['us.openai.gpt-6.2-sol', 2.2, 0.11, 11, 2.75],
    ['us.openai.gpt-6.2-astra', 8.8, 0.44, 44, 11],
    ['us.openai.gpt-6.1-terra', 1.1, 0.055, 5.5, 1.375],
    ['us.openai.gpt-6-luna', 0.11, 0.011, 0.55, 0.1375],
  ];
  it.each(cases)('%s: 500k fresh input, 400k cached, 100k written and 60k output', (model, input, cached, output, write) => {
    const expected = (500_000 * input + 400_000 * cached + 100_000 * write + 60_000 * output) / 1e6;
    expect(priceRow({ ...MIX, model }, DAY)).toBeCloseTo(expected, 12);
    expect(isPriced(model, 'codex', 'bedrock')).toBe(true);
  });

  it('gpt-6.2-sol: 8M tokens, 90% of input cached, is $7.8925', () => {
    // 7.5M gross input of which 6.75M cached, 500k output: $1.65 fresh input + $0.7425 cached + $5.50 output.
    const row = { ...MIX, model: 'us.openai.gpt-6.2-sol', input: 7_500_000, cacheRead: 6_750_000, cacheCreate: 0, output: 500_000, reasoning: 0 };
    expect(rowTokens(row)).toBe(8_000_000);
    expect(round(priceRow(row, DAY))).toBe(7.8925);
  });

  it('leaves a spelling no termag Bedrock route sends unpriced: never a borrowed rate', () => {
    // The gateway refuses global. profiles; their own (lower) rate is not the US one.
    expect(priceRow({ ...MIX, model: 'global.openai.gpt-6.2-sol' }, DAY)).toBeNull();
    // The bare id is a pane's Codex on its owner's provider: not a Bedrock bill. On `openai` it takes OpenAI's own
    // rate (below), never this one; on `bedrock` no termag route writes it.
    expect(priceRow({ ...MIX, model: 'gpt-6.2-sol', backend: 'bedrock' }, DAY)).toBeNull();
    expect(priceRow({ ...MIX, model: 'us.openai.gpt-6.2-sol', backend: 'openai' }, DAY)).toBeNull();
    // A model AWS lists nothing for.
    expect(priceRow({ ...MIX, model: 'us.openai.gpt-7-nova' }, DAY)).toBeNull();
    expect(isPriced('us.openai.gpt-7-nova', 'codex', 'bedrock')).toBe(false);
  });
});

describe('priceRow: Claude Code\'s <synthetic> messages', () => {
  it('prices them at $0, never unpriced: no model call, no bill', () => {
    const synthetic = { provider: 'claude', backend: 'bedrock', model: SYNTHETIC_MODEL, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 };
    expect(priceRow(synthetic, DAY)).toBe(0);
    expect(priceRow({ ...synthetic, input: 5, output: 7 }, DAY)).toBe(0);
    expect(isPriced(SYNTHETIC_MODEL)).toBe(true);
  });
});

/**
 * Codex on its owner's own OpenAI login (backend `openai`, a bare slug), at OpenAI's API list rate, Standard tier,
 * read 2026-12-07 from https://developers.openai.com/api/docs/pricing: input / cached input / output / 30-minute write.
 * 2026-12-07: that login is API-billed per token, so these rows are real spend.
 */
describe('priceRow: Codex on its own OpenAI login, at the OpenAI API list rate', () => {
  const MIX = { provider: 'codex', backend: 'openai', input: 1_000_000, cacheRead: 400_000, cacheCreate: 100_000, cacheCreate1h: 0, output: 50_000, reasoning: 10_000 };
  const cases: Array<[string, number, number, number, number]> = [
    // model, input, cached input, output, 30-minute cache write ($ per million)
    ['gpt-6.2-sol', 2, 0.1, 10, 2.5],
    ['gpt-6.2-astra', 8, 0.4, 40, 10],
    ['gpt-6.1-terra', 1, 0.05, 5, 1.25],
    ['gpt-6-luna', 0.1, 0.01, 0.5, 0.125],
    ['gpt-6.1-sol', 2, 0.1, 10, 2.5],
    ['gpt-6-astra', 10, 1, 50, 12.5],
    ['gpt-6-sol', 2, 0.2, 10, 2.5],
  ];
  it.each(cases)('%s: 500k fresh input, 400k cached, 100k written and 60k output', (model, input, cached, output, write) => {
    const expected = (500_000 * input + 400_000 * cached + 100_000 * write + 60_000 * output) / 1e6;
    expect(priceRow({ ...MIX, model }, DAY)).toBeCloseTo(expected, 12);
    expect(isPriced(model, 'codex', 'openai')).toBe(true);
  });

  it('gpt-6.2-sol: 8M tokens, 90% of input cached, is $7.175, 10% under the same tokens on Bedrock', () => {
    // 7.5M gross input of which 6.75M cached, 500k output: $1.50 fresh input + $0.675 cached + $5.00 output.
    const row = { ...MIX, model: 'gpt-6.2-sol', input: 7_500_000, cacheRead: 6_750_000, cacheCreate: 0, output: 500_000, reasoning: 0 };
    expect(rowTokens(row)).toBe(8_000_000);
    expect(round(priceRow(row, DAY))).toBe(7.175);
    // The Bedrock rows keep their AWS rate: the same tokens as us.openai.gpt-6.2-sol on bedrock are $7.8925.
    expect(round(priceRow({ ...row, backend: 'bedrock', model: 'us.openai.gpt-6.2-sol' }, DAY))).toBe(7.8925);
  });

  it('prices these slugs on `openai` only, and leaves a slug OpenAI lists no rate for unpriced', () => {
    const sol = { ...MIX, model: 'gpt-6.2-sol' };
    for (const backend of ['bedrock', 'vercel', 'custom', '']) expect(priceRow({ ...sol, backend }, DAY)).toBeNull();
    // A Bedrock profile name on `openai` is not an OpenAI slug.
    expect(priceRow({ ...MIX, model: 'us.openai.gpt-6.2-sol' }, DAY)).toBeNull();
    expect(priceRow({ ...MIX, model: 'gpt-7-nova' }, DAY)).toBeNull();
    expect(isPriced('gpt-7-nova', 'codex', 'openai')).toBe(false);
    // The slug alone, off a Codex row, is on no card.
    expect(priceRow({ ...sol, provider: 'claude' }, DAY)).toBeNull();
  });
});

describe('listPriceRows', () => {
  it('serves the table priceRow reads, a cache write already at its input rate', () => {
    const rows = listPriceRows();
    const glm = rows.find(r => r.model === 'glm-5p3-flash');
    // The FIREWORKS_PRICES row (0.15 input / 0.03 cached / 0.50 output), the write folded to input —
    // what GET /api/usage/prices serves, so a client-side estimate can't drift from the ledger's.
    expect(glm).toEqual({ model: 'glm-5p3-flash', input: 0.15, cacheRead: 0.03, cacheWrite: 0.15, output: 0.5 });
    expect(rows.find(r => r.model === 'auto')).toBeUndefined();
  });
});
