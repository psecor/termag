/**
 * Session follow's watcher: leader-only,
 * every TICK_MS. For each user with session-follow-enabled and a stored `gh`
 * token, one light read covers every PR their sessions follow (prFollowGithub.ts,
 * LIGHT_BATCH to a query; two sessions on one PR share its lookup); a PR whose
 * light read changed gets a detail read, compared with each follow's snapshot
 * (prFollow.ts diffDetail), and what changed waits on the row (`pending`) until
 * an update is due (dueAt). A merge or close ends the follow.
 *
 * GitHub's budget is the user's own, shared with their PR pipeline, agents and
 * gh: a read that finds less than RATE_RESERVE of it left waits for the reset,
 * and an error backs the user off, doubling from a minute to BACKOFF_MAX_MS.
 * The backoff lives in memory: a restart reads at once, which is one read.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { readGithubAccess } from './credentialStore';
import { GithubApiError } from './githubCredential';
import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';
import {
  FOLLOW_FLAG, MIN_GAP_MS, MISSING_MAX, diffDetail, dueAt, endOf, isLoud, lightChanged, mergePending, readPending, readSnapshot, unreadSnapshot,
  type FollowEndReason, type FollowInstruction, type FollowPending, type FollowSnapshot, type PrDetail, type PrLight,
} from './prFollow';
import { LIGHT_BATCH, detailRead, lightRead, type PrIdent, type RateLimit } from './prFollowGithub';
import { traceSweep } from './tracing/spans';

export const TICK_MS = 60_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
/** The share of the token's hourly budget the watcher leaves for everything else. */
export const RATE_RESERVE = 0.2;
/** How many users' reads run at once. */
const USERS_AT_ONCE = 4;

export interface FollowRow {
  id: string;
  userId: string;
  workstreamId: string;
  repo: string;
  number: number;
  instruction: FollowInstruction;
  snapshot: FollowSnapshot | null;
  pending: FollowPending | null;
  pendingSince: Date | null;
  deliveredAt: Date | null;
  /** Ended by this tick's read (merged, closed, gone): nothing more is sent for it. */
  endedNow?: boolean;
}

export interface FollowPatch {
  snapshot?: FollowSnapshot;
  pending?: FollowPending | null;
  pendingSince?: Date | null;
}

export interface FollowStore {
  /** Every follow that hasn't ended, its session still live; follows of an archived session are ended as gone first. */
  listActive: (now: Date) => Promise<FollowRow[]>;
  user: (userId: string) => Promise<FlagUser | null>;
  save: (id: string, patch: FollowPatch, checkedAt: Date) => Promise<void>;
  touch: (ids: string[], checkedAt: Date) => Promise<void>;
  end: (id: string, reason: FollowEndReason, at: Date) => Promise<void>;
  /**
   * Each session's last update since `since`, across all its follows, ended ones too: a follow that ended
   * doesn't take the session's gap with it.
   */
  lastDelivered?: (workstreamIds: string[], since: Date) => Promise<Map<string, Date>>;
}

export interface FollowWatchDeps {
  store: FollowStore;
  enabled: (user: FlagUser) => Promise<boolean>;
  token: (userId: string) => Promise<string | null>;
  light: typeof lightRead;
  detail: typeof detailRead;
  /**
   * A session with an update due: every follow of it with changes waiting, so one
   * message covers them (prFollowDeliver.ts). Unset, the changes only wait.
   */
  onDue?: (rows: FollowRow[], now: number) => Promise<unknown>;
  now: () => number;
}

const prKey = (p: PrIdent) => `${p.repo.toLowerCase()}#${p.number}`;

export function rateLow(rate: RateLimit | null): boolean {
  return !!rate && rate.remaining < Math.max(50, rate.limit * RATE_RESERVE);
}

export function isRateLimit(err: unknown): boolean {
  return err instanceof GithubApiError && (err.status === 429 || /rate limit/i.test(err.message));
}

export class FollowWatcher {
  private readonly backoff = new Map<string, { until: number; delayMs: number }>();

  constructor(private readonly deps: FollowWatchDeps) {}

