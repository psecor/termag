// POST /api/cli/v1/projects/:id/chat/threads (routes/threadChats.ts): a desktop
// thread in its project's own checkout gets a chat of its own, the owner's
// only, once per thread, and the thread holds it through the usual claim.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

const h = vi.hoisted(() => ({
  project: vi.fn(),
  findUnique: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  create: vi.fn(),
  claim: vi.fn(),
}));
vi.mock('../db', () => ({
  prisma: {
    project: { findFirst: h.project },
    workstream: { findUnique: h.findUnique, findUniqueOrThrow: h.findUniqueOrThrow, create: h.create },
  },
}));
vi.mock('./chat', () => ({ claimChatFor: h.claim }));

const { threadChatFor } = await import('./threadChats');
const { threadChatWorkstreamName } = await import('../services/threadChat');

const THREAD = '0b6f3f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const NAME = threadChatWorkstreamName(THREAD);

beforeEach(() => {
  vi.clearAllMocks();
  h.project.mockResolvedValue({ id: 'p1', instanceId: 'box-1' });
  h.findUnique.mockImplementation(async ({ where }: { where: { projectId_name: { name: string } } }) =>
    where.projectId_name.name === 'main' ? { branch: 'trunk' } : null);
  h.create.mockImplementation(async ({ data }: { data: { name: string } }) => ({ id: 'w-thread', name: data.name, archived: false }));
  h.claim.mockResolvedValue({ status: 200, body: { holder: 't3', threadId: THREAD, sessionId: null } });
});

describe('threadChatFor', () => {
  it("makes the thread's chat on main's branch, names the thread on it, and holds it for the thread", async () => {
    const got = await threadChatFor('u1', 'p1', { threadId: THREAD, provider: 'claude-chat' });
    expect(got).toEqual({ status: 201, body: { workstream: NAME, created: true, holder: 't3' } });
    expect(h.project).toHaveBeenCalledWith({ where: { id: 'p1', userId: 'u1', archived: false }, select: { id: true, instanceId: true } });
    expect(h.create).toHaveBeenCalledWith({
      data: {
        projectId: 'p1', name: NAME, branch: 'trunk', t3ThreadId: THREAD,
        workflows: { create: { type: 'agent', provider: 'claude-chat', projectId: 'p1' } },
      },
      select: { id: true, name: true, archived: true },
    });
    expect(h.claim).toHaveBeenCalledWith('u1', 'p1', { workstream: NAME, threadId: THREAD });
  });

  it('is claude-chat when no provider is named', async () => {
    await threadChatFor('u1', 'p1', { threadId: THREAD });
    expect(h.create.mock.calls[0][0].data.workflows.create.provider).toBe('claude-chat');
  });

  it('answers the same chat for the same thread, without making another', async () => {
    h.findUnique.mockResolvedValue({ id: 'w-thread', name: NAME, archived: false });
    const got = await threadChatFor('u1', 'p1', { threadId: THREAD });
    expect(got).toEqual({ status: 200, body: { workstream: NAME, created: false, holder: 't3' } });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('takes the row a second call made at the same time', async () => {
    h.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }));
    h.findUniqueOrThrow.mockResolvedValue({ id: 'w-thread', name: NAME, archived: false });
    const got = await threadChatFor('u1', 'p1', { threadId: THREAD });
    expect(got).toEqual({ status: 200, body: { workstream: NAME, created: false, holder: 't3' } });
  });

  it("still answers the chat when the box won't hold it yet: the thread's next turn claims", async () => {
    h.claim.mockResolvedValue({ status: 409, body: { error: "The box's desktop server isn't running", code: 't3-offline' } });
    const got = await threadChatFor('u1', 'p1', { threadId: THREAD });
    expect(got).toEqual({ status: 201, body: { workstream: NAME, created: true, holder: null, claim: { error: "The box's desktop server isn't running", code: 't3-offline' } } });
  });

  it("is the project owner's only: a collaborator's project, or none, is 404", async () => {
    h.project.mockResolvedValue(null);
    expect(await threadChatFor('u2', 'p1', { threadId: THREAD })).toEqual({ status: 404, body: { error: 'Project not found', code: 'not_found' } });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
  });

  it('refuses a project with no box, a session being removed, and bad input', async () => {
    h.project.mockResolvedValueOnce({ id: 'p1', instanceId: null });
    expect((await threadChatFor('u1', 'p1', { threadId: THREAD })).body).toMatchObject({ code: 'not-on-box' });
    h.findUnique.mockResolvedValueOnce({ id: 'w-thread', name: NAME, archived: true });
    expect((await threadChatFor('u1', 'p1', { threadId: THREAD })).body).toMatchObject({ code: 'removed' });
    for (const body of [{}, { threadId: '' }, { threadId: 'a b' }, { threadId: 7 }, null, [THREAD]]) {
      expect(await threadChatFor('u1', 'p1', body)).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    }
    for (const provider of ['codex', 'claude', 'cursor-chat', 7]) {
      expect(await threadChatFor('u1', 'p1', { threadId: THREAD, provider })).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    }
    expect(h.create).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
  });
});
