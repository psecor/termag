/**
 * Which orchestrator process runs the singleton work, so a blue/green deploy
 * can run two processes side by side.
 *
 * One row in `orchestrator_leases`. A process started with
 * ORCHESTRATOR_LEASE=true claims it on start, and the newest process wins: a
 * deploy's green process displaces blue without being told about it, and a
 * claim that lands late never takes it from a process that started later. The
 * holder heartbeats; a heartbeat that finds another holder means this process
 * was displaced and drains. A draining process takes the lease back once the
 * holder has been silent for `staleMs`, so blue resumes if green dies.
 *
 * Each takeover is recorded as planned or unplanned (services/orchestratorTakeover.ts):
 * a displaced holder marks the row `releasedBy` on the heartbeat that finds it
 * displaced, and the new holder waits for that mark until the previous
 * holder's heartbeat goes stale. No mark by then means the previous host
 * vanished (died, or an ELB health-check replacement) rather than drained.
 *
 * Opt-in because a second backend on the same database (the orchestrator's
 * read-only mirror) must never displace the real one.
 */
import { hostname } from 'os';
import { randomUUID } from 'crypto';
import { recordTakeoverMetric, takeoverLogLine, type TakeoverRecord, type TakeoverVia } from './orchestratorTakeover';

export const LEASE_ID = 'orchestrator';

export type LeaseRole = 'serving' | 'draining';

/** The lease row as it stands. */
export interface LeaseHolder {
  holderId: string;
  label: string;
  heartbeatAt: Date;
  /** The holder displaced from this row that has seen it and drains; reset by every claim. */
  releasedBy: string | null;
}

/** What a claim did: whether it holds the lease, and who it displaced if so. */
export interface ClaimResult {
  taken: boolean;
  /** The holder the claim displaced, from the row it actually took. */
  displaced: LeaseHolder | null;
}

/**
 * `claimedAt` on the row is the holder process's start time, whenever it
 * actually wrote the row, so "newest wins" compares process ages even when a
 * claim landed late. `now` is the heartbeat time.
 */
export interface LeaseStore {
  /** Take the lease unconditionally. */
  claim(holderId: string, label: string, now: Date, startedAt: Date): Promise<void>;
  /** Extend it; false when another process holds it now. */
  heartbeat(holderId: string, now: Date): Promise<boolean>;
  /** Take it only if its holder last beat before `staleBefore` (or nobody holds it). */
  reclaimIfStale(holderId: string, label: string, now: Date, staleBefore: Date, startedAt: Date): Promise<ClaimResult>;
  /**
   * Take it only if its holder claimed it before `startedAt` (or nobody holds
   * it): the claim a process makes on start, retried after a failed one, so a
   * process that started later keeps it.
   */
  claimIfOlder(holderId: string, label: string, now: Date, startedAt: Date): Promise<ClaimResult>;
  /** The row, or null when nobody holds it. */
  current(): Promise<LeaseHolder | null>;
  /**
   * `holderId` was displaced and drains: mark the row's current holder's
   * `releasedBy` with it, if that holder displaced `holderId` (a
   * compare-and-set). True when the mark is there; false when a later claim
   * has replaced the holder, so the mark is no longer evidence for anyone.
   */
  release(holderId: string): Promise<boolean>;
}

