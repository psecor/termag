// Spend pace for the month, behind usage-pace-enabled:
// how fast a person is spending their Claude Enterprise seat's monthly limit
// against an even pace, a projection to the reset at the last 7 days' rate,
// and their Fireworks and Codex spend beside it as labelled estimates outside
// the limit. Pure: the route (routes/usagePace.ts) hands it the seat's last
// reading and the analytics source's month-to-date spend.
import { isFireworksModelId } from './modelPricing';

const DAY_MS = 86_400_000;

/** The seat's spend as the box last read it (agent/claude-plan-usage.js), in whole currency units. */
export interface SeatReading {
  usedUsd: number;
  limitUsd: number;
  limitReached: boolean;
  severity: string | null;
  currency: string;
  /** When the reading came in (ISO). */
  at: string;
}

/**
 * A `plan-usage` notice's spend, as the chat runner sends it
 * (`{ usedMinor, limitMinor, exponent, limitExponent?, currency, severity, limitReached }`),
 * in whole units; null for anything else.
 */
export function seatReadingFrom(spend: unknown, at: Date): SeatReading | null {
  if (!spend || typeof spend !== 'object') return null;
  const s = spend as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const used = num(s.usedMinor);
  const limit = num(s.limitMinor);
  const exponent = Number.isInteger(s.exponent) ? (s.exponent as number) : 2;
  const limitExponent = Number.isInteger(s.limitExponent) ? (s.limitExponent as number) : exponent;
  if (used === null || limit === null || limit <= 0 || exponent < 0 || exponent > 6 || limitExponent < 0 || limitExponent > 6) return null;
  const usedUsd = used / 10 ** exponent;
  const limitUsd = limit / 10 ** limitExponent;
  return {
    usedUsd,
    limitUsd,
    limitReached: s.limitReached === true || usedUsd >= limitUsd,
    severity: typeof s.severity === 'string' ? s.severity : null,
    currency: typeof s.currency === 'string' ? s.currency : 'USD',
    at: at.toISOString(),
  };
}

/** The month a seat's limit covers: the UTC calendar month, reset at the first of the next. */
export interface MonthWindow {
  start: Date;
  resetAt: Date;
  /** How far through the month `now` is, 0 to 1: the even pace's share of the limit. */
  elapsed: number;
  /** Days left until the reset, fractional. */
  daysLeft: number;
}

export function monthWindow(now: Date): MonthWindow {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const resetAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const span = resetAt.getTime() - start.getTime();
  const done = Math.min(span, Math.max(0, now.getTime() - start.getTime()));
  return { start, resetAt, elapsed: done / span, daysLeft: (span - done) / DAY_MS };
}

export interface DaySpend { date: string; claudeUsd: number; fireworksUsd: number; codexUsd: number }

/** The analytics source's name for a Codex series (insights/shape.ts codexCells: `Codex · <backend> · <model>`). */
const CODEX_SERIES = /^Codex · /;

/**
 * The analytics source's spend series (per day, per model) split into Claude, Fireworks
 * and Codex. A Fireworks model's cost is termag's price from its tokens and
 * Codex's is Bedrock's list rates (modelPricing.ts), so both are
 * estimates; Claude's is Claude Code's own cost_usd, a seat's and a Bedrock
 * box's alike (the analytics source doesn't tell them apart).
 */
export function dailyByProvider(series: ReadonlyArray<{ t: string; usd: Record<string, number> }>): DaySpend[] {
  // A one-day range comes back in hours; buckets of the same UTC day are summed.
  const days = new Map<string, DaySpend>();
  for (const b of series) {
    const date = new Date(b.t).toISOString().slice(0, 10);
    const day = days.get(date) ?? { date, claudeUsd: 0, fireworksUsd: 0, codexUsd: 0 };
    for (const [model, usd] of Object.entries(b.usd)) {
      if (!Number.isFinite(usd)) continue;
      // Nexus Auto's dollars are termag's price for the models that served it
      // (modelPricing.ts); an Auto row with no known serving model never
      // reaches the series, so nothing here is Claude Code's fallback rate.
      if (isFireworksModelId(model)) day.fireworksUsd += usd;
      else if (CODEX_SERIES.test(model)) day.codexUsd += usd;
      else day.claudeUsd += usd;
    }
    days.set(date, day);
  }
  return [...days.values()].sort((x, y) => x.date.localeCompare(y.date));
}

