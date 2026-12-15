// The desktop's send and stop on a chat (POST /api/cli/v1/projects/:id/chat/messages and
// /chat/interrupt) follow web's own rule of who may, because they are web's own handlers:
// these run the REAL routes/chat.ts chatSendFor and chatInterruptFor, and the REAL
// projectSessionAccess (services/sessionAccess.ts), against a fake database and box. The
// chat's owner and a person it is shared with reach the box; anyone else gets web's 404 and
// nothing is sent, held or started. An approval's answer (/chat/approvals) is web's
// chatApprovalFor, so only the owner's reaches the box.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_VOICE_DISABLED_CONTEXT, demoVoiceTurn } from '../services/demoVoiceTurn';
import type { CliUser } from '../services/cliStore';

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  projectShare: { findUnique: vi.fn(async () => null as unknown) },
  chatResume: { findFirst: vi.fn(async () => null) },
  // No chat members (services/chatMemberAccess.ts): one refused here isn't let in as one.
  chatMember: { findMany: vi.fn(async () => []) },
  chatContinueLock: { findUnique: vi.fn(async () => null) },
  chatTranscript: { findFirst: vi.fn(async () => null), count: vi.fn(async () => 0) },
  chatTranscriptChunk: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
  chatHeldMessage: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []), create: vi.fn() },
  workflow: { update: vi.fn(async () => ({})) },
  workstream: { updateMany: vi.fn(async () => ({ count: 0 })), findUnique: vi.fn(async () => null) },
  user: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, displayName: where.id, unixUsername: where.id, googleEmail: `${where.id}@x` })) },
}));
vi.mock('../db', () => ({ prisma }));
const CAPS = ['chat-runner-v1', 'chat-trust-v1', 'chat-box-notice-v1', 'chat-restore-v1', 'chat-images-v1', 'chat-approvals-v1', 'chat-demo-voice-v1'];
const box = vi.hoisted(() => ({ calls: [] as Array<{ type: string; payload: unknown }> }));
vi.mock('../services/agentRegistry', async (orig) => ({
  ...(await orig<typeof import('../services/agentRegistry')>()),
  instanceAgentTransport: vi.fn(() => ({ capabilities: CAPS, helloReceived: true })),
  isProjectAgentConnected: vi.fn(() => true),
  onBoxAgentHello: vi.fn(() => () => {}),
  sendToInstanceAgent: vi.fn(),
  sendForProject: vi.fn(async (_host: unknown, type: string, payload: unknown) => {
    box.calls.push({ type, payload });
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-interrupt') return { interrupted: true };
    if (type === 'chat-permission-answer') return { answered: true };
    return { queued: false, turnId: 't1' };
  }),
}));
const ld = vi.hoisted(() => ({ on: new Set<string>(), voice: new Set<string>() }));
vi.mock('../services/featureFlags', async (orig) => ({
  ...(await orig<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string, user: { id: string }) => key === 'demo-voice-enabled' ? ld.voice.has(user.id) : ld.on.has(key)),
}));
vi.mock('../services/tmux', async (orig) => ({
  ...(await orig<typeof import('../services/tmux')>()),
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner-proj-agent'),
}));
vi.mock('./cliLifecyclePrisma', () => ({
  fullUser: async (u: CliUser) => ({ ...u, defaultAgentProvider: 'claude', earlyAccess: false, earlyAccessOff: false }),
}));

const { createPrismaCliChats } = await import('./cliChatsPrisma');
const chats = createPrismaCliChats();
const person = (id: string): CliUser => ({ id, googleEmail: `${id}@x`, unixUsername: id, displayName: id });

const projectRow = () => ({
  id: 'p1', archived: false, name: 'proj', userId: 'owner', instanceId: 'box-1', setupStatus: 'ready',
  repoUrl: null, chatTrustedAt: null, chatOrchestrator: false, environmentId: null,
  user: { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude', earlyAccess: false, earlyAccessOff: false, claudeGatewayEnabled: false },
  instance: { id: 'box-1', hostHome: '/home/owner', userId: 'owner', name: 'box-1', status: 'ready', kind: 'ec2' },
  workstreams: [{ name: 'main', askThread: null }],
  workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'main', askThread: null, chatReadOnly: null, chatOrchestrator: null } }],
});

