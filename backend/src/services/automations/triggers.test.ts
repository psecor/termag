import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTOMATION_LIMITS } from './limits';
import {
  checkScheduleUnion, describeSchedule, describeTriggers, firstScheduleTrigger, parseTriggerSpec, parseTriggerList,
  scheduleSpec, scheduleTriggerFrom, unionNextOccurrences,
} from './triggers';

const now = new Date('2026-10-20T09:00:30Z');

describe('parseTriggerSpec', () => {
  it('parses a schedule trigger and normalises it', () => {
    expect(parseTriggerSpec('schedule[ */30  *  * * * ]   tz=Europe/Paris')).toEqual({
      ok: true, trigger: { kind: 'schedule', cron: '*/30 * * * *', timezone: 'Europe/Paris', spec: 'schedule[*/30 * * * *] tz=Europe/Paris' },
    });
  });

  it('expands a cron nickname, as the schedule field does', () => {
    expect(parseTriggerSpec('schedule[@daily] tz=UTC')).toMatchObject({ ok: true, trigger: { cron: '0 0 * * *', spec: 'schedule[0 0 * * *] tz=UTC' } });
  });

  it('reads a schedule without tz= in the default zone', () => {
    expect(parseTriggerSpec('schedule[0 9 * * 1-5]', 'America/New_York')).toMatchObject({ ok: true, trigger: { timezone: 'America/New_York', spec: 'schedule[0 9 * * 1-5] tz=America/New_York' } });
    expect(parseTriggerSpec('schedule[0 9 * * 1-5]')).toMatchObject({ ok: true, trigger: { timezone: 'UTC' } });
  });

  it.each([
    ['', 'trigger is empty'],
    ['github:pr.labeled[ready-to-merge]', 'unknown trigger kind "github:pr.labeled"; this orchestrator knows schedule[<cron>] tz=<zone> and webhook'],
    ['schedule', 'schedule needs its cron in brackets: schedule[<m h dom mon dow>] tz=<zone>'],
    ['schedule[0 9 * *] tz=UTC', 'schedule must have 5 fields (minute hour day month weekday), got 4'],
    ['schedule[0 9 * * *] tz=Mars/Base', 'Unknown timezone: Mars/Base'],
    ['schedule[0 9 * * *] tz=UTC every=2', 'schedule takes only tz=<zone>, not every=2'],
    ['schedule[0 9 * * *] tz=UTC tz=UTC', 'tz= is given twice'],
  ])('refuses %j in words', (spec, error) => {
    expect(parseTriggerSpec(spec)).toEqual({ ok: false, error });
  });

  it('refuses something that is not a string', () => {
    expect(parseTriggerSpec(42 as unknown as string)).toEqual({ ok: false, error: 'a trigger is a spec string, such as schedule[0 9 * * 1-5] tz=UTC' });
  });
});