/** Dollars a day over the last `days` complete-or-current days of `daily` (fewer early in the month). */
export function recentRate(daily: readonly DaySpend[], pick: (d: DaySpend) => number, days = 7): number {
  const last = daily.slice(-days);
  if (last.length === 0) return 0;
  return last.reduce((sum, d) => sum + pick(d), 0) / last.length;
}

/** A stored seat reading (seat_spend_samples): the seat's month-to-date spend, and when it was read. */
export interface SeatSample {
  usedUsd: number;
  readAt: string;
  /** Anthropic said the seat was at its limit then (spend_limit_reached), which can be below the dollar limit. */
  limitReached?: boolean;
  /** The limit then: a reading at an earlier, lower limit isn't at this one. */
  limitUsd?: number;
}

/** A sample older than this before `now` is too old for the rate: the month's average stands in. */
export const SEAT_RATE_FRESH_MS = 2 * DAY_MS;
/** Samples spanning less than this make no rate: a few hours' burst would be projected over the rest of the month. */
export const SEAT_RATE_MIN_SPAN_MS = 6 * 3_600_000;
/** The answer's line: at most one sample an hour (the last of each), and the newest. */
export const SEAT_LINE_STEP_MS = 3_600_000;

/**
 * Dollars a day of seat spend from its readings (seat_spend_samples and the
 * latest): the rise from the oldest reading in the 7 days before `now` to the
 * newest, over the time between them. Null with fewer than two such readings,
 * when the newest is over two days old, across a reset (the spend fell), or
 * with under six hours between them.
 */
export function seatRate(samples: readonly SeatSample[], now: Date, window = 7): number | null {
  const since = now.getTime() - window * DAY_MS;
  const recent = samples.filter(s => Date.parse(s.readAt) >= since).sort((a, b) => Date.parse(a.readAt) - Date.parse(b.readAt));
  if (recent.length < 2) return null;
  const oldest = recent[0];
  const newest = recent[recent.length - 1];
  if (now.getTime() - Date.parse(newest.readAt) > SEAT_RATE_FRESH_MS) return null;
  const spanMs = Date.parse(newest.readAt) - Date.parse(oldest.readAt);
  if (spanMs < SEAT_RATE_MIN_SPAN_MS || newest.usedUsd < oldest.usedUsd) return null;
  return (newest.usedUsd - oldest.usedUsd) / (spanMs / DAY_MS);
}

/**
 * The seat's average dollars a day this month so far: its month-to-date spend over the time since the reset. Sound
 * from the first reading (the spend is zero at the reset), so it is the rate until the samples make one. Null in the
 * month's first hours, too early to average.
 */
export function monthAverageRate(seat: SeatReading, month: MonthWindow): number | null {
  // Over the time to the reading, not to now: the total is only known up to when it was read.
  const span = month.resetAt.getTime() - month.start.getTime();
  const readMs = Math.min(span, Math.max(0, Date.parse(seat.at) - month.start.getTime()));
  if (readMs / span < MIN_ELAPSED_FOR_PACE) return null;
  return seat.usedUsd / (readMs / DAY_MS);
}

/** Readings this soon after the reset that a later one undercuts are last month's (risingSamples). */
export const RESET_CLEANUP_MS = 10 * 60_000;

/**
 * The month's readings without last month's total sent again just after the reset: a reading in the reset's first
 * minutes that a later one undercuts (a box's one-minute cache, which staleAfterReset can't tell when it's a little
 * below last month's final reading). Only there: later in the month two boxes' caches can cross by a few dollars, and
 * those readings are kept. Oldest first.
 */
export function risingSamples(samples: readonly SeatSample[], monthStart: Date): SeatSample[] {
  const cutoff = monthStart.getTime() + RESET_CLEANUP_MS;
  return samples.filter((s, i) => Date.parse(s.readAt) >= cutoff || !samples.slice(i + 1).some(later => later.usedUsd < s.usedUsd));
}

/**
 * At most one sample an hour (the last of each), and always the first and the newest: the chart's line, not every 5
 * minutes. The first is where the line's readings start (seatSince), so it's never thinned away.
 */
export function thinSamples(samples: readonly SeatSample[], step = SEAT_LINE_STEP_MS): SeatSample[] {
  const out: SeatSample[] = [];
  for (const s of samples) {
    const prev = out[out.length - 1];
    const sameHour = !!prev && Math.floor(Date.parse(prev.readAt) / step) === Math.floor(Date.parse(s.readAt) / step);
    // The first is kept as it is; after it, each hour's last replaces that hour's earlier ones.
    if (sameHour && out.length > 1) out[out.length - 1] = s;
    else out.push(s);
  }
  return out;
}

