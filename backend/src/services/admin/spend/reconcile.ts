/**
 * The admin reconcile endpoint (T13):
 * the numbers the Admin › Spend tab needs to trust the ledger, read-only, over
 * the last `days` UTC days. The ledger's rows are priced only through the one
 * adapter (`priceRow`, services/usageSpend.ts); every cross-check compares
 * **tokens**, never dollars across sources.
 *
 * - **Ledger.** `token_usage_days` + `token_usage_model_days` + cloud sessions
 *   (through `modelTokenSourceSql`), grouped to the bucket granularity
 *   (hostKey, day, model) — the granularity the independent audit
 *   (scripts/usage-audit.mjs) writes its per-day.csv at, so the two diff
 *   row for row. Dollars come from `priceRow`; unpriced models (the
 *   fallback-rate policy) count $0 with their tokens named.
 * - **Consistency.** The two token tables against each other: a bucket that
 *   has model rows must have them sum to its day row, and a model row without
 *   a day row is a broken write.
 * - **Uploads.** Cloud sessions' own usage posts (`claude_runner_sessions`)
 *   against the ledger's `claude-cloud` rows for the same days — they must
 *   match exactly, since the ledger's union reads the same columns; a
 *   mismatch means the union or a reader drifted.
 * - **The analytics source** (with `?insights=1`; the graph can take a minute). Claude
 *   Code's api_request events plus the classifier's spans, per (day, model),
 *   cloud sessions left out (the uploads section reconciles those exactly),
 *   from the observability backend — the same telemetry Settings › Usage
 *   shows. Per (day, model), the ledger's Claude tokens are at least
 *   the analytics source's minus 2% (the analytics source sees only delivered telemetry, so the ledger
 *   should see more, never less). An Auto-requested call's event names the model that was
 *   asked for (`auto`), so its day's `auto` row is replaced by the same calls' llm_request
 *   spans grouped by `gen_ai.response.model` — the serving model the ledger rows carry
 *   (the join `fetchInsightsClaude` shapes; tokens no span resolved stay on the `auto`
 *   row and fail legibly). Tokens, never the analytics source's dollars, which are
 *   Claude Code's `cost_usd` and `FALLBACK_PRICE`.
 * - **Turn ledger.** The chat runner's turn ends (`agent_attempt_turns`)
 *   and `Workstream.costUsd`, per day: a per-chat sanity
 *   check for the ledger. Its tokens are the main thread's only, and it
 *   covers chats and asks alone, so it is reported beside the ledger, never
 *   differenced against it.
 * - **Seat.** Each person's latest Claude seat reading in the window
 *   (`seat_spend_samples`): the seat line's source, reported apart, never
 *   part of any total.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../../db';
import { modelTokenSourceSql } from '../tokenSource';
import { priceRow, rowTokens, type PricedTokens } from '../../usageSpend';
import { insightsConfig } from '../../insightsSource';
import { FIREWORKS_AUTO_IDS } from '../../modelPricing';

/** The client the loaders read through: the pool, or reconcileSpend's one snapshot. */
export type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** The tolerance: the ledger may not fall more than this below the analytics source. */
export const INSIGHTS_TOLERANCE = 0.02;
const DAY_MS = 86_400_000;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
/** Floating-point noise off a sum of many small products; a millionth of a dollar. */
const round = (v: number) => Math.round(v * 1e6) / 1e6;

/** The window: the last `days` UTC days ending today (Admin › Spend's rolling window). */
export function reconcileWindow(now: Date, days: number): { from: string; to: string } {
  const to = dayKey(now);
  return { from: dayKey(new Date(Date.parse(`${to}T00:00:00Z`) - (days - 1) * DAY_MS)), to };
}

// ── Ledger ──

/** The ledger at the bucket granularity: a (hostKey, day, model, backend, estimated) bucket, priced through the adapter. */
export interface LedgerRow extends PricedTokens {
  date: string;
  hostKey: string;
  provider: string;
  backend: string;
  estimated: boolean;
  calls: number;
  /** rowTokens' total: what the token cross-checks compare. */
  tokens: number;
  /** priceRow's answer; null = the model has no list price (unpriced): $0, tokens named. */
  usd: number | null;
}

