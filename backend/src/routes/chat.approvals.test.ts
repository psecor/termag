// The owner's Allow or Deny for what a review chat's turn asked: POST …/chat/approvals tells
// the chat's box (chat-permission-answer, agent chat-approvals-v1), with review-chat-approvals-enabled on, for the
// session's owner only.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({ project: { findUnique: vi.fn() } }));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[] }));
const box = vi.hoisted(() => ({ answer: null as unknown, error: null as Error | null }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async () => {
    if (box.error) throw box.error;
    return box.answer;
  }),
}));
const access = vi.hoisted(() => ({ denied: false, owner: true }));
vi.mock('../services/sessionAccess', () => {
  class SessionAccessError extends Error { status = 403; }
  return {
    SessionAccessError,
    projectSessionAccess: vi.fn(async () => {
      if (access.denied) throw new SessionAccessError('No access to this project');
      return () => ({ host: { userId: 'owner', instanceId: 'box1' }, isOwner: access.owner, session: 'owner_proj_agent', project: { ownerUsername: 'owner' } });
    }),
  };
});
const ld = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => ld.on.has(key)) }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatApprovalFor } from './chat';
import { chatApprovalPostRefusal } from '../services/chatTrustPost';
import { sendForProject } from '../services/agentRegistry';

const owner = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;
const answer = (body: Record<string, unknown> = {}) => chatApprovalFor('owner', 'p1', { workstream: 'review-12', turnId: 'mwjgbhly-o7lz', id: 'p1', allow: true, ...body }, owner);

beforeEach(() => {
  vi.clearAllMocks();
  caps.list = ['chat-runner-v1', 'chat-approvals-v1'];
  ld.on = new Set(['review-chat-approvals-enabled']);
  access.denied = false;
  access.owner = true;
  box.error = null;
  box.answer = { answered: true };
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'devin-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'review-12', askThread: null } }],
  });
});

describe('POST …/chat/approvals', () => {
  it("passes the owner's answer to the turn that asked, by its turn and request", async () => {
    expect(await answer()).toEqual({ status: 200, body: { answered: true } });
    expect(vi.mocked(sendForProject).mock.calls[0][1]).toBe('chat-permission-answer');
    expect(vi.mocked(sendForProject).mock.calls[0][2]).toEqual({ chatKey: expect.any(String), turnId: 'mwjgbhly-o7lz', id: 'p1', allow: true, answeredBy: { userId: 'owner', name: expect.any(String), role: 'owner' } });
    await answer({ allow: false });
    expect(vi.mocked(sendForProject).mock.calls[1][2]).toMatchObject({ allow: false });
  });

  it('is refused with the flag off, asking nothing', async () => {
    ld.on = new Set();
    expect(await answer()).toEqual({ status: 403, body: { error: 'Answering from the chat is not turned on for you.', code: 'approvals-off' } });
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it("is only the owner's: someone the session is shared with can't allow a command on the owner's box", async () => {
    access.owner = false;
    expect(await answer()).toMatchObject({ status: 403, body: { code: 'not-owner' } });
    access.denied = true;
    expect((await answer()).status).toBe(403);
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('refuses ids that are not names, and an allow that is not a boolean, before asking anyone', async () => {
    for (const bad of [{ id: '../p1' }, { id: 'p' }, { id: 7 }, { turnId: '../t' }, { turnId: '' }, { allow: 'yes' }, { allow: undefined }]) {
      expect((await answer(bad)).status).toBe(400);
    }
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('says an older agent needs an update, and what the box said when nothing waits for the answer', async () => {
    caps.list = ['chat-runner-v1'];
    expect(await answer()).toMatchObject({ status: 409, body: { code: 'runner-outdated' } });
    caps.list = ['chat-runner-v1', 'chat-approvals-v1'];
    box.answer = { answered: false, reason: 'answered' };
    expect(await answer()).toMatchObject({ status: 409, body: { answered: false, code: 'answered' } });
    box.answer = { answered: false, reason: 'expired' };
    expect(await answer()).toMatchObject({ status: 409, body: { code: 'expired', error: 'It waited too long for an answer, so it was denied.' } });
    box.answer = { answered: false, reason: 'closed' };
    expect(await answer()).toMatchObject({ status: 409, body: { code: 'closed', error: 'Nothing is waiting for that answer any more.' } });
    box.answer = { answered: false, reason: 'no-turn' };
    expect(await answer()).toMatchObject({ status: 409, body: { code: 'no-turn' } });
    box.answer = { answered: false, reason: 'something else' };
    expect(await answer()).toMatchObject({ status: 409, body: { code: 'no-turn' } });
  });
});

describe('the same-origin JSON gate', () => {
  const post = { secFetchSite: 'same-origin', contentType: 'application/json' };
  it('takes a JSON answer from termag, and nothing else', () => {
    expect(chatApprovalPostRefusal({ ...post, body: { allow: true } })).toBeNull();
    expect(chatApprovalPostRefusal({ ...post, body: { allow: 'true' } })).toMatchObject({ status: 400 });
    expect(chatApprovalPostRefusal({ ...post, contentType: 'application/x-www-form-urlencoded', body: { allow: true } })).toMatchObject({ status: 400 });
    expect(chatApprovalPostRefusal({ ...post, secFetchSite: 'same-site', body: { allow: true } })).toMatchObject({ status: 403 });
  });
});
