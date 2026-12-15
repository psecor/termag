/**
 * The ledger's one price adapter ("Pricing: one
 * adapter"): what a token row costs. Every ledger reader prices through
 * `priceRow` — the never-lower guard (services/tokenUsageGuard.ts) and the
 * spend summary (services/usageSpendSummary.ts, GET /api/usage/spend) — so
 * they can't disagree.
 *
 * Behind it is still `services/modelPricing.ts` until [#2194]'s dated
 * catalog merges; swapping the table changes this file alone. Prices are not
 * changed here: they are pricing.ts's (Fable 5.2 at its own list, which is
 * what Claude Code's own `cost-state` records; Fireworks at its standard list).
 *
 * Codex (T4): a `provider: 'codex'` row is priced with the analytics source's Codex card,
 * `codexBedrockUsd` on Bedrock, at the standard (≤272k) tier, since a day
 * row can't tell a long request from a short one. Codex's `input_tokens`
 * already include its cached input, and the scanner stores both as Codex
 * reports them, so the cached part is taken out of input here, at pricing
 * time, as the analytics source does (`shape.ts` codexCells). Not in the scanner: that
 * would lower stored days, which the never-lower guard won't do for Codex.
 * Codex on its owner's own OpenAI login (backend `openai`, a bare slug) is
 * priced at OpenAI's API list rate, `codexOpenAiUsd` (2026-12-07: that
 * login is API-billed per token). Managed Fireworks rows use the same standard
 * serverless list table as the analytics source. A router stays unpriced in the ledger,
 * which has no response-serving-model column. Any other backend, or a model no
 * card has, is unpriced.
 *
 * `<synthetic>` is Claude Code's model name for a message it wrote itself (a
 * refused command, an interrupted turn), not a model call: nothing bills it, so
 * it is priced at $0 rather than left in "No price yet" (whose models are ones
 * with a bill termag can't price yet).
 *
 * Fallback-rate policy: a model with no list price (Auto itself, an unknown
 * Fireworks id) is unpriced — `priceRow` answers null and the row counts $0,
 * its tokens named by the caller. Never `FALLBACK_PRICE`, which is the analytics source's
 * stand-in for Claude Code's cost_usd, not a price. An Auto turn whose
 * transcript names the model that served it (the bare id, `message.model`)
 * prices at that model's row, like the full id does.
 */
import { codexBedrockUsd, codexFireworksUsd, codexOpenAiUsd, FIREWORKS_PREFIX, FIREWORKS_PRICES, FIREWORKS_ROUTER_PREFIX, PRICES, priceFor, usdAt, type Price } from './modelPricing';
import type { TokenTotals } from './modelPricing';

/** A ledger row's tokens: `cacheCreate1h` is the 1-hour part of `cacheCreate`; reasoning is billed as output. */
export interface PricedTokens {
  model: string;
  /** The ledger row's provider (`claude`, `codex`, `pi`, `claude-cloud`…); only `codex` is priced differently. */
  provider?: string;
  /** The row's backend (`bedrock`, `anthropic`, `openai`…); Codex is priced on `bedrock` (AWS) and `openai` (the API list). */
  backend?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  cacheCreate1h?: number;
  reasoning: number;
}

/** Claude Code's model for a message it wrote itself: no model call, no bill. */
export const SYNTHETIC_MODEL = '<synthetic>';
const NO_CHARGE: Price = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });

/** The model's list price, or null when it has none (never the fallback). */
function listPrice(model: string, provider = ''): Price | null {
  if (model === SYNTHETIC_MODEL) return NO_CHARGE;
  // The serving model as a response may name it — a full model id, or the US host's router id
  // (`accounts/fireworks/routers/glm-5p3-us`) — is the same serverless row as the bare id, the
  // normalization fireworksServingPrice applies. Auto itself names no model and stays unpriced.
  const bare = model.replace(/-us$/, '');
  if (bare.startsWith(FIREWORKS_PREFIX)) return FIREWORKS_PRICES[bare.slice(FIREWORKS_PREFIX.length)] ?? null;
  if (bare.startsWith(FIREWORKS_ROUTER_PREFIX)) {
    const id = bare.slice(FIREWORKS_ROUTER_PREFIX.length);
    return id === 'auto' || id === 'firerouter' ? null : FIREWORKS_PRICES[id] ?? null;
  }
  // A bare Fireworks id: what a Nexus Auto turn's transcript records as the model that served it
  // (`message.model`, e.g. `glm-5p3-flash`) — the same name fireworksServingPrice prices. Only a
  // Claude row: the same bare names are also the internal Self-hosted pool's model aliases, which
  // are not Fireworks-billed (the admin spend fixture keeps its bare `kimi-k3` apart from the
  // Fireworks row). Auto itself (`auto`, no serving model named) stays unpriced: it is not a bare
  // id in the table.
  if (provider === 'claude' && Object.prototype.hasOwnProperty.call(FIREWORKS_PRICES, bare)) return FIREWORKS_PRICES[bare];
  return PRICES.some(([re]) => re.test(model)) ? priceFor(model) : null;
}

export const CODEX_PROVIDER = 'codex';

/** One model's rate row as GET /api/usage/prices serves it: $ per million tokens, each category the pricer bills. */
export interface PriceRow {
  model: string;
  input: number;
  cacheRead: number;
  /** What a cache write costs: Fireworks bills it as input (`fireworks()`'s rule), which this already folds in. */
  cacheWrite: number;
  output: number;
}

