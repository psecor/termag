import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Prisma } from '@prisma/client';

// createWorkstreamFor's plain (non-PR) create path when the row write loses a
// race: the box's git-worktree-add is idempotent — a worktree already at the
// path on the branch is reused and reported with existing: true — and a tree
// the box only reused is another request's live workstream, not ours to
// remove. Deleting it took a real workstream's checkout and branch out from
// under its attached sessions (bug cmwz42fzz3jgeydkaud3likk8).
vi.mock('../db', () => ({
  prisma: {
    project: { findFirst: vi.fn() },
    projectRepo: { findMany: vi.fn(async () => []) },
    workstream: { findUnique: vi.fn(), findMany: vi.fn(async () => []), create: vi.fn(), update: vi.fn(async () => ({})) },
    workflow: { findMany: vi.fn(async () => []), create: vi.fn() },
  },
}));
vi.mock('../services/agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  projectAgentCapabilities: vi.fn(() => []),
  sendForProject: vi.fn(),
}));
vi.mock('../slack/channels', () => ({ createChannelFor: vi.fn(async () => null), archiveChannel: vi.fn() }));
vi.mock('../slack/lts', () => ({ setNotificationTarget: vi.fn(), renameNotificationTargets: vi.fn() }));

const { prisma } = await import('../db');
const registry = await import('../services/agentRegistry');
const { createWorkstreamFor, gitWorktreeAddLocal } = await import('./workstreams');

const USER = { id: 'u1', unixUsername: 'bob' } as Express.User;
const PROJECT = {
  id: 'p1', userId: 'u1', name: 'webapp', kind: 'normal', instanceId: 'box1', setupStatus: 'none',
  user: { unixUsername: 'bob' }, instance: { hostHome: '/home/bob', status: 'ready' },
};
const send = vi.mocked(registry.sendForProject);
const findUnique = vi.mocked(prisma.workstream.findUnique);
const create = vi.mocked(prisma.workstream.create);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.project.findFirst).mockResolvedValue(PROJECT as never);
  findUnique.mockResolvedValue(null);
  create.mockImplementation((async ({ data }: { data: { name: string; branch: string } }) => ({ id: 'w1', ...data })) as never);
  vi.mocked(registry.projectAgentCapabilities).mockReturnValue([]);
});

const input = { name: 'overall-5xx', branch: 'overall-5xx' };

describe('createWorkstreamFor when the row write loses the race', () => {
  it('never removes a worktree the box only reused (existing: true)', async () => {
    send.mockResolvedValue({ ok: true, path: '/x', existing: true });
    create.mockRejectedValueOnce(new Error('Unique constraint failed on the fields: (`projectId`,`name`)'));
    await expect(createWorkstreamFor(USER, 'p1', input)).rejects.toThrow('Unique constraint');
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
  });

  it('still removes the tree its own add made when no row exists', async () => {
    send.mockResolvedValue({ ok: true, path: '/x' });
    create.mockRejectedValueOnce(new Error('db blip'));
    await expect(createWorkstreamFor(USER, 'p1', input)).rejects.toThrow('db blip');
    const remove = send.mock.calls.find(c => c[1] === 'git-worktree-remove');
    expect(remove?.[2]).toMatchObject({ worktreeName: 'overall-5xx', branch: 'overall-5xx', force: true });
  });

  it('leaves even its own tree when a row for the workstream exists by now', async () => {
    send.mockResolvedValue({ ok: true, path: '/x' });
    create.mockRejectedValueOnce(new Error('db blip'));
    // The re-check looks the workstream up by name; anything else (main, later) is null.
    findUnique.mockImplementation((async ({ where }: { where: { projectId_name: { name: string } } }) =>
      (where.projectId_name.name === 'overall-5xx' ? { id: 'w0', name: 'overall-5xx' } : null)) as never);
    await expect(createWorkstreamFor(USER, 'p1', input)).rejects.toThrow('db blip');
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
  });

  it('never removes on a unique-constraint loss, where the winner is proven', async () => {
    send.mockResolvedValue({ ok: true, path: '/x' });
    create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002', clientVersion: 'test',
    }));
    // Even a lookup finding no row does not bring the removal back: the
    // constraint already proved the winner's row was committed.
    const got = await createWorkstreamFor(USER, 'p1', input);
    expect(got).toEqual({ status: 409, body: { error: 'A workstream with that name already exists' } });
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
  });

  it('answers a unique-constraint loss on a reused tree with the same 409, not a throw', async () => {
    send.mockResolvedValue({ ok: true, path: '/x', existing: true });
    create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002', clientVersion: 'test',
    }));
    const got = await createWorkstreamFor(USER, 'p1', input);
    expect(got.status).toBe(409);
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
  });

  it('leaves the tree when the winner lookup fails, rather than guessing', async () => {
    send.mockResolvedValue({ ok: true, path: '/x' });
    create.mockRejectedValueOnce(new Error('db blip'));
    findUnique.mockRejectedValue(new Error('lookup failed'));
    await expect(createWorkstreamFor(USER, 'p1', input)).rejects.toThrow('db blip');
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
  });
});

describe('createWorkstreamFor reusing an existing worktree', () => {
  it('succeeds without removing anything when the row writes', async () => {
    send.mockResolvedValue({ ok: true, path: '/x', existing: true });
    const got = await createWorkstreamFor(USER, 'p1', input);
    expect(got.status).toBe(201);
    expect(send).toHaveBeenCalledWith(expect.anything(), 'git-worktree-add',
      expect.objectContaining({ worktreeName: 'overall-5xx', branch: 'overall-5xx' }), 10_000);
    expect(send.mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
  });
});

// Real git on a throwaway repo: the reuse path decides from git's own answer,
// so a mocked exec would prove nothing (the worktreeRemove.test.ts pattern).
describe('gitWorktreeAddLocal', () => {
  const git = (dir: string, args: string) =>
    execSync(`git -C "${dir}" ${args}`, { stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).toString();

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'termag-wt-add-'));
    git(dir, 'init -q -b main');
    git(dir, 'config user.email t@example.com');
    git(dir, 'config user.name t');
    execSync(`"${process.execPath}" -e "require('fs').writeFileSync('${join(dir, 'README')}','x\\n')"`);
    git(dir, 'add README');
    git(dir, 'commit -q -m init');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds a worktree on a new branch', async () => {
    await gitWorktreeAddLocal(dir, 'feat', 'feat', 'HEAD', false);
    expect(git(dir, 'worktree list --porcelain')).toContain('.worktrees/feat');
    expect(git(join(dir, '.worktrees', 'feat'), 'rev-parse --abbrev-ref HEAD').trim()).toBe('feat');
  });

  it('reuses a worktree already at the path on this branch instead of failing', async () => {
    await gitWorktreeAddLocal(dir, 'feat', 'feat', 'HEAD', false);
    await expect(gitWorktreeAddLocal(dir, 'feat', 'feat', 'HEAD', false)).resolves.toBeUndefined();
    expect(git(join(dir, '.worktrees', 'feat'), 'rev-parse --abbrev-ref HEAD').trim()).toBe('feat');
  });

  it('still fails when the path holds a checkout on another branch', async () => {
    await gitWorktreeAddLocal(dir, 'feat', 'feat', 'HEAD', false);
    await expect(gitWorktreeAddLocal(dir, 'feat', 'other', 'HEAD', false)).rejects.toThrow();
  });
});
