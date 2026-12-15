import { describe, expect, it } from 'vitest';
import { CUSTOM_SNOOZE_MAX_MS, SNOOZE_MS, answerOf, isTipId, tipStateView } from './composerTips';

// Composer tips: the PUT body's answer and the stored row's view, pure.
const NOW = new Date('2026-12-08T18:00:00.000Z');
const HOUR = 60 * 60 * 1000;

describe('answerOf', () => {
  it('snoozes for a day, a week or a month (30 days) from now', () => {
    for (const [len, ms] of Object.entries(SNOOZE_MS)) {
      const out = answerOf({ snooze: len }, NOW);
      expect(out).toEqual({ ok: true, answer: { kind: 'snooze', until: new Date(NOW.getTime() + ms) } });
    }
    expect(SNOOZE_MS.month).toBe(30 * 24 * HOUR);
  });

  it('snoozes until a time the person picked, an hour to a year from now', () => {
    const at = new Date(NOW.getTime() + 3 * 24 * HOUR);
    expect(answerOf({ snoozeUntil: at.toISOString() }, NOW)).toEqual({ ok: true, answer: { kind: 'snooze', until: at } });
    expect(answerOf({ snoozeUntil: new Date(NOW.getTime() + HOUR).toISOString() }, NOW).ok).toBe(true);
    for (const t of [NOW.getTime() - HOUR, NOW.getTime() + 30 * 60 * 1000, NOW.getTime() + CUSTOM_SNOOZE_MAX_MS + 1]) {
      expect(answerOf({ snoozeUntil: new Date(t).toISOString() }, NOW).ok).toBe(false);
    }
    expect(answerOf({ snoozeUntil: 'next tuesday' }, NOW).ok).toBe(false);
    expect(answerOf({ snoozeUntil: 12 }, NOW).ok).toBe(false);
  });

  it('dismisses for good', () => {
    expect(answerOf({ dismiss: true }, NOW)).toEqual({ ok: true, answer: { kind: 'dismiss', until: null } });
    expect(answerOf({ dismiss: false }, NOW).ok).toBe(false);
  });

  it('takes exactly one answer, and only a known snooze length', () => {
    for (const bad of [{}, null, 'dismiss', { snooze: 'day', dismiss: true }, { snooze: 'year' }, { snooze: 'toString' }, { snooze: 1 }, { nap: true }]) {
      expect(answerOf(bad, NOW).ok).toBe(false);
    }
  });
});

describe('isTipId', () => {
  it('takes a registry id and nothing else', () => {
    expect(isTipId('idle-compaction')).toBe(true);
    for (const bad of ['', 'Idle', '-x', 'a b', 'a/b', '../x', 'x'.repeat(65), 7, null]) expect(isTipId(bad)).toBe(false);
  });
});

describe('tipStateView', () => {
  it('says a snooze with its end, a dismiss without one, and no answer as null', () => {
    const shownAt = new Date('2026-12-07T10:00:00.000Z');
    const until = new Date('2026-12-15T10:00:00.000Z');
    expect(tipStateView({ tipId: 't', shownAt, kind: 'snooze', until })).toEqual({ tipId: 't', shownAt: shownAt.toISOString(), kind: 'snooze', until: until.toISOString() });
    expect(tipStateView({ tipId: 't', shownAt, kind: 'dismiss', until })).toEqual({ tipId: 't', shownAt: shownAt.toISOString(), kind: 'dismiss', until: null });
    expect(tipStateView({ tipId: 't', shownAt: null, kind: 'other', until: null })).toEqual({ tipId: 't', shownAt: null, kind: null, until: null });
  });
});
