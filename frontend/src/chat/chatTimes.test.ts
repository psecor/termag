import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatElapsed, fullSpan, fullStamp, fullTime, shortSpan, shortTime, spanText, stampClock, stampLayoutFor, stampParts, timeMs, viewerTimeZone, zoneName } from './chatTimes';

// 28 Oct 2026, 18:14:05 in Los Angeles (PDT, UTC-7) is 01:14:05 UTC on the 29th.
const END = '2026-10-29T01:14:05.120Z';
const LA = 'America/Los_Angeles';
const nowAt = (iso: string) => Date.parse(iso);

describe('shortTime: the viewer’s zone, not UTC', () => {
  it('is the time alone today, in the zone given', () => {
    expect(shortTime(END, nowAt('2026-10-29T03:00:00Z'), LA)).toBe('18:14');
    // The same instant is the next day in UTC.
    expect(shortTime(END, nowAt('2026-10-29T03:00:00Z'), 'UTC')).toBe('01:14');
  });

  it('adds the day when it isn’t today, and the year when it isn’t this year', () => {
    // 29 Oct 09:00 in LA: the end was yesterday there.
    expect(shortTime(END, nowAt('2026-10-29T16:00:00Z'), LA)).toBe('28 Oct 18:14');
    expect(shortTime(END, nowAt('2027-01-02T16:00:00Z'), LA)).toBe('28 Oct 2026, 18:14');
  });

  it('decides "today" in the viewer’s zone: the same pair of instants is today in one zone and not in another', () => {
    const now = nowAt('2026-10-29T06:30:00Z'); // 23:30 on the 28th in LA, 07:30 on the 29th in Berlin
    expect(shortTime('2026-10-28T20:00:00Z', now, LA)).toBe('13:00');
    expect(shortTime('2026-10-28T20:00:00Z', now, 'Europe/Berlin')).toBe('28 Oct 21:00');
  });

  it('says nothing for a time that doesn’t parse', () => {
    expect(shortTime('not a time', Date.now(), LA)).toBe('');
    expect(timeMs('not a time')).toBeNull();
    expect(timeMs(null)).toBeNull();
  });
});

describe('fullTime: the hover’s full timestamp names the zone', () => {
  it('reads "28 Oct 2026, 18:14:05 PDT" in Los Angeles', () => {
    expect(fullTime(END, LA)).toBe('28 Oct 2026, 18:14:05 PDT');
  });

  it('names other zones by their own abbreviation, else by offset', () => {
    expect(fullTime(END, 'Europe/Berlin')).toBe('29 Oct 2026, 02:14:05 CET');
    expect(fullTime('2026-07-01T12:00:00Z', 'Europe/London')).toBe('1 Jul 2026, 13:00:00 BST');
    expect(fullTime(END, 'Asia/Kolkata')).toBe('29 Oct 2026, 06:44:05 GMT+5:30');
    expect(fullTime(END, 'UTC')).toBe('29 Oct 2026, 01:14:05 UTC');
    expect(zoneName(Date.parse('2026-01-15T12:00:00Z'), LA)).toBe('PST');
  });
});

describe('viewerTimeZone: the browser’s', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is what Intl resolves for this browser', () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'Asia/Tokyo' } as Intl.ResolvedDateTimeFormatOptions);
    expect(viewerTimeZone()).toBe('Asia/Tokyo');
  });

  it('falls back to UTC when the browser can’t say', () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: '' } as Intl.ResolvedDateTimeFormatOptions);
    expect(viewerTimeZone()).toBe('UTC');
  });
});

