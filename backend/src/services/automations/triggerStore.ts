/**
 * Where an automation's triggers live (
 * "Migration"): `AutomationTrigger` rows, plus the legacy columns on
 * `Automation` that an older orchestrator reads (expand, then contract):
 *
 * - The backfill gives every automation with a `schedule` and no schedule
 *   trigger one, with the id `sched-<automationId>`, so two processes doing
 *   it at once collide on the primary key and only one row is made.
 * - New code reads only triggers, falling back to the columns for a row the
 *   backfill has not reached (`triggersOf`).
 * - Every write of a schedule trigger writes the first one back to
 *   `schedule` / `timezone` / `lastOccurrence`, and the soonest `nextRunAt`
 *   over them all to `nextRunAt` (`legacyColumns`). The old process, during
 *   an overlap deploy or after a rollback, then reads the truth.
 * - An automation with no schedule trigger (webhook-only) holds
 *   NEVER_SCHEDULE, never null: the older process's client has `schedule`
 *   and `timezone` as required strings and fails any query that reads a
 *   null. That cron has no occurrence, so the older process never runs it,
 *   and new code reads it as no schedule (`liveSchedule`).
 * - A schedule the older process saved, while its rows have triggers, is
 *   copied onto the first schedule trigger by the backfill (`syncLegacy`).
 * - The backfill and every rewrite of an automation's schedule triggers lock
 *   its row first, so neither acts on what the other is changing.
 */
import { Prisma, type AutomationTrigger } from '@prisma/client';
import { prisma } from '../../db';
import { firstScheduleTrigger, MAX_TRIGGERS, scheduleSpec, type TriggerInput } from './triggers';
import { nextOccurrence } from './schedule';

/** The legacy `schedule` of an automation with no schedule trigger: February 31st, which never comes. Main's validation refuses it as "never runs again", so no real schedule is ever this. */
export const NEVER_SCHEDULE = '0 0 31 2 *';
/** The legacy `timezone` beside NEVER_SCHEDULE. */
export const NEVER_TIMEZONE = 'UTC';

/** The legacy `schedule` column as a schedule, or null for none (null or NEVER_SCHEDULE). */
export function liveSchedule(schedule: string | null): string | null {
  return schedule && schedule !== NEVER_SCHEDULE ? schedule : null;
}

