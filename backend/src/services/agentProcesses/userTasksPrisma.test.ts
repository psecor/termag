import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));
vi.mock('./processesPrisma', () => ({ prismaProcessSpaces: { role: async () => 'editor' } }));
vi.mock('../spaces/spacesRuntime', () => ({ spaceStore: {} }));
const flag = vi.hoisted(() => ({ read: vi.fn(async (): Promise<boolean | null> => true) }));
vi.mock('../agentProcessesFlag', () => ({ agentProcessesEnabled: () => true, agentProcessesEnabledOrUnknown: flag.read }));

import { prisma } from '../../db';
import { spaceStore } from '../spaces/spacesRuntime';
import { feedEnabledFor, FlagUnknown, inPages, LOCKED_TURNS_MAX, LOCK_WAIT_MS, PAGE, prismaNeedsYouStore } from './userTasksPrisma';
import { TurnBusyError } from './userTasks';

describe('inPages', () => {
  it('reads every row, a page at a time in id order, past one page', async () => {
    const rows = Array.from({ length: PAGE * 2 + 37 }, (_, i) => ({ id: `r${String(i).padStart(5, '0')}` }));
    const page = vi.fn(async (c: { cursor?: { id: string }; skip?: number }) => {
      const from = c.cursor ? rows.findIndex((r) => r.id === c.cursor!.id) + (c.skip ?? 0) : 0;
      return rows.slice(from, from + PAGE);
    });
    expect(await inPages(page)).toEqual(rows);
    expect(page).toHaveBeenCalledTimes(3);
  });

  it('stops after a short or empty first page', async () => {
    expect(await inPages(async () => [])).toEqual([]);
    const page = vi.fn(async () => [{ id: 'a' }]);
    expect(await inPages(page)).toEqual([{ id: 'a' }]);
    expect(page).toHaveBeenCalledTimes(1);
  });
});

describe('processes of a deleted files space', () => {
  const row = (id: string, space: { name: string; deletedAt: Date | null } | null) => ({
    id, userProjectId: 'P1', spaceId: `s_${id}`, slug: id, engineKey: `k_${id}`, tenantId: 'P1', deployedVersionId: null, suspendedAt: null,
    createdById: 'u1', createdAt: new Date(0), space,
  });
  const rows = [row('live', { name: 'shop', deletedAt: null }), row('deleted', { name: 'deleted:x', deletedAt: new Date(1) }), row('missing', null)];

  it("lists only the project's processes whose files space exists, as the process routes do", async () => {
    (prisma as unknown as Record<string, unknown>).agentProcess = { findMany: vi.fn(async () => rows) };
    expect((await prismaNeedsYouStore.processesOf(['P1'])).map((p) => p.id)).toEqual(['live']);
  });

  it('finds a process by its engine key only while its files space exists', async () => {
    const byKey = new Map(rows.map((r) => [r.engineKey, r]));
    (prisma as unknown as Record<string, unknown>).agentProcess = { findUnique: vi.fn(async ({ where }: { where: { engineKey: string } }) => byKey.get(where.engineKey) ?? null) };
    expect((await prismaNeedsYouStore.processByEngineKey('k_live'))?.id).toBe('live');
    expect(await prismaNeedsYouStore.processByEngineKey('k_deleted')).toBeNull();
    expect(await prismaNeedsYouStore.processByEngineKey('k_missing')).toBeNull();
  });
});