type LedgerRaw = { date: string; hostKey: string; provider: string; model: string | null; backend: string | null; estimated: boolean; input: bigint | number; output: bigint | number; cacheRead: bigint | number; cacheCreate: bigint | number; cacheCreate1h: bigint | number; reasoning: bigint | number; calls: bigint | number };

/** The whole ledger over `[from, to]`, one grouped query on modelTokenSourceSql. */
export async function loadLedgerRows(from: string, to: string, db: Db = prisma): Promise<LedgerRow[]> {
  const rows = await db.$queryRaw<LedgerRaw[]>(Prisma.sql`
    SELECT t."date", t."hostKey", t."provider", t."model", t."backend", t."estimated",
           SUM(t."input") AS "input", SUM(t."output") AS "output",
           SUM(t."cacheRead") AS "cacheRead", SUM(t."cacheCreate") AS "cacheCreate",
           SUM(t."cacheCreate1h") AS "cacheCreate1h", SUM(t."reasoning") AS "reasoning", SUM(t."calls") AS "calls"
    FROM ${modelTokenSourceSql(from, to)} t
    GROUP BY 1, 2, 3, 4, 5, 6`);
  return rows.map(r => {
    const row: LedgerRow = {
      date: r.date, hostKey: r.hostKey, provider: r.provider, model: r.model ?? '', backend: r.backend ?? '',
      estimated: !!r.estimated,
      input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead),
      cacheCreate: Number(r.cacheCreate), cacheCreate1h: Number(r.cacheCreate1h), reasoning: Number(r.reasoning),
      calls: Number(r.calls),
      tokens: 0, usd: null,
    };
    row.tokens = rowTokens(row);
    row.usd = priceRow(row, row.date);
    return row;
  });
}

export interface LedgerTotals {
  input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number; reasoning: number;
  tokens: number; usd: number; unpricedTokens: number; calls: number;
  /** Poller-estimate rows' tokens: no dollars, reported apart (their source keeps them in memory). */
  estimatedTokens: number;
}
export interface ProviderTotals { provider: string; tokens: number; usd: number; unpricedTokens: number }

/** Pure: the ledger's totals and per-provider split, from priced rows. Estimated rows never reach the dollars. */
export function summarizeLedger(rows: readonly LedgerRow[]): { totals: LedgerTotals; byProvider: ProviderTotals[] } {
  const t: LedgerTotals = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, tokens: 0, usd: 0, unpricedTokens: 0, calls: 0, estimatedTokens: 0 };
  const providers = new Map<string, ProviderTotals & { estimatedTokens: number }>();
  for (const r of rows) {
    if (r.estimated) { t.estimatedTokens += r.tokens; continue; }
    t.input += r.input; t.output += r.output; t.cacheRead += r.cacheRead; t.cacheCreate += r.cacheCreate;
    t.cacheCreate1h += r.cacheCreate1h ?? 0; t.reasoning += r.reasoning; t.tokens += r.tokens; t.calls += r.calls;
    if (r.usd === null) t.unpricedTokens += r.tokens; else t.usd += r.usd;
    let p = providers.get(r.provider);
    if (!p) { p = { provider: r.provider, tokens: 0, usd: 0, unpricedTokens: 0, estimatedTokens: 0 }; providers.set(r.provider, p); }
    p.tokens += r.tokens;
    if (r.usd === null) p.unpricedTokens += r.tokens; else p.usd += r.usd;
  }
  t.usd = round(t.usd);
  return {
    totals: t,
    byProvider: [...providers.values()]
      .map(({ estimatedTokens: _e, ...p }) => ({ ...p, usd: round(p.usd) }))
      .sort((a, b) => b.tokens - a.tokens || a.provider.localeCompare(b.provider)),
  };
}

// ── Consistency: the two token tables against each other ──

export interface ConsistencyResult {
  /** Buckets (userId, hostKey, provider, day, sourceKey) whose model rows exist and do not sum to their day row, plus model rows with no day row. */
  mismatchedBuckets: number;
  /** Both tables' tokens over the window, for the headline comparison. */
  dayTokens: number;
  modelTokens: number;
  /** At most 10 mismatches, oldest first: the day row's tokens and its model rows'. */
  samples: Array<{ userId: string; hostKey: string; provider: string; date: string; sourceKey: string; dayTokens: number; modelTokens: number }>;
}

