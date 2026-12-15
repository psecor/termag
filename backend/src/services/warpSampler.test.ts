import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../db';
import { recordWarpSample, stopWarpSampler } from './warpSampler';

vi.mock('../db', () => ({ prisma: { warpSample: { upsert: vi.fn() } } }));
vi.mock('./tracing/spans', () => ({ traceSweep: (_name: string, sweep: () => void) => sweep }));

afterEach(async () => {
  await stopWarpSampler();
  vi.clearAllMocks();
});

describe('flow samples', () => {
  it('counts overlapping Labs and chat readings once per user and interval', async () => {
    recordWarpSample('one', 0.1, 60_100);
    recordWarpSample('one', 2.1, 60_900);
    recordWarpSample('one', 1.1, 63_000);
    recordWarpSample('one', 0.5, 65_900);
    recordWarpSample('two', 1.1, 60_900);
    await stopWarpSampler();

    expect(prisma.warpSample.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.warpSample.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: { userId: 'one', bucket: new Date(60_000), sampleCount: 2, activeMs: 5_000, meanWarp: 1.3, maxWarp: 2.1, p95Warp: 2.1 },
    }));
    expect(prisma.warpSample.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: { userId: 'two', bucket: new Date(60_000), sampleCount: 1, activeMs: 5_000, meanWarp: 1.1, maxWarp: 1.1, p95Warp: 1.1 },
    }));
  });

  it('persists each minute separately at the boundary', async () => {
    recordWarpSample('one', 2, 59_999);
    recordWarpSample('one', 0.1, 60_000);
    await stopWarpSampler();
    expect(prisma.warpSample.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.warpSample.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
      create: expect.objectContaining({ bucket: new Date(0), sampleCount: 1, activeMs: 5_000 }),
    }));
    expect(prisma.warpSample.upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
      create: expect.objectContaining({ bucket: new Date(60_000), sampleCount: 1, activeMs: 0 }),
    }));
  });
});
