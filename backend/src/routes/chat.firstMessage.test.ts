// A new session's first message survives the person leaving (a user's
// "navigating away while the box is provisioning prevents the thread from
// starting"). New session sends it with holdUntilReady while the box is still
// provisioning; the orchestrator holds it (chatHeld.ts, the real one here, on
// an in-memory table) and delivers it once the box, the setup and the checkout
// are there, with nobody's browser open, exactly once.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CAPS = ['chat-runner-v1', 'chat-trust-v1', 'chat-box-notice-v1', 'chat-images-v1'];

const s = vi.hoisted(() => ({
  // The box and the project as the orchestrator sees them.
  boxStatus: 'provisioning',
  connected: false,
  setup: 'pending',
  // The box's runner: whether the checkout is there, the sends it took (by id, as agent/chat-send-ids.js keeps them),
  // and whether its next send answers that the turn never started (a Stop halted the pre-send compact).
  checkout: false,
  notStarted: false,
  turns: [] as Array<{ text: string; sendId: unknown }>,
  taken: new Map<string, unknown>(),
  sendAttempts: 0,
  ask: false,
  provider: 'claude-chat',
  backend: null as string | null,
  // Whether the Self-hosted entitlement flag is on for this viewer (services/selfhostGrant.ts).
  selfhostEntitled: false,
  // Why the gateway would refuse the owner's Fireworks calls (services/fireworksKeyRefusal.ts), or null.
  fireworksRefusal: null as string | null,
}));

// The held messages table, in memory (as services/chatHeld.test.ts fakes it).
const held = vi.hoisted(() => {
  type Row = Record<string, unknown> & { id: string; workstreamId: string; error: string | null; claimedAt: Date | null; createdAt: Date };
  const state = { rows: [] as Row[], n: 0 };
  const match = (r: Row, w: Record<string, unknown>) => Object.entries(w).every(([k, v]) => {
    if (k === 'OR') return (v as Array<{ claimedAt: null | { lt: Date } }>).some(o => (o.claimedAt === null ? r.claimedAt === null : r.claimedAt != null && r.claimedAt < o.claimedAt.lt));
    if (k === 'createdAt') return r.createdAt < (v as { lt: Date }).lt;
    if (k === 'error' && v !== null && typeof v === 'object') return r.error !== null;
    if (k === 'project') return true;
    return (r[k] ?? null) === v;
  });
  const sorted = (rows: Row[]) => [...rows].sort((a, b) => +a.createdAt - +b.createdAt);
  return {
    state,
    table: {
      count: async ({ where }: { where: Record<string, unknown> }) => state.rows.filter(r => match(r, where)).length,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `cmheld${String(++state.n).padStart(19, '0')}`, model: null, backend: null, effort: null, claimedAt: null, error: null, sendId: null, createdAt: new Date(Date.UTC(2026, 10, 17, 2, 0, state.n)), ...data } as Row;
        state.rows.push(row);
        return { id: row.id };
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => sorted(state.rows.filter(r => match(r, where)))[0] ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => sorted(state.rows.filter(r => match(r, where))),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = state.rows.filter(r => match(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const before = state.rows.length;
        state.rows = state.rows.filter(r => !match(r, where));
        return { count: before - state.rows.length };
      },
    },
  };
});

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  workflow: { update: vi.fn() },
  workstream: { findUnique: vi.fn(async () => ({ name: 'main' })) },
  chatResume: { findFirst: vi.fn(async () => null) },
  user: { findUnique: vi.fn(async () => ({ id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: null })) },
  chatHeldMessage: held.table,
}));
vi.mock('../db', () => ({ prisma }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => (s.connected ? { capabilities: CAPS, helloReceived: true } : null)),
  isProjectAgentConnected: vi.fn(() => s.connected),
  onBoxAgentHello: vi.fn(() => () => {}),
  sendToInstanceAgent: vi.fn(),
  sendForProject: vi.fn(async (_host: unknown, type: string, payload?: Record<string, unknown>) => {
    if (!s.connected) throw new Error('agent not connected');
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-history') return { running: false, sessionId: null, entries: [] };
    if (type === 'chat-send') {
      s.sendAttempts += 1;
      // agent/chat-runner.js: a repo chat's first turn waits for its checkout; a refusal records nothing.
      if (!s.checkout) throw new Error('checkout-pending: the repository is still being checked out');
      const id = typeof payload?.sendId === 'string' ? payload.sendId : null;
      if (id && s.taken.has(id)) return { ...(s.taken.get(id) as object), duplicate: true };
      // A turn that never started took no message (a Stop halted the compact): no turn ran, and its send's id is not
      // answered, so a retry takes it again (agent/chat-runner.js `notStarted`, chat-send-ids.js `dropped`).
      if (!s.notStarted) s.turns.push({ text: String(payload?.text), sendId: payload?.sendId });
      const answer = { queued: false, turnId: `t${s.turns.length}`, ...(s.notStarted ? { notStarted: true } : {}) };
      if (id && !s.notStarted) s.taken.set(id, answer);
      return answer;
    }
    return {};
  }),
}));
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 403; },
  projectSessionAccess: vi.fn(async () => () => ({
    host: { userId: 'owner', instanceId: 'box-1' }, isOwner: true, session: 'owner_app_agent',
    project: { ownerUsername: 'owner' },
  })),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string) => key === 'chat-selfhost-enabled' && s.selfhostEntitled),
}));
vi.mock('../services/fireworksKeyRefusal', () => ({ FIREWORKS_KEY_CODE: 'fireworks-key', fireworksKeyRefusal: vi.fn(async () => s.fireworksRefusal) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/app'),
  sessionName: vi.fn(() => 'owner_app_agent'),
}));
vi.mock('../services/chatTranscriptStore', () => ({
  getTranscriptStoreConfig: () => ({ materials: null, rawCap: 64 << 20 }),
  readStoredView: vi.fn(async () => null),
  storedRawOf: vi.fn(async () => null),
}));
vi.mock('../services/chatNewBox', async (orig) => {
  const real = await orig<typeof import('../services/chatNewBox')>();
  return {
    ...real,
    pendingResumeFor: vi.fn(async () => null),
    continueUnderWay: vi.fn(async () => false),
    ensureRestored: vi.fn(async () => {}),
    markNoticeSent: vi.fn(async () => {}),
    // The facts as the real one reads them for a brand-new chat: no transcript, no resume, its box and setup as they are.
    continuationFacts: vi.fn(async () => ({
      isOwner: true, ownerName: 'O', excluded: s.ask, ask: s.ask, ownsBox: true, selfhost: s.backend === 'selfhost',
      box: { id: 'box-1', status: s.boxStatus, kind: 'ec2' }, setupReady: s.setup === 'ready', setupFailed: s.setup === 'failed', connected: s.connected,
      complete: false, lockHeld: false, credentialsPending: false, pendingResume: null, parkHold: false,
      hasHeld: held.state.rows.some(r => r.error === null),
    })),
  };
});
vi.mock('./instances', () => ({ powerOwnedBox: vi.fn(async () => ({ status: 202, body: { ok: true } })) }));