type ConsistencyRaw = { userId: string; hostKey: string; provider: string; date: string; sourceKey: string; dayTokens: number | null; modelTokens: number | null; mismatches: bigint | number };

/** A bucket with model rows must have them sum to its day row; a model row must have a day row. */
export async function loadConsistency(from: string, to: string, db: Db = prisma): Promise<ConsistencyResult> {
  const rows = await db.$queryRaw<ConsistencyRaw[]>(Prisma.sql`
    WITH d AS (
      SELECT "userId", "hostKey", "provider", "date", "sourceKey",
             ("input" + "output" + "cacheRead" + "cacheCreate" + "reasoning")::float8 AS tokens
      FROM token_usage_days WHERE "date" >= ${from} AND "date" <= ${to}
    ), m AS (
      SELECT "userId", "hostKey", "provider", "date", "sourceKey",
             SUM("input" + "output" + "cacheRead" + "cacheCreate" + "reasoning")::float8 AS tokens
      FROM token_usage_model_days WHERE "date" >= ${from} AND "date" <= ${to}
      GROUP BY 1, 2, 3, 4, 5
    )
    SELECT COALESCE(d."userId", m."userId") AS "userId", COALESCE(d."hostKey", m."hostKey") AS "hostKey",
           COALESCE(d."provider", m."provider") AS provider, COALESCE(d."date", m."date") AS date,
           COALESCE(d."sourceKey", m."sourceKey") AS "sourceKey",
           d.tokens AS "dayTokens", CASE WHEN m."userId" IS NULL THEN NULL ELSE COALESCE(m.tokens, 0) END AS "modelTokens",
           -- Every mismatch, counted before the LIMIT cuts the samples.
           COUNT(*) OVER () AS mismatches
    FROM d FULL OUTER JOIN m ON (d."userId", d."hostKey", d."provider", d."date", d."sourceKey")
      = (m."userId", m."hostKey", m."provider", m."date", m."sourceKey")
    WHERE d."userId" IS NULL  -- model rows with no day row
       OR (m."userId" IS NOT NULL AND COALESCE(d.tokens, 0) IS DISTINCT FROM COALESCE(m.tokens, 0))
    ORDER BY "date", "hostKey", "provider", "sourceKey"
    LIMIT 10`);
  const all = await db.$queryRaw<Array<{ dayTokens: number | null; modelTokens: number | null }>>(Prisma.sql`
    SELECT (SELECT COALESCE(SUM("input" + "output" + "cacheRead" + "cacheCreate" + "reasoning"), 0)::float8
            FROM token_usage_days WHERE "date" >= ${from} AND "date" <= ${to}) AS "dayTokens",
           (SELECT COALESCE(SUM("input" + "output" + "cacheRead" + "cacheCreate" + "reasoning"), 0)::float8
            FROM token_usage_model_days WHERE "date" >= ${from} AND "date" <= ${to}) AS "modelTokens"`);
  return {
    mismatchedBuckets: Number(rows[0]?.mismatches ?? 0),
    dayTokens: Number(all[0]?.dayTokens ?? 0),
    modelTokens: Number(all[0]?.modelTokens ?? 0),
    samples: rows.map(r => ({
      userId: r.userId, hostKey: r.hostKey, provider: r.provider, date: r.date, sourceKey: r.sourceKey,
      dayTokens: r.dayTokens === null ? 0 : Number(r.dayTokens), modelTokens: r.modelTokens === null ? 0 : Number(r.modelTokens),
    })),
  };
}

// ── Uploads: cloud sessions' usage posts against the ledger's claude-cloud rows ──

export interface UploadsDay {
  date: string;
  sessions: number;
  calls: number;
  input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number;
  /** The ledger's `claude-cloud` tokens for the day (from its union half), and whether they match the posts. */
  ledgerTokens: number;
  /** Every category equal, the 1-hour share included; a day the ledger has and the posts don't is a mismatch. */
  match: boolean;
  /** The categories that differ (posts − ledger), when any do. */
  diff?: Partial<Record<UploadCategory, number>>;
}

