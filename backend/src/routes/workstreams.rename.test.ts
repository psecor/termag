import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { workstreamsRouter } from './workstreams';
import { prisma } from '../db';
import { projectAgentCapabilities, sendForProject } from '../services/agentRegistry';
import { moveStatus } from '../services/status';
import { renamePollerSession } from '../services/tmuxPoller';
import { afterConversationsMoved, carriesConversations } from '../services/renameConversations';

// A multi-repo project's workstream rename: the
// box moves the workstream root and repairs each repository's worktree in it
// (workspace-move), or the row goes back.
// codex-pane-thread-resume-enabled (services/codexPaneThreadFlag.ts): on here unless a test turns it off.
const threadFlag = vi.hoisted(() => ({ on: true, reads: [] as Array<[string, string | null]> }));
vi.mock('../services/codexPaneThreadFlag', () => ({ codexPaneThreadResumeOn: vi.fn(async (userId: string, instanceId: string | null) => { threadFlag.reads.push([userId, instanceId]); return threadFlag.on; }) }));
vi.mock('../services/tmuxPoller', () => ({ renamePollerSession: vi.fn() }));
vi.mock('../db', () => ({
  prisma: {
    workstream: { findFirst: vi.fn(), findUnique: vi.fn(async () => ({ id: 'ws1', name: 'feature' })), update: vi.fn(async () => ({})) },
    projectRepo: { findMany: vi.fn() },
    agentMessage: { findMany: vi.fn(async () => [{ id: 'm1' }]), updateMany: vi.fn(async () => ({ count: 1 })) },
  },
}));
vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn((req: Request, _res: Response, next: NextFunction) => { req.user = { id: 'u1', unixUsername: 'ada' } as never; next(); }),
}));
vi.mock('../middleware/parkedBox', () => ({ refuseParkedBox: () => (_q: Request, _s: Response, next: NextFunction) => next() }));
vi.mock('../middleware/unreadySetup', () => ({ refuseUnreadySetup: () => (_q: Request, _s: Response, next: NextFunction) => next() }));
vi.mock('../services/agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  projectAgentCapabilities: vi.fn(() => []),
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['codex-pane-thread-v1'] })),
  sendForProject: vi.fn(),
}));
vi.mock('../services/spawnRenames', () => ({ renameSpawnWorkstream: vi.fn(async () => {}) }));
vi.mock('../services/renameConversations', () => ({ carriesConversations: vi.fn(async () => false), afterConversationsMoved: vi.fn() }));
vi.mock('../services/status', () => ({
  setStatus: vi.fn(), notifyStatusChange: vi.fn(), moveStatus: vi.fn(), clearMilestoneTimer: vi.fn(), updateStatusMeta: vi.fn(),
}));
vi.mock('../slack/channels', () => ({ createChannelFor: vi.fn(), archiveChannel: vi.fn() }));
vi.mock('../slack/lts', () => ({ setNotificationTarget: vi.fn(), renameNotificationTargets: vi.fn() }));

interface RouteLayer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } }

const PATH = '/projects/:projectId/workstreams/:id/rename';

async function rename(name: string) {
  const layer = (workstreamsRouter().stack as RouteLayer[]).find(l => l.route?.path === PATH && l.route.methods.post)!;
  let answered!: () => void;
  const done = new Promise<void>(r => { answered = r; });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200, body: undefined as unknown,
    status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
    json: vi.fn(function (this: { body: unknown }, body: unknown) { this.body = body; answered(); return this; }),
  });
  const req = { params: { projectId: 'p1', id: 'ws1' }, query: {}, headers: {}, body: { name } } as unknown as Request;
  for (const { handle } of layer.route!.stack) {
    let advanced = false;
    await handle(req, res as unknown as Response, () => { advanced = true; });
    if (!advanced) break;
  }
  await done;
  return res as typeof res & { body: Record<string, unknown> };
}

const REPOS = [
  { name: 'shop-web', url: 'https://github.com/o/shop-web', position: 0, setupStatus: 'ready' },
  { name: 'shop-api', url: 'https://github.com/o/shop-api', position: 1, setupStatus: 'ready' },
];

function workstreamRow(layout = 'workspace') {
  return {
    id: 'ws1', projectId: 'p1', name: 'fix', branch: 'e2e/fix', askThread: null,
    project: {
      id: 'p1', name: 'shop', kind: 'regular', layout, userId: 'u1', instanceId: 'box1',
      user: { unixUsername: 'ada' }, instance: { hostHome: '/home/ada' },
    },
    workflows: [{ type: 'agent', provider: 'claude' }],
  };
}

const send = vi.mocked(sendForProject);
const rowUpdate = vi.mocked(prisma.workstream.update);

