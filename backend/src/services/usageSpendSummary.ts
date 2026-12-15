/**
 * The person's own spend, month to date and today (
 * Routes, T4): the ledger's token rows, priced on read through the one adapter
 * (`priceRow`, services/usageSpend.ts). One indexed query (modelTokenSourceSql
 * narrowed to the user, on the `(userId, date)` index of each token table),
 * grouped by what pricing and coverage need; nothing is priced in SQL.
 *
 * - The month is `monthWindow` (UTC) up to today. "Today" (T12) is the viewer's:
 *   from midnight in their time zone (`?tz=`, else User.timeZone, else UTC) to
 *   now, summed from the hour rows (token_usage_hours, the last 72 hours) of
 *   every host and harness that has them. An hour counts when its midpoint is
 *   at or after that midnight, so a half-hour zone's first hour is the one
 *   straddling it. A host and harness with no hour rows (an agent from before
 *   T12, vibe) counts its day row dated today's local date instead, its part
 *   named in `today.dayRowsUsd`. A cloud session counts when it started since
 *   midnight. The month stays UTC, so in a zone ahead of UTC on the 1st, today
 *   can hold hours of the month before.
 * - Rows counted: box scans (`estimated = false`), priced per model, and cloud
 *   sessions (`claude-cloud`). Poller estimates have no dollars: their tokens
 *   are `coverage.estimatedTokens`. The tmux poller keeps them in memory
 *   (services/tmuxPoller.ts getPollerUsage, as GET /api/usage reads them), not
 *   in the token tables, so they are read from there; a ledger row marked
 *   `estimated` (none is written today) counts the same way.
 * - Fallback-rate policy: a row whose model has no list price counts
 *   $0, its tokens in `coverage.unpricedTokens` and named in `unpriced`.
 * - Unattributed share: priced dollars of non-estimated box-scan rows
 *   with no project, over priced dollars of all non-estimated box-scan rows.
 *   Out of both, and reported on their own (`excluded`): `claude-cloud` rows
 *   (never attributed) and sources whose directory is `$HOME` or under `/tmp`
 *   (unattributable by design). Estimates are out because they have no dollars.
 * - Cursor estimate (`cursorEstimate`, behind cursor-spend-estimate-enabled):
 *   the poller's Cursor tokens at Cursor's rates (services/cursorSpendEstimate.ts),
 *   display only. It is beside the ledger's figures and in none of them: not
 *   in month, today, byProvider or coverage. Absent with the flag off, and
 *   null with the flag on and no Cursor tokens seen.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { CLOUD_TOKEN_PROVIDER, modelTokenSourceSql } from './admin/tokenSource';
import { getPollerUsage } from './tmuxPoller';
import { addDaysToKey, dayKeyIn, midnightIn } from './timeZone';
import { monthWindow } from './usagePace';
import { priceRow, rowTokens, type PricedTokens } from './usageSpend';
import { cursorEstimate, type CursorEstimate } from './cursorSpendEstimate';

/** One grouped ledger row: a (provider, day, model, backend) of the user's, split by attribution. */
export interface SpendRow extends PricedTokens {
  provider: string;
  backend: string;
  date: string;
  estimated: boolean;
  /** No project: the row's `projectId` is null. */
  unattributed: boolean;
  /**
   * The source's directory, for unattributed rows only ('' otherwise): the day
   * row's `cwdHint` (a real path) when it has one, else its `sourceKey` (the
   * encoded Claude log dir, or Codex's and pi's cwd).
   */
  sourceKey: string;
}

export interface BackendSpend { backend: string; monthUsd: number; todayUsd: number; unpricedTokens: number }
/**
 * One provider's month and today, and the same split by the inference backend its rows ran on (`byBackend`: Claude on
 * Bedrock vs Fireworks, review on #2552), most spent first. The provider's figures are the sum of its backends'.
 */
export interface ProviderSpend { provider: string; monthUsd: number; todayUsd: number; unpricedTokens: number; byBackend: BackendSpend[] }
export interface UnpricedModel { provider: string; model: string; backend: string; tokens: number }