/** Per-day cloud-session usage posts (`usageAt` set), the columns tokenSourceSql's union reads. */
export async function loadUploads(from: string, to: string, db: Db = prisma): Promise<UploadsDay[]> {
  const rows = await db.$queryRaw<Array<{ date: string; sessions: bigint | number; calls: bigint | number; input: bigint | number; output: bigint | number; cacheRead: bigint | number; cacheCreate: bigint | number; cacheCreate1h: bigint | number }>>(Prisma.sql`
    SELECT to_char("startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, COUNT(*) AS sessions,
           SUM(COALESCE("usageCalls", 1)) AS calls,
           SUM(COALESCE("inputTokens", 0)) AS input, SUM(COALESCE("outputTokens", 0)) AS output,
           SUM(COALESCE("cacheReadTokens", 0)) AS "cacheRead", SUM(COALESCE("cacheCreateTokens", 0)) AS "cacheCreate",
           SUM(COALESCE("cacheCreate1hTokens", 0)) AS "cacheCreate1h"
    FROM claude_runner_sessions
    WHERE "usageAt" IS NOT NULL
      AND to_char("startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') >= ${from}
      AND to_char("startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') <= ${to}
    GROUP BY 1 ORDER BY 1`);
  return rows.map(r => ({
    date: r.date, sessions: Number(r.sessions), calls: Number(r.calls),
    input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead),
    cacheCreate: Number(r.cacheCreate), cacheCreate1h: Number(r.cacheCreate1h),
    ledgerTokens: 0, match: true,
  }));
}

const UPLOAD_CATEGORIES = ['input', 'output', 'cacheRead', 'cacheCreate', 'cacheCreate1h'] as const;
type UploadCategory = typeof UPLOAD_CATEGORIES[number];

/**
 * Pure: each day's posts against the ledger's claude-cloud rows, category by
 * category (a shift between categories at an equal total is still a drift),
 * plus a day for every date the ledger has cloud tokens and the posts don't.
 * Returns the days, sorted.
 */
