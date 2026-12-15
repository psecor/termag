/**
 * `termag launch` against the database (routes/cliLaunchPrisma.ts), with the database and the
 * routes it reuses mocked: the flag it reads, and the calling session as the launch sees it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  project: { findUnique: vi.fn(), findMany: vi.fn() },
  workstream: { findUnique: vi.fn() },
  instance: { findUnique: vi.fn() },
}));
const checkedSender = vi.hoisted(() => vi.fn());
const boolVariation = vi.hoisted(() => vi.fn());

vi.mock('../db', () => ({ prisma: db }));
vi.mock('./cliSendPrisma', () => ({ checkedSender }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation }));
vi.mock('./cliLifecyclePrisma', () => ({ fullUser: async (u: { id: string }) => u }));
vi.mock('./projects', () => ({ createProjectFor: vi.fn() }));
vi.mock('./chat', () => ({ chatSendFor: vi.fn() }));
vi.mock('./boxPlacement', () => ({ boxPlacementFor: vi.fn() }));

const { prismaCliLaunch, prismaLaunchDeps } = await import('./cliLaunchPrisma');

const user = { id: 'alice', googleEmail: 'alice@example.com', unixUsername: 'alice', displayName: 'Alice' };
const BOX = { kind: 'box' as const, boxId: 'i-a1' };
const sender = { projectId: 'p1', workstream: 'main' };

beforeEach(() => {
  vi.clearAllMocks();
  checkedSender.mockResolvedValue({ workstreamId: 'w1', workstream: 'main', projectId: 'p1', name: 'b/p@main', title: null, box: null, chat: true });
  db.project.findUnique.mockResolvedValue({
    instanceId: 'i-a1', environmentId: null, layout: 'repo', repoUrl: 'https://github.com/acme/widgets', repoDefaultBranch: 'main',
    repos: [],
    userProject: { id: 'up1', name: 'Widgets', archivedAt: null, repos: [{ url: 'https://github.com/acme/widgets', defaultBranch: 'main' }] },
  });
  db.workstream.findUnique.mockResolvedValue({ workflows: [{ provider: 'claude-chat', backend: null, model: 'opus', effort: null }] });
});

describe('prismaCliLaunch.enabled', () => {
  it('reads chat-agents-panel-enabled for the caller, off by default', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'alice' });
    boolVariation.mockResolvedValue(true);
    expect(await prismaCliLaunch.enabled(user)).toBe(true);
    expect(boolVariation).toHaveBeenCalledWith('chat-agents-panel-enabled', { id: 'alice' }, false);
    db.user.findUnique.mockResolvedValue(null);
    expect(await prismaCliLaunch.enabled(user)).toBe(false);
  });
});

describe('the caller', () => {
  it('is the checked sending session, with its project and model', async () => {
    const c = await prismaLaunchDeps.caller(user as never, BOX, sender);
    expect(checkedSender).toHaveBeenCalledWith(user, BOX, sender);
    expect(c).toEqual({
      projectId: 'p1', workstream: 'main', instanceId: 'i-a1', environmentId: null, layout: 'repo',
      repoUrl: 'https://github.com/acme/widgets', repoDefaultBranch: 'main', repos: [],
      userProject: { id: 'up1', name: 'Widgets', archived: false, repos: [{ url: 'https://github.com/acme/widgets', defaultBranch: 'main' }] },
      agent: { provider: 'claude-chat', backend: null, model: 'opus', effort: null },
    });
    db.workstream.findUnique.mockResolvedValue({ workflows: [] });
    expect((await prismaLaunchDeps.caller(user as never, BOX, sender))?.agent).toBeNull();
  });

  it('reads its repositories\' directory names, and never its trust: a launch hands on none', async () => {
    await prismaLaunchDeps.caller(user as never, BOX, sender);
    const select = db.project.findUnique.mock.calls[0][0].select;
    expect(select).not.toHaveProperty('chatTrustedAt');
    expect(db.workstream.findUnique.mock.calls[0][0].select).not.toHaveProperty('chatReadOnly');
    expect(select.repos.select).toMatchObject({ url: true, defaultBranch: true, name: true });
  });

  it('is none when the sender is not a session of the caller\'s own', async () => {
    checkedSender.mockResolvedValue(null);
    expect(await prismaLaunchDeps.caller(user as never, BOX, sender)).toBeNull();
    expect(db.project.findUnique).not.toHaveBeenCalled();
  });
});

describe('the create', () => {
  it('is always a fresh checkout: never an archived one brought back by name', async () => {
    const { createProjectFor } = await import('./projects');
    vi.mocked(createProjectFor).mockResolvedValue({ status: 201, body: {} });
    await prismaLaunchDeps.createProject(user as never, { name: 'scratch' });
    expect(createProjectFor).toHaveBeenCalledWith(user, { name: 'scratch' }, { fresh: true });
  });
});