export interface SpendSummary {
  month: { usd: number; from: string; to: string };
  today: {
    usd: number;
    /** The viewer's calendar day, YYYY-MM-DD in `timeZone`. */
    date: string;
    timeZone: string;
    /** The instant that day started (ISO). */
    from: string;
    /** The part of `usd` from day rows (sources with no hour rows: an agent from before T12, vibe), so not cut at `from`. */
    dayRowsUsd: number;
  };
  byProvider: ProviderSpend[];
  coverage: {
    /** Poller estimates' tokens: no dollars (context-% × a window guess). */
    estimatedTokens: number;
    /** Tokens of rows with no list price, counted $0. */
    unpricedTokens: number;
    unpriced: UnpricedModel[];
    /** The unattributed share's numerator and denominator, and their ratio (null when nothing attributable was priced). */
    unattributedUsd: number;
    attributableUsd: number;
    unattributedShare: number | null;
    /** Left out of the unattributed share by name, in the headline all the same. */
    excluded: { cloudUsd: number; homeOrTmpUsd: number };
  };
  /**
   * Cursor at Cursor's rates, an estimate from the poller's tokens: never a
   * ledger dollar, folded into no figure above. Present only with
   * cursor-spend-estimate-enabled on; null when the poller saw no Cursor tokens.
   */
  cursorEstimate?: CursorEstimate | null;
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
/** Floating-point noise off a sum of many small products; a millionth of a dollar. */
const round = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * Whether a source directory is `$HOME` itself or under `/tmp`: attributable to
 * no project by design. A real path is matched exactly. An encoded Claude log
 * dir ('/' and '.' → '-', so `/home/u` is `-home-u`) is only the fallback for
 * a row with no `cwdHint`: the encoding is lossy (`/tmp-work` and `/tmp/work`
 * are both `-tmp-work`), so it is read as the more common `/tmp/…`.
 */
export function isHomeOrTmp(sourceKey: string): boolean {
  if (sourceKey.startsWith('/')) return /^\/(home\/[^/]+|root)\/?$/.test(sourceKey) || /^\/tmp(\/|$)/.test(sourceKey);
  return /^-(home-[^-]+|root)$/.test(sourceKey) || /^-tmp(-|$)/.test(sourceKey);
}

/** One ledger row counted in the viewer's today: an hour row, or a day row of a source with none (`dayRow`). */
export interface TodayRow extends PricedTokens {
  provider: string;
  backend: string;
  /** The UTC day it is priced on: the hour's, the day row's, or the day a cloud session started. */
  date: string;
  estimated: boolean;
  dayRow: boolean;
}

/** The viewer's today, already cut (loadTodayRows). */
export interface TodayInput { timeZone: string; date: string; from: Date; rows: readonly TodayRow[] }

/** The poller's estimates by day (getPollerUsage's shape): tokens only. */
export type PollerDays = Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number; reasoning: number }>;

/**
 * Pure: the summary of the user's grouped rows, and their poller estimates, for the month that holds `now`.
 * `todayIn` is the viewer's today; without it, today is the UTC day of the month's own rows.
 */
