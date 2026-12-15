import { describe, expect, it, vi } from 'vitest';
import { prismaSeatSampleStore } from './seatSampleStore';

const sample = (usedUsd: number, readAt: string) => ({ usedUsd, limitUsd: 7000, limitReached: false, currency: 'USD', readAt: new Date(readAt) });

function fakePrisma(createError?: unknown) {
  return {
    seatSpendSample: {
      create: createError ? vi.fn().mockRejectedValue(createError) : vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    user: { findUnique: vi.fn() },
  };
}

describe('prismaSeatSampleStore', () => {
  it('adds a sample, and keeps the first of two with the same readAt (P2002)', async () => {
    const p = fakePrisma();
    await prismaSeatSampleStore(p as never).addSample('u1', sample(5, '2026-11-23T20:00:00Z'));
    expect(p.seatSpendSample.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'u1', usedUsd: 5, readAt: new Date('2026-11-23T20:00:00Z') }) });
    const dup = fakePrisma(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(prismaSeatSampleStore(dup as never).addSample('u1', sample(5, '2026-11-23T20:00:00Z'))).resolves.toBeUndefined();
    const broken = fakePrisma(new Error('db down'));
    await expect(prismaSeatSampleStore(broken as never).addSample('u1', sample(5, '2026-11-23T20:00:00Z'))).rejects.toThrow('db down');
  });
  it('reads a person\'s samples since a time, oldest first, and prunes before one', async () => {
    const p = fakePrisma();
    const store = prismaSeatSampleStore(p as never);
    const since = new Date('2026-11-01T00:00:00Z');
    await store.samplesSince('u1', since);
    expect(p.seatSpendSample.findMany).toHaveBeenCalledWith({ where: { userId: 'u1', readAt: { gte: since } }, orderBy: { readAt: 'asc' } });
    await store.prune('u1', since);
    expect(p.seatSpendSample.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', readAt: { lt: since } } });
  });
});