export interface LeaseConfig {
  heartbeatMs: number;
  staleMs: number;
  /** How long a displaced process keeps its connections before closing its agents' (the load balancer's unhealthy window). */
  drainGraceMs: number;
  /** How long after the agents it closes the browsers', so they reconnect to a process that has their boxes. */
  drainBrowserDelayMs: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Null unless ORCHESTRATOR_LEASE=true: then the process always serves, as before. */
export function leaseConfigFromEnv(env: NodeJS.ProcessEnv): LeaseConfig | null {
  if (env.ORCHESTRATOR_LEASE !== 'true') return null;
  const heartbeatMs = positiveInt(env.ORCHESTRATOR_LEASE_HEARTBEAT_MS, 5_000);
  return {
    heartbeatMs,
    staleMs: Math.max(positiveInt(env.ORCHESTRATOR_LEASE_STALE_MS, 30_000), heartbeatMs * 3),
    // The ALB marks a target unhealthy after unhealthy_threshold x interval;
    // until then it still sends this process new requests.
    drainGraceMs: positiveInt(env.ORCHESTRATOR_DRAIN_GRACE_MS, 45_000),
    // Agents redial within about a second of a drain close (agent-dial.js).
    drainBrowserDelayMs: positiveInt(env.ORCHESTRATOR_DRAIN_BROWSER_DELAY_MS, 1_500),
  };
}

export function newHolder(): { holderId: string; label: string } {
  return { holderId: randomUUID(), label: `${hostname()} pid ${process.pid}` };
}

export interface LeaseOptions {
  store: LeaseStore;
  holderId: string;
  label: string;
  config: LeaseConfig;
  onServe: () => void;
  onDrain: () => void;
  now?: () => Date;
  log?: (msg: string) => void;
  /** The takeover metric; the default records it on the delta meter. */
  recordTakeover?: (r: TakeoverRecord) => void;
}

/** A takeover from a holder that was alive when it happened, waiting for that holder's drain mark. */
interface PendingTakeover {
  previous: LeaseHolder;
  via: TakeoverVia;
  at: Date;
  /** The previous holder's silence at the takeover. */
  silenceMs: number;
}

export class OrchestratorLease {
  private role: LeaseRole = 'draining';
  /** False after a failed claim on start, until a retry lands. */
  private claimed = false;
  private startedAt = new Date(0);
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private pending: PendingTakeover | null = null;
  /** A drain mark whose write failed, retried each tick while draining. */
  private releasePending = false;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: LeaseOptions) {
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? (msg => console.log(`[LEASE] ${msg}`));
  }

  get currentRole(): LeaseRole {
    return this.role;
  }