export function summarizeSpend(rows: readonly SpendRow[], now: Date, poller: PollerDays = {}, todayIn?: TodayInput): SpendSummary {
  const from = dayKey(monthWindow(now).start);
  const today = dayKey(now);
  let monthUsd = 0;
  let todayUsd = 0;
  let dayRowsUsd = 0;
  let estimatedTokens = 0;
  let unpricedTokens = 0;
  let unattributedUsd = 0;
  let attributableUsd = 0;
  let cloudUsd = 0;
  let homeOrTmpUsd = 0;
  const providers = new Map<string, ProviderSpend>();
  const backends = new Map<string, Map<string, BackendSpend>>();
  const providerOf = (provider: string) => {
    let p = providers.get(provider);
    if (!p) { p = { provider, monthUsd: 0, todayUsd: 0, unpricedTokens: 0, byBackend: [] }; providers.set(provider, p); }
    return p;
  };
  const backendOf = (provider: string, backend: string) => {
    let m = backends.get(provider);
    if (!m) { m = new Map(); backends.set(provider, m); }
    let b = m.get(backend);
    if (!b) { b = { backend, monthUsd: 0, todayUsd: 0, unpricedTokens: 0 }; m.set(backend, b); }
    return b;
  };
  const unpriced = new Map<string, UnpricedModel>();
  for (const [date, d] of Object.entries(poller)) {
    if (date >= from && date <= today) estimatedTokens += d.input + d.output + d.reasoning + d.cacheRead + d.cacheCreate;
  }
  for (const r of rows) {
    if (r.date < from || r.date > today) continue;
    const tokens = rowTokens(r);
    if (r.estimated) { estimatedTokens += tokens; continue; }
    const p = providerOf(r.provider);
    const usd = priceRow(r, r.date);
    if (usd === null) {
      unpricedTokens += tokens;
      p.unpricedTokens += tokens;
      backendOf(r.provider, r.backend).unpricedTokens += tokens;
      const k = `${r.provider}\n${r.backend}\n${r.model}`;
      const u = unpriced.get(k) ?? { provider: r.provider, model: r.model, backend: r.backend, tokens: 0 };
      u.tokens += tokens;
      unpriced.set(k, u);
      continue;
    }
    monthUsd += usd;
    p.monthUsd += usd;
    const b = backendOf(r.provider, r.backend);
    b.monthUsd += usd;
    if (!todayIn && r.date === today) { todayUsd += usd; p.todayUsd += usd; b.todayUsd += usd; dayRowsUsd += usd; }
    if (r.provider === CLOUD_TOKEN_PROVIDER) cloudUsd += usd;
    else if (r.unattributed && isHomeOrTmp(r.sourceKey)) homeOrTmpUsd += usd;
    else {
      attributableUsd += usd;
      if (r.unattributed) unattributedUsd += usd;
    }
  }
  // The viewer's today: its own rows, which may reach into the month before (a zone ahead of UTC on the 1st).
  // Their unpriced tokens are the month's already (or, before it, not the month's): only dollars are added.
  for (const r of todayIn?.rows ?? []) {
    if (r.estimated) continue;
    const usd = priceRow(r, r.date);
    if (usd === null) continue;
    todayUsd += usd;
    providerOf(r.provider).todayUsd += usd;
    backendOf(r.provider, r.backend).todayUsd += usd;
    if (r.dayRow) dayRowsUsd += usd;
  }
  const byProvider = [...providers.values()]
    .map(p => ({
      ...p, monthUsd: round(p.monthUsd), todayUsd: round(p.todayUsd),
      byBackend: [...(backends.get(p.provider)?.values() ?? [])]
        .map(b => ({ ...b, monthUsd: round(b.monthUsd), todayUsd: round(b.todayUsd) }))
        .sort((a, b) => b.monthUsd - a.monthUsd || b.todayUsd - a.todayUsd || b.unpricedTokens - a.unpricedTokens || a.backend.localeCompare(b.backend)),
    }))
    .sort((a, b) => b.monthUsd - a.monthUsd || b.unpricedTokens - a.unpricedTokens || a.provider.localeCompare(b.provider));
  return {
    month: { usd: round(monthUsd), from, to: today },
    today: {
      usd: round(todayUsd),
      date: todayIn?.date ?? today,
      timeZone: todayIn?.timeZone ?? 'UTC',
      from: (todayIn?.from ?? new Date(`${today}T00:00:00.000Z`)).toISOString(),
      dayRowsUsd: round(dayRowsUsd),
    },
    byProvider,
    coverage: {
      estimatedTokens,
      unpricedTokens,
      unpriced: [...unpriced.values()].sort((a, b) => b.tokens - a.tokens),
      unattributedUsd: round(unattributedUsd),
      attributableUsd: round(attributableUsd),
      unattributedShare: attributableUsd > 0 ? unattributedUsd / attributableUsd : null,
      excluded: { cloudUsd: round(cloudUsd), homeOrTmpUsd: round(homeOrTmpUsd) },
    },
  };
}