beforeEach(() => {
  vi.clearAllMocks();
  box.calls = [];
  ld.on = new Set();
  ld.voice = new Set();
  prisma.project.findUnique.mockReset().mockResolvedValue(projectRow() as never);
  // Bob is a collaborator on p1; nobody else is.
  prisma.projectShare.findUnique.mockReset().mockImplementation((async ({ where }: { where: { projectId_userId: { userId: string } } }) =>
    where.projectId_userId.userId === 'bob' ? { projectId: 'p1', userId: 'bob', role: 'collaborator' } : null) as never);
});

const sent = () => box.calls.filter(c => c.type === 'chat-send');
const stopped = () => box.calls.filter(c => c.type === 'chat-interrupt');
const answered = () => box.calls.filter(c => c.type === 'chat-permission-answer');
const allow = { workstream: 'main', turnId: 'mwjgbhly-o7lz', id: 'p1', allow: true };

describe("the desktop's send and stop follow web's rule of who may", () => {
  it("the chat's owner sends and stops", async () => {
    const r = await chats.send(person('owner'), 'p1', { workstream: 'main', text: 'hi' });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect(sent()).toHaveLength(1);
    expect((await chats.interrupt(person('owner'), 'p1', { workstream: 'main' })).status).toBeLessThan(300);
    expect(stopped()).toHaveLength(1);
  });

  it('a person the chat is shared with sends and stops, as on web', async () => {
    const r = await chats.send(person('bob'), 'p1', { workstream: 'main', text: 'hi' });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect(sent()).toHaveLength(1);
    expect((await chats.interrupt(person('bob'), 'p1', { workstream: 'main' })).status).toBeLessThan(300);
    expect(stopped()).toHaveLength(1);
  });

  it("anyone else gets web's 404, and nothing reaches the box or is held", async () => {
    expect(await chats.send(person('eve'), 'p1', { workstream: 'main', text: 'hi' })).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect(await chats.interrupt(person('eve'), 'p1', { workstream: 'main' })).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect(box.calls).toEqual([]);
    expect(prisma.chatHeldMessage.create).not.toHaveBeenCalled();
  });
});

describe('demo voice context on shared chat sends', () => {
  it.each([['owner'], ['bob'], ['owner', 'bob']].map(accounts => ({ accounts })))('uses the authenticated sender ($accounts)', async ({ accounts }) => {
    vi.stubEnv('TERMAG_DEMO_VOICE_URL', 'http://unused.example.test');
    vi.stubEnv('TERMAG_DEMO_VOICE_TOKEN', 'fixture');
    try {
      ld.voice = new Set(accounts);
      const result = await chats.send(person('bob'), 'p1', { workstream: 'main', text: 'fixture chat' });
      expect(result.status).toBe(202);
      const { demoVoiceContext } = sent()[0].payload as { demoVoiceContext: string };
      if (!accounts.includes('bob')) expect(demoVoiceContext).toBe(DEMO_VOICE_DISABLED_CONTEXT);
      else expect(demoVoiceTurn.actor(demoVoiceContext, { userId: 'owner', instanceId: 'box-1' })).toBe('bob');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the desktop's Allow or Deny follows web's rule: the owner's only", () => {
  beforeEach(() => { ld.on = new Set(['review-chat-approvals-enabled']); });

  it("the chat's owner answers what its turn asked, by its turn and request", async () => {
    expect(await chats.approval(person('owner'), 'p1', allow)).toEqual({ status: 200, body: { answered: true } });
    expect(answered()).toEqual([{ type: 'chat-permission-answer', payload: { chatKey: expect.any(String), turnId: 'mwjgbhly-o7lz', id: 'p1', allow: true, answeredBy: { userId: 'owner', name: expect.any(String), role: 'owner' } } }]);
  });

  it("a person it is shared with can't allow a command on the owner's box, and anyone else gets web's 404", async () => {
    expect(await chats.approval(person('bob'), 'p1', allow)).toMatchObject({ status: 403, body: { code: 'not-owner' } });
    expect(await chats.approval(person('eve'), 'p1', allow)).toMatchObject({ status: 404 });
    expect(box.calls).toEqual([]);
  });

  it('is refused with review-chat-approvals-enabled off for the owner, asking the box nothing', async () => {
    ld.on = new Set();
    expect(await chats.approval(person('owner'), 'p1', allow)).toMatchObject({ status: 403, body: { code: 'approvals-off' } });
    expect(box.calls).toEqual([]);
  });
});
