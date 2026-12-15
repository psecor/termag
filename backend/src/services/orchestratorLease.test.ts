import { describe, expect, it } from 'vitest';
import { leaseConfigFromEnv, OrchestratorLease, type ClaimResult, type LeaseConfig, type LeaseHolder, type LeaseStore } from './orchestratorLease';
import type { TakeoverRecord } from './orchestratorTakeover';

/** The orchestrator_leases row, in memory, with the same rules as the Prisma store. */
class MemoryLease implements LeaseStore {
  row: { holderId: string; label?: string; heartbeatAt: Date; claimedAt: Date; releasedBy?: string | null; displacedBy?: string | null } | null = null;
  down = false;
  /** The database is up but the drain-mark write alone fails, as a transient error would. */
  failRelease = false;
  rowHolder(): LeaseHolder | null {
    return this.row && { holderId: this.row.holderId, label: this.row.label ?? this.row.holderId, heartbeatAt: this.row.heartbeatAt, releasedBy: this.row.releasedBy ?? null };
  }
  async claim(holderId: string, label: string, now: Date, startedAt: Date) {
    if (this.down) throw new Error('db down');
    const displacedBy = this.row && this.row.holderId !== holderId ? this.row.holderId : null;
    this.row = { holderId, label, heartbeatAt: now, claimedAt: startedAt, releasedBy: null, displacedBy };
  }
  async current() {
    if (this.down) throw new Error('db down');
    return this.rowHolder();
  }
  async release(holderId: string) {
    if (this.down || this.failRelease) throw new Error('db down');
    // Compare-and-set: only the holder the current one displaced may mark it.
    if (this.row && this.row.holderId !== holderId && this.row.displacedBy === holderId) {
      this.row.releasedBy = holderId;
      return true;
    }
    return false;
  }
  async claimIfOlder(holderId: string, label: string, now: Date, startedAt: Date): Promise<ClaimResult> {
    if (this.down) throw new Error('db down');
    if (this.row && this.row.claimedAt >= startedAt) return { taken: this.row.holderId === holderId, displaced: null };
    const displaced = this.row && this.row.holderId !== holderId ? this.rowHolder() : null;
    await this.claim(holderId, label, now, startedAt);
    return { taken: true, displaced };
  }
  async heartbeat(holderId: string, now: Date) {
    if (this.down) throw new Error('db down');
    if (this.row?.holderId !== holderId) return false;
    this.row.heartbeatAt = now;
    return true;
  }
  async reclaimIfStale(holderId: string, label: string, now: Date, staleBefore: Date, startedAt: Date): Promise<ClaimResult> {
    if (this.down) throw new Error('db down');
    if (this.row && this.row.heartbeatAt >= staleBefore) return { taken: false, displaced: null };
    const displaced = this.row && this.row.holderId !== holderId ? this.rowHolder() : null;
    await this.claim(holderId, label, now, startedAt);
    return { taken: true, displaced };
  }
}

const config: LeaseConfig = { heartbeatMs: 5_000, staleMs: 30_000, drainGraceMs: 45_000, drainBrowserDelayMs: 1_500 };

function orchestrator(store: MemoryLease, holderId: string, clock: { t: number }) {
  const events: string[] = [];
  const logs: string[] = [];
  const takeovers: TakeoverRecord[] = [];
  const lease = new OrchestratorLease({
    store, holderId, label: holderId, config,
    now: () => new Date(clock.t),
    onServe: () => events.push('serve'),
    onDrain: () => events.push('drain'),
    log: msg => logs.push(msg),
    recordTakeover: r => takeovers.push(r),
  });
  return { lease, events, logs, takeovers };
}

