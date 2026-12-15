// A spawned session removed by hand retires its spawn, behind chat-agents-panel-enabled.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  agentSpawn: { findMany: vi.fn(), updateMany: vi.fn() },
  user: { findUnique: vi.fn() },
}));
vi.mock('../db', () => ({ prisma }));
const ld = vi.hoisted(() => ({ on: true }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: vi.fn(async () => ld.on) }));
vi.mock('./chatAgents', () => ({ CHAT_AGENTS_PANEL_FLAG: 'chat-agents-panel-enabled' }));
const events = vi.hoisted(() => ({ record: vi.fn(async () => {}) }));
vi.mock('./spawnEvents', () => ({ recordSpawnEvent: events.record }));

import { retireSpawnsOfRemoved, spawnsOfWorkstream } from './spawnRemoved';

const now = new Date('2026-11-25T12:00:00Z');
const ended = new Date('2026-11-25T11:00:00Z');
const ws = { id: 'w1', name: 'add-tests' };

beforeEach(() => {
  vi.clearAllMocks();
  ld.on = true;
  prisma.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'j@example.com' });
  prisma.agentSpawn.updateMany.mockResolvedValue({ count: 1 });
  prisma.agentSpawn.findMany.mockResolvedValue([
    { id: 's1', rootSpawnId: 's1', childInstanceId: 'box1', endedAt: null, parkedAt: null },
    { id: 's2', rootSpawnId: 's1', childInstanceId: 'box1', endedAt: ended, parkedAt: ended },
  ]);
});

describe('retiring the spawns of a removed workstream', () => {
  it('finds them by the id they recorded, or by name for an older spawn', () => {
    expect(spawnsOfWorkstream('u1', 'p1', ws)).toEqual({
      userId: 'u1', childProjectId: 'p1', retiredAt: null,
      OR: [{ childWorkstreamId: 'w1' }, { childWorkstreamId: null, childWorkstream: 'add-tests' }],
    });
  });

  it('retires each one still unretired, keeping an end it already had, and records why', async () => {
    expect(await retireSpawnsOfRemoved('u1', 'p1', ws, now)).toBe(2);
    expect(prisma.agentSpawn.updateMany.mock.calls.map(c => c[0])).toEqual([
      { where: { id: 's1', retiredAt: null }, data: { retiredAt: now, endedAt: now, parkedAt: now, keptReason: null } },
      { where: { id: 's2', retiredAt: null }, data: { retiredAt: now, endedAt: ended, parkedAt: ended, keptReason: null } },
    ]);
    expect(events.record).toHaveBeenCalledWith(expect.objectContaining({ kind: 'retired', spawnId: 's1', reason: 'owner', detail: { why: 'removed' } }));
    expect(events.record).toHaveBeenCalledTimes(2);
  });

  it('records nothing for one a retire got to first', async () => {
    prisma.agentSpawn.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await retireSpawnsOfRemoved('u1', 'p1', ws, now)).toBe(1);
    expect(events.record).toHaveBeenCalledTimes(1);
  });

  it('changes nothing with chat-agents-panel-enabled off', async () => {
    ld.on = false;
    expect(await retireSpawnsOfRemoved('u1', 'p1', ws, now)).toBe(0);
    expect(prisma.agentSpawn.updateMany).not.toHaveBeenCalled();
  });

  it('reads no flag for a workstream nothing spawned, and never throws', async () => {
    prisma.agentSpawn.findMany.mockResolvedValueOnce([]);
    expect(await retireSpawnsOfRemoved('u1', 'p1', ws, now)).toBe(0);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    prisma.agentSpawn.findMany.mockRejectedValueOnce(new Error('db down'));
    await expect(retireSpawnsOfRemoved('u1', 'p1', ws, now)).resolves.toBe(0);
  });
});