describe('parseTriggerList', () => {
  it('takes spec strings, or objects with a spec, and drops exact duplicates', () => {
    expect(parseTriggerList(['schedule[0 9 * * *] tz=UTC', { spec: 'schedule[0  9 * * *] tz=UTC' }, 'schedule[0 12 * * 6] tz=UTC'])).toEqual({
      ok: true, triggers: [
        { kind: 'schedule', cron: '0 9 * * *', timezone: 'UTC', spec: 'schedule[0 9 * * *] tz=UTC' },
        { kind: 'schedule', cron: '0 12 * * 6', timezone: 'UTC', spec: 'schedule[0 12 * * 6] tz=UTC' },
      ],
      webhooks: [],
    });
  });

  it('takes an empty list (the route says whether that leaves the automation with none)', () => {
    expect(parseTriggerList([])).toEqual({ ok: true, triggers: [], webhooks: [] });
  });

  it('parses webhook triggers apart from the schedules, with their settle', () => {
    expect(parseTriggerList(['schedule[0 9 * * *] tz=UTC', 'webhook', 'webhook settle=30s'])).toMatchObject({
      ok: true,
      triggers: [{ kind: 'schedule', cron: '0 9 * * *' }],
      webhooks: [{ kind: 'webhook', settleSeconds: null, spec: 'webhook' }, { kind: 'webhook', settleSeconds: 30 }],
    });
  });

  it.each([
    ['webhook settle=11m', /settle/],
    ['webhook every=2', /webhook takes only settle=/],
  ])('refuses %j', (spec, error) => {
    expect(parseTriggerSpec(spec)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
  });

  it('says which trigger is wrong', () => {
    expect(parseTriggerList(['schedule[0 9 * * *] tz=UTC', 'schedule[nope] tz=UTC'])).toMatchObject({ ok: false, error: expect.stringMatching(/^trigger 2: /) });
  });

  it('refuses a list that is not an array, and a list too long', () => {
    expect(parseTriggerList('schedule[0 9 * * *] tz=UTC')).toMatchObject({ ok: false, error: 'triggers must be a list of trigger specs' });
    expect(parseTriggerList(Array.from({ length: 21 }, (_, i) => `schedule[${i} 9 * * *] tz=UTC`))).toMatchObject({ ok: false, error: 'at most 20 triggers' });
  });
});

describe('scheduleSpec and scheduleTriggerFrom', () => {
  it('turns the legacy schedule fields into one schedule trigger', () => {
    expect(scheduleSpec('0 9 * * 1-5', 'UTC')).toBe('schedule[0 9 * * 1-5] tz=UTC');
    expect(scheduleTriggerFrom({ schedule: '0 9 * * 1-5', timezone: 'UTC' })).toEqual({ ok: true, trigger: { kind: 'schedule', cron: '0 9 * * 1-5', timezone: 'UTC', spec: 'schedule[0 9 * * 1-5] tz=UTC' } });
    expect(scheduleTriggerFrom({ schedule: '0 9 * * 1-5', timezone: 'Nowhere' })).toEqual({ ok: false, error: 'Unknown timezone: Nowhere' });
  });
});

describe('checkScheduleUnion', () => {
  const t = (cron: string, timezone = 'UTC') => ({ kind: 'schedule' as const, cron, timezone, spec: scheduleSpec(cron, timezone) });

  it('holds one schedule to the minimum interval, as before', () => {
    expect(checkScheduleUnion([t('*/30 * * * *')], DEFAULT_AUTOMATION_LIMITS, now)).toBeNull();
    expect(checkScheduleUnion([t('*/10 * * * *')], DEFAULT_AUTOMATION_LIMITS, now)).toBe('schedule runs every 10 minutes; the minimum is 15');
  });

  it('holds several schedules to it together: two hourly ones 5 minutes apart are too frequent', () => {
    expect(checkScheduleUnion([t('0 * * * *'), t('5 * * * *')], DEFAULT_AUTOMATION_LIMITS, now)).toBe('the schedules together run every 5 minutes; the minimum is 15');
    expect(checkScheduleUnion([t('*/5 * * * *'), t('*/6 * * * *')], { ...DEFAULT_AUTOMATION_LIMITS, minIntervalMinutes: 2 }, now)).toBe('the schedules together run every 1 minute; the minimum is 2');
  });

  it('counts two schedules that fire in the same minute as one run', () => {
    expect(checkScheduleUnion([t('0 9 * * 1-5'), t('0 9 * * *')], DEFAULT_AUTOMATION_LIMITS, now)).toBeNull();
  });

  it('allows weekdays 09:00 and Saturday 12:00', () => {
    expect(checkScheduleUnion([t('0 9 * * 1-5'), t('0 12 * * 6')], DEFAULT_AUTOMATION_LIMITS, now)).toBeNull();
  });

  it('compares a sparse schedule at its own times: weekly at 09:05 beside hourly is 5 minutes apart', () => {
    expect(checkScheduleUnion([t('0 * * * *'), t('5 9 * * 1')], DEFAULT_AUTOMATION_LIMITS, now)).toBe('the schedules together run every 5 minutes; the minimum is 15');
    expect(checkScheduleUnion([t('5 9 * * 1'), t('0 * * * *')], DEFAULT_AUTOMATION_LIMITS, now)).toBe('the schedules together run every 5 minutes; the minimum is 15');
    expect(checkScheduleUnion([t('0 * * * *'), t('30 9 1 * *')], DEFAULT_AUTOMATION_LIMITS, now)).toBeNull();
  });

  it('refuses a schedule that never runs again', () => {
    expect(checkScheduleUnion([t('0 0 30 2 *')], DEFAULT_AUTOMATION_LIMITS, now)).toBe('schedule never runs again');
  });
});

describe('unionNextOccurrences', () => {
  it('merges the schedules, oldest first, one per minute', () => {
    const got = unionNextOccurrences([{ cron: '0 9 * * *', timezone: 'UTC' }, { cron: '0 9,12 * * *', timezone: 'UTC' }], now, 3);
    expect(got.map(d => d.toISOString())).toEqual(['2026-10-20T12:00:00.000Z', '2026-10-21T09:00:00.000Z', '2026-10-21T12:00:00.000Z']);
  });
});

describe('describeSchedule', () => {
  it.each([
    ['*/30 * * * *', 'UTC', 'every 30 min (UTC)'],
    ['0 * * * *', 'UTC', 'every hour (UTC)'],
    ['0 */6 * * *', 'UTC', 'every 6 hours (UTC)'],
    ['30 7 * * *', 'Europe/Paris', 'every day at 07:30 (Europe/Paris)'],
    ['0 9 * * 1-5', 'UTC', 'weekdays at 09:00 (UTC)'],
    ['0 12 * * 6', 'UTC', 'every Saturday at 12:00 (UTC)'],
    ['0 9 1 * *', 'UTC', 'cron 0 9 1 * * (UTC)'],
  ])('%s %s is %j', (cron, tz, words) => {
    expect(describeSchedule(cron, tz)).toBe(words);
  });

  it('joins an automation\'s triggers with a dot', () => {
    expect(describeTriggers([{ kind: 'schedule', cron: '*/30 * * * *', timezone: 'UTC', spec: '' }, { kind: 'schedule', cron: '0 12 * * 6', timezone: 'UTC', spec: '' }]))
      .toBe('every 30 min (UTC) · every Saturday at 12:00 (UTC)');
  });
});

describe('firstScheduleTrigger', () => {
  it('is the oldest schedule trigger, by creation then id', () => {
    const at = (s: string) => new Date(s);
    const rows = [
      { id: 'b', kind: 'schedule', createdAt: at('2026-10-02T00:00:00Z') },
      { id: 'sched-a1', kind: 'schedule', createdAt: at('2026-10-01T00:00:00Z') },
      { id: 'a', kind: 'schedule', createdAt: at('2026-10-02T00:00:00Z') },
    ];
    expect(firstScheduleTrigger(rows)?.id).toBe('sched-a1');
    expect(firstScheduleTrigger(rows.slice(0, 1).concat(rows[2]))?.id).toBe('a');
    expect(firstScheduleTrigger([])).toBeNull();
  });
});
