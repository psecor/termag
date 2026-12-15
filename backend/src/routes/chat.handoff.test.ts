// Hand off a chat: POST /api/projects/:id/chat/handoff starts the handoff's write turn on the box.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const caps = vi.hoisted(() => ({ list: ['chat-runner-v1', 'chat-trust-v1', 'chat-live-v1', 'chat-context-v1', 'chat-handoff-v1', 'chat-handoff-restart-v1'] }));
const flagOn = vi.hoisted(() => ({ value: true }));
const owner = vi.hoisted(() => ({ value: true }));
const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  // Every send checks for a resume onto this box whose session is still to restore: none here.
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn() },
  workstream: { findUniqueOrThrow: vi.fn(), findMany: vi.fn(async () => []), create: vi.fn(), delete: vi.fn(async () => ({})) },
  // chatLaunchFor reads whether the owner has the Claude gateway on.
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })) },
}));
vi.mock('../db', () => ({ prisma }));
const agentErrors = vi.hoisted(() => {
  class AgentTransportError extends Error {}
  class AgentNotConnectedError extends AgentTransportError {}
  return { AgentTransportError, AgentNotConnectedError };
});
vi.mock('../services/agentRegistry', () => ({
  AgentTransportError: agentErrors.AgentTransportError,
  AgentNotConnectedError: agentErrors.AgentNotConnectedError,
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    return { queued: false, turnId: 't1' };
  }),
}));
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 403; },
  projectSessionAccess: vi.fn(async () => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: owner.value, session: 'owner_proj_agent',
    project: { ownerUsername: 'owner' },
  })),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => flagOn.value && ['chat-handoff-ui-enabled', 'chat-codex-enabled'].includes(key)) }));