  /** One tick over every user with live follows. Returns how many follows were read. */
  async tick(): Promise<number> {
    const now = this.deps.now();
    const rows = await this.deps.store.listActive(new Date(now));
    const byUser = new Map<string, FollowRow[]>();
    for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r]);
    const users = [...byUser.keys()];
    const on = new Set<string>();
    let read = 0;
    for (let i = 0; i < users.length; i += USERS_AT_ONCE) {
      const counts = await Promise.all(users.slice(i, i + USERS_AT_ONCE).map(u => this.user(u, byUser.get(u)!, now, on).catch(err => {
        console.warn(`[FOLLOW] ${u}: ${(err as Error).message}`);
        return 0;
      })));
      read += counts.reduce((a, b) => a + b, 0);
    }
    // Only for users with the flag on now: off, nothing is sent, whatever waits.
    await this.deliverDue(rows.filter(r => on.has(r.userId)), now);
    return read;
  }

  /** Whether a user is backed off now (for tests and the log). */
  backedOff(userId: string, now: number): boolean {
    return (this.backoff.get(userId)?.until ?? 0) > now;
  }

  private fail(userId: string, now: number, err: unknown, rate: RateLimit | null = null): void {
    const prev = this.backoff.get(userId);
    const delayMs = Math.min((prev?.delayMs ?? 30_000) * 2, BACKOFF_MAX_MS);
    const reset = rate?.resetAt ? Date.parse(rate.resetAt) : NaN;
    const until = Number.isFinite(reset) && reset > now ? Math.min(reset, now + 60 * 60_000) : now + delayMs;
    this.backoff.set(userId, { until, delayMs });
    console.warn(`[FOLLOW] ${userId}: backing off ${Math.round((until - now) / 1000)} s: ${err instanceof Error ? err.message : String(err)}`);
  }

  private async user(userId: string, follows: FollowRow[], now: number, on: Set<string>): Promise<number> {
    const user = await this.deps.store.user(userId);
    if (!user || !await this.deps.enabled(user).catch(() => false)) return 0;
    on.add(userId);
    if (this.backedOff(userId, now)) return 0;
    const token = await this.deps.token(userId).catch(() => null);
    if (!token) return 0;
    const at = new Date(now);
    const prs = new Map<string, PrIdent>();
    for (const f of follows) prs.set(prKey(f), { repo: f.repo, number: f.number });
    const idents = [...prs.values()];
    const light = new Map<string, PrLight | null>();
    let rate: RateLimit | null = null;
    try {
      for (let i = 0; i < idents.length; i += LIGHT_BATCH) {
        const batch = idents.slice(i, i + LIGHT_BATCH);
        const r = await this.deps.light(token, batch);
        batch.forEach((p, j) => light.set(prKey(p), r.prs[j]));
        rate = r.rate ?? rate;
        if (rateLow(rate)) break;
      }
    } catch (err) {
      this.fail(userId, now, err);
      return 0;
    }
    const details = new Map<string, PrDetail | null>();
    const touched: string[] = [];
    let read = 0;
    for (const f of follows) {
      const key = prKey(f);
      if (!light.has(key)) continue; // its batch wasn't read: the rate ran low
      read++;
      const l = light.get(key)!;
      if (!l) { await this.missing(f, at); continue; }
      const ended = endOf(l.state);
      if (ended) { await this.endNow(f, ended, at); continue; }
      if (!lightChanged(f.snapshot, l) && !f.snapshot?.missing) { touched.push(f.id); continue; }
      if (!details.has(key) && !rateLow(rate)) {
        try {
          const d = await this.deps.detail(token, { repo: f.repo, number: f.number });
          details.set(key, d.pr);
          rate = d.rate ?? rate;
        } catch (err) {
          if (touched.length) await this.deps.store.touch(touched, at);
          // The reset only when the budget itself is low: a secondary limit, or any other error, backs off.
          this.fail(userId, now, err, rateLow(rate) ? rate : null);
          return read;
        }
      }
      const d = details.get(key);
      if (d === undefined) {
        // The budget ran low before its detail read: keep the light read's news for the next tick.
        touched.push(f.id);
        continue;
      }
      // Found by the light read but not the detail one: counted as missing, the snapshot kept, so the next tick
      // reads it in detail again rather than taking the light read's news as seen.
      if (d === null) { await this.missing(f, at); continue; }
      if (endOf(d.state)) { await this.endNow(f, endOf(d.state)!, at); continue; }
      await this.apply(f, d, at);
    }
    if (touched.length) await this.deps.store.touch(touched, at);
    if (rateLow(rate)) this.fail(userId, now, new Error(`${rate!.remaining} of ${rate!.limit} GitHub points left`), rate);
    else this.backoff.delete(userId);
    return read;
  }

  private async endNow(f: FollowRow, reason: FollowEndReason, at: Date): Promise<void> {
    await this.deps.store.end(f.id, reason, at);
    // The tick delivers from the rows it read: an ended one sends nothing, though it still holds the session's gap.
    Object.assign(f, { endedNow: true, pending: null, pendingSince: null });
  }

  /** A read that found no PR: counted, and an hour of them ends the follow. The snapshot is kept as it was. */
  private async missing(f: FollowRow, at: Date): Promise<void> {
    const missing = (f.snapshot?.missing ?? 0) + 1;
    if (missing >= MISSING_MAX) { await this.endNow(f, 'gone', at); return; }
    await this.deps.store.save(f.id, { snapshot: f.snapshot ? { ...f.snapshot, missing } : unreadSnapshot(missing) }, at);
  }

  private async apply(f: FollowRow, d: PrDetail, at: Date): Promise<void> {
    const { snapshot, changes } = diffDetail(f.snapshot, d);
    // What waits is checked against the PR now, new changes or not: a failure on a head since pushed over,
    // a conflict or approval undone, no longer goes.
    // The snapshot's mergeable, which keeps the last known one through GitHub's UNKNOWN while it recomputes.
    const merged = f.pending || changes.length ? mergePending(f.pending, changes, { head: d.head, mergeable: snapshot.mergeable, reviewDecision: d.reviewDecision }) : null;
    const pending = merged?.changes.length ? merged : null;
    const loud = !!pending?.changes.some(isLoud);
    const pendingSince = loud ? f.pendingSince ?? at : null;
    await this.deps.store.save(f.id, { snapshot, pending, pendingSince }, at);
    if (changes.length) {
      const kinds = changes.map(c => c.kind).join(', ');
      console.log(`[FOLLOW] ${f.repo}#${f.number} for ${f.workstreamId}: ${kinds}${loud ? '' : ' (waits for a change worth an update)'}`);
    }
    Object.assign(f, { snapshot, pending, pendingSince });
  }

  /**
   * The sessions with an update due now, each told to onDue once with all its
   * follows that have changes waiting. The gap between updates is the
   * session's, across its PRs: a session following five PRs still gets at most
   * one update per MIN_GAP_MS.
   */
  async deliverDue(rows: FollowRow[], now: number): Promise<number> {
    if (!this.deps.onDue) return 0;
    const bySession = new Map<string, FollowRow[]>();
    for (const r of rows) bySession.set(r.workstreamId, [...(bySession.get(r.workstreamId) ?? []), r]);
    let earlier = new Map<string, Date>();
    if (this.deps.store.lastDelivered && bySession.size) {
      try {
        earlier = await this.deps.store.lastDelivered([...bySession.keys()], new Date(now - MIN_GAP_MS));
      } catch (err) {
        // Without the sessions' last updates the gap can't be kept: nothing goes this tick (review, #2035).
        console.warn(`[FOLLOW] couldn't read the sessions' last updates; no update this tick: ${(err as Error).message}`);
        return 0;
      }
    }
    let n = 0;
    for (const [ws, all] of bySession) {
      const last = all.reduce<Date | null>((m, f) => (f.deliveredAt && (!m || f.deliveredAt > m) ? f.deliveredAt : m), earlier.get(ws) ?? null);
      const follows = all.filter(f => !f.endedNow);
      const due = follows.some(f => {
        const at = dueAt({ ...f, deliveredAt: last });
        return at !== null && at <= now;
      });
      if (!due) continue;
      // Every follow of the session with changes goes, a sibling's that landed seconds ago too, rather than after its
      // own settle: one update carries what's known now, and holding the rest back would wake the box again inside
      // the gap (the batching is the session's, not the PR's).

      try { await this.deps.onDue(follows.filter(f => f.pending?.changes.length), now); n++; } catch (err) { console.warn(`[FOLLOW] session ${ws}: delivery failed: ${(err as Error).message}`); }
    }
    return n;
  }
}

