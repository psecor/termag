import { describe, expect, it } from 'vitest';
import { countedWords, sessionSpendSince, sessionSpendView, sinceWords, splitWords, unpricedWords } from './sessionSpend';
import { setUsageTimeZoneForTests } from './pace';

// Instants are shown in the browser's zone; these tests read them in UTC.
setUsageTimeZoneForTests('UTC');

const now = new Date('2026-12-04T15:00:00Z');

describe('sessionSpendSince', () => {
  it('is the chat\'s creation day (UTC, inclusive), however long ago: its lifetime, not the month (2026-12-07)', () => {
    expect(sessionSpendSince('2026-11-20T09:00:00Z', now)).toBe('2026-11-20');
    expect(sessionSpendSince('2025-08-02T09:00:00Z', now)).toBe('2025-08-02');
    expect(sessionSpendSince('2026-12-03T23:30:00Z', now)).toBe('2026-12-03');
    // 23:30 in Oakland on the 2nd is the 3rd in UTC, as the route counts it.
    expect(sessionSpendSince('2026-12-02T23:30:00-08:00', now)).toBe('2026-12-03');
  });
  it('takes the route\'s own first day when it says one', () => {
    expect(sessionSpendSince('2026-11-20T09:00:00Z', now, '2026-11-19')).toBe('2026-11-19');
    expect(sessionSpendSince(null, now, '2026-10-01')).toBe('2026-10-01');
    expect(sessionSpendSince('2026-11-20T09:00:00Z', now, 'garbage')).toBe('2026-11-20');
  });
  it('is unknown without either, and never after today (a clock ahead of the browser\'s)', () => {
    expect(sessionSpendSince(undefined, now)).toBeNull();
    expect(sessionSpendSince('not a date', now)).toBeNull();
    expect(sessionSpendSince('2026-12-05T01:00:00Z', now)).toBe('2026-12-04');
  });
});

describe('sinceWords', () => {
  it('names the first day, with its year when it isn\'t this one\'s', () => {
    expect(sinceWords('2026-11-28', now)).toBe('since Nov 28');
    expect(sinceWords('2026-12-04', now)).toBe('since Dec 4');
    expect(sinceWords('2025-11-28', now)).toBe('since Nov 28, 2025');
    expect(sinceWords(null, now)).toBe('since it started');
  });
});

describe('unpricedWords', () => {
  it('says the tokens counted as $0, or nothing for none', () => {
    expect(unpricedWords(1_250_000)).toBe(' 1.3M tokens on models with no list price count as $0.');
    expect(unpricedWords(0)).toBe('');
    expect(unpricedWords(null)).toBe('');
    expect(unpricedWords(undefined)).toBe('');
  });
});

describe('splitWords', () => {
  it('splits the figure into the chat and its asks, to the cent, or says nothing without priced asks or a split (review on #2549)', () => {
    expect(splitWords(12.3, 3)).toBe(' Of its $12.30, $9.30 ran in this chat and $3.00 in the asks it sent.');
    expect(splitWords(12.3, 0)).toBe('');
    expect(splitWords(12.3, null)).toBe('');
    expect(splitWords(12.3, undefined)).toBe('');
  });

  it('the parts always add up to the total they name, whatever the rounding (Bugbot on #2552)', () => {
    // Rounded to dollars apart these read $2 + $2 of a $3 figure; in cents they add up.
    expect(splitWords(3.0, 1.5)).toBe(' Of its $3.00, $1.50 ran in this chat and $1.50 in the asks it sent.');
    for (const [usd, asks] of [[1.005, 0.505], [7.777, 3.333], [0.996, 0.495], [1234.564, 1000.005]]) {
      const m = splitWords(usd, asks).match(/Of its \$([\d,.]+), \$([\d,.]+) ran in this chat and \$([\d,.]+)/)!;
      const [t, a, b] = m.slice(1).map(v => Math.round(Number(v.replace(/,/g, '')) * 100));
      expect(a + b).toBe(t);
    }
  });

  it('an all-asks figure reads $0.00 in the chat, never negative', () => {
    expect(splitWords(3, 3.000001)).toBe(' Of its $3.00, $0.00 ran in this chat and $3.00 in the asks it sent.');
  });

  it('takes the asks\' cents the way the total\'s are, at a half-cent too (Bugbot on #2552)', () => {
    expect((0.155).toFixed(2)).toBe('0.15');
    expect(splitWords(3, 0.155)).toBe(' Of its $3.00, $2.85 ran in this chat and $0.15 in the asks it sent.');
  });

  it('names the total in the cents the header shows, at a half-cent too (Devin on #2552)', () => {
    expect(sessionSpendView(0.155, null, now).figure.startsWith('$0.15')).toBe(true);
    expect(splitWords(0.155, 0.04)).toBe(' Of its $0.15, $0.11 ran in this chat and $0.04 in the asks it sent.');
  });

  it('says nothing under a cent, where the header reads <$0.01 (Bugbot on #2552)', () => {
    expect(splitWords(0.008, 0.006)).toBe('');
    expect(sessionSpendView(0.008, null, now, 0.006).figure.startsWith('<$0.01')).toBe(true);
    expect(sessionSpendView(0.008, null, now, 0.006).tip).not.toMatch(/Of its/);
    expect(splitWords(0.01, 0.005)).toBe(' Of its $0.01, $0.00 ran in this chat and $0.01 in the asks it sent.');
  });
});