type Raw = { provider: string; date: string; model: string; backend: string; estimated: boolean; unattributed: boolean; sourceKey: string; input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number; reasoning: number };

/** The user's ledger rows for the month to date (UTC), grouped for summarizeSpend. */
export async function loadSpendRows(userId: string, now: Date): Promise<SpendRow[]> {
  const from = dayKey(monthWindow(now).start);
  const to = dayKey(now);
  const rows = await prisma.$queryRaw<Raw[]>(Prisma.sql`
    SELECT t."provider", t."date", t."model", t."backend", t."estimated",
           (t."projectId" IS NULL) AS "unattributed",
           CASE WHEN t."projectId" IS NULL THEN COALESCE(
             (SELECT d."cwdHint" FROM token_usage_days d
              WHERE d."userId" = t."userId" AND d."hostKey" = t."hostKey" AND d."provider" = t."provider"
                AND d."date" = t."date" AND d."sourceKey" = t."sourceKey"),
             t."sourceKey") ELSE '' END AS "sourceKey",
           SUM(t."input")::float8 AS "input", SUM(t."output")::float8 AS "output",
           SUM(t."cacheRead")::float8 AS "cacheRead", SUM(t."cacheCreate")::float8 AS "cacheCreate",
           SUM(t."cacheCreate1h")::float8 AS "cacheCreate1h", SUM(t."reasoning")::float8 AS "reasoning"
    FROM ${modelTokenSourceSql(from, to, userId)} t
    GROUP BY 1, 2, 3, 4, 5, 6, 7`);
  return rows.map(r => ({
    provider: r.provider, date: r.date, model: r.model ?? '', backend: r.backend ?? '', estimated: !!r.estimated,
    unattributed: !!r.unattributed, sourceKey: r.sourceKey ?? '',
    input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead), cacheCreate: Number(r.cacheCreate),
    cacheCreate1h: Number(r.cacheCreate1h), reasoning: Number(r.reasoning),
  }));
}

/** How far back hour rows are kept (agent/usage-scanner.js HOUR_WINDOW_HOURS). */
export const HOUR_WINDOW_MS = 72 * 3_600_000;
const HALF_HOUR_MS = 1_800_000;

/** Pure: the viewer's today at `now` in `timeZone`: its date, the instant its midnight was, and the next midnight. */
export function todayWindow(now: Date, timeZone: string): { date: string; from: Date; until: Date } {
  const date = dayKeyIn(now, timeZone);
  return { date, from: midnightIn(date, timeZone), until: midnightIn(addDaysToKey(date, 1), timeZone) };
}

type TodayRaw = { provider: string; date: string; model: string; backend: string; estimated: boolean; dayRow: boolean; input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number; reasoning: number };

/**
 * The user's ledger rows in their today (summarizeSpend's TodayInput), in one
 * query on the `(userId, hour)` and `(userId, date)` indexes:
 *  - hour rows whose hour's midpoint is in [midnight, next midnight), up to now:
 *    in a half-hour zone the hour straddling the next midnight has started by
 *    late evening, and is tomorrow's;
 *  - day rows dated today's local date, of a (host, harness) with no hour row
 *    in the last 72 hours, and not a cloud session's;
 *  - cloud sessions started in [midnight, now], priced on the UTC day they started.
 */
