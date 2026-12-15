// One history, one project read. These tests run the REAL
// projectSessionAccess (services/sessionAccess.ts) and the REAL
// continuationFacts (services/chatNewBox.ts) against a counting prisma, so a
// second `prisma:Project.findUnique` — the access check's or the continuation
// facts' — fails them. Mocking sessionAccess here would hide exactly the read
// this file exists to count.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SESSION = '5109190e-c0d2-4f72-9c15-3c4c57fb126c';

const h = vi.hoisted(() => ({
  resume: null as null | Record<string, unknown>,
  restoreFails: false,
}));
const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  projectShare: { findUnique: vi.fn(async () => null) },
  chatResume: { findFirst: vi.fn(async () => null) },
  // No chat members (services/chatMemberAccess.ts): one refused here isn't let in as one.
  chatMember: { findMany: vi.fn(async () => []) },
  chatContinueLock: { findUnique: vi.fn(async () => null) },
  chatTranscript: { findFirst: vi.fn(async () => null), count: vi.fn(async () => 0) },
  chatTranscriptChunk: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
  chatHeldMessage: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
  user: { findUnique: vi.fn(async () => ({ id: 'owner', displayName: 'O', unixUsername: 'owner' })) },
}));
vi.mock('../services/effortChoice', async (orig) => ({ ...(await orig<typeof import('../services/effortChoice')>()), effortChoiceOnForBox: async () => false }));
vi.mock('../db', () => ({ prisma }));
const CAPS = ['chat-runner-v1', 'chat-trust-v1', 'chat-box-notice-v1', 'chat-restore-v1', 'chat-images-v1', 'chat-history-pages-v1'];
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: CAPS, helloReceived: true })),
  isProjectAgentConnected: vi.fn(() => true),
  onBoxAgentHello: vi.fn(() => () => {}),
  sendToInstanceAgent: vi.fn(),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-history') return { running: true, sessionId: SESSION, entries: [] };
    return { queued: false, turnId: 't1' };
  }),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));
// Only the restore is stubbed here: continuationFacts stays the real one, so
// its project read (the one row chatRowsFor loaded) is counted too.
vi.mock('../services/chatNewBox', async (orig) => {
  const real = await orig<typeof import('../services/chatNewBox')>();
  return {
    ...real,
    pendingResumeFor: vi.fn(async () => h.resume),
    ensureRestored: vi.fn(async () => {
      if (h.restoreFails) throw new Error("the new box's agent is not connected yet");
    }),
  };
});
vi.mock('../services/chatTranscriptStore', async (orig) => {
  const real = await orig<typeof import('../services/chatTranscriptStore')>();
  return {
    ...real,
    getTranscriptStoreConfig: () => ({ materials: null, rawCap: 64 << 20 }),
    readStoredView: vi.fn(async () => ({ sessionId: SESSION, entries: [{ type: 'user', message: { role: 'user', content: 'from the store' } }] })),
  };
});

import { chatHistoryBeforeFor, chatHistoryFor, cliChatIdentity } from './chat';
import { sendForProject } from '../services/agentRegistry';
import { ensureRestored } from '../services/chatNewBox';
import { boolVariation } from '../services/featureFlags';
import { prisma as db } from '../db';

