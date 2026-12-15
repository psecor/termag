import { beforeEach, describe, expect, it, vi } from 'vitest';

// The orchestrator_leases row, in memory, with Postgres's updateMany matching,
// so the store's compare-and-set on the drain mark is exercised as written.
const db = vi.hoisted(() => {
  type Row = {
    id: string;
    holderId: string;
    holderLabel: string;
    claimedAt: Date;
    heartbeatAt: Date;
    releasedBy: string | null;
    displacedBy: string | null;
  };
  const state: { row: Row | null; writes: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> } = { row: null, writes: [] };
  const matches = (where: Record<string, unknown>, r: Row) => Object.entries(where).every(([key, want]) => {
    const value = (r as unknown as Record<string, unknown>)[key];
    if (want && typeof want === 'object') {
      if ('lt' in want) return (value as Date) < (want as { lt: Date }).lt;
      if ('not' in want) return value !== (want as { not: unknown }).not;
    }
    return value === want;
  });
  const orchestratorLease = {
    findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, true> }) => {
      if (!state.row || state.row.id !== where.id) return null;
      if (!select) return { ...state.row };
      return Object.fromEntries(Object.keys(select).map(key => [key, (state.row as unknown as Record<string, unknown>)[key]]));
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      state.writes.push({ where, data });
      if (!state.row || !matches(where, state.row)) return { count: 0 };
      Object.assign(state.row, data);
      return { count: 1 };
    },
    createMany: async ({ data }: { data: Array<Partial<Row>> }) => {
      state.writes.push({ where: {}, data: data[0] });
      if (state.row) return { count: 0 };
      state.row = { releasedBy: null, displacedBy: null, ...data[0] } as Row;
      return { count: 1 };
    },
    upsert: async ({ create, update }: { create: Row; update: Partial<Row> }) => {
      state.writes.push({ where: {}, data: update });
      state.row = state.row ? Object.assign(state.row, update) : { ...create };
    },
  };
  return { state, orchestratorLease };
});
vi.mock('../db', () => ({ prisma: { orchestratorLease: db.orchestratorLease } }));

import { prismaLeaseStore } from './orchestratorLeasePrisma';

const at = (s: number) => new Date(s * 1_000);

describe('prismaLeaseStore drain marks', () => {
  beforeEach(() => {
    db.state.row = null;
    db.state.writes = [];
  });

  it('records the displaced holder on the claim, and only that holder can mark the drain', async () => {
    expect(await prismaLeaseStore.claimIfOlder('a', 'a', at(1), at(1))).toEqual({ taken: true, displaced: null });
    expect(await prismaLeaseStore.claimIfOlder('b', 'b', at(2), at(2))).toMatchObject({ taken: true, displaced: { holderId: 'a', label: 'a' } });
    expect(await prismaLeaseStore.claimIfOlder('c', 'c', at(3), at(3))).toMatchObject({ taken: true, displaced: { holderId: 'b', label: 'b' } });
    expect(db.state.row?.holderId).toBe('c');
    expect(db.state.row?.displacedBy).toBe('b');

    // a was displaced two claims ago: its late drain must not replace b's mark.
    expect(await prismaLeaseStore.release('a')).toBe(false);
    expect(db.state.row?.releasedBy).toBeNull();
    expect(await prismaLeaseStore.release('b')).toBe(true);
    expect(db.state.row?.releasedBy).toBe('b');
    // A retry after the mark landed reports it there, not a failure.
    expect(await prismaLeaseStore.release('b')).toBe(true);
  });

  it('a claim that loses the row to another one re-reads and names the holder it actually displaced', async () => {
    await prismaLeaseStore.claimIfOlder('a', 'a', at(1), at(1));
    // b's read sees a; another process's claim (x, started at 25 s) wins the update.
    const realUpdate = db.orchestratorLease.updateMany;
    db.orchestratorLease.updateMany = async (args) => {
      if (db.state.row?.holderId === 'a') {
        Object.assign(db.state.row, { holderId: 'x', claimedAt: at(25), releasedBy: null, displacedBy: 'a' });
        return { count: 0 };
      }
      return realUpdate(args);
    };
    // The claim reports x, the holder it really displaced, not the a it read first.
    expect(await prismaLeaseStore.claimIfOlder('b', 'b', at(30), at(30))).toMatchObject({ taken: true, displaced: { holderId: 'x' } });
    expect(db.state.row?.holderId).toBe('b');
    expect(db.state.row?.displacedBy).toBe('x');
    db.orchestratorLease.updateMany = realUpdate;
    // And x, the holder b really displaced, may mark the drain; a may not.
    expect(await prismaLeaseStore.release('x')).toBe(true);
    expect(db.state.row?.releasedBy).toBe('x');
    expect(await prismaLeaseStore.release('a')).toBe(false);
  });

  it('a stale reclaim sets the predecessor from the row it read', async () => {
    await prismaLeaseStore.claimIfOlder('a', 'a', at(1), at(1));
    const staleBefore = at(60);
    expect(await prismaLeaseStore.reclaimIfStale('b', 'b', at(100), staleBefore, at(100))).toMatchObject({ taken: true, displaced: { holderId: 'a', label: 'a' } });
    expect(db.state.row?.holderId).toBe('b');
    expect(db.state.row?.displacedBy).toBe('a');
    expect(await prismaLeaseStore.release('a')).toBe(true);
    expect(db.state.row?.releasedBy).toBe('a');
  });
});
