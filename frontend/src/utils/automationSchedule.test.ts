import { describe, expect, it } from 'vitest';
import { automationSubtitle, boxStartFailuresLabel, lastAlertErrorLabel, lastAlertErrorsLabel, cronToPreset, describeSchedule, occurrenceShort, oneSchedule, presetToCron, triggersWords, untilLabel } from './automationSchedule';

describe('presets', () => {
  it('turn into 5-field cron, and back', () => {
    expect(presetToCron({ preset: 'hourly', time: '', weekday: 0, cron: '' })).toBe('0 * * * *');
    expect(presetToCron({ preset: 'daily', time: '7:30', weekday: 0, cron: '' })).toBe('30 7 * * *');
    // A time input may carry seconds; the schedule is to the minute.
    expect(presetToCron({ preset: 'daily', time: '07:30:00', weekday: 0, cron: '' })).toBe('30 7 * * *');
    expect(presetToCron({ preset: 'weekly', time: '18:05:30', weekday: 3, cron: '' })).toBe('5 18 * * 3');
    expect(presetToCron({ preset: 'daily', time: '7:30:99', weekday: 0, cron: '' })).toBeNull();
    expect(presetToCron({ preset: 'weekdays', time: '09:00', weekday: 0, cron: '' })).toBe('0 9 * * 1-5');
    expect(presetToCron({ preset: 'weekly', time: '18:15', weekday: 5, cron: '' })).toBe('15 18 * * 5');
    expect(presetToCron({ preset: 'custom', time: '', weekday: 0, cron: ' */20 * * * * ' })).toBe('*/20 * * * *');
    expect(presetToCron({ preset: 'daily', time: 'noon', weekday: 0, cron: '' })).toBeNull();
    expect(cronToPreset('0 9 * * 1-5')).toMatchObject({ preset: 'weekdays', time: '09:00' });
    expect(cronToPreset('15 18 * * 5')).toMatchObject({ preset: 'weekly', time: '18:15', weekday: 5 });
    expect(cronToPreset('0 * * * *')).toMatchObject({ preset: 'hourly' });
    expect(cronToPreset('*/20 * * * *')).toMatchObject({ preset: 'custom', cron: '*/20 * * * *' });
  });

  it('formats padded numbers as a time and keeps out-of-range literals as custom cron', () => {
    expect(cronToPreset('005 009 * * *')).toMatchObject({ preset: 'daily', time: '09:05' });
    expect(cronToPreset('60 9 * * *')).toMatchObject({ preset: 'custom', cron: '60 9 * * *' });
    expect(cronToPreset('0 24 * * *')).toMatchObject({ preset: 'custom', cron: '0 24 * * *' });
  });

  it('describes a schedule in words', () => {
    expect(describeSchedule('0 9 * * 1-5', 'UTC')).toBe('weekdays at 09:00 (UTC)');
    expect(describeSchedule('30 7 * * *', '')).toBe('every day at 07:30');
    expect(describeSchedule('*/20 * * * *', 'UTC')).toBe('cron */20 * * * * (UTC)');
  });
});

describe('labels', () => {
  const now = new Date('2026-10-20T12:00:00Z');
  it('names an occurrence by weekday when near, by date when far', () => {
    expect(occurrenceShort('2026-10-21T13:00:00Z', 'UTC', now)).toBe('Wed 13:00');
    expect(occurrenceShort('2026-11-30T13:00:00Z', 'UTC', now)).toBe('30 Nov 13:00');
    // No zone reads as UTC, as runLabel does, whatever the browser's.
    expect(occurrenceShort('2026-10-21T13:00:00Z', null, now)).toBe('Wed 13:00');
  });
  it('says how far off the next run is', () => {
    expect(untilLabel('2026-10-20T12:00:30Z', now)).toBe('now');
    expect(untilLabel('2026-10-20T12:25:00Z', now)).toBe('in 25m');
    expect(untilLabel('2026-10-21T13:00:00Z', now)).toBe('in 25h');
    expect(untilLabel('2026-10-25T13:00:00Z', now)).toBe('in 5d');
    expect(untilLabel(null, now)).toBe('');
  });
  it('writes the sidebar subtitle', () => {
    expect(automationSubtitle({ nextRunAt: '2026-10-21T13:00:00Z', enabled: true, pausedReason: null, lastRun: { state: 'done', finishedAt: '2026-10-20T10:00:00Z', startedAt: null, reasonLabel: null } }, 'UTC', now))
      .toBe('next Wed 13:00 · last done 2h ago');
    expect(automationSubtitle({ nextRunAt: null, enabled: true, pausedReason: 'consecutive_failures', lastRun: null }, 'UTC', now)).toBe('paused: kept failing');
    expect(automationSubtitle({ nextRunAt: null, enabled: true, pausedReason: 'runner_left', lastRun: null }, 'UTC', now)).toBe('paused: its creator left the project');
    expect(automationSubtitle({ nextRunAt: null, enabled: false, pausedReason: null, lastRun: { state: 'skipped', finishedAt: null, startedAt: null, reasonLabel: 'the box was asleep' } }, 'UTC', now))
      .toBe('off · skipped: the box was asleep');
  });
});