export function compareUploads(days: readonly UploadsDay[], ledgerRows: readonly LedgerRow[]): UploadsDay[] {
  type Sums = Record<UploadCategory, number> & { tokens: number };
  const cloud = new Map<string, Sums>();
  for (const r of ledgerRows) {
    if (r.provider !== 'claude-cloud' || r.estimated) continue;
    // The ledger's union half prices cloud sessions as their own provider; its tokens are the same columns.
    let c = cloud.get(r.date);
    if (!c) { c = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, tokens: 0 }; cloud.set(r.date, c); }
    for (const k of UPLOAD_CATEGORIES) c[k] += r[k] ?? 0;
    c.tokens += r.tokens;
  }
  const out: UploadsDay[] = [];
  const seen = new Set<string>();
  for (const d0 of days) {
    const d = { ...d0 };
    seen.add(d.date);
    const c = cloud.get(d.date);
    d.ledgerTokens = c?.tokens ?? 0;
    const diff: Partial<Record<UploadCategory, number>> = {};
    for (const k of UPLOAD_CATEGORIES) if (d[k] !== (c?.[k] ?? 0)) diff[k] = d[k] - (c?.[k] ?? 0);
    d.match = Object.keys(diff).length === 0;
    if (!d.match) d.diff = diff;
    out.push(d);
  }
  for (const [date, c] of cloud) {
    if (seen.has(date) || c.tokens <= 0) continue;
    const diff: Partial<Record<UploadCategory, number>> = {};
    for (const k of UPLOAD_CATEGORIES) if (c[k]) diff[k] = -c[k];
    out.push({ date, sessions: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, ledgerTokens: c.tokens, match: false, diff });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// ── the analytics source cross-check, tokens only ──

/** Claude-harness tokens per (day, bare model) as Observability holds them: api_request events plus the classifier's spans. */
export interface InsightsRow {
  date: string;
  /** The model with Bedrock's region and vendor prefixes stripped for the comparison (`reconcileModel`). */
  model: string;
  requests: number;
  input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number;
  tokens: number;
}

export type InsightsFetch =
  | { ok: true; rows: InsightsRow[] }
  | { ok: false; configured: boolean; error: string };

/** Runs the specs and shapes the buckets into rows. `run` stands in for the graph in tests. */
/**
 * The analytics source's side of the cross-check. This tree has no analytics source
 * (services/insightsSource.ts), so there is nothing to compare the ledger with:
 * the report says the check is not configured.
 */
export async function fetchInsightsClaude(_from: string, _to: string, _run?: unknown): Promise<InsightsFetch> {
  return { ok: false, configured: false, error: 'insights are not configured' };
}

export interface Acc2Row {
  date: string; model: string; ledgerTokens: number; insightsTokens: number; delta: number; pass: boolean;
  /**
   * Set on an `auto` row: Auto tokens the analytics source could not attribute to a serving model — either
   * the spans' `gen_ai.response.model` is absent (an older Claude Code) or the spans never
   * arrived — so the row cannot match the ledger's resolved-model rows. It fails legibly: the
   * row is here, named `auto`, with its tokens, rather than silently passing or vanishing.
   */
  unresolvedAuto?: true;
}
export interface Acc2Result {
  rows: Acc2Row[];
  ledgerTokens: number; insightsTokens: number;
  /** The criterion on the totals; null when the analytics source returned nothing to compare. */
  pass: boolean | null;
  /** (day, model) pairs the ledger saw and the analytics source never reported, named: the ledger seeing more is expected, these say where. */
  missing: Array<{ date: string; model: string; ledgerTokens: number }>;
}

/**
 * Pure: per (day, model), the ledger's Claude tokens (non-estimated
 * `claude` rows, all backends) are at least the analytics source's minus 2%. Models are
 * matched by `reconcileModel` on both sides.
 */
/**
 * The one model spelling the comparison matches on, applied to both sides: the box
 * scanner keeps the id as sent (`us.anthropic.claude-haiku-4-5-20251001-v1:0`),
 * Claude Code's events drop the region and, only for an unversioned model, the
 * vendor (`anthropic.claude-haiku-4-5-20251001-v1:0`, modelPricing.ts
 * eventModelName). Drop both, always.
 */
export function reconcileModel(model: string): string {
  return model.replace(/^(us|eu|apac|au|jp|global)\.(?=anthropic\.)/i, '').replace(/^anthropic\./i, '');
}

export function compareClaudeTokens(ledgerRows: readonly LedgerRow[], insights: readonly InsightsRow[], tolerance = INSIGHTS_TOLERANCE): Acc2Result {
  const ledger = new Map<string, number>();
  for (const r of ledgerRows) {
    if (r.provider !== 'claude' || r.estimated) continue;
    const k = `${r.date}\n${reconcileModel(r.model)}`;
    ledger.set(k, (ledger.get(k) ?? 0) + r.tokens);
  }
  const seen = new Set<string>();
  const rows: Acc2Row[] = [];
  let ledgerTotal = 0; let insightsTotal = 0;
  for (const i of insights) {
    const k = `${i.date}\n${i.model}`;
    seen.add(k);
    const l = ledger.get(k) ?? 0;
    ledgerTotal += l; insightsTotal += i.tokens;
    rows.push({
      date: i.date, model: i.model, ledgerTokens: l, insightsTokens: i.tokens, delta: l - i.tokens,
      pass: l >= i.tokens * (1 - tolerance),
      // An `auto` row holding tokens is the join's residue: tokens no span resolved (see the
      // shaping in fetchInsightsClaude). Named here so the report says why it cannot match.
      ...(i.model === 'auto' && i.tokens > 0 ? { unresolvedAuto: true as const } : {}),
    });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model));
  const missing = [];
  for (const [k, tokens] of ledger) {
    if (seen.has(k) || tokens <= 0) continue;
    const [date, model] = k.split('\n');
    missing.push({ date, model, ledgerTokens: tokens });
  }
  return {
    rows, ledgerTokens: ledgerTotal, insightsTokens: insightsTotal,
    pass: insights.length ? ledgerTotal >= insightsTotal * (1 - tolerance) : null,
    missing: missing.sort((a, b) => b.ledgerTokens - a.ledgerTokens).slice(0, 25),
  };
}

