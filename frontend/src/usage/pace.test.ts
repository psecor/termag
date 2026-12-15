import { afterEach, describe, expect, it } from 'vitest';
import { agoWords, moneyFine, dayWords, instantWords, ratePerDay, timeWords, chartModel, daysToReset, estimatesUsd, resetInWords, money, moneyShort, monthEndWords, paceTone, paceWords, resetWords, statusLine, type UsagePace } from './pace';
import { setUsageTimeZoneForTests } from './pace';

// Instants are shown in the browser's zone; these tests read them in UTC.
setUsageTimeZoneForTests('UTC');

const base: UsagePace = {
  now: '2026-11-23T20:40:00.000Z',
  month: { start: '2026-11-01T00:00:00.000Z', resetAt: '2026-12-01T00:00:00.000Z' },
  seatWaiting: false,
  seat: { usedUsd: 4970, limitUsd: 7000, limitReached: false, severity: null, currency: 'USD', at: '2026-11-23T20:30:00.000Z' },
  pace: { pace: 0.93, usedPct: 0.71, evenPct: 0.762, projectedUsd: 6040, hitsLimitOn: null, overByUsd: null, state: 'calm' },
  providers: { claude: { usd: 4210, projectedUsd: 5300, estimate: false }, fireworks: { usd: 120, projectedUsd: 160, estimate: true }, codex: { usd: 46, projectedUsd: 60, estimate: true } },
  daily: [{ date: '2026-11-22', claudeUsd: 100, fireworksUsd: 0, codexUsd: 0 }, { date: '2026-11-23', claudeUsd: 50, fireworksUsd: 0, codexUsd: 0 }],
  seatSamples: [{ usedUsd: 4800, readAt: '2026-11-22T22:00:00.000Z' }],
  rateFrom: 'seat',
  insights: 'ok',
};

describe('the words', () => {
  it('says pace, money, days and the reset', () => {
    expect(paceWords(base.pace!)).toBe('0.9×');
    expect(paceWords({ ...base.pace!, pace: null })).toBeNull();
    expect(money(4970.4)).toBe('$4,970');
    expect(moneyShort(4970)).toBe('$5.0k');
    expect(moneyShort(12_400)).toBe('$12k');
    expect(moneyShort(640)).toBe('$640');
    expect(resetWords(base)).toBe('Dec 1');
    expect(monthEndWords(base)).toBe('Nov 30');
    expect(daysToReset(base)).toBe(7);
    expect(resetInWords(base)).toBe('in 7 days');
    const at = (resetAt: string) => ({ ...base, month: { ...base.month, resetAt } });
    expect(resetInWords(at(new Date(Date.parse(base.now) + 30 * 3_600_000).toISOString()))).toBe('in 1 day');
    expect(resetInWords(at(new Date(Date.parse(base.now) + 5 * 3_600_000).toISOString()))).toBe('in under a day');
    expect(estimatesUsd(base)).toBe(166);
  });
  it('is neutral when calm and with no limit, coloured only for a warning or over', () => {
    expect(paceTone(base)).toBe('calm');
    expect(paceTone({ ...base, pace: { ...base.pace!, state: 'warning' } })).toBe('warning');
    expect(paceTone({ ...base, pace: { ...base.pace!, state: 'over' } })).toBe('over');
    expect(paceTone({ ...base, seat: null, pace: null })).toBe('none');
  });
  it('gives the widget\'s line for each state', () => {
    expect(statusLine(base)).toBe('Even 76% · resets Dec 1');
    expect(statusLine({ ...base, pace: { ...base.pace!, hitsLimitOn: '2026-11-27', state: 'warning' } })).toBe('Hits the limit Nov 27 · resets Dec 1');
    expect(statusLine({ ...base, pace: { ...base.pace!, state: 'over' } })).toBe('Limit reached · resets Dec 1');
    expect(statusLine({ ...base, seat: null, pace: null })).toBe('Seat not read · $4.2k in termag only');
    expect(statusLine({ ...base, seat: null, pace: null, providers: null })).toBe('Your Claude seat isn\'t read');
    // A seat whose limit just reset isn't 'no limit'.
    expect(statusLine({ ...base, seat: null, pace: null, seatWaiting: true })).toBe('Limit reset Nov 1 · reads after your next turn');
  });
});

