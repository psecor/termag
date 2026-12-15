import { describe, expect, it } from 'vitest';
import { DAY_MS, passesOktaFilter, purgeTypedMatches, suspendReady } from './userSuspension';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString();

describe('passesOktaFilter', () => {
  it('keeps everyone for All', () => {
    expect(passesOktaFilter(ago(0), 'all', NOW)).toBe(true);
    expect(passesOktaFilter(null, 'all', NOW)).toBe(true);
  });
  it('keeps users last seen at least N days ago, and those never seen', () => {
    expect(passesOktaFilter(ago(13), '14', NOW)).toBe(false);
    expect(passesOktaFilter(ago(14), '14', NOW)).toBe(true);
    expect(passesOktaFilter(ago(40), '14', NOW)).toBe(true);
    expect(passesOktaFilter(null, '14', NOW)).toBe(true);
  });
  it('leaves out an account that has not signed in yet, whatever the filter, and keeps it for All', () => {
    expect(passesOktaFilter(null, '14', NOW, false)).toBe(false);
    expect(passesOktaFilter(null, 'all', NOW, false)).toBe(true);
  });
});

describe('dialog rules', () => {
  it('needs a user and a reason within the limit to suspend', () => {
    expect(suspendReady(0, 'left')).toBe(false);
    expect(suspendReady(2, '  ')).toBe(false);
    expect(suspendReady(2, 'x'.repeat(301))).toBe(false);
    expect(suspendReady(2, 'left')).toBe(true);
    expect(suspendReady(50, 'left')).toBe(true);
    expect(suspendReady(51, 'left')).toBe(false);
  });
  it('matches the typed email in any case', () => {
    expect(purgeTypedMatches('riley@example.com', ' Riley@Example.com ')).toBe(true);
    expect(purgeTypedMatches('riley@example.com', 'riley')).toBe(false);
    expect(purgeTypedMatches('', '')).toBe(false);
  });
});

describe('suspendedByOkta', () => {
  it('is true only for a suspension SCIM set', async () => {
    const { suspendedByOkta } = await import('./userSuspension');
    expect(suspendedByOkta({ by: 'okta-scim' })).toBe(true);
    expect(suspendedByOkta({ by: 'admin@example.com' })).toBe(false);
    expect(suspendedByOkta({ by: null })).toBe(false);
    expect(suspendedByOkta(null)).toBe(false);
  });
});
