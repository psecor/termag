// A chat's approvals with people in it: a member's turn asks as the owner's
// would, the owner and the members with Can approve answer, everyone else watches, and the approvals flag is
// read for the owner. Sammy is a member of the owner's main chat (ws1).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn(async () => ({})) },
  // The owner, as chatLaunchFor reads them.
  user: { findUnique: vi.fn(async () => ({ id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude', claudeGatewayEnabled: true })) },
}));
vi.mock('../db', () => ({ prisma }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1', 'chat-approvals-v1', 'chat-cursor-v1'] })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-history') return { running: false, sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [] };
    if (type === 'chat-permission-answer') return { answered: true };
    return { queued: false, turnId: 't1' };
  }),
}));
const access = vi.hoisted(() => ({ grantWs: 'ws1', canApprove: true, still: true }));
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
  chatOwnerLd: vi.fn(async () => ({ id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude', claudeGatewayEnabled: true })),
  chatMemberStillJoined: vi.fn(async () => access.still),
  chatSessionAccess: vi.fn(async (userId: string) => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: userId === 'owner', session: 'owner_proj_agent', project: { ownerUsername: 'owner' },
    ...(userId === 'owner' ? {} : { chatMember: { memberId: 'm1', workstreamId: access.grantWs, canApprove: access.canApprove } }),
  })),
}));
// review-chat-approvals-enabled, on for whoever is in `approvalsFor`.
const ld = vi.hoisted(() => ({ approvalsFor: new Set<string>(['owner']) }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string, user: { id: string }) => key === 'review-chat-approvals-enabled' && ld.approvalsFor.has(user.id)) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatApprovalFor, chatHistoryFor, chatSendFor } from './chat';
import { sendForProject } from '../services/agentRegistry';
import { chatMemberStillJoined } from '../services/chatMemberAccess';

const sent = (type: string) => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === type).map(c => c[2] as Record<string, unknown>);
const sammy = { id: 'sammy', googleEmail: 's@example.com', displayName: 'Sammy', unixUsername: 'sammy', defaultAgentProvider: 'claude' } as never;
const owner = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  access.grantWs = 'ws1';
  access.canApprove = true;
  access.still = true;
  ld.approvalsFor = new Set(['owner']);
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'sonnet', workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
});

const answer = (who: string, viewer: unknown) => chatApprovalFor(who, 'p1', { workstream: 'main', turnId: 'mwjgbhly-o7lz', id: 'p1', allow: true }, viewer as never);

describe("a chat's approvals with members in it", () => {
  it('lets a member with Can approve answer, as the owner, saying who answered', async () => {
    expect(await answer('sammy', sammy)).toEqual({ status: 200, body: { answered: true } });
    expect(sent('chat-permission-answer')[0]).toMatchObject({ allow: true, answeredBy: { userId: 'sammy', name: 'Sammy', role: 'member' } });
  });

  it('refuses a member without Can approve, and reads the flag for the owner, not the member', async () => {
    access.canApprove = false;
    expect(await answer('sammy', sammy)).toMatchObject({ status: 403, body: { code: 'not-owner' } });
    access.canApprove = true;
    ld.approvalsFor = new Set(['sammy']);
    expect(await answer('sammy', sammy)).toMatchObject({ status: 403, body: { code: 'approvals-off' } });
    expect(sent('chat-permission-answer')).toEqual([]);
  });

  it('reads the grant again right before the box hears it: a member removed or let off Can approve meanwhile is refused (Devin, #2681)', async () => {
    access.still = false;
    expect(await answer('sammy', sammy)).toMatchObject({ status: 403, body: { code: 'not-owner' } });
    expect(vi.mocked(chatMemberStillJoined)).toHaveBeenCalledWith('m1', { canApprove: true });
    expect(sent('chat-permission-answer')).toEqual([]);
  });

  it("tells a member the chat's turns run the review tier, by the owner's flag (Bugbot, #2681)", async () => {
    expect((await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy)).body).toMatchObject({ reviewApprovalsOn: true });
    ld.approvalsFor = new Set(['sammy']);
    expect((await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy)).body).not.toHaveProperty('reviewApprovalsOn');
  });

  it("never tells a member it on a Cursor chat, where their turns stay read-only, while the owner still hears it (Bugbot, #2681)", async () => {
    prisma.project.findUnique.mockResolvedValue({
      name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'cursor-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'main', askThread: null } }],
    });
    expect((await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy)).body).not.toHaveProperty('reviewApprovalsOn');
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' } as never, { id: 'owner', googleEmail: 'o@example.com' } as never)).body).toMatchObject({ reviewApprovalsOn: true });
  });

  it('still lets the owner answer', async () => {
    expect((await answer('owner', owner)).status).toBe(200);
    expect(sent('chat-permission-answer')[0]).toMatchObject({ answeredBy: { userId: 'owner', role: 'owner' } });
  });

  it("tells a member whether they answer or watch, and the owner nothing new", async () => {
    expect((await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy)).body).toMatchObject({ approvalsYou: 'answer' });
    access.canApprove = false;
    expect((await chatHistoryFor('sammy', 'p1', { workstream: 'main' } as never, sammy)).body).toMatchObject({ approvalsYou: 'watch' });
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' } as never, owner)).body).not.toHaveProperty('approvalsYou');
  });

  it("asks on a member's turn while the owner has approvals on, whatever the member has", async () => {
    expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi' }, sammy)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ approvals: true });
    expect(sent('chat-send')[0]).not.toHaveProperty('reviewBypass');
    vi.mocked(sendForProject).mockClear();
    ld.approvalsFor = new Set(['sammy']);
    expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi' }, sammy)).status).toBe(202);
    expect(sent('chat-send')[0]).not.toHaveProperty('approvals');
  });

  it("never on a Cursor chat: its review tier asks nobody, so a member's turn stays read-only (the Security Agent, #2681)", async () => {
    prisma.project.findUnique.mockResolvedValue({
      name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'cursor-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'main', askThread: null } }],
    });
    expect((await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'hi' }, sammy)).status).toBe(202);
    expect(sent('chat-send')[0]).not.toHaveProperty('approvals');
  });
});
