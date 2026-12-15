// A person's message in an ask's chat whose thread termag's default for asks started on Fireworks
// (services/askDefault.ts): resolved as the thread's ask turns are, carried with the fallback the box runs on
// Claude by where Fireworks can't start, and on Claude from then on once it can't run there. A thread with no
// default names no --model, as before.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const KIMI = 'accounts/fireworks/models/kimi-k3';
const GLM = 'accounts/fireworks/models/glm-5p3-flash';
const LISTED = { models: [{ id: GLM, label: 'GLM', context: 202752 }, { id: KIMI, label: 'Kimi K3', context: 262144 }], defaultModel: GLM, fastModel: GLM };
const CAPS = ['chat-runner-v1', 'chat-trust-v1', 'ask-chat-v1', 'ask-model-v1', 'ask-backend-v1', 'chat-backend-v1', 'fireworks-v1', 'chat-backend-fallback-v1', 'ask-backend-fallback-v1'];

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })) },
  // An ask's history reads the workstream, the owner's keys and its box (effort-choice-enabled): none here.
  workstream: { findUnique: vi.fn(async () => ({ name: 'ask-abc' })) },
  userCredential: { findUnique: vi.fn(async () => null) },
  instance: { findUnique: vi.fn(async () => null) },
}));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-history') return { running: false, sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [] };
    return { queued: false, turnId: 't1' };
  }),
}));
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 403; },
  projectSessionAccess: vi.fn(async () => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: true, session: 'owner_proj_agent',
    project: { ownerUsername: 'owner' },
  })),
}));
const ld = vi.hoisted(() => ({ askDefault: '' }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string) => key === 'ask-model-choice-enabled' || key === 'ask-fireworks-enabled'),
  stringVariation: vi.fn(async (key: string, _u: unknown, fallback: string) => (key === 'ask-default-model' ? ld.askDefault : fallback)),
}));
vi.mock('../services/fireworksFlag', () => ({ fireworksModelsForBox: vi.fn(async () => null), fireworksToolSearchForBox: vi.fn(async () => false), fireworksOfferedTo: vi.fn(async () => null) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/chatSpace', () => ({ turnMemorySpace: vi.fn(async () => undefined) }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));
vi.mock('../services/inferenceDefault', async (orig) => ({
  ...(await orig<typeof import('../services/inferenceDefault')>()),
  resolveDefaultInference: vi.fn(),
}));

import { chatHistoryFor, chatSendFor } from './chat';
import { sendForProject } from '../services/agentRegistry';
import { onChatSendTaken, type ChatSendTaken } from '../services/chatRunner';
import { resolveDefaultInference } from '../services/inferenceDefault';

const sent = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-send').map(c => c[2] as Record<string, unknown>);
const viewer = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;

function askChat(row: { backend: string | null; model: string | null; defaultBackend: string | null }) {
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    user: { claudeGatewayEnabled: true },
    instance: { id: 'box1', name: 'devbox', kind: 'ec2', hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', ...row, workstream: {
      id: 'ws1', name: 'ask-abc', askThread: { id: 'thread1', workstream: 'main', baseSha: null, originUser: { id: 'owner', displayName: 'O', unixUsername: 'owner', googleEmail: 'o@example.com' } },
    } }],
  });
  prisma.workflow.findFirst.mockResolvedValue({ id: 'wf1', ...row });
}

beforeEach(() => {
  vi.clearAllMocks();
  caps.list = CAPS;
  ld.askDefault = '';
  prisma.workflow.update.mockResolvedValue({});
  vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: 'fireworks', fireworks: LISTED, toolSearch: false });
});

