import { beforeEach, describe, expect, it, vi } from 'vitest';

// The desktop's workstreams (POST/DELETE /api/cli/v1/projects/:id/workstreams):
// made with agent claude-chat whatever main runs,
// so the workstream has its tmux pair in the worktree (where a desktop
// thread's status is filed) and nothing interactive in its pane; removed the
// way t3 removes a worktree, keeping the branch.
vi.mock('../db', () => ({
  prisma: {
    project: { findFirst: vi.fn() },
    workstream: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(async () => []), count: vi.fn(async () => 0), create: vi.fn(), update: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) },
    workflow: { findMany: vi.fn(), create: vi.fn(async () => ({})) },
    automationRun: { updateMany: vi.fn(async () => ({ count: 0 })) },
  },
}));
vi.mock('../services/agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  projectAgentCapabilities: vi.fn(() => []),
  sendForProject: vi.fn(async () => ({})),
  // routes/workstreams.ts classifies a failed removal with `instanceof AgentTransportError`.
  AgentTransportError: class AgentTransportError extends Error {
    constructor(message: string) { super(message); this.name = 'AgentTransportError'; }
  },
}));
vi.mock('../services/agentRuntime', () => ({
  ensureAgentSessionsAndLaunch: vi.fn(async () => 'launched'),
  stopAgentSessions: vi.fn(async () => {}),
  stopTerminalSlots: vi.fn(async () => {}),
  stopAgentPane: vi.fn(async () => {}),
  forgetCodexPaneThread: vi.fn(async () => {}),
  resolveAgentProvider: (provider: string | null) => provider ?? 'claude',
}));
vi.mock('../services/chatRevoke', () => ({ revokeChats: vi.fn(async () => null) }));
vi.mock('../services/productEvents', () => ({ recordProductEvent: vi.fn() }));
vi.mock('../slack/channels', () => ({ createChannelFor: vi.fn(async () => null), archiveChannel: vi.fn(async () => {}) }));
vi.mock('../slack/lts', () => ({ setNotificationTarget: vi.fn(), renameNotificationTargets: vi.fn() }));

const { prisma } = await import('../db');
const registry = await import('../services/agentRegistry');
const runtime = await import('../services/agentRuntime');
const { createWorkstreamFor, removeWorkstreamFor } = await import('./workstreams');

const USER = { id: 'u1', unixUsername: 'alice' } as Express.User;
const PROJECT = {
  id: 'p1', userId: 'u1', name: 'sample', kind: 'normal', instanceId: 'box1', setupStatus: 'none', repoUrl: null,
  user: { unixUsername: 'alice' }, instance: { hostHome: '/home/alice', status: 'ready' },
};
const send = vi.mocked(registry.sendForProject);
const launch = vi.mocked(runtime.ensureAgentSessionsAndLaunch);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.project.findFirst).mockResolvedValue(PROJECT as never);
  vi.mocked(prisma.workstream.findUnique).mockImplementation((async ({ where }: { where: { projectId_name: { name: string } } }) =>
    where.projectId_name.name === 'main' ? { id: 'w-main', name: 'main' } : null) as never);
  vi.mocked(prisma.workstream.create).mockImplementation((async ({ data }: { data: { name: string; branch: string } }) => ({ id: 'w1', ...data })) as never);
  // main runs an interactive Claude in its pane and has a data pair.
  vi.mocked(prisma.workflow.findMany).mockResolvedValue([
    { type: 'agent', provider: 'claude' }, { type: 'data', provider: null },
  ] as never);
});

