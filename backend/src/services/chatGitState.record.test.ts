/**
 * recordChatGitState: the
 * checkout it records for the branch line, a repository at a time in a
 * multi-repo project, and the projects push when what the line shows changed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  workstream: { findUnique: vi.fn() },
  chatTranscript: { findFirst: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
  workstreamPr: { findFirst: vi.fn(async () => null) },
  githubPr: { findFirst: vi.fn(async () => null) },
  projectShare: { findMany: vi.fn(async () => [{ userId: 'u2' }]) },
}));
vi.mock('../db', () => ({ prisma }));
const send = vi.hoisted(() => vi.fn());
vi.mock('./agentRegistry', () => ({ sendToInstanceAgent: send }));
const notify = vi.hoisted(() => vi.fn());
vi.mock('./workspaceEvents', () => ({ notifyWorkspaceChange: notify }));

import { recordChatGitState } from './chatGitState';

const SHA_A = 'c55c59f8'.padEnd(40, '0');
const SHA_B = '7e54f58c6'.padEnd(40, '1');
const chat = { instanceId: 'box1', projectId: 'p1', workstreamId: 'w1' };
const wsRow = (layout: string | null, repos: { name: string }[] = []) => ({
  name: 'hello-there-i-run-a', projectId: 'p1', askThread: null, workflows: [{ provider: 'claude-chat' }],
  project: {
    name: 'termy', instanceId: 'box1', layout, repos, instance: { hostHome: '/home/me' },
    user: { id: 'u1', googleEmail: 'a@b.c', displayName: 'A', unixUsername: 'me', defaultAgentProvider: null, earlyAccess: [], earlyAccessOff: [] },
  },
});
const stored = () => (prisma.chatTranscript.updateMany.mock.calls.at(-1) as unknown as [{ data: { gitState: Record<string, unknown> } }])[0].data.gitState;

beforeEach(() => { vi.clearAllMocks(); });

describe('recordChatGitState', () => {
  it('reads each repository of a multi-repo project and pushes the switch to detached HEADs', async () => {
    prisma.workstream.findUnique.mockResolvedValue(wsRow('workspace', [{ name: 'termag' }, { name: 'termag-desktop' }]));
    prisma.chatTranscript.findFirst.mockResolvedValue({ sessionId: 's1', gitState: null });
    send.mockImplementation(async (_box: string, _type: string, { cwd }: { cwd: string }) => (cwd.endsWith('/termag')
      ? { branch: null, head: SHA_A, baseBranch: 'main', aheadOfBase: 0 }
      : { branch: null, head: SHA_B, baseBranch: 'main', aheadOfBase: 0 }));
    await recordChatGitState(chat);
    const cwds = send.mock.calls.map(c => (c[2] as { cwd: string }).cwd).sort();
    expect(cwds).toEqual(['/home/me/termag/projects/termy/.worktrees/hello-there-i-run-a/termag', '/home/me/termag/projects/termy/.worktrees/hello-there-i-run-a/termag-desktop']);
    expect(stored().checkout).toEqual([
      { repo: 'termag', branch: null, head: SHA_A, base: 'main', aheadOfBase: 0 },
      { repo: 'termag-desktop', branch: null, head: SHA_B, base: 'main', aheadOfBase: 0 },
    ]);
    expect(stored()).toMatchObject({ branch: null, head: null });
    // The owner and everyone the project is shared with.
    expect(notify.mock.calls).toEqual([['u1', 'projects'], ['u2', 'projects']]);
  });

  it('keeps what the last turn end recorded for a repository that did not answer this time', async () => {
    prisma.workstream.findUnique.mockResolvedValue(wsRow('workspace', [{ name: 'termag' }, { name: 'termag-desktop' }]));
    const desktop = { repo: 'termag-desktop', branch: 'feat', head: SHA_B, base: 'main', aheadOfBase: 2 };
    prisma.chatTranscript.findFirst.mockResolvedValue({ sessionId: 's1', gitState: { at: 'x', checkout: [{ repo: 'termag', branch: 'old', head: SHA_A, base: 'main', aheadOfBase: 1 }, desktop] } });
    send.mockImplementation(async (_box: string, _type: string, { cwd }: { cwd: string }) => {
      if (cwd.endsWith('/termag')) return { branch: null, head: SHA_A, baseBranch: 'main', aheadOfBase: 0 };
      throw new Error('timed out');
    });
    await recordChatGitState(chat);
    expect(stored().checkout).toEqual([{ repo: 'termag', branch: null, head: SHA_A, base: 'main', aheadOfBase: 0 }, desktop]);
  });

  it('records nothing for a multi-repo project none of whose repositories answer', async () => {
    prisma.workstream.findUnique.mockResolvedValue(wsRow('workspace', [{ name: 'termag' }]));
    prisma.chatTranscript.findFirst.mockResolvedValue({ sessionId: 's1', gitState: null });
    send.mockRejectedValue(new Error('not a git repository'));
    await recordChatGitState(chat);
    expect(prisma.chatTranscript.updateMany).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps a single repository\'s record and adds its checkout; the same checkout again pushes nothing', async () => {
    prisma.workstream.findUnique.mockResolvedValue(wsRow(null));
    const before = { at: 'x', checkout: [{ repo: null, branch: 'feat', head: SHA_A, base: 'main', aheadOfBase: 1 }] };
    prisma.chatTranscript.findFirst.mockResolvedValue({ sessionId: 's1', gitState: before });
    send.mockResolvedValue({ branch: 'feat', head: SHA_A, upstream: 'origin/feat', ahead: 0, abKnown: true, baseBranch: 'main', aheadOfBase: 2 });
    await recordChatGitState(chat);
    expect(send.mock.calls[0][2]).toEqual({ cwd: '/home/me/termag/projects/termy/.worktrees/hello-there-i-run-a' });
    expect(stored()).toMatchObject({ branch: 'feat', head: SHA_A, pushed: true, checkout: [{ repo: null, branch: 'feat', head: SHA_A, base: 'main', aheadOfBase: 2 }] });
    expect(notify).not.toHaveBeenCalled();
  });
});
