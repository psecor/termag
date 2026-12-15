/**
 * An estimate of what an LLM call cost from its tokens. Pure. Two uses:
 *  - the calls Claude Code reports no cost for: the auto-mode permission classifier's, which have a
 *    `claude_code.llm_request` span and no `claude_code.api_request` event, so no
 *    `cost_usd`;
 *  - the gateway's Fireworks models, whose `cost_usd` is
 *    Claude Code's FALLBACK_PRICE for a model it does not know, not what
 *    Fireworks charges: their events are repriced from their tokens.
 *
 * The Anthropic rates are list prices in dollars per million tokens, chosen to
 * reproduce Claude Code's own `cost_usd` where it can be checked: over 2026-10-29
 * the table prices the api_request events' Opus 5.5 tokens within 0.5% of their
 * cost_usd, Haiku 4.5's exactly, and FALLBACK_PRICE the Fireworks models' exactly.
 * A cache write is priced by its TTL: the five-minute rate, 1.25 times input, or
 * the one-hour rate, 2 times input, for the share the events report as
 * `cache_creation_1h_tokens` (`TokenTotals.cacheCreation1h`). termag runs Claude
 * Code's main conversation on the one-hour cache (claude-prompt-cache-ttl), so
 * most of its writes are one-hour ones. Every figure from here is shown as an
 * estimate.
 */
/** Token counts by kind, as a request or a total reports them. */
export interface TokenTotals { input: number; output: number; cacheRead: number; cacheCreation: number; cacheCreation1h?: number }

/** Dollars per million tokens. `cacheWrite` is a five-minute write, `cacheWrite1h` a one-hour one. */
export interface Price { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number }

const price = (input: number, output: number, cacheRead: number): Price => ({ input, output, cacheRead, cacheWrite: input * 1.25, cacheWrite1h: input * 2 });
/** Fireworks lists no cache-write rate: a prompt it caches is billed as the input it is, whatever its TTL. */
const fireworks = (input: number, cacheRead: number, output: number): Price => ({ input, output, cacheRead, cacheWrite: input, cacheWrite1h: input });

/** The prefix of every model the termag gateway serves from Fireworks, as the api_request events name it. */
export const FIREWORKS_PREFIX = 'accounts/fireworks/models/';
/** Nexus Auto and deployment routers, when an event names the router rather than the serving model. */
export const FIREWORKS_ROUTER_PREFIX = 'accounts/fireworks/routers/';
/** Nexus Auto's documented wire id, and the canonical resource id Termag accepts for it. */
export const FIREWORKS_AUTO_IDS: readonly string[] = ['auto', 'accounts/fireworks/routers/auto'];

/** A router id, which names no model whose price Termag knows: the response's serving model does. */
export const isFireworksRouterId = (model: string): boolean =>
  model === 'auto' || model.startsWith(FIREWORKS_ROUTER_PREFIX);

/**
 * A Fireworks router id the aggregate read selects, whose events Termag takes
 * out of spend until the response names the model that served them: Nexus
 * Auto's ids, and the deployment-router spellings of the priced models. The id
 * proves nothing about the bill — a deployment Router's id is chosen by whoever
 * creates it (or random — docs.fireworks.ai/deployments/routers, `--router-id`)
 * and one router can spread traffic across deployments of different models
 * (A/B testing "model variants"), so a router named after a model does not
 * always bill that model. Only the reported serving model
 * (`gen_ai.response.model`, read by the companion queries) prices a router's
 * tokens; without it the usage stays, unpriced. A router id outside these
 * spellings (a custom-named router, a router of a model the table does not
 * know) cannot be selected by the read at all, so it passes through every
 * figure like any unpriced Fireworks model, Claude Code's fallback included.
 */
export const isUnpricedFireworksRouter = (model: string): boolean =>
  FIREWORKS_AUTO_IDS.includes(model) || FIREWORKS_ROUTER_IDS.includes(model);

/** A Fireworks model or router id. Routers have no fixed price: Auto's serving model does. */
export const isFireworksModelId = (model: string): boolean =>
  model.startsWith(FIREWORKS_PREFIX) || isFireworksRouterId(model);

/**
 * Fireworks serverless prices (docs.fireworks.ai/serverless/pricing, read 2026-11-03;
 * standard rows re-read 2026-12-03), per model the account has enabled, as input /
 * cached input / output, at the standard list. The gateway calls Fireworks' US-only
 * serverless host, and until 2026-12 the four models with a "(US)"
 * row (DeepSeek V4.1 Flash, GLM 5.3, GLM 5.3 Flash, Kimi K3) were priced at it, 1.5
 * times the standard row. Fireworks' invoice does not: the Nexus bill for 12-01..03 was
 * $15.39 where these rows at the US price estimated ≈$23 (÷ 1.5 ≈ $15.3; per model, Flash
 * 1.46×, GLM 5.3 1.67×), so every row is the standard one. Standard serving path: the
 * gateway sends no service tier. Not here:
 * qwen3p8-2p4t-a95b (no serverless; the gateway cannot call it) and the embedding
 * and reranker models (no api_request events). A Fireworks model not here keeps
 * Claude Code's cost_usd.
 */
