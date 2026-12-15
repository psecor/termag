// A tool_result's whole body: GET …/chat/tool-result asks the chat's box
// (chat-tool-result, agent chat-tool-result-v1) for the body a history page
// carried only a head of, for anyone who may read the chat.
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
const access = vi.hoisted(() => ({ denied: false }));
vi.mock('../services/sessionAccess', () => {
  class SessionAccessError extends Error { status = 403; }
  return {
    SessionAccessError,
    projectSessionAccess: vi.fn(async () => {
      if (access.denied) throw new SessionAccessError('No access to this project');
      return () => ({ host: { userId: 'owner', instanceId: 'box1' }, isOwner: false, session: 'owner_proj_agent', project: { ownerUsername: 'owner' } });
    }),
  };
});
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatToolResultFor } from './chat';
import { sendForProject } from '../services/agentRegistry';

const SESSION = '11111111-2222-3333-4444-555555555555';
const UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const TOOL_USE = 'toolu_01ABCDEF';
const read = (over: Record<string, unknown> = {}) => chatToolResultFor('collab', 'p1', { workstream: 'main', sessionId: SESSION, uuid: UUID, toolUseId: TOOL_USE, ...over } as never);

beforeEach(() => {
  vi.clearAllMocks();
  caps.list = ['chat-runner-v1', 'chat-history-pages-v1', 'chat-tool-result-v1'];
  access.denied = false;
  box.error = null;
  box.answer = { found: true, text: 'the whole body', chars: 15 };
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    environmentId: null,
    user: { claudeGatewayEnabled: false },
    instance: { id: 'box1', hostHome: '/home/owner', userId: 'owner', name: 'box', kind: 'aws' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
});

describe('GET …/chat/tool-result', () => {
  it('asks the chat\'s box for the body and hands it on', async () => {
    expect(await read()).toEqual({ status: 200, body: { found: true, text: 'the whole body', chars: 15 } });
    expect(vi.mocked(sendForProject).mock.calls[0][1]).toBe('chat-tool-result');
    expect(vi.mocked(sendForProject).mock.calls[0][2]).toEqual({ chatKey: expect.any(String), sessionId: SESSION, uuid: UUID, toolUseId: TOOL_USE });
  });

  it('says the body is gone rather than an error', async () => {
    box.answer = { found: false };
    expect(await read()).toEqual({ status: 200, body: { found: false } });
    box.answer = { text: 'no found flag' };
    expect(await read()).toEqual({ status: 200, body: { found: false } });
  });

  it('drops a body or count that is not well formed, and keeps the box\'s truncated flag', async () => {
    box.answer = { found: true, text: 7, chars: 'lots' };
    expect((await read()).body).toEqual({ found: true, text: '', chars: 0 });
    box.answer = { found: true, text: 'head', chars: 9_000_000, truncated: true };
    expect((await read()).body).toEqual({ found: true, text: 'head', chars: 9_000_000, truncated: true });
  });

  it('refuses a session, uuid or tool_use id that is not well formed, before asking anyone', async () => {
    for (const over of [
      { sessionId: '../x' }, { sessionId: '' }, { sessionId: 7 },
      { uuid: '../etc' }, { uuid: 'a/b' }, { uuid: null },
      { toolUseId: 'a/b' }, { toolUseId: 'x'.repeat(201) }, { toolUseId: 7 },
    ]) {
      expect((await read(over)).status, JSON.stringify(over)).toBe(400);
    }
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('keeps to who may read the chat', async () => {
    access.denied = true;
    expect((await read()).status).toBe(403);
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('says an older agent needs an update, and a box that went away is away', async () => {
    caps.list = ['chat-runner-v1', 'chat-history-pages-v1'];
    expect(await read()).toMatchObject({ status: 409, body: { code: 'runner-update' } });
    expect(sendForProject).not.toHaveBeenCalled();
    caps.list = ['chat-runner-v1', 'chat-tool-result-v1'];
    box.error = new Error('Agent not connected');
    expect(await read()).toMatchObject({ status: 503, body: { code: 'box-away' } });
  });
});
