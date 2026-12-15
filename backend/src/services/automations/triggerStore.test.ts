import { describe, expect, it } from 'vitest';
import { backfillTriggerId, legacyColumns, legacyTrigger, liveSchedule, NEVER_SCHEDULE, triggersOf, zoneOfOccurrence } from './triggerStore';
import { nextOccurrence, nextOccurrences, occurrencesBetween } from './schedule';

const at = (s: string) => new Date(s);
const trigger = (id: string, cron: string, createdAt: string, nextRunAt: string | null, lastOccurrence: string | null = null) => ({
  id, automationId: 'a1', kind: 'schedule', spec: `schedule[${cron}] tz=UTC`, cron, timezone: 'UTC',
  nextRunAt: nextRunAt ? at(nextRunAt) : null, lastOccurrence: lastOccurrence ? at(lastOccurrence) : null, createdAt: at(createdAt),
});
const legacyRow = {
  id: 'a1', schedule: '0 9 * * 1-5', timezone: 'Europe/Paris', nextRunAt: at('2026-10-21T07:00:00Z'), lastOccurrence: at('2026-10-20T07:00:00Z'), createdAt: at('2026-10-01T00:00:00Z'),
};

describe('legacyColumns', () => {
  it("writes the first schedule trigger's cron, zone and last occurrence, and the soonest next run of any", () => {
    const rows = [
      trigger('t2', '0 12 * * 6', '2026-10-02T00:00:00Z', '2026-10-24T12:00:00Z', '2026-10-17T12:00:00Z'),
      trigger('t1', '0 9 * * 1-5', '2026-10-01T00:00:00Z', '2026-10-21T09:00:00Z', '2026-10-20T09:00:00Z'),
    ];
    expect(legacyColumns(rows)).toEqual({ schedule: '0 9 * * 1-5', timezone: 'UTC', lastOccurrence: at('2026-10-20T09:00:00Z'), nextRunAt: at('2026-10-21T09:00:00Z') });
    rows[0].nextRunAt = at('2026-10-20T12:00:00Z');
    expect(legacyColumns(rows).nextRunAt).toEqual(at('2026-10-20T12:00:00Z'));
  });

  it('with no schedule trigger is NEVER_SCHEDULE and no next run: an older client reads it, and its scheduler never runs it', () => {
    expect(legacyColumns([])).toEqual({ schedule: NEVER_SCHEDULE, timezone: 'UTC', lastOccurrence: null, nextRunAt: null });
    expect(nextOccurrence(NEVER_SCHEDULE, 'UTC', new Date('2026-11-19T00:00:00Z'))).toBeNull();
    expect(occurrencesBetween(NEVER_SCHEDULE, 'UTC', new Date('2020-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'))).toEqual([]);
    // Main's validation refuses it, so no real schedule is ever this one.
    expect(nextOccurrences(NEVER_SCHEDULE, 'UTC', new Date(), 1)).toEqual([]);
  });

  it('NEVER_SCHEDULE reads as no schedule: no trigger stands in for it', () => {
    expect(liveSchedule(NEVER_SCHEDULE)).toBeNull();
    expect(liveSchedule(null)).toBeNull();
    expect(liveSchedule('0 9 * * *')).toBe('0 9 * * *');
    expect(legacyTrigger({ id: 'a1', schedule: NEVER_SCHEDULE, timezone: 'UTC', nextRunAt: null, lastOccurrence: null, createdAt: new Date() })).toBeNull();
  });
});

describe('legacyTrigger and triggersOf', () => {
  it('reads the legacy columns as the trigger the backfill would make', () => {
    expect(legacyTrigger(legacyRow)).toEqual({
      id: 'sched-a1', automationId: 'a1', kind: 'schedule', spec: 'schedule[0 9 * * 1-5] tz=Europe/Paris', cron: '0 9 * * 1-5', timezone: 'Europe/Paris',
      nextRunAt: legacyRow.nextRunAt, lastOccurrence: legacyRow.lastOccurrence, createdAt: legacyRow.createdAt,
      secretHash: null, revokedAt: null, settleSeconds: null, lastEventAt: null,
    });
    expect(backfillTriggerId('a1')).toBe('sched-a1');
    expect(legacyTrigger({ ...legacyRow, schedule: null })).toBeNull();
  });

  it('prefers stored triggers, oldest first, and falls back to the columns for a row the backfill has not reached', () => {
    const stored = [trigger('t2', '0 12 * * 6', '2026-10-02T00:00:00Z', null), trigger('t1', '0 9 * * *', '2026-10-01T00:00:00Z', null)];
    expect(triggersOf({ ...legacyRow, triggers: stored }).map(t => t.id)).toEqual(['t1', 't2']);
    expect(triggersOf({ ...legacyRow, triggers: [] }).map(t => t.id)).toEqual(['sched-a1']);
    expect(triggersOf({ ...legacyRow }).map(t => t.id)).toEqual(['sched-a1']);
    expect(triggersOf({ ...legacyRow, schedule: null, triggers: [] })).toEqual([]);
  });
});

describe('zoneOfOccurrence', () => {
  const t = (id: string, cron: string, timezone: string, createdAt: string) => ({ id, kind: 'schedule', cron, timezone, createdAt: new Date(createdAt) });
  const triggers = [t('t1', '0 9 * * *', 'Europe/Paris', '2026-10-01T00:00:00Z'), t('t2', '0 9 * * *', 'America/New_York', '2026-10-02T00:00:00Z')];

  it('names the zone of the trigger whose occurrence a run is, the first when two fire then', () => {
    expect(zoneOfOccurrence(triggers, new Date('2026-10-20T13:00:00Z'))).toBe('America/New_York');
    expect(zoneOfOccurrence(triggers, new Date('2026-10-20T07:00:00Z'))).toBe('Europe/Paris');
    expect(zoneOfOccurrence([...triggers, t('t3', '0 13 * * *', 'UTC', '2026-09-01T00:00:00Z')], new Date('2026-10-20T13:00:00Z'))).toBe('UTC');
  });

  it('is null at a minute no schedule fires (a manual or webhook run)', () => {
    expect(zoneOfOccurrence(triggers, new Date('2026-10-20T13:17:00Z'))).toBeNull();
  });
});
