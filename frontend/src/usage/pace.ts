// The spend pace as the browser shows it: the answer of
// GET /api/usage/pace, and what Settings › Usage and the sidebar widget say
// about it. Pure, so both read the numbers the same way.

export interface SeatReading { usedUsd: number; limitUsd: number; limitReached: boolean; severity: string | null; currency: string; at: string }
export interface SeatPace {
  pace: number | null; usedPct: number; evenPct: number; projectedUsd: number | null;
  hitsLimitOn: string | null; overByUsd: number | null; state: 'calm' | 'warning' | 'over';
}
export interface ProviderSpend { usd: number; projectedUsd: number; estimate: boolean }
export interface UsagePace {
  now: string;
  month: { start: string; resetAt: string };
  seatWaiting: boolean;
  seat: SeatReading | null;
  pace: SeatPace | null;
  providers: { claude: ProviderSpend; fireworks: ProviderSpend; codex: ProviderSpend } | null;
  daily: Array<{ date: string; claudeUsd: number; fireworksUsd: number; codexUsd: number }>;
  /** The seat's stored readings this month, at most one an hour, oldest first. */
  seatSamples?: Array<{ usedUsd: number; readAt: string }>;
  /** The day rows a server from before the samples sends instead (#2252); read only when seatSamples is missing. */
  seatDaily?: Array<{ usedUsd: number; readAt: string }>;
  /** The seat's first reading this month: the line is termag's readings from here on, with none before it. */
  seatSince?: string | null;
  /** The projection's rate: the seat's readings over up to 7 days, or its month-to-date average. */
  rateFrom?: 'seat' | 'month' | null;
  /** At the limit: when termag first saw the seat there, if it saw it cross. */
  limitHitAt?: string | null;
  insights: 'ok' | 'unconfigured' | 'unavailable';
  /** The person's boxes reach Claude through termag's Bedrock gateway, which has no claude.ai login to read the seat with. */
  claudeGateway?: boolean;
}

/** Where the Claude figure with a seat comes from: the account's own meter, so every machine and claude.ai are in it. */
export const SEAT_SOURCE = 'Your whole seat, from Anthropic';
/** And without one: only what termag's own telemetry saw. */
export const TERMAG_ONLY = 'termag only';

/** Why there's no seat reading, in a clause: "your boxes reach Claude through …" or "none of your boxes has read it yet". */
export function noSeatReason(u: UsagePace, short = false): string {
  if (u.claudeGateway) {
    return short ? 'your boxes use termag\'s Bedrock gateway, with no claude.ai login'
      : 'Your boxes reach Claude through termag\'s Bedrock gateway instead, so there\'s none to read it with.';
  }
  return short ? 'no box has read it from Anthropic yet' : 'None of your boxes has read it yet.';
}

/** How long ago an instant was, against the answer's now: "just now", "5 min ago", "3 h ago", "2 days ago". */
export function agoWords(iso: string, nowIso: string): string {
  const mins = Math.max(0, Math.round((Date.parse(nowIso) - Date.parse(iso)) / 60_000));
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** Calm is neutral; only a warning (yellow) and over the limit (red) are coloured (decision 6). No limit is neutral too. */
export type PaceTone = 'calm' | 'warning' | 'over' | 'none';

export function paceTone(u: UsagePace): PaceTone {
  return u.pace ? u.pace.state : 'none';
}

export const money = (v: number): string => `$${Math.round(v).toLocaleString('en-US')}`;
/** Whole dollars from $1 up, cents below ("$0.21"), and "<$0.01" for less: one conversation's cost. */
export function moneyFine(v: number): string {
  if (v >= 1) return money(v);
  if (v >= 0.01) return `$${v.toFixed(2)}`;
  return v > 0 ? '<$0.01' : '$0';
}
export function moneyShort(v: number): string {
  if (v >= 10_000) return `$${Math.round(v / 1000)}k`;
  if (v >= 1000) return `$${(v / 1000).toFixed(1)}k`;
  return `$${Math.round(v)}`;
}

const DAY_MS = 86_400_000;
const shortDayUtc = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// The browser's own zone for instants (the mock's local times); tests pin it.
let zone: string | undefined;
/** Tests only: the time zone instants are shown in (the browser's when unset). */
export function setUsageTimeZoneForTests(tz: string | undefined): void { zone = tz; }
const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { ...o, timeZone: zone });

