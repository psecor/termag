import { afterEach, describe, expect, it, vi } from 'vitest';
import { dailyByProvider, monthAverageRate, monthWindow, recentRate, seatPace, seatRate, seatReadingFrom, thinSamples, usagePace, type SeatReading } from './usagePace';
import { clearSeatReadings, lastSeatReading, latestSeatReading, noteSeatReading, SAMPLE_KEEP_MS, seatSamples, setSeatSampleStore, WRITE_EVERY_MS, type SeatSampleStore, type StoredSeatSample } from './seatReadings';

// Mon Nov 23 2026, 20:40 UTC (3:40 PM EST): 22.86 of November's 30 days gone, so even pace is ~76%.
const NOW = new Date('2026-11-23T20:40:00Z');
const seat = (usedUsd: number, extra: Partial<SeatReading> = {}): SeatReading => ({
  usedUsd, limitUsd: 7000, limitReached: false, severity: null, currency: 'USD', at: NOW.toISOString(), ...extra,
});

describe('seatReadingFrom', () => {
  it('reads the plan-usage spend in whole units, each amount at its own exponent', () => {
    expect(seatReadingFrom({ usedMinor: 497000, limitMinor: 700000, exponent: 2, currency: 'USD', severity: 'ok', limitReached: false }, NOW))
      .toEqual({ usedUsd: 4970, limitUsd: 7000, limitReached: false, severity: 'ok', currency: 'USD', at: NOW.toISOString() });
    expect(seatReadingFrom({ usedMinor: 4970, limitMinor: 700000, exponent: 0, limitExponent: 2 }, NOW)?.limitUsd).toBe(7000);
  });
  it('calls it reached at or past the limit, and refuses anything else', () => {
    expect(seatReadingFrom({ usedMinor: 700000, limitMinor: 700000, exponent: 2 }, NOW)?.limitReached).toBe(true);
    for (const bad of [null, 'x', {}, { usedMinor: -1, limitMinor: 10 }, { usedMinor: 1, limitMinor: 0 }, { usedMinor: 1, limitMinor: 2, exponent: 40 }]) {
      expect(seatReadingFrom(bad, NOW)).toBeNull();
    }
  });
});