describe('OrchestratorLease', () => {
  it('serves after claiming, and keeps serving while it holds the lease', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    await blue.lease.start();
    blue.lease.stop();
    clock.t += 5_000;
    await blue.lease.tick();
    expect(blue.events).toEqual(['serve']);
    expect(blue.lease.currentRole).toBe('serving');
  });

  it('a newer process displaces the holder, which drains on its next heartbeat', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    const green = orchestrator(store, 'green', clock);
    await blue.lease.start(); blue.lease.stop();
    clock.t += 1_000;
    await green.lease.start(); green.lease.stop();
    clock.t += 4_000;
    await blue.lease.tick();
    await green.lease.tick();
    expect(blue.events).toEqual(['serve', 'drain']);
    expect(green.events).toEqual(['serve']);
  });

  it('a draining process serves again once the new holder has been silent for staleMs', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    const green = orchestrator(store, 'green', clock);
    await blue.lease.start(); blue.lease.stop();
    clock.t += 1_000;
    await green.lease.start(); green.lease.stop();
    await blue.lease.tick();
    clock.t += 29_000;
    await blue.lease.tick();
    expect(blue.lease.currentRole).toBe('draining');
    clock.t += 2_000;
    await blue.lease.tick();
    expect(blue.events).toEqual(['serve', 'drain', 'serve']);
    // And green, which went silent, finds it lost the lease when it comes back.
    await green.lease.tick();
    expect(green.events).toEqual(['serve', 'drain']);
  });

  it('a claim that failed on start is retried, and a recovered database does not make it drain', async () => {
    const store = new MemoryLease();
    store.row = { holderId: 'previous deploy', heartbeatAt: new Date(-60_000), claimedAt: new Date(-60_000) };
    store.down = true;
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    await blue.lease.start(); blue.lease.stop();
    store.down = false;
    clock.t += 5_000;
    await blue.lease.tick();
    clock.t += 5_000;
    await blue.lease.tick();
    expect(blue.events).toEqual(['serve']);
    expect(store.row?.holderId).toBe('blue');
  });

  it('a retried claim yields to a process that started later', async () => {
    const store = new MemoryLease();
    store.down = true;
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    await blue.lease.start(); blue.lease.stop();
    store.down = false;
    clock.t += 1_000;
    const green = orchestrator(store, 'green', clock);
    await green.lease.start(); green.lease.stop();
    clock.t += 4_000;
    await blue.lease.tick();
    expect(blue.events).toEqual(['serve', 'drain']);
    expect(store.row?.holderId).toBe('green');
  });

  it('two failed claims retried in the wrong order still leave the lease with the newer process', async () => {
    const store = new MemoryLease();
    store.down = true;
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    await blue.lease.start(); blue.lease.stop();
    clock.t += 1_000;
    const green = orchestrator(store, 'green', clock);
    await green.lease.start(); green.lease.stop();
    store.down = false;
    clock.t += 4_000;
    await blue.lease.tick();   // the older process happens to retry first
    await green.lease.tick();
    clock.t += 5_000;
    await blue.lease.tick();
    expect(store.row?.holderId).toBe('green');
    expect(green.events).toEqual(['serve']);
    expect(blue.events).toEqual(['serve', 'drain']);
  });

  it('a newer process that lost a create race to an older one takes the lease on its next tick', async () => {
    const store = new MemoryLease();
    const clock = { t: 1_000 };
    const green = orchestrator(store, 'green', clock);
    // The race: green's claim finds no row, and blue (started at 0) creates it
    // before green's write, so green's first claim reports the lease taken.
    const realClaim = store.claimIfOlder.bind(store);
    let raced = false;
    store.claimIfOlder = async (holderId, label, now, startedAt) => {
      if (!raced && holderId === 'green') {
        raced = true;
        await store.claim('blue', 'blue', new Date(0), new Date(0));
        return { taken: false, displaced: null };
      }
      return realClaim(holderId, label, now, startedAt);
    };
    await green.lease.start(); green.lease.stop();
    expect(green.events).toEqual([]);
    clock.t += 5_000;
    await green.lease.tick();
    expect(green.events).toEqual(['serve']);
    expect(store.row?.holderId).toBe('green');
  });

  it('a first claim that lands after a newer process wrote the lease does not take it', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    // Green started later but its claim landed first.
    await store.claim('green', 'green', new Date(1_000), new Date(1_000));
    await blue.lease.start(); blue.lease.stop();
    expect(store.row?.holderId).toBe('green');
    expect(blue.events).toEqual([]);
    expect(blue.lease.currentRole).toBe('draining');
    // And it takes the lease once green goes silent.
    clock.t += 32_000;
    await blue.lease.tick();
    expect(blue.events).toEqual(['serve']);
  });

  it('a database outage is not a lost lease, and does not stop the process serving', async () => {
    const store = new MemoryLease();
    store.down = true;
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    await blue.lease.start(); blue.lease.stop();
    clock.t += 5_000;
    await blue.lease.tick();
    expect(blue.events).toEqual(['serve']);
  });
});

