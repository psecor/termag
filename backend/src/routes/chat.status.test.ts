// GET …/chat/status (routes/chat.ts chatStatusFor): whether a chat's turn is
// running, without the transcript. The simple UI's stale-turn check asks it
// every 15 s (frontend/src/pages/chat/useSdkChat.ts); a box without
// chat-status-v1 answers the full history instead, as it did before.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ALL_CAPS = ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1', 'chat-status-v1'];

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn() },
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })) },
}));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[], status: { running: true } as unknown, failStatus: false }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-status') {
      // An agent from before the RPC answers nothing at all.
      if (caps.failStatus) throw new Error('unknown command: chat-status');
      return caps.status;
    }
    if (type === 'chat-history') return { running: false, sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [] };
    if (type === 'chat-resume-claim') return { claimed: false, running: true };
    return { queued: false, turnId: 't1' };
  }),
}));
const access = vi.hoisted(() => ({ deny: false }));
vi.mock('../services/sessionAccess', () => {
  class SessionAccessError extends Error { status = 403; }
  return {
    SessionAccessError,
    projectSessionAccess: vi.fn(async () => {
      if (access.deny) throw new SessionAccessError('not yours');
      return () => ({
        host: { userId: 'owner', instanceId: 'box1' }, isOwner: true, session: 'owner_proj_agent',
        project: { ownerUsername: 'owner' },
      });
    }),
  };
});
// The real runner, with only its status settle observed.
vi.mock('../services/chatRunner', async importOriginal => {
  const orig = await importOriginal<typeof import('../services/chatRunner')>();
  return { ...orig, reconcileChatStatus: vi.fn(orig.reconcileChatStatus) };
});
const ld = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => ld.on.has(key)) }));
const flags = vi.hoisted(() => ({ box: null as unknown, viewer: null as unknown }));
vi.mock('../services/fireworksFlag', () => ({
  fireworksModelsForBox: vi.fn(async () => flags.box), fireworksToolSearchForBox: vi.fn(async () => false),
  fireworksOfferedTo: vi.fn(async () => flags.viewer),
}));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatStatusFor } from './chat';
import { reconcileChatStatus } from '../services/chatRunner';
import { sendForProject } from '../services/agentRegistry';

function storedOn(backend: string | null, model: string | null) {
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostId: 'box1', hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend, model, workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
}

const sent = (type: string) => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === type).map(c => c[2] as Record<string, unknown>);
/** How often the chat target itself (its large project lookup, chatTarget) was resolved. */
const targetLookups = () => prisma.project.findUnique.mock.calls.filter(c => 'chatTrustedAt' in ((c[0] as { select?: object })?.select ?? {})).length;

beforeEach(() => {
  vi.clearAllMocks();
  caps.list = ALL_CAPS;
  caps.status = { running: true };
  caps.failStatus = false;
  access.deny = false;
  storedOn(null, 'opus');
});

describe('chat status', () => {
  it('answers whether the turn is running from chat-status, and reads no history', async () => {
    const r = await chatStatusFor('owner', 'p1', { workstream: 'main' });
    expect(r).toEqual({ status: 200, body: { running: true } });
    // The chat's key (its workstream's id, as history keys it), and nothing
    // that would make the box read its transcript.
    expect(sent('chat-status')).toEqual([{ chatKey: 'p1--ws1' }]);
    expect(sent('chat-history')).toEqual([]);
    // A running turn settles nothing.
    expect(reconcileChatStatus).not.toHaveBeenCalled();
  });

  it('passes a finished turn back as not running and settles a status left working', async () => {
    caps.status = { running: false };
    const r = await chatStatusFor('owner', 'p1', { workstream: 'main' });
    expect(r).toEqual({ status: 200, body: { running: false } });
    expect(sent('chat-history')).toEqual([]);
    // As a history read would: the turn is over, so a `working` status is stale.
    expect(reconcileChatStatus).toHaveBeenCalledWith('owner_proj_agent', 'box1');
  });

  it('answers a box without chat-status-v1 from the history, as before', async () => {
    caps.list = ALL_CAPS.filter(c => c !== 'chat-status-v1');
    const r = await chatStatusFor('owner', 'p1', { workstream: 'main' });
    expect(r).toEqual({ status: 200, body: { running: false } });
    expect(sent('chat-status')).toEqual([]);
    expect(sent('chat-history')).toHaveLength(1);
    // The fallback reuses the target status already resolved: the history body
    // is not run behind a second chatTarget (an older box costs what it did).
    expect(targetLookups()).toBe(1);
  });

  it('falls back to the history when chat-status fails, rather than failing the check', async () => {
    caps.failStatus = true;
    const r = await chatStatusFor('owner', 'p1', { workstream: 'main' });
    expect(r.status).toBe(200);
    expect((r.body as { running: boolean }).running).toBe(false);
    expect(sent('chat-status')).toHaveLength(1);
    expect(sent('chat-history')).toHaveLength(1);
    expect(targetLookups()).toBe(1);
  });

  it('refuses a viewer with no access, without asking the box', async () => {
    access.deny = true;
    const r = await chatStatusFor('someone', 'p1', { workstream: 'main' });
    expect(r.status).toBe(403);
    expect(sent('chat-status')).toEqual([]);
    expect(sent('chat-history')).toEqual([]);
  });
});
