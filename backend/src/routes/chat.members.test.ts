// A joined chat member on the chat routes: they send on the chat's own
// model, never pick it; they reach only the workstream their grant is for, by id; and the routes that don't
// opt in still refuse them. Sammy is a member of the owner's main chat (ws1).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn(async () => ({})) },
  user: {
    findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })),
    findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map(id => ({ id, displayName: id === 'owner' ? 'O' : null, unixUsername: id }))),
  },
  chatMember: { findMany: vi.fn(async () => [{ userId: 'sammy', user: { displayName: 'Sammy', unixUsername: 'sammy' } }]) },
  chatPeopleMessage: { findMany: vi.fn(async () => [] as unknown[]), updateMany: vi.fn(async () => ({ count: 0 })) },
}));
vi.mock('../db', () => ({ prisma }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1'] })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-history') return { running: false, sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [], handoffFrom: { id: 'h1', from: { workstream: 'secret-plan' } }, handedOff: { id: 'h2', to: { workstream: 'other' } } };
    return { queued: false, turnId: 't1' };
  }),
}));
const access = vi.hoisted(() => ({ grantWs: 'ws1' }));
const member = vi.hoisted(() => ({ joined: true }));
vi.mock('../services/sessionAccess', () => {
  class SessionAccessError extends Error { constructor(public status: number, message: string) { super(message); } }
  return {
    SessionAccessError,
    // Owner-or-share: the owner only, here.
    projectSessionAccess: vi.fn(async (userId: string) => {
      if (userId !== 'owner') throw new SessionAccessError(404, 'Project not found');
      return () => ({ host: { userId: 'owner', instanceId: 'box1' }, isOwner: true, session: 'owner_proj_agent', project: { ownerUsername: 'owner' } });
    }),
  };
});
vi.mock('../services/chatMemberAccess', () => ({
  chatOwnerLd: vi.fn(async () => ({ id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' })),
  chatMemberStillJoined: vi.fn(async () => member.joined),
  chatSessionAccess: vi.fn(async (userId: string) => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: userId === 'owner', session: 'owner_proj_agent', project: { ownerUsername: 'owner' },
    ...(userId === 'owner' ? {} : { chatMember: { memberId: 'm1', workstreamId: access.grantWs, canApprove: false } }),
  })),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
const effortChoice = vi.hoisted(() => ({ on: true }));
vi.mock('../services/effortChoice', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/effortChoice')>()),
  effortChoiceOnForBox: vi.fn(async () => effortChoice.on),
}));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatHistoryFor, chatSendFor, chatTerminalFor } from './chat';
import { instanceAgentTransport, sendForProject } from '../services/agentRegistry';

const sent = (type: string) => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === type).map(c => c[2] as Record<string, unknown>);
const sammy = { id: 'sammy', googleEmail: 's@example.com', displayName: 'Sammy', unixUsername: 'sammy', defaultAgentProvider: 'claude' } as never;
const owner = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  access.grantWs = 'ws1';
  member.joined = true;
  effortChoice.on = true;
  vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1'] } as never);
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'sonnet', workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
});