// ── The store ────────────────────────────────────────────────────────────────

const json = (v: unknown) => (v === null ? Prisma.DbNull : v as Prisma.InputJsonValue);

export const prismaFollowStore: FollowStore = {
  async listActive(now) {
    // A session archived (or its project) can't take an update: its follows end as gone.
    await prisma.prFollow.updateMany({
      where: { endedAt: null, OR: [{ workstream: { archived: true } }, { workstream: { project: { archived: true } } }] },
      data: { endedAt: now, endReason: 'gone', pending: Prisma.DbNull, pendingSince: null },
    });
    const rows = await prisma.prFollow.findMany({
      where: { endedAt: null },
      select: { id: true, userId: true, workstreamId: true, repo: true, number: true, instruction: true, snapshot: true, pending: true, pendingSince: true, deliveredAt: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(r => ({
      ...r,
      instruction: r.instruction === 'tell' ? 'tell' : 'act',
      snapshot: readSnapshot(r.snapshot),
      pending: readPending(r.pending),
    }));
  },
  async user(userId) {
    return prisma.user.findUnique({ where: { id: userId }, select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } });
  },
  async save(id, patch, checkedAt) {
    await prisma.prFollow.updateMany({
      where: { id, endedAt: null },
      data: {
        checkedAt,
        ...(patch.snapshot !== undefined ? { snapshot: json(patch.snapshot) } : {}),
        ...(patch.pending !== undefined ? { pending: json(patch.pending) } : {}),
        ...(patch.pendingSince !== undefined ? { pendingSince: patch.pendingSince } : {}),
      },
    });
  },
  async touch(ids, checkedAt) {
    await prisma.prFollow.updateMany({ where: { id: { in: ids }, endedAt: null }, data: { checkedAt } });
  },
  async lastDelivered(workstreamIds, since) {
    const rows = await prisma.prFollow.groupBy({
      by: ['workstreamId'],
      where: { workstreamId: { in: workstreamIds }, deliveredAt: { gte: since } },
      _max: { deliveredAt: true },
    });
    return new Map(rows.flatMap(r => (r._max.deliveredAt ? [[r.workstreamId, r._max.deliveredAt] as const] : [])));
  },
  async end(id, reason, at) {
    await prisma.prFollow.updateMany({ where: { id, endedAt: null }, data: { endedAt: at, endReason: reason, pending: Prisma.DbNull, pendingSince: null } });
    console.log(`[FOLLOW] follow ${id} ended: ${reason}`);
  },
};

// ── Leader-only loop ─────────────────────────────────────────────────────────

let watcher: FollowWatcher | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let onDue: FollowWatchDeps['onDue'];

/** Delivery, handed in by index.ts once it is built (prFollowDeliver.ts). */
export function setFollowDelivery(fn: FollowWatchDeps['onDue']): void {
  onDue = fn;
  watcher = null;
}

/** session-follow-enabled for a user: the watcher's read, and the Following chip's API (routes/follows.ts). */
export function followEnabledFor(user: FlagUser): Promise<boolean> {
  return boolVariation(FOLLOW_FLAG, user, false);
}

function defaultWatcher(): FollowWatcher {
  return new FollowWatcher({
    store: prismaFollowStore,
    enabled: followEnabledFor,
    token: async userId => (await readGithubAccess(userId))?.token ?? null,
    light: lightRead,
    detail: detailRead,
    onDue,
    now: () => Date.now(),
  });
}

async function runTick(): Promise<void> {
  watcher ??= defaultWatcher();
  await watcher.tick();
}

export function startPrFollowWatch(): void {
  if (timer) return;
  const tick = traceSweep('pr-follow', () => runTick());
  timer = setInterval(() => {
    if (running) return;
    running = true;
    tick().catch(err => console.error('[FOLLOW] tick failed:', (err as Error).message)).finally(() => { running = false; });
  }, TICK_MS);
  timer.unref?.();
}

export function stopPrFollowWatch(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
