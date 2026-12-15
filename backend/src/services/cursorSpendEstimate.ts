/**
 * A Cursor dollar figure for the person's own spend summary, as an estimate
 * at Cursor's rates, behind
 * `cursor-spend-estimate-enabled`. Display only: it never enters the ledger,
 * `priceRow`, the month or today totals, `byProvider` or the coverage sums
 * (the ledger never prices at an invented rate). The summary carries it
 * beside them as `cursorEstimate`, and every surface labels it an estimate.
 *
 * What it prices is the tmux poller's Cursor estimate (services/tmuxPoller.ts
 * getPollerUsage): context-% peaks × a 200k window, per day, with no model and
 * no input/output split. Nothing on a box carries Cursor's real tokens or cost
 * (fabians-space:user-spend/handoffs/cursor-inventory.md), so the figure is a
 * rate × that guess:
 *
 * - The rate is Cursor's last published per-token Auto rate for input (and
 *   cache writes), $1.25 per million tokens (effective 2025-09-15). Read
 *   2026-12-04, cursor.com/docs/account/pricing redirects to Grok Build's
 *   models-and-pricing page, which gives Auto no per-token rate: classic Auto
 *   ("Cost mode") draws on the plan's included pool, and the routed modes bill
 *   at the routed model's list price. So this rate is a stand-in that is stated
 *   with the figure, not a current price. The poller's tokens are a context size, so input
 *   is the reading closest to what they count. Output ($6/M) and cache reads
 *   ($0.25/M) can't be told apart from the poller's number. So the figure can
 *   be too high (most context is re-read as cache) or too low (output, or a
 *   named model above Auto's rate).
 * - Cursor bills usage at the underlying model's API price (`tokenUsage.totalCents`
 *   in Cursor's Admin API), plus a Cursor Token Fee on non-Auto models for
 *   teams (`cursorTokenFee`). That reading of Cursor's billing is from
 *   #2195 (services/admin/spend/cursor/api.ts, ingest.ts), re-read
 *   here, not cherry-picked: #2195 prices from what Cursor charged, per person
 *   per day, with an Admin API key, and has no per-token table to share.
 *   When #2194's catalog lands with a Cursor row, the rate moves there.
 *   When a measured source lands (#2195's ingest, or the dashboard CSV), it
 *   replaces this figure. It is not added to it.
 */

/** One published Cursor rate, USD per million tokens, with where and when it was read. */
export interface CursorRate {
  /** What the rate is: the plan or model and the token kind it prices. */
  name: string;
  usdPerMTok: number;
  /** The day the rate was read from Cursor's pricing (YYYY-MM-DD). */
  asOf: string;
  source: string;
}

/** Cursor's Auto rate for input and cache writes (its last per-token one): what the poller's context-size tokens are priced at. */
export const CURSOR_ESTIMATE_RATE: CursorRate = {
  name: 'Cursor Auto, input',
  usdPerMTok: 1.25,
  asOf: '2025-09-15',
  source: 'https://cursor.com/docs/account/pricing',
};

/** The poller's days as getPollerUsage keeps them (usageSpendSummary.ts PollerDays). */
export type EstimateDays = Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number; reasoning: number }>;

export interface CursorEstimate {
  /** Month to date (UTC), the summary's month window. */
  usd: number;
  /**
   * The UTC day `today` only. The poller keeps UTC days, so this is not the
   * viewer's today (summary.today, in their zone), and no surface labels it "today".
   */
  utcTodayUsd: number;
  /** The poller's tokens priced, month to date. */
  tokens: number;
  rate: CursorRate;
  /** Always 'estimate': it is no ledger figure, and is folded into none. */
  basis: 'estimate';
}

const round = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * Pure: the poller's Cursor tokens from `from` to `today` (both YYYY-MM-DD,
 * inclusive) at `rate`. Null when it saw none, so a surface shows no line
 * rather than "$0.00", which would read as a measurement.
 */
export function cursorEstimate(days: EstimateDays, from: string, today: string, rate: CursorRate = CURSOR_ESTIMATE_RATE): CursorEstimate | null {
  let tokens = 0;
  let todayTokens = 0;
  for (const [date, d] of Object.entries(days)) {
    if (date < from || date > today) continue;
    const t = d.input + d.output + d.reasoning + d.cacheRead + d.cacheCreate;
    tokens += t;
    if (date === today) todayTokens += t;
  }
  if (tokens <= 0) return null;
  const usd = (t: number) => round((t / 1_000_000) * rate.usdPerMTok);
  return { usd: usd(tokens), utcTodayUsd: usd(todayTokens), tokens, rate, basis: 'estimate' };
}
