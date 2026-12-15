// The Claude Enterprise seat readings each person's box sent.
// The box reads the seat after a chat turn
// (agent/claude-plan-usage.js, behind chat-plan-spend-enabled) and sends it to
// the open view as a `plan-usage` chat event; the orchestrator relays it
// (index.ts setChatPushCallback) and remembers it here, so GET /api/usage/pace
// needs no poller of its own. The latest is kept in memory, and each reading
// as a sample in seat_spend_samples (at most one per person per 5 minutes; one
// held back by the window is written when it ends, so the newest is always
// stored), which gives the pace its line and its rate and survives a restart.
// Samples older than SAMPLE_KEEP_MS are pruned as new ones come in.
import { failRoot, rootSpan } from './tracing/spans';
import { seatReadingFrom, type SeatReading } from './usagePace';

/** One stored reading of a person's seat. */
export interface StoredSeatSample { usedUsd: number; limitUsd: number; limitReached: boolean; currency: string; readAt: Date }

/** What the store needs from the database (prisma in production, a fake in tests). */
export interface SeatSampleStore {
  userIdFor(unixUsername: string): Promise<string | null>;
  /** Adds one sample; a second with the same readAt is a no-op. */
  addSample(userId: string, sample: StoredSeatSample): Promise<void>;
  /** The person's samples read at or after `since`, oldest first. */
  samplesSince(userId: string, since: Date): Promise<StoredSeatSample[]>;
  /** Deletes the person's samples read before `before`. */
  prune(userId: string, before: Date): Promise<void>;
}

/** At most one stored sample per person this often; the box reads the seat at most once a minute. */
export const WRITE_EVERY_MS = 5 * 60_000;
/** How long samples are kept: this month's and last month's, with room to spare. */
export const SAMPLE_KEEP_MS = 70 * 86_400_000;
/**
 * A reading this soon after the month's reset may be last month's: the box
 * keeps its last answer for a minute (agent/claude-plan-usage.js
 * MIN_INTERVAL_MS), so one taken just before midnight can arrive just after.
 */
export const RESET_GRACE_MS = 2 * 60_000;

// Each person's last reading of each month ('YYYY-MM' → used), the bar a reading just after the reset is held to.
const monthLast = new Map<string, Map<string, number>>();

/**
 * Whether a reading in the grace window is last month's answer again, from
 * this box's cache or another's: it is at or above last month's final reading.
 * The reset brings the spend down, so a fresh one is below it; with no reading
 * of last month there's nothing to tell it from, so it counts.
 */
export function staleAfterReset(lastMonthUsed: number | undefined, reading: SeatReading, now: Date): boolean {
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  if (now.getTime() - monthStart >= RESET_GRACE_MS || lastMonthUsed === undefined) return false;
  return reading.usedUsd >= lastMonthUsed;
}

