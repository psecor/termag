import { describe, expect, it } from 'vitest';
import { automationHref, automationState, errorText, ShownError, matchesAutomation, runRowText, shownAutomation } from './automationsView';
import { automation, run } from './automationsView.fixtures';

describe('automationsView', () => {
  it('links to an automation by the id it is given', () => {
    expect(automationHref('p 1')).toBe('/automations/p%201');
    expect(matchesAutomation(automation(), 'a1')).toBe(true);
    expect(matchesAutomation(automation(), 'p1')).toBe(true);
    expect(matchesAutomation(automation(), 'p2')).toBe(false);
  });

  it('says on, off, paused with why, or archived', () => {
    expect(automationState(automation()).label).toBe('On');
    expect(automationState(automation({ enabled: false })).label).toBe('Off');
    const paused = automationState(automation({ pausedReason: 'consecutive_failures' }));
    expect(paused).toMatchObject({ tone: 'paused', label: 'Paused' });
    expect(paused.title).toContain('kept failing');
    expect(automationState(automation({ archived: true, pausedReason: 'box_gone' })).tone).toBe('archived');
    expect(automationState(automation({ pausedReason: 'runner_left' }))).toMatchObject({ tone: 'paused', title: expect.stringContaining('its creator left its project') });
  });

  it('says a webhook-only automation runs when called, and that off its webhook refuses calls', () => {
    const called = { schedule: null, triggers: [{ kind: 'webhook', revokedAt: null }] } as unknown as Partial<ReturnType<typeof automation>>;
    const revoked = { schedule: null, triggers: [{ kind: 'webhook', revokedAt: '2026-11-19T10:00:00Z' }] } as unknown as Partial<ReturnType<typeof automation>>;
    expect(automationState(automation(revoked))).toMatchObject({ tone: 'off', label: 'No trigger', title: 'Its webhook is revoked, so nothing starts it; Run now still works' });
    expect(automationState(automation(called)).title).toBe('Runs when its webhook is called');
    expect(automationState(automation({ ...called, enabled: false }))).toMatchObject({ tone: 'off', title: 'Off: its webhook refuses calls; Run now still works' });
    expect(automationState(automation({ enabled: false })).title).toBe('The schedule is off; Run now still works');
    // A schedule beside a live webhook: off stops both.
    const mixed = { triggers: [{ kind: 'schedule' }, { kind: 'webhook', revokedAt: null }] } as unknown as Partial<ReturnType<typeof automation>>;
    expect(automationState(automation({ ...mixed, enabled: false })).title).toBe('Off: its schedule does not run and its webhook refuses calls; Run now still works');
    expect(automationState(automation(mixed)).label).toBe('On');
    // The schedule's column is set (a schedule beside a live webhook): the title names both ways it starts.
    expect(automationState(automation({ ...mixed, schedule: '0 9 * * *' })).title).toBe('Runs on its schedule and when its webhook is called');
    const scheduleOnly = { schedule: '0 9 * * *', triggers: [{ kind: 'schedule' }] } as unknown as Partial<ReturnType<typeof automation>>;
    expect(automationState(automation(scheduleOnly)).title).toBe('Runs on its schedule');
  });

  it('does not advertise a webhook the owner\'s flag turns off for its box', () => {
    const mixed = { schedule: '0 9 * * *', incomingWebhooks: false, triggers: [{ kind: 'schedule' }, { kind: 'webhook', revokedAt: null }] } as unknown as Partial<ReturnType<typeof automation>>;
    expect(automationState(automation(mixed)).title).toBe('Runs on its schedule');
    expect(automationState(automation({ ...mixed, enabled: false })).title).toBe('The schedule is off; Run now still works');
    const only = { schedule: null, incomingWebhooks: false, triggers: [{ kind: 'webhook', revokedAt: null }] } as unknown as Partial<ReturnType<typeof automation>>;
    expect(automationState(automation(only))).toMatchObject({ tone: 'off', label: 'No trigger', title: 'Incoming webhooks are off for it, so nothing starts it; Run now still works' });
  });

  it('words a run row', () => {
    const now = new Date('2026-10-26T12:00:00Z');
    expect(runRowText(run({ trigger: 'manual', durationSec: 60, costUsd: 0.123, changesLabel: '2 commits, pushed' }), 'UTC', now))
      .toMatchObject({ trigger: 'run by hand', state: 'done', took: '1m · $0.12', changes: '2 commits, pushed' });
    expect(runRowText(run({ state: 'skipped', reasonLabel: 'the box was asleep' }), 'UTC', now).state).toBe('skipped: the box was asleep');
    expect(runRowText(run({ state: 'running' }), 'UTC', now)).toMatchObject({ trigger: 'scheduled', state: 'running', took: '' });
  });

  it('shows the detail for this id, else the list entry, never a detail for another id', () => {
    const a = { ...automation(), runs: [] };
    const b = automation({ id: 'a2', projectId: 'p2', projectName: 'other' });
    expect(shownAutomation('p1', a, [b])).toBe(a);
    expect(shownAutomation('p2', a, [b])).toBe(b);
    expect(shownAutomation('p3', a, [b])).toBeNull();
    expect(shownAutomation('a2', null, [b])).toBe(b);
  });
});

describe('errorText', () => {
  it("says the server's error, else the page's own message, else the fallback", () => {
    expect(errorText({ response: { data: { error: 'No box' } } }, 'fallback')).toBe('No box');
    expect(errorText(new ShownError('The browser refused the copy'), 'fallback')).toBe('The browser refused the copy');
    expect(errorText(new Error('Network Error'), 'fallback')).toBe('fallback');
  });
});