export async function loadTodayRows(userId: string, now: Date, timeZone: string): Promise<TodayInput> {
  const { date, from, until } = todayWindow(now, timeZone);
  const utc = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const rows = await prisma.$queryRaw<TodayRaw[]>(Prisma.sql`
    SELECT t."provider", t."date", t."model", t."backend", t."estimated", t."dayRow",
           SUM(t."input")::float8 AS "input", SUM(t."output")::float8 AS "output",
           SUM(t."cacheRead")::float8 AS "cacheRead", SUM(t."cacheCreate")::float8 AS "cacheCreate",
           SUM(t."cacheCreate1h")::float8 AS "cacheCreate1h", SUM(t."reasoning")::float8 AS "reasoning"
    FROM (
      SELECT h."provider", to_char(h."hour", 'YYYY-MM-DD') AS "date", h."model", h."backend", false AS "estimated", false AS "dayRow",
             h."input", h."output", h."cacheRead", h."cacheCreate", h."cacheCreate1h", h."reasoning"
      FROM token_usage_hours h
      WHERE h."userId" = ${userId} AND h."hour" >= ${utc(new Date(from.getTime() - HALF_HOUR_MS))} AND h."hour" <= ${utc(now)}
        AND h."hour" < ${utc(new Date(until.getTime() - HALF_HOUR_MS))}
      UNION ALL
      SELECT d."provider", d."date", d."model", d."backend", d."estimated", true AS "dayRow",
             d."input", d."output", d."cacheRead", d."cacheCreate", d."cacheCreate1h", d."reasoning"
      FROM ${modelTokenSourceSql(date, date, userId)} d
      WHERE d."provider" <> ${CLOUD_TOKEN_PROVIDER}
        AND NOT EXISTS (
          SELECT 1 FROM token_usage_hours x
          WHERE x."userId" = ${userId} AND x."hostKey" = d."hostKey" AND x."provider" = d."provider"
            AND x."hour" >= ${utc(new Date(now.getTime() - HOUR_WINDOW_MS))})
      UNION ALL
      SELECT ${CLOUD_TOKEN_PROVIDER}::text AS "provider", to_char(c."startedAt", 'YYYY-MM-DD') AS "date",
             COALESCE(c."model", '') AS "model", 'anthropic'::text AS "backend", false AS "estimated", false AS "dayRow",
             COALESCE(c."inputTokens", 0) AS "input", COALESCE(c."outputTokens", 0) AS "output",
             COALESCE(c."cacheReadTokens", 0) AS "cacheRead", COALESCE(c."cacheCreateTokens", 0) AS "cacheCreate",
             COALESCE(c."cacheCreate1hTokens", 0) AS "cacheCreate1h", 0::bigint AS "reasoning"
      FROM claude_runner_sessions c
      WHERE c."userId" = ${userId} AND c."usageAt" IS NOT NULL AND c."startedAt" >= ${utc(from)} AND c."startedAt" <= ${utc(now)}
    ) t
    GROUP BY t."provider", t."date", t."model", t."backend", t."estimated", t."dayRow"`);
  return {
    timeZone, date, from,
    rows: rows.map(r => ({
      provider: r.provider, date: r.date, model: r.model ?? '', backend: r.backend ?? '', estimated: !!r.estimated, dayRow: !!r.dayRow,
      input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead), cacheCreate: Number(r.cacheCreate),
      cacheCreate1h: Number(r.cacheCreate1h), reasoning: Number(r.reasoning),
    })),
  };
}

export interface SpendSummaryOptions {
  /** The viewer's IANA zone for today; UTC when absent. */
  timeZone?: string;
  load?: typeof loadSpendRows;
  loadToday?: typeof loadTodayRows;
  poller?: (unixUsername: string) => PollerDays;
  /** cursor-spend-estimate-enabled for the caller (read by the route): add `cursorEstimate`. */
  cursorEstimate?: boolean;
}

/** GET /api/usage/spend's answer for the user at `now`: the ledger, plus the poller's live estimates (tokens only). */
export async function spendSummary(
  user: { id: string; unixUsername: string },
  now: Date,
  { timeZone = 'UTC', load = loadSpendRows, loadToday = loadTodayRows, poller = getPollerUsage, cursorEstimate: withCursor = false }: SpendSummaryOptions = {},
): Promise<SpendSummary> {
  const [rows, today] = await Promise.all([load(user.id, now), loadToday(user.id, now, timeZone)]);
  const days = poller(user.unixUsername);
  const summary = summarizeSpend(rows, now, days, today);
  if (!withCursor) return summary;
  return { ...summary, cursorEstimate: cursorEstimate(days, summary.month.from, summary.month.to) };
}