function previousMonthKey(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

/** Note a reading as its month's latest, keeping only this month's and last month's. */
function noteMonthLast(owner: string, reading: SeatReading, now: Date): void {
  const months = monthLast.get(owner) ?? new Map<string, number>();
  months.set(reading.at.slice(0, 7), reading.usedUsd);
  for (const k of months.keys()) if (k < previousMonthKey(now)) months.delete(k);
  monthLast.set(owner, months);
}

const readings = new Map<string, SeatReading>();
// When each person's last sample was written.
const lastWrite = new Map<string, number>();
// The UTC day each person's old samples were last pruned on.
const prunedOn = new Map<string, string>();
// A reading held back by the 5-minute window, and the timer that writes it when the window ends.
const held = new Map<string, { reading: SeatReading; timer: ReturnType<typeof setTimeout> }>();
let store: SeatSampleStore | null = null;

/** index.ts sets the prisma store at startup; unset (tests, a bare import), readings stay in memory. */
export function setSeatSampleStore(s: SeatSampleStore | null): void {
  store = s;
}

// Each person's writes run one after another, so two never race.
const queues = new Map<string, Promise<void>>();

function write(s: SeatSampleStore, owner: string, reading: SeatReading, now: Date): Promise<void> {
  lastWrite.set(owner, now.getTime());
  const run = (queues.get(owner) ?? Promise.resolve()).then(() => writeNow(s, owner, reading, now));
  const settled = run.finally(() => { if (queues.get(owner) === settled) queues.delete(owner); });
  queues.set(owner, settled);
  return settled;
}

function writeNow(s: SeatSampleStore, owner: string, reading: SeatReading, now: Date): Promise<void> {
  // Outside any request: its own trace, so a failed write can be found (o11y-server-tracing).
  return rootSpan('termag.usage.seat_write', {}, async () => {
    try {
      const userId = await s.userIdFor(owner);
      if (!userId) return;
      await s.addSample(userId, {
        usedUsd: reading.usedUsd, limitUsd: reading.limitUsd, limitReached: reading.limitReached,
        currency: reading.currency, readAt: new Date(reading.at),
      });
      // Once a day per person: the samples past keeping.
      const today = now.toISOString().slice(0, 10);
      if (prunedOn.get(owner) !== today) {
        prunedOn.set(owner, today);
        await s.prune(userId, new Date(now.getTime() - SAMPLE_KEEP_MS));
      }
    } catch (err) {
      // A failed write loses one sample; the next reading tries again.
      lastWrite.delete(owner);
      failRoot(err);
      console.warn('[USAGE-PACE] seat reading not stored:', (err as Error).message);
    }
  });
}

/** Remember a relayed chat event when it is a seat reading; `owner` is the box owner's unix username. */
export async function noteSeatReading(owner: string, event: unknown, now: Date = new Date()): Promise<void> {
  if (!event || typeof event !== 'object' || (event as { type?: unknown }).type !== 'plan-usage') return;
  const reading = seatReadingFrom((event as { spend?: unknown }).spend, now);
  // Just after the reset the box may still send last month's answer: not this month's first reading.
  if (!reading || staleAfterReset(monthLast.get(owner)?.get(previousMonthKey(now)), reading, now)) return;
  readings.set(owner, reading);
  noteMonthLast(owner, reading, now);
  const s = store;
  if (!s) return;
  const prev = lastWrite.get(owner);
  if (prev !== undefined && now.getTime() - prev < WRITE_EVERY_MS) {
    // Held back: the newest is written when the window ends.
    const h = held.get(owner);
    if (h) { h.reading = reading; return; }
    const timer = setTimeout(() => {
      const last = held.get(owner);
      held.delete(owner);
      if (last && store) void write(store, owner, last.reading, new Date());
    }, prev + WRITE_EVERY_MS - now.getTime());
    if (typeof timer.unref === 'function') timer.unref();
    held.set(owner, { reading, timer });
    return;
  }
  // The window is over: this reading is newer than any held one, which it replaces.
  const h = held.get(owner);
  if (h) { clearTimeout(h.timer); held.delete(owner); }
  await write(s, owner, reading, now);
}

/** The latest reading: this process's, else the newest stored sample. */
export function latestSeatReading(owner: string, stored: readonly StoredSeatSample[]): SeatReading | null {
  const mem = readings.get(owner);
  const last = stored[stored.length - 1];
  // Another orchestrator may have stored a newer one than this process saw.
  if (mem && (!last || Date.parse(mem.at) >= last.readAt.getTime())) return mem;
  if (!last) return null;
  return { usedUsd: last.usedUsd, limitUsd: last.limitUsd, limitReached: last.limitReached, severity: mem?.severity ?? null, currency: last.currency, at: last.readAt.toISOString() };
}

/** The stored samples read at or after `since`, oldest first; none without a store or a user. */
export async function seatSamples(userId: string, since: Date): Promise<StoredSeatSample[]> {
  if (!store) return [];
  try {
    return await store.samplesSince(userId, since);
  } catch (err) {
    console.warn('[USAGE-PACE] seat samples not read:', (err as Error).message);
    return [];
  }
}

/** The last in-memory reading alone (kept for callers that have no stored samples). */
export function lastSeatReading(owner: string): SeatReading | null {
  return readings.get(owner) ?? null;
}

/** Tests only. */
export function clearSeatReadings(): void {
  readings.clear();
  queues.clear();
  monthLast.clear();
  lastWrite.clear();
  prunedOn.clear();
  for (const h of held.values()) clearTimeout(h.timer);
  held.clear();
  store = null;
}