import { chatHistoryFor, chatSendFor, deliverHeldMessage, sendFollowUpdate } from './chat';
import { powerOwnedBox } from './instances';
import { deliverHeld } from '../services/chatHeld';
import { fireworksKeyRefusal } from '../services/fireworksKeyRefusal';
import { FOLLOW_MARK, TERMAG_NOTE } from '../services/prFollowMessage';

const viewer = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;
const FIRST = { workstream: 'main', text: 'fix the flaky test in the sidebar', holdUntilReady: true, sendId: 'send-0001' };
/** The orchestrator's 5 s sweep (startHeldDelivery), once. */
const sweep = () => deliverHeld('ws1', deliverHeldMessage);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(s, { boxStatus: 'provisioning', connected: false, setup: 'pending', checkout: false, notStarted: false, turns: [], taken: new Map(), sendAttempts: 0, ask: false });
  s.provider = 'claude-chat';
  s.backend = null;
  s.selfhostEntitled = false;
  s.fireworksRefusal = null;
  held.state.rows = []; held.state.n = 0;
  prisma.project.findUnique.mockImplementation(async () => ({
    name: 'app', userId: 'owner', instanceId: 'box-1', setupStatus: s.setup, repoUrl: 'https://github.com/acme/app', chatTrustedAt: null, chatOrchestrator: false,
    environmentId: null, user: { claudeGatewayEnabled: false },
    instance: { id: 'box-1', status: s.boxStatus, kind: 'ec2', hostHome: '/home/owner', userId: 'owner', name: 'box-1' },
    workflows: [{ id: 'wf1', provider: s.provider, backend: s.backend, model: s.backend === 'vercel' ? 'meta/muse-ember' : 'opus', workstream: { id: 'ws1', name: 'main', askThread: null } }],
  }));
});