export const FIREWORKS_PRICES: Readonly<Record<string, Price>> = {
  'deepseek-v4p1-flash': fireworks(0.30, 0.006, 1.20),
  'deepseek-v4p1-flash-1017': fireworks(0.30, 0.006, 1.20),
  'ember-1': fireworks(3.00, 0.30, 15.00),
  'glm-5p3': fireworks(1.40, 0.26, 4.40),
  // Auto can pick the Fast variants (docs.fireworks.ai/nexus/auto, "Supported models").
  // Each has its own serverless row at 1.5x the standard row above.
  'glm-5p3-fast': fireworks(2.10, 0.39, 6.60),
  'glm-5p3-flash': fireworks(0.15, 0.03, 0.50),
  'gpt-oss-120b': fireworks(0.15, 0.015, 0.60),
  'inkling': fireworks(1.00, 0.17, 4.05),
  'kimi-k3': fireworks(3.00, 0.30, 15.00),
  'kimi-k3-fast': fireworks(4.50, 0.45, 22.50),
  'minimax-m3': fireworks(0.30, 0.06, 1.20),
  'minimax-m3p1-flash': fireworks(0.15, 0.015, 0.60),
  'muse-spark-open': fireworks(1.25, 0.15, 4.25),
  'nemotron-3-ultra-nvfp4': fireworks(0.60, 0.12, 2.40),
  'nemotron-lightning-3p5-30b-a3b': fireworks(0.05, 0.01, 0.20),
  'qwen3p8-max': fireworks(2.00, 0.25, 6.00),
  // Fireworks lists output at $0.00 (its pricing page and the model's own page agree).
  'rune': fireworks(0.042, 0.0084, 0),
};

/** The full model names (as the events write them) that FIREWORKS_PRICES prices. */
export const FIREWORKS_MODELS: readonly string[] = Object.keys(FIREWORKS_PRICES).map(m => FIREWORKS_PREFIX + m);

/**
 * The router ids a Fireworks request or serving response can be named by: the
 * bare router id, and the one with the `-us` suffix the gateway's US-only
 * serverless host appends (`usageSpend.ts`; both spellings are seen in real
 * telemetry). The aggregate read filters on these beside the full model ids, so
 * a router's usage reaches the base read and the serving-model companion
 * (`fireworksRead`/`autoRead`) that prices it from `gen_ai.response.model`. The
 * spellings are the host's naming of a serving model; a router id itself is
 * chosen by whoever created it and proves nothing about what billed.
 */
export const FIREWORKS_ROUTER_IDS: readonly string[] =
  Object.keys(FIREWORKS_PRICES).flatMap(m => [FIREWORKS_ROUTER_PREFIX + m, FIREWORKS_ROUTER_PREFIX + m + '-us']);

/**
 * The price of the model a response says served a turn, from Claude Code
 * 2.1.331's `gen_ai.response.model` on its llm_request spans, or null when
 * Termag has no rate for it. This is the only attribution Termag prices a
 * router's tokens from: the reported serving model is Fireworks' own record of
 * what billed, where a requested router's name is not. The response names a
 * bare model (`glm-5p3`), a full model id (`accounts/fireworks/models/glm-5p3`),
 * or the router spelling the gateway's host reports it by
 * (`accounts/fireworks/routers/glm-5p3-us`); all three are the same serverless
 * model at the standard row in FIREWORKS_PRICES. A closed model (Auto with an
 * account-level Provider Key) is not a Fireworks charge, and Auto itself names
 * no model, so both are null.
 */