beforeEach(() => {
  threadFlag.on = true;
  threadFlag.reads = [];
  vi.clearAllMocks();
  vi.mocked(prisma.workstream.findFirst).mockResolvedValue(workstreamRow() as never);
  vi.mocked(prisma.projectRepo.findMany).mockResolvedValue(REPOS as never);
  vi.mocked(projectAgentCapabilities).mockReturnValue(['workspace-clone-v1', 'workspace-rename-v1', 'codex-pane-thread-v1']);
  send.mockImplementation(async (_h, command) => (command === 'tmux-rename-session' ? { ok: true, renamed: true } : { ok: true }));
});

describe('POST /api/projects/:projectId/workstreams/:id/rename on a multi-repo project', () => {
  it('has the box move the workstream root and repair every repository, then renames the sessions', async () => {
    const res = await rename('feature');
    expect(res.statusCode).toBe(200);
    const move = send.mock.calls.find(c => c[1] === 'workspace-move')!;
    expect(move[2]).toEqual({
      root: '/home/ada/termag/projects/shop',
      fromDir: '/home/ada/termag/projects/shop/.worktrees/fix',
      toDir: '/home/ada/termag/projects/shop/.worktrees/feature',
      repos: ['shop-web', 'shop-api'],
      guides: [{ dir: '/home/ada/termag/projects/shop/.worktrees/feature', content: expect.stringContaining('# shop / feature\n') }],
    });
    expect((move[2] as { guides: Array<{ content: string }> }).guides[0].content).toContain('a worktree on branch `e2e/fix`');
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-move')).toBe(false);
    // The checkouts ride along, so a Codex pane's thread record stays bound to its worktree (agent/codex-pane-threads.js).
    expect(send).toHaveBeenCalledWith(expect.anything(), 'tmux-rename-session', { from: 'ada-shop-fix-agent', to: 'ada-shop-feature-agent', fromDir: '/home/ada/termag/projects/shop/.worktrees/fix', toDir: '/home/ada/termag/projects/shop/.worktrees/feature' });
    expect(moveStatus).toHaveBeenCalledWith('ada-shop-fix-agent', 'ada-shop-feature-agent', 'box1');
    // A box rename moves the box's pane, not the orchestrator's one the tmux poller reads, so its estimate stays (Devin and Bugbot on #2578).
    expect(renamePollerSession).not.toHaveBeenCalled();
    expect(rowUpdate).toHaveBeenCalledTimes(1);
    // Its asks' finish notices follow it to the new name.
    expect(prisma.agentMessage.findMany).toHaveBeenCalledWith({
      where: { senderUserId: 'u1', notifyProjectId: 'p1', notifyWorkstream: 'fix' }, select: { id: true },
    });
    expect(prisma.agentMessage.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['m1'] } }, data: { notifyWorkstream: 'feature' } });
    // Before the folder moves, so the notice sweep never sees them under a name no row has.
    expect(vi.mocked(prisma.agentMessage.updateMany).mock.invocationCallOrder[0])
      .toBeLessThan(send.mock.invocationCallOrder[send.mock.calls.findIndex(c => c[1] === 'workspace-move')]);
  });

  it('refuses on a box whose agent cannot repair the worktrees, before the row or the folder moves', async () => {
    vi.mocked(projectAgentCapabilities).mockReturnValue(['workspace-clone-v1']);
    const res = await rename('feature');
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('agent_outdated');
    expect(rowUpdate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('puts the row back when the box could not move it, and renames no session', async () => {
    send.mockImplementation(async (_h, command) => {
      if (command === 'workspace-move') throw new Error('git worktree repair failed (shop-api: error: x); nothing was moved');
      return { ok: true };
    });
    const res = await rename('feature');
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('The workstream folder could not be moved: git worktree repair failed (shop-api: error: x); nothing was moved');
    expect(rowUpdate.mock.calls.map(c => (c[0] as { data: { name: string } }).data.name)).toEqual(['feature', 'fix']);
    expect(vi.mocked(prisma.agentMessage.updateMany).mock.calls.map(c => (c[0] as { data: { notifyWorkstream: string } }).data.notifyWorkstream))
      .toEqual(['feature', 'fix']);
    expect(send.mock.calls.some(c => c[1] === 'tmux-rename-session')).toBe(false);
  });

  it('leaves a single-repository workstream on git-worktree-move', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue(workstreamRow('repo') as never);
    const res = await rename('feature');
    expect(res.statusCode).toBe(200);
    expect(send).toHaveBeenCalledWith(expect.anything(), 'git-worktree-move', { projectDir: '/home/ada/termag/projects/shop', from: 'fix', to: 'feature' });
    expect(prisma.projectRepo.findMany).not.toHaveBeenCalled();
  });
});

