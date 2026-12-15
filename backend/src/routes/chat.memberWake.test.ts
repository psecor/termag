// A chat member's send and the owner's parked box: it starts the
// box as its owner and the owner is told who woke it. There is no Can wake (2026-12-08): every joined member's
// send wakes it. Sammy is a member of the owner's main chat (ws1).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  facts: {} as Record<string, unknown>,
  held: [] as Array<{ id: string; text: string; error: string | null; senderId: string; imageTypes: string[] }>,
  starts: [] as Array<{ by: string; box: string }>,
  member: true,
  // Who is still a joined member, per sender, when a test sets it; else everyone (with h.member).
  wakers: null as Set<string> | null,
  suspended: new Set<string>(),
  queued: null as Array<{ id: string; senderId: string }> | null,
  // What a start answers, and the box's status after it (startTaken).
  startStatus: 202,
  boxAfter: 'starting',
}));
const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  workflow: { update: vi.fn() },
  workstream: { findUnique: vi.fn(async () => ({ name: 'main' })) },
  chatResume: { findFirst: vi.fn(async () => null) },
  chatHeldMessage: { findMany: vi.fn(async () => h.queued ?? [{ id: 'h1', senderId: 'sammy' }]) },
  instance: { findUnique: vi.fn(async () => ({ status: h.boxAfter })) },
  user: {
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, googleEmail: `${where.id}@example.com`, displayName: where.id === 'sammy' ? 'Sammy' : 'Pat', unixUsername: where.id, defaultAgentProvider: null, claudeGatewayEnabled: true, suspendedAt: h.suspended.has(where.id) ? new Date() : null })),
    findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map(id => ({ id, displayName: id === 'sammy' ? 'Sammy' : 'Pat', unixUsername: id }))),
  },
}));
vi.mock('../db', () => ({ prisma }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['chat-runner-v1', 'chat-trust-v1'], helloReceived: false })),
  isProjectAgentConnected: vi.fn(() => false),
  onBoxAgentHello: vi.fn(() => () => {}),
  sendToInstanceAgent: vi.fn(),
  sendForProject: vi.fn(async () => ({ queued: false, turnId: 't1' })),
}));
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 404; },
  projectSessionAccess: vi.fn(async () => { throw new Error('not owner-or-share'); }),
}));
vi.mock('../services/chatMemberAccess', () => ({
  chatOwnerLd: vi.fn(async () => ({ id: 'owner', googleEmail: 'o@example.com', displayName: 'Pat', unixUsername: 'owner', defaultAgentProvider: 'claude' })),
  chatMemberStillJoined: vi.fn(async () => true),
  chatSessionAccess: vi.fn(async (userId: string) => (role: string, workstream: string) => {
    if (userId !== 'owner' && (!h.member || workstream !== 'main' || (h.wakers && !h.wakers.has(userId)))) throw new Error('Project not found');
    return {
      host: { userId: 'owner', instanceId: 'box-old' }, isOwner: userId === 'owner', session: 'owner_proj_agent', project: { ownerUsername: 'owner' }, role,
      ...(userId === 'owner' ? {} : { chatMember: { memberId: 'm1', workstreamId: 'ws1', canApprove: false } }),
    };
  }),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({ projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'), sessionName: vi.fn(() => 'owner_proj_agent') }));
vi.mock('../services/chatTranscriptStore', () => ({
  getTranscriptStoreConfig: () => ({ materials: null, rawCap: 64 << 20 }),
  readStoredView: vi.fn(async () => ({ sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [] })),
  storedRawOf: vi.fn(async () => null),
}));
vi.mock('../services/chatNewBox', async (orig) => {
  const real = await orig<typeof import('../services/chatNewBox')>();
  return {
    ...real,
    pendingResumeFor: vi.fn(async () => null),
    continueUnderWay: vi.fn(async () => false),
    // The real rules (sendPlanFor) over these facts, with the caller's own isOwner and member grant.
    continuationFacts: vi.fn(async (_p: string, _w: string, _n: string, isOwner: boolean, _ask: boolean, _proj: unknown, _selfhost: boolean, member?: object) => ({
      isOwner, ...(member ? { member: true } : {}), ownerName: 'Pat', excluded: false,
      box: { id: 'box-old', status: 'stopped', kind: 'ec2' }, setupReady: true, connected: false, complete: true, lockHeld: false,
      credentialsPending: false, pendingResume: null, hasHeld: h.held.some(m => !m.error), parkHold: true, ask: false, ownsBox: isOwner,
      ...h.facts,
    })),
  };
});
vi.mock('../services/chatHeld', () => ({
  heldFor: vi.fn(async () => h.held),
  holdMessage: vi.fn(async (k: { senderId: string }, b: { text: string }) => {
    h.held.push({ id: `h${h.held.length + 1}`, text: b.text, error: null, senderId: k.senderId, imageTypes: [] });
    return { id: `h${h.held.length}`, position: h.held.length };
  }),
  heldImage: vi.fn(async () => null),
  takeRefused: vi.fn(async () => null),
  hasHeld: vi.fn(async () => h.held.length > 0),
  markBoxStarted: vi.fn(async () => {}),
  kickHeldDelivery: vi.fn(),
}));
vi.mock('./instances', () => ({ powerOwnedBox: vi.fn(async (u: { id: string }, id: string) => { h.starts.push({ by: u.id, box: id }); return { status: h.startStatus, body: h.startStatus < 400 ? { ok: true } : { error: 'Box owner is suspended' } }; }) }));
const wake = vi.hoisted(() => ({ latest: null as null | { by: { userId: string; name: string }; at: string } }));
vi.mock('../services/chatMemberWake', () => ({
  noteMemberWake: vi.fn(async () => {}),
  latestMemberWake: vi.fn(async () => wake.latest),
}));

import { chatHistoryFor, chatSendFor, deliverHeldMessage } from './chat';
import { noteMemberWake } from '../services/chatMemberWake';
import { markBoxStarted } from '../services/chatHeld';

const sammy = { id: 'sammy', googleEmail: 's@example.com', displayName: 'Sammy', unixUsername: 'sammy', defaultAgentProvider: 'claude' } as never;
const chat = { instanceId: 'box-old', boxName: 'termag-12', projectId: 'p1', workstreamId: 'ws1', workstream: 'main', ownerId: 'owner', userId: 'sammy' };

beforeEach(() => {
  vi.clearAllMocks();
  h.facts = {}; h.held = []; h.starts = []; h.member = true; h.wakers = null; h.suspended = new Set(); h.queued = null; h.startStatus = 202; h.boxAfter = 'starting';
  wake.latest = null;
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', instanceId: 'box-old', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false, kind: null,
    instance: { id: 'box-old', name: 'termag-12', hostHome: '/home/owner', userId: 'owner', status: 'stopped', kind: 'ec2' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'sonnet', workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
});

describe("a chat member's send to a parked box", () => {
  it('starts the box as its owner, holds the message, and tells the owner who woke it', async () => {
    const r = await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'morning' }, sammy);
    expect(r).toMatchObject({ status: 202, body: { held: true, phase: 'starting' } });
    expect(r.body).not.toHaveProperty('heldId');
    expect(h.starts).toEqual([{ by: 'owner', box: 'box-old' }]);
    expect(vi.mocked(noteMemberWake)).toHaveBeenCalledWith(chat);
  });

  it("a member's refused start says only that it didn't start, never the owner's reason (the Security Agent, #2683)", async () => {
    h.startStatus = 409; h.boxAfter = 'stopped';
    const r = await chatSendFor('sammy', 'p1', { workstream: 'main', text: 'morning' }, sammy);
    expect(r).toEqual({ status: 409, body: { error: "Pat's box didn't start. Ask Pat to start it.", code: 'box-start-refused' } });
    expect(JSON.stringify(r.body)).not.toContain('suspended');
  });

  it("the chat's history says whose each held message is, and never that it waits for the owner", async () => {
    h.held = [{ id: 'h1', text: 'morning', error: null, senderId: 'sammy', imageTypes: [] }];
    const r = await chatHistoryFor('sammy', 'p1', { workstream: 'main' });
    expect(r.body).toMatchObject({ continuation: { held: [{ id: 'h1', mine: true, from: { userId: 'sammy', name: 'Sammy' } }] } });
    expect(r.body).not.toHaveProperty('continuation.waitsForOwner');
  });

  it('an empty worktree chat (nothing stored) lists the held message too (Devin, #2683)', async () => {
    const { readStoredView } = await import('../services/chatTranscriptStore');
    vi.mocked(readStoredView).mockResolvedValue(null as never);
    h.facts = { excluded: true, parkHold: false };
    h.held = [{ id: 'h1', text: 'morning', error: null, senderId: 'sammy', imageTypes: [] }];
    const r = await chatHistoryFor('sammy', 'p1', { workstream: 'main' });
    expect(r.body).toMatchObject({ continuation: { held: [{ id: 'h1', mine: true }] } });
    vi.mocked(readStoredView).mockResolvedValue({ sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [] } as never);
  });

  it('an empty chat says who woke its box while it comes up, and not once it has stopped again (the UI builder, #2706)', async () => {
    const { readStoredView } = await import('../services/chatTranscriptStore');
    vi.mocked(readStoredView).mockResolvedValue(null as never);
    wake.latest = { by: { userId: 'sammy', name: 'Sammy' }, at: '2026-12-08T20:00:00.000Z' };
    h.facts = { box: { id: 'box-old', status: 'starting', kind: 'ec2' } };
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ continuation: { wake: { by: { userId: 'sammy' } } } });
    for (const status of ['stopped', 'hibernated', 'stopping', 'failed', 'quarantined', 'terminating']) {
      h.facts = { box: { id: 'box-old', status, kind: 'ec2' } };
      expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body, status).not.toHaveProperty('continuation.wake');
    }
    vi.mocked(readStoredView).mockResolvedValue({ sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [] } as never);
  });

  it('while the box comes up, the history says which member woke it', async () => {
    h.held = [{ id: 'h1', text: 'morning', error: null, senderId: 'sammy', imageTypes: [] }];
    wake.latest = { by: { userId: 'sammy', name: 'Sammy' }, at: '2026-12-08T20:00:00.000Z' };
    const r = await chatHistoryFor('owner', 'p1', { workstream: 'main' });
    expect(r.body).toMatchObject({ continuation: { phase: 'starting', wake: { by: { userId: 'sammy', name: 'Sammy' } }, held: [{ mine: false, from: { name: 'Sammy' } }] } });
  });
});

describe("held delivery of a chat member's message once the box has stopped", () => {
  const m = { id: 'h1', projectId: 'p1', workstreamId: 'ws1', senderId: 'sammy', text: 'morning', model: null, backend: null, effort: null, error: null, boxStartedAt: null };

  it('starts the box as its owner, once, and tells the owner', async () => {
    expect(await deliverHeldMessage(m)).toEqual({ kind: 'not-ready' });
    expect(h.starts).toEqual([{ by: 'owner', box: 'box-old' }]);
    expect(vi.mocked(markBoxStarted)).toHaveBeenCalledWith('h1');
    expect(vi.mocked(noteMemberWake)).toHaveBeenCalledWith({ ...chat, boxName: 'termag-12' });
    expect(await deliverHeldMessage({ ...m, boxStartedAt: new Date() })).toEqual({ kind: 'not-ready' });
    expect(h.starts).toHaveLength(1);
  });

  it('once no longer a member, it waits for the owner to start the box', async () => {
    h.member = false;
    expect(await deliverHeldMessage(m)).toEqual({ kind: 'not-ready' });
    expect(h.starts).toEqual([]);
    expect(vi.mocked(noteMemberWake)).not.toHaveBeenCalled();
  });

  it("a later member's message starts the box when the oldest's sender has left (Devin, #2683)", async () => {
    h.wakers = new Set(['sammy']);
    h.queued = [{ id: 'h0', senderId: 'harsh' }, { id: 'h1', senderId: 'sammy' }];
    expect(await deliverHeldMessage({ ...m, id: 'h0', senderId: 'harsh' })).toEqual({ kind: 'not-ready' });
    expect(h.starts).toEqual([{ by: 'owner', box: 'box-old' }]);
    expect(vi.mocked(markBoxStarted)).toHaveBeenCalledWith('h1');
    expect(vi.mocked(noteMemberWake)).toHaveBeenCalledWith({ ...chat, boxName: 'termag-12' });
  });

  it('a 409 that leaves the box parked (a suspended owner) is no start: not marked, tried again (Bugbot, #2683)', async () => {
    h.startStatus = 409; h.boxAfter = 'stopped';
    expect(await deliverHeldMessage(m)).toEqual({ kind: 'not-ready' });
    expect(vi.mocked(markBoxStarted)).not.toHaveBeenCalled();
    h.boxAfter = 'starting';
    expect(await deliverHeldMessage(m)).toEqual({ kind: 'not-ready' });
    expect(vi.mocked(markBoxStarted)).toHaveBeenCalledWith('h1');
  });

  it("a suspended member's message never starts the box (Devin, #2683)", async () => {
    h.suspended.add('sammy');
    expect(await deliverHeldMessage(m)).toEqual({ kind: 'not-ready' });
    expect(h.starts).toEqual([]);
  });
});
