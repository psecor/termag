/**
 * One gate per GitHub token for the PR pipeline's release-status lookups
 * (routes/prs.ts termagDeploys and mergedReleases, which call
 * prPipelineGithub.ts commitContains and resolveCommit). Every load and every
 * user of the same token shares it, so together they:
 *
 *   - start at most PACE_PER_SECOND requests a second and CONCURRENCY at once.
 *     GitHub's secondary rate limit allows 900 REST points a minute, and a GET
 *     costs one: 10 a second is 600 a minute, which leaves room for the same
 *     identity's other calls (its boxes' `gh` and git, the PR searches).
 *   - pause on a rate limit. A lookup that gets GithubRateLimitError (a 429, or
 *     a 403 that is a limit, see rateLimitPause) pauses the token until
 *     GitHub's retry-after, or for DEFAULT_PAUSE_MS. Every queued lookup is
 *     dropped at once, and every lookup asked for until the pause ends is
 *     refused, both with GithubPausedError: unknown this time, never cached.
 *     A 403 that is not a limit (no access, SSO) pauses nothing.
 *
 * On 2026-11-19 one user's cold load made about 2,640 compares at about 900 a
 * minute. GitHub began answering 403 partway through, and the 1,066 lookups
 * still queued then got a 403 each in ten seconds (
 * "GitHub's rate limits").
 */
import { createHash } from 'node:crypto';
import { GithubApiError } from './githubCredential';

export const PACE_PER_SECOND = 10;
export const CONCURRENCY = 6;
/** How long a rate limit pauses a token when GitHub sends no retry-after. */
export const DEFAULT_PAUSE_MS = 60_000;
/** The longest pause a retry-after may ask for, so a bad header cannot stop a token for good. */
const MAX_PAUSE_MS = 60 * 60_000;

/** GitHub answered a rate limit: the token pauses for `pauseMs`. */
export class GithubRateLimitError extends GithubApiError {
  constructor(status: number, readonly pauseMs: number) {
    super(`GitHub rate limit (${status})`, status);
    this.name = 'GithubRateLimitError';
  }
}

/** Not asked: the token is paused after a rate limit. */
export class GithubPausedError extends Error {
  constructor(readonly until: number) {
    super('GitHub lookups paused after a rate limit');
    this.name = 'GithubPausedError';
  }
}

/** Why a gated call never ran: its signal aborted first. */
export class LimitAbortedError extends Error {
  constructor() { super('aborted'); this.name = 'LimitAbortedError'; }
}

const SECONDARY = /secondary rate limit|rate limit exceeded|abuse detection/i;

/**
 * How long to pause for a response, or null when it is not a rate limit. A 429
 * is always one. A 403 is one when GitHub says so: `x-ratelimit-remaining: 0`
 * (the primary limit), a `retry-after` (the secondary limit), or a body whose
 * message says rate limit. Any other 403 is a permission answer.
 */
export function rateLimitPause(status: number, headers: Pick<Headers, 'get'>, body = ''): number | null {
  if (status !== 403 && status !== 429) return null;
  const retryAfter = Number(headers.get('retry-after'));
  const hasRetryAfter = headers.get('retry-after') !== null && Number.isFinite(retryAfter) && retryAfter >= 0;
  const exhausted = headers.get('x-ratelimit-remaining') === '0';
  if (status === 403 && !hasRetryAfter && !exhausted && !SECONDARY.test(body)) return null;
  return hasRetryAfter ? Math.min(Math.max(retryAfter * 1000, 1000), MAX_PAUSE_MS) : DEFAULT_PAUSE_MS;
}

interface Waiting {
  start: () => void;
  reject: (err: unknown) => void;
  /** Started, aborted or dropped: left in the queue for pump to skip (a splice per abort would be quadratic). */
  done: boolean;
  signal?: AbortSignal;
}

export interface GateClock {
  now: () => number;
  /** Calls `fn` after `ms`; returns a canceller. */
  later: (fn: () => void, ms: number) => () => void;
}

const realClock: GateClock = {
  now: () => Date.now(),
  later: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); },
};

export class GithubGate {
  private active = 0;
  private queue: Waiting[] = [];
  /** The queue's first live index: shifting a long queue one entry at a time would be quadratic. */
  private head = 0;
  private nextStart = 0;
  private timer: (() => void) | null = null;
  private pausedTill = 0;
  /** Signals this gate listens to: one listener per signal, not per call, so aborting a long queue is one pass. */
  private watched = new WeakSet<AbortSignal>();
  /** Lookups that ran or waited here, for dropping an idle gate. */
  lastUsed: number;

  constructor(
    private readonly perSecond = PACE_PER_SECOND,
    private readonly concurrency = CONCURRENCY,
    private readonly clock: GateClock = realClock,
  ) {
    this.lastUsed = clock.now();
  }

  /** When the pause ends, or 0 when the token is not paused. */
  pausedUntil(): number {
    return this.pausedTill > this.clock.now() ? this.pausedTill : 0;
  }

  /** Pause for `ms`: every queued lookup is dropped, and new ones are refused until then. */
  pause(ms: number): void {
    this.pausedTill = Math.max(this.pausedTill, this.clock.now() + ms);
    const err = new GithubPausedError(this.pausedTill);
    const queued = this.queue.slice(this.head);
    this.queue = [];
    this.head = 0;
    for (const w of queued) if (!w.done) this.drop(w, err);
    this.timer?.(); this.timer = null;
  }