describe('PR follow updates during Gateway chat migration', () => {
  const update = { userId: 'owner', projectId: 'p1', workstream: 'main', text: `${TERMAG_NOTE}PR update${FOLLOW_MARK}Checks failed.` };

  it('keeps an existing follow active without waking the box while the chat has a legacy Gateway backend', async () => {
    s.boxStatus = 'stopped';
    s.backend = 'vercel';
    expect(await sendFollowUpdate(update)).toMatchObject({ kind: 'refused' });
    expect(powerOwnedBox).not.toHaveBeenCalled();
    expect(held.state.rows).toHaveLength(0);

    // Once the chat is on Codex, its ordinary unattended-update rule applies.
    s.provider = 'codex-chat';
    s.backend = null;
    expect(await sendFollowUpdate(update)).toMatchObject({ kind: 'gone' });
    expect(powerOwnedBox).not.toHaveBeenCalled();
  });

  it('rechecks the backend when delivering an update already held for the box', async () => {
    s.boxStatus = 'stopped';
    expect(await sendFollowUpdate(update)).toEqual({ kind: 'sent' });
    expect(held.state.rows).toEqual([expect.objectContaining({ text: update.text, error: null })]);

    Object.assign(s, { boxStatus: 'ready', connected: true, setup: 'ready', checkout: true, backend: 'vercel' });
    expect(await sweep()).toBe(0);
    expect(held.state.rows).toEqual([expect.objectContaining({
      text: update.text, claimedAt: null, error: expect.stringContaining('Choose a Claude model'),
    })]);
    expect(s.sendAttempts).toBe(0);
  });
});

