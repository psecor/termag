/**
 * IANA time-zone arithmetic, so per-day figures fall on a person's own hours
 * and midnights rather than UTC's. Pure, Intl only.
 */

/** Whether `tz` is an IANA zone this runtime knows ("America/Los_Angeles", "UTC"). */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function partsIn(at: Date, tz: string): Record<string, number> {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(tz, f);
  }
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(at)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

/** How far `tz`'s wall clock is ahead of UTC at `at`, in ms (−7h for Pacific daylight time). */
export function tzOffsetMs(at: Date, tz: string): number {
  const p = partsIn(at, tz);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/** The YYYY-MM-DD calendar day `at` falls on in `tz`. */
export function dayKeyIn(at: Date, tz: string): string {
  const p = partsIn(at, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** `key` moved by `n` calendar days. */
export function addDaysToKey(key: string, n: number): string {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The instant midnight starts the calendar day `key` in `tz`. */
export function midnightIn(key: string, tz: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d);
  const dayMs = 86_400_000;
  const candidates = [-dayMs, dayMs].map(delta => wall - tzOffsetMs(new Date(wall + delta), tz)).sort((a, b) => a - b);
  // A repeated midnight starts at its first occurrence.
  for (const t of candidates) {
    if (t + tzOffsetMs(new Date(t), tz) === wall) return new Date(t);
  }
  // When clocks skip midnight, find the first instant on or after the day.
  let [before, after] = candidates;
  while (after - before > 1) {
    const mid = Math.floor((before + after) / 2);
    if (dayKeyIn(new Date(mid), tz) < key) before = mid;
    else after = mid;
  }
  return new Date(after);
}
