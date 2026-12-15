import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  agentSpawn: { updateMany: vi.fn(async () => ({ count: 1 })), findMany: vi.fn(), update: vi.fn(async () => ({})) },
  agentThread: { count: vi.fn(async () => 0), updateMany: vi.fn(async () => ({ count: 1 })) },
  user: { findUnique: vi.fn(), update: vi.fn(async () => ({})) },
}));
vi.mock('../db', () => ({ prisma }));
const ld = vi.hoisted(() => ({ on: false }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: vi.fn(async () => ld.on) }));
vi.mock('./chatAgents', () => ({ CHAT_AGENTS_PANEL_FLAG: 'chat-agents-panel-enabled' }));

import { renameSpawnProject, renameSpawnWorkstream } from './spawnRenames';

const user = { id: 'u1', unixUsername: 'me' };

describe('carrying renames into agent_spawns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ld.on = false;
    prisma.agentThread.count.mockResolvedValue(0);
    prisma.agentSpawn.findMany.mockResolvedValue([{ id: 's1', parentWorkstream: 'new', parentRole: 'agent' }]);
    prisma.user.findUnique.mockResolvedValue({ spawnOrphanHome: { projectId: 'p1', workstream: 'old' } });
  });

  it('renames a workstream wherever a spawn names it: child, parent, foster, orphan home', async () => {
    await renameSpawnWorkstream(user, { id: 'p1', name: 'proj' }, 'old', 'new');
    expect(prisma.agentSpawn.updateMany.mock.calls.map(c => c[0])).toEqual([
      { where: { userId: 'u1', childProjectId: 'p1', childWorkstream: 'old' }, data: { childWorkstream: 'new' } },
      { where: { userId: 'u1', parentProjectId: 'p1', parentWorkstream: 'old' }, data: { parentWorkstream: 'new' } },
      { where: { userId: 'u1', fosterProjectId: 'p1', fosterWorkstream: 'old' }, data: { fosterWorkstream: 'new' } },
    ]);
    expect(prisma.agentSpawn.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { parentSession: 'me-proj-new-agent' } });
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { spawnOrphanHome: { projectId: 'p1', workstream: 'new' } } });
  });

  it('renames a project\'s child name and its parents\' sessions', async () => {
    prisma.agentSpawn.findMany.mockResolvedValue([{ id: 's1', parentWorkstream: 'main', parentRole: 'agent' }]);
    await renameSpawnProject(user, 'p1', 'renamed');
    expect(prisma.agentSpawn.updateMany.mock.calls[0][0]).toEqual({ where: { userId: 'u1', childProjectId: 'p1' }, data: { childProjectName: 'renamed' } });
    expect(prisma.agentSpawn.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { parentSession: 'me-renamed-agent' } });
  });

  it("moves the session's asks to its new name, with chat-agents-panel-enabled on", async () => {
    prisma.agentThread.count.mockResolvedValue(2);
    ld.on = true;
    await renameSpawnWorkstream(user, { id: 'p1', name: 'proj' }, 'old', 'new');
    const where = { originUserId: 'u1', parentProjectId: 'p1', parentWorkstream: 'old' };
    expect(prisma.agentThread.count).toHaveBeenCalledWith({ where });
    expect(prisma.agentThread.updateMany).toHaveBeenCalledWith({ where, data: { parentWorkstream: 'new' } });
  });

  it('moves only the asks sent since the renamed workstream was made, not an earlier holder of its name (Devin, #2380)', async () => {
    prisma.agentThread.count.mockResolvedValue(1);
    ld.on = true;
    const since = new Date('2026-11-25T10:00:00Z');
    await renameSpawnWorkstream(user, { id: 'p1', name: 'proj' }, 'old', 'new', { since });
    const where = { originUserId: 'u1', parentProjectId: 'p1', parentWorkstream: 'old', createdAt: { gte: since } };
    expect(prisma.agentThread.count).toHaveBeenCalledWith({ where });
    expect(prisma.agentThread.updateMany).toHaveBeenCalledWith({ where, data: { parentWorkstream: 'new' } });
  });

  it("leaves the asks with the flag off, and reads no flag for a session that sent none", async () => {
    prisma.agentThread.count.mockResolvedValue(2);
    ld.on = false;
    await renameSpawnWorkstream(user, { id: 'p1', name: 'proj' }, 'old', 'new');
    expect(prisma.agentThread.updateMany).not.toHaveBeenCalled();
    prisma.agentThread.count.mockResolvedValue(0);
    ld.on = true;
    const { boolVariation } = await import('./featureFlags');
    vi.mocked(boolVariation).mockClear();
    await renameSpawnWorkstream(user, { id: 'p1', name: 'proj' }, 'old', 'new');
    expect(boolVariation).not.toHaveBeenCalled();
    expect(prisma.agentThread.updateMany).not.toHaveBeenCalled();
  });

  it('never fails the rename', async () => {
    prisma.agentSpawn.updateMany.mockRejectedValueOnce(new Error('db down'));
    await expect(renameSpawnWorkstream(user, { id: 'p1', name: 'proj' }, 'old', 'new')).resolves.toBeUndefined();
    prisma.agentThread.count.mockRejectedValueOnce(new Error('db down'));
    await expect(renameSpawnWorkstream(user, { id: 'p1', name: 'proj' }, 'old', 'new')).resolves.toBeUndefined();
  });
});