  /**
   * Claims the lease and starts serving. A database that can't be reached
   * still serves: refusing to start would turn a database blip into an outage
   * on the only orchestrator there is, and the heartbeat sorts it out later.
   */
  async start(): Promise<void> {
    this.startedAt = this.now();
    let held = true;
    try {
      // Not an unconditional write: a claim that lands late must not take
      // the lease from a process that started after this one and already
      // holds it.
      held = await this.takeOver('start', this.startedAt,
        () => this.opts.store.claimIfOlder(this.opts.holderId, this.opts.label, this.startedAt, this.startedAt));
      this.claimed = held;
      this.log(held ? `claimed by ${this.opts.label}` : 'a newer orchestrator already holds the lease; draining');
      this.recordIfExpired();
    } catch (err) {
      this.log(`claim failed, serving anyway: ${(err as Error).message}`);
    }
    // Starts in `draining`, so a refused claim never serves and never runs
    // the sweeps; the tick takes the lease back if that holder goes silent.
    if (held) this.become('serving');
    this.timer = setInterval(() => { void this.tick(); }, this.opts.config.heartbeatMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      if (this.role === 'serving') {
        // A failed heartbeat (the database is down) is not a lost lease. Nor is
        // a row this process never managed to write: it retries the claim it
        // makes on start, which only a process that started later can refuse.
        const held = await (this.claimed
          ? this.opts.store.heartbeat(this.opts.holderId, now)
          : this.takeOver('retry', now, () => this.opts.store.claimIfOlder(this.opts.holderId, this.opts.label, now, this.startedAt))
        ).catch((err: Error) => {
          this.log(`${this.claimed ? 'heartbeat' : 'claim'} failed: ${err.message}`);
          return null;
        });
        if (held === null) return;
        if (held && !this.claimed) {
          this.claimed = true;
          this.log(`claimed by ${this.opts.label} after a failed first try`);
          this.recordIfExpired();
        }
        if (!held) {
          this.log('displaced by a newer orchestrator; draining');
          if (this.pending) {
            this.log(`displaced before the takeover from "${this.pending.previous.label}" could be classified; not recorded`);
            this.pending = null;
          }
          this.become('draining');
          // The mark that makes the new holder's takeover a planned one; a
          // failed write is retried by the draining branch below.
          this.releasePending = true;
          await this.markReleased();
          return;
        }
        await this.settlePending(now);
      } else {
        // Draining, either displaced by a newer process or refused on start.
        // A drain mark that failed earlier is retried here, so a database
        // blip does not turn the handover into an unplanned takeover.
        await this.markReleased();
        // Newest wins here too: take the lease from a holder that started
        // before this process (an older process that won a claim race), or
        // from one that has gone silent.
        const staleBefore = new Date(now.getTime() - this.opts.config.staleMs);
        const taken = await this.takeOver('failover', now, async () => {
          const claimed = await this.opts.store.claimIfOlder(this.opts.holderId, this.opts.label, now, this.startedAt);
          return claimed.taken ? claimed : this.opts.store.reclaimIfStale(this.opts.holderId, this.opts.label, now, staleBefore, this.startedAt);
        }).catch(() => false);
        if (taken) {
          this.claimed = true;
          // Holding the lease again, the old displacement's mark is moot.
          this.releasePending = false;
          this.log(`the holder went silent for ${this.opts.config.staleMs / 1000}s; ${this.opts.label} serves again`);
          this.recordIfExpired();
          this.become('serving');
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Write a displaced holder's drain mark, retried on every tick while
   * draining after a failed write. The store's compare-and-set only accepts
   * the mark from the holder the current one displaced, so a mark this
   * process can no longer make (a later claim moved the row on) is dropped.
   */
  private async markReleased(): Promise<void> {
    if (!this.releasePending) return;
    try {
      await this.opts.store.release(this.opts.holderId);
      this.releasePending = false;
    } catch (err) {
      this.log(`drain mark failed, will retry: ${(err as Error).message}`);
    }
  }

  /**
   * Run a claim, and when it takes the lease from another holder, note the
   * takeover. It is recorded unplanned right after the claim's own log line
   * if that holder's lease had already expired (recordIfExpired), else once
   * its drain mark lands or its heartbeat goes stale (settlePending).
   * The claim reports the holder it displaced, the same one `release` accepts
   * the drain mark from: a snapshot read before the claim could name a holder
   * an intervening claim had already replaced.
   */
  private async takeOver(via: TakeoverVia, now: Date, claim: () => Promise<ClaimResult>): Promise<boolean> {
    const result = await claim();
    const previous = result.displaced;
    if (!result.taken || !previous || previous.holderId === this.opts.holderId) return result.taken;
    this.pending = { previous, via, at: now, silenceMs: Math.max(0, now.getTime() - previous.heartbeatAt.getTime()) };
    return true;
  }

  /** A pending takeover whose previous holder's lease had already expired: unplanned, nothing to wait for. */
  private recordIfExpired(): boolean {
    const p = this.pending;
    if (!p || p.silenceMs < this.opts.config.staleMs) return false;
    this.pending = null;
    this.emitTakeover({ kind: 'unplanned', via: p.via, previous: p.previous, silenceMs: p.silenceMs });
    return true;
  }

  /** While serving: decide a pending takeover once the previous holder marks its drain, or its heartbeat goes stale without one. */
  private async settlePending(now: Date): Promise<void> {
    const p = this.pending;
    if (!p || this.recordIfExpired()) return;
    const row = await this.opts.store.current().catch(() => undefined);
    if (row === undefined) return;
    const { silenceMs } = p;
    if (row?.holderId === this.opts.holderId && row.releasedBy === p.previous.holderId) {
      this.pending = null;
      this.emitTakeover({ kind: 'planned', via: p.via, previous: p.previous, silenceMs, decidedAfterMs: now.getTime() - p.at.getTime() });
    } else if (now.getTime() - p.previous.heartbeatAt.getTime() >= this.opts.config.staleMs) {
      this.pending = null;
      this.emitTakeover({ kind: 'unplanned', via: p.via, previous: p.previous, silenceMs, decidedAfterMs: now.getTime() - p.at.getTime() });
    }
  }

  private emitTakeover(t: { kind: TakeoverRecord['kind']; via: TakeoverVia; previous: LeaseHolder; silenceMs: number; decidedAfterMs?: number }): void {
    const record: TakeoverRecord = {
      kind: t.kind, via: t.via, label: this.opts.label,
      previousHolderId: t.previous.holderId, previousLabel: t.previous.label,
      silenceMs: t.silenceMs, expiredMs: Math.max(0, t.silenceMs - this.opts.config.staleMs),
      ...(t.decidedAfterMs === undefined ? {} : { decidedAfterMs: t.decidedAfterMs }),
    };
    try { this.log(takeoverLogLine(record)); } catch { /* nothing to do */ }
    (this.opts.recordTakeover ?? recordTakeoverMetric)(record);
  }

  private become(role: LeaseRole): void {
    if (this.role === role) return;
    this.role = role;
    if (role === 'serving') this.opts.onServe();
    else this.opts.onDrain();
  }
}