export function fireworksServingPrice(responseModel: string): Price | null {
  const id = responseModel.trim();
  if (!id || FIREWORKS_AUTO_IDS.includes(id)) return null;
  const bare = id.replace(/^accounts\/fireworks\/(?:models|routers)\//, '').replace(/-us$/, '');
  if (bare === 'auto' || bare === 'firerouter') return null;
  return Object.prototype.hasOwnProperty.call(FIREWORKS_PRICES, bare) ? FIREWORKS_PRICES[bare] : null;
}

/**
 * Codex on Fireworks at the same standard serverless list price as the existing
 * Fireworks card. A direct model prices from its requested id. A router names
 * no billable model, so only the response's serving model prices it; an absent
 * or unknown serving model stays unpriced rather than borrowing another rate.
 */
export function codexFireworksUsd(requested: string, serving: string, tokens: TokenTotals): number | null {
  // A direct model is what the request named, whatever spelling the response
  // reports. Only a router names no billable model, so only its tokens price
  // from the serving model the response reports.
  const rate = fireworksServingPrice(isFireworksRouterId(requested) ? serving : requested);
  return rate ? usdAt(rate, tokens) : null;
}

/** The bar the Opus-equivalent figures measure against: Opus 5.5's list price. */
export const OPUS_PRICE: Price = price(4, 20, 0.2);

/** First match wins, so a longer name goes before its prefix (sonnet-5-5 before sonnet-5). */
export const PRICES: ReadonlyArray<readonly [RegExp, Price]> = [
  // Fable 5.2's list, $8 / $40, cache reads $0.20: the rate Claude Code's own cost-state charges
  // (session 05ded2e7, 2026-12-03, to the cent; pricing.test.ts). Fable 5 and 5.1 keep $10 / $50.
  [/claude-fable-5-2/, price(8, 40, 0.2)],
  [/claude-fable-5/, price(10, 50, 1)],
  [/claude-opus-5-5/, OPUS_PRICE],
  [/claude-opus-(5|4-[5-8])/, price(5, 25, 0.5)],
  [/claude-sonnet-5-5/, price(2, 10, 0.1)],
  [/claude-sonnet-5/, price(2, 10, 0.2)],
  [/claude-sonnet-4/, price(3, 15, 0.3)],
  [/claude-haiku-5-5/, price(0.1, 0.5, 0.01)],
  [/claude-haiku-4-5/, price(1, 5, 0.1)],
];
/** Claude Code's price for a model it has no price for, which is what its cost_usd says for the gateway's Fireworks models. */
export const FALLBACK_PRICE: Price = price(5, 25, 0.5);

export function priceFor(model: string): Price {
  if (isFireworksRouterId(model)) return FALLBACK_PRICE;
  if (model.startsWith(FIREWORKS_PREFIX)) return FIREWORKS_PRICES[model.slice(FIREWORKS_PREFIX.length)] ?? FALLBACK_PRICE;
  return PRICES.find(([re]) => re.test(model))?.[1] ?? FALLBACK_PRICE;
}

/** True when the model's events are repriced from their tokens rather than taken at their cost_usd: a full model id of a priced model. A router is never repriced by its name — its id proves nothing about what billed (isUnpricedFireworksRouter); only the response's serving model prices it. */
export const isRepriced = (model: string): boolean => model.startsWith(FIREWORKS_PREFIX) && model.slice(FIREWORKS_PREFIX.length) in FIREWORKS_PRICES;

/**
 * Dollars for `t` at price `p`. Of the cache writes, the one-hour share (`cacheCreation1h`, never
 * more than all of them) is priced at the one-hour rate and the rest at the five-minute rate.
 */
export function usdAt(p: Price, t: TokenTotals): number {
  const hour = Math.min(Math.max(0, t.cacheCreation1h ?? 0), t.cacheCreation);
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + (t.cacheCreation - hour) * p.cacheWrite + hour * p.cacheWrite1h) / 1e6;
}

export function estimateUsd(model: string, t: TokenTotals): number {
  return usdAt(priceFor(model), t);
}

/**
 * A span's model as the api_request events name it, so a classifier call lands in the
 * same per-model row as the session's own requests. Spans carry the model id as sent
 * (`us.anthropic.claude-opus-5-5`); the events drop the inference-profile region and,
 * for a model without a Bedrock version suffix, the `anthropic.` vendor prefix
 * (`claude-opus-5-5`, but `anthropic.claude-haiku-4-5-20251001-v1:0`).
 */
export function eventModelName(spanModel: string): string {
  const unregioned = spanModel.replace(/^(us|eu|apac|au|jp|global)\.(?=anthropic\.)/, '');
  return /-v\d+:\d+$/.test(unregioned) ? unregioned : unregioned.replace(/^anthropic\./, '');
}

// Standard US cross-region inference in us-east-2, USD per million tokens. AWS Price List,
// AmazonBedrockFoundationModels, 2026-11-19. Model cards specify the per-request 272k threshold.
// The managed chat uses standard service and a 30-minute cache write. Other routes have their own prices.
/** The managed chat's Amazon Ergo profile, and its US CRIS rate: one price across context lengths, a 30-minute write. */
export const ERGO_PROFILE = 'us.amazon.ergo-1.0';
export const ERGO_PRICE: Price = Object.freeze({ input: 1.10, output: 3.30, cacheRead: 0.033, cacheWrite: 1.375, cacheWrite1h: 1.375 });

