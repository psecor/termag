import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setWorkspaceChangeCallback } from '../services/workspaceEvents';

/**
 * Archiving a project tells the owner's tabs (services/workspaceEvents.ts),
 * whichever caller asked: the cookie route, the CLI, the simple UI or a spawn.
 */

const project = {
  id: 'p1', name: 'askproj', kind: 'standard', instanceId: 'i1', userId: 'u1',
  workflows: [{ type: 'agent', provider: 'claude', workstream: { name: 'main' } }],
  workstreams: [{ id: 'w1', name: 'main' }],
};
const prisma = {
  project: { findFirst: vi.fn(), findMany: vi.fn(async () => []), update: vi.fn(async () => ({})) },
  workflow: { deleteMany: vi.fn(async () => ({ count: 1 })) },
  automationRun: { findFirst: vi.fn(async () => null) },
};
const revokeChats = vi.fn(async (): Promise<string | null> => null);

vi.mock('../db', () => ({ prisma }));
vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn(), requireAuthOrAgentToken: vi.fn() }));
vi.mock('../slack/channels', () => ({ createProjectChannel: vi.fn() }));
vi.mock('../slack/lts', () => ({ setNotificationTarget: vi.fn() }));
vi.mock('../services/status', () => ({
  setStatus: vi.fn(), moveStatus: vi.fn(), notifyStatusChange: vi.fn(), getAllStatuses: () => new Map(),
}));
vi.mock('../services/agentRegistry', () => ({
  isAgentConnected: vi.fn(() => true),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async () => ({})),
  sendToAgent: vi.fn(),
}));
vi.mock('../services/agentRuntime', () => ({
  ensureAgentSessionsAndLaunch: vi.fn(),
  resolveAgentProvider: (p: string) => p,
  stopAgentSessions: vi.fn(async () => {}),
  stopTerminalSlots: vi.fn(async () => {}),
}));
vi.mock('../services/chatRevoke', () => ({ revokeChats }));

const { archiveOwnedProject } = await import('./projects');
const user = { id: 'u1', unixUsername: 'alice', defaultAgentProvider: 'claude' } as unknown as Express.User;
const changed = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  prisma.project.findFirst.mockResolvedValue(project);
  setWorkspaceChangeCallback(changed);
});
afterEach(() => setWorkspaceChangeCallback(null));

describe('archiveOwnedProject', () => {
  it('tells the owner the project list changed', async () => {
    expect((await archiveOwnedProject(user, 'p1')).status).toBe(200);
    expect(prisma.project.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { archived: true } });
    expect(changed.mock.calls).toEqual([['u1', 'projects']]);
  });

  it('hands the chat revoke each workstream\'s id and name, so a refusal can name it', async () => {
    await archiveOwnedProject(user, 'p1');
    expect(revokeChats).toHaveBeenCalledWith(expect.any(Function), true, 'p1', [{ id: 'w1', name: 'main' }]);
  });

  it('says nothing when the project is missing or a chat turn blocks the archive', async () => {
    prisma.project.findFirst.mockResolvedValueOnce(null);
    expect((await archiveOwnedProject(user, 'p1')).status).toBe(404);
    revokeChats.mockResolvedValueOnce('A chat turn is still running');
    expect((await archiveOwnedProject(user, 'p1')).status).toBe(409);
    expect(changed).not.toHaveBeenCalled();
  });

  it("a box credential archives its own box's automation and checkouts when none is on another box", async () => {
    const automation = { ...project, id: 'home', name: 'nightly', kind: 'automation', workflows: [], workstreams: [] };
    const local = { ...automation, id: 'c1', name: 'auto-a1', kind: 'automation-checkout' };
    prisma.project.findFirst.mockResolvedValueOnce(automation);
    prisma.project.findMany.mockResolvedValueOnce([local]);
    expect((await archiveOwnedProject(user, 'home', { boxScope: 'i1' })).status).toBe(200);
    const archived = prisma.project.update.mock.calls.map((c: unknown[]) => (c[0] as { where: { id: string } }).where.id);
    expect(archived).toEqual(['home', 'c1']);
  });

  it('a box credential cannot archive an automation whose home project is on another box', async () => {
    prisma.project.findFirst.mockResolvedValueOnce({ ...project, id: 'home', kind: 'automation' });
    expect((await archiveOwnedProject(user, 'home', { boxScope: 'i2' })).status).toBe(404);
    expect(prisma.project.update).not.toHaveBeenCalled();
  });

  it("refuses a box-scoped archive that would leave a checkout on another box: the local token cannot close its previews or turns", async () => {
    const automation = { ...project, id: 'home', name: 'nightly', kind: 'automation', workflows: [], workstreams: [] };
    const local = { ...automation, id: 'c1', name: 'auto-b1', kind: 'automation-checkout' };
    const remote = { ...automation, id: 'c2', name: 'auto-a1', kind: 'automation-checkout', instanceId: 'i2' };
    prisma.project.findFirst.mockResolvedValueOnce(automation);
    prisma.project.findMany.mockResolvedValueOnce([local, remote]);
    expect((await archiveOwnedProject(user, 'home', { boxScope: 'i1' })).status).toBe(409);
    // No run needs to be live: a checkout left unarchived on another box keeps its guest previews open (the
    // guest gate is only that row's archived flag) and any chat running there, neither of which this token ends.
    expect(prisma.project.update).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });
});