/**
 * When the seat reached its current limit, as termag saw it: the first reading at it, when the month's first
 * reading was below it. Null when the first reading was already there: termag never saw it cross, and a later dip
 * (two boxes' caches crossing) doesn't make a crossing.
 */
export function hitAt(line: readonly SeatSample[], atLimit: (d: SeatSample) => boolean): string | null {
  if (line.length === 0 || atLimit(line[0])) return null;
  return line.find(atLimit)?.readAt ?? null;
}

export type PaceState = 'calm' | 'warning' | 'over';

export interface SeatPace {
  /** Spend over even spend: 1 is on pace, 1.2 is 20% ahead. Null in the month's first hours, too early to compare. */
  pace: number | null;
  usedPct: number;
  evenPct: number;
  /** At the reset, at the last 7 days' rate; null once over the limit. */
  projectedUsd: number | null;
  /** The day the projection reaches the limit, before the reset; else null. */
  hitsLimitOn: string | null;
  overByUsd: number | null;
  state: PaceState;
}

/** Ahead of even pace by more than this is a warning. */
export const WARN_PACE = 1.05;
/** At or past this share of the limit is a warning. */
export const WARN_USED = 0.9;
/** No pace before this share of the month (about 7 hours): a first charge after the reset would read as far ahead. */
export const MIN_ELAPSED_FOR_PACE = 0.01;

/**
 * The seat's pace. Warning: more than 5% ahead of even pace, 90% of the
 * limit used, or projected to reach it before the reset. Over: at the limit.
 * `rate` is dollars a day: the seat's own (seatRate, else monthAverageRate).
 */
export function seatPace(seat: SeatReading, month: MonthWindow, rate: number | null, now: Date): SeatPace {
  const usedPct = seat.usedUsd / seat.limitUsd;
  const evenPct = month.elapsed;
  const pace = evenPct >= MIN_ELAPSED_FOR_PACE ? usedPct / evenPct : null;
  if (seat.limitReached) {
    return { pace, usedPct, evenPct, projectedUsd: null, hitsLimitOn: null, overByUsd: Math.max(0, seat.usedUsd - seat.limitUsd), state: 'over' };
  }
  // No rate yet (the month's first hours): no projection, not a flat one.
  if (rate === null) {
    const warn = (pace !== null && pace > WARN_PACE) || usedPct >= WARN_USED;
    return { pace, usedPct, evenPct, projectedUsd: null, hitsLimitOn: null, overByUsd: null, state: warn ? 'warning' : 'calm' };
  }
  // From now, as the chart draws it.
  const projectedUsd = seat.usedUsd + Math.max(0, rate) * month.daysLeft;
  let hitsLimitOn: string | null = null;
  if (rate > 0 && projectedUsd >= seat.limitUsd) {
    const at = new Date(now.getTime() + ((seat.limitUsd - seat.usedUsd) / rate) * DAY_MS);
    if (at < month.resetAt) hitsLimitOn = at.toISOString().slice(0, 10);
  }
  const warn = (pace !== null && pace > WARN_PACE) || usedPct >= WARN_USED || hitsLimitOn !== null;
  return { pace, usedPct, evenPct, projectedUsd, hitsLimitOn, overByUsd: null, state: warn ? 'warning' : 'calm' };
}

export interface ProviderSpend {
  usd: number;
  /** At the reset, at the last 7 days' rate. */
  projectedUsd: number;
  /** termag's estimate from tokens, not a bill. */
  estimate: boolean;
}