/**
 * Codex's GPT models on Bedrock, keyed by the US cross-region profile, the only one the gateway allows (so the only
 * one a ledger row on `bedrock` names): input / output / cached input at the "standard" (US geographic) rows, and the
 * 30-minute cache write those rows list at 1.25 × input, which `price` gives. Re-read 2026-12-07 from the AWS Price
 * List, https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-east-2/index.json
 * (publication 2026-12-03T07:45:12Z; usage types USE2_input_tokens_standard, USE2_output_tokens_standard,
 * USE2_cache_read_tokens_standard, USE2_cache_write_tokens_30m_standard): all four agree. Not here: the `global.`
 * profiles (their own `_global_standard` rows, which the US rows are 10% above; the gateway refuses them), and the
 * bare ids (`gpt-6.2-sol`), which only a pane's Codex on its owner's own provider writes (backend `openai`): those
 * are OpenAI API spend, at OpenAI's own list (CODEX_OPENAI_API below), never at these rates.
 */
const CODEX_BEDROCK_GPT: ReadonlyMap<string, Price> = new Map([
  ['us.openai.gpt-6.2-sol', price(2.2, 11, 0.11)],
  ['us.openai.gpt-6.2-astra', price(8.8, 44, 0.44)],
  ['us.openai.gpt-6.1-terra', price(1.1, 5.5, 0.055)],
  ['us.openai.gpt-6-luna', price(0.11, 0.55, 0.011)],
]);

export function codexBedrockUsd(backend: string, model: string, long: boolean, tokens: TokenTotals): number | null {
  if (backend !== 'bedrock') return null;
  if (model === ERGO_PROFILE) {
    // The Ergo model card lists one US CRIS rate across context lengths and a 30-minute cache write.
    // https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html#model-card-amazon-ergo-1-0-pricing
    return usdAt(ERGO_PRICE, tokens);
  }
  if (model.startsWith('us.anthropic.claude-')) {
    const claude = PRICES.find(([pattern]) => pattern.test(model))?.[1];
    return claude ? usdAt(claude, tokens) : null;
  }
  const p = CODEX_BEDROCK_GPT.get(model);
  if (!p) return null;
  return usdAt(long ? { input: p.input * 2, cacheRead: p.cacheRead * 2, cacheWrite: p.cacheWrite * 2, cacheWrite1h: p.cacheWrite1h * 2, output: p.output * 1.5 } : p, tokens);
}

/**
 * Codex on its owner's own OpenAI login (a pane's `codex`, ledger backend `openai`, the bare slug Codex records),
 * at OpenAI's published API list rate. the call, 2026-12-07: "price at API list rate for now; Codex usage is API
 * only for us", so these tokens are per-token API spend, not a ChatGPT seat. Read 2026-12-07 from
 * https://developers.openai.com/api/docs/pricing (where https://platform.openai.com/docs/pricing lands), "Flagship
 * models", Standard tier, short context, "All models": input / output / cached input / 30-minute cache write, $ per
 * million. The 30-minute write is `cacheWrite`; the ledger keeps no 12-hour share for Codex, so `cacheWrite1h` is the
 * 12-hour write where the page shows one and 2.5 × input (its ratio on every row that has one) otherwise, unused.
 * No effective date yet (priceRow's `day` is unused until the dated catalog): the ledger prices at read time, so every
 * stored day, December's included, takes these.
 * Standard is the tier Codex sends by default; Fast, Flex, Batch, background, regional and long-context rates are
 * not modelled (a day row can't tell them apart). Not here: models OpenAI lists no API rate for, which stay unpriced
 *, and every other backend: Bedrock has its own rates above, 10% over these.
 */
const openai = (input: number, output: number, cacheRead: number, cacheWrite: number): Price => ({ input, output, cacheRead, cacheWrite, cacheWrite1h: input * 2.5 });
export const CODEX_OPENAI_API: ReadonlyMap<string, Price> = new Map([
  ['gpt-6.2-astra', openai(8, 40, 0.4, 10)],
  ['gpt-6.2-sol', openai(2, 10, 0.1, 2.5)],
  ['gpt-6.1-sol', openai(2, 10, 0.1, 2.5)],
  ['gpt-6.1-terra', openai(1, 5, 0.05, 1.25)],
  ['gpt-6-astra', openai(10, 50, 1, 12.5)],
  ['gpt-6-sol', openai(2, 10, 0.2, 2.5)],
  ['gpt-6-luna', openai(0.1, 0.5, 0.01, 0.125)],
]);

/** Dollars for a Codex row on the owner's own OpenAI login at its API list rate, or null on any other backend or model. */
export function codexOpenAiUsd(backend: string, model: string, tokens: TokenTotals): number | null {
  if (backend !== 'openai') return null;
  const p = CODEX_OPENAI_API.get(model);
  return p ? usdAt(p, tokens) : null;
}