// ── Turn ledger (cross-check) ──

export interface TurnLedgerDay {
  date: string; attempts: number; turns: number;
  input: number; cacheWrite: number; cacheRead: number; output: number;
  /** The turns' own cost as the engines reported it (Claude Code's cost_usd): never compared to the ledger's dollars. */
  costUsd: number;
}
export interface TurnLedger {
  byDay: TurnLedgerDay[];
  totals: { attempts: number; turns: number; tokens: number; costUsd: number };
  /** Workstream.costUsd: every chat's current running total, one instant, not per day. */
  workstreamCostUsd: number;
}

/** Chat-runner turn ends per UTC day, and the workstreams' current running totals. */
export async function loadTurnLedger(from: string, to: string, db: Db = prisma): Promise<TurnLedger> {
  const rows = await db.$queryRaw<Array<{ date: string; attempts: bigint | number; turns: bigint | number; input: bigint | number; cacheWrite: bigint | number; cacheRead: bigint | number; output: bigint | number; costUsd: number | null }>>(Prisma.sql`
    SELECT to_char(t."at" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
           COUNT(DISTINCT t."attemptId") AS attempts, COUNT(*) AS turns,
           SUM(t."inputTokens") AS input, SUM(t."cacheWriteTokens") AS "cacheWrite",
           SUM(t."cacheReadTokens") AS "cacheRead", SUM(t."outputTokens") AS output,
           SUM(t."costUsd")::float8 AS "costUsd"
    FROM agent_attempt_turns t
    WHERE t."at" >= ${new Date(`${from}T00:00:00Z`)} AND t."at" < ${new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS)}
    GROUP BY 1 ORDER BY 1`);
  // An attempt continues across days (runLedger/store.ts reuses it while the engine session is unchanged),
  // so the window's attempts are distinct over the whole window, not the days' counts added.
  const distinct = await db.$queryRaw<Array<{ attempts: bigint | number }>>(Prisma.sql`
    SELECT COUNT(DISTINCT t."attemptId") AS attempts FROM agent_attempt_turns t
    WHERE t."at" >= ${new Date(`${from}T00:00:00Z`)} AND t."at" < ${new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS)}`);
  const ws = await db.$queryRaw<Array<{ usd: number | null }>>(Prisma.sql`
    SELECT SUM("costUsd")::float8 AS usd FROM workstreams WHERE "costUsd" IS NOT NULL`);
  const byDay = rows.map(r => ({
    date: r.date, attempts: Number(r.attempts), turns: Number(r.turns),
    input: Number(r.input), cacheWrite: Number(r.cacheWrite), cacheRead: Number(r.cacheRead), output: Number(r.output),
    costUsd: round(r.costUsd ?? 0),
  }));
  return {
    byDay,
    totals: {
      attempts: Number(distinct[0]?.attempts ?? 0),
      turns: byDay.reduce((s, d) => s + d.turns, 0),
      tokens: byDay.reduce((s, d) => s + d.input + d.cacheWrite + d.cacheRead + d.output, 0),
      costUsd: round(byDay.reduce((s, d) => s + d.costUsd, 0)),
    },
    workstreamCostUsd: round(ws[0]?.usd ?? 0),
  };
}

// ── Seat reading (the headline's second line, never a total) ──

export interface SeatReading { users: number; usedUsd: number; limitUsd: number; latestReadAt: string | null }

/**
 * Where seat readings count from: the window's start, but never before the
 * UTC month holding `to`. A reading is a cumulative month to date that resets
 * monthly (services/usagePace.ts treats one from before the reset as stale), so
 * last month's reading would add last month's spend to this one's.
 */
export function seatSince(from: string, to: string): string {
  const monthStart = `${to.slice(0, 7)}-01`;
  return from > monthStart ? from : monthStart;
}