describe("an item's lock across replicas", () => {
  const withTransaction = (tx: Record<string, unknown>, onStart?: () => void, onEnd?: () => void) => {
    (prisma as unknown as Record<string, unknown>).$transaction = async (cb: (t: unknown) => Promise<unknown>) => { onStart?.(); try { return await cb(tx); } finally { onEnd?.(); } };
  };

  it('holds no more than a few database connections at a time, however many items change at once', async () => {
    let active = 0, peak = 0;
    withTransaction({ $executeRaw: async () => 1, $executeRawUnsafe: async () => 1 }, () => { peak = Math.max(peak, ++active); }, () => { active--; });
    await Promise.all(Array.from({ length: 10 }, (_, i) => prismaNeedsYouStore.withLock!(`k${i}`, async () => { await new Promise((r) => setTimeout(r, 3)); return i; })));
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(LOCKED_TURNS_MAX);
  });

  it("gives a turn that can't get the lock in time as a busy refusal, not a failure", async () => {
    const sql: string[] = [];
    withTransaction({
      $executeRawUnsafe: async (q: string) => { sql.push(q); return 1; },
      $executeRaw: async () => { throw new Error('Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`'); },
    });
    await expect(prismaNeedsYouStore.withLock!('k', async () => 'ran')).rejects.toBeInstanceOf(TurnBusyError);
    expect(sql.join(';')).toMatch(/lock_timeout/);
  });

  it('runs the turn once it has the lock, and gives its result', async () => {
    withTransaction({ $executeRaw: async () => 1, $executeRawUnsafe: async () => 1 });
    expect(await prismaNeedsYouStore.withLock!('k', async () => 'ran')).toBe('ran');
  });
});

describe('the lock queue and its refusals', () => {
  it("gives a turn that can't get a lock slot in time as a busy refusal, and never runs it", async () => {
    vi.useFakeTimers();
    try {
      (prisma as unknown as Record<string, unknown>).$transaction = (cb: (t: unknown) => Promise<unknown>) => cb({ $executeRaw: async () => 1, $executeRawUnsafe: async () => 1 });
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const holders = Array.from({ length: LOCKED_TURNS_MAX }, (_, i) => prismaNeedsYouStore.withLock!(`held${i}`, () => held));
      const ran = vi.fn();
      const waiting = prismaNeedsYouStore.withLock!('waits', async () => { ran(); });
      const outcome = expect(waiting).rejects.toBeInstanceOf(TurnBusyError);
      await vi.advanceTimersByTimeAsync(LOCK_WAIT_MS + 1);
      await outcome;
      expect(ran).not.toHaveBeenCalled();
      release();
      await Promise.all(holders);
    } finally { vi.useRealTimers(); }
  });

  it("leaves an error from inside the turn alone, even a pool timeout, since the change may already have been made", async () => {
    (prisma as unknown as Record<string, unknown>).$transaction = (cb: (t: unknown) => Promise<unknown>) => cb({ $executeRaw: async () => 1, $executeRawUnsafe: async () => 1 });
    const poolTimeout = new Error('Timed out fetching a new connection from the connection pool.');
    const err = await prismaNeedsYouStore.withLock!('k', async () => { throw poolTimeout; }).catch((e) => e);
    expect(err).toBe(poolTimeout);
  });

  it("gives a connection the pool couldn't spare in time as a busy refusal too", async () => {
    (prisma as unknown as Record<string, unknown>).$transaction = async () => {
      throw Object.assign(new Error('Transaction API error: Unable to start a transaction in the given time.'), { code: 'P2028' });
    };
    await expect(prismaNeedsYouStore.withLock!('k', async () => 'ran')).rejects.toBeInstanceOf(TurnBusyError);
  });
});

describe("the feed's read of agent-processes-enabled", () => {
  const person = { id: 'u1' };
  it('is the flag, when the flag source answered', async () => {
    (spaceStore as unknown as Record<string, unknown>).ldUser = async () => person;
    flag.read.mockResolvedValueOnce(false);
    expect(await feedEnabledFor('u1')).toBe(false);
    flag.read.mockResolvedValueOnce(true);
    expect(await feedEnabledFor('u1')).toBe(true);
  });

  it("is unknown, not off, when the flag source hasn't answered (not started, or closing) or the person isn't found", async () => {
    (spaceStore as unknown as Record<string, unknown>).ldUser = async () => person;
    flag.read.mockResolvedValueOnce(null);
    await expect(feedEnabledFor('u1')).rejects.toBeInstanceOf(FlagUnknown);
    (spaceStore as unknown as Record<string, unknown>).ldUser = async () => null;
    await expect(feedEnabledFor('u1')).rejects.toBeInstanceOf(FlagUnknown);
  });
});