describe('a chat member on the chat routes', () => {
  it("sends on the chat's own model: a model the member names is neither run nor saved (Devin, #2669)", async () => {
    const r = await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi', model: 'opus', effort: 'max' }, sammy);
    expect(r.status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ model: 'sonnet' });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it("still lets the owner pick the chat's model", async () => {
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', model: 'opus' }, owner)).status).toBe(202);
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { backend: null, model: 'opus' } });
  });

  it("refuses a chat that has the member's chat's name but not its id, as after a rename (Devin, #2669)", async () => {
    access.grantWs = 'ws-other';
    expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi' }, sammy)).status).toBe(404);
    expect(sent('chat-send')).toEqual([]);
  });

  it("reads the chat without the box's handoff records, which name the owner's other sessions (Bugbot, #2669)", async () => {
    const member = await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy);
    expect(member.status).toBe(200);
    expect(member.body).not.toHaveProperty('handoffFrom');
    expect(member.body).not.toHaveProperty('handedOff');
    const own = await chatHistoryFor('owner', 'p1', { workstream: 'main' } as never, owner);
    expect(own.body).toMatchObject({ handoffFrom: { id: 'h1' }, handedOff: { id: 'h2' } });
  });

  it("offers a member no context actions: the context route doesn't take them (Bugbot, #2669)", async () => {
    expect((await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy)).body).not.toHaveProperty('contextActions');
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' } as never, owner)).body).toHaveProperty('contextActions');
  });

  it("tells a box with chat-sender-v1 who sent the turn and who is in the chat", async () => {
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1', 'chat-sender-v1'] } as never);
    expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi' }, sammy)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({
      text: 'hi', from: { id: 'sammy', name: 'Sammy', role: 'member' },
      people: [{ id: 'owner', name: 'O', role: 'owner' }, { id: 'sammy', name: 'Sammy', role: 'member' }],
    });
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1'] } as never);
  });

  describe("effort is the owner's alone (2026-12-09)", () => {
    const effortBox = () => vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1', 'chat-effort-v1'] } as never);
    const keep = (effort: string | null) => prisma.project.findUnique.mockResolvedValue({
      name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'sonnet', effort, workstream: { id: 'ws1', name: 'main', askThread: null } }],
    });

    it("runs a member's turn at the model's own effort, not the one they sent, when the chat keeps none", async () => {
      effortBox();
      keep(null);
      expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi', effort: 'max' }, sammy)).status).toBe(202);
      expect(sent('chat-send')[0]).not.toHaveProperty('effort');
      expect(prisma.workflow.update).not.toHaveBeenCalled();
    });

    it("runs a member's turn at the chat's kept effort, whatever they sent", async () => {
      effortBox();
      keep('low');
      expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi', effort: 'max' }, sammy)).status).toBe(202);
      expect(sent('chat-send')[0]).toMatchObject({ effort: 'low' });
      expect(prisma.workflow.update).not.toHaveBeenCalled();
    });

    it('reads the kept effort only behind effort-choice-enabled, as an ask thread does', async () => {
      effortBox();
      keep('high');
      effortChoice.on = false;
      expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi', effort: 'high' }, sammy)).status).toBe(202);
      expect(sent('chat-send')[0]).not.toHaveProperty('effort');
    });

    it("still sends the owner's own effort with their message", async () => {
      effortBox();
      keep('low');
      expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', effort: 'max' }, owner)).status).toBe(202);
      expect(sent('chat-send')[0]).toMatchObject({ effort: 'max' });
    });

    it("offers a member's composer no effort, and the owner's one", async () => {
      effortBox();
      expect((await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy)).body).toMatchObject({ effortInput: false });
      expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' } as never, owner)).body).toMatchObject({ effortInput: true });
    });
  });

  describe('people-only messages', () => {
    // As the transcript's window reads them: newest first.
    const rows = [
      { id: 'pm2', senderId: 'owner', text: 'yes', audience: 'people', createdAt: new Date(), toAgentAt: null },
      { id: 'pm1', senderId: 'sammy', text: 'maybe option 2?', audience: 'people', createdAt: new Date(), toAgentAt: null },
    ];

    it("go to the agent ahead of the next person's words, and are marked once the box takes the send", async () => {
      prisma.chatPeopleMessage.findMany.mockResolvedValueOnce(rows);
      expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'do it' }, owner)).status).toBe(202);
      const text = sent('chat-send')[0].text as string;
      expect(text.startsWith('<termag-aside n="2">\nSince your last turn')).toBe(true);
      expect(text).toContain('sammy (member): maybe option 2?\nO (owner): yes\n</termag-aside>\ndo it');
      expect(prisma.chatPeopleMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workstreamId: 'ws1' }, take: 200 }));
      expect(prisma.chatPeopleMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['pm1', 'pm2'] }, toAgentAt: null } }));
    });

    it('stay for the next send when the box refuses this one to start', async () => {
      prisma.chatPeopleMessage.findMany.mockResolvedValueOnce(rows);
      vi.mocked(sendForProject).mockImplementationOnce(async (_h: unknown, type: string) => (type === 'tmux-foreground-cmd' ? { cmd: 'bash', dead: false } : { notStarted: true }) as never);
      vi.mocked(sendForProject).mockImplementationOnce(async () => ({ notStarted: true }) as never);
      await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'do it' }, sammy);
      expect(prisma.chatPeopleMessage.updateMany).not.toHaveBeenCalled();
    });

    it('stay for the next send when the box queues this one, since Queue may edit or drop it (Bugbot, #2794)', async () => {
      prisma.chatPeopleMessage.findMany.mockResolvedValueOnce(rows);
      vi.mocked(sendForProject).mockImplementationOnce(async (_h: unknown, type: string) => (type === 'tmux-foreground-cmd' ? { cmd: 'bash', dead: false } : { queued: true, position: 1 }) as never);
      vi.mocked(sendForProject).mockImplementationOnce(async () => ({ queued: true, position: 1 }) as never);
      await chatSendFor('owner', 'p1', { workstream: 'main', text: 'do it' }, owner);
      expect(sent('chat-send')[0]?.text).toContain('<termag-aside n="2">');
      expect(prisma.chatPeopleMessage.updateMany).not.toHaveBeenCalled();
    });

    it('never go with a slash command, which the engine must read first', async () => {
      prisma.chatPeopleMessage.findMany.mockResolvedValueOnce(rows);
      await chatSendFor('owner', 'p1', { workstream: 'main', text: '/compact' }, owner);
      expect(prisma.chatPeopleMessage.findMany).not.toHaveBeenCalled();
      expect(sent('chat-send')[0]?.text ?? '/compact').toBe('/compact');
    });
  });

  it('refuses a send whose member was removed while it waited, before the box hears it (Devin, #2672)', async () => {
    member.joined = false;
    expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi' }, sammy)).status).toBe(404);
    expect(sent('chat-send')).toEqual([]);
  });

  it('is refused by a route that does not opt in, such as the terminal', async () => {
    expect((await chatTerminalFor('sammy', 'p1', { workstream: 'main' }, sammy)).status).toBe(404);
  });
});