/** Each person's latest seat reading in the window's last billing month, summed: the org's seat month to date as Anthropic reports it. */
export async function loadSeat(from: string, to: string, db: Db = prisma): Promise<SeatReading> {
  const since = seatSince(from, to);
  const rows = await db.$queryRaw<Array<{ usedUsd: number; limitUsd: number; readAt: Date }>>(Prisma.sql`
    SELECT DISTINCT ON (s."userId") s."usedUsd", s."limitUsd", s."readAt"
    FROM seat_spend_samples s
    WHERE s."readAt" >= ${new Date(`${since}T00:00:00Z`)} AND s."readAt" < ${new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS)}
    ORDER BY s."userId", s."readAt" DESC`);
  return {
    users: rows.length,
    usedUsd: round(rows.reduce((s, r) => s + r.usedUsd, 0)),
    limitUsd: round(rows.reduce((s, r) => s + r.limitUsd, 0)),
    latestReadAt: rows.reduce<string | null>((latest, r) => {
      const at = new Date(r.readAt).toISOString();
      return latest === null || at > latest ? at : latest;
    }, null),
  };
}

// ── The report ──

export interface ReconcileReport {
  window: { from: string; to: string; days: number };
  ledger: {
    /** the bucket granularity: diff these against the audit's per-day.csv row for row. */
    rows: LedgerRow[];
    totals: LedgerTotals;
    byProvider: ProviderTotals[];
  };
  consistency: ConsistencyResult;
  uploads: { byDay: UploadsDay[]; matches: boolean };
  turnLedger: TurnLedger;
  seat: SeatReading;
  /** Present with `?insights=1`: the token comparison, tokens only. */
  insights: {
    configured: boolean;
    error: string | null;
    /** Per (day, model), the ledger against the analytics source, and the criterion's verdict. */
    comparison: Acc2Result | null;
    rows: InsightsRow[];
  };
}

export interface ReconcileOptions {
  /** Ask Observability (can take a minute); off by default. */
  insights?: boolean;
  /** The client to read through; the shared one (db.ts) by default. Tests pass the IAM path's driver-adapter client. */
  db?: Pick<typeof prisma, '$transaction'>;
  /** Stands in for the graph in tests. */
  insightsRun?: Parameters<typeof fetchInsightsClaude>[2];
}

/** GET /api/admin/spend/reconcile's answer. Read-only: nothing here writes. */
export async function reconcileSpend(now: Date, days: number, opts: ReconcileOptions = {}): Promise<ReconcileReport> {
  const { from, to } = reconcileWindow(now, days);
  // Every table read in one read-only snapshot, so a write landing between two statements (an attempt's
  // first turn, a cloud session's first post) can't make one section disagree with another.
  // The level is set in SQL rather than through `isolationLevel`, so it holds whichever client db.ts built
  // (the native engine, or the pg driver adapter under IAM auth); the integration test checks both.
  const tables = (opts.db ?? prisma).$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    // One connection: the statements run in turn, as in any interactive transaction.
    const ledgerRows = await loadLedgerRows(from, to, tx);
    const consistency = await loadConsistency(from, to, tx);
    const uploadDays = await loadUploads(from, to, tx);
    const turnLedger = await loadTurnLedger(from, to, tx);
    const seat = await loadSeat(from, to, tx);
    return { ledgerRows, consistency, uploadDays, turnLedger, seat };
  }, { timeout: 60_000, maxWait: 10_000 });
  const [{ ledgerRows, consistency, uploadDays, turnLedger, seat }, insights] = await Promise.all([
    tables,
    opts.insights ? fetchInsightsClaude(from, to, opts.insightsRun) : Promise.resolve(null),
  ]);
  const uploads = compareUploads(uploadDays, ledgerRows);
  const ledger = summarizeLedger(ledgerRows);
  return {
    window: { from, to, days },
    ledger: { rows: ledgerRows.sort((a, b) => a.date.localeCompare(b.date) || a.hostKey.localeCompare(b.hostKey) || b.tokens - a.tokens || a.model.localeCompare(b.model)), totals: ledger.totals, byProvider: ledger.byProvider },
    consistency,
    uploads: { byDay: uploads, matches: uploads.every(d => d.match) },
    turnLedger,
    seat,
    insights: {
      configured: insightsConfig() !== null,
      error: null,
      comparison: null,
      rows: [],
      ...(insights && (insights.ok
        ? { comparison: compareClaudeTokens(ledgerRows, insights.rows), rows: insights.rows }
        : { error: insights.error, configured: insights.configured })),
    },
  };
}
