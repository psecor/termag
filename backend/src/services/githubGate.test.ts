import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GithubApiError } from './githubCredential';
import {
  DEFAULT_PAUSE_MS, GithubGate, GithubLoadTally, GithubPausedError, GithubRateLimitError, LimitAbortedError, rateLimitPause,
} from './githubGate';

const h = (o: Record<string, string> = {}) => new Headers(o);

describe('rateLimitPause', () => {
  it('a 429 is always a limit: its retry-after, or the default pause', () => {
    expect(rateLimitPause(429, h())).toBe(DEFAULT_PAUSE_MS);
    expect(rateLimitPause(429, h({ 'retry-after': '30' }))).toBe(30_000);
  });
  it('a 403 is a limit only when GitHub says so', () => {
    expect(rateLimitPause(403, h({ 'x-ratelimit-remaining': '0' }))).toBe(DEFAULT_PAUSE_MS);
    expect(rateLimitPause(403, h({ 'retry-after': '5', 'x-ratelimit-remaining': '4000' }))).toBe(5_000);
    expect(rateLimitPause(403, h(), '{"message":"You have exceeded a secondary rate limit."}')).toBe(DEFAULT_PAUSE_MS);
    // No access, or SSO: a permission answer, never a pause.
    expect(rateLimitPause(403, h({ 'x-ratelimit-remaining': '4999' }), '{"message":"Resource not accessible by integration"}')).toBeNull();
    expect(rateLimitPause(403, h())).toBeNull();
  });
  it('is nothing for any other status, and bounds a strange retry-after', () => {
    for (const status of [200, 401, 404, 422, 502]) expect(rateLimitPause(status, h({ 'retry-after': '9' }))).toBeNull();
    expect(rateLimitPause(429, h({ 'retry-after': '0' }))).toBe(1_000);
    expect(rateLimitPause(429, h({ 'retry-after': '999999' }))).toBe(60 * 60_000);
    expect(rateLimitPause(429, h({ 'retry-after': 'soon' }))).toBe(DEFAULT_PAUSE_MS);
  });
});

describe('GithubGate', () => {
  describe('pacing', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('starts at most perSecond calls a second', async () => {
      const gate = new GithubGate(10, 6);
      const started: number[] = [];
      const t0 = Date.now();
      const all = Promise.all(Array.from({ length: 25 }, () => gate.run(async () => { started.push(Date.now() - t0); })));
      await vi.advanceTimersByTimeAsync(999);
      expect(started).toHaveLength(10);
      await vi.advanceTimersByTimeAsync(2_000);
      await all;
      expect(started).toHaveLength(25);
      for (let i = 1; i < started.length; i++) expect(started[i] - started[i - 1]).toBeGreaterThanOrEqual(100);
    });

    it('pauses on a rate limit, drops the queue, refuses until the pause ends, then resumes', async () => {
      const gate = new GithubGate(10, 6);
      let calls = 0;
      const call = () => gate.run(async () => {
        calls++;
        if (calls === 3) throw new GithubRateLimitError(403, 30_000);
        return calls;
      });
      const queued = Array.from({ length: 10 }, call);
      const settled = Promise.allSettled(queued);
      await vi.advanceTimersByTimeAsync(1_000);
      const got = await settled;
      expect(calls).toBe(3);
      expect(got.slice(0, 2).map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect((got[2] as PromiseRejectedResult).reason).toBeInstanceOf(GithubRateLimitError);
      expect(got.slice(3).every(r => r.status === 'rejected' && r.reason instanceof GithubPausedError)).toBe(true);
      expect(gate.pausedUntil()).toBeGreaterThan(Date.now());
      await expect(call()).rejects.toBeInstanceOf(GithubPausedError);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(gate.pausedUntil()).toBe(0);
      await expect(call()).resolves.toBe(4);
    });

    it('a 403 that is not a limit pauses nothing', async () => {
      const gate = new GithubGate(10, 6);
      let calls = 0;
      const all = Promise.allSettled(Array.from({ length: 5 }, () => gate.run(async () => {
        calls++;
        throw new GithubApiError('GitHub refused (403)', 403);
      })));
      await vi.advanceTimersByTimeAsync(1_000);
      await all;
      expect(calls).toBe(5);
      expect(gate.pausedUntil()).toBe(0);
    });
  });

  // The limiter's own guarantees, as routes/prs.ts limit had them.
  it('runs at most `concurrency` at once and still runs them all', async () => {
    const gate = new GithubGate(Infinity, 2);
    let active = 0; let peak = 0;
    const task = () => gate.run(async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; return 1; });
    const got = await Promise.all(Array.from({ length: 7 }, task));
    expect(got).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(peak).toBe(2);
  });
  it('never starts a queued call once its signal aborts', async () => {
    const abort = new AbortController();
    const gate = new GithubGate(Infinity, 1);
    let release!: () => void;
    const started: number[] = [];
    const first = gate.run(() => { started.push(1); return new Promise<number>(r => { release = () => r(1); }); }, abort.signal);
    const queued = gate.run(async () => { started.push(2); return 2; }, abort.signal);
    queued.catch(() => {});
    const other = gate.run(async () => { started.push(3); return 3; });
    abort.abort();
    release();
    expect(await first).toBe(1);
    await expect(queued).rejects.toBeInstanceOf(LimitAbortedError);
    await expect(gate.run(async () => 4, abort.signal)).rejects.toBeInstanceOf(LimitAbortedError);
    // A call with another signal (or none) still runs.
    expect(await other).toBe(3);
    expect(started).toEqual([1, 3]);
  });
  it('drops a long queue on abort without one rejection starting the next', async () => {
    const abort = new AbortController();
    const gate = new GithubGate(Infinity, 1);
    let release!: () => void;
    const first = gate.run(() => new Promise<number>(r => { release = () => r(1); }), abort.signal);
    const queued = Promise.allSettled(Array.from({ length: 50_000 }, () => gate.run(async () => 2, abort.signal)));
    abort.abort();
    release();
    expect(await first).toBe(1);
    const settled = await queued;
    expect(settled.every(s => s.status === 'rejected' && s.reason instanceof LimitAbortedError)).toBe(true);
  });
});

describe('GithubLoadTally', () => {
  it('counts what GitHub refused and logs one line, after what it holds', async () => {
    const tally = new GithubLoadTally();
    expect(tally.note(new GithubRateLimitError(403, 1_000))).toBe(true);
    expect(tally.note(new GithubPausedError(0))).toBe(true);
    expect(tally.note(new GithubPausedError(0))).toBe(true);
    expect(tally.note(new GithubApiError('GitHub refused (403)', 403))).toBe(true);
    expect(tally.note(new GithubApiError('boom', 502))).toBe(false);
    expect(tally.note(new Error('x'))).toBe(false);
    let release!: () => void;
    tally.hold(new Promise<void>(r => { release = r; }));
    const lines: string[] = [];
    const done = tally.finish(l => lines.push(l));
    await new Promise(r => setTimeout(r, 1));
    expect(lines).toEqual([]);
    release();
    await done;
    expect(lines).toEqual(['[PRS] GitHub release-status lookups: 1 rate-limited (403), token paused, 2 skipped while paused, 1 refused (403, not a rate limit)']);
  });
  it('logs nothing when GitHub refused nothing', async () => {
    const lines: string[] = [];
    await new GithubLoadTally().finish(l => lines.push(l));
    expect(lines).toEqual([]);
  });
});