/** "Nov 25": a UTC day key as that day; an instant as its day in the browser's zone. */
export function dayWords(day: string): string {
  if (day.length === 10) return shortDayUtc.format(new Date(`${day}T00:00:00Z`));
  return fmt({ month: 'short', day: 'numeric' }).format(new Date(day));
}

/** "3:40 PM": the hour and minute, and the day period when the runtime gives one (it always should, with hour12). */
function clock(p: Record<string, string>): string {
  return p.dayPeriod ? `${p.hour}:${p.minute} ${p.dayPeriod}` : `${p.hour}:${p.minute}`;
}

function parts(iso: string, o: Intl.DateTimeFormatOptions): Record<string, string> {
  const out: Record<string, string> = {};
  for (const x of fmt(o).formatToParts(new Date(iso))) out[x.type] = x.value;
  return out;
}

/** "Mon Nov 30, 7:00 PM EST": an instant, with its weekday, time and zone. */
export function instantWords(iso: string): string {
  const p = parts(iso, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' });
  return `${p.weekday} ${p.month} ${p.day}, ${clock(p)} ${p.timeZoneName}`;
}

/** "Mon 3:40 PM EST": an instant's weekday, time and zone, for now. */
export function timeWords(iso: string): string {
  const p = parts(iso, { weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' });
  return `${p.weekday} ${clock(p)} ${p.timeZoneName}`;
}

/** The projection's dollars a day from now to the reset: the seat's, or without one termag's own Claude figure's; null with no projection. */
export function ratePerDay(u: UsagePace): number | null {
  const days = (Date.parse(u.month.resetAt) - Date.parse(u.now)) / DAY_MS;
  if (days <= 0) return null;
  const p = u.pace;
  if (p && u.seat) return p.projectedUsd === null || !hasProjectionRate(u) ? null : (p.projectedUsd - u.seat.usedUsd) / days;
  const claude = u.providers?.claude;
  return claude ? (claude.projectedUsd - claude.usd) / days : null;
}

/** The reset day: the 1st of next month, as a date (the reset is that day's first instant, UTC). */
export function resetWords(u: UsagePace): string {
  return dayWords(u.month.resetAt);
}

/** The month's last day, "Nov 30". */
export function monthEndWords(u: UsagePace): string {
  // The last moment before the reset, in the browser's zone.
  return dayWords(new Date(Date.parse(u.month.resetAt) - 1).toISOString());
}

/** "0.9×", or null when it's too early in the month to say. */
export function paceWords(p: SeatPace): string | null {
  return p.pace === null ? null : `${p.pace.toFixed(1)}×`;
}

export const pct = (v: number): string => `${Math.round(v * 100)}%`;

/** The widget's line under the bar. */
export function statusLine(u: UsagePace): string {
  const p = u.pace;
  // A seat whose limit just reset: there is a limit, its first reading this month comes with a chat turn.
  if (u.seatWaiting) return `Limit reset ${dayWords(u.month.start)} · reads after your next turn`;
  // No seat: say so, and that any Claude figure is termag's alone, never the whole seat.
  if (!p || !u.seat) {
    const claude = u.providers?.claude;
    return claude ? `Seat not read · ${moneyShort(claude.usd)} in termag only` : 'Your Claude seat isn\'t read';
  }
  if (p.state === 'over') return u.limitHitAt ? `Limit reached ${dayWords(u.limitHitAt)} · resets ${resetWords(u)}` : `Limit reached · resets ${resetWords(u)}`;
  if (p.hitsLimitOn) return `Hits the limit ${dayWords(p.hitsLimitOn)} · resets ${resetWords(u)}`;
  return `Even ${pct(p.evenPct)} · resets ${resetWords(u)}`;
}

/** Estimated spend outside the limit: Fireworks and Codex. */
export function estimatesUsd(u: UsagePace): number {
  return (u.providers?.fireworks.usd ?? 0) + (u.providers?.codex.usd ?? 0);
}

/** Whole days from now to the reset, rounded. */
export function daysToReset(u: UsagePace): number {
  return Math.max(0, Math.round((Date.parse(u.month.resetAt) - Date.parse(u.now)) / DAY_MS));
}

/** How soon the reset is, in words: "in 7 days", "in 1 day", and under a day "in under a day". */
export function resetInWords(u: UsagePace): string {
  if (Date.parse(u.month.resetAt) - Date.parse(u.now) < DAY_MS) return 'in under a day';
  const n = daysToReset(u);
  return `in ${n} ${n === 1 ? 'day' : 'days'}`;
}

/**
 * Whether the seat's projection has a rate behind it. The route says which it used (rateFrom, with
 * the stored seat days); before it did, a projection is real when the analytics source answered.
 */
export function hasProjectionRate(u: UsagePace): boolean {
  return u.rateFrom !== undefined ? u.rateFrom !== null : !!u.providers;
}

export interface ChartModel {
  /** Spend so far: [share of the month 0..1, dollars], from the month's start to now. */
  actual: Array<[number, number]>;
  /**
   * How many of `actual`'s first points are the lead-in, a plain line from zero at the reset to the seat's first
   * reading (termag has no readings before it), drawn apart from the readings; 0 when the readings start at the reset.
   */
  lead: number;
  /** From now to the reset, at the last 7 days' rate; none at the limit. */
  projection: Array<[number, number]> | null;
  /** The seat's limit; null with no seat. */
  limit: number | null;
  /** The projection's dollars at the reset (the drawn line may stop at the chart's top first). */
  projectedUsd: number | null;
  /** Where the projection meets the limit (share of the month), if before the reset. */
  hits: number | null;
  /** The y axis' top. */
  yMax: number;
  now: number;
}

/** Readings starting within this long of the reset need no lead-in line. */
const LEAD_MIN_MS = 3_600_000;

/**
 * The month-to-date chart. With a seat: its stored readings (seatSamples) and
 * the reading now, after a lead-in from zero at the reset to the first reading.
 * Without one: Claude's cost per day from the analytics source, summed up.
 */
export function chartModel(u: UsagePace): ChartModel {
  const start = Date.parse(u.month.start);
  const span = Date.parse(u.month.resetAt) - start;
  const at = (iso: string) => Math.min(1, Math.max(0, (Date.parse(iso) - start) / span));
  const now = at(u.now);
  const actual: Array<[number, number]> = [[0, 0]];
  let projectedUsd: number | null;
  const seat = !!(u.seat && u.pace);
  let lead = 0;
  if (seat) {
    // A server from before the samples sends its day rows instead (an open tab across a deploy).
    for (const d of u.seatSamples ?? u.seatDaily ?? []) {
      const t = at(d.readAt);
      if (t > actual[actual.length - 1][0] && t < now) actual.push([t, d.usedUsd]);
    }
    actual.push([now, u.seat!.usedUsd]);
    // The first reading, if well after the reset: what's before it is a line drawn to it, not readings.
    if (actual[1][0] * span >= LEAD_MIN_MS) lead = 1;
    // No rate to project with (no stored days and no analytics source): no projection, not a flat one.
    projectedUsd = hasProjectionRate(u) ? u.pace!.projectedUsd : null;
  } else {
    let sum = 0;
    for (const d of u.daily) {
      sum += d.claudeUsd;
      // The end of that day, or now for today.
      actual.push([Math.min(now, at(`${d.date}T00:00:00Z`) + DAY_MS / span), sum]);
    }
    if (actual[actual.length - 1][0] < now) actual.push([now, sum]);
    projectedUsd = u.providers?.claude.projectedUsd ?? null;
  }
  const used = actual[actual.length - 1][1];
  const limit = seat ? u.seat!.limitUsd : null;
  const top = Math.max(used, projectedUsd ?? 0, 1);
  const yMax = limit !== null ? Math.max(limit * 1.12, Math.min(top, limit * 1.35)) : top * 1.15;
  // A straight line from now to the reset; above the chart's top it stops where it leaves, on its own slope.
  let projection: Array<[number, number]> | null = null;
  let hits: number | null = null;
  if (projectedUsd !== null) {
    const along = (v: number) => (projectedUsd > used ? now + (1 - now) * (v - used) / (projectedUsd - used) : 1);
    projection = projectedUsd > yMax ? [[now, used], [along(yMax), yMax]] : [[now, used], [1, projectedUsd]];
    // Where the line crosses the limit, if it does before the reset.
    if (limit !== null && used < limit && projectedUsd >= limit) hits = along(limit);
  }
  return { actual, lead, projection, projectedUsd, limit, hits, yMax, now };
}