describe('POST /api/projects/:projectId/workstreams/:id/rename and the worktree\'s conversations', () => {
  const answer = { ok: true, usageSources: [{ from: '-home-ada-termag-projects-shop--worktrees-fix', to: '-home-ada-termag-projects-shop--worktrees-feature' }] };

  it('asks the box to carry them on git-worktree-move when its agent and the flag allow', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue(workstreamRow('repo') as never);
    vi.mocked(carriesConversations).mockResolvedValueOnce(true);
    send.mockImplementation(async (_h, command) => (command === 'git-worktree-move' ? answer : command === 'tmux-rename-session' ? { ok: true, renamed: true } : { ok: true }));
    expect((await rename('feature')).statusCode).toBe(200);
    expect(send).toHaveBeenCalledWith(expect.anything(), 'git-worktree-move', { projectDir: '/home/ada/termag/projects/shop', from: 'fix', to: 'feature', conversations: true });
    expect(afterConversationsMoved).toHaveBeenCalledWith('u1', { userId: 'u1', instanceId: 'box1' }, answer);
  });

  it('asks on workspace-move too, and hands its answer on', async () => {
    vi.mocked(carriesConversations).mockResolvedValueOnce(true);
    send.mockImplementation(async (_h, command) => (command === 'workspace-move' ? answer : command === 'tmux-rename-session' ? { ok: true, renamed: true } : { ok: true }));
    expect((await rename('feature')).statusCode).toBe(200);
    expect(send.mock.calls.find(c => c[1] === 'workspace-move')![2]).toMatchObject({ conversations: true });
    expect(afterConversationsMoved).toHaveBeenCalledWith('u1', { userId: 'u1', instanceId: 'box1' }, answer);
  });

  it('touches no usage when the move fails', async () => {
    vi.mocked(carriesConversations).mockResolvedValueOnce(true);
    send.mockImplementation(async (_h, command) => {
      if (command === 'workspace-move') throw new Error('git worktree repair failed (shop-api: error: x); nothing was moved');
      return { ok: true };
    });
    expect((await rename('feature')).statusCode).toBe(409);
    expect(afterConversationsMoved).not.toHaveBeenCalled();
  });
});

describe('POST /api/projects/:projectId/workstreams/:id/rename with a Codex agent', () => {
  it('with codex-pane-thread-resume-enabled off, replaces the bridge on a fresh thread and keeps the record', async () => {
    threadFlag.on = false;
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue({
      ...workstreamRow('single'), workflows: [{ type: 'agent', provider: 'codex' }],
    } as never);
    expect((await rename('feature')).statusCode).toBe(200);
    // A fresh conversation, but the box keeps the record for when the flag goes on (Bugbot on #2465).
    expect(send).toHaveBeenCalledWith(expect.anything(), 'codex-session-start', {
      sessionName: 'ada-shop-feature-agent',
      cwd: '/home/ada/termag/projects/shop/.worktrees/feature',
      project: 'shop',
      workstream: 'feature',
      keepThread: true,
      paneKey: 'ws1',
    }, 45_000);
  });

  it('replaces the bridge under the new name and resumes the pane\'s own thread', async () => {
    vi.mocked(prisma.workstream.findFirst).mockResolvedValue({
      ...workstreamRow('single'), workflows: [{ type: 'agent', provider: 'codex' }],
    } as never);
    const res = await rename('feature');
    expect(res.statusCode).toBe(200);
    const at = (command: string, sessionName?: string) => send.mock.calls.findIndex(c => c[1] === command
      && (sessionName === undefined || (c[2] as { from?: string; sessionName?: string }).from === sessionName || (c[2] as { sessionName?: string }).sessionName === sessionName));
    // The record follows the tmux rename on the box, then the old bridge goes and the new one resumes.
    expect(at('tmux-rename-session', 'ada-shop-fix-agent')).toBeGreaterThanOrEqual(0);
    expect(at('tmux-rename-session', 'ada-shop-fix-agent')).toBeLessThan(at('codex-session-stop'));
    expect(at('codex-session-stop')).toBeLessThan(at('codex-session-start'));
    expect(send).toHaveBeenCalledWith(expect.anything(), 'codex-session-stop', { sessionName: 'ada-shop-fix-agent' }, 15_000);
    expect(send).toHaveBeenCalledWith(expect.anything(), 'codex-session-start', {
      sessionName: 'ada-shop-feature-agent',
      cwd: '/home/ada/termag/projects/shop/.worktrees/feature',
      project: 'shop',
      workstream: 'feature',
      resumeThread: true,
      // Bound to this workstream's row: a later one reusing the name never resumes it (Bugbot on #2465).
      paneKey: 'ws1',
    }, 45_000);
  });
});