describe("a person's message in a defaulted ask thread's chat", () => {
  it('runs on Fireworks with the fallback, on the model the default names now, and writes nothing', async () => {
    askChat({ backend: null, model: null, defaultBackend: 'fireworks' });
    ld.askDefault = `fireworks:${KIMI}`;
    expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi' }, viewer)).status).toBe(202);
    expect(sent()[0]).toMatchObject({ model: KIMI, backend: 'fireworks', fastModel: GLM, backendFallback: { model: null } });
    expect(vi.mocked(resolveDefaultInference).mock.calls[0][0]).toMatchObject({ surface: 'ask', instanceId: 'box1', sticky: 'fireworks', resume: true });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(prisma.workflow.updateMany).not.toHaveBeenCalled();
  });

  it("falls back to the box's default Claude model where Fireworks can't run now, never a 409, and keeps the thread there", async () => {
    askChat({ backend: null, model: null, defaultBackend: 'fireworks' });
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: null, reason: 'ask-flags-off' });
    expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi' }, viewer)).status).toBe(202);
    expect(sent()[0]).not.toHaveProperty('model');
    expect(sent()[0]).not.toHaveProperty('backend');
    expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf1' }), data: { backend: null, model: null, defaultBackend: 'claude' } });
  });

  it('tells who sent it and the box\'s answer, as any chat\'s send does: a comment batch sent to a kept Ask is followed to its turn (Devin, #2614)', async () => {
    askChat({ backend: null, model: null, defaultBackend: 'fireworks' });
    ld.askDefault = `fireworks:${KIMI}`;
    const heard: ChatSendTaken[] = [];
    const stop = onChatSendTaken(t => { heard.push(t); });
    try {
      expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi', sendId: '0b6f3c1e-4b7a-4d2e-9f00-3a1b2c3d4e5f' }, viewer)).status).toBe(202);
    } finally { stop(); }
    expect(heard).toMatchObject([{ projectId: 'p1', workstream: 'ask-abc', senderId: 'owner', sendId: '0b6f3c1e-4b7a-4d2e-9f00-3a1b2c3d4e5f', text: 'hi', answer: { queued: false, turnId: 't1' }, delivering: false }]);
  });

  it('a thread with no default, or one already on Claude, names no --model as before, and nothing is resolved', async () => {
    for (const defaultBackend of [null, 'claude']) {
      askChat({ backend: null, model: null, defaultBackend });
      expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi' }, viewer)).status).toBe(202);
      expect(sent().at(-1)).not.toHaveProperty('model');
      expect(sent().at(-1)).not.toHaveProperty('backend');
    }
    expect(resolveDefaultInference).not.toHaveBeenCalled();
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(prisma.workflow.updateMany).not.toHaveBeenCalled();
  });

  it('a tier picked here makes the thread explicit and clears its default', async () => {
    askChat({ backend: null, model: null, defaultBackend: 'fireworks' });
    expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi', model: 'opus' }, viewer)).status).toBe(202);
    expect(resolveDefaultInference).not.toHaveBeenCalled();
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { backend: null, model: 'opus', defaultBackend: null } });
  });
});

