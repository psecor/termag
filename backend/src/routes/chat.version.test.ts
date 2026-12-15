// A chat load's ETag (services/chatHistoryVersion.ts): two halves, the
// orchestrator's and the box's, so a reload the reply would not change is
// answered 304 before the box builds it.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ALL_CAPS = ['chat-runner-v1', 'chat-trust-v1', 'chat-history-version-v1'];
const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn() },
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })) },
}));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[] }));
const box = vi.hoisted(() => ({ history: null as unknown, replies: [] as unknown[], since: [] as unknown[], msgs: [] as Record<string, unknown>[] }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string, msg: Record<string, unknown>) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-history') {
      box.since.push(msg.sinceVersion);
      box.msgs.push(msg);
      return box.replies.length ? box.replies.shift() : box.history;
    }
    if (type === 'chat-resume-claim') return { claimed: false, running: true };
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
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
vi.mock('../services/fireworksFlag', () => ({
  fireworksModelsForBox: vi.fn(async () => null), fireworksToolSearchForBox: vi.fn(async () => false),
  fireworksOfferedTo: vi.fn(async () => null),
}));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatHistoryFor } from './chat';
import { sendForProject } from '../services/agentRegistry';

const viewer = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;

function stored(trustedAt: Date | null = null) {
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: trustedAt, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
}

const full = { version: 'agent-half-1', sessionId: 'abcd1234-0000-0000-0000-000000000000', running: false, entries: [{ uuid: 'u1' }] };

beforeEach(() => {
  vi.clearAllMocks();
  caps.list = ALL_CAPS;
  box.since = [];
  box.msgs = [];
  box.replies = [];
  box.history = full;
  prisma.workflow.update.mockResolvedValue({});
  stored();
});

describe('chat history version', () => {
  it('answers a load with the reply it already has as a 304, before the box builds it', async () => {
    const first = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    expect(first.status).toBe(200);
    expect(first.etag).toMatch(/^"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"$/);
    expect(box.since).toEqual([undefined], 'nothing to quote on the first load');

    // The box says this is the same reply, which is all a 304 has to know.
    box.history = { version: 'agent-half-1', sessionId: full.sessionId, running: false, notModified: true };
    const again = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer, first.etag!);
    expect(again.status).toBe(304);
    expect(again.body).toBeNull();
    expect(again.etag).toBe(first.etag);
    expect(box.since).toEqual([undefined, 'agent-half-1'], 'the box is asked about its own half');
  });

  it('asks the box for a delta from the browser\'s cursor, and still quotes the ETag it sent', async () => {
    const first = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    box.history = { ...full, version: 'agent-half-1', delta: true, entries: [{ uuid: 'u2' }], cursor: 'v1:abcd1234:420:aa:bb:cc' };
    const delta = await chatHistoryFor('owner', 'p1', { workstream: 'main', cursor: 'v1:abcd1234:420:aa:bb:cc' }, viewer, first.etag!);
    expect(delta.status).toBe(200);
    // Both go to the box: the version says whether the reply the browser holds changed, the cursor
    // says what to append to it, so a changed settings half does not cost the whole transcript.
    expect(box.msgs[1]).toMatchObject({ after: 'v1:abcd1234:420:aa:bb:cc', sinceVersion: 'agent-half-1' });
    expect((delta.body as { entries?: unknown[] }).entries).toEqual([{ uuid: 'u2' }]);
  });

  it('asks the box for the reply when a part the orchestrator owns changed', async () => {
    const first = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    box.history = { ...full, version: 'agent-half-1' };
    stored(new Date());
    const changed = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer, first.etag!);
    expect(changed.status).toBe(200);
    expect(box.since[1]).toBeUndefined();
    expect(changed.etag).not.toBe(first.etag);
  });

  it('never leaves the version in the body, and versions nothing from a box without the capability', async () => {
    const first = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    expect(first.body).not.toHaveProperty('version');
    expect(first.body).not.toHaveProperty('notModified');

    caps.list = ALL_CAPS.filter(c => c !== 'chat-history-version-v1');
    const older = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer, first.etag!);
    expect(older.status).toBe(200);
    expect(older.etag).toBeUndefined();
    expect(box.since[1]).toBeUndefined();
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer)).body).not.toHaveProperty('version');
  });

  it('believes notModified only for the version this request quoted, re-asking whole otherwise', async () => {
    const first = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    // The orchestrator half changed, so the box is asked about no version; a box
    // that claims notModified anyway has no transcript in its answer (a stale
    // own half must not become a 304).
    stored(new Date());
    box.replies = [
      { version: 'agent-half-1', notModified: true },
      { ...full, version: 'agent-half-2' },
    ];
    const changed = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer, first.etag!);
    expect(changed.status).toBe(200);
    expect(box.since).toEqual([undefined, undefined, undefined], 'the unverified flag costs one whole ask');
    expect((changed.body as { entries?: unknown[] }).entries).toHaveLength(1);
    expect(changed.etag).toBeDefined();
    expect(changed.etag).not.toBe(first.etag);
  });

  it('fails rather than send an empty chat when a box keeps claiming notModified', async () => {
    const first = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    stored(new Date());
    box.replies = [
      { version: 'agent-half-1', notModified: true },
      { version: 'agent-half-1', notModified: true, entries: [{ uuid: 'x' }] },
    ];
    const changed = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer, first.etag!);
    expect(changed.status).toBe(502);
  });
});
