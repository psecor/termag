import { describe, expect, it } from 'vitest';
import { settingsBackLink, settingsHref } from './backLink';

describe('settingsBackLink', () => {
  it('defaults to sessions, including old chat and unrecognized origin markers', () => {
    expect(settingsBackLink('?from=chat')).toEqual({ to: '/', label: '← sessions' });
    expect(settingsBackLink('')).toEqual({ to: '/', label: '← sessions' });
    expect(settingsBackLink('?from=dashboard')).toEqual({ to: '/', label: '← sessions' });
  });
  it('returns to Lab only when opened there', () => {
    expect(settingsBackLink('?from=labs')).toEqual({ to: '/labs', label: '← workspace' });
  });
});

it('marks Lab Settings links, preserving section fragments without marking other surfaces', () => {
  for (const path of ['/labs', '/labs/', '/labs/automations/a', '/labs/environments/e']) {
    expect(settingsHref(path)).toBe('/settings?from=labs');
    expect(settingsHref(path, '#briefing')).toBe('/settings?from=labs#briefing');
  }
  for (const path of ['/', '/dashboard', '/welcome', '/m', '/labs-other']) {
    expect(settingsHref(path)).toBe('/settings');
    expect(settingsHref(path, '#briefing')).toBe('/settings#briefing');
  }
});
