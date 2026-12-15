// review-chat-approvals-enabled: the owner's send carries `approvals`, so their review
// chat's turn on a pull request's checkout runs the review tier and asks them before it runs something. Off, a
// collaborator's send (who can't answer), or a box whose agent lacks chat-approvals-v1, and the send carries none.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  // Every send checks for a resume onto this box whose session is still to restore: none here.
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn() },
  // chatLaunchFor reads whether the owner has the Claude gateway on.
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })) },
}));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    return { queued: false, turnId: 't1' };
  }),
}));
const access = vi.hoisted(() => ({ isOwner: true }));
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 403; },
  projectSessionAccess: vi.fn(async () => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: access.isOwner, session: 'owner_proj_agent',
    project: { ownerUsername: 'owner' },
  })),
}));
const flagsOn = vi.hoisted(() => ({ keys: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => flagsOn.keys.has(key)) }));
vi.mock('../services/fireworksFlag', () => ({ fireworksModelsForBox: vi.fn(async () => null), fireworksToolSearchForBox: vi.fn(async () => false), fireworksOfferedTo: vi.fn(async () => null) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatSendFor } from './chat';
import { sendForProject } from '../services/agentRegistry';
import { CHAT_APPROVALS_FLAG } from '../services/chatRunner';

const sent = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-send').map(c => c[2] as Record<string, unknown>);
const sender = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;
const send = () => chatSendFor('owner', 'p1', { workstream: 'review-4242', text: 'Review it' }, sender);

beforeEach(() => {
  vi.clearAllMocks();
  access.isOwner = true;
  flagsOn.keys = new Set([CHAT_APPROVALS_FLAG]);
  caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-approvals-v1'];
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'review-4242', askThread: null } }],
  });
  prisma.workflow.update.mockResolvedValue({});
});

describe('chat send and the review tier', () => {
  it("carries approvals on the owner's send, with the flag on for them, to a runner that has the tier", async () => {
    expect((await send()).status).toBe(202);
    expect(sent()[0].approvals).toBe(true);
    // The mode is still the project's trust: the box settles a PR checkout's turn to the tier itself.
    expect(sent()[0].permissionMode).toBe('dontAsk');
  });

  it('carries none with the flag off, on a collaborator\'s send, or to a runner without chat-approvals-v1', async () => {
    flagsOn.keys = new Set();
    await send();
    access.isOwner = false;
    flagsOn.keys = new Set([CHAT_APPROVALS_FLAG]);
    await send();
    access.isOwner = true;
    caps.list = ['chat-runner-v1', 'chat-trust-v1'];
    await send();
    expect(sent().map(p => p.approvals)).toEqual([undefined, undefined, undefined]);
  });

  it('carries none for a session its owner kept read-only (chatReadOnly): that ceiling only ever lowers a turn', async () => {
    for (const chatReadOnly of ['picked', 'fetched']) {
      prisma.project.findUnique.mockResolvedValue({
        name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
        instance: { hostHome: '/home/owner', userId: 'owner' },
        workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'review-4242', askThread: null, chatReadOnly } }],
      });
      await send();
    }
    expect(sent().map(p => p.approvals)).toEqual([undefined, undefined]);
  });

  // review: an update's turn has nobody to answer its asks. Outside No prompts (chat.reviewBypass.test.ts)
  // it carries none, so a review chat runs it read-only rather than wait 15 minutes on each ask.
  it("carries none on a session follow's update outside No prompts, sent or held for a parked box and delivered later", async () => {
    const { FOLLOW_MARK } = await import('../services/prFollowMessage');
    const update = `[termag] Update on termag#4242: a conflict.${FOLLOW_MARK}This is an automatic update from termag`;
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: update }, sender, { noLive: true, noContinue: true, agentWritten: true });
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: update }, sender, { delivering: true, noLive: true });
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: 'Review it' }, sender, { delivering: true });
    expect(sent().map(p => p.approvals)).toEqual([undefined, undefined, true]);
    // Nor is an update the owner's turn, sent or held: it never says the chat's tier (#1927).
    expect(sent().map(p => p.ownerTurn)).toEqual([undefined, undefined, true]);
  });

  it("carries none on a send an agent wrote in the owner's name (an ask's finish notice), but does on their own held message", async () => {
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: 'The ask finished' }, sender, { delivering: true, noLive: true, agentWritten: true });
    // The owner's message, held while the box woke and delivered now (deliverHeldMessage).
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: 'Review it' }, sender, { delivering: true });
    expect(sent().map(p => p.approvals)).toEqual([undefined, true]);
    // Nor is the notice the owner's turn: it never says the chat's tier (Security Agent, #1927).
    expect(sent().map(p => p.ownerTurn)).toEqual([undefined, true]);
  });
});