describe('spans and the live counter', () => {
  it('writes a span short and in full', () => {
    const start = '2026-10-29T01:02:11Z';
    const now = nowAt('2026-10-29T03:00:00Z');
    expect(shortSpan(start, END, now, LA)).toBe('18:02–18:14');
    expect(fullSpan(start, END, LA)).toBe('28 Oct 2026, 18:02:11 – 18:14:05 PDT');
    expect(spanText(start, END)).toBe('11m 54s');
    // Across midnight there, both days are said.
    expect(fullSpan('2026-10-29T06:58:00Z', '2026-10-29T07:03:00Z', LA)).toBe('28 Oct 2026, 23:58:00 PDT – 29 Oct 2026, 00:03:00 PDT');
    expect(shortSpan('2026-10-29T06:58:00Z', '2026-10-29T07:03:00Z', nowAt('2026-10-29T08:00:00Z'), LA)).toBe('28 Oct 23:58 – 00:03');
  });

  it('has no duration when a time is missing, or the end is before the start', () => {
    expect(spanText(null, END)).toBeNull();
    expect(spanText(END, '2026-10-29T01:00:00Z')).toBeNull();
  });

  it('counts quietly: seconds, then whole minutes, then hours and minutes', () => {
    expect(formatElapsed(-500)).toBe('0s');
    expect(formatElapsed(12_400)).toBe('12s');
    expect(formatElapsed(12 * 60_000 + 59_000)).toBe('12m');
    expect(formatElapsed(65 * 60_000)).toBe('1h 5m');
    expect(formatElapsed(120 * 60_000)).toBe('2h');
  });
});

describe('stampParts: a message’s stamp, in the viewer’s locale and zone', () => {
  it('keeps the date even today, and follows the locale', () => {
    expect(stampParts(END, nowAt('2026-10-29T03:00:00Z'), LA, 'en-US')).toEqual({ date: 'Oct 28', time: '6:14 PM' });
    expect(stampParts(END, nowAt('2026-10-29T03:00:00Z'), LA, 'en-GB')).toEqual({ date: '28 Oct', time: '18:14' });
  });

  it('is the viewer’s zone, not UTC, and adds the year only for another year', () => {
    expect(stampParts(END, nowAt('2026-10-29T03:00:00Z'), 'UTC', 'en-US')).toEqual({ date: 'Oct 29', time: '1:14 AM' });
    expect(stampParts(END, nowAt('2027-01-02T16:00:00Z'), LA, 'en-US')).toEqual({ date: 'Oct 28, 2026', time: '6:14 PM' });
  });

  it('compares years in the displayed calendar, so a previous Persian year keeps its year', () => {
    // 1 Mar 2026 is 10 Esfand 1404; 1 Jun 2026 is 11 Khordad 1405: the same Gregorian year, a new Persian one.
    const old = stampParts('2026-03-01T12:00:00Z', nowAt('2026-06-01T12:00:00Z'), 'UTC', 'fa-IR')!;
    const persianYear = new Intl.DateTimeFormat('fa-IR', { timeZone: 'UTC', year: 'numeric' }).format(Date.parse('2026-03-01T12:00:00Z'));
    expect(old.date).toContain(persianYear);
    // Still this year in Persian, so no year, as before.
    const thisYear = stampParts('2026-05-01T12:00:00Z', nowAt('2026-06-01T12:00:00Z'), 'UTC', 'fa-IR')!;
    expect(thisYear.date).toBe(new Intl.DateTimeFormat('fa-IR', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(Date.parse('2026-05-01T12:00:00Z')));
  });

  it('is none for a time that doesn’t parse', () => {
    expect(stampParts('not a time', Date.now(), LA, 'en-US')).toBeNull();
    expect(fullStamp('not a time', LA, 'en-US')).toBe('');
  });

  it('has a full form for the hover, with seconds and the zone', () => {
    expect(fullStamp(END, LA, 'en-US')).toBe('Wed, Oct 28, 2026, 6:14:05 PM PDT');
    expect(stampClock(END, LA, 'en-US')).toBe('6:14:05 PM');
  });
});

describe('stampLayoutFor: where a transcript puts its stamps', () => {
  it('is the gutter only when the room beside the 820 px column fits a stamp', () => {
    expect(stampLayoutFor(1400)).toBe('gutter');
    expect(stampLayoutFor(1080)).toBe('gutter');
    expect(stampLayoutFor(1000)).toBe('footer');
    expect(stampLayoutFor(700)).toBe('footer');
    expect(stampLayoutFor(390)).toBe('narrow');
  });
});
