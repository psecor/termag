import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { RequestHandler } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

/**
 * The redesigned sidebar's card actions on a chat (routes/chats.ts): the
 * archive's dry run, which decides exactly as the archive does, and a person's rename of a session.
 * Both behind user-projects-enabled.
 */

const state = vi.hoisted(() => ({ on: true, emoji: true, otherProjects: 0, archived: false, status: 'ready', kind: 'ec2', box: true, ws: true as boolean }));

const chat = () => ({
  id: 'p1', userId: 'u1', archived: state.archived,
  instance: state.box ? { id: 'b1', userId: 'u1', name: 'olive', kind: state.kind, status: state.status, hibernationConfigured: true } : null,
  workstreams: [{ id: 'w1', name: 'main' }],
  workflows: [{ type: 'agent', provider: 'claude-chat', workstream: { id: 'w1', name: 'main' } }],
});

const prisma = vi.hoisted(() => ({
  project: { findFirst: vi.fn(), count: vi.fn(), findMany: vi.fn(), groupBy: vi.fn(async () => []) },
  workstream: { findFirst: vi.fn(), update: vi.fn() },
  projectIcon: { findFirst: vi.fn(), deleteMany: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(async (..._args: unknown[]) => []),
}));

vi.mock('../db', () => ({ prisma }));
vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn<RequestHandler>((req, res, next) => {
  if (!req.user) { res.status(401).json({ error: 'Unauthorized' }); return; }
  next();
}) }));
vi.mock('../services/agentRegistry', () => ({ isProjectAgentConnected: vi.fn(() => true), sendForProject: vi.fn() }));
vi.mock('../services/agentRuntime', () => ({ ensureAgentSessionsAndLaunch: vi.fn() }));
vi.mock('../services/boxProvisioner', () => ({ isBoxProvisioningConfigured: () => true }));
vi.mock('../services/chatRevoke', () => ({ revokeChats: vi.fn(async () => null) }));
vi.mock('../services/chatTranscriptSync', () => ({ projectsWithStoredHistory: vi.fn(async () => new Set()) }));
vi.mock('../services/userProjects', () => ({ userProjectsEnabled: vi.fn(async () => state.on) }));
const renamed = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../services/chatRunner', () => ({
  renameSessionFor: vi.fn(async (...args: unknown[]) => {
    renamed.calls.push(args);
    return typeof args[2] === 'string' && args[2].trim() ? { title: args[2].trim(), titleAt: '2026-11-14T01:00:00.000Z' } : null;
  }),
}));
const recordSessionTitle = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../services/sessionTitleEvent', () => ({ recordSessionTitle }));
const notifyWorkspaceChange = vi.hoisted(() => vi.fn());
vi.mock('../services/workspaceEvents', () => ({ notifyWorkspaceChange }));
const powerOwnedBox = vi.fn(async () => ({ status: 202, body: { ok: true, status: 'stopping' } }));
const guard = vi.hoisted(() => ({ refuses: false }));
vi.mock('./instances', () => ({
  powerOwnedBox, terminateOwnedBox: vi.fn(),
  cloudSessionStopRefusal: vi.fn(async () => (guard.refuses ? { busy: { status: 409, code: 'box_busy' }, live: 1 } : null)),
}));
vi.mock('./projects', () => ({ archiveOwnedProject: vi.fn(async () => ({ status: 200, body: {} })), ensureDataSessions: vi.fn() }));
const store = vi.hoisted(() => ({ cfg: { bucket: 'b' } as unknown, view: null as unknown, fails: false, wake: true }));
const readStoredView = vi.hoisted(() => vi.fn(async () => {
  if (store.fails) throw new Error('S3 down');
  return store.view;
}));
vi.mock('../services/chatTranscriptStore', () => ({ getTranscriptStoreConfig: () => store.cfg, readStoredView }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => key === 'project-icon-emoji-enabled' ? state.emoji : key === 'box-wake-on-action-enabled' && store.wake) }));

const { chatsRouter, archiveChatFor, archivedChatViewFor, archivedChatsFor, archivePlanFor, renameChatFor, setChatIconFor, reopenChatFor, CHAT_ACTIONS_DISABLED } = await import('./chats');