export interface UsagePace {
  now: string;
  month: { start: string; resetAt: string };
  /** The seat's last reading this month, or null: no claude.ai seat (a Bedrock box), or none read yet. */
  seat: SeatReading | null;
  /** The last reading is from before this month's reset: a seat, waiting for this month's first reading. */
  seatWaiting: boolean;
  pace: SeatPace | null;
  /** From the analytics source, month to date; null when the analytics source isn't configured or didn't answer. */
  providers: { claude: ProviderSpend; fireworks: ProviderSpend; codex: ProviderSpend } | null;
  daily: DaySpend[];
  /** The seat's stored readings this month (seat_spend_samples), at most one an hour, oldest first. */
  seatSamples: SeatSample[];
  /**
   * When the seat's line starts: its first reading this month. termag has nothing of the seat from before it (no
   * backfill: Anthropic gives only the current total), so the chart draws a plain line from the reset to it.
   */
  seatSince: string | null;
  /** Where the projection's rate came from: the seat's readings over up to 7 days, or its month-to-date average. */
  rateFrom: 'seat' | 'month' | null;
  /**
   * At the limit: when termag first saw the seat at or past it this month (its first reading there), or null when it
   * reached the limit before termag's first reading (or isn't at it).
   */
  limitHitAt: string | null;
  insights: 'ok' | 'unconfigured' | 'unavailable';
  /**
   * Whether the person's boxes reach Claude through termag's Bedrock gateway (User.claudeGatewayEnabled), which has
   * no claude.ai login to read the seat with: why there's no seat reading, when there isn't one.
   */
  claudeGateway: boolean;
}

/** The whole answer for GET /api/usage/pace. */
export function usagePace(input: {
  now: Date;
  seat: SeatReading | null;
  daily: DaySpend[] | null;
  insights: UsagePace['insights'];
  seatSamples?: readonly SeatSample[];
  claudeGateway?: boolean;
}): UsagePace {
  const month = monthWindow(input.now);
  // A reading from before the reset is last month's spend, not this month's.
  const stale = !!input.seat && Date.parse(input.seat.at) < month.start.getTime();
  const seat = stale ? null : input.seat;
  const daily = input.daily ?? [];
  const claudeRate = recentRate(daily, d => d.claudeUsd);
  const fireworksRate = recentRate(daily, d => d.fireworksUsd);
  const codexRate = recentRate(daily, d => d.codexUsd);
  const sum = (pick: (d: DaySpend) => number) => daily.reduce((s, d) => s + pick(d), 0);
  // This month's readings up to the latest, which is one of them even before it's stored; any a later one undercuts
  // dropped (last month's total sent again after the reset).
  const month_ = seat ? (input.seatSamples ?? []).filter(d => Date.parse(d.readAt) >= month.start.getTime() && Date.parse(d.readAt) < Date.parse(seat.at)) : [];
  const line = seat ? risingSamples([...month_, { usedUsd: seat.usedUsd, readAt: seat.at, limitReached: seat.limitReached, limitUsd: seat.limitUsd }], month.start) : [];
  // At the current limit: a reading taken under a different limit (it was raised mid-month) doesn't count.
  // Against the current limit: at it when the spend is, or Anthropic said capped under this same limit; below it
  // only when neither. A cap under another limit (raised or lowered mid-month) says nothing about this one.
  const sameLimit = (d: SeatSample) => d.limitUsd === undefined || d.limitUsd === seat?.limitUsd;
  const atLimit = (d: SeatSample) => seat !== null && (d.usedUsd >= seat.limitUsd || (d.limitReached === true && sameLimit(d)));
  // The rate is the seat's own, never the analytics source's (termag only): its readings over up to 7 days; until they span six
  // hours, its month-to-date average.
  const seatOwnRate = seatRate(line, input.now);
  const averageRate = seat ? monthAverageRate(seat, month) : null;
  const rate = seatOwnRate ?? averageRate;
  const providers = input.daily ? {
    claude: { usd: sum(d => d.claudeUsd), projectedUsd: sum(d => d.claudeUsd) + claudeRate * month.daysLeft, estimate: false },
    fireworks: { usd: sum(d => d.fireworksUsd), projectedUsd: sum(d => d.fireworksUsd) + fireworksRate * month.daysLeft, estimate: true },
    codex: { usd: sum(d => d.codexUsd), projectedUsd: sum(d => d.codexUsd) + codexRate * month.daysLeft, estimate: true },
  } : null;
  return {
    now: input.now.toISOString(),
    month: { start: month.start.toISOString(), resetAt: month.resetAt.toISOString() },
    seat,
    seatWaiting: stale,
    pace: seat ? seatPace(seat, month, rate, input.now) : null,
    providers,
    daily,
    seatSamples: thinSamples(line),
    seatSince: line[0]?.readAt ?? null,
    // Only when an earlier reading was under the limit: otherwise termag never saw it cross, so it can't say when.
    limitHitAt: seat?.limitReached ? hitAt(line, atLimit) : null,
    rateFrom: seat ? (seatOwnRate !== null ? 'seat' : averageRate !== null ? 'month' : null) : null,
    insights: input.insights,
    claudeGateway: input.claudeGateway === true,
  };
}