describe('takeovers, planned and unplanned', () => {
  it('a deploy: the displaced holder marks its drain and the new holder records a planned takeover', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    const green = orchestrator(store, 'green', clock);
    await blue.lease.start(); blue.lease.stop();
    clock.t += 4_000;
    await blue.lease.tick();                     // blue's last heartbeat, at 4 s
    clock.t += 1_000;
    await green.lease.start(); green.lease.stop(); // green claims at 5 s, blue 1 s silent
    expect(green.takeovers).toEqual([]);         // blue was alive: wait for its mark
    clock.t += 3_000;
    await blue.lease.tick();                     // displaced: drains and marks the row
    expect(store.row?.releasedBy).toBe('blue');
    clock.t += 2_000;
    await green.lease.tick();
    expect(green.takeovers).toEqual([{
      kind: 'planned', via: 'start', label: 'green', previousHolderId: 'blue', previousLabel: 'blue',
      silenceMs: 1_000, expiredMs: 0, decidedAfterMs: 5_000,
    }]);
    expect(green.logs).toContain('took over after a planned handover kind=planned via=start holder="green" previous="blue" '
      + 'previousHolderId=blue silence=1.0s expiredFor=0.0s decidedAfter=5.0s');
    // Recorded once.
    clock.t += 5_000;
    await green.lease.tick();
    expect(green.takeovers).toHaveLength(1);
    expect(blue.takeovers).toEqual([]);
  });

  it('a drain mark whose write failed is retried while draining, so the handover stays planned', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    const green = orchestrator(store, 'green', clock);
    await blue.lease.start(); blue.lease.stop();
    clock.t += 5_000;
    await green.lease.start(); green.lease.stop();   // green claims at 5 s
    clock.t += 3_000;
    store.failRelease = true;
    await blue.lease.tick();                          // displaced; the mark write fails once
    expect(blue.events).toEqual(['serve', 'drain']);
    expect(store.row?.releasedBy).toBeNull();
    store.failRelease = false;                        // the database recovers
    clock.t += 5_000;
    await blue.lease.tick();                          // the draining branch retries the mark
    expect(store.row?.releasedBy).toBe('blue');
    clock.t += 2_000;
    await green.lease.tick();
    expect(green.takeovers).toMatchObject([{ kind: 'planned', via: 'start', previousHolderId: 'blue' }]);
  });

  it('a holder displaced twice cannot overwrite the newer predecessor\'s drain mark, in either acknowledgement order', async () => {
    for (const order of [['b', 'a'], ['a', 'b']] as const) {
      const store = new MemoryLease();
      const clock = { t: 0 };
      const a = orchestrator(store, 'a', clock);
      const b = orchestrator(store, 'b', clock);
      const c = orchestrator(store, 'c', clock);
      await a.lease.start(); a.lease.stop();
      clock.t += 1_000;
      await b.lease.start(); b.lease.stop();           // b claims from a
      clock.t += 1_000;
      await c.lease.start(); c.lease.stop();           // c claims from b before a or b notices
      expect(store.row?.holderId).toBe('c');
      clock.t += 1_000;
      for (const who of order) {
        await ({ a, b })[who].lease.tick();
        clock.t += 1_000;
      }
      // Only b, the holder c displaced, may mark the row; a's late mark is dropped.
      expect(store.row?.releasedBy, order.join('-')).toBe('b');
      await c.lease.tick();
      expect(c.takeovers).toMatchObject([{ kind: 'planned', via: 'start', previousHolderId: 'b' }]);
    }
  });

  it('a claim that displaces a different holder than it saw classifies the holder it actually displaced', async () => {
    const store = new MemoryLease();
    store.row = { holderId: 'blue', label: 'blue', heartbeatAt: new Date(-100), claimedAt: new Date(-1_000) };
    const clock = { t: 0 };
    const green = orchestrator(store, 'green', clock);
    // Between green's look at the row and its claim, a purple process claims it;
    // green therefore displaces purple, not the blue the earlier read named.
    const realClaim = store.claimIfOlder.bind(store);
    let raced = false;
    store.claimIfOlder = async (holderId, label, now, startedAt) => {
      if (!raced && holderId === 'green') {
        raced = true;
        await store.claim('purple', 'purple', new Date(-500), new Date(-500));
      }
      return realClaim(holderId, label, now, startedAt);
    };
    await green.lease.start(); green.lease.stop();
    expect(green.events).toEqual(['serve']);
    expect(store.row?.displacedBy).toBe('purple');
    // Purple drains: its mark is the one settlePending must match, so planned.
    expect(await store.release('purple')).toBe(true);
    clock.t += 5_000;
    await green.lease.tick();
    expect(green.takeovers).toMatchObject([{ kind: 'planned', via: 'start', previousHolderId: 'purple' }]);
  });

  it('an ELB replacement: the previous host is gone and its lease expired, so the claim on start is unplanned at once', async () => {
    const store = new MemoryLease();
    // The old host's last heartbeat was 55 s before the new one claims.
    store.row = { holderId: 'old-host', label: 'ip-10-0-0-1 pid 1', heartbeatAt: new Date(-55_000), claimedAt: new Date(-3_600_000) };
    const clock = { t: 0 };
    const green = orchestrator(store, 'green', clock);
    await green.lease.start(); green.lease.stop();
    expect(green.events).toEqual(['serve']);
    expect(green.takeovers).toEqual([{
      kind: 'unplanned', via: 'start', label: 'green', previousHolderId: 'old-host', previousLabel: 'ip-10-0-0-1 pid 1',
      silenceMs: 55_000, expiredMs: 25_000,
    }]);
    expect(green.logs).toContain('took over after unplanned loss of the previous holder kind=unplanned via=start holder="green" '
      + 'previous="ip-10-0-0-1 pid 1" previousHolderId=old-host silence=55.0s expiredFor=25.0s');
  });

  it('a host that dies just after the takeover never marks its drain: unplanned once its heartbeat goes stale', async () => {
    const store = new MemoryLease();
    store.row = { holderId: 'old-host', heartbeatAt: new Date(-4_000), claimedAt: new Date(-3_600_000) };
    const clock = { t: 0 };
    const green = orchestrator(store, 'green', clock);
    await green.lease.start(); green.lease.stop();
    for (let i = 0; i < 5; i++) { clock.t += 5_000; await green.lease.tick(); }
    expect(green.takeovers).toEqual([]);          // 25 s since the takeover, 29 s since its heartbeat
    clock.t += 5_000;
    await green.lease.tick();
    expect(green.takeovers).toEqual([{
      kind: 'unplanned', via: 'start', label: 'green', previousHolderId: 'old-host', previousLabel: 'old-host',
      silenceMs: 4_000, expiredMs: 0, decidedAfterMs: 30_000,
    }]);
  });

  it('a draining process that takes the lease back from a silent holder records an unplanned failover', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    const green = orchestrator(store, 'green', clock);
    await blue.lease.start(); blue.lease.stop();
    clock.t += 1_000;
    await green.lease.start(); green.lease.stop();
    await blue.lease.tick();                      // blue drains; green then dies
    clock.t += 31_000;
    await blue.lease.tick();
    expect(blue.events).toEqual(['serve', 'drain', 'serve']);
    expect(blue.takeovers).toMatchObject([{ kind: 'unplanned', via: 'failover', previousHolderId: 'green', silenceMs: 31_000, expiredMs: 1_000 }]);
  });

  it('records nothing for a first claim with no holder, or a claim retried over its own row', async () => {
    const store = new MemoryLease();
    const clock = { t: 0 };
    const blue = orchestrator(store, 'blue', clock);
    await blue.lease.start(); blue.lease.stop();
    for (let i = 0; i < 8; i++) { clock.t += 5_000; await blue.lease.tick(); }
    expect(blue.takeovers).toEqual([]);
  });

  it('a claim retried after a database outage on start still classifies the takeover', async () => {
    const store = new MemoryLease();
    store.row = { holderId: 'old-host', heartbeatAt: new Date(-120_000), claimedAt: new Date(-3_600_000) };
    store.down = true;
    const clock = { t: 0 };
    const green = orchestrator(store, 'green', clock);
    await green.lease.start(); green.lease.stop();
    store.down = false;
    clock.t += 5_000;
    await green.lease.tick();
    expect(green.takeovers).toMatchObject([{ kind: 'unplanned', via: 'retry', silenceMs: 125_000, expiredMs: 95_000 }]);
  });
});

describe('leaseConfigFromEnv', () => {
  it('is off unless ORCHESTRATOR_LEASE=true', () => {
    expect(leaseConfigFromEnv({})).toBeNull();
    expect(leaseConfigFromEnv({ ORCHESTRATOR_LEASE: '1' })).toBeNull();
  });

  it('defaults, and never lets the stale window drop under three heartbeats', () => {
    expect(leaseConfigFromEnv({ ORCHESTRATOR_LEASE: 'true' })).toEqual({ heartbeatMs: 5_000, staleMs: 30_000, drainGraceMs: 45_000, drainBrowserDelayMs: 1_500 });
    expect(leaseConfigFromEnv({ ORCHESTRATOR_LEASE: 'true', ORCHESTRATOR_LEASE_HEARTBEAT_MS: '20000', ORCHESTRATOR_LEASE_STALE_MS: '10000' }))
      .toMatchObject({ heartbeatMs: 20_000, staleMs: 60_000 });
  });
});