const user = { id: 'u1', unixUsername: 'alice' } as unknown as Express.User;

beforeEach(() => {
  vi.clearAllMocks();
  prisma.$transaction.mockImplementation(async (work: (tx: typeof prisma) => Promise<unknown>) => work(prisma));
  Object.assign(state, { on: true, emoji: true, otherProjects: 0, archived: false, status: 'ready', kind: 'ec2', box: true, ws: true });
  guard.refuses = false;
  prisma.project.findFirst.mockImplementation(async () => chat());
  prisma.project.count.mockImplementation(async () => state.otherProjects);
  prisma.workstream.findFirst.mockImplementation(async () => (state.ws ? { id: 'w1' } : null));
  prisma.projectIcon.findFirst.mockResolvedValue({ id: 'i1' });
  renamed.calls = [];
  Object.assign(store, { cfg: { bucket: 'b' }, view: null, fails: false, wake: true });
});

describe('archivePlanFor (the archive dry run)', () => {
  it('says the box stops when nothing else lives on it, naming it, and powers nothing', async () => {
    expect(await archivePlanFor(user, 'p1')).toEqual({ status: 200, body: { box: { action: 'stop', id: 'b1', name: 'olive' } } });
    expect(powerOwnedBox).not.toHaveBeenCalled();
    // Every other live project on the box counts, as the archive counts them.
    expect(prisma.project.count).toHaveBeenCalledWith({ where: { instanceId: 'b1', archived: false, id: { not: 'p1' } } });
  });

  it("says why it doesn't, in the archive's own words", async () => {
    state.otherProjects = 2;
    expect(await archivePlanFor(user, 'p1')).toEqual({ status: 200, body: { box: { action: null, reason: 'other projects still use this box' } } });
    state.otherProjects = 0;
    state.status = 'stopped';
    expect(await archivePlanFor(user, 'p1')).toEqual({ status: 200, body: { box: { action: null, reason: 'the box is already stopped' } } });
    state.status = 'ready';
    state.kind = 'host';
    expect((await archivePlanFor(user, 'p1')).body).toEqual({ box: { action: null, reason: 'a self-managed host is not powered from termag' } });
    state.box = false;
    expect((await archivePlanFor(user, 'p1')).body).toEqual({ box: { action: null, reason: 'the chat has no box' } });
  });

  it("doesn't promise a stop the box's cloud-session guard would refuse", async () => {
    guard.refuses = true;
    expect(await archivePlanFor(user, 'p1')).toEqual({
      status: 200, body: { box: { action: null, reason: 'a Claude Code cloud session still runs on this box' } },
    });
  });

  it('agrees with the archive, whatever the box', async () => {
    for (const [status, others] of [['ready', 0], ['ready', 1], ['starting', 0], ['hibernated', 0], ['terminated', 0]] as const) {
      Object.assign(state, { status, otherProjects: others, archived: false });
      const plan = (await archivePlanFor(user, 'p1')).body as { box: { action: string | null } };
      const done = (await archiveChatFor(user, 'p1')).body as { box: { action: string | null } };
      expect([status, others, plan.box.action]).toEqual([status, others, done.box.action]);
    }
  });

  it("is the owner's only, and not for a chat already archived", async () => {
    prisma.project.findFirst.mockImplementation(async () => null);
    expect((await archivePlanFor(user, 'p1')).status).toBe(404);
    prisma.project.findFirst.mockImplementation(async () => chat());
    state.archived = true;
    expect((await archivePlanFor(user, 'p1')).status).toBe(409);
  });

  it('answers 404 chat_actions_disabled with the flag off', async () => {
    state.on = false;
    expect(await archivePlanFor(user, 'p1')).toMatchObject({ status: 404, body: { code: CHAT_ACTIONS_DISABLED } });
    expect(prisma.project.findFirst).not.toHaveBeenCalled();
  });
});

describe("a space's orchestrator is never archived or reopened as a chat (review 4606289562)", () => {
  it('refuses the plan, the archive and the reopen, touching nothing', async () => {
    prisma.project.findFirst.mockImplementation(async () => ({ ...chat(), kind: 'space-orchestrator' }));
    const refusal = { status: 400, body: { error: "A space's orchestrator cannot be archived or reopened" } };
    expect(await archivePlanFor(user, 'p1')).toEqual(refusal);
    expect(await archiveChatFor(user, 'p1')).toEqual(refusal);
    state.archived = true;
    expect(await reopenChatFor(user, 'p1')).toEqual(refusal);
    expect(powerOwnedBox).not.toHaveBeenCalled();
  });
});