/** Lock an automation's row for the rest of the caller's transaction. */
export async function lockAutomation(tx: Prisma.TransactionClient, automationId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM automations WHERE id = ${automationId} FOR UPDATE`;
}

/** The backfilled schedule trigger's id: fixed, so a second process's insert is a P2002. */
export function backfillTriggerId(automationId: string): string {
  return `sched-${automationId}`;
}

/** What `Automation`'s legacy columns hold for a set of triggers. */
export interface LegacyColumns {
  schedule: string;
  timezone: string;
  lastOccurrence: Date | null;
  nextRunAt: Date | null;
}

type TriggerLike = Pick<AutomationTrigger, 'id' | 'kind' | 'cron' | 'timezone' | 'nextRunAt' | 'lastOccurrence' | 'createdAt'>;

/** The legacy columns for these triggers: the first schedule trigger's cron, zone and last occurrence (NEVER_SCHEDULE with none); the soonest next run of any. */
export function legacyColumns(triggers: readonly TriggerLike[]): LegacyColumns {
  const first = firstScheduleTrigger(triggers);
  let next: Date | null = null;
  for (const t of triggers) {
    if (t.kind !== 'schedule' || !t.nextRunAt) continue;
    if (!next || t.nextRunAt.getTime() < next.getTime()) next = t.nextRunAt;
  }
  if (!first?.cron || !first.timezone) return { schedule: NEVER_SCHEDULE, timezone: NEVER_TIMEZONE, lastOccurrence: null, nextRunAt: next };
  return { schedule: first.cron, timezone: first.timezone, lastOccurrence: first.lastOccurrence, nextRunAt: next };
}

/** The legacy columns an automation row carries, read as the schedule trigger they stand for. */
interface LegacyRow {
  id: string;
  schedule: string | null;
  timezone: string | null;
  nextRunAt: Date | null;
  lastOccurrence: Date | null;
  createdAt: Date;
}

/** The trigger the legacy columns stand for, as the backfill would store it. */
export function legacyTrigger(a: LegacyRow): AutomationTrigger | null {
  const cron = liveSchedule(a.schedule);
  if (!cron) return null;
  const timezone = a.timezone ?? 'UTC';
  return {
    id: backfillTriggerId(a.id), automationId: a.id, kind: 'schedule', spec: scheduleSpec(cron, timezone),
    cron, timezone, nextRunAt: a.nextRunAt, lastOccurrence: a.lastOccurrence, createdAt: a.createdAt,
    secretHash: null, revokedAt: null, settleSeconds: null, lastEventAt: null,
  };
}

/**
 * An automation's triggers, oldest first: its stored rows, or, for a row the
 * backfill has not reached (one an older process made during the overlap),
 * the schedule trigger its legacy columns stand for.
 */
export function triggersOf(a: LegacyRow & { triggers?: AutomationTrigger[] | null }): AutomationTrigger[] {
  const stored = [...(a.triggers ?? [])].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  if (stored.some(t => t.kind === 'schedule')) return stored;
  const legacy = legacyTrigger(a);
  return legacy ? [legacy, ...stored] : stored;
}

const isP2002 = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/**
 * Bring the triggers in line with the legacy columns an older process wrote
 * (an overlap deploy, or a rollback and a roll forward again):
 *
 * - a null `schedule` / `timezone` becomes NEVER_SCHEDULE / NEVER_TIMEZONE;
 * - an automation with a schedule and no schedule trigger gets its
 *   `sched-<id>` trigger, copying the schedule, zone, next run and last
 *   occurrence;
 * - one whose schedule or zone is not its first schedule trigger's (an older
 *   process saved an edit) has that trigger rewritten to it, its clock
 *   restarted as a save does.
 *
 * Each change is made with the automation's row locked, after reading it
 * again, so a save rewriting its triggers at the same time (replaceTriggers
 * locks it too) is either seen whole or waited for. Run on leader start and
 * before every scheduler pass, and for one automation before a save rewrites
 * its triggers. Returns how many triggers it made or rewrote.
 */
export async function backfillScheduleTriggers(automationId?: string, now: Date = new Date()): Promise<number> {
  const rows = await prisma.automation.findMany({
    where: automationId ? { id: automationId } : {},
    select: { id: true, schedule: true, timezone: true, lastOccurrence: true, triggers: { where: { kind: 'schedule' }, select: { id: true, kind: true, cron: true, timezone: true, lastOccurrence: true, createdAt: true } } },
  });
  let made = 0;
  let synced = 0;
  for (const a of rows) {
    if (a.schedule === null || a.timezone === null) {
      await prisma.automation.update({ where: { id: a.id }, data: a.schedule === null ? { schedule: NEVER_SCHEDULE, timezone: NEVER_TIMEZONE } : { timezone: NEVER_TIMEZONE } });
      if (a.schedule === null) continue;
    }
    if (a.schedule === NEVER_SCHEDULE) continue;
    const first = firstScheduleTrigger(a.triggers ?? []);
    if (first && first.cron === a.schedule && first.timezone === a.timezone && !legacyClockMoved(a.lastOccurrence, first.lastOccurrence)) continue;
    const r = await syncLegacy(a.id, now);
    if (r === 'made') made++;
    if (r === 'synced') synced++;
  }
  if (made > 0) console.log(`[AUTOMATION] backfilled ${made} schedule trigger${made === 1 ? '' : 's'}`);
  if (synced > 0) console.log(`[AUTOMATION] took ${synced} schedule${synced === 1 ? '' : 's'} or clock${synced === 1 ? '' : 's'} an older process wrote`);
  return made + synced;
}

/**
 * Whether an older process moved the legacy clock past the first schedule trigger's. New code writes
 * the trigger's lastOccurrence to the column on every save and pass, so a newer column is the older
 * process's: a save (which restarts the clock, a resume included) or an occurrence its scheduler took.
 */
export function legacyClockMoved(legacy: Date | null, trigger: Date | null): boolean {
  return !!legacy && (!trigger || legacy.getTime() > trigger.getTime());
}

/** One automation's legacy schedule onto its triggers, with its row locked (backfillScheduleTriggers). */
async function syncLegacy(automationId: string, now: Date): Promise<'made' | 'synced' | 'none'> {
  try {
    return await prisma.$transaction(async tx => {
      await lockAutomation(tx, automationId);
      const a = await tx.automation.findUnique({
        where: { id: automationId },
        select: { id: true, schedule: true, timezone: true, nextRunAt: true, lastOccurrence: true, createdAt: true, triggers: { where: { kind: 'schedule' } } },
      });
      const t = a ? legacyTrigger(a) : null;
      if (!a || !t) return 'none';
      const first = firstScheduleTrigger(a.triggers ?? []);
      if (!first) {
        await tx.automationTrigger.create({
          data: { id: t.id, automationId: a.id, kind: 'schedule', spec: t.spec, cron: t.cron, timezone: t.timezone, nextRunAt: t.nextRunAt, lastOccurrence: t.lastOccurrence, createdAt: a.createdAt },
        });
        return 'made';
      }
      if (first.cron === t.cron && first.timezone === t.timezone && !legacyClockMoved(a.lastOccurrence, first.lastOccurrence)) return 'none';
      // The older process's clock, not this pass's: its save (an edit, a resume) restarted it, and its
      // scheduler moves it on, so an occurrence it already ran or skipped is not owed again and one
      // due since its save is still owed. nextRunAt follows from it for this trigger alone (the
      // column's is the soonest over every trigger).
      const last = a.lastOccurrence ?? now;
      await tx.automationTrigger.update({
        where: { id: first.id },
        data: { spec: t.spec, cron: t.cron, timezone: t.timezone, lastOccurrence: last, nextRunAt: nextOccurrence(t.cron!, t.timezone!, last) },
      });
      return 'synced';
    });
  } catch (err) {
    if (isP2002(err)) return 'none'; // another process made it first
    throw err;
  }
}

/** The rows a save writes for new triggers: a schedule starts its clock now, so occurrences before the save are not owed. */
export function triggerCreateData(t: TriggerInput, now: Date): Omit<Prisma.AutomationTriggerCreateManyInput, 'automationId'> {
  return { kind: t.kind, spec: t.spec, cron: t.cron, timezone: t.timezone, nextRunAt: nextOccurrence(t.cron, t.timezone, now), lastOccurrence: now };
}

/** A save would leave the automation with no trigger that can start a run. */
export class NoTriggerLeft extends Error {}

/** A save whose schedules, with the triggers of other kinds it keeps, would exceed MAX_TRIGGERS. */
export class TooManyTriggers extends Error {}

/**
 * Make an automation's schedule triggers what `inputs` says, inside the
 * caller's transaction: a stored schedule whose spec is in the list stays
 * (its id with it), the others go, the new ones are made. Triggers of other
 * kinds are left as they are, so an orchestrator that knows fewer kinds than
 * a newer one beside it never deletes one. Every schedule trigger's clock restarts at `now`, as
 * any save of an automation has always done. Returns the legacy columns to
 * write with the save.
 */
export async function replaceTriggers(tx: Prisma.TransactionClient, automationId: string, inputs: readonly TriggerInput[], now: Date, opts: { keepsAWebhook?: boolean } = {}): Promise<LegacyColumns> {
  await lockAutomation(tx, automationId);
  // With `keepsAWebhook`, an empty set leaves the automation to its webhooks: with the row locked (revoke and remove
  // take the lock too), one of them must still be live, or the save would leave nothing that can start a run.
  if (opts.keepsAWebhook && inputs.length === 0 && !(await tx.automationTrigger.findFirst({ where: { automationId, kind: 'webhook', revokedAt: null }, select: { id: true } }))) throw new NoTriggerLeft();
  // The cap is on every kind together: the triggers of other kinds stay, so they count against the schedules asked for.
  if (inputs.length + await tx.automationTrigger.count({ where: { automationId, kind: { not: 'schedule' } } }) > MAX_TRIGGERS) throw new TooManyTriggers();
  const existing = await tx.automationTrigger.findMany({ where: { automationId, kind: 'schedule' } });
  const wanted = new Set(inputs.map(t => t.spec));
  const gone = existing.filter(t => !wanted.has(t.spec)).map(t => t.id);
  if (gone.length) await tx.automationTrigger.deleteMany({ where: { id: { in: gone } } });
  const kept = existing.filter(t => wanted.has(t.spec));
  for (const t of kept) {
    if (t.kind !== 'schedule' || !t.cron || !t.timezone) continue;
    await tx.automationTrigger.update({ where: { id: t.id }, data: { lastOccurrence: now, nextRunAt: nextOccurrence(t.cron, t.timezone, now) } });
  }
  const keptSpecs = new Set(kept.map(t => t.spec));
  const added = inputs.filter(t => !keptSpecs.has(t.spec));
  // One at a time, a millisecond apart, so "the first schedule trigger" (by creation) is the first one asked for.
  let at = now.getTime();
  for (const t of added) {
    await tx.automationTrigger.create({ data: { automationId, ...triggerCreateData(t, now), createdAt: new Date(at++) } });
  }
  return legacyColumns(await tx.automationTrigger.findMany({ where: { automationId } }));
}

/** Restart every schedule trigger's clock at `now` (a save that did not name triggers), inside the caller's transaction. */
export async function restartScheduleClocks(tx: Prisma.TransactionClient, automationId: string, now: Date): Promise<LegacyColumns> {
  await lockAutomation(tx, automationId);
  const rows = await tx.automationTrigger.findMany({ where: { automationId } });
  for (const t of rows) {
    if (t.kind !== 'schedule' || !t.cron || !t.timezone) continue;
    await tx.automationTrigger.update({ where: { id: t.id }, data: { lastOccurrence: now, nextRunAt: nextOccurrence(t.cron, t.timezone, now) } });
  }
  return legacyColumns(await tx.automationTrigger.findMany({ where: { automationId } }));
}

/** The zone of the schedule trigger an occurrence at `at` belongs to, the first by creation; null when none fires then. */
export function zoneOfOccurrence(triggers: ReadonlyArray<Pick<AutomationTrigger, 'id' | 'kind' | 'cron' | 'timezone' | 'createdAt'>>, at: Date): string | null {
  const ordered = [...triggers].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || (x.id < y.id ? -1 : 1));
  for (const t of ordered) {
    if (t.kind !== 'schedule' || !t.cron || !t.timezone) continue;
    if (nextOccurrence(t.cron, t.timezone, new Date(at.getTime() - 60_000))?.getTime() === at.getTime()) return t.timezone;
  }
  return null;
}

/**
 * The zone a run's occurrence is labelled in: for a schedule run, that of the
 * trigger whose occurrence it is (a run doesn't store its trigger, but its
 * minute names it); else, or when none matches, the automation's. A label
 * never fails what it is for: a failed read is the automation's zone.
 */
export async function runTimezone(automationId: string, run: { scheduledFor: Date; trigger?: string }, fallback: string | null): Promise<string> {
  const zone = fallback ?? 'UTC';
  if (run.trigger !== undefined && run.trigger !== 'schedule') return zone;
  try {
    const rows = await prisma.automationTrigger.findMany({ where: { automationId, kind: 'schedule' }, select: { id: true, kind: true, cron: true, timezone: true, createdAt: true } });
    return zoneOfOccurrence(rows ?? [], run.scheduledFor) ?? zone;
  } catch {
    return zone;
  }
}
