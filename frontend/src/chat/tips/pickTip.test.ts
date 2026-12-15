import { describe, expect, it } from 'vitest';
import type { TipState } from '../../services/api';
import { DAY_MS, pickTip, snoozeUntilDay } from './pickTip';
import type { Tip, TipContext, TipMoment } from './types';

// Composer tips: which tip shows.
const NOW = Date.parse('2026-12-08T18:00:00.000Z');
const ctx = (over: Partial<{ running: boolean; role: string }> = {}) => ({
  user: {}, project: { role: over.role ?? 'owner' }, chat: { running: over.running ?? false }, trust: null, claudeCode: true, now: NOW,
}) as unknown as TipContext;
const tip = (id: string, priority: number, at: number | null = NOW - 1000): Tip<TipMoment> => ({
  id, priority, when: () => (at == null ? null : { at }),
  copy: () => ({ title: id, body: id, action: 'Do it' }), act: async () => {}, undo: async () => {},
  done: { title: 'Done', body: '', settings: { label: 'Settings › Chat', href: '/settings#chat' } },
});
const iso = (t: number) => new Date(t).toISOString();
const st = (tipId: string, s: Partial<TipState>): TipState => ({ tipId, shownAt: null, kind: null, until: null, ...s });

describe('pickTip', () => {
  it('shows the highest priority tip that applies', () => {
    const out = pickTip({ tips: [tip('low', 10), tip('high', 50), tip('none', 99, null)], ctx: ctx(), states: [], blocked: false });
    expect(out?.tip.id).toBe('high');
  });

  it('shows nothing before the states are read, while blocked, while a turn runs, or in a chat the person does not own', () => {
    const tips = [tip('a', 1)];
    expect(pickTip({ tips, ctx: ctx(), states: null, blocked: false })).toBeNull();
    expect(pickTip({ tips, ctx: ctx(), states: [], blocked: true })).toBeNull();
    expect(pickTip({ tips, ctx: ctx({ running: true }), states: [], blocked: false })).toBeNull();
    expect(pickTip({ tips, ctx: ctx({ role: 'collaborator' }), states: [], blocked: false })).toBeNull();
  });

  it('skips a dismissed tip for good, and goes to the next', () => {
    const out = pickTip({ tips: [tip('a', 50), tip('b', 10)], ctx: ctx(), states: [st('a', { kind: 'dismiss', shownAt: iso(NOW - 9 * DAY_MS) })], blocked: false });
    expect(out?.tip.id).toBe('b');
  });

  it('skips a snoozed tip until the snooze ends, then only for something that happened after it', () => {
    const snoozed = (until: number) => [st('a', { kind: 'snooze', until: iso(until), shownAt: iso(NOW - 9 * DAY_MS) })];
    expect(pickTip({ tips: [tip('a', 1)], ctx: ctx(), states: snoozed(NOW + 1000), blocked: false })).toBeNull();
    // Ended an hour ago, but what it's about happened two hours ago: still waits.
    expect(pickTip({ tips: [tip('a', 1, NOW - 2 * 3600e3)], ctx: ctx(), states: snoozed(NOW - 3600e3), blocked: false })).toBeNull();
    expect(pickTip({ tips: [tip('a', 1, NOW - 60e3)], ctx: ctx(), states: snoozed(NOW - 3600e3), blocked: false })?.tip.id).toBe('a');
  });

  it('first-shows at most one tip a day, and keeps showing one already shown', () => {
    const tips = [tip('new', 50), tip('old', 10)];
    const today = [st('old', { shownAt: iso(NOW - 3600e3) })];
    expect(pickTip({ tips, ctx: ctx(), states: today, blocked: false })?.tip.id).toBe('old');
    const yesterday = [st('old', { shownAt: iso(NOW - DAY_MS - 1) })];
    expect(pickTip({ tips, ctx: ctx(), states: yesterday, blocked: false })?.tip.id).toBe('new');
    const both = [st('old', { shownAt: iso(NOW - 3600e3) }), st('new', { shownAt: iso(NOW - 3000e3) })];
    expect(pickTip({ tips, ctx: ctx(), states: both, blocked: false })?.tip.id).toBe('new');
  });

  it("treats a tip whose when throws as not applying", () => {
    const bad = { ...tip('bad', 99), when: () => { throw new Error('x'); } };
    expect(pickTip({ tips: [bad, tip('ok', 1)], ctx: ctx(), states: [], blocked: false })?.tip.id).toBe('ok');
  });
});

describe('snoozeUntilDay', () => {
  it('is 9 in the morning, local time, on the picked day', () => {
    const d = snoozeUntilDay(2026, 12, 25);
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2026, 12, 25, 9, 0]);
  });
});