/** Every Fireworks model the adapter prices, bare id → rates — the same table `priceRow` reads, so a change lands once. */
export function listPriceRows(): PriceRow[] {
  return Object.entries(FIREWORKS_PRICES).map(([model, p]) => ({
    model, input: p.input, cacheRead: p.cacheRead, cacheWrite: p.input, output: p.output,
  }));
}

/** A Codex row's dollars on its inference backend's card, never another backend's. */
function codexUsd(backend: string, model: string, tokens: TokenTotals): number | null {
  if (backend === 'fireworks') return codexFireworksUsd(model, '', tokens);
  return backend === 'openai' ? codexOpenAiUsd(backend, model, tokens) : codexBedrockUsd(backend, model, false, tokens);
}

/** Codex's tokens as its card prices them: input net of the cached input (and any cache write) it already holds. */
function codexTokens(row: PricedTokens) {
  return {
    input: Math.max(0, row.input - row.cacheRead - row.cacheCreate),
    output: row.output + row.reasoning, cacheRead: row.cacheRead, cacheCreation: row.cacheCreate,
  };
}

/**
 * Whether the row's model has a list price: a row of a model without one is
 * unpriced tokens. `provider` and `backend` matter only for Codex.
 */
export function isPriced(model: string, provider = '', backend = ''): boolean {
  if (provider === CODEX_PROVIDER) return codexUsd(backend, model, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }) !== null;
  return listPrice(model, provider) !== null;
}

/**
 * A row's tokens, counted once: Codex's input holds its cached input, so the
 * cached part is not added again. What `coverage.unpricedTokens` sums.
 */
export function rowTokens(row: PricedTokens): number {
  const t = row.provider === CODEX_PROVIDER ? codexTokens(row) : { input: row.input, output: row.output + row.reasoning, cacheRead: row.cacheRead, cacheCreation: row.cacheCreate };
  return t.input + t.output + t.cacheRead + t.cacheCreation;
}

/**
 * Dollars for one row at the list price of its `day` (YYYY-MM-DD), or null for
 * a model with no price. `day` is unused until the table behind this is dated;
 * callers pass it now so that change stays here. The 1-hour writes are priced
 * at the 1-hour rate (2 × input) and the rest of `cacheCreate` at the 5-minute one.
 */
export function priceRow(row: PricedTokens, day: string): number | null {
  void day;
  if (row.provider === CODEX_PROVIDER) return codexUsd(row.backend ?? '', row.model, codexTokens(row));
  const p = listPrice(row.model, row.provider);
  if (!p) return null;
  return usdAt(p, {
    input: row.input, output: row.output + row.reasoning, cacheRead: row.cacheRead,
    cacheCreation: row.cacheCreate, cacheCreation1h: row.cacheCreate1h ?? 0,
  });
}

/** A row's dollars by token class, adding up to `priceRow`'s: fresh input, cache reads, cache writes (both TTLs), and output (reasoning included). */
export interface ClassUsd { input: number; cacheRead: number; cacheWrite: number; output: number }

/**
 * `priceRow`, split by token class: what a chat's fresh input, cache reads, cache writes and
 * output each cost, so the four add up to the row's price. Every card is linear in its tokens, so each class is the
 * row priced with that class alone. Null for a row with no price, as `priceRow`.
 */
export function priceRowClasses(row: PricedTokens, day: string): ClassUsd | null {
  if (priceRow(row, day) === null) return null;
  if (row.provider === CODEX_PROVIDER) {
    const t = codexTokens(row);
    const at = (part: Partial<TokenTotals>) => codexUsd(row.backend ?? '', row.model, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, ...part }) ?? 0;
    return { input: at({ input: t.input }), cacheRead: at({ cacheRead: t.cacheRead }), cacheWrite: at({ cacheCreation: t.cacheCreation }), output: at({ output: t.output }) };
  }
  const only = (part: Partial<PricedTokens>) => priceRow({ ...row, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, ...part }, day) ?? 0;
  return {
    input: only({ input: row.input }),
    cacheRead: only({ cacheRead: row.cacheRead }),
    cacheWrite: only({ cacheCreate: row.cacheCreate, cacheCreate1h: row.cacheCreate1h ?? 0 }),
    output: only({ output: row.output, reasoning: row.reasoning }),
  };
}

/** Whether `model` has a list price to compare a row against (a comparison target): a model `priceRowAs` can price. */
export function isComparable(model: string): boolean {
  return model !== SYNTHETIC_MODEL && listPrice(model, 'claude') !== null;
}

/**
 * What a row's own tokens would have cost on `model`, at that model's list price: the same
 * input, cache reads, cache writes (their 1-hour share at the target's 1-hour rate; Fireworks bills a write as input)
 * and output, so the same cache hits. An estimate of the tokens, not of the work: a cheaper model may take more turns.
 *
 * - Never more than the row's own price: a row already cheaper than the target (a Haiku subagent, a Flash turn)
 *   keeps what it cost, so "on Sonnet" never reads above what was spent.
 * - A Codex row keeps its own price: its tokens and its model menu are Codex's, not compared in v1.
 * - Null for a row with no price of its own, or a target with none (Fireworks Auto): neither can be compared.
 */
export function priceRowAs(row: PricedTokens, model: string, day: string): number | null {
  const own = priceRow(row, day);
  if (own === null) return null;
  if (row.provider === CODEX_PROVIDER) return own;
  const target = model === SYNTHETIC_MODEL ? null : listPrice(model, 'claude');
  if (!target) return null;
  const at = usdAt(target, {
    input: row.input, output: row.output + row.reasoning, cacheRead: row.cacheRead,
    cacheCreation: row.cacheCreate, cacheCreation1h: row.cacheCreate1h ?? 0,
  });
  return Math.min(own, at);
}