vi.mock('../services/fireworksFlag', () => ({ fireworksModelsForBox: vi.fn(async () => null), fireworksToolSearchForBox: vi.fn(async () => false), fireworksOfferedTo: vi.fn(async () => null) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/chatSpace', () => ({ turnMemorySpace: vi.fn(async () => undefined) }));
// The chat's box is up and connected, with nothing held or continuing: a send goes the usual way.
vi.mock('../services/chatNewBox', async (orig) => ({
  ...(await orig<typeof import('../services/chatNewBox')>()),
  continuationFacts: vi.fn(async () => ({
    flagOn: true, isOwner: true, ownerName: 'O', excluded: false, box: { id: 'box1', status: 'ready', kind: 'ec2' }, setupReady: true,
    connected: true, complete: true, lockHeld: false, credentialsPending: false, pendingResume: null, hasHeld: false, parkHold: false,
    ask: false, ownsBox: true,
  })),
}));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));
vi.mock('../services/sessionActivity', () => ({ noteWorkstreamActivity: vi.fn(async () => true) }));

import { chatHandoffFor, chatTerminalFor } from './chat';
import { sendForProject } from '../services/agentRegistry';

const chatSends = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-send');
const viewer = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  flagOn.value = true;
  owner.value = true;
  caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-live-v1', 'chat-context-v1', 'chat-handoff-v1', 'chat-handoff-restart-v1'];
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', instanceId: 'box1', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    user: { claudeGatewayEnabled: true },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('Hand off (chat-handoff-ui-enabled)', () => {
  it('sends the write turn as a chat-send with the handoff and the note, never live, and answers its id and turn', async () => {
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear', note: '  Focus on the phone layout ' }, viewer);
    expect(r.status).toBe(202);
    const body = r.body as { handoff: string; mode: string; turnId: string };
    expect(body.handoff).toMatch(/^ho_[0-9a-f]{16}$/);
    expect(body).toMatchObject({ mode: 'clear', turnId: 't1' });
    expect(chatSends()).toHaveLength(1);
    const payload = chatSends()[0][2] as Record<string, unknown>;
    expect(payload).toMatchObject({ text: 'Focus on the phone layout', handoff: { id: body.handoff, mode: 'clear' } });
    expect(payload.liveInput).not.toBe(true);
  });

  it('keeps the pinned Bedrock choice with a confined handoff dispatch', async () => {
    const gateway = 'https://claude-gateway.example.test';
    const model = 'us.anthropic.claude-opus-5-5';
    vi.stubEnv('CLAUDE_GATEWAY_URL', gateway);
    vi.stubEnv('CLAUDE_BEDROCK_REGION', 'us-east-2');
    vi.stubEnv('CLAUDE_BEDROCK_MODELS', `opus=${model},sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5-20251001-v1:0`);
    caps.list.push('chat-codex-claude-bedrock-v1', 'chat-approvals-v1', 'chat-confined-mcp-v1');
    expect(await chatHandoffFor('owner', 'p1', { mode: 'clear' }, viewer)).toMatchObject({ status: 202 });
    expect(chatSends()[0][2]).toMatchObject({ model, ownerTurn: true, permissionMode: 'dontAsk', brokerMcp: { connectors: 'none' } });
    expect(chatSends()[0][2]).not.toHaveProperty('engine', 'codex');
    expect(chatSends()[0][2]).not.toHaveProperty('codexGateway');
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('is not there with the flag off, and takes only clear and a short note', async () => {
    flagOn.value = false;
    expect((await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear' }, viewer)).status).toBe(404);
    flagOn.value = true;
    expect((await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'compact' }, viewer)).status).toBe(400);
    expect((await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear', note: 'x'.repeat(2001) }, viewer)).status).toBe(400);
    expect((await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear', note: 3 }, viewer)).status).toBe(400);
    expect(chatSends()).toHaveLength(0);
  });

  it('needs a box agent with chat-handoff-v1', async () => {
    caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-live-v1', 'chat-context-v1'];
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear' }, viewer);
    expect(r.status).toBe(409);
    expect((r.body as { code: string }).code).toBe('runner-update');
    expect(chatSends()).toHaveLength(0);
  });

  it('is refused on an engine that cannot clear its context', async () => {
    prisma.project.findUnique.mockResolvedValue({
      name: 'proj', userId: 'owner', instanceId: 'box1', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'pi-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'main', askThread: null } }],
    });
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear' }, viewer);
    expect(r.status).toBe(409);
    expect((r.body as { code: string }).code).toBe('context-unsupported');
  });

  it('is the owner\'s alone (Devin, #2322)', async () => {
    owner.value = false;
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear' }, viewer);
    expect(r.status).toBe(403);
    expect(chatSends()).toHaveLength(0);
  });

  it('says so when the box took it but its turn never started (Devin, #2322)', async () => {
    vi.mocked(sendForProject).mockImplementationOnce(async (_h: unknown, type: string) => (type === 'tmux-foreground-cmd' ? { cmd: 'bash', dead: false } : { queued: false, turnId: 't1', notStarted: true }) as never);
    vi.mocked(sendForProject).mockImplementationOnce(async () => ({ queued: false, turnId: 't1', notStarted: true }) as never);
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear' }, viewer);
    expect(r.status).toBe(502);
    expect((r.body as { code: string }).code).toBe('not-started');
  });

  it('restarts in a new session nested under this one, in its checkout, where the handoff waits for its owner (Restart)', async () => {
    const project = {
      name: 'proj', userId: 'owner', instanceId: 'box1', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [
        { id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'fix-login', askThread: null } },
        { id: 'wf2', provider: 'claude-chat', backend: null, model: null, workstream: { id: 'ws2', name: 'fix-login-2', askThread: null, handoffFrom: { id: 'ws1', name: 'fix-login', sessionTitle: 'Fix login' } } },
      ],
    };
    prisma.project.findUnique.mockResolvedValue(project);
    prisma.workstream.findUniqueOrThrow.mockResolvedValue({ name: 'fix-login', branch: 'fix-login', spaceId: 'sp1', projectId: 'p1', chatReadOnly: 'picked', chatOrchestrator: null });
    prisma.workstream.create.mockResolvedValue({ id: 'ws2', name: 'fix-login-2' });
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'fix-login', mode: 'restart', note: 'phone layout', model: 'sonnet' }, viewer);
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ mode: 'restart', workstream: 'fix-login-2' });
    expect(prisma.workstream.create.mock.calls[0][0].data).toMatchObject({ projectId: 'p1', name: 'fix-login-2', branch: 'fix-login', handoffFromWorkstreamId: 'ws1', spaceId: 'sp1', workflows: { create: { model: 'sonnet', backend: null } } });
    const payload = chatSends()[0][2] as Record<string, any>;
    expect(payload.handoff).toMatchObject({ mode: 'restart', to: { workstream: 'fix-login-2', workstreamId: 'ws2' } });
    // The continuation's own chat, where the handoff waits: no message is sent there for the owner, with their
    // authority, connectors or permission mode (Security Agent, #2339).
    expect(payload.handoff.next).toEqual({ chatKey: expect.any(String) });
    expect(payload.handoff.next.chatKey).not.toBe(payload.chatKey);
    // The same checkout keeps the source's read-only ceiling (Devin, #2339).
    expect(prisma.workstream.create.mock.calls[0][0].data).toMatchObject({ chatReadOnly: 'picked' });
  });

  it('a continuation has no terminal of its own to open in Lab: it runs in its source\'s checkout (Bugbot, #2339)', async () => {
    prisma.project.findUnique.mockResolvedValue({
      name: 'proj', userId: 'owner', instanceId: 'box1', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf2', provider: 'claude-chat', backend: null, model: 'sonnet', workstream: { id: 'ws2', name: 'fix-login-2', askThread: null, handoffFrom: { id: 'ws1', name: 'fix-login', sessionTitle: 'Fix login' } } }],
    });
    const r = await chatTerminalFor('owner', 'p1', { workstream: 'fix-login-2' }, viewer);
    expect(r).toMatchObject({ status: 409, body: { code: 'handoff-continuation' } });
    expect(chatSends()).toEqual([]);
  });

  it('is not offered on an automation\'s run (Devin, #2339)', async () => {
    prisma.project.findUnique.mockResolvedValue({
      name: 'proj', kind: 'automation', userId: 'owner', instanceId: 'box1', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'main', askThread: null } }],
    });
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'restart', model: 'sonnet' }, viewer);
    expect(r.body).toMatchObject({ code: 'automation-run' });
    expect(prisma.workstream.create).not.toHaveBeenCalled();
  });

  it('takes the new session back when a lookup for its first turn throws (Bugbot, #2339)', async () => {
    const project = {
      name: 'proj', userId: 'owner', instanceId: 'box1', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'fix-login', askThread: null } }],
    };
    prisma.project.findUnique.mockResolvedValue(project);
    prisma.workstream.findUniqueOrThrow.mockResolvedValue({ name: 'fix-login', branch: 'fix-login', spaceId: null, projectId: 'p1', chatReadOnly: null, chatOrchestrator: null });
    prisma.workstream.create.mockImplementation(async () => {
      // The continuation's own lookup (chatTarget) fails once it exists.
      prisma.project.findUnique.mockRejectedValue(new Error('database went away'));
      return { id: 'ws2', name: 'fix-login-2' };
    });
    await expect(chatHandoffFor('owner', 'p1', { workstream: 'fix-login', mode: 'restart', model: 'sonnet' }, viewer)).rejects.toThrow('database went away');
    expect(prisma.workstream.delete).toHaveBeenCalledWith({ where: { id: 'ws2' } });
    expect(chatSends()).toEqual([]);
    prisma.workstream.create.mockReset();
  });

  it('keeps the new session when the box gave no answer, which may be a write turn it started (Bugbot, #2339)', async () => {
    const { AgentTransportError } = await import('../services/agentRegistry');
    prisma.workstream.findUniqueOrThrow.mockResolvedValue({ name: 'main', branch: 'main', spaceId: null, projectId: 'p1', chatReadOnly: null, chatOrchestrator: null });
    prisma.workstream.create.mockResolvedValue({ id: 'ws2', name: 'main-2' });
    vi.mocked(sendForProject).mockImplementationOnce(async (_h: unknown, type: string) => (type === 'tmux-foreground-cmd' ? { cmd: 'bash', dead: false } : (() => { throw new AgentTransportError('Agent request timed out: chat-send'); })()) as never);
    vi.mocked(sendForProject).mockImplementationOnce(async () => { throw new AgentTransportError('Agent request timed out: chat-send'); });
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'restart', model: 'sonnet' }, viewer);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(prisma.workstream.delete).not.toHaveBeenCalled();
    prisma.workstream.create.mockReset();
  });

  it('takes the new session back when the box\'s agent was not connected: it never got the turn (Devin, #2339)', async () => {
    const NotConnected = agentErrors.AgentNotConnectedError;
    prisma.workstream.findUniqueOrThrow.mockResolvedValue({ name: 'main', branch: 'main', spaceId: null, projectId: 'p1', chatReadOnly: null, chatOrchestrator: null });
    prisma.workstream.create.mockResolvedValue({ id: 'ws2', name: 'main-2' });
    vi.mocked(sendForProject).mockImplementationOnce(async (_h: unknown, type: string) => (type === 'tmux-foreground-cmd' ? { cmd: 'bash', dead: false } : (() => { throw new NotConnected('Instance agent not connected'); })()) as never);
    vi.mocked(sendForProject).mockImplementationOnce(async () => { throw new NotConnected('Instance agent not connected'); });
    await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'restart', model: 'sonnet' }, viewer);
    expect(prisma.workstream.delete).toHaveBeenCalledWith({ where: { id: 'ws2' } });
    prisma.workstream.create.mockReset();
  });

  it('a restart needs another agent or model, and an agent that can; a box that refuses it takes the new session back', async () => {
    expect((await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'restart' }, viewer)).status).toBe(400);
    expect((await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'restart', model: 'opus' }, viewer)).body).toMatchObject({ code: 'same-choice' });
    caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-live-v1', 'chat-context-v1', 'chat-handoff-v1'];
    expect((await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'restart', model: 'sonnet' }, viewer)).body).toMatchObject({ code: 'runner-update' });
    expect(prisma.workstream.create).not.toHaveBeenCalled();
  });

  it('answers the runner\'s engine refusal as a conflict, not a box fault (Devin, #2322)', async () => {
    vi.mocked(sendForProject).mockImplementation(async (_h: unknown, type: string) => {
      if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false } as never;
      throw new Error('engine-refused: the selected engine has no context in this chat yet');
    });
    const r = await chatHandoffFor('owner', 'p1', { workstream: 'main', mode: 'clear' }, viewer);
    expect(r).toMatchObject({ status: 409, body: { code: 'engine-refused', error: 'the selected engine has no context in this chat yet' } });
  });
});