describe('lastAlertErrorsLabel', () => {
  const now = new Date('2026-11-10T12:00:00Z');
  it('names each failing channel, and nothing while both go', () => {
    expect(lastAlertErrorsLabel({ slack: { error: 'not_in_channel', at: '2026-11-10T10:00:00Z' }, webhook: { error: 'answered 503', at: '2026-11-10T11:55:00Z' } }, null, now))
      .toBe('Last Slack send failed 2h ago: not_in_channel · Last webhook send failed 5m ago: answered 503');
    expect(lastAlertErrorsLabel({ slack: null, webhook: { error: 'answered 503', at: '2026-11-10T11:55:00Z' } }, null, now)).toBe('Last webhook send failed 5m ago: answered 503');
    expect(lastAlertErrorsLabel({ slack: null, webhook: null }, { error: 'Slack: stale', at: '2026-11-10T10:00:00Z' }, now)).toBeNull();
  });
  it("reads the single error from a server before per-channel errors", () => {
    expect(lastAlertErrorsLabel(undefined, { error: 'Slack: not_in_channel', at: '2026-11-10T10:00:00Z' }, now)).toBe('Last send failed 2h ago: Slack: not_in_channel');
    expect(lastAlertErrorsLabel(undefined, undefined, now)).toBeNull();
  });
});

describe('lastAlertErrorLabel', () => {
  it('says when the last alert send failed and why, and nothing while sends go', () => {
    const now = new Date('2026-11-10T12:00:00Z');
    expect(lastAlertErrorLabel({ error: 'Slack: not_in_channel', at: '2026-11-10T10:00:00Z' }, now)).toBe('Last send failed 2h ago: Slack: not_in_channel');
    expect(lastAlertErrorLabel(null, now)).toBeNull();
    expect(lastAlertErrorLabel(undefined, now)).toBeNull();
  });
});

describe('boxStartFailuresLabel', () => {
  it('says how often and since when the box could not be started, and nothing while starts take', () => {
    const now = new Date('2026-10-30T02:00:00Z');
    expect(boxStartFailuresLabel({ count: 6, since: '2026-10-30T00:00:30Z', lastError: 'Insufficient capacity.' }, now))
      .toBe("Couldn't start its box 6 times, first 2h ago (Insufficient capacity.)");
    expect(boxStartFailuresLabel({ count: 1, since: null, lastError: null }, now)).toBe("Couldn't start its box once");
    expect(boxStartFailuresLabel(null, now)).toBeNull();
    expect(boxStartFailuresLabel(undefined, now)).toBeNull();
  });
});

describe('oneSchedule and triggersWords', () => {
  const sched = (id: string) => ({ id, kind: 'schedule' });
  it('reads a server from before triggers as its one schedule', () => {
    expect(oneSchedule({ schedule: '0 9 * * 1-5', timezone: 'UTC' })).toBe(true);
    expect(triggersWords({ schedule: '0 9 * * 1-5', timezone: 'UTC' })).toBe(describeSchedule('0 9 * * 1-5', 'UTC'));
  });

  it('says one schedule trigger as describeSchedule does, and several in the server\'s words', () => {
    expect(oneSchedule({ schedule: '0 9 * * 1-5', timezone: 'UTC', triggers: [sched('t1')] })).toBe(true);
    const several = { schedule: '0 9 * * 1-5', timezone: 'UTC', triggers: [sched('t1'), sched('t2')], triggersLabel: 'weekdays at 09:00 (UTC) · every Saturday at 12:00 (UTC)' };
    expect(oneSchedule(several)).toBe(false);
    expect(triggersWords(several)).toBe('weekdays at 09:00 (UTC) · every Saturday at 12:00 (UTC)');
  });

  it('keeps the single-schedule editor for one schedule beside incoming webhooks, and says all of them', () => {
    const hook = { id: 'h1', kind: 'webhook' };
    const both = { schedule: '0 9 * * 1-5', timezone: 'UTC', triggers: [sched('t1'), hook], triggersLabel: 'weekdays at 09:00 (UTC) · incoming webhook' };
    expect(oneSchedule(both)).toBe(true);
    expect(triggersWords(both)).toBe('weekdays at 09:00 (UTC) · incoming webhook');
    expect(oneSchedule({ ...both, triggers: [sched('t1'), sched('t2'), hook] })).toBe(false);
    expect(oneSchedule({ schedule: null, timezone: null, triggers: [hook] })).toBe(false);
  });

  it('has words for an automation with no schedule', () => {
    expect(oneSchedule({ schedule: null, timezone: null, triggers: [] })).toBe(false);
    expect(triggersWords({ schedule: null, timezone: null, triggers: [], triggersLabel: '' })).toBe('no triggers');
  });
});