describe('sessionSpendView', () => {
  it('reads "This chat: $X", and says since when and its scope once, in the tip (2026-12-07)', () => {
    const v = sessionSpendView(252.4, '2026-11-28T10:00:00Z', now);
    expect(v).toMatchObject({ quiet: false, text: 'This chat: $252', figure: '$252', label: 'This chat: $252 spent since Nov 28' });
    expect(v.tip.startsWith('This chat\'s spend since Nov 28, its first day. An estimate at list prices')).toBe(true);
    expect(v.tip).not.toMatch(/Dec 1|–/);
    expect(v.tip).toContain('Termag only');
    expect(v.tip).toContain('list prices, before the flag source');
    expect(v.tip).toContain('asks this chat sent');
    expect(v.tip.endsWith(v.about)).toBe(true);
    expect(sessionSpendView(0.42, null, now).text).toBe('This chat: $0.42');
    expect(sessionSpendView(0.006, null, now).text).toBe('This chat: <$0.01');
    expect(sessionSpendView(5, null, now).tip).toContain('since it started');
  });
  it('a chat from last year names the year', () => {
    expect(sessionSpendView(9, '2025-10-02T00:00:00Z', now).label).toBe('This chat: $9 spent since Oct 2, 2025');
  });
  it('takes the route\'s first day and names the tokens it couldn\'t price', () => {
    const v = sessionSpendView(12, '2026-11-20T09:00:00Z', now, 2, { since: '2026-11-19', unpricedTokens: 555_000 });
    expect(v.label).toBe('This chat: $12 spent since Nov 19');
    expect(v.tip).toContain(' Of its $12.00, $10.00 ran in this chat and $2.00 in the asks it sent.');
    expect(v.tip).toContain('555k tokens on models with no list price count as $0.');
  });
  it('folds nothing priced into a quiet marker, never "$0.00"', () => {
    for (const usd of [0, 0.004, Number.NaN]) {
      const v = sessionSpendView(usd, '2026-12-04T10:00:00Z', now);
      expect(v.quiet).toBe(true);
      expect(v.text).toBe('This chat: –');
      expect(v.figure).toBe('–');
      expect(v.text).not.toContain('$');
      expect(v.label).toBe('This chat: no priced spend since Dec 4');
      expect(v.tip).toContain('Fireworks Auto');
    }
  });
});

describe('not counted yet (#2541/#2552)', () => {
  const SCAN = '2026-12-04T14:55:00Z';

  it('a 0 for a chat no scan of its box has seen reads "not counted yet", never "no priced spend"', () => {
    const v = sessionSpendView(0, '2026-12-04T14:58:00Z', now, 0, { scannedAt: SCAN, counted: false, unpricedTokens: 0 });
    expect(v).toMatchObject({ quiet: true, pending: true, text: 'This chat: not counted yet', figure: '…', label: 'This chat: spend not counted yet' });
    expect(v.tip).toContain("This chat's spend isn't counted yet: it started after its box's last scan, Fri 2:55 PM UTC.");
    expect(v.tip).toContain('every 5 minutes, so its first figure comes with the next scan');
    expect(v.tip).not.toContain('No priced spend');
    expect(v.tip.endsWith(v.about)).toBe(true);
  });

  it('with no scan of its box known, says its box hasn\'t been scanned since it started', () => {
    const v = sessionSpendView(0, '2026-12-04T14:58:00Z', now, 0, { scannedAt: null, counted: false });
    expect(v.pending).toBe(true);
    expect(v.tip).toContain("its box hasn't been scanned since it started");
  });

  it('a counted 0 stays the quiet "no priced spend", and an older backend (no counted) reads as before', () => {
    expect(sessionSpendView(0, '2026-12-04T10:00:00Z', now, 0, { scannedAt: SCAN, counted: true })).toMatchObject({ pending: false, text: 'This chat: –' });
    expect(sessionSpendView(0, '2026-12-04T10:00:00Z', now)).toMatchObject({ pending: false, text: 'This chat: –' });
  });

  it('a priced figure is never "not counted yet", whatever the route says', () => {
    expect(sessionSpendView(3, '2026-12-04T14:58:00Z', now, 0, { scannedAt: SCAN, counted: false })).toMatchObject({ pending: false, text: 'This chat: $3' });
  });
});

describe('how fresh the figure is', () => {
  it('every tip says when the figure was counted, and that it is counted every 5 minutes', () => {
    const priced = sessionSpendView(12, '2026-11-28T10:00:00Z', now, 0, { scannedAt: '2026-12-04T14:55:00Z', counted: true });
    expect(priced.tip).toContain('Counted as of Fri 2:55 PM UTC; spend is counted every 5 minutes.');
    expect(priced.about).toContain('Counted as of Fri 2:55 PM UTC');
    const quiet = sessionSpendView(0, '2026-11-28T10:00:00Z', now, 0, { scannedAt: '2026-12-04T14:55:00Z', counted: true });
    expect(quiet.tip).toContain('Counted as of Fri 2:55 PM UTC');
  });

  it('names the date for a scan a week old or more, and says nothing without a scan time', () => {
    expect(countedWords('2026-11-20T09:05:00Z', now)).toBe(' Counted as of Fri Nov 20, 9:05 AM UTC; spend is counted every 5 minutes.');
    expect(countedWords(null, now)).toBe('');
    expect(countedWords('garbage', now)).toBe('');
    expect(sessionSpendView(12, null, now).tip).not.toContain('Counted as of');
  });
});