describe('renameChatFor', () => {
  it("names one of the owner's sessions as a person's title, and tells their other tabs", async () => {
    expect(await renameChatFor(user, 'p1', { workstream: 'regex', title: ' Ship the fix ' }))
      .toEqual({ status: 200, body: { title: 'Ship the fix', titleAt: '2026-11-14T01:00:00.000Z', titleSource: 'person' } });
    expect(prisma.workstream.findFirst).toHaveBeenCalledWith({
      where: { name: 'regex', archived: false, project: { id: 'p1', userId: 'u1' } }, select: { id: true },
    });
    expect(renamed.calls).toEqual([['p1', 'w1', ' Ship the fix ']]);
    expect(recordSessionTitle).toHaveBeenCalledWith({ projectId: 'p1', workstream: 'regex', title: 'Ship the fix', source: 'person' });
    expect(notifyWorkspaceChange).toHaveBeenCalledWith('u1', 'projects');
  });

  it('renames main when no session is named', async () => {
    await renameChatFor(user, 'p1', { title: 'Main thing' });
    expect(prisma.workstream.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ name: 'main' }) }));
  });

  it('refuses an empty title, and a session that is not theirs', async () => {
    expect(await renameChatFor(user, 'p1', { title: '   ' })).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    expect(notifyWorkspaceChange).not.toHaveBeenCalled();
    state.ws = false;
    expect((await renameChatFor(user, 'p1', { title: 'Mine now' })).status).toBe(404);
    expect(renamed.calls).toHaveLength(1);
  });

  it('answers 404 chat_actions_disabled with the flag off', async () => {
    state.on = false;
    expect(await renameChatFor(user, 'p1', { title: 'x' })).toMatchObject({ status: 404, body: { code: CHAT_ACTIONS_DISABLED } });
    expect(prisma.workstream.findFirst).not.toHaveBeenCalled();
  });
});

