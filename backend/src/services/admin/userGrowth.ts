/**
 * User growth for the admin surface: new users per day, week or month, and the
 * running total, from users.createdAt (the first sign-in). Buckets are days,
 * weeks starting Monday, or calendar months. Every bucket from the
 * window's start to the current one is present, zero-filled, and the running
 * total counts users created before the window, so it is the real headcount.
 */
import { prisma } from '../../db';
import { SCIM_ID_PREFIX } from '../../routes/scim';
import { calendarDay, calendarMidnight, dayKey } from './range';

export const GROWTH_BUCKETS = ['day', 'week', 'month'] as const;
export type GrowthBucket = typeof GROWTH_BUCKETS[number];

/** Buckets returned when the caller gives no limit: about a quarter of days, a year of weeks, three years of months. */
export const GROWTH_DEFAULT_LIMIT: Record<GrowthBucket, number> = { day: 90, week: 52, month: 36 };
export const GROWTH_MAX_LIMIT = 400;

export interface GrowthRow {
  /** Bucket start: 'YYYY-MM-DD' for day and week (the Monday), 'YYYY-MM' for month. */
  key: string;
  /** Users created in the bucket. */
  new: number;
  /** Users created up to the end of the bucket. */
  total: number;
}

export interface UserGrowth {
  bucket: GrowthBucket;
  rows: GrowthRow[];
  /** Every user who has signed in, all time (an account SCIM made that has not signed in yet is not counted). */
  total: number;
  /** Users created before the first returned bucket. */
  before: number;
  /** First sign-in on the orchestrator, or null with no users. */
  firstAt: string | null;
  /** New users in the current bucket (to date) and the previous full one. */
  current: number;
  previous: number;
  note: string;
}

export function isGrowthBucket(v: unknown): v is GrowthBucket {
  return typeof v === 'string' && (GROWTH_BUCKETS as readonly string[]).includes(v);
}

/** Pure: validate `?bucket=&limit=` for GET /api/admin/users/growth. Bucket defaults to week. */
export function parseGrowthQuery(q: Record<string, unknown>): { bucket: GrowthBucket; limit?: number } | { error: string } {
  const bucket = q.bucket ?? 'week';
  if (!isGrowthBucket(bucket)) return { error: `bucket must be one of ${GROWTH_BUCKETS.join(', ')}` };
  if (q.limit === undefined) return { bucket };
  const limit = typeof q.limit === 'string' && /^\d+$/.test(q.limit) ? Number(q.limit) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > GROWTH_MAX_LIMIT) return { error: `limit must be an integer from 1 to ${GROWTH_MAX_LIMIT}` };
  return { bucket, limit };
}

/** Start of the UTC bucket containing `d`. */
export function bucketStart(d: Date, bucket: GrowthBucket): Date {
  const s = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), bucket === 'month' ? 1 : d.getUTCDate()));
  if (bucket === 'week') s.setUTCDate(s.getUTCDate() - ((s.getUTCDay() + 6) % 7)); // back to Monday
  return s;
}

export function bucketKey(start: Date, bucket: GrowthBucket): string {
  return bucket === 'month' ? dayKey(start).slice(0, 7) : dayKey(start);
}

function nextBucket(start: Date, bucket: GrowthBucket): Date {
  const n = new Date(start);
  if (bucket === 'day') n.setUTCDate(n.getUTCDate() + 1);
  else if (bucket === 'week') n.setUTCDate(n.getUTCDate() + 7);
  else n.setUTCMonth(n.getUTCMonth() + 1);
  return n;
}

/**
 * Pure: bucket sign-up times into at most `limit` buckets ending with the one
 * containing `now`. Without a viewer zone, a later sign-up extends the UTC
 * series so legacy callers still get the full headcount. The series starts
 * at the first sign-up's bucket if less than `limit` buckets have elapsed.
 */
export function growthSeries(createdAt: Date[], bucket: GrowthBucket, now: Date, limit = GROWTH_DEFAULT_LIMIT[bucket], timeZone?: string): Omit<UserGrowth, 'note'> {
  const times = createdAt.map(d => d.getTime()).filter(t => Number.isFinite(t) && (!timeZone || t <= now.getTime())).sort((a, b) => a - b);
  // Use calendar dates for bucket arithmetic, then resolve boundaries to instants.
  const dateOf = (ms: number) => calendarMidnight(calendarDay(new Date(ms), timeZone));
  const boundary = (d: Date) => calendarMidnight(dayKey(d), timeZone).getTime();
  const total = times.length;
  if (!total) {
    const key = bucketKey(bucketStart(dateOf(now.getTime()), bucket), bucket);
    return { bucket, rows: [{ key, new: 0, total: 0 }], total: 0, before: 0, firstAt: null, current: 0, previous: 0 };
  }
  const last = bucketStart(dateOf(Math.max(now.getTime(), times[total - 1])), bucket);

  // Walk back from the current bucket, stopping at `limit` or the first sign-up's bucket.
  const firstBucket = bucketStart(dateOf(times[0]), bucket).getTime();
  const starts: Date[] = [last];
  while (starts.length < limit && starts[0].getTime() > firstBucket) {
    const prev = bucketStart(new Date(starts[0].getTime() - 1), bucket);
    starts.unshift(prev);
  }

  const windowStart = boundary(starts[0]);
  let i = 0;
  while (i < times.length && times[i] < windowStart) i++;
  const before = i;
  let running = before;
  const rows: GrowthRow[] = starts.map(s => {
    const end = boundary(nextBucket(s, bucket));
    let n = 0;
    while (i < times.length && times[i] < end) { n++; i++; }
    running += n;
    return { key: bucketKey(s, bucket), new: n, total: running };
  });

  // The previous full bucket, even when the window is a single bucket.
  const prevStart = boundary(bucketStart(new Date(last.getTime() - 1), bucket));
  const lastStart = boundary(last);
  const previous = times.filter(t => t >= prevStart && t < lastStart).length;
  return { bucket, rows, total, before, firstAt: new Date(times[0]).toISOString(), current: rows[rows.length - 1].new, previous };
}

export async function userGrowth(bucket: GrowthBucket, limit?: number, timeZone?: string): Promise<UserGrowth> {
  const users = await prisma.user.findMany({ where: { NOT: { googleId: { startsWith: SCIM_ID_PREFIX } } }, select: { createdAt: true } });
  const capped = limit == null ? undefined : Math.max(1, Math.min(GROWTH_MAX_LIMIT, Math.floor(limit)));
  return {
    ...growthSeries(users.map(u => u.createdAt), bucket, new Date(), capped, timeZone),
    note: `Counts first sign-ins on this orchestrator. ${timeZone ? 'Dates use your time zone' : 'Dates use UTC'}. Weeks start on Monday.`,
  };
}