  /**
   * Runs `fn` when the pace allows it. Rejects with GithubPausedError while
   * paused, and with LimitAbortedError when `signal` aborts before it starts.
   * A GithubRateLimitError from `fn` pauses the token, then rejects as is.
   */
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.lastUsed = this.clock.now();
    if (signal?.aborted) return Promise.reject(new LimitAbortedError());
    const until = this.pausedUntil();
    if (until) return Promise.reject(new GithubPausedError(until));
    return new Promise<T>((resolve, reject) => {
      const w: Waiting = {
        reject,
        done: false,
        signal,
        start: () => {
          this.active++;
          let p: Promise<T>;
          try { p = fn(); } catch (err) { p = Promise.reject(err); }
          p.then(resolve, (err: unknown) => {
            if (err instanceof GithubRateLimitError) this.pause(err.pauseMs);
            reject(err);
          }).finally(() => { this.active--; this.lastUsed = this.clock.now(); this.pump(); });
        },
      };
      if (signal && !this.watched.has(signal)) {
        this.watched.add(signal);
        signal.addEventListener('abort', () => this.abortQueued(signal), { once: true });
      }
      this.queue.push(w);
      this.pump();
    });
  }

  private drop(w: Waiting, err: unknown): void {
    w.done = true;
    w.reject(err);
  }

  /** Every queued call of `signal` rejects with LimitAbortedError, in one pass. */
  private abortQueued(signal: AbortSignal): void {
    for (let i = this.head; i < this.queue.length; i++) {
      const w = this.queue[i];
      if (!w.done && w.signal === signal) this.drop(w, new LimitAbortedError());
    }
  }

  private take(): Waiting {
    const w = this.queue[this.head++];
    if (this.head === this.queue.length) { this.queue = []; this.head = 0; }
    else if (this.head > 1024 && this.head * 2 > this.queue.length) { this.queue = this.queue.slice(this.head); this.head = 0; }
    return w;
  }

  private pump(): void {
    if (this.timer) return;
    while (this.head < this.queue.length && this.active < this.concurrency) {
      if (this.queue[this.head].done) { this.take(); continue; }
      if (this.pausedUntil()) return;
      const now = this.clock.now();
      if (now < this.nextStart) {
        this.timer = this.clock.later(() => { this.timer = null; this.pump(); }, this.nextStart - now);
        return;
      }
      const w = this.take();
      w.done = true;
      this.nextStart = now + (Number.isFinite(this.perSecond) ? 1000 / this.perSecond : 0);
      w.start();
    }
  }
}

const gates = new Map<string, GithubGate>();
let pace = PACE_PER_SECOND;
const IDLE_MS = 10 * 60_000;

/** A token's key: a digest, so the map never holds a token. */
function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

/** The token's gate, shared by every load that uses the token. */
export function gateFor(token: string): GithubGate {
  const key = digest(token);
  let gate = gates.get(key);
  if (!gate) {
    const now = Date.now();
    // Forget gates nobody used for a while: a pause they held has long ended.
    for (const [k, g] of gates) if (now - g.lastUsed > IDLE_MS && !g.pausedUntil()) gates.delete(k);
    gate = new GithubGate(pace);
    gates.set(key, gate);
  }
  return gate;
}

/** Test seam: forget every gate, and pace new ones at `perSecond` (Infinity: no pacing). */
export function _resetGithubGates(perSecond = PACE_PER_SECOND): void {
  gates.clear();
  pace = perSecond;
}

/**
 * What one page load's GitHub lookups were refused, for one warning per load
 * (never a line per lookup). Counts only: no repository, organization or user.
 */
export class GithubLoadTally {
  private forbidden = 0;
  private limited = 0;
  private limitedStatus = new Set<number>();
  private paused = 0;
  private holds: Promise<unknown>[] = [];

  /** Counts `err` when GitHub refused it; true when it did. */
  note(err: unknown): boolean {
    if (err instanceof GithubRateLimitError) { this.limited++; this.limitedStatus.add(err.status); return true; }
    if (err instanceof GithubPausedError) { this.paused++; return true; }
    if (err instanceof GithubApiError && (err.status === 403 || err.status === 429)) { this.forbidden++; return true; }
    return false;
  }

  /** The warning waits for `p`: the load's background lookups. */
  hold(p: Promise<unknown>): void {
    this.holds.push(p);
  }

  /** The warning, or null when GitHub refused nothing. */
  summary(): string | null {
    if (!this.forbidden && !this.limited && !this.paused) return null;
    const parts: string[] = [];
    if (this.limited) parts.push(`${this.limited} rate-limited (${[...this.limitedStatus].sort().join('/')}), token paused`);
    if (this.paused) parts.push(`${this.paused} skipped while paused`);
    if (this.forbidden) parts.push(`${this.forbidden} refused (403, not a rate limit)`);
    return `[PRS] GitHub release-status lookups: ${parts.join(', ')}`;
  }

  /** Logs the warning once, after every held promise settles. */
  async finish(log: (line: string) => void = line => console.warn(line)): Promise<void> {
    const holds = this.holds.splice(0);
    await Promise.allSettled(holds);
    const line = this.summary();
    if (line) log(line);
  }
}