describe("a new session's first message, sent while its box provisions", () => {
  it('is held, and runs once when the box, setup and checkout are there, with the person long gone', async () => {
    // Send, while the box is still provisioning: held, and nothing reaches the box.
    const r = await chatSendFor('owner', 'p1', FIRST, viewer);
    expect(r).toMatchObject({ status: 202, body: { queued: true, held: true, position: 1 } });
    expect(s.sendAttempts).toBe(0);
    // The person goes to another session (or closes the tab): nothing more comes from their browser.

    // The box's agent connects; its project is still cloning.
    expect(await sweep()).toBe(0);
    s.connected = true; s.boxStatus = 'ready'; s.setup = 'cloning';
    expect(await sweep()).toBe(0);
    expect(s.sendAttempts).toBe(0);
    // Setup done, but the pane's checkout isn't there yet: the box refuses, which records nothing, and it stays held.
    s.setup = 'ready';
    expect(await sweep()).toBe(0);
    expect(s.sendAttempts).toBe(1);
    expect(held.state.rows).toHaveLength(1);
    // The checkout lands: the next sweep sends it, as its sender, with its send id.
    s.checkout = true;
    expect(await sweep()).toBe(1);
    expect(s.turns).toEqual([{ text: FIRST.text, sendId: 'send-0001' }]);
    expect(held.state.rows).toHaveLength(0);
    // Later sweeps have nothing to send.
    expect(await sweep()).toBe(0);
    // The browser's own retry of the same send (its first answer was lost) is the box's to answer: still one turn.
    expect(await chatSendFor('owner', 'p1', FIRST, viewer)).toMatchObject({ status: 202, body: { duplicate: true } });
    expect(s.turns).toHaveLength(1);
  });

  it('stays held when the box answers a 202 whose turn never started: a Stop halted the compact, and nothing took it', async () => {
    await chatSendFor('owner', 'p1', FIRST, viewer);
    Object.assign(s, { connected: true, boxStatus: 'ready', setup: 'ready', checkout: true, notStarted: true });
    // The box took the RPC but no turn started (agent/chat-runner.js `notStarted`: a Stop halted the pre-send compact):
    // the message is not sent, and the row stays for the next sweep rather than being deleted.
    expect(await sweep()).toBe(0);
    expect(held.state.rows).toHaveLength(1);
    expect(held.state.rows[0]).toMatchObject({ text: FIRST.text, error: null, claimedAt: null });
    // The box can take it later: the same held message runs once.
    s.notStarted = false;
    expect(await sweep()).toBe(1);
    expect(held.state.rows).toHaveLength(0);
    expect(s.turns).toHaveLength(1);
  });

  it('sent twice while it waits (a retry whose answer was lost) is held once, and runs once', async () => {
    await chatSendFor('owner', 'p1', FIRST, viewer);
    expect(await chatSendFor('owner', 'p1', FIRST, viewer)).toMatchObject({ status: 202, body: { held: true, duplicate: true } });
    expect(held.state.rows).toHaveLength(1);
    Object.assign(s, { connected: true, boxStatus: 'ready', setup: 'ready', checkout: true });
    expect(await sweep()).toBe(1);
    expect(s.turns).toHaveLength(1);
  });

  it('a message sent after it, from the composer, waits behind it and goes in after it', async () => {
    await chatSendFor('owner', 'p1', FIRST, viewer);
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and the tests', sendId: 'send-0002' }, viewer)).toMatchObject({ status: 202, body: { held: true, position: 2 } });
    Object.assign(s, { connected: true, boxStatus: 'ready', setup: 'ready', checkout: true });
    expect(await sweep()).toBe(2);
    expect(s.turns.map(t => t.text)).toEqual([FIRST.text, 'and the tests']);
  });

  it("is shown by the chat's history while it waits, in every tab, which says a send there is taken", async () => {
    await chatSendFor('owner', 'p1', FIRST, viewer);
    const r = await chatHistoryFor('owner', 'p1', { workstream: 'main' });
    expect(r).toMatchObject({ status: 409, body: { code: 'setup', continuation: { takesSends: true, held: [{ text: FIRST.text, mine: true, error: null }] } } });
    // Before anything is held, the same answer still says a send would be taken.
    held.state.rows = [];
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ code: 'setup', continuation: { takesSends: true } });
  });

  it('a send that does not ask to wait is refused as before, and so is one to an ask\'s chat', async () => {
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi' }, viewer)).toMatchObject({ status: 409, body: { code: 'setup' } });
    s.ask = true;
    expect(await chatSendFor('owner', 'p1', FIRST, viewer)).toMatchObject({ status: 409, body: { code: 'setup' } });
    expect(held.state.rows).toHaveLength(0);
  });

  it("a chat that will never come up holds nothing, and one held before it failed goes back to its sender with why", async () => {
    // Held while the box provisions; then the project's setup fails for good.
    await chatSendFor('owner', 'p1', FIRST, viewer);
    s.setup = 'failed';
    prisma.project.findUnique.mockImplementation(async () => ({
      name: 'app', userId: 'owner', instanceId: 'box-1', setupStatus: 'failed', setupError: 'clone: repository not found', repoUrl: 'https://github.com/acme/app',
      chatTrustedAt: null, chatOrchestrator: false, environmentId: null, user: { claudeGatewayEnabled: false },
      instance: { id: 'box-1', status: 'ready', kind: 'ec2', hostHome: '/home/owner', userId: 'owner', name: 'box-1' },
      workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'main', askThread: null } }],
    }));
    expect(await sweep()).toBe(0);
    expect(held.state.rows).toEqual([expect.objectContaining({ error: expect.stringContaining("This project's setup failed: clone: repository not found") })]);
    expect(s.turns).toHaveLength(0);
    // Bugbot and Devin on #1964: the history still lists it, with why, for its sender to take back, and takes no new send.
    const h = await chatHistoryFor('owner', 'p1', { workstream: 'main' });
    expect(h).toMatchObject({ status: 409, body: { code: 'setup', continuation: { held: [{ text: FIRST.text, mine: true, error: expect.stringContaining('setup failed') }] } } });
    expect((h.body as { continuation: object }).continuation).not.toHaveProperty('takesSends');
    // A new send there is refused as before, and the history no longer says a send is taken.
    held.state.rows = [];
    expect(await chatSendFor('owner', 'p1', FIRST, viewer)).toMatchObject({ status: 409, body: { code: 'setup' } });
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).not.toHaveProperty('continuation');
    expect(held.state.rows).toHaveLength(0);
  });

  it('a box that failed to launch, or is quarantined, holds nothing', async () => {
    for (const status of ['failed', 'quarantined']) {
      s.boxStatus = status;
      expect(await chatSendFor('owner', 'p1', FIRST, viewer), status).toMatchObject({ status: 409, body: { code: 'setup' } });
    }
    expect(held.state.rows).toHaveLength(0);
  });

  it('a box that is up with its checkout still coming (a new worktree) holds it too, through checkout-pending', async () => {
    Object.assign(s, { connected: true, boxStatus: 'ready', setup: 'ready', checkout: false });
    expect(await chatSendFor('owner', 'p1', FIRST, viewer)).toMatchObject({ status: 202, body: { held: true } });
    expect(s.turns).toHaveLength(0);
    s.checkout = true;
    expect(await sweep()).toBe(1);
    expect(s.turns).toEqual([{ text: FIRST.text, sendId: 'send-0001' }]);
  });
});