describe('PUT /api/chats/:id/icon', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.headers['x-test-user']) req.user = user;
      next();
    });
    app.use('/api/chats', chatsRouter());
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chats/p1/icon`;
  });
  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

  it('requires authentication before any read or write', async () => {
    const response = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'auto' }) });
    expect(response.status).toBe(401);
    expect(prisma.workstream.findFirst).not.toHaveBeenCalled();
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it('dispatches authenticated requests to the icon handler', async () => {
    const response = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': 'u1' }, body: JSON.stringify({ choice: 'emoji', emoji: '🚀' }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(prisma.workstream.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { iconChoice: 'emoji', iconEmoji: '🚀', iconId: null } });
  });
});

describe('setChatIconFor', () => {
  it.each([{ choice: 'auto' }, { choice: 'emoji', emoji: '🚀' }, { choice: 'image', iconId: 'i1' }])('cleans up a replaced upload atomically for %j', async pick => {
    prisma.workstream.findFirst.mockResolvedValueOnce({ id: 'w1', iconId: 'old' });
    expect((await setChatIconFor(user, 'p1', pick)).status).toBe(200);
    expect(prisma.projectIcon.deleteMany).toHaveBeenCalledWith({
      where: { id: 'old', userId: 'u1', repoKey: '', projects: { none: {} }, workstreams: { none: {} } },
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(prisma.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(prisma.workstream.update.mock.invocationCallOrder[0]);
    expect(prisma.workstream.update.mock.invocationCallOrder[0]).toBeLessThan(prisma.projectIcon.deleteMany.mock.invocationCallOrder[0]);
  });

  it('does not delete an unchanged image or a missing previous icon', async () => {
    prisma.workstream.findFirst.mockResolvedValueOnce({ id: 'w1', iconId: 'i1' });
    await setChatIconFor(user, 'p1', { choice: 'image', iconId: 'i1' });
    await setChatIconFor(user, 'p1', { choice: 'auto' });
    expect(prisma.projectIcon.deleteMany).not.toHaveBeenCalled();
  });

  it('does not notify when the icon transaction fails', async () => {
    prisma.$transaction.mockRejectedValueOnce(new Error('transaction failed'));
    await expect(setChatIconFor(user, 'p1', { choice: 'auto' })).rejects.toThrow('transaction failed');
    expect(notifyWorkspaceChange).not.toHaveBeenCalled();
  });

  it('stores an emoji for an owned, non-archived workstream and notifies other tabs', async () => {
    expect(await setChatIconFor(user, 'p1', { workstream: 'review', choice: 'emoji', emoji: '🚀' })).toEqual({ status: 200, body: { ok: true } });
    expect(prisma.workstream.findFirst).toHaveBeenCalledWith({
      where: { name: 'review', archived: false, project: { id: 'p1', userId: 'u1' } }, select: { id: true, iconId: true },
    });
    expect(prisma.workstream.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { iconChoice: 'emoji', iconEmoji: '🚀', iconId: null } });
    expect(notifyWorkspaceChange).toHaveBeenCalledWith('u1', 'projects');
  });

  it('defaults to main, and auto clears all three stored fields', async () => {
    expect((await setChatIconFor(user, 'p1', { choice: 'auto', emoji: '🚀', iconId: 'old' })).status).toBe(200);
    expect(prisma.workstream.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ name: 'main' }) }));
    expect(prisma.workstream.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { iconChoice: null, iconEmoji: null, iconId: null } });
  });

  it.each([null, {}, { choice: 'letter' }, { choice: 'emoji', emoji: '' }, { choice: 'emoji', emoji: 'hi' }, { choice: 'emoji', emoji: '🚀🌕' }, { choice: 'image', iconId: '' }])('rejects invalid input %j without writing', async body => {
    expect((await setChatIconFor(user, 'p1', body)).status).toBe(400);
    expect(prisma.workstream.update).not.toHaveBeenCalled();
    expect(notifyWorkspaceChange).not.toHaveBeenCalled();
  });

  it('refuses a missing, archived or foreign workstream', async () => {
    state.ws = false;
    expect((await setChatIconFor(user, 'p1', { choice: 'auto' })).status).toBe(404);
    expect(prisma.workstream.findFirst).toHaveBeenCalledWith({ where: { name: 'main', archived: false, project: { id: 'p1', userId: 'u1' } }, select: { id: true, iconId: true } });
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it.each(['on', 'emoji'] as const)('returns 404 with %s flag off', async flag => {
    state[flag] = false;
    expect((await setChatIconFor(user, 'p1', { choice: 'auto' })).status).toBe(404);
    expect(prisma.workstream.findFirst).not.toHaveBeenCalled();
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it('accepts only owned images and clears the previous emoji', async () => {
    expect((await setChatIconFor(user, 'p1', { choice: 'image', iconId: 'i1' })).status).toBe(200);
    expect(prisma.projectIcon.findFirst).toHaveBeenCalledWith({ where: { id: 'i1', userId: 'u1' }, select: { id: true } });
    expect(prisma.workstream.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { iconChoice: 'image', iconEmoji: null, iconId: 'i1' } });
    prisma.workstream.update.mockClear();
    prisma.projectIcon.findFirst.mockResolvedValueOnce(null);
    expect(await setChatIconFor(user, 'p1', { choice: 'image', iconId: 'foreign' })).toMatchObject({ status: 404, body: { code: 'project_icon_not_found' } });
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });
});

describe('archivedChatsFor', () => {
  it("carries each chat's main session title and what its agent ran on, for the card", async () => {
    prisma.project.findMany.mockImplementation(async () => [{
      id: 'p1', name: 'termag-3', repoUrl: 'https://github.com/example-org/termag', updatedAt: new Date('2026-11-10T12:00:00Z'), instance: null,
      // Another session's agent comes first and runs another model: the card is main's, so main's agent decides.
      workflows: [
        { type: 'data', provider: null, backend: null, model: null, workstreamId: 'w-main' },
        { type: 'agent', provider: 'claude-chat', backend: null, model: null, workstreamId: 'w-review' },
        { type: 'agent', provider: 'claude-chat', backend: 'fireworks', model: 'kimi-k3', workstreamId: 'w-main' },
      ],
      workstreams: [{ id: 'w-main', sessionTitle: 'Clean up the old chat chrome', sessionTitleSource: 'claude', iconChoice: 'emoji', iconEmoji: '🚀' }],
    }]);
    const body = (await archivedChatsFor(user)).body as Array<Record<string, unknown>>;
    expect(body).toEqual([expect.objectContaining({
      id: 'p1', name: 'termag-3', sessionTitle: 'Clean up the old chat chrome', sessionTitleSource: 'claude',
      agent: { provider: 'claude-chat', backend: 'fireworks', model: 'kimi-k3' },
      icon: { choice: 'emoji', imageId: null, src: null, emoji: '🚀' },
    })]);
    expect(prisma.project.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({ workstreams: { where: { name: 'main' }, select: { id: true, sessionTitle: true, sessionTitleSource: true,
        iconChoice: true, iconEmoji: true, iconId: true, icon: { select: { mimeType: true, data: true } },
      } } }),
    }));
  });
});

describe('archivedChatViewFor (what a reopen on a sleeping box shows at once)', () => {
  const entries = [{ type: 'user', text: 'hi' }, { type: 'assistant', text: 'hello' }];

  it("reads the archived chat's stored transcript with its box, and writes and powers nothing", async () => {
    Object.assign(state, { archived: true, status: 'hibernated' });
    store.view = { sessionId: 's1', entries, goal: { text: 'ship it' } };
    expect(await archivedChatViewFor(user, 'p1')).toEqual({
      status: 200,
      body: {
        workstream: 'main', sessionId: 's1', entries, goal: { text: 'ship it' },
        // The mock skips Prisma's projection (BOX_SELECT), so only the fields the route reads are pinned.
        box: expect.objectContaining({ id: 'b1', name: 'olive', kind: 'ec2', status: 'hibernated', hibernationConfigured: true }),
      },
    });
    expect(readStoredView).toHaveBeenCalledWith({ bucket: 'b' }, 'p1', 'w1');
    expect(powerOwnedBox).not.toHaveBeenCalled();
  });

  it('opens empty, not failed, when nothing is stored or the store will not answer', async () => {
    state.archived = true;
    expect((await archivedChatViewFor(user, 'p1')).body).toMatchObject({ sessionId: null, entries: [] });
    store.fails = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await archivedChatViewFor(user, 'p1')).toMatchObject({ status: 200, body: { sessionId: null, entries: [] } });
    err.mockRestore();
    store.fails = false;
    store.cfg = null;
    expect(await archivedChatViewFor(user, 'p1')).toMatchObject({ status: 200, body: { entries: [] } });
  });

  it("reads only the main conversation, never an ask thread's (Devin on #2395)", async () => {
    state.archived = true;
    store.view = { sessionId: 's2', entries };
    prisma.project.findFirst.mockImplementation(async () => ({
      ...chat(),
      workflows: [{ type: 'agent', provider: 'claude-chat', workstream: { id: 'w2', name: 'ask-1' } }],
    }));
    expect(await archivedChatViewFor(user, 'p1')).toMatchObject({ status: 200, body: { workstream: 'main', sessionId: null, entries: [] } });
    expect(readStoredView).not.toHaveBeenCalled();
    prisma.project.findFirst.mockImplementation(async () => chat());
  });

  it("is the owner's only, for archived chats only, and 404 with the flag off", async () => {
    state.archived = true;
    prisma.project.findFirst.mockImplementation(async () => null);
    expect((await archivedChatViewFor(user, 'p1')).status).toBe(404);
    prisma.project.findFirst.mockImplementation(async () => chat());
    state.archived = false;
    expect(await archivedChatViewFor(user, 'p1')).toMatchObject({ status: 409, body: { code: 'not_archived' } });
    prisma.project.findFirst.mockImplementation(async () => ({ ...chat(), archived: true, kind: 'space-orchestrator' }));
    expect((await archivedChatViewFor(user, 'p1')).status).toBe(400);
    store.wake = false;
    expect(await archivedChatViewFor(user, 'p1')).toMatchObject({ status: 404, body: { code: 'archived_view_disabled' } });
    expect(readStoredView).not.toHaveBeenCalled();
  });
});