describe("a defaulted ask thread's chat shows what its next message runs on", () => {
  const PDF = [{ mediaType: 'application/pdf', data: Buffer.from('%PDF-1.7\n%body').toString('base64'), name: 'spec.pdf' }];

  it("reports the Fireworks model the default names now, offers no PDFs, and Claude's tier where it can't run", async () => {
    caps.list = [...CAPS, 'chat-images-v1', 'chat-pdfs-v1'];
    askChat({ backend: null, model: null, defaultBackend: 'fireworks' });
    ld.askDefault = `fireworks:${KIMI}`;
    const shown = (await chatHistoryFor('owner', 'p1', { workstream: 'ask-abc' })).body as Record<string, unknown>;
    // Marked as the default, so the composer sends a pick of it, which pins it.
    expect(shown).toMatchObject({ model: KIMI, backend: 'fireworks', pdfInput: false, modelDefaulted: true });
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: null, reason: 'ask-flags-off' });
    const claude = (await chatHistoryFor('owner', 'p1', { workstream: 'ask-abc' })).body as Record<string, unknown>;
    expect(claude).not.toHaveProperty('backend');
    expect(claude).not.toHaveProperty('modelDefaulted');
    expect(claude.model).not.toBe(KIMI);
    expect(claude.pdfInput).toBe(true);
    // Reading the history saves nothing: the default is resolved again at each send.
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(prisma.workflow.updateMany).not.toHaveBeenCalled();
  });

  it('a pick of the Fireworks model it shows makes it the thread\'s, clearing the default', async () => {
    askChat({ backend: null, model: null, defaultBackend: 'fireworks' });
    vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
    const flags = await import('../services/fireworksFlag');
    vi.mocked(flags.fireworksOfferedTo).mockResolvedValueOnce(LISTED as never);
    vi.mocked(flags.fireworksModelsForBox).mockResolvedValueOnce(LISTED as never);
    const r = await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi', backend: 'fireworks', model: KIMI }, viewer);
    vi.unstubAllEnvs();
    expect(r.status).toBe(202);
    expect(sent()[0]).toMatchObject({ model: KIMI, backend: 'fireworks' });
    expect(sent()[0]).not.toHaveProperty('backendFallback');
    expect(resolveDefaultInference).not.toHaveBeenCalled();
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { backend: 'fireworks', model: KIMI, defaultBackend: null } });
  });

  it("refuses a PDF the turn would carry to Fireworks, as an explicit Fireworks chat does, before the box is asked", async () => {
    caps.list = [...CAPS, 'chat-images-v1', 'chat-pdfs-v1'];
    askChat({ backend: null, model: null, defaultBackend: 'fireworks' });
    const r = await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'read this', images: PDF }, viewer);
    expect(r).toMatchObject({ status: 409, body: { code: 'pdfs-unsupported' } });
    expect(sent()).toHaveLength(0);
    // On Claude (the default can't run now), it goes.
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: null, reason: 'ask-flags-off' });
    expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'read this', images: PDF }, viewer)).status).toBe(202);
  });
});

describe("a message in an ask's chat steers like any chat's (ask-chat-steer-v1, chat-queue-only-v1)", () => {
  it("the owner's message goes with live input, which a box from before ask-chat-steer-v1 drops (it waits as the next turn)", async () => {
    caps.list = [...CAPS, 'chat-live-v1'];
    askChat({ backend: null, model: null, defaultBackend: 'claude' });
    expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'also check the tests' }, viewer)).status).toBe(202);
    expect(sent()[0]).toMatchObject({ liveInput: true });
    expect(sent()[0]).not.toHaveProperty('queueOnly');
  });

  it('its history says the owner\'s messages go live only from a box with ask-chat-steer-v1', async () => {
    askChat({ backend: null, model: null, defaultBackend: 'claude' });
    caps.list = [...CAPS, 'chat-live-v1'];
    expect(((await chatHistoryFor('owner', 'p1', { workstream: 'ask-abc' })).body as Record<string, unknown>).sendsLive).toBe(false);
    caps.list = [...CAPS, 'chat-live-v1', 'ask-chat-steer-v1'];
    expect(((await chatHistoryFor('owner', 'p1', { workstream: 'ask-abc' })).body as Record<string, unknown>).sendsLive).toBe(true);
  });

  it('a notice (noLive) goes queueOnly with live input to a box that keeps it out of the running turn, and without live input to one that would not', async () => {
    askChat({ backend: null, model: null, defaultBackend: 'claude' });
    caps.list = [...CAPS, 'chat-live-v1', 'chat-queue-only-v1'];
    await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: '[termag] the ask finished' }, viewer, { noLive: true, agentWritten: true });
    expect(sent()[0]).toMatchObject({ liveInput: true, queueOnly: true });
    caps.list = [...CAPS, 'chat-live-v1'];
    await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: '[termag] the ask finished' }, viewer, { noLive: true, agentWritten: true });
    expect(sent()[1]).not.toHaveProperty('liveInput');
    expect(sent()[1]).not.toHaveProperty('queueOnly');
  });
});