describe("a new session's first message on Fireworks, for an owner without a Fireworks key", () => {
  const NO_KEY = 'Add your Fireworks API key in termag Settings (Credentials on your boxes) to use Fireworks through the termag gateway.';
  const KIMI = { ...FIRST, backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' };

  it('is refused with why before it is held, and never wakes the box to retry the gateway', async () => {
    s.fireworksRefusal = NO_KEY;
    s.boxStatus = 'stopped';
    expect(await chatSendFor('owner', 'p1', KIMI, viewer)).toEqual({ status: 403, body: { error: NO_KEY, code: 'fireworks-key' } });
    expect(fireworksKeyRefusal).toHaveBeenCalledWith('owner', 'box-1', { storedOnly: false });
    expect(held.state.rows).toHaveLength(0);
    expect(powerOwnedBox).not.toHaveBeenCalled();
  });

  it('is refused too when the chat stores Fireworks and the send picks nothing', async () => {
    s.fireworksRefusal = NO_KEY;
    s.backend = 'fireworks';
    expect(await chatSendFor('owner', 'p1', FIRST, viewer)).toMatchObject({ status: 403, body: { code: 'fireworks-key' } });
    expect(held.state.rows).toHaveLength(0);
  });

  it("reads only a stored key's refusal for a chat continuing on a new box, whose key rule is that box's (Devin, #2822)", async () => {
    const { continuationFacts } = await import('../services/chatNewBox');
    const facts = await vi.mocked(continuationFacts).getMockImplementation()!('p1', 'ws1', 'main', true, false, {} as never, false, undefined);
    vi.mocked(continuationFacts).mockResolvedValueOnce({ ...facts, box: { id: 'box-1', status: 'terminated', kind: 'ec2' }, complete: true } as never);
    s.fireworksRefusal = 'Fireworks rejected your Fireworks API key. Add a new one in termag Settings (Credentials on your boxes).';
    expect(await chatSendFor('owner', 'p1', { ...KIMI, holdUntilReady: false }, viewer)).toMatchObject({ status: 403, body: { code: 'fireworks-key' } });
    expect(fireworksKeyRefusal).toHaveBeenCalledWith('owner', 'box-1', { storedOnly: true });
    expect(held.state.rows).toHaveLength(0);
  });

  it('is held as before once the owner has a key, and a Claude pick is never checked', async () => {
    expect(await chatSendFor('owner', 'p1', KIMI, viewer)).toMatchObject({ status: 202, body: { held: true } });
    vi.mocked(fireworksKeyRefusal).mockClear();
    s.fireworksRefusal = NO_KEY;
    s.backend = 'fireworks';
    expect(await chatSendFor('owner', 'p1', { ...FIRST, sendId: 'send-0002', model: 'opus' }, viewer)).toMatchObject({ status: 202, body: { held: true } });
    expect(fireworksKeyRefusal).not.toHaveBeenCalled();
  });
});

describe("a waiting Self-hosted chat's history", () => {
  beforeEach(() => {
    // A configured Self-hosted, so the refusal is the viewer's entitlement (selfhost-off), not its setup.
    vi.stubEnv('SELFHOST_UPSTREAM_URL', 'http://gpu.internal:8080');
    vi.stubEnv('SELFHOST_ROLE_ARN', 'arn:aws:iam::123456789012:role/test-selfhost');
    vi.stubEnv('ALLOWED_USERS', 'o@example.com:owner');
    s.backend = 'selfhost';
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("does not take a send for a viewer without the entitlement, and says why (Bugbot on #2271)", async () => {
    const h = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    expect(h).toMatchObject({ status: 409, body: { code: 'setup', continuation: { sendRefusal: { code: 'selfhost-off', reason: 'Your Termag account does not have Self-hosted access.' } } } });
    expect((h.body as { continuation: object }).continuation).not.toHaveProperty('takesSends');
  });

  it('still takes a send for an entitled viewer, so its queued messages go with holdUntilReady', async () => {
    s.selfhostEntitled = true;
    const h = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    expect(h).toMatchObject({ status: 409, body: { code: 'setup', continuation: { takesSends: true } } });
    expect((h.body as { continuation: object }).continuation).not.toHaveProperty('sendRefusal');
  });
});