const projectRow = () => ({
  id: 'p1', archived: false, name: 'proj', userId: 'owner', instanceId: 'box-new', setupStatus: 'ready',
  repoUrl: null, chatTrustedAt: null, chatOrchestrator: false, environmentId: null,
  user: { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude', earlyAccess: false, earlyAccessOff: false, claudeGatewayEnabled: false },
  instance: { id: 'box-new', hostHome: '/home/owner', userId: 'owner', name: 'box-new', status: 'ready', kind: 'ec2' },
  workstreams: [{ name: 'main', askThread: null }],
  workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws1', name: 'main', askThread: null } }],
});

beforeEach(() => {
  vi.clearAllMocks();
  h.resume = null;
  h.restoreFails = false;
  // clearAllMocks keeps implementations: reset the two that tests below stub.
  vi.mocked(db.project.findUnique).mockReset().mockResolvedValue(projectRow() as never);
  vi.mocked(db.projectShare.findUnique).mockReset().mockResolvedValue(null);
});

describe('one project read for one history', () => {
  it('the live pane path reads it once: the access check and the continuation facts use the row', async () => {
    const r = await chatHistoryFor('owner', 'p1', { workstream: 'main' });
    expect(r.status).toBe(200);
    expect(vi.mocked(db.project.findUnique)).toHaveBeenCalledTimes(1);
    // The owner path never consults shares, and the check itself did no read.
    expect(vi.mocked(db.projectShare.findUnique)).not.toHaveBeenCalled();
  });

  it('the restore-failed stored copy reads it once too', async () => {
    h.resume = { id: 'r1', projectId: 'p1', workstreamId: 'ws1', sessionId: SESSION, toInstanceId: 'box-new', restoredAt: null, gitState: null };
    h.restoreFails = true;
    const r = await chatHistoryFor('owner', 'p1', { workstream: 'main' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ stored: true });
    expect(vi.mocked(db.project.findUnique)).toHaveBeenCalledTimes(1);
  });

  // The ask chat in the before-trace: its two reads were the access check's
  // and the target's; now the one chatRowsFor did serves both, and an ask
  // never reads continuation facts.
  it('an ask chat\'s history reads it once', async () => {
    const askWs = {
      id: 'ws-ask', name: 'ask-thread0001',
      askThread: {
        id: 't1', workstream: 'ask-thread0001', repoName: 'repo', baseSha: 'abc1234', targetPr: null, targetBranch: null,
        originUser: { id: 'owner', displayName: 'O', unixUsername: 'owner', googleEmail: 'o@example.com' },
        parentProjectId: null, parentWorkstream: null, parentClaudeSession: null,
      },
    };
    vi.mocked(db.project.findUnique).mockResolvedValue({
      ...projectRow(),
      workstreams: [{ name: 'ask-thread0001', askThread: { id: 't1' } }],
      workflows: [{ ...projectRow().workflows[0], workstream: askWs }],
    } as never);
    const r = await chatHistoryFor('owner', 'p1', { workstream: 'ask-thread0001' });
    expect(r.status).toBe(200);
    expect(vi.mocked(db.project.findUnique)).toHaveBeenCalledTimes(1);
  });

  it('the access check still decides on the loaded row: a stranger is refused with one read', async () => {
    expect(await chatHistoryFor('stranger', 'p1', { workstream: 'main' })).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect(vi.mocked(db.project.findUnique)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(db.projectShare.findUnique)).toHaveBeenCalledTimes(1);
  });

  it('a share lets the viewer in on the same row, still one read', async () => {
    vi.mocked(db.projectShare.findUnique).mockResolvedValue({ projectId: 'p1', userId: 'stranger' } as never);
    const r = await chatHistoryFor('stranger', 'p1', { workstream: 'main' });
    expect(r.status).toBe(200);
    expect(vi.mocked(db.project.findUnique)).toHaveBeenCalledTimes(1);
  });

  // The access check decides when the chat's own read fails too: it reads for
  // itself then, so a refusal is not turned into a server error.
  it('answers with the refusal when the chat\'s own read fails, not a 500', async () => {
    vi.mocked(db.project.findUnique)
      .mockRejectedValueOnce(new Error('the database is down'))
      .mockResolvedValueOnce(projectRow() as never);
    expect(await chatHistoryFor('stranger', 'p1', { workstream: 'main' })).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect(vi.mocked(db.project.findUnique)).toHaveBeenCalledTimes(2);
  });
});


describe('CLI history scope', () => {
  it('uses the shared access check for every page and makes history reads without resuming queues or restoring', async () => {
    const query = { workstream: 'main' };
    const scope = { workstreamId: 'ws1' };
    const share = vi.mocked(db.projectShare.findUnique);
    share.mockResolvedValue({ projectId: 'p1', userId: 'viewer' } as never);
    expect(await cliChatIdentity('viewer', 'p1', 'main')).toEqual({
      project: 'proj', workstreamId: 'ws1', title: null, owner: { name: 'O', email: 'o@example.com' },
    });
    expect((await chatHistoryFor('viewer', 'p1', query, undefined, undefined, scope)).status).toBe(200);
    expect(sendForProject).toHaveBeenCalledTimes(1);
    expect(sendForProject).toHaveBeenCalledWith(expect.anything(), 'chat-history', expect.objectContaining({ resumeQueue: false }), 15_000);
    expect(ensureRestored).not.toHaveBeenCalled();
    expect((await chatHistoryBeforeFor('viewer', 'p1', { ...query, before: 'entry-1' }, scope)).status).toBe(200);
    share.mockResolvedValue(null);
    expect(await cliChatIdentity('viewer', 'p1', 'main')).toBeNull();
    expect((await chatHistoryFor('viewer', 'p1', query, undefined, undefined, scope)).status).toBe(404);
    expect((await chatHistoryBeforeFor('viewer', 'p1', { ...query, before: 'entry-1' }, scope)).status).toBe(404);
    expect((await chatHistoryFor('owner', 'p1', query, undefined, undefined, { workstreamId: 'replaced' })).status).toBe(404);
    expect(sendForProject).toHaveBeenCalledTimes(2);
  });

  // A teammate who joined one chat and reads a transcript through the CLI is
  // refused the chats they did not join: that refusal must be the same body a
  // chat that isn't there gets, or the 404 itself tells them a private chat
  // exists (Devin Review, #2410).
  it('a joined member reads an unshared chat as one that is not there', async () => {
    const project = projectRow();
    project.workflows.push({ id: 'wf2', provider: 'claude-chat', backend: null, model: 'opus', workstream: { id: 'ws2', name: 'private', askThread: null } } as never);
    project.workstreams.push({ name: 'private', askThread: null } as never);
    vi.mocked(db.project.findUnique).mockResolvedValue(project as never);
    vi.mocked(db.chatMember.findMany).mockResolvedValue([
      { id: 'm1', canApprove: false, canWake: false, workstream: { id: 'ws1', name: 'main' } },
    ] as never);
    vi.mocked(boolVariation).mockResolvedValue(true);
    const missing = await chatHistoryFor('member', 'p1', { workstream: 'ghost' }, undefined, undefined, {});
    const unshared = await chatHistoryFor('member', 'p1', { workstream: 'private' }, undefined, undefined, {});
    expect(unshared).toEqual(missing);
    expect(missing).toEqual({ status: 404, body: { error: 'Chat not found', code: 'not_found' } });
    const missingPage = await chatHistoryBeforeFor('member', 'p1', { workstream: 'ghost', before: 'entry-1' }, {});
    const unsharedPage = await chatHistoryBeforeFor('member', 'p1', { workstream: 'private', before: 'entry-1' }, {});
    expect(unsharedPage).toEqual(missingPage);
    expect(missingPage).toEqual({ status: 404, body: { error: 'Chat not found', code: 'not_found' } });
    vi.mocked(boolVariation).mockResolvedValue(false);
    vi.mocked(db.chatMember.findMany).mockResolvedValue([]);
  });
});
