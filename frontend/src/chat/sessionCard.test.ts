// The words on a session's sidebar card (chat/sessionCard.ts).
import { describe, expect, it } from 'vitest';
import { boxParked, boxTip, chipAge, chipKind, chipSince, chipTip, modelPlace, prPill, projectTip, shortAge } from './sessionCard';

const NOW = Date.parse('2026-11-13T20:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('the status chip', () => {
  it('colours Needs you one way whatever it waits on, and a failed turn red', () => {
    expect(chipKind('approval')).toBe('needs');
    expect(chipKind('unread')).toBe('needs');
    expect(chipKind('error')).toBe('error');
    expect(chipKind('working')).toBe('working');
    expect(chipKind('done')).toBe('done');
    expect(chipKind('off')).toBe('off');
  });

  it('says the time in its status in one unit', () => {
    // Under a minute is 1m.
    expect(shortAge(0)).toBe('1m');
    expect(shortAge(20_000)).toBe('1m');
    expect(shortAge(59_999)).toBe('1m');
    expect(shortAge(60_000)).toBe('1m');
    expect(shortAge(8 * MIN + 59_000)).toBe('8m');
    expect(shortAge(3 * HOUR + 40 * MIN)).toBe('3h');
    expect(shortAge(2 * DAY + 5 * HOUR)).toBe('2d');
    expect(chipAge(ago(14 * MIN), NOW)).toBe('14m');
    expect(chipAge(null, NOW)).toBeNull();
    expect(chipAge('not a date', NOW)).toBeNull();
    // A clock a little ahead of the server's never reads negative.
    expect(chipAge(new Date(NOW + 5000).toISOString(), NOW)).toBe('1m');
  });

  it('means one thing per mark, in words', () => {
    expect(chipTip({ kind: 'working', unseen: false }, '7m')).toBe('Working for 7m');
    expect(chipTip({ kind: 'approval', unseen: false, text: 'Needs you · approval' }, '8m')).toBe('Needs you · approval, waiting 8m');
    // A finished review is Needs you too (chat/rowState.ts), and says so, not that it asked something.
    expect(chipTip({ kind: 'unread', unseen: false, text: 'Needs you · review #12 ready' }, '22m')).toBe('Needs you · review #12 ready, waiting 22m');
    expect(chipTip({ kind: 'unread', unseen: false }, '8m')).toBe('Needs you, waiting 8m');
    expect(chipTip({ kind: 'error', unseen: false, text: 'Needs you · failed' }, '2d')).toBe('Needs you · failed, 2d ago');
    expect(chipTip({ kind: 'done', unseen: false }, '35m')).toBe('Idle for 35m: it finished its turn');
    expect(chipTip({ kind: 'done', unseen: true }, '18m')).toBe("Idle for 18m, and you haven't looked yet");
    expect(chipTip({ kind: 'off', unseen: false }, '2d')).toBe('Not running for 2d: opening it starts it again');
    expect(chipTip({ kind: 'off', unseen: false }, '2d', true)).toBe('Not running for 2d: its box is parked, and opening it wakes the box');
    // Unseen is a dot, not a state: a stop you haven't looked at keeps its words and says so.
    expect(chipTip({ kind: 'off', unseen: true }, '5m')).toBe("Not running for 5m, and you haven't looked yet: opening it starts it again");
    expect(chipTip({ kind: 'working', unseen: false }, null)).toBe('Working');
  });
});

describe('the box icon', () => {
  it('says which box, whether it is up, its size and how long', () => {
    expect(boxTip({ name: 'termag-18', status: 'ready', instanceType: 'm7i.2xlarge', lastConnectedAt: ago(6 * HOUR) }, 'termag-18', NOW))
      .toBe('termag-18\nRunning · m7i.2xlarge\nup 6h');
  });

  it('says a parked box wakes when a session opens', () => {
    const box = { name: 'review-box', status: 'stopped' as const, instanceType: 'm7i.xlarge' };
    expect(boxParked(box)).toBe(true);
    expect(boxParked({ status: 'hibernated' })).toBe(true);
    expect(boxParked({ status: 'ready' })).toBe(false);
    expect(boxTip(box, 'review-box', NOW)).toBe('review-box\nParked · m7i.xlarge\nOpening a session here wakes it');
  });

  it("is only the label for a box that isn't the person's own", () => {
    expect(boxTip(undefined, "Ada's box", NOW)).toBe("Ada's box");
  });
});

