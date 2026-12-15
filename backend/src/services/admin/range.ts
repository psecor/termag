/**
 * Time-range parsing for the admin API and MCP tools. Pure.
 *
 * `range` is `today | 7d | 30d` (the dashboard's picker) or an explicit
 * `from`/`to` pair of YYYY-MM-DD keys (inclusive). Day keys are UTC, matching
 * token_usage_days / project_visits / warp_samples. work_time_entries dates
 * are each person's own day (docs/agents/gotchas.md, worktime-day-is-the-persons),
 * else server-local: for a range that reaches today, `worktimeKeys` adds the
 * server-local today key when it differs from the UTC one, and nothing else
 * — so totals cover the labelled range, not N+1 days. On a UTC orchestrator
 * the two key sets are identical. Since a person's day is their own, a
 * range's edge days shift by their offset: a New York evening (UTC's next
 * day) counts on the day before in admin's UTC days. Widening the keys would
 * count everyone's whole day beyond the range instead, so they stay as is.
 * Browser requests can opt into a calendar with `tz`. Timestamp windows then
 * use that calendar and stop at the request time, and a `to` past the viewer's
 * today is clamped to it so a chart shows no empty future days. Callers that
 * resolve their own windows from the range (the analytics source) pass `clampEndToToday:
 * false` and get the requested days back. UTC rollups still use UTC keys, and
 * working-time rollups use the requested range of contributor dates.
 */
import { addDaysToKey, dayKeyIn, isTimeZone, midnightIn } from '../timeZone';

export type RangeId = 'today' | '7d' | '30d';

export interface Range {
  id: RangeId | 'custom';
  /** Inclusive calendar day keys, oldest first. */
  keys: string[];
  sinceKey: string;
  untilKey: string;
  /** Start of sinceKey for timestamp columns. */
  sinceTs: Date;
  /** Exclusive end for timestamp columns. */
  untilTs: Date;
  days: number;
  /** Keys for work_time_entries. Legacy callers may include a server-local straddle day. */
  worktimeKeys: string[];
  worktimeSinceKey: string;
  worktimeUntilKey: string;
  /** The same-length period immediately before, for deltas. */
  priorKeys: string[];
  /** Present for browser requests that opt into the viewer's calendar. */
  timeZone?: string;
  /** The request instant. */
  asOf?: Date;
}

export function dayKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function keyToDate(key: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) || dayKey(d) !== key ? null : d;
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86_400_000);
}

function keysBetween(from: Date, to: Date): string[] {
  const out: string[] = [];
  for (let d = from; d.getTime() <= to.getTime(); d = addDays(d, 1)) out.push(dayKey(d));
  return out;
}

export const MAX_RANGE_DAYS = 400;

export function parseChartTimeZone(raw: unknown): string | undefined {
  // Named zones work in both Intl and PostgreSQL. Ignore unknown client zones.
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(raw) && isTimeZone(raw) ? raw : undefined;
}

export function calendarDay(at: Date, timeZone?: string): string {
  return timeZone ? dayKeyIn(at, timeZone) : dayKey(at);
}

export function calendarMidnight(key: string, timeZone?: string): Date {
  return timeZone ? midnightIn(key, timeZone) : new Date(`${key}T00:00:00Z`);
}

/** Calendar arithmetic on a date key. */
export function weekKey(key: string, startsOn = 1): string {
  const date = calendarMidnight(key);
  return dayKey(addDays(date, -((date.getUTCDay() - startsOn + 7) % 7)));
}

/** Monday-based calendar weeks, with the current one ending at the request instant. */
export function weeklyWindows(startKey: string, now: Date, timeZone?: string) {
  const lastKey = weekKey(calendarDay(now, timeZone));
  const windows: Array<{ key: string; from: Date; until: Date }> = [];
  for (let key = startKey; key <= lastKey; key = addDaysToKey(key, 7)) {
    windows.push({
      key, from: calendarMidnight(key, timeZone),
      until: key === lastKey ? new Date(now.getTime() + 1) : calendarMidnight(addDaysToKey(key, 7), timeZone),
    });
  }
  return windows;
}

export function trailingWeekKey(now: Date, weeks: number, timeZone?: string): string {
  return addDaysToKey(weekKey(calendarDay(now, timeZone)), -7 * (weeks - 1));
}

/** UTC date-key sources have already been aggregated and retain their own calendar. */
export function utcRollupRange(range: Range): Range {
  if (range.timeZone && range.id !== 'custom') {
    const utc = parseRange({ range: range.id }, range.asOf);
    if (!('error' in utc)) return utc;
  }
  return range;
}

export interface ParseRangeOptions {
  /**
   * End a `to` later than the viewer's today at today, so a local-time chart
   * shows no empty future days. Defaults to true; the analytics source, which derives its
   * own window from the range's days, passes false to keep the requested range.
   */
  clampEndToToday?: boolean;
}

export function parseRange(
  q: { range?: unknown; from?: unknown; to?: unknown; tz?: unknown },
  now: Date = new Date(),
  { clampEndToToday = true }: ParseRangeOptions = {},
): Range | { error: string } {
  const timeZone = parseChartTimeZone(q.tz);
  const today = calendarDay(now, timeZone);
  const todayStart = calendarMidnight(today);
  let from: Date; let to: Date; let id: Range['id'];

  if (typeof q.from === 'string' || typeof q.to === 'string') {
    const f = typeof q.from === 'string' ? keyToDate(q.from) : null;
    const t = typeof q.to === 'string' ? keyToDate(q.to) : todayStart;
    if (!f || !t) return { error: 'from/to must be YYYY-MM-DD' };
    if (t.getTime() < f.getTime()) return { error: 'to must not precede from' };
    if ((t.getTime() - f.getTime()) / 86_400_000 + 1 > MAX_RANGE_DAYS) return { error: `range may not exceed ${MAX_RANGE_DAYS} days` };
    from = f; to = clampEndToToday && timeZone && t > todayStart ? todayStart : t; id = 'custom';
    if (to < from) return { error: 'from must not be in the future' };
  } else {
    const r = (typeof q.range === 'string' ? q.range : '7d') as RangeId;
    if (!['today', '7d', '30d'].includes(r)) return { error: 'range must be today, 7d or 30d' };
    const n = r === 'today' ? 1 : r === '7d' ? 7 : 30;
    to = todayStart; from = addDays(todayStart, -(n - 1)); id = r;
  }

  const keys = keysBetween(from, to);
  const priorKeys = keysBetween(addDays(from, -keys.length), addDays(from, -1));
  const worktimeKeys = [...keys];
  if (!timeZone && keys[keys.length - 1] === today) {
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (!worktimeKeys.includes(localToday)) worktimeKeys.push(localToday);
    worktimeKeys.sort();
  }
  return {
    id, keys, sinceKey: keys[0], untilKey: keys[keys.length - 1],
    sinceTs: calendarMidnight(keys[0], timeZone),
    untilTs: timeZone && dayKey(to) === today ? now : calendarMidnight(dayKey(addDays(to, 1)), timeZone),
    days: keys.length,
    worktimeKeys, worktimeSinceKey: worktimeKeys[0], worktimeUntilKey: worktimeKeys[worktimeKeys.length - 1],
    priorKeys, ...(timeZone ? { timeZone, asOf: now } : {}),
  };
}

/** Zero-fill a per-day series over the range's keys. */
export function fillDays<T>(keys: string[], byKey: Map<string, T>, empty: () => T): Array<{ date: string } & T> {
  return keys.map(date => ({ date, ...(byKey.get(date) ?? empty()) }));
}
