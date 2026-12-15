import { describe, expect, it } from 'vitest';
import { skipReasonLabel, admitRun, type AdmitInput } from './admit';
import { DEFAULT_AUTOMATION_LIMITS } from './limits';

const ok: AdmitInput = {
  pausedReason: null, flagOn: true, previousLive: false, dailyMinutesUsed: 0,
  boxWake: 'wait', boxConnected: true, runnerCapable: true, wakeBox: false, limits: DEFAULT_AUTOMATION_LIMITS,
};

describe('admitRun', () => {
  it("never starts a process step's run whose attempt has ended, whatever else holds", () => {
    expect(admitRun({ ...ok, stepOver: true })).toEqual({ kind: 'skip', reason: 'step_over' });
    expect(admitRun({ ...ok, stepOver: false })).toEqual({ kind: 'start' });
  });

  it('starts when everything is in order', () => {
    expect(admitRun(ok)).toEqual({ kind: 'start' });
  });

  it('skips in the order the reasons are known', () => {
    expect(admitRun({ ...ok, pausedReason: 'box_gone', flagOn: false })).toEqual({ kind: 'skip', reason: 'paused' });
    expect(admitRun({ ...ok, flagOn: false, previousLive: true })).toEqual({ kind: 'skip', reason: 'flag_off' });
    expect(admitRun({ ...ok, previousLive: true })).toEqual({ kind: 'skip', reason: 'previous_running' });
    expect(admitRun({ ...ok, dailyMinutesUsed: 480 })).toEqual({ kind: 'skip', reason: 'budget' });
    expect(admitRun({ ...ok, boxWake: 'gone', boxConnected: false })).toEqual({ kind: 'skip', reason: 'box_gone' });
  });

  it('waits as pending while a webhook run is live, after the previous-run skip and before budget', () => {
    expect(admitRun({ ...ok, webhookRunLive: true })).toEqual({ kind: 'pending', wake: false });
    expect(admitRun({ ...ok, webhookRunLive: true, previousLive: true })).toEqual({ kind: 'skip', reason: 'previous_running' });
    expect(admitRun({ ...ok, webhookRunLive: true, pausedReason: 'box_gone' })).toEqual({ kind: 'skip', reason: 'paused' });
  });

  it('waits for a box that is coming up, and wakes a parked one only when asked', () => {
    expect(admitRun({ ...ok, boxConnected: false, boxWake: 'wait' })).toEqual({ kind: 'pending', wake: false });
    expect(admitRun({ ...ok, boxConnected: false, boxWake: 'start' })).toEqual({ kind: 'skip', reason: 'box_unavailable' });
    expect(admitRun({ ...ok, boxConnected: false, boxWake: 'start', wakeBox: true })).toEqual({ kind: 'pending', wake: true });
  });

  it("waits as pending for a checkout that's still being set up, on a box that's up", () => {
    expect(admitRun({ ...ok, setupReady: false })).toEqual({ kind: 'pending', wake: false });
    expect(admitRun({ ...ok, setupReady: true })).toEqual({ kind: 'start' });
    // The box still comes first: a parked box with a pending checkout is woken (wakeBox) or skipped as before.
    expect(admitRun({ ...ok, setupReady: false, boxConnected: false, boxWake: 'start', wakeBox: true })).toEqual({ kind: 'pending', wake: true });
  });

  describe("a process step's run (concurrency)", () => {
    const slots = { liveRuns: 0, maxConcurrentRuns: 2, boxLiveRuns: 0, maxRunsPerBox: 3 };
    it('starts while its automation and its box have a slot', () => {
      expect(admitRun({ ...ok, concurrency: slots })).toEqual({ kind: 'start' });
      expect(admitRun({ ...ok, concurrency: { ...slots, liveRuns: 1, boxLiveRuns: 2 } })).toEqual({ kind: 'start' });
    });
    it("waits as pending, never skips, when the automation's runs are at maxConcurrentRuns", () => {
      expect(admitRun({ ...ok, concurrency: { ...slots, liveRuns: 2 } })).toEqual({ kind: 'pending', wake: false });
      // previousLive is not what holds a process run: its slots are.
      expect(admitRun({ ...ok, previousLive: true, concurrency: slots })).toEqual({ kind: 'start' });
    });
    it('waits as pending when the box is at its per-box cap', () => {
      expect(admitRun({ ...ok, concurrency: { ...slots, boxLiveRuns: 3 } })).toEqual({ kind: 'pending', wake: false });
    });
    it('still skips for the reasons a slot would not change', () => {
      expect(admitRun({ ...ok, flagOn: false, concurrency: { ...slots, liveRuns: 2 } })).toEqual({ kind: 'skip', reason: 'flag_off' });
      expect(admitRun({ ...ok, boxWake: 'gone', boxConnected: false, concurrency: slots })).toEqual({ kind: 'skip', reason: 'box_gone' });
      expect(admitRun({ ...ok, dailyMinutesUsed: 480, concurrency: slots })).toEqual({ kind: 'skip', reason: 'budget' });
      // A full slot is no reason to wait on a box that is gone.
      expect(admitRun({ ...ok, boxWake: 'gone', boxConnected: false, concurrency: { ...slots, liveRuns: 2 } })).toEqual({ kind: 'skip', reason: 'box_gone' });
    });
    it('leaves every other automation as it was: no concurrency, the previous run skips', () => {
      expect(admitRun({ ...ok, previousLive: true })).toEqual({ kind: 'skip', reason: 'previous_running' });
    });
  });

  it('refuses a connected box whose runner cannot run the tier', () => {
    expect(admitRun({ ...ok, runnerCapable: false })).toEqual({ kind: 'skip', reason: 'runner_outdated' });
  });
});

it('labels a historical box quota skip', () => {
  expect(skipReasonLabel('box_concurrent')).toBe('the box was already running its share of automations');
});