describe('monthWindow', () => {
  it('is the UTC month, reset on the 1st', () => {
    const m = monthWindow(NOW);
    expect(m.start.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(m.resetAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(m.elapsed).toBeCloseTo(22.861 / 30, 3);
    expect(m.daysLeft).toBeCloseTo(7.139, 2);
    expect(monthWindow(new Date('2026-12-31T23:00:00Z')).resetAt.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('dailyByProvider', () => {
  it('splits Fireworks and Codex from Claude, and sums one day\'s hourly buckets', () => {
    expect(dailyByProvider([
      { t: '2026-11-01T00:00:00Z', usd: { 'claude-opus-5-5': 10, 'accounts/fireworks/models/kimi-k3': 1, auto: 1, 'Codex · bedrock · us.openai.gpt-6.2-sol': 3 } },
      { t: '2026-11-01T05:00:00Z', usd: { 'claude-opus-5-5': 1 } },
      { t: '2026-11-02T00:00:00Z', usd: { 'claude-sonnet-5-5': 4, bogus: Number.NaN } },
    ])).toEqual([
      // Auto's row is termag's price for the models that served it (modelPricing.ts),
      // so it is Fireworks spend like a named Fireworks model.
      { date: '2026-11-01', claudeUsd: 11, fireworksUsd: 2, codexUsd: 3 },
      { date: '2026-11-02', claudeUsd: 4, fireworksUsd: 0, codexUsd: 0 },
    ]);
  });
  it('rates the last 7 days, fewer early in the month', () => {
    const days = Array.from({ length: 10 }, (_, i) => ({ date: `d${i}`, claudeUsd: i < 3 ? 100 : 10, fireworksUsd: 0, codexUsd: 0 }));
    expect(recentRate(days, d => d.claudeUsd)).toBe(10);
    expect(recentRate(days.slice(0, 2), d => d.claudeUsd)).toBe(100);
    expect(recentRate([], d => d.claudeUsd)).toBe(0);
  });
});

describe('seatPace', () => {
  const month = monthWindow(NOW);
  it('is calm under even pace with room to the reset', () => {
    const p = seatPace(seat(4970), month, 150, NOW);
    expect(p.pace).toBeCloseTo(0.93, 2);
    expect(p.evenPct).toBeCloseTo(0.762, 3);
    expect(p.projectedUsd).toBeCloseTo(4970 + 150 * 7.139, 0);
    expect(p.hitsLimitOn).toBeNull();
    expect(p.state).toBe('calm');
  });
  it('warns ahead of pace, at 90% used, or when the projection reaches the limit before the reset', () => {
    expect(seatPace(seat(6000), month, 0, NOW).state).toBe('warning'); // 1.12x
    const fast = seatPace(seat(5000), month, 600, NOW);
    expect(fast.hitsLimitOn).toBe('2026-11-27');
    expect(fast.state).toBe('warning');
    expect(seatPace(seat(6400, { limitUsd: 7000 }), monthWindow(new Date('2026-11-29T00:00:00Z')), 0, new Date('2026-11-29T00:00:00Z')).state).toBe('warning');
  });
  it('has no pace in the month\'s first hours, so a first charge after the reset is not a warning', () => {
    const early = new Date('2026-12-01T00:30:00Z');
    const p = seatPace(seat(12), monthWindow(early), 0, early);
    expect(p.pace).toBeNull();
    expect(p.state).toBe('calm');
    expect(JSON.parse(JSON.stringify(p)).pace).toBeNull();
  });
  it('is over at the limit, with no projection and what it is over by', () => {
    const p = seatPace(seat(7480, { limitReached: true }), month, 200, NOW);
    expect(p).toMatchObject({ state: 'over', projectedUsd: null, overByUsd: 480 });
  });
});

describe('usagePace', () => {
  const daily = [{ date: '2026-11-22', claudeUsd: 100, fireworksUsd: 20, codexUsd: 10 }, { date: '2026-11-23', claudeUsd: 300, fireworksUsd: 0, codexUsd: 30 }];
  it('puts the seat pace on top and the providers beside it, Fireworks and Codex as estimates', () => {
    const u = usagePace({ now: NOW, seat: seat(4970), daily, insights: 'ok' });
    expect(u.month).toEqual({ start: '2026-11-01T00:00:00.000Z', resetAt: '2026-12-01T00:00:00.000Z' });
    expect(u.pace?.state).toBe('calm');
    expect(u.providers?.claude).toMatchObject({ usd: 400, estimate: false });
    expect(u.providers?.fireworks).toMatchObject({ usd: 20, estimate: true });
    expect(u.providers?.codex).toMatchObject({ usd: 40, estimate: true });
    expect(u.providers!.codex.projectedUsd).toBeCloseTo(40 + 20 * monthWindow(NOW).daysLeft, 1);
    // Codex isn't Claude: the seat's rate is Claude's alone.
    expect(u.providers!.claude.projectedUsd).toBeCloseTo(400 + 200 * monthWindow(NOW).daysLeft, 1);
  });
  it('says whether the person is on the Bedrock gateway, the reason a seat may be missing; off when not told', () => {
    expect(usagePace({ now: NOW, seat: null, daily, insights: 'ok', claudeGateway: true }).claudeGateway).toBe(true);
    expect(usagePace({ now: NOW, seat: null, daily, insights: 'ok' }).claudeGateway).toBe(false);
  });
  it('answers with no pace for someone with no seat (a Bedrock box), and no providers without the analytics source', () => {
    expect(usagePace({ now: NOW, seat: null, daily, insights: 'ok' }).pace).toBeNull();
    const u = usagePace({ now: NOW, seat: seat(10), daily: null, insights: 'unconfigured' });
    expect(u.providers).toBeNull();
    expect(u.pace?.state).toBe('calm');
  });
});

describe('a reading from before the reset', () => {
  it('is last month\'s, so this month waits for its first reading rather than showing it as over', () => {
    const u = usagePace({ now: new Date('2026-12-01T09:00:00Z'), seat: seat(7000, { limitReached: true, at: '2026-11-30T22:00:00Z' }), daily: [], insights: 'ok' });
    expect(u.seat).toBeNull();
    expect(u.seatWaiting).toBe(true);
    expect(u.pace).toBeNull();
    expect(usagePace({ now: NOW, seat: seat(10), daily: [], insights: 'ok' }).seatWaiting).toBe(false);
  });
});

describe('seatReadings', () => {
  afterEach(() => clearSeatReadings());
  it('remembers the last plan-usage notice per owner and ignores every other event', () => {
    noteSeatReading('ada', { type: 'assistant', text: 'hi' });
    expect(lastSeatReading('ada')).toBeNull();
    noteSeatReading('ada', { type: 'plan-usage', spend: { usedMinor: 100, limitMinor: 700000, exponent: 2 } }, NOW);
    noteSeatReading('ada', { type: 'plan-usage', spend: { usedMinor: 200, limitMinor: 700000, exponent: 2 } }, NOW);
    noteSeatReading('ada', { type: 'plan-usage', spend: 'garbled' }, NOW);
    expect(lastSeatReading('ada')?.usedUsd).toBe(2);
    expect(lastSeatReading('bob')).toBeNull();
  });
  it('just after the reset, drops last month\'s answer sent again but keeps a fresh one', () => {
    const n = (used: number) => ({ type: 'plan-usage', spend: { usedMinor: used, limitMinor: 700000, exponent: 2 } });
    noteSeatReading('cy', n(690000), new Date('2026-11-30T23:59:30Z'));
    noteSeatReading('cy', n(690000), new Date('2026-12-01T00:00:40Z'));
    expect(lastSeatReading('cy')?.at).toBe('2026-11-30T23:59:30.000Z');
    noteSeatReading('cy', n(300), new Date('2026-12-01T00:01:10Z'));
    expect(lastSeatReading('cy')?.usedUsd).toBe(3);
    // With nothing before it, a reading in the window counts.
    noteSeatReading('dee', n(500), new Date('2026-12-01T00:00:20Z'));
    expect(lastSeatReading('dee')?.usedUsd).toBe(5);
  });
  it('after a fresh reading, still drops another box\'s cached answer from last month', () => {
    const n = (used: number) => ({ type: 'plan-usage', spend: { usedMinor: used, limitMinor: 700000, exponent: 2 } });
    noteSeatReading('eve', n(690000), new Date('2026-11-30T23:59:30Z'));
    noteSeatReading('eve', n(300), new Date('2026-12-01T00:00:30Z')); // fresh, from box A
    noteSeatReading('eve', n(690000), new Date('2026-12-01T00:00:50Z')); // box B's cache
    expect(lastSeatReading('eve')?.usedUsd).toBe(3);
    // Once the window is over, readings count as they come.
    noteSeatReading('eve', n(400), new Date('2026-12-01T00:02:30Z'));
    expect(lastSeatReading('eve')?.usedUsd).toBe(4);
  });
});

describe('seatRate', () => {
  const at = (d: string, used: number) => ({ usedUsd: used, readAt: d });
  it('is the rise over the readings of the last 7 days, over the time between them', () => {
    const samples = [
      at('2026-11-10T20:00:00Z', 1000), at('2026-11-17T08:40:00Z', 3000),
      at('2026-11-20T20:00:00Z', 4000), at('2026-11-23T20:40:00Z', 4700),
    ];
    // Oldest within 7 days of NOW is Nov 17 08:40, 6.5 days before the newest.
    expect(seatRate(samples, NOW)).toBeCloseTo((4700 - 3000) / 6.5, 5);
  });
  it('is null with one reading, a stale newest one, a fall (the reset), or under six hours between them', () => {
    expect(seatRate([at('2026-11-23T10:00:00Z', 10)], NOW)).toBeNull();
    expect(seatRate([at('2026-11-18T10:00:00Z', 10), at('2026-11-20T10:00:00Z', 50)], NOW)).toBeNull();
    expect(seatRate([at('2026-11-22T10:00:00Z', 600), at('2026-11-23T10:00:00Z', 10)], NOW)).toBeNull();
    expect(seatRate([at('2026-11-23T15:00:00Z', 10), at('2026-11-23T20:30:00Z', 50)], NOW)).toBeNull();
    expect(seatRate([at('2026-11-23T14:00:00Z', 10), at('2026-11-23T20:30:00Z', 50)], NOW)).toBeCloseTo(40 / (6.5 / 24), 5);
  });
  it('drives the projection once the readings span six hours, else the seat\'s own month average does, never the analytics source', () => {
    const daily = [{ date: '2026-11-23', claudeUsd: 900, fireworksUsd: 0, codexUsd: 0 }];
    const fromSeat = usagePace({ now: NOW, seat: seat(4970), daily, insights: 'ok', seatSamples: [
      at('2026-10-31T20:00:00Z', 6900), at('2026-11-16T20:40:00Z', 4270), at('2026-11-23T20:40:00Z', 4970),
    ] });
    expect(fromSeat.rateFrom).toBe('seat');
    // Last month's sample is left out of the line and the rate.
    expect(fromSeat.seatSamples.map(d => d.readAt)).toEqual(['2026-11-16T20:40:00Z', NOW.toISOString()]);
    expect(fromSeat.seatSince).toBe('2026-11-16T20:40:00Z');
    expect(fromSeat.pace!.projectedUsd).toBeCloseTo(4970 + 100 * monthWindow(NOW).daysLeft, 0);
    // One reading, nothing stored: the month's average so far, from the seat itself (4970 over 22.86 days).
    const fromAverage = usagePace({ now: NOW, seat: seat(4970), daily, insights: 'ok', seatSamples: [] });
    expect(fromAverage.rateFrom).toBe('month');
    expect(fromAverage.seatSince).toBe(NOW.toISOString());
    const perDay = 4970 / (30 * monthWindow(NOW).elapsed);
    expect(fromAverage.pace!.projectedUsd).toBeCloseTo(4970 + perDay * monthWindow(NOW).daysLeft, 0);
    // The latest reading counts toward the rate even before it is stored.
    const withLatest = usagePace({ now: NOW, seat: seat(4970), daily: null, insights: 'unconfigured', seatSamples: [at('2026-11-23T08:40:00Z', 4370)] });
    expect(withLatest.rateFrom).toBe('seat');
    expect(withLatest.pace!.projectedUsd).toBeCloseTo(4970 + 1200 * monthWindow(NOW).daysLeft, 0);
  });
  it('has no rate in the month\'s first hours, too early to average', () => {
    const early = new Date('2026-12-01T02:00:00Z');
    expect(monthAverageRate(seat(50, { at: early.toISOString() }), monthWindow(early))).toBeNull();
    expect(usagePace({ now: early, seat: seat(50, { at: early.toISOString() }), daily: null, insights: 'unconfigured' }).rateFrom).toBeNull();
  });
});

describe('thinSamples', () => {
  it('keeps the first sample, the last of each hour, and the newest', () => {
    const s = (t: string, v: number) => ({ usedUsd: v, readAt: `2026-11-23T${t}:00.000Z` });
    expect(thinSamples([s('10:00', 1), s('10:05', 2), s('10:55', 3), s('11:00', 4), s('11:10', 5)]).map(x => x.usedUsd)).toEqual([1, 3, 5]);
    expect(thinSamples([s('10:00', 1)]).map(x => x.usedUsd)).toEqual([1]);
    expect(thinSamples([])).toEqual([]);
  });
});

describe('the line and the rate after the reset and from an old reading', () => {
  const at = (d: string, used: number) => ({ usedUsd: used, readAt: d });
  it('drops a reading just after the reset that a later one undercuts (last month\'s total sent again), and keeps mid-month dips', () => {
    const dec1 = new Date('2026-12-01T12:00:00Z');
    const u = usagePace({ now: dec1, seat: seat(40, { at: '2026-12-01T11:55:00.000Z' }), daily: null, insights: 'unconfigured', seatSamples: [
      at('2026-12-01T00:00:30Z', 2), at('2026-12-01T00:01:10Z', 6850), at('2026-12-01T06:00:00Z', 20),
    ] });
    expect(u.seatSamples.map(d => d.usedUsd)).toEqual([2, 20, 40]);
    expect(u.rateFrom).toBe('seat');
    // Two boxes' caches crossing mid-month: both kept.
    const mid = usagePace({ now: NOW, seat: seat(104), daily: null, insights: 'unconfigured', seatSamples: [
      at('2026-11-23T10:00:00Z', 102), at('2026-11-23T10:05:00Z', 100),
    ] });
    expect(mid.seatSamples.map(d => d.usedUsd)).toEqual([102, 100, 104]);
  });
  it('averages the month to when the total was read, so an old reading\'s rate doesn\'t shrink, and projects from now', () => {
    const read = '2026-11-20T00:00:00.000Z';
    const later = usagePace({ now: NOW, seat: seat(3800, { at: read }), daily: null, insights: 'unconfigured' });
    // 3800 over the 19 days to the reading: $200 a day, from now to the reset, as the chart draws it.
    expect(later.rateFrom).toBe('month');
    expect(later.pace!.projectedUsd).toBeCloseTo(3800 + 200 * monthWindow(NOW).daysLeft, 6);
    // Never a limit date in the past.
    const fast = usagePace({ now: NOW, seat: seat(6900, { at: '2026-11-10T00:00:00.000Z' }), daily: null, insights: 'unconfigured' });
    expect(fast.pace!.hitsLimitOn! >= NOW.toISOString().slice(0, 10)).toBe(true);
  });
  it('says when the seat reached its limit, from the first reading at or past it, only if termag saw it cross', () => {
    const over = seat(7100, { limitReached: true });
    const crossed = usagePace({ now: NOW, seat: over, daily: null, insights: 'unconfigured', seatSamples: [
      at('2026-11-20T10:00:00Z', 6800), at('2026-11-21T09:00:00Z', 7010), at('2026-11-22T09:00:00Z', 7050),
    ] });
    expect(crossed.limitHitAt).toBe('2026-11-21T09:00:00Z');
    // Already over at termag's first reading: when it crossed is unknown.
    expect(usagePace({ now: NOW, seat: over, daily: null, insights: 'unconfigured', seatSamples: [at('2026-11-21T09:00:00Z', 7010)] }).limitHitAt).toBeNull();
    expect(usagePace({ now: NOW, seat: seat(10), daily: null, insights: 'unconfigured' }).limitHitAt).toBeNull();
    // Anthropic said the first reading was already capped, below the dollar limit: when it was reached is unknown.
    expect(usagePace({ now: NOW, seat: over, daily: null, insights: 'unconfigured', seatSamples: [
      { usedUsd: 6980, readAt: '2026-11-20T10:00:00Z', limitReached: true }, at('2026-11-22T10:00:00Z', 7010),
    ] }).limitHitAt).toBeNull();
    // A cap at an earlier, lower limit isn't this limit's: after a raise, the date is the first at the new one.
    expect(usagePace({ now: NOW, seat: seat(7100, { limitReached: true, limitUsd: 7000 }), daily: null, insights: 'unconfigured', seatSamples: [
      { usedUsd: 5000, readAt: '2026-11-18T10:00:00Z', limitUsd: 7000 },
      { usedUsd: 5000, readAt: '2026-11-19T10:00:00Z', limitReached: true, limitUsd: 5000 },
      { usedUsd: 7010, readAt: '2026-11-22T10:00:00Z', limitUsd: 7000 },
    ] }).limitHitAt).toBe('2026-11-22T10:00:00Z');
    // Already at it at the first reading, then a dip from another box's cache and back: still no date.
    expect(usagePace({ now: NOW, seat: over, daily: null, insights: 'unconfigured', seatSamples: [
      at('2026-11-20T10:00:00Z', 7010), at('2026-11-21T10:00:00Z', 6990), at('2026-11-22T10:00:00Z', 7050),
    ] }).limitHitAt).toBeNull();
    // A cap lowered under spend already past it: never seen below the new one, so no date.
    expect(usagePace({ now: NOW, seat: seat(7000, { limitReached: true, limitUsd: 6000 }), daily: null, insights: 'unconfigured', seatSamples: [
      { usedUsd: 7000, readAt: '2026-11-20T10:00:00Z', limitUsd: 7000, limitReached: true },
    ] }).limitHitAt).toBeNull();
    // And a capped reading below the dollar limit is where it was reached.
    expect(usagePace({ now: NOW, seat: over, daily: null, insights: 'unconfigured', seatSamples: [
      at('2026-11-19T10:00:00Z', 6500), { usedUsd: 6980, readAt: '2026-11-20T10:00:00Z', limitReached: true },
    ] }).limitHitAt).toBe('2026-11-20T10:00:00Z');
  });
  it('makes no projection without a rate, not a flat one', () => {
    const early = new Date('2026-12-01T02:00:00Z');
    const u = usagePace({ now: early, seat: seat(50, { at: early.toISOString() }), daily: null, insights: 'unconfigured' });
    expect(u.pace!.projectedUsd).toBeNull();
    expect(u.pace!.hitsLimitOn).toBeNull();
  });
});

describe('seat_spend_samples', () => {
  afterEach(() => clearSeatReadings());
  function fakeStore() {
    const rows: Array<StoredSeatSample & { userId: string }> = [];
    const pruned: Array<[string, Date]> = [];
    const store: SeatSampleStore = {
      userIdFor: async u => (u === 'ada' ? 'u-ada' : null),
      addSample: async (userId, sample) => {
        if (!rows.some(r => r.userId === userId && r.readAt.getTime() === sample.readAt.getTime())) rows.push({ userId, ...sample });
      },
      samplesSince: async (userId, since) => rows.filter(r => r.userId === userId && r.readAt >= since).sort((a, b) => a.readAt.getTime() - b.readAt.getTime()),
      prune: async (userId, before) => { pruned.push([userId, before]); },
    };
    return { rows, pruned, store };
  }
  const notice = (usedMinor: number) => ({ type: 'plan-usage', spend: { usedMinor, limitMinor: 700000, exponent: 2 } });

  it('stores a sample at most every 5 minutes, and the newest held back when the window ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      vi.setSystemTime(NOW);
      const { rows, store } = fakeStore();
      setSeatSampleStore(store);
      await noteSeatReading('ada', notice(100), NOW);
      await noteSeatReading('ada', notice(200), new Date(NOW.getTime() + 60_000));
      await noteSeatReading('ada', notice(300), new Date(NOW.getTime() + 120_000));
      expect(rows.map(r => r.usedUsd)).toEqual([1]);
      // The newest held-back reading is written when the window ends.
      await vi.advanceTimersByTimeAsync(WRITE_EVERY_MS);
      expect(rows.map(r => r.usedUsd)).toEqual([1, 3]);
      // Past the window, a reading goes straight through.
      await noteSeatReading('ada', notice(400), new Date(Date.now() + WRITE_EVERY_MS));
      expect(rows.map(r => r.usedUsd)).toEqual([1, 3, 4]);
      expect(lastSeatReading('ada')?.usedUsd).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes a person\'s old samples once a day', async () => {
    const { pruned, store } = fakeStore();
    setSeatSampleStore(store);
    await noteSeatReading('ada', notice(100), NOW);
    await noteSeatReading('ada', notice(200), new Date(NOW.getTime() + WRITE_EVERY_MS));
    expect(pruned).toEqual([['u-ada', new Date(NOW.getTime() - SAMPLE_KEEP_MS)]]);
    await noteSeatReading('ada', notice(300), new Date('2026-11-24T09:00:00Z'));
    expect(pruned).toHaveLength(2);
  });

  it('runs a person\'s writes one after another, so two at once never race', async () => {
    const order: number[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>(r => { release = r; });
    setSeatSampleStore({
      userIdFor: async () => 'u-ada',
      addSample: async (_u, d) => { if (d.usedUsd === 1) await gate; order.push(d.usedUsd); },
      samplesSince: async () => [],
      prune: async () => {},
    });
    const first = noteSeatReading('ada', notice(100), new Date('2026-11-23T10:00:00Z'));
    const second = noteSeatReading('ada', notice(200), new Date('2026-11-23T10:06:00Z'));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual([1, 2]);
  });

  it('after the reset, stores a fresh reading but not last month\'s sent again', async () => {
    const { rows, store } = fakeStore();
    setSeatSampleStore(store);
    await noteSeatReading('ada', notice(690000), new Date('2026-11-30T23:54:30Z'));
    await noteSeatReading('ada', notice(690000), new Date('2026-12-01T00:00:40Z'));
    expect(rows.map(r => r.usedUsd)).toEqual([6900]);
    await noteSeatReading('ada', notice(500), new Date('2026-12-01T00:02:00Z'));
    expect(rows.map(r => r.usedUsd)).toEqual([6900, 5]);
  });

  it('skips an owner with no user, and survives a store that throws', async () => {
    const { rows, store } = fakeStore();
    setSeatSampleStore({ ...store, addSample: async () => { throw new Error('db down'); } });
    await noteSeatReading('ada', notice(100), NOW);
    setSeatSampleStore(store);
    await noteSeatReading('nobody', notice(100), NOW);
    expect(rows).toHaveLength(0);
    // A failed write doesn't hold the next one back.
    await noteSeatReading('ada', notice(150), new Date(NOW.getTime() + 1000));
    expect(rows).toHaveLength(1);
  });

  it('after a restart, the latest reading is the newest stored sample; a newer one in memory wins', async () => {
    const { store } = fakeStore();
    setSeatSampleStore(store);
    await store.addSample('u-ada', { usedUsd: 4100, limitUsd: 7000, limitReached: false, currency: 'USD', readAt: new Date('2026-11-22T23:00:00Z') });
    const stored = await seatSamples('u-ada', new Date('2026-11-01T00:00:00Z'));
    expect(latestSeatReading('ada', stored)).toMatchObject({ usedUsd: 4100, limitUsd: 7000, at: '2026-11-22T23:00:00.000Z' });
    expect(latestSeatReading('ada', [])).toBeNull();
    // Another orchestrator stored a newer one than this process's memory.
    setSeatSampleStore(null);
    await noteSeatReading('ada', notice(400000), new Date('2026-11-22T20:00:00Z'));
    expect(latestSeatReading('ada', stored)?.usedUsd).toBe(4100);
    await noteSeatReading('ada', notice(420000), new Date('2026-11-23T01:00:00Z'));
    expect(latestSeatReading('ada', stored)?.usedUsd).toBe(4200);
  });
});
