import { describe, it, expect } from 'vitest';
import { parseRange, fillDays, trailingWeekKey, utcRollupRange, weeklyWindows } from './range';

const now = new Date('2026-10-03T15:00:00Z');

describe('parseRange', () => {
  it('defaults to the last 7 UTC days including today', () => {
    const r = parseRange({}, now);
    if ('error' in r) throw new Error(r.error);
    expect(r.id).toBe('7d');
    expect(r.keys).toEqual(['2026-09-27', '2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03']);
    expect(r.priorKeys[0]).toBe('2026-09-20');
    expect(r.priorKeys).toHaveLength(7);
    expect(r.worktimeKeys).toEqual(r.keys); // UTC process: no straddle key
    expect(r.worktimeSinceKey).toBe('2026-09-27');
    expect(r.worktimeUntilKey).toBe('2026-10-03');
    expect(r.untilTs.toISOString()).toBe('2026-10-04T00:00:00.000Z');
  });

  it('handles today and 30d', () => {
    const t = parseRange({ range: 'today' }, now);
    if ('error' in t) throw new Error(t.error);
    expect(t.keys).toEqual(['2026-10-03']);
    const m = parseRange({ range: '30d' }, now);
    if ('error' in m) throw new Error(m.error);
    expect(m.days).toBe(30);
    expect(m.sinceKey).toBe('2026-09-04');
  });

  it('accepts explicit from/to and rejects bad input', () => {
    const r = parseRange({ from: '2026-09-01', to: '2026-09-03' }, now);
    if ('error' in r) throw new Error(r.error);
    expect(r.id).toBe('custom');
    expect(r.keys).toEqual(['2026-09-01', '2026-09-02', '2026-09-03']);
    expect(r.worktimeKeys).toEqual(r.keys); // historical range: never widened
    expect(parseRange({ from: '2026-09-31' }, now)).toEqual({ error: 'from/to must be YYYY-MM-DD' });
    expect(parseRange({ from: '2026-09-05', to: '2026-09-01' }, now)).toEqual({ error: 'to must not precede from' });
    expect(parseRange({ range: 'year' }, now)).toEqual({ error: 'range must be today, 7d or 30d' });
    expect(parseRange({ from: '2020-01-01' }, now)).toMatchObject({ error: expect.stringContaining('exceed') });
  });

  it('clamps a `to` past today only where the caller asks for it', () => {
    const tz = 'America/Los_Angeles'; // 08:00 on the 3rd: local today is the 3rd
    const clamped = parseRange({ from: '2026-09-30', to: '2026-10-05', tz }, now);
    if ('error' in clamped) throw new Error(clamped.error);
    expect(clamped.keys).toEqual(['2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03']);
    expect(clamped.untilTs).toEqual(now);
    expect(parseRange({ from: '2026-10-05', to: '2026-10-06', tz }, now)).toEqual({ error: 'from must not be in the future' });
    // The analytics source resolves its own window from the range's days, so it keeps the requested days.
    const kept = parseRange({ from: '2026-09-30', to: '2026-10-05', tz }, now, { clampEndToToday: false });
    if ('error' in kept) throw new Error(kept.error);
    expect(kept.keys).toEqual(['2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']);
    expect(kept.days).toBe(6);
    expect(kept.sinceTs.toISOString()).toBe('2026-09-30T07:00:00.000Z');
    expect(kept.untilTs.toISOString()).toBe('2026-10-06T07:00:00.000Z');
    expect(parseRange({ from: '2026-10-05', to: '2026-10-06', tz }, now, { clampEndToToday: false })).toMatchObject({ id: 'custom', days: 2 });
  });

  it.each([
    ['America/Los_Angeles', '2026-10-04T02:00:00Z', '2026-10-03', '2026-10-03T07:00:00.000Z'],
    ['Asia/Kolkata', '2026-10-03T20:00:00Z', '2026-10-04', '2026-10-03T18:30:00.000Z'],
  ])('ends today at the same instant in %s', (tz, instant, key, midnight) => {
    const now = new Date(instant);
    const r = parseRange({ range: 'today', tz }, now);
    if ('error' in r) throw new Error(r.error);
    expect(r.keys).toEqual([key]);
    expect(r.worktimeKeys).toEqual([key]);
    expect(r.sinceTs.toISOString()).toBe(midnight);
    expect(r.untilTs).toEqual(now);
    expect(utcRollupRange(r).untilKey).toBe(instant.slice(0, 10));
  });

  it('keeps complete historical days, including a day with a skipped midnight', () => {
    const r = parseRange({ from: '2026-09-06', to: '2026-09-06', tz: 'America/Santiago' }, now);
    if ('error' in r) throw new Error(r.error);
    expect(r.sinceTs.toISOString()).toBe('2026-09-06T04:00:00.000Z');
    expect(r.untilTs.toISOString()).toBe('2026-09-07T03:00:00.000Z');
    expect(parseRange({ tz: '+05:30' }, now)).toEqual(parseRange({}, now));
  });

  it('uses the viewer’s Monday and shifts boundaries when daylight saving time starts', () => {
    const now = new Date('2026-03-16T02:00:00Z'); // Sunday evening in Los Angeles
    const tz = 'America/Los_Angeles';
    const start = trailingWeekKey(now, 2, tz);
    expect(weeklyWindows(start, now, tz)).toEqual([
      { key: '2026-03-02', from: new Date('2026-03-02T08:00:00Z'), until: new Date('2026-03-09T07:00:00Z') },
      { key: '2026-03-09', from: new Date('2026-03-09T07:00:00Z'), until: new Date('2026-03-16T02:00:00.001Z') },
    ]);
  });

  it('fillDays zero-fills missing keys in order', () => {
    const out = fillDays(['a', 'b'], new Map([['b', { n: 2 }]]), () => ({ n: 0 }));
    expect(out).toEqual([{ date: 'a', n: 0 }, { date: 'b', n: 2 }]);
  });
});