describe('chartModel', () => {
  it('draws the seat from zero at the reset, through its stored readings, to now, then the projection', () => {
    const m = chartModel(base);
    expect(m.actual[0]).toEqual([0, 0]);
    // The readings start on Nov 22: the line before that is a lead-in, not readings.
    expect(m.lead).toBe(1);
    expect(m.actual[1][1]).toBe(4800);
    expect(m.actual[m.actual.length - 1][1]).toBe(4970);
    expect(m.actual.some(([, v]) => v === 4800)).toBe(true);
    expect(m.projection?.[1]).toEqual([1, 6040]);
    expect(m.limit).toBe(7000);
    expect(m.yMax).toBeGreaterThanOrEqual(7000);
  });
  it('needs no lead-in when the readings start at the reset, and is all lead-in with only the reading now', () => {
    expect(chartModel({ ...base, seatSamples: [{ usedUsd: 5, readAt: '2026-11-01T00:20:00.000Z' }, ...base.seatSamples!] }).lead).toBe(0);
    const only = chartModel({ ...base, seatSamples: [] });
    expect(only.lead).toBe(1);
    expect(only.actual).toHaveLength(2);
  });
  it('reads an older server\'s day rows when there are no samples (an open tab across a deploy)', () => {
    const m = chartModel({ ...base, seatSamples: undefined, seatDaily: [{ usedUsd: 4800, readAt: '2026-11-22T22:00:00.000Z' }] });
    expect(m.actual.some(([, v]) => v === 4800)).toBe(true);
  });
  it('without a seat, sums Claude\'s cost per day and has no limit', () => {
    const m = chartModel({ ...base, seat: null, pace: null });
    expect(m.actual[m.actual.length - 1][1]).toBe(150);
    expect(m.limit).toBeNull();
    expect(m.projection?.[1][1]).toBe(5300);
  });
  it('has no projection at the limit, and marks where a projection hits it', () => {
    expect(chartModel({ ...base, pace: { ...base.pace!, projectedUsd: null, state: 'over' } }).projection).toBeNull();
    // Where the drawn line crosses the limit: used 4970 at now, 8150 at the reset.
    const m = chartModel({ ...base, pace: { ...base.pace!, projectedUsd: 8150, hitsLimitOn: '2026-11-27', state: 'warning' } });
    const now = m.now;
    expect(m.hits!).toBeCloseTo(now + (1 - now) * (7000 - 4970) / (8150 - 4970), 6);
    expect(m.hits!).toBeGreaterThan(now);
  });
  it('draws no projection without a rate to project with', () => {
    expect(chartModel({ ...base, rateFrom: null }).projection).toBeNull();
    expect(chartModel({ ...base, rateFrom: 'month' }).projection).not.toBeNull();
    // From a route that doesn't say (before the stored seat days): the analytics source answering is the rate.
    expect(chartModel({ ...base, rateFrom: undefined }).projection).not.toBeNull();
    expect(chartModel({ ...base, rateFrom: undefined, providers: null }).projection).toBeNull();
    expect(chartModel({ ...base, rateFrom: null }).hits).toBeNull();
  });
  it('stops a projection above the chart\'s top on its own slope, not flattened to the reset', () => {
    const m = chartModel({ ...base, pace: { ...base.pace!, projectedUsd: 20_000, state: 'warning' } });
    const [[t0, v0], [t1, v1]] = m.projection!;
    expect(v1).toBe(m.yMax);
    expect(m.projectedUsd).toBe(20_000);
    expect(t1).toBeLessThan(1);
    // Same slope as the full line from (now, 4970) to (1, 20000).
    expect((v1 - v0) / (t1 - t0)).toBeCloseTo((20_000 - 4970) / (1 - t0), 3);
  });
});

describe('moneyFine', () => {
  it('gives one conversation\'s cost in cents below a dollar, and never a paid one as $0', () => {
    expect(moneyFine(12.4)).toBe('$12');
    expect(moneyFine(0.21)).toBe('$0.21');
    expect(moneyFine(0.004)).toBe('<$0.01');
    expect(moneyFine(0)).toBe('$0');
  });
});

describe('agoWords', () => {
  it('says how long ago a reading was, against the answer\'s now', () => {
    const now = '2026-11-23T20:40:00.000Z';
    expect(agoWords('2026-11-23T20:39:30.000Z', now)).toBe('just now');
    expect(agoWords('2026-11-23T20:30:00.000Z', now)).toBe('10 min ago');
    expect(agoWords('2026-11-23T17:40:00.000Z', now)).toBe('3 h ago');
    expect(agoWords('2026-11-20T20:40:00.000Z', now)).toBe('3 days ago');
  });
});

describe('local times', () => {
  afterEach(() => setUsageTimeZoneForTests('UTC'));
  it('shows the reset and now in the browser\'s zone, and UTC day keys as their day', () => {
    setUsageTimeZoneForTests('America/New_York');
    expect(instantWords('2026-12-01T00:00:00.000Z')).toBe('Mon Nov 30, 7:00 PM EST');
    expect(timeWords('2026-11-23T20:40:00.000Z')).toBe('Mon 3:40 PM EST');
    // Never "undefined", whatever hour cycle the runtime prefers.
    expect(instantWords('2026-12-01T00:00:00.000Z')).not.toContain('undefined');
    expect(resetWords(base)).toBe('Nov 30');
    expect(monthEndWords(base)).toBe('Nov 30');
    expect(dayWords('2026-11-27')).toBe('Nov 27');
  });
  it('gives the projection\'s dollars a day, and none without one', () => {
    // 6040 - 4970 over the 7.14 days from now to the reset.
    expect(ratePerDay(base)).toBeCloseTo(1070 / ((Date.parse(base.month.resetAt) - Date.parse(base.now)) / 86_400_000), 6);
    expect(ratePerDay({ ...base, rateFrom: null })).toBeNull();
    // Without a seat, termag's own Claude figure's: 5300 - 4210 over the same days.
    expect(ratePerDay({ ...base, seat: null, pace: null })).toBeCloseTo(1090 / ((Date.parse(base.month.resetAt) - Date.parse(base.now)) / 86_400_000), 6);
    expect(ratePerDay({ ...base, seat: null, pace: null, providers: null })).toBeNull();
  });
  it('dates the limit in the widget\'s line when termag saw it cross', () => {
    const over = { ...base, pace: { ...base.pace!, state: 'over' as const } };
    expect(statusLine({ ...over, limitHitAt: '2026-11-21T09:00:00.000Z' })).toBe('Limit reached Nov 21 · resets Dec 1');
  });
});