describe('a workstream the desktop makes', () => {
  it('runs claude-chat in its agent workflow, whatever main runs, and keeps main\'s other workflows', async () => {
    const got = await createWorkstreamFor(USER, 'p1', { name: 't3-0a1b2c3d', baseRef: 'main', provider: 'claude-chat' });
    expect(got.status).toBe(201);
    expect(send).toHaveBeenCalledWith({ userId: 'u1', instanceId: 'box1' }, 'git-worktree-add',
      expect.objectContaining({ worktreeName: 't3-0a1b2c3d', branch: 't3-0a1b2c3d', baseRef: 'main' }), 10_000);
    expect(vi.mocked(prisma.workflow.create).mock.calls.map(([arg]) => arg.data)).toEqual([
      { projectId: 'p1', workstreamId: 'w1', type: 'agent', provider: 'claude-chat', backend: null, model: null, effort: null },
      { projectId: 'p1', workstreamId: 'w1', type: 'data', provider: null, backend: null, model: null, effort: null },
    ]);
    // The pair is started in the worktree: claude-chat creates the sessions and types nothing.
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0][0]).toMatchObject({ provider: 'claude-chat', workstream: 't3-0a1b2c3d', projectName: 'sample' });
  });

  it('gets an agent workflow even when main has none', async () => {
    vi.mocked(prisma.workflow.findMany).mockResolvedValue([] as never);
    await createWorkstreamFor(USER, 'p1', { name: 'fix', provider: 'claude-chat' });
    expect(vi.mocked(prisma.workflow.create).mock.calls.map(([arg]) => arg.data)).toEqual([
      { projectId: 'p1', workstreamId: 'w1', type: 'agent', provider: 'claude-chat', backend: null, model: null, effort: null },
    ]);
    expect(launch.mock.calls[0][0]).toMatchObject({ provider: 'claude-chat', workstream: 'fix' });
  });

  it('is removed keeping its branch when asked, as t3 removes a worktree', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue({
      id: 'w1', name: 't3-0a1b2c3d', branch: 't3-0a1b2c3d', slackChannelId: null,
      project: PROJECT, workflows: [{ type: 'agent', provider: 'claude-chat' }],
    } as never);
    expect((await removeWorkstreamFor(USER, 'p1', 'w1', { force: true, keepBranch: true })).status).toBe(200);
    expect(send).toHaveBeenCalledWith({ userId: 'u1', instanceId: 'box1' }, 'git-worktree-remove',
      { projectDir: '/home/alice/termag/projects/sample', worktreeName: 't3-0a1b2c3d', branch: undefined, force: true });
    expect(prisma.workstream.delete).toHaveBeenCalledWith({ where: { id: 'w1' } });

    send.mockClear();
    await removeWorkstreamFor(USER, 'p1', 'w1', { force: true });
    expect(send).toHaveBeenCalledWith(expect.anything(), 'git-worktree-remove', expect.objectContaining({ branch: 't3-0a1b2c3d' }));
  });

  it('is kept while a Restart\'s continuation runs in its checkout (Bugbot and Devin, #2339)', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue({
      id: 'w1', name: 'fix-login', branch: 'fix-login', slackChannelId: null,
      project: PROJECT, workflows: [{ type: 'agent', provider: 'claude-chat' }],
    } as never);
    vi.mocked(prisma.workstream.count).mockResolvedValueOnce(1);
    const r = await removeWorkstreamFor(USER, 'p1', 'w1', { force: true });
    expect(r.status).toBe(409);
    expect((r.body as { code: string }).code).toBe('has-continuation');
    // Remove, not archive: hiding it from Files keeps it running here (Devin, #2339).
    expect((r.body as { error: string }).error).toMatch(/remove that one first/);
    expect(send).not.toHaveBeenCalledWith(expect.anything(), 'git-worktree-remove', expect.anything());
    expect(prisma.workstream.delete).not.toHaveBeenCalled();
  });

  it('removes a continuation without touching git: its checkout is its source\'s', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue({
      id: 'w3', name: 'fix-login-2', branch: 'fix-login', slackChannelId: null, askThread: null, handoffFromWorkstreamId: 'w1',
      project: PROJECT, workflows: [{ type: 'agent', provider: 'claude-chat' }],
    } as never);
    vi.mocked(prisma.workstream.count).mockResolvedValueOnce(0);
    expect((await removeWorkstreamFor(USER, 'p1', 'w3', { force: true })).status).toBe(200);
    expect(send).not.toHaveBeenCalledWith(expect.anything(), 'git-worktree-remove', expect.anything());
  });
});

describe('a desktop thread\'s chat in the project\'s checkout (services/threadChat.ts)', () => {
  it('is removed without touching git: its checkout and branch are main\'s', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue({
      id: 'w2', name: 'thread-0123456789abcdef', branch: 'main', slackChannelId: null, askThread: null,
      project: PROJECT, workflows: [{ type: 'agent', provider: 'claude-chat' }],
    } as never);
    expect((await removeWorkstreamFor(USER, 'p1', 'w2', { force: true })).status).toBe(200);
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
    expect(prisma.workstream.delete).toHaveBeenCalledWith({ where: { id: 'w2' } });
  });

  it('has a name no worktree may take, termag\'s own callers included', async () => {
    for (const system of [false, true]) {
      const got = await createWorkstreamFor(USER, 'p1', { name: 'thread-0123456789abcdef', system });
      expect(got.status).toBe(400);
      expect((got.body as { error: string }).error).toMatch(/desktop threads/);
    }
    expect(prisma.workstream.create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

// Devin on #2465: a Codex pane's thread record goes only once the removal went
// through; a removal git refuses (a dirty checkout) keeps it for the next relaunch.
describe('a Codex workstream\'s thread record on removal', () => {
  const ROW = { id: 'w1', name: 'fix', branch: 'fix', slackChannelId: null, project: PROJECT, workflows: [{ type: 'agent', provider: 'codex' }] };

  it('is forgotten after the workstream is deleted', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue(ROW as never);
    expect((await removeWorkstreamFor(USER, 'p1', 'w1', { force: true })).status).toBe(200);
    expect(runtime.forgetCodexPaneThread).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', workstream: 'fix', projectName: 'sample' }));
    expect(vi.mocked(prisma.workstream.delete).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(runtime.forgetCodexPaneThread).mock.invocationCallOrder[0]);
  });

  it('is kept when git refuses the removal', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue(ROW as never);
    send.mockImplementation((async (_h: unknown, type: string) => { if (type === 'git-worktree-remove') throw new Error('contains modified or untracked files'); return {}; }) as never);
    expect((await removeWorkstreamFor(USER, 'p1', 'w1', {})).status).toBe(409);
    expect(runtime.forgetCodexPaneThread).not.toHaveBeenCalled();
    expect(prisma.workstream.delete).not.toHaveBeenCalled();
    send.mockImplementation((async () => ({})) as never);
  });
});