describe('the project icon', () => {
  it('names the project, its repositories, its sessions and PRs, and the model', () => {
    expect(projectTip({ name: 'termag + desktop', repos: ['example-org/termag', 'example-org/termag-desktop'], sessions: 3, prs: 1, model: 'Claude' }))
      .toBe('termag + desktop\nexample-org/termag\nexample-org/termag-desktop\n3 sessions · 1 PR\nModel: Claude');
    expect(projectTip({ name: 'Scratch', repos: [], sessions: 1, prs: 0, model: 'Kimi' }))
      .toBe('Scratch\nNo repository\n1 session · 0 PRs\nModel: Kimi');
  });
});

it('shows a PR as its number', () => {
  expect(prPill('example-org/termag#1802')).toBe('#1802');
  expect(prPill(null)).toBeNull();
});

describe("where a card shows its model", () => {
  it("is the card's icon under its own project's head, in either density: the project's icon would repeat the head's", () => {
    expect(modelPlace(true, false)).toBe('icon');
    expect(modelPlace(true, true)).toBe('icon');
  });

  it("is a word (Standard) or a tooltip line (Compact) under its own project when the session has its own icon", () => {
    expect(modelPlace(true, true, true)).toBe('line');
    expect(modelPlace(true, false, true)).toBe('tooltip');
    expect(modelPlace(true, true, false)).toBe('icon');
  });

  it("is a word in Standard's second line where projects mix, and only the project icon's tooltip in Compact", () => {
    expect(modelPlace(false, true)).toBe('line');
    expect(modelPlace(false, false)).toBe('tooltip');
  });
});

describe("the chip's time", () => {
  const row = (over: Partial<Parameters<typeof chipSince>[0]> = {}) => ({
    status: 'not_running' as const, ring: null, review: null, updatedAt: ago(MIN), statusSince: null, ...over,
  });

  it("is never its project's: a session with no status of its own has no time to show", () => {
    // buildRows gives such a row its project's lastActiveAt; the chip read "Not running for 1m".
    expect(chipSince(row(), { ownStatus: false, reviewLed: false })).toBeNull();
    expect(chipSince(row({ statusSince: ago(3 * DAY) }), { ownStatus: false, reviewLed: false })).toBeNull();
  });

  it('counts from when the session entered its status, then from its last status write', () => {
    expect(chipSince(row({ status: 'idle', statusSince: ago(2 * HOUR), updatedAt: ago(MIN) }), { ownStatus: true, reviewLed: false })).toBe(ago(2 * HOUR));
    expect(chipSince(row({ status: 'idle', updatedAt: ago(5 * MIN) }), { ownStatus: true, reviewLed: false })).toBe(ago(5 * MIN));
  });

  // the open card reads the review's state too (chat/rowState.ts reviewLed), so it counts the review's time, as
  // it does when the session isn't open: opening or leaving it moves neither the section nor the clock.
  it('counts a row its review leads from its review, open or not', () => {
    const review = { state: 'done', at: ago(20 * MIN), doneAt: ago(9 * MIN) } as never;
    const led = row({ status: 'idle', ring: 'done', review, statusSince: ago(4 * HOUR) });
    expect(chipSince(led, { ownStatus: true, reviewLed: true })).toBe(ago(9 * MIN));
    // A review that's still reading counts from when it started, while the agent beside it rests.
    const reading = row({ status: 'idle', ring: 'reviewing', review: { state: 'reviewing', at: ago(3 * MIN), doneAt: null } as never, statusSince: ago(4 * HOUR) });
    expect(chipSince(reading, { ownStatus: true, reviewLed: true })).toBe(ago(3 * MIN));
    // Devin, #2015: the open chat's error or approval beside that review is the session's own state, so it counts from
    // the session's time, not the review's.
    expect(chipSince(led, { ownStatus: true, reviewLed: false })).toBe(ago(4 * HOUR));
  });

  // Devin Review: a session idle for days read "Not running for 2d" a minute after its box parked.
  it('counts Not running for a box that is down from when the box went down, and shows none when that is unknown', () => {
    const idle = row({ status: 'idle', statusSince: ago(2 * DAY) });
    expect(chipSince(idle, { ownStatus: true, reviewLed: false, boxDown: { downSince: ago(MIN), hibernatedAt: null } })).toBe(ago(MIN));
    expect(chipSince(idle, { ownStatus: true, reviewLed: false, boxDown: { downSince: null, hibernatedAt: ago(HOUR) } })).toBe(ago(HOUR));
    expect(chipSince(idle, { ownStatus: true, reviewLed: false, boxDown: { downSince: null, hibernatedAt: null } })).toBeNull();
    // Not given (the box is up, or the session waits on you): its own status's time, as before.
    expect(chipSince(idle, { ownStatus: true, reviewLed: false, boxDown: null })).toBe(ago(2 * DAY));
  });
});
