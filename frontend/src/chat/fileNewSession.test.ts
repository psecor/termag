import { describe, expect, it, vi } from 'vitest';
import { boxInSpace, fileSessionHome, newSessionLabel, queueFirstMessage, startFileSession, startModel, type FileStartDeps, type FileStartInput } from './fileNewSession';
import { queuedSendId, queueKey, readQueued } from './newChat';
import type { Instance, Project } from '../types';
import type { UserProjectView } from '../services/api';

const box = (id: string, status = 'ready') => ({ id, name: id, status, kind: 'ec2' }) as unknown as Instance;
const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
};
const userProject = (over: Partial<UserProjectView> = {}): UserProjectView => ({
  id: 'up-1', name: 'Termag', archived: false, filesSpace: { name: 'termag-files' }, lastActiveAt: '', checkouts: [],
  repos: [{ repoKey: 'example-org/termag', name: 'termag', url: 'https://github.com/example-org/termag.git', defaultBranch: 'main' }], ...over,
});
function deps(over: Partial<FileStartDeps> = {}): FileStartDeps {
  return {
    placement: vi.fn(async () => null),
    createBox: vi.fn(async (name: string) => box(`made-${name}`, 'provisioning')),
    addBox: vi.fn(async () => ({})),
    createProject: vi.fn(async (b: { name: string }) => ({ id: 'p-new', name: b.name }) as unknown as Project),
    createWorkstream: vi.fn(async (_p: string, b: { name: string }) => ({ name: b.name })),
    replaySessionId: async () => null,
    store: memory(),
    ...over,
  };
}
const input = (over: Partial<FileStartInput> = {}): FileStartInput => ({
  home: { kind: 'space', space: 'plans' }, boxes: [], boxNames: [], spaceIndex: new Map(), projects: [], model: 'opus', worktrees: true,
  typed: 'tidy the rollout', fallbackName: 'brave-otter', made: { box: null }, ...over,
});

describe('fileNewSession', () => {
  it('words the entry as the mock does', () => {
    expect(newSessionLabel(true)).toBe('New session for these comments');
    expect(newSessionLabel(false)).toBe('New session');
  });

  it('reads a project\'s Project files as that project, any other space as itself', () => {
    expect(fileSessionHome('termag-files', [userProject()])).toEqual({ kind: 'project', project: userProject() });
    expect(fileSessionHome('termag-files', [userProject({ archived: true })])).toEqual({ kind: 'space', space: 'termag-files' });
    expect(fileSessionHome('plans', null)).toEqual({ kind: 'space', space: 'plans' });
  });

  it('prefers an up box the space reaches', () => {
    const index = new Map([['a', ['plans']], ['b', ['plans']]]);
    expect(boxInSpace('plans', [box('a', 'stopped'), box('b')], index)?.id).toBe('b');
    expect(boxInSpace('other', [box('a')], index)).toBeNull();
  });

  it('starts on Sonnet for a Gateway pick, whose catalog it can\'t read', () => {
    expect(startModel('vercel:openai/gpt-5' as never)).toBe('sonnet');
    expect(startModel(null)).toBe('sonnet');
    expect(startModel('opus')).toBe('opus');
  });

  it('launches a box when Auto has none, gives it the space, and reuses it on a retry', async () => {
    const d = deps({ createProject: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ id: 'p-new', name: 'plans' }) });
    const i = input();
    const steps: string[] = [];
    await expect(startFileSession(i, d, s => { steps.push(s); })).rejects.toThrow('boom');
    expect(steps).toEqual(['box', 'space', 'chat']);
    expect(d.addBox).toHaveBeenCalledWith('plans', 'made-plans');
    const at = await startFileSession(i, d, () => {});
    expect(d.createBox).toHaveBeenCalledTimes(1);
    expect(at).toEqual(expect.objectContaining({ projectId: 'p-new', workstream: 'main' }));
  });

  it('makes a worktree of the project\'s checkout on the box Auto picks when it is up there, as New session does', async () => {
    const checkout = {
      id: 'co-1', name: 'termag', instanceId: 'box-1', userProjectId: 'up-1', archived: false, kind: 'normal', setupStatus: 'ready',
      repoKeys: ['example-org/termag'], repoUrl: 'https://github.com/example-org/termag.git', repoDefaultBranch: 'main', chatTrusted: true,
      workstreams: [{ id: 'w', name: 'main' }], workflows: [{ id: 'wf', type: 'agent', workstreamId: 'w', provider: 'claude-chat' }],
    } as unknown as Project;
    const d = deps({ placement: vi.fn(async () => ({ recommended: { kind: 'box', instanceId: 'box-1', reason: [] }, boxes: [{ instanceId: 'box-1', checkoutProjectId: 'co-1' }] }) as never) });
    const at = await startFileSession(input({ home: { kind: 'project', project: userProject() }, boxes: [box('box-1')], projects: [checkout] }), d, () => {});
    // No owner starts trusted by default (simpleChat.ts COMPANY_GITHUB_OWNERS), so the trusted checkout's
    // worktree starts read-only, not on Full access.
    expect(d.createWorkstream).toHaveBeenCalledWith('co-1', {
      name: 'tidy-the-rollout', baseRef: 'origin/main', fetch: { remoteBranch: 'main', fullAccess: false }, chatSpace: null, newSession: true, session: { readOnly: true },
    });
    expect(d.createProject).not.toHaveBeenCalled();
    expect(d.addBox).not.toHaveBeenCalled();
    expect(at).toEqual(expect.objectContaining({ projectId: 'co-1', workstream: 'tidy-the-rollout' }));
  });

  it('never fetches a worktree on Full access off a checkout nobody trusted', async () => {
    const checkout = {
      id: 'co-1', name: 'termag', instanceId: 'box-1', userProjectId: 'up-1', archived: false, kind: 'normal', setupStatus: 'ready',
      repoKeys: ['example-org/termag'], repoUrl: 'https://github.com/example-org/termag.git', repoDefaultBranch: 'main', chatTrusted: false,
      workstreams: [{ id: 'w', name: 'main' }], workflows: [{ id: 'wf', type: 'agent', workstreamId: 'w', provider: 'claude-chat' }],
    } as unknown as Project;
    const d = deps({ placement: vi.fn(async () => ({ recommended: { kind: 'box', instanceId: 'box-1', reason: [] }, boxes: [] }) as never) });
    await startFileSession(input({ home: { kind: 'project', project: userProject() }, boxes: [box('box-1')], projects: [checkout] }), d, () => {});
    expect(d.createWorkstream).toHaveBeenCalledWith('co-1', expect.objectContaining({ fetch: { remoteBranch: 'main', fullAccess: false }, session: { readOnly: false } }));
  });

  it('names a new box clear of every box the sender has, a parked one passed over included', async () => {
    const d = deps();
    await startFileSession(input({ boxNames: ['plans'] }), d, () => {});
    expect(d.createBox).toHaveBeenCalledWith('plans-2', null);
  });

  it('queues the first message with a batch\'s id as its send id', () => {
    const store = memory();
    expect(queueFirstMessage(store, 'p', 'main', 'hello', '0b6f8c1e-6a4e-4c2e-9d8e-1f2a3b4c5d6e')).toBe(true);
    expect(readQueued(store, queueKey('p', 'main'))).toBe('hello');
    expect(queuedSendId(store, queueKey('p', 'main'), 'hello', () => 'other-id-1')).toBe('0b6f8c1e-6a4e-4c2e-9d8e-1f2a3b4c5d6e');
  });
});
