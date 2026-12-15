import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => {
  const p = {
    project: { findUnique: vi.fn(), findMany: vi.fn() },
    projectShare: { findUnique: vi.fn() },
    projectRepo: { findMany: vi.fn(async () => []) },
    agentMessage: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn(), create: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    agentBundle: { deleteMany: vi.fn(async () => ({ count: 0 })), findUnique: vi.fn() },
    agentThreadPr: { findMany: vi.fn(async () => []), upsert: vi.fn(async () => ({})), count: vi.fn(async () => 1) },
    agentThread: { findUnique: vi.fn(), findMany: vi.fn(async () => []), create: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    instance: { findMany: vi.fn(async () => []), findUnique: vi.fn() },
    workstream: { findFirst: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn() },
    // The thread chat's agent row: its stored model (askChat.ts askTurnTier).
    workflow: { findFirst: vi.fn(async () => null), update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
    user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: false })) },
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(),
  };
  p.$transaction.mockImplementation(async (fn: (tx: typeof p) => unknown) => fn(p));
  return p;
});
vi.mock('../db', () => ({ prisma }));
vi.mock('./agentRegistry', () => ({
  instanceAgentSettled: vi.fn(() => true),
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } })),
  onBoxAgentHello: vi.fn(() => () => {}),
  sendToInstanceAgent: vi.fn(async () => ({ ok: true })),
}));
vi.mock('./tmux', () => ({
  projectDirFor: vi.fn(() => '/home/ada/termag/projects/api'),
  sessionName: vi.fn((u: string, p: string, r: string) => `${u}-${p}-${r}`),
}));
vi.mock('./boxLifecycle', () => ({ registerBoxBusyCheck: vi.fn() }));
vi.mock('./productEvents', () => ({ recordProductEvent: vi.fn() }));
// The thread's chat belongs to a space, fixed at its first use (services/chatSpace.ts).
vi.mock('./chatSpace', () => ({ turnMemorySpace: vi.fn(async (wsId: string) => (wsId === 'ws-ask' ? 'design' : undefined)) }));
vi.mock('./boxPower', () => ({ PowerRequestConflict: class extends Error {}, requestPower: vi.fn() }));
vi.mock('./boxEvents', () => ({ openBoxEvent: vi.fn(async () => null), boxesWithOpenEvent: vi.fn(async () => new Set<string>()) }));
vi.mock('./boxProvisioner', () => ({ isBoxProvisioningConfigured: vi.fn(() => true) }));
vi.mock('./credentialStore', () => ({ githubTokenSource: vi.fn(async () => null) }));
vi.mock('./vercelGateway', () => ({ vercelLaunchFor: vi.fn(), vercelSelectionFor: vi.fn() }));
vi.mock('./fireworksKey', () => ({ readFireworksKey: vi.fn(async () => null), ownerKeyState: vi.fn((secret: unknown) => (secret ? { state: 'valid', key: 'k' } : { state: 'none' })) }));
vi.mock('./askPublish', () => ({ publishBundle: vi.fn(), publishConfigFromEnv: vi.fn(() => ({})), publishSummary: vi.fn(() => ({ publish: 'published', detail: 'ok' })), prWriteCheck: vi.fn(), resolveTargetPr: vi.fn() }));
vi.mock('./spaces/spacesRuntime', () => ({
  spaceStore: { lastWrite: vi.fn(async () => null) },
  spaceObjects: vi.fn(async () => ({
    head: vi.fn(async () => ({ size: 1 })),
    read: vi.fn(async () => Buffer.from('')),
    list: vi.fn(async () => ({ prefixes: [], files: [], nextCursor: null })),
  })),
}));
vi.mock('./askPushes', async (orig) => ({ ...(await orig<typeof import('./askPushes')>()), confirmPushes: vi.fn(), githubConfigFromEnv: vi.fn(() => ({})) }));
vi.mock('./askReplyListener', () => ({ startReplyListener: vi.fn(), stopReplyListener: vi.fn() }));
// Sharing on for everyone: an ask must stay owner-only whatever a flag says.
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: vi.fn(async () => true), stringVariation: vi.fn(async () => ''), flagSourceEnabled: vi.fn(() => true) }));
// fireworks-models for the asker and box (services/askModel.ts resolveFireworksAskModel); none unless a test lists some.
vi.mock('./fireworksFlag', () => ({ fireworksModelsForBox: vi.fn(async () => null), fireworksToolSearchForBox: vi.fn(async () => false), fireworksOfferedTo: vi.fn(async () => null), fireworksModelsForUser: vi.fn(async () => null) }));
// A pane's session resolves to its project and workstream (services/sessionResolver.ts); the role stays in the name.
vi.mock('./sessionResolver', () => ({
  isAmbiguousSession: vi.fn(() => false),
  resolveSessionProject: vi.fn(async (session: string) => (session.startsWith('ada-orch-')
    ? { userId: 'u-ada', instanceId: 'box1', projectId: 'p-orch', workstream: 'main' } : null)),
}));
// termag's default inference (services/inferenceDefault.ts, its own tests): Bedrock unless a test serves Fireworks.
vi.mock('./inferenceDefault', async (orig) => ({
  ...(await orig<typeof import('./inferenceDefault')>()),
  resolveDefaultInference: vi.fn(async () => ({ backend: null, reason: 'gateway-unconfigured' })),
}));
vi.mock('./boxSharingFlag', () => ({ boxSharingEnabled: vi.fn(async () => true), BOX_SHARING_FLAG: 'box-sharing-enabled', SHARING_DISABLED_CODE: 'sharing_disabled' }));

import { prismaCliAsk, prUpdateCheck, tickQueue } from './askService';
import { currentSurface, withSurface } from './requestSurface';
import { instanceAgentSettled, instanceAgentTransport, sendToInstanceAgent } from './agentRegistry';
import { prWriteCheck, publishBundle, resolveTargetPr } from './askPublish';
import { spaceStore, spaceObjects } from './spaces/spacesRuntime';
import { githubTokenSource } from './credentialStore';
import { confirmPushes } from './askPushes';
import { boolVariation, stringVariation } from './featureFlags';
import { recordProductEvent } from './productEvents';
import { requestPower } from './boxPower';
import { vercelLaunchFor } from './vercelGateway';
import { boxesWithOpenEvent, openBoxEvent } from './boxEvents';
import { MAX_ACTIVE_ASKS, type AskRequest } from './agentMessages';
import type { CliUser } from './cliStore';

const ada = { id: 'u-ada', unixUsername: 'ada', displayName: 'Ada', googleEmail: 'ada@example.com' } as CliUser;

function projectRow(over: { userId?: string; boxOwner?: string | null; instance?: null; repos?: string[]; boxFor?: string; environmentId?: string; chatTrustedAt?: Date | null; kind?: string } = {}) {
  const userId = over.userId ?? 'u-ada';
  return {
    id: 'p1', name: over.repos ? 'shop' : 'api', userId, archived: false, instanceId: over.instance === null ? null : 'box1',
    setupStatus: 'ready', setupError: null, environmentId: over.environmentId ?? null, chatTrustedAt: over.chatTrustedAt ?? null, kind: over.kind ?? 'normal',
    layout: over.repos ? 'workspace' : 'repo', repos: (over.repos ?? []).map(name => ({ name })),
    user: { id: userId, unixUsername: userId === 'u-ada' ? 'ada' : 'bob' },
    workstreams: [{ name: 'main' }],
    instance: over.instance === null ? null : {
      id: 'box1', name: 'devbox', hostHome: '/home/ada', status: 'ready', kind: 'ec2',
      userId: over.boxOwner === undefined ? userId : over.boxOwner, createdFor: over.boxFor ?? null,
    },
  };
}

const req = (over: Partial<AskRequest> = {}): AskRequest => ({
  ref: null, projectId: 'p1', workstream: 'main', repo: null, prompt: 'what does this do?', threadId: null, messageId: null, title: null, sender: null, senderClaudeSession: null, targetPr: null, newBox: false, notify: true, model: null, ...over,
});

function setup(project: ReturnType<typeof projectRow>, active = 0) {
  vi.clearAllMocks();
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  prisma.project.findUnique.mockResolvedValue(project);
  prisma.projectShare.findUnique.mockResolvedValue(project.userId === 'u-ada' ? null : { id: 's1', projectId: 'p1', userId: 'u-ada' });
  prisma.agentMessage.findUnique.mockResolvedValue(null);
  prisma.agentMessage.count.mockResolvedValue(active);
  prisma.agentThread.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'thr0000000001', projectId: 'p1', chatWorkstreamId: null, hopCount: 1, claudeSessionId: null, baseSha: null, repoName: null, ...data,
  }));
  prisma.workstream.findFirst.mockResolvedValue(null);
  prisma.workstream.create.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
  prisma.agentMessage.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'msg0000000001', ...data }));
  prisma.agentMessage.updateMany.mockResolvedValue({ count: 1 });
}

const askRunCalls = () => vi.mocked(sendToInstanceAgent).mock.calls.filter(c => c[1] === 'ask-run');

describe("prismaCliAsk.ask: a project made from a shared environment", () => {
  it("caps its ask below bypassPermissions: auto on a box that has it, else dontAsk, so the checkout's config never loads", async () => {
    // Auto only once the owner trusted the project (Security Agent, #998); untrusted, dontAsk even where auto is there.
    setup(projectRow({ environmentId: 'e1', chatTrustedAt: new Date() }));
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-mode-cap-v1', 'chat-auto-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'auto' });
    setup(projectRow({ environmentId: 'e1', chatTrustedAt: null }));
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-mode-cap-v1', 'chat-auto-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
    setup(projectRow({ environmentId: 'e1' }));
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-mode-cap-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  it("refuses it, sending nothing, on a box whose agent can't cap it (no ask-mode-cap-v1): an older agent would run it as bypassPermissions", async () => {
    setup(projectRow({ environmentId: 'e1' }));
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'chat-auto-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()).toHaveLength(0);
    // A refusal, not a box error: refused before the message is made, as the ask chat's 409 is (Bugbot, #985).
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'ask-mode-cap', error: expect.stringContaining("can't keep it from loading") });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
  });

  it('leaves any other project at the ask\'s own mode', async () => {
    setup(projectRow());
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).not.toHaveProperty('permissionMode');
  });
});

// Cursor Security on #2432: a managed run checkout (kind automation-checkout) is a fresh default-branch clone on a
// box the run was placed on, never the asker's own tree, so its ask is capped whatever its trust tick says. The
// home automation project (kind automation) keeps the ask's own mode: it has no checkout handed to an ask.
describe('prismaCliAsk.ask: a managed run checkout', () => {
  it('caps its ask whatever the trust tick: auto on a box with chat-auto-v1, else dontAsk', async () => {
    for (const chatTrustedAt of [new Date(), null]) {
      setup(projectRow({ kind: 'automation-checkout', chatTrustedAt }));
      vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-mode-cap-v1', 'chat-auto-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
      await prismaCliAsk.ask(ada, null, req());
      expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'auto' });
    }
    setup(projectRow({ kind: 'automation-checkout' }));
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-mode-cap-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  it("refuses it, sending nothing, on an agent that can't cap it, naming the automation's fresh checkout", async () => {
    setup(projectRow({ kind: 'automation-checkout' }));
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'chat-auto-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()).toHaveLength(0);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'ask-mode-cap', error: expect.stringContaining("it is an automation’s fresh checkout") });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
  });

  it("leaves the home automation project itself at the ask's own mode", async () => {
    setup(projectRow({ kind: 'automation' }));
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).not.toHaveProperty('permissionMode');
  });
});

describe('prismaCliAsk.ask: owner-only', () => {
  beforeEach(() => setup(projectRow()));

  it('runs an ask on the asker\'s own project on their own box', async () => {
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ status: 'working', target: 'devbox/api' });
    expect(askRunCalls()).toHaveLength(1);
    const job = askRunCalls()[0][2] as { systemPrompt: string };
    expect(job.systemPrompt).toContain('as the box owner');
  });

  it('records one ask.sent for the message, by its sender', async () => {
    await prismaCliAsk.ask(ada, null, req());
    expect(recordProductEvent).toHaveBeenCalledTimes(1);
    expect(recordProductEvent).toHaveBeenCalledWith('ask.sent', { user: 'u-ada', box: 'box1' }, {
      thread: 'thr0000000001', hop: 1, followUp: false, via: 'cli', queued: false,
    });
  });

  it('records no ask.sent for an ask the cap refuses', async () => {
    setup(projectRow(), MAX_ACTIVE_ASKS);
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r.status).toBe(409);
    expect(recordProductEvent).not.toHaveBeenCalled();
  });

  it('refuses a project shared with the asker, with sharing switched on', async () => {
    setup(projectRow({ userId: 'u-bob' }));
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r).toEqual({ status: 403, body: { error: expect.stringContaining('api is not your project'), code: 'not_owner' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
  });

  it("refuses the asker's own project on somebody else's box", async () => {
    setup(projectRow({ boxOwner: 'u-bob' }));
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r).toMatchObject({ status: 403, body: { code: 'not_owner', error: expect.stringContaining('devbox is not your box') } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('refuses a shared project before a retried message id can replay it', async () => {
    setup(projectRow({ userId: 'u-bob' }));
    const r = await prismaCliAsk.ask(ada, null, req({ messageId: 'msg0000000001' }));
    expect(r.status).toBe(403);
    expect(prisma.agentMessage.findUnique).not.toHaveBeenCalled();
  });

  it('lists only own projects on own boxes as targets', async () => {
    prisma.project.findMany.mockResolvedValue([]);
    await prismaCliAsk.targets(ada);
    const where = prisma.project.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ userId: 'u-ada', instance: { userId: 'u-ada' } });
    expect(where).not.toHaveProperty('OR');
  });

  it("gives each target its session's title, and lists the caller's own threads that have a chat", async () => {
    prisma.project.findMany.mockResolvedValue([{ ...projectRow(), description: 'API', workstreams: [{ name: 'main', sessionTitle: null }, { name: 'fix', sessionTitle: ' Fix login redirect ' }] }]);
    prisma.agentThread.findMany.mockResolvedValue([{
      id: 'thr0000000001', title: 'Members-only composer (#765)', workstream: 'fix', repoName: null, updatedAt: new Date('2026-10-28T12:00:00Z'),
      chatWorkstream: { sessionTitle: 'Gate the composer' }, project: { name: 'api', instance: { name: 'devbox' } },
    }]);
    const body = (await prismaCliAsk.targets(ada)).body as {
      agents: Array<{ name: string; capabilities: { extensions: Array<{ params: { sessionTitle: string | null } }> } }>;
      threads: unknown[];
    };
    expect(body.agents.map(a => [a.name, a.capabilities.extensions[0].params.sessionTitle])).toEqual([['devbox/api', null], ['devbox/api@fix', 'Fix login redirect']]);
    expect(body.threads).toEqual([{
      thread: 'thr0000000001', title: 'Members-only composer (#765)', sessionTitle: 'Gate the composer', target: 'devbox/api@fix', updatedAt: '2026-10-28T12:00:00.000Z',
    }]);
    // Owner-only like the cards: the caller's own threads, on their own projects on their own boxes, with a chat still open.
    expect(prisma.agentThread.findMany.mock.calls[0][0].where).toEqual({
      originUserId: 'u-ada', chatWorkstream: { archived: false }, project: { archived: false, userId: 'u-ada', instance: { userId: 'u-ada' } },
    });
  });
});

describe('prismaCliAsk.ask: a multi-repo project, one repository at a time', () => {
  beforeEach(() => setup(projectRow({ repos: ['shop-web', 'shop-api'] })));
  const multiRepoFlag = (on: boolean) => vi.mocked(boolVariation).mockImplementation(async (key: string) => key === 'multi-repo-projects-enabled' ? on : true);
  afterEach(() => vi.mocked(boolVariation).mockImplementation(async () => true));

  it('runs in the named repository\'s checkout, and the thread keeps it', async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-api' }));
    expect(r).toMatchObject({ status: 202, body: { status: 'working', target: 'devbox/shop:shop-api' } });
    expect(prisma.agentThread.create.mock.calls[0][0].data).toMatchObject({ repoName: 'shop-api', workstream: 'main' });
    expect(askRunCalls()[0][2]).toMatchObject({ cwd: '/home/ada/termag/projects/api/shop-api' });
  });

  it('refuses a bare ask, listing the repositories, and starts nothing', async () => {
    setup({ ...projectRow({ repos: ['shop-web', 'shop-api'] }), workstreams: [{ name: 'main' }, { name: 'fix' }] });
    const r = await prismaCliAsk.ask(ada, null, req({ workstream: 'fix' }));
    expect(r).toMatchObject({
      status: 409,
      body: {
        status: 'rejected', code: 'repo_required', repos: ['shop-web', 'shop-api'],
        error: 'devbox/shop@fix holds several repositories (shop-web, shop-api); name one, as devbox/shop@fix:<repo>',
      },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
  });

  it('refuses a repository the project does not hold', async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-db' }));
    expect(r).toMatchObject({ status: 409, body: { code: 'unknown_repo', repos: ['shop-web', 'shop-api'] } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('refuses every ask into it with multi-repo-projects-enabled off', async () => {
    multiRepoFlag(false);
    for (const repo of [null, 'shop-web']) {
      const r = await prismaCliAsk.ask(ada, null, req({ repo }));
      expect(r).toMatchObject({ status: 409, body: { code: 'multi_repo_disabled', status: 'rejected' } });
    }
    expect(askRunCalls()).toHaveLength(0);
  });

  it('refuses a repository on a single-repository project, flag or not', async () => {
    for (const on of [true, false]) {
      setup(projectRow());
      multiRepoFlag(on);
      const r = await prismaCliAsk.ask(ada, null, req({ repo: 'web' }));
      expect(r).toMatchObject({ status: 409, body: { code: 'not_multi_repo', error: 'devbox/api has one repository, so it takes no ":web"; ask devbox/api' } });
    }
    expect(askRunCalls()).toHaveLength(0);
  });

  // `termag ask --new-box --from a --from b box/shop:<repo>`: asked before every clone is ready.
  describe('a new one still being set up', () => {
    const cloning = () => {
      setup({ ...projectRow({ repos: [] }), name: 'shop', layout: 'workspace', setupStatus: 'cloning' });
      prisma.projectRepo.findMany.mockResolvedValue([
        { name: 'shop-web', setupStatus: 'ready' }, { name: 'shop-api', setupStatus: 'cloning' },
      ] as never);
    };

    it('holds an ask into a repository it was created with until the clone is done', async () => {
      cloning();
      const r = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-api' }));
      expect(r).toMatchObject({ status: 202, body: { queued: true, queuedFor: 'setup', target: 'devbox/shop:shop-api' } });
      expect(prisma.agentThread.create.mock.calls[0][0].data).toMatchObject({ repoName: 'shop-api' });
      expect(prisma.projectRepo.findMany.mock.calls[0][0]).toMatchObject({ where: { projectId: 'p1' }, orderBy: { position: 'asc' } });
      expect(askRunCalls()).toHaveLength(0);
    });

    it('lists every repository it was created with, in order, for a bare ask or one it does not hold', async () => {
      cloning();
      expect(await prismaCliAsk.ask(ada, null, req())).toMatchObject({ status: 409, body: { code: 'repo_required', repos: ['shop-web', 'shop-api'] } });
      cloning();
      expect(await prismaCliAsk.ask(ada, null, req({ repo: 'shop-db' }))).toMatchObject({
        status: 409, body: { code: 'unknown_repo', repos: ['shop-web', 'shop-api'], error: 'devbox/shop has no repository shop-db; it holds shop-web, shop-api' },
      });
    });
  });

  it('refuses a follow-up that names another repository than its thread', async () => {
    prisma.agentThread.findUnique.mockResolvedValue({ id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', repoName: 'shop-web', hopCount: 1 });
    const r = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-api', threadId: 'thr0000000001' }));
    expect(r).toMatchObject({ status: 409, body: { code: 'thread_mismatch' } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('lists a card per workstream and repository, or one refused card with the flag off', async () => {
    const row = { ...projectRow({ repos: ['shop-web', 'shop-api'] }), description: 'Shop', workstreams: [{ name: 'main' }, { name: 'fix' }] };
    prisma.project.findMany.mockResolvedValue([row, { ...projectRow(), id: 'p2', description: 'API' }]);
    const names = async () => ((await prismaCliAsk.targets(ada)).body as { agents: Array<{ name: string; capabilities: { extensions: Array<{ params: { askable: boolean; reason: string | null } }> } }> }).agents
      .map(a => `${a.name} ${a.capabilities.extensions[0].params.askable}`);
    expect(await names()).toEqual([
      'devbox/shop:shop-web true', 'devbox/shop:shop-api true', 'devbox/shop@fix:shop-web true', 'devbox/shop@fix:shop-api true', 'devbox/api true',
    ]);
    multiRepoFlag(false);
    expect(await names()).toEqual(['devbox/shop false', 'devbox/shop@fix false', 'devbox/api true']);
  });
});

describe('prismaCliAsk.ask: the run as a chat', () => {
  beforeEach(() => setup(projectRow()));

  it('runs headless on a box without ask-chat-v1', async () => {
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).not.toHaveProperty('chat');
    expect(prisma.workstream.create).not.toHaveBeenCalled();
  });

  it('gives the thread a chat workstream and names it in ask-run on a box with ask-chat-v1', async () => {
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r.status).toBe(202);
    expect(prisma.workstream.create.mock.calls[0][0].data).toMatchObject({
      projectId: 'p1', name: 'ask-thr0000000001', workflows: { create: { type: 'agent', provider: 'claude-chat' } },
    });
    expect(prisma.agentThread.update).toHaveBeenCalledWith({ where: { id: 'thr0000000001' }, data: { chatWorkstreamId: 'ws-ask' } });
    expect(askRunCalls()[0][2]).toMatchObject({
      chat: { chatKey: 'p1--ws-ask', projectId: 'p1', workstream: 'ask-thr0000000001', workstreamId: 'ws-ask' },
    });
    vi.mocked(instanceAgentTransport).mockReset();
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
  });

  it('records a box ask --new-box made for the thread, only when the box says it was made for an ask', async () => {
    setup(projectRow({ boxFor: 'ask' }));
    await prismaCliAsk.ask(ada, null, req({ newBox: true }));
    expect(prisma.agentThread.create.mock.calls[0][0].data).toMatchObject({ newBox: true });
    setup(projectRow());
    await prismaCliAsk.ask(ada, null, req({ newBox: true }));
    expect(prisma.agentThread.create.mock.calls[0][0].data).not.toHaveProperty('newBox');
    setup(projectRow({ boxFor: 'ask' }));
    await prismaCliAsk.ask(ada, null, req());
    expect(prisma.agentThread.create.mock.calls[0][0].data).not.toHaveProperty('newBox');
  });

  it('names the thread chat\'s own space in ask-run for an agent with space-memory-v1, as its UI turns do (Bugbot, #769)', async () => {
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'space-memory-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ chat: { workstreamId: 'ws-ask' }, spaceMemory: { space: 'design' } });
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls().at(-1)![2]).not.toHaveProperty('spaceMemory');
    vi.mocked(instanceAgentTransport).mockReset();
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
  });

  it('stores the title the caller gave, and none from the prompt', async () => {
    await prismaCliAsk.ask(ada, null, req({ prompt: '# A heading\n\nThe ask', title: null }));
    expect(prisma.agentThread.create.mock.calls[0][0].data.title).toBeNull();
    setup(projectRow());
    await prismaCliAsk.ask(ada, null, req({ title: 'Members-only file composer (#765)' }));
    expect(prisma.agentThread.create.mock.calls[0][0].data.title).toBe('Members-only file composer (#765)');
  });

  it('refuses an ask to an ask\'s own conversation', async () => {
    setup({ ...projectRow(), workstreams: [{ name: 'main' }, { name: 'ask-thr0000000001' }] });
    prisma.workstream.findFirst.mockResolvedValue({ id: 'ws-ask' });
    const r = await prismaCliAsk.ask(ada, null, req({ workstream: 'ask-thr0000000001' }));
    expect(r.status).toBe(409);
    expect(askRunCalls()).toHaveLength(0);
  });
});

describe('prismaCliAsk.ask: the active-ask cap', () => {
  it('refuses past the cap, under the per-person lock', async () => {
    setup(projectRow(), MAX_ACTIVE_ASKS);
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r).toMatchObject({ status: 409, body: { code: 'too_many_asks', status: 'rejected' } });
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(prisma.agentMessage.count.mock.calls[0][0].where).toMatchObject({ senderUserId: 'u-ada' });
    expect(prisma.agentMessage.count).toHaveBeenCalledTimes(1);
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
  });

  it('runs the last ask under the cap, whatever box or caller it comes from', async () => {
    setup(projectRow(), MAX_ACTIVE_ASKS - 1);
    expect((await prismaCliAsk.ask(ada, 'box1', req())).status).toBe(202);
  });
});

describe('prismaCliAsk.ask: steering a follow-up into a working turn', () => {
  const STEER_CAPS = ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-steer-v1'];
  const busyA = { id: 'msga00000001', instanceId: 'box1', status: 'working', createdAt: new Date(0), queuedUntil: null, queuedPrompt: null };
  let answer: Record<string, unknown>;

  function steerSetup(caps = STEER_CAPS, busy: Record<string, unknown> = busyA) {
    setup(projectRow());
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: caps, helloReceived: true, conn: { kind: 'owned-box' } } as never);
    prisma.agentThread.findUnique.mockResolvedValue({
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hopCount: 1, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null,
    });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
    prisma.agentMessage.findFirst.mockResolvedValue(busy);
    answer = { ok: true, started: true, steered: true };
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => {
      // A live chat turn (agent/ask-chat.js status), the only kind a follow-up can join.
      if (type === 'ask-run-status') return { running: true, known: true, stage: 'sent', mode: 'chat', live: true };
      if (type === 'ask-run') return answer;
      return { ok: true };
    });
  }
  const follow = () => req({ threadId: 'thr0000000001', messageId: 'msgb00000001' });
  const supersedes = () => prisma.agentMessage.updateMany.mock.calls.filter(c => c[0].data?.status === 'superseded');

  beforeEach(() => steerSetup());

  it('a follow-up with --title names or renames the thread; without one it keeps the name', async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001', title: 'Members-only file composer (#765)' }));
    expect(r).toMatchObject({ status: 202, body: { title: 'Members-only file composer (#765)' } });
    expect(prisma.agentThread.update).toHaveBeenCalledWith({ where: { id: 'thr0000000001' }, data: { title: 'Members-only file composer (#765)' } });
    steerSetup();
    await prismaCliAsk.ask(ada, null, follow());
    expect(prisma.agentThread.update.mock.calls.filter(c => 'title' in (c[0].data ?? {}))).toEqual([]);
  });

  it('sends the follow-up into the newest working turn and supersedes that message', async () => {
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { message: 'msgb00000001', status: 'working', steered: true, supersedes: 'msga00000001' } });
    expect(prisma.agentMessage.findFirst.mock.calls[0][0]).toMatchObject({ where: { threadId: 'thr0000000001' }, orderBy: { createdAt: 'desc' } });
    expect(askRunCalls()[0][2]).toMatchObject({ runId: 'msgb00000001', steerOf: 'msga00000001', live: true, chat: { chatKey: 'p1--ws-ask' } });
    expect(supersedes()).toEqual([[{
      where: { id: 'msga00000001', status: 'working', resultAt: null },
      data: expect.objectContaining({ status: 'superseded', supersededById: 'msgb00000001' }),
    }]]);
  });

  // At most one turn ever runs in a thread's clone: whatever stops a steer, the follow-up waits at the orchestrator.
  const queuedAsNextTurn = (id = 'msgb00000001') => prisma.agentMessage.updateMany.mock.calls.filter(c => c[0].where?.id === id && typeof c[0].data?.queuedPrompt === 'string');
  const markedWorking = (id = 'msgb00000001') => prisma.agentMessage.updateMany.mock.calls.filter(c => c[0].where?.id === id && c[0].data?.status === 'working');

  it('holds a follow-up the box\'s turn refused as the thread\'s next turn; the box starts nothing', async () => {
    answer = { ok: true, started: false, steered: false, reason: 'finished' };
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { status: 'submitted', queued: true, queuedFor: 'turn', steered: false, queuedBehind: 'msga00000001', steerRefused: 'its turn had just ended' } });
    expect(supersedes()).toEqual([]);
    expect(markedWorking()).toEqual([]);
    expect(queuedAsNextTurn()).toHaveLength(1);
    expect(queuedAsNextTurn()[0][0].data.queuedPrompt).toBe('what does this do?');
    // The launch decision recorded before the send is put back to what it asked for: its own start decides again.
    const modelWrites = prisma.agentMessage.updateMany.mock.calls.map(c => c[0].data).filter(d => d && 'modelIgnored' in d && !('status' in d));
    expect(modelWrites.at(-1)).toEqual({ model: null, modelIgnored: null, modelFallback: false, effort: null, effortIgnored: null });
  });

  it('never steers into a turn that runs headless, even on a box that now announces ask-steer-v1', async () => {
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => (type === 'ask-run-status' ? { running: true, known: true } : { ok: true }));
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { queuedFor: 'turn', queuedBehind: 'msga00000001', steerRefused: expect.stringContaining('not a live chat turn') } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('never sends a follow-up headless beside a working turn when the thread\'s chat cannot be set up', async () => {
    prisma.workstream.findUnique.mockRejectedValue(new Error('db down'));
    prisma.workstream.create.mockRejectedValue(new Error('db down'));
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { status: 'submitted', queuedFor: 'turn', queuedBehind: 'msga00000001' } });
    expect(askRunCalls()).toHaveLength(0);
    expect(queuedAsNextTurn()).toHaveLength(1);
  });

  it('queues a follow-up whose steer answer was lost when the box does not have it, rather than failing it', async () => {
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type, msg) => {
      if (type === 'ask-run') throw new Error('timed out');
      if (type === 'ask-run-status') return (msg as { runId: string }).runId === 'msga00000001' ? { running: true, known: true, mode: 'chat', live: true } : { running: false, known: false };
      return { ok: true };
    });
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { queuedFor: 'turn', queuedBehind: 'msga00000001' } });
    expect(prisma.agentMessage.updateMany.mock.calls.filter(c => c[0].data?.status === 'failed')).toEqual([]);
  });

  it('re-reads the thread under the lock: a second follow-up sent at the same time queues behind the first, at the fresh hop', async () => {
    const thread = (hopCount: number) => ({ id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1', hopCount, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null });
    prisma.agentThread.findUnique.mockReset();
    prisma.agentThread.findUnique.mockResolvedValueOnce(thread(1)).mockResolvedValue(thread(2));
    const first = { id: 'msgc00000001', instanceId: 'box1', status: 'submitted', createdAt: new Date(1), queuedUntil: null, queuedPrompt: null };
    prisma.agentMessage.findFirst.mockReset();
    prisma.agentMessage.findFirst.mockResolvedValueOnce(busyA).mockResolvedValue(first);
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { status: 'submitted', queuedFor: 'turn', queuedBehind: 'msgc00000001', hop: 3 } });
    expect(prisma.agentThread.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'thr0000000001', hopCount: 2 } });
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ hop: 3, queuedPrompt: 'what does this do?' });
    expect(askRunCalls()).toHaveLength(0);
  });


  it('queues a follow-up behind another one that landed on an idle thread at the same time', async () => {
    const first = { id: 'msgc00000001', instanceId: 'box1', status: 'submitted', createdAt: new Date(1), queuedUntil: null, queuedPrompt: null };
    prisma.agentMessage.findFirst.mockReset();
    prisma.agentMessage.findFirst.mockResolvedValueOnce(null).mockResolvedValue(first);
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { queuedFor: 'turn', queuedBehind: 'msgc00000001' } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('learns of a steer whose answer was lost from the status of the message it joined', async () => {
    // The box took the steer; its answer timed out on the way back.
    let steered = false;
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type, msg) => {
      if (type === 'ask-run') { steered = true; throw new Error('timed out'); }
      if (type === 'ask-run-status') {
        const runId = (msg as { runId: string }).runId;
        return runId === 'msga00000001' && steered ? { running: false, known: true, stage: 'superseded', supersededBy: 'msgb00000001' } : { running: true, known: true, mode: 'chat', live: true };
      }
      return { ok: true };
    });
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 202, body: { steered: true, supersedes: 'msga00000001' } });
    expect(supersedes()).toHaveLength(1);
  });


  it('queues the follow-up as the thread\'s next turn, saying why, for a box that cannot take it or a turn not started', async () => {
    steerSetup(['ask-v1', 'ask-cancel-v1', 'ask-chat-v1']);
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({
      status: 202,
      body: { status: 'submitted', queued: true, queuedFor: 'turn', steered: false, queuedBehind: 'msga00000001', steerRefused: expect.stringContaining('needs a newer termag agent') },
    });
    const data = prisma.agentMessage.create.mock.calls[0][0].data;
    expect(data.queuedPrompt).toBe('what does this do?');
    expect(data.queuedUntil.getTime()).toBeGreaterThan(Date.now() + 5 * 60 * 60 * 1000);
    expect(askRunCalls()).toHaveLength(0);
    steerSetup(STEER_CAPS, { ...busyA, status: 'submitted', queuedPrompt: 'q', queuedUntil: new Date(Date.now() + 60_000) });
    expect(await prismaCliAsk.ask(ada, null, follow())).toMatchObject({ status: 202, body: { queuedFor: 'turn', steerRefused: expect.stringContaining('is itself waiting') } });
  });

  it('lets a follow-up that joins a running turn in at the cap; one queued as a new turn still counts', async () => {
    prisma.agentMessage.count.mockResolvedValue(MAX_ACTIVE_ASKS);
    expect(await prismaCliAsk.ask(ada, null, follow())).toMatchObject({ status: 202, body: { steered: true } });
    steerSetup(['ask-v1', 'ask-cancel-v1', 'ask-chat-v1']);
    prisma.agentMessage.count.mockResolvedValue(MAX_ACTIVE_ASKS);
    expect(await prismaCliAsk.ask(ada, null, follow())).toMatchObject({ status: 409, body: { code: 'too_many_asks' } });
  });

  it('answers a wait on a superseded message with its follow-up\'s state, together; follow answers the pointer', async () => {
    const thread = { id: 'thr0000000001', hopCount: 2, branch: null, prNumber: null, prUrl: null, prs: [], project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } } };
    const base = { threadId: 'thr0000000001', senderUserId: 'u-ada', workstream: 'main', instanceId: 'box1', error: null, numTurns: null, publish: null, publishDetail: null, readAt: null, createdAt: new Date(0), startedAt: new Date(0), queuedPrompt: null, thread };
    const rows: Record<string, Record<string, unknown>> = {
      msga00000001: { ...base, id: 'msga00000001', hop: 1, status: 'superseded', supersededById: 'msgb00000001', replyBytes: null, completedAt: new Date(1) },
      msgb00000001: { ...base, id: 'msgb00000001', hop: 2, status: 'working', supersededById: null, replyBytes: null, completedAt: null },
    };
    prisma.agentMessage.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => rows[where.id] ?? null);
    const r = await prismaCliAsk.getMessage(ada, 'msga00000001', 0);
    expect(r.body).toMatchObject({ message: 'msga00000001', status: 'working', supersededBy: 'msgb00000001', answeredWith: 'msgb00000001' });
    // No transcript key here, so nothing is stored, and the view says so: a CLI must not promise a stored reply.
    expect(r.body).toMatchObject({ replyStored: false, replyKept: false });
    process.env.ASK_SUPERSEDED_REPLY = 'follow';
    try {
      const f = await prismaCliAsk.getMessage(ada, 'msga00000001', 0);
      expect(f.body).toMatchObject({ message: 'msga00000001', status: 'superseded', supersededBy: 'msgb00000001' });
      expect(f.body).not.toHaveProperty('answeredWith');
    } finally {
      delete process.env.ASK_SUPERSEDED_REPLY;
    }
  });

  it('holds a follow-up queued as the next turn until the turn before it ends, and fails it at its deadline', async () => {
    const queued = { id: 'msgb00000001', instanceId: 'box1', senderUserId: 'u-ada', projectId: 'p1', threadId: 'thr0000000001', createdAt: new Date(2), queuedUntil: new Date(Date.now() + 60_000) };
    prisma.agentMessage.findMany.mockImplementation(async ({ where }: { where: { threadId?: unknown } }) => (where.threadId
      ? [{ id: 'msga00000001', threadId: 'thr0000000001', createdAt: new Date(1) }, { id: 'msgb00000001', threadId: 'thr0000000001', createdAt: new Date(2) }]
      : [queued]));
    prisma.project.findMany.mockResolvedValue([{ id: 'p1', name: 'api', setupStatus: 'ready', setupError: null }]);
    prisma.agentMessage.updateMany.mockClear();
    await tickQueue();
    expect(prisma.agentMessage.updateMany).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
    queued.queuedUntil = new Date(Date.now() - 1000);
    await tickQueue();
    expect(prisma.agentMessage.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'msgb00000001', status: 'submitted' },
      data: { status: 'failed', error: expect.stringContaining("the thread's previous turn was still running 6 hours after this follow-up") },
    });
  });

  const MODEL_STEER_CAPS = [...STEER_CAPS, 'ask-model-v1'];
  it('queues a follow-up on another --model as the next turn: a running claude -p keeps its model', async () => {
    steerSetup(MODEL_STEER_CAPS, { ...busyA, model: 'sonnet' });
    prisma.workflow.findFirst.mockResolvedValue({ model: 'sonnet' } as never);
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r.body).toMatchObject({ steered: true });
    steerSetup(MODEL_STEER_CAPS, { ...busyA, model: 'sonnet' });
    const q = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001', model: 'opus' }));
    expect(q.body).toMatchObject({ queued: true, queuedFor: 'turn', steered: false, queuedBehind: 'msga00000001', steerRefused: "msga00000001's turn runs on sonnet, and --model opus needs a turn of its own" });
    expect(askRunCalls()).toHaveLength(0);
    prisma.workflow.findFirst.mockResolvedValue(null);
  });

  it("never steers into a turn termag's default sent to Fireworks: the box may run it on Claude, said only with its result", async () => {
    const fw = 'fireworks:accounts/fireworks/models/kimi-k3';
    steerSetup([...MODEL_STEER_CAPS, 'ask-backend-v1', 'chat-backend-v1', 'fireworks-v1'], { ...busyA, model: fw, modelDefaulted: true, modelIgnored: null });
    vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
    vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'fireworks-own-key-required-enabled');
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    vi.mocked(fireworksModelsForBox).mockResolvedValueOnce({ models: [{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3', context: 262144 }], defaultModel: 'accounts/fireworks/models/kimi-k3', fastModel: 'accounts/fireworks/models/kimi-k3' } as never);
    // On the same Fireworks model, named or the thread's: still a turn of its own.
    prisma.workflow.findFirst.mockResolvedValue({ backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' } as never);
    const q = await prismaCliAsk.ask(ada, null, follow());
    expect(q.body).toMatchObject({ queued: true, queuedFor: 'turn', steered: false, queuedBehind: 'msga00000001', steerRefused: expect.stringContaining("msga00000001's turn runs on termag's default for asks (Fireworks, or Claude where devbox can't start it)") });
    expect(askRunCalls()).toHaveLength(0);
    prisma.workflow.findFirst.mockResolvedValue(null);
    vi.mocked(boolVariation).mockImplementation(async () => true);
    vi.unstubAllEnvs();
  });

  it('a follow-up without --model runs on the thread\'s stored tier, so it waits behind a turn on another one', async () => {
    // A person picked Haiku in the ask chat while the Sonnet turn ran.
    steerSetup(MODEL_STEER_CAPS, { ...busyA, model: 'sonnet' });
    prisma.workflow.findFirst.mockResolvedValue({ model: 'haiku' } as never);
    const q = await prismaCliAsk.ask(ada, null, follow());
    expect(q.body).toMatchObject({ queued: true, queuedBehind: 'msga00000001', steerRefused: "msga00000001's turn runs on sonnet, and --model haiku needs a turn of its own" });
    expect(askRunCalls()).toHaveLength(0);
    // With the flag off, no stored tier applies: it runs on the default, and joins a default turn.
    steerSetup(MODEL_STEER_CAPS, { ...busyA, model: null });
    vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'ask-model-choice-enabled');
    expect((await prismaCliAsk.ask(ada, null, follow())).body).toMatchObject({ steered: true });
    vi.mocked(boolVariation).mockImplementation(async () => true);
    prisma.workflow.findFirst.mockResolvedValue(null);
  });

  it('a busy turn whose box is not connected queues the follow-up as not connected, not as a model mismatch', async () => {
    steerSetup(MODEL_STEER_CAPS, { ...busyA, instanceId: 'box-old', model: 'opus' });
    vi.mocked(instanceAgentTransport).mockImplementation(((id: string) => (id === 'box-old' ? undefined
      : { capabilities: MODEL_STEER_CAPS, helloReceived: true, conn: { kind: 'owned-box' } })) as never);
    const q = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001', model: 'opus' }));
    expect(q.body).toMatchObject({ queued: true, queuedBehind: 'msga00000001', steerRefused: 'devbox is not connected' });
    vi.mocked(instanceAgentTransport).mockReset();
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
  });

  it('compares a follow-up\'s --model with what the running turn really runs on: an ignored one ran on the default', async () => {
    steerSetup(MODEL_STEER_CAPS, { ...busyA, model: 'opus', modelIgnored: "devbox's agent predates --model" });
    const q = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001', model: 'opus' }));
    expect(q.body).toMatchObject({ queued: true, queuedFor: 'turn', queuedBehind: 'msga00000001', steerRefused: "msga00000001's turn runs on the box's default model, and --model opus needs a turn of its own" });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('steers into a turn whose inherited model fell back to the tier the follow-up would run on', async () => {
    // The inherited model was refused, and the turn ran on the thread's stored tier (modelFallback): that is the
    // model its claude -p has, so a follow-up that would run on it joins the turn instead of queueing behind it.
    steerSetup(MODEL_STEER_CAPS, {
      ...busyA, model: 'sonnet', modelFallback: true,
      modelIgnored: "this thread did not start on the asking chat's model (opus): opus is off; it ran on sonnet",
    });
    prisma.workflow.findFirst.mockResolvedValue({ model: 'sonnet' } as never);
    expect((await prismaCliAsk.ask(ada, null, follow())).body).toMatchObject({ steered: true });
    // One on another tier still waits for a turn of its own.
    steerSetup(MODEL_STEER_CAPS, {
      ...busyA, model: 'sonnet', modelFallback: true,
      modelIgnored: "this thread did not start on the asking chat's model (opus): opus is off; it ran on sonnet",
    });
    const q = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001', model: 'haiku' }));
    expect(q.body).toMatchObject({ queued: true, queuedBehind: 'msga00000001', steerRefused: "msga00000001's turn runs on sonnet, and --model haiku needs a turn of its own" });
    prisma.workflow.findFirst.mockResolvedValue(null);
  });

  it('runs a first ask on a steer-capable box as a live turn, with nothing to steer', async () => {
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r.status).toBe(202);
    expect(askRunCalls()[0][2]).toMatchObject({ live: true });
    expect(askRunCalls()[0][2]).not.toHaveProperty('steerOf');
  });
});

describe('tickQueue: a box being resized', () => {
  it('waits for the resize to finish, then starts the box: it never fails the queued ask', async () => {
    setup(projectRow());
    vi.mocked(instanceAgentTransport).mockReturnValue(undefined as never);
    const queued = { id: 'msgr00000001', instanceId: 'box-rz', senderUserId: 'u-ada', projectId: 'p1', threadId: 'thr0000000009', createdAt: new Date(0), queuedUntil: new Date(Date.now() + 60_000) };
    prisma.agentMessage.findMany.mockImplementation(async ({ where }: { where: { threadId?: unknown } }) => (where.threadId ? [] : [queued]));
    prisma.project.findMany.mockResolvedValue([{ id: 'p1', name: 'api', setupStatus: 'ready', setupError: null }]);
    const box = { id: 'box-rz', name: 'devbox', userId: 'u-ada', kind: 'ec2', status: 'stopped', ec2InstanceId: 'i-1', autoTerminatedAt: null };
    // The box's open resize row (box_events), then none once the resize finished.
    vi.mocked(openBoxEvent).mockResolvedValueOnce({ id: 'ev1', kind: 'resize', startedAt: new Date(), finishedAt: null } as never);
    prisma.instance.findMany.mockResolvedValue([{ id: 'box-rz', status: 'stopped' }]);
    prisma.instance.findUnique.mockResolvedValue(box);
    await tickQueue();
    const failed = prisma.agentMessage.updateMany.mock.calls.filter(c => c[0]?.data?.status === 'failed');
    expect(failed).toEqual([]);
    expect(requestPower).not.toHaveBeenCalled();
    await tickQueue();
    expect(requestPower).toHaveBeenCalledTimes(1);
    expect(prisma.agentMessage.updateMany.mock.calls.filter(c => c[0]?.data?.status === 'failed')).toEqual([]);
  });
});

describe('tickQueue: a box a resize holds is up for a moment', () => {
  it("sends no queued ask while a hibernated box's resize has resumed it, and sends it once the resize is done", async () => {
    setup(projectRow());
    // Resumed to ready and connected, before the resize's plain stop (Bugbot on #877).
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    const queued = { id: 'msgr00000002', instanceId: 'box1', senderUserId: 'u-ada', projectId: 'p1', threadId: 'thr0000000010', createdAt: new Date(0), queuedUntil: new Date(Date.now() + 60_000) };
    prisma.agentMessage.findMany.mockImplementation(async ({ where }: { where: { threadId?: unknown } }) => (where.threadId ? [] : [queued]));
    prisma.project.findMany.mockResolvedValue([{ id: 'p1', name: 'api', setupStatus: 'ready', setupError: null }]);
    prisma.instance.findMany.mockResolvedValue([{ id: 'box1', status: 'ready' }]);
    vi.mocked(boxesWithOpenEvent).mockResolvedValueOnce(new Set(['box1']));
    prisma.agentMessage.updateMany.mockClear();
    // sendQueued's first step is reading the queued message.
    const sends = () => prisma.agentMessage.findUnique.mock.calls.filter(c => c[0]?.where?.id === 'msgr00000002').length;
    await tickQueue();
    expect(sends()).toBe(0);
    expect(prisma.agentMessage.updateMany.mock.calls.filter(c => c[0]?.data?.status === 'failed')).toEqual([]);
    expect(requestPower).not.toHaveBeenCalled();
    expect(vi.mocked(boxesWithOpenEvent).mock.calls.at(-1)?.slice(0, 2)).toEqual([['box1'], 'resize']);
    // The resize finished: the next tick sends it.
    await tickQueue();
    expect(prisma.agentMessage.updateMany.mock.calls.filter(c => c[0]?.data?.status === 'failed')).toEqual([]);
    expect(sends()).toBe(1);
  });
});

describe('prismaCliAsk: a follow-up held as the next turn starts as soon as its thread is free', () => {
  // tickQueue's first read: the queued rows. The 5 s timer is not running in these tests.
  const ticks = () => prisma.agentMessage.findMany.mock.calls.filter(c => c[0]?.where?.queuedPrompt !== undefined && c[0]?.where?.status === 'submitted').length;

  it('kicks the queue right after a hold', async () => {
    setup(projectRow());
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-steer-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    prisma.agentThread.findUnique.mockResolvedValue({ id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1', hopCount: 1, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
    prisma.agentMessage.findFirst.mockResolvedValue({ id: 'msga00000001', instanceId: 'box1', status: 'working', createdAt: new Date(0), queuedUntil: null, queuedPrompt: null });
    prisma.agentMessage.findMany.mockResolvedValue([]);
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => {
      if (type === 'ask-run-status') return { running: true, known: true, stage: 'sent', mode: 'chat', live: true };
      if (type === 'ask-run') return { ok: true, started: false, steered: false, reason: 'finished' };
      return { ok: true };
    });
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001' }));
    expect(r).toMatchObject({ status: 202, body: { queuedFor: 'turn' } });
    await vi.waitFor(() => expect(ticks()).toBeGreaterThan(0), { timeout: 1000 });
  });

  it('kicks the queue when a run finishes, and when one is canceled', async () => {
    setup(projectRow());
    prisma.$transaction.mockImplementation(async (arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: typeof prisma) => unknown)(prisma)));
    prisma.agentMessage.findMany.mockResolvedValue([]);
    const thread = { id: 'thr0000000001', hopCount: 1, branch: null, prNumber: null, prUrl: null, prs: [], project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } } };
    const row = { id: 'msga00000001', threadId: 'thr0000000001', instanceId: 'box1', senderUserId: 'u-ada', workstream: 'main', status: 'working', resultAt: null, hop: 1, createdAt: new Date(0), error: null, publish: null, publishDetail: null, readAt: null, startedAt: new Date(0), completedAt: new Date(1), queuedPrompt: null, numTurns: 1, replyBytes: 2, thread: { ...thread, baseSha: null, repo: null } };
    prisma.agentMessage.findUnique.mockResolvedValue(row);
    prisma.agentMessage.update.mockResolvedValue({ ...row, status: 'completed' });
    const res = await prismaCliAsk.recordResult('box1', 'msga00000001', {
      result: 'ok', sessionId: null, isError: false, numTurns: 1, exitReason: null, baseSha: null, repo: null, bundle: false, prDescription: null, prDescriptions: {},
    });
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(prisma.agentMessage.update).toHaveBeenCalled(), { timeout: 1000 });
    await vi.waitFor(() => expect(ticks()).toBeGreaterThan(0), { timeout: 1000 });

    const before = ticks();
    prisma.agentMessage.findUnique.mockResolvedValue({ ...row, resultAt: null });
    prisma.agentMessage.findMany.mockImplementation(async ({ where }: { where: { threadId?: unknown } }) => {
      if (typeof where.threadId !== 'string') return [];
      // The follow-ups can be claimed as soon as cancel kicks the queue.
      if (ticks() > before + 1) return [];
      return [
        { id: 'msgz00000001', queuedPrompt: '  Check the\r\nrollout\tbefore lunch\u202e\u001b  ' },
        { id: 'msgb00000001', queuedPrompt: '🙂'.repeat(81) },
      ];
    });
    expect(await prismaCliAsk.cancel({ ...ada, id: 'outsider' }, row.id)).toMatchObject({ status: 404 });
    expect(ticks()).toBe(before);
    expect(await prismaCliAsk.cancel(ada, row.id)).toMatchObject({
      status: 200,
      body: { remainingQueued: [
        { message: 'msgz00000001', preview: 'Check the rollout before lunch' },
        { message: 'msgb00000001', preview: `${'🙂'.repeat(79)}…` },
      ] },
    });
    expect(prisma.agentMessage.findMany).toHaveBeenCalledWith({
      where: { threadId: row.threadId, senderUserId: ada.id, status: 'submitted', queuedPrompt: { not: null }, queuedUntil: { gte: expect.any(Date) } },
      orderBy: [{ createdAt: 'asc' }, { hop: 'asc' }, { id: 'asc' }],
      select: { id: true, queuedPrompt: true },
    });
    await vi.waitFor(() => expect(ticks()).toBeGreaterThan(before + 1), { timeout: 1000 });
  });

  it('a defaulted turn the box ran on Claude (Fireworks skipped there) says so, and keeps its thread on Claude', async () => {
    setup(projectRow());
    prisma.$transaction.mockImplementation(async (arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: typeof prisma) => unknown)(prisma)));
    prisma.agentMessage.findMany.mockResolvedValue([]);
    const thread = { id: 'thr0000000001', hopCount: 1, branch: null, prNumber: null, prUrl: null, prs: [], chatWorkstreamId: 'ws-ask', project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } } };
    const row = { id: 'msga00000001', threadId: 'thr0000000001', instanceId: 'box1', senderUserId: 'u-ada', workstream: 'main', status: 'working', resultAt: null, hop: 1, createdAt: new Date(0), error: null, publish: null, publishDetail: null, readAt: null, startedAt: new Date(0), completedAt: new Date(1), queuedPrompt: null, numTurns: 1, replyBytes: 2, model: 'fireworks:accounts/fireworks/models/glm-5p3-flash', modelDefaulted: true, modelIgnored: null, thread: { ...thread, baseSha: null, repo: null } };
    prisma.agentMessage.findUnique.mockResolvedValue(row);
    prisma.agentMessage.update.mockResolvedValue({ ...row, status: 'completed' });
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', backend: null, model: null, defaultBackend: 'fireworks' } as never);
    const res = await prismaCliAsk.recordResult('box1', 'msga00000001', {
      result: 'ok', sessionId: null, isError: false, numTurns: 1, exitReason: null, baseSha: null, repo: null, bundle: false, prDescription: null, prDescriptions: {},
      pushes: null, unpushed: [], ranOn: 'claude', fellBack: true, fallbackReason: 'fireworks is not ready on this box: skipped on this box (termag-credentials unskip fireworks)',
    });
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(prisma.agentMessage.update).toHaveBeenCalled(), { timeout: 1000 });
    expect(prisma.agentMessage.update.mock.calls[0][0].data).toMatchObject({
      status: 'completed',
      modelIgnored: expect.stringMatching(/^termag's default for your asks \(fireworks:accounts\/fireworks\/models\/glm-5p3-flash, .*\) could not start on devbox \(fireworks is not ready on this box: skipped on this box .*\); this turn ran on devbox's default Claude model, and the thread stays on Claude$/),
    });
    await vi.waitFor(() => expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf-ask' }), data: { backend: null, model: null, defaultBackend: 'claude' } }), { timeout: 1000 });
  });

  it('a fallback reported for a turn nobody defaulted, or a thread picked since, changes nothing', async () => {
    setup(projectRow());
    prisma.$transaction.mockImplementation(async (arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: typeof prisma) => unknown)(prisma)));
    prisma.agentMessage.findMany.mockResolvedValue([]);
    const thread = { id: 'thr0000000001', hopCount: 1, branch: null, prNumber: null, prUrl: null, prs: [], chatWorkstreamId: 'ws-ask', project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } } };
    const row = { id: 'msga00000001', threadId: 'thr0000000001', instanceId: 'box1', senderUserId: 'u-ada', workstream: 'main', status: 'working', resultAt: null, hop: 1, createdAt: new Date(0), error: null, publish: null, publishDetail: null, readAt: null, startedAt: new Date(0), completedAt: new Date(1), queuedPrompt: null, numTurns: 1, replyBytes: 2, model: 'opus', modelDefaulted: false, modelIgnored: null, thread: { ...thread, baseSha: null, repo: null } };
    const result = {
      result: 'ok', sessionId: null, isError: false, numTurns: 1, exitReason: null, baseSha: null, repo: null, bundle: false, prDescription: null, prDescriptions: {},
      pushes: null, unpushed: [], ranOn: 'claude' as const, fellBack: true, fallbackReason: 'skipped',
    };
    prisma.agentMessage.findUnique.mockResolvedValue(row);
    prisma.agentMessage.update.mockResolvedValue({ ...row, status: 'completed' });
    expect((await prismaCliAsk.recordResult('box1', 'msga00000001', result)).status).toBe(202);
    await vi.waitFor(() => expect(prisma.agentMessage.update).toHaveBeenCalled(), { timeout: 1000 });
    expect(prisma.agentMessage.update.mock.calls[0][0].data).not.toHaveProperty('modelIgnored');
    // Defaulted, but the person picked a model in the thread's chat since: the pick stays.
    prisma.agentMessage.update.mockClear();
    prisma.agentMessage.findUnique.mockResolvedValue({ ...row, modelDefaulted: true, model: 'fireworks:accounts/fireworks/models/glm-5p3-flash' });
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', backend: null, model: 'opus', defaultBackend: null } as never);
    expect((await prismaCliAsk.recordResult('box1', 'msga00000001', result)).status).toBe(202);
    await vi.waitFor(() => expect(prisma.agentMessage.update).toHaveBeenCalled(), { timeout: 1000 });
    await new Promise(r => setTimeout(r, 20));
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(prisma.workflow.updateMany).not.toHaveBeenCalled();
  });

  it('keeps a result reported before the start marked the run working (a pre-clone refusal is not dropped)', async () => {
    setup(projectRow());
    prisma.agentMessage.findMany.mockResolvedValue([]);
    prisma.agentMessage.findUnique.mockReset();
    const thread = { baseSha: null, repo: null };
    const submitted = { instanceId: 'box1', status: 'submitted', threadId: 'thr0000000001', createdAt: new Date(), queuedUntil: null, thread };
    const working = { ...submitted, status: 'working' };
    // The reporter reads the message before startRun's `submitted -> working` write commits, then sees it.
    prisma.agentMessage.findUnique
      .mockResolvedValueOnce(submitted)
      .mockResolvedValueOnce(working)
      .mockResolvedValue(working);
    const res = await prismaCliAsk.recordResult('box1', 'msga00000001', {
      result: "Codex runs only on the project's own tree", sessionId: null, isError: true, numTurns: null, exitReason: 'refused', baseSha: null, repo: null, bundle: false, prDescription: null, prDescriptions: {},
    });
    expect(res.status).toBe(202);
    const written = prisma.agentMessage.updateMany.mock.calls.find(c => c[0]?.data?.resultAt);
    expect(written?.[0].data).toMatchObject({ error: 'refused' });
    expect(written?.[0].where).toMatchObject({ status: 'working', resultAt: null });
  });

  it('keeps that result when the setup before the start RPC outlasted stillStarting\'s window', async () => {
    setup(projectRow());
    prisma.agentMessage.findMany.mockResolvedValue([]);
    prisma.agentMessage.findUnique.mockReset();
    const thread = { baseSha: null, repo: null };
    // The message was created when the ask arrived, then a long chat/model setup ran before the box got the run.
    const submitted = { instanceId: 'box1', status: 'submitted', threadId: 'thr0000000001', createdAt: new Date(Date.now() - 60_000), queuedUntil: null, thread };
    const working = { ...submitted, status: 'working' };
    prisma.agentMessage.findUnique
      .mockResolvedValueOnce(submitted)
      .mockResolvedValueOnce(working)
      .mockResolvedValue(working);
    const res = await prismaCliAsk.recordResult('box1', 'msga00000001', {
      result: "Codex runs only on the project's own tree", sessionId: null, isError: true, numTurns: null, exitReason: 'refused', baseSha: null, repo: null, bundle: false, prDescription: null, prDescriptions: {},
    });
    expect(res.status).toBe(202);
    const written = prisma.agentMessage.updateMany.mock.calls.find(c => c[0]?.data?.resultAt);
    expect(written?.[0].data).toMatchObject({ error: 'refused' });
  });

  it('drops a result for a run canceled before its start marked it working, as before', async () => {
    setup(projectRow());
    prisma.agentMessage.findUnique.mockReset();
    prisma.agentMessage.findUnique.mockResolvedValue({ instanceId: 'box1', status: 'canceled', threadId: 'thr0000000001', createdAt: new Date(), queuedUntil: null, thread: { baseSha: null, repo: null } });
    const res = await prismaCliAsk.recordResult('box1', 'msga00000001', {
      result: 'late', sessionId: null, isError: false, numTurns: 1, exitReason: null, baseSha: null, repo: null, bundle: false, prDescription: null, prDescriptions: {},
    });
    expect(res.status).toBe(204);
    expect(prisma.agentMessage.updateMany.mock.calls.find(c => c[0]?.data?.resultAt)).toBeUndefined();
  });
});

describe('prUpdateCheck', () => {
  beforeEach(() => {
    setup(projectRow());
    vi.mocked(githubTokenSource).mockResolvedValue('gho_ada' as never);
  });

  it('refuses a rejected GitHub credential instead of treating its 401 as an outage', async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ failed: 'could not read PR #753 on GitHub (GET answered 401)', status: 401, limited: false });
    expect(await prUpdateCheck(ada, { number: 753, repo: 'org/api' })).toBe('refused');
    expect(prWriteCheck).not.toHaveBeenCalled();
  });

  it('refuses a permission 403, which is a credential answer, not a throttle', async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ failed: 'could not read PR #753 on GitHub (GET answered 403)', status: 403, limited: false });
    expect(await prUpdateCheck(ada, { number: 753, repo: 'org/api' })).toBe('refused');
    expect(prWriteCheck).not.toHaveBeenCalled();
  });

  it('keeps a rate-limited lookup retryable: a throttled 403 does not block the verdict', async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ failed: 'could not read PR #753 on GitHub (GET answered 403)', status: 403, limited: true });
    expect(await prUpdateCheck(ada, { number: 753, repo: 'org/api' })).toBe('failed');
  });

  it('keeps a GitHub outage distinct from a credential refusal', async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ failed: 'could not read PR #753 on GitHub (GET answered 503)', status: 503, limited: false });
    expect(await prUpdateCheck(ada, { number: 753, repo: 'org/api' })).toBe('failed');
  });

  it('keeps a throttled write preflight retryable, so the verdict still saves', async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ number: 753, url: 'u', branch: 'termag-ada/t', headSha: 'a'.repeat(40), baseBranch: 'main' });
    vi.mocked(prWriteCheck).mockResolvedValue('failed');
    expect(await prUpdateCheck(ada, { number: 753, repo: 'org/api' })).toBe('failed');
  });

  it('allows the verdict only after the write preflight succeeds', async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ number: 753, url: 'u', branch: 'termag-ada/t', headSha: 'a'.repeat(40), baseBranch: 'main' });
    vi.mocked(prWriteCheck).mockResolvedValue('ok');
    expect(await prUpdateCheck(ada, { number: 753, repo: 'org/api' })).toBe('allowed');
  });
});

describe('prismaCliAsk: publishing to another PR (--update-pr)', () => {
  const target = { number: 753, url: 'https://github.com/org/api/pull/753', branch: 'termag-ada/oldthread', headSha: 'a'.repeat(40), baseBranch: 'main' };
  beforeEach(() => {
    setup({ ...projectRow(), repoUrl: 'https://github.com/org/api.git' } as ReturnType<typeof projectRow>);
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    vi.mocked(sendToInstanceAgent).mockResolvedValue({ ok: true } as never);
    vi.mocked(githubTokenSource).mockResolvedValue('gho_ada' as never);
    vi.mocked(resolveTargetPr).mockResolvedValue(target);
    // A mock set in one test would otherwise leak into the next (clearAllMocks keeps implementations).
    vi.mocked(spaceStore.lastWrite).mockResolvedValue(null as never);
    vi.mocked(spaceObjects).mockImplementation(async () => ({
      head: async () => ({ size: 1 }),
      read: async () => Buffer.from(''),
      list: async () => ({ prefixes: [], files: [], nextCursor: null }),
    }) as never);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(boolVariation).mockImplementation(async () => true);
    vi.mocked(githubTokenSource).mockResolvedValue(null as never);
  });

  it('checks the PR, remembers it on the new thread and points the run at its branch', async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(r).toMatchObject({ status: 202, body: { status: 'working', targetPr: 753, branch: 'termag-ada/oldthread' } });
    expect(vi.mocked(resolveTargetPr).mock.calls[0][1]).toEqual({ repo: 'org/api', token: 'gho_ada', number: 753, askerUnix: 'ada' });
    expect(prisma.agentThread.create.mock.calls[0][0].data).toMatchObject({ targetPr: 753, targetRepo: 'org/api', targetBranch: 'termag-ada/oldthread' });
    const job = askRunCalls()[0][2] as { systemPrompt: string };
    expect(job.systemPrompt).toContain('#753 in org/api');
    expect(job.systemPrompt).toContain("'+refs/heads/termag-ada/oldthread:refs/remotes/termag/target'");
  });

  // A project with no environmentId is uncapped (askModeFor null, bypassPermissions), and the run's
  // publish reads the target PR's decisions file, which any editor of the project's files may write:
  // a turn publishing over a file someone else wrote last is capped at dontAsk (Cursor Security on #2631).
  const pushCaps = { capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-push-v1', 'ask-mode-cap-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never;
  const withFilesSpace = { ...projectRow(), repoUrl: 'https://github.com/org/api.git', userProject: { filesSpaceId: 'sp1' } } as ReturnType<typeof projectRow>;

  it('caps a publish turn at dontAsk when the decisions file was last written by someone else', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(vi.mocked(prisma.$queryRaw)).toHaveBeenCalled();
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  it('caps a publish turn at auto on a box with the classifier, so the push and the description edit still land', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue({ ...pushCaps, capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-push-v1', 'ask-mode-cap-v1', 'chat-auto-v1'] } as never);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'auto' });
  });

  it('leaves a publish turn uncapped when a foreign-written decisions file is gone (deleted, then publish)', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => null, list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  it('leaves a publish turn uncapped when the asker last wrote the decisions file, or there is none', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: null, at: new Date() }] as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => null, list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect((askRunCalls()[1][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  it('caps bundle and push follow-ups on the thread’s own PR when its decisions file is foreign', async () => {
    const ownThread = {
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', repoName: null, instanceId: 'box1', hopCount: 1,
      chatWorkstreamId: null, claudeSessionId: null, baseSha: null, targetPr: null, targetRepo: null, targetBranch: null, prNumber: 12, repo: 'org/api',
    };
    for (const transport of [{ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-mode-cap-v1'], helloReceived: true, conn: { kind: 'owned-box' } }, pushCaps]) {
      setup(withFilesSpace);
      vi.mocked(instanceAgentTransport).mockReturnValue(transport as never);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-12.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
      prisma.agentThread.findUnique.mockResolvedValue(ownThread);
      prisma.agentMessage.findFirst.mockResolvedValue(null);
      await prismaCliAsk.ask(ada, null, req({ threadId: ownThread.id }));
      expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
    }
  });

  it('caps a publish when only a presign landed, since a presign writes no bytes', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    // The query asks for action = 'file.put' only; a file.put.signed event never reaches it.
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  it('fails closed when the decisions write history cannot be read', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockRejectedValue(new Error('database unavailable'));
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // The file can change after the start check; the publish prompt names the bytes that check saw, so an
  // editor cannot feed prose to an in-flight run (Cursor Security on #2631, round 16).
  it('points the publish prompt at the decisions snapshot taken when the run started', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const markdown = '# Decisions\n\n## D-001 — Pick A\n';
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: null, at: new Date() }] as never);
    vi.mocked(spaceObjects).mockResolvedValue({
      head: async () => ({ size: markdown.length, etag: '"e1"', lastModified: new Date(0) }),
      read: async () => Buffer.from(markdown),
      list: async () => ({ prefixes: [], files: [], nextCursor: null }),
    } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    const prompt = (askRunCalls()[0][2] as { systemPrompt: string }).systemPrompt;
    expect(prompt).toContain('snapshot of `decisions/org/api/pr-753.md`');
    expect(prompt).toContain('<decisions-snapshot path="decisions/org/api/pr-753.md">');
    expect(prompt).toContain('## D-001 — Pick A');
    expect(prompt).not.toContain("generate the `## Decisions` table from this PR's decisions file");
  });

  it('caps and leaves the live file unread when the decisions object changes between reads', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    let heads = 0;
    const etags = ['"e1"', '"e2"', '"e3"'];
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: null, at: new Date() }] as never);
    vi.mocked(spaceObjects).mockResolvedValue({
      head: async () => ({ size: 4, etag: etags[heads++] ?? '"e3"', lastModified: new Date(0) }),
      read: async () => Buffer.from('# D\n'),
      list: async () => ({ prefixes: [], files: [], nextCursor: null }),
    } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    const prompt = (askRunCalls()[0][2] as { systemPrompt: string }).systemPrompt;
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
    expect(prompt).not.toContain('<decisions-snapshot');
    expect(prompt).toContain('Do not read or write the live decisions file');
    expect(prompt).not.toContain("generate the `## Decisions` table from this PR's decisions file");
  });

  // A foreign decisions file caps the run, and an agent without ask-mode-cap-v1 would ignore the mode
  // and run bypassPermissions: refused before the ask is accepted (Cursor Security on #2631, round 18).
  it('refuses a foreign decisions publish at submission on an agent that cannot apply the cap', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-push-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    const r = await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(r).toMatchObject({ status: 409, body: { code: 'ask-mode-cap', error: expect.stringContaining("decisions file") } });
    expect(askRunCalls()).toHaveLength(0);
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
  });

  it('fails a queued publish when the box that takes it cannot apply the decisions cap', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: ['ask-v1', 'ask-cancel-v1', 'ask-push-v1'], helloReceived: true, conn: { kind: 'owned-box' } } as never);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    const thread = {
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1', repoName: null,
      chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null, hopCount: 1, parentProjectId: null,
      parentWorkstream: null, parentClaudeSession: null, targetPr: 753, targetRepo: 'org/api', targetBranch: null, prNumber: null, repo: null,
    };
    const queued = {
      id: 'msgr00000001', instanceId: 'box1', senderUserId: 'u-ada', projectId: 'p1', threadId: thread.id, workstream: 'main',
      hop: 2, status: 'submitted', createdAt: new Date(0), queuedUntil: new Date(Date.now() + 60_000), queuedPrompt: 'what does this do?',
      model: null, modelInheritancePending: false, sender: ada, thread,
    };
    prisma.agentMessage.findMany.mockImplementation(async ({ where }: { where: { threadId?: unknown } }) => (where.threadId ? [] : [queued]));
    prisma.agentMessage.findUnique.mockResolvedValue(queued as never);
    prisma.project.findMany.mockResolvedValue([{ id: 'p1', name: 'api', setupStatus: 'ready', setupError: null }] as never);
    prisma.instance.findMany.mockResolvedValue([{ id: 'box1', status: 'ready' }] as never);
    prisma.instance.findUnique.mockResolvedValue({ id: 'box1', status: 'ready' } as never);
    prisma.agentThread.findUnique.mockResolvedValue(thread as never);
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' } as never);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', provider: 'claude', backend: null, model: 'opus' } as never);
    prisma.agentMessage.updateMany.mockResolvedValue({ count: 1 });
    await tickQueue();
    expect(askRunCalls()).toHaveLength(0);
    const failed = prisma.agentMessage.updateMany.mock.calls.filter(c => c[0]?.data?.status === 'failed');
    expect(failed.some(c => String(c[0].data.error).includes('decisions file needs a capped ask'))).toBe(true);
  });

  it('does not tell an uncapped run to read a decisions file that appeared after its empty snapshot', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => null, read: async () => null, list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    const prompt = (askRunCalls()[0][2] as { systemPrompt: string }).systemPrompt;
    expect(prompt).toContain('<decisions-snapshot path="decisions/org/api/pr-753.md">');
    expect(prompt).not.toContain("generate the `## Decisions` table from this PR's decisions file");
  });

  // A new thread's run has no PR yet: it finds one when it publishes, so the check judges every decisions
  // file the space holds rather than one path (Cursor Security on #2631, round 2).
  it('caps a new thread’s turn over any foreign decisions file, before it can name its PR', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-9.md', actorUserId: 'u-bob' }] as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
    expect(vi.mocked(spaceObjects)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prisma.$queryRaw)).toHaveBeenCalled();
  });

  it('leaves a new thread’s turn uncapped when the foreign decisions file is gone', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-9.md', actorUserId: 'u-bob' }] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => null, list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  it('ignores a foreign upload that is not a PR decisions log', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/meeting-notes.md', actorUserId: 'u-bob', at: new Date() }] as never);
    vi.mocked(spaceObjects).mockResolvedValue({
      head: async () => ({ size: 5 }),
      list: async () => ({ prefixes: [], files: [{ key: 'sp1/decisions/meeting-notes.md', size: 5, modifiedAt: null, etag: null }], nextCursor: null }),
    } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  // A log with no landed put of its own (an upload whose confirm has not run, a file moved into
  // decisions/) is still possible input, so the stored object alone caps (Cursor Security on #2631).
  it('caps a new thread when a canonical decisions log is stored with no landed put', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
    vi.mocked(spaceObjects).mockResolvedValue({
      head: async () => ({ size: 5 }),
      list: async () => ({ prefixes: [], files: [{ key: 'sp1/decisions/org/api/pr-9.md', size: 5, modifiedAt: null, etag: null }], nextCursor: null }),
    } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // A verdict keeps the prose and records the reviewer: a later ask must still read the prose's author,
  // not the reviewer (Cursor Security on #2631, round 15). The asker wrote this file.
  it('judges a verdicted decisions file by the prose author, not the reviewer', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: 'termag verdict: approved', at },
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: null, at: new Date(at.getTime() - 60_000) },
    ] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => ({ size: 10, contentType: null, lastModified: at }), read: async () => Buffer.from(''), list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  // A verdict by the asker keeps foreign prose: it is not authorship, so the cap stays (round 15).
  it('does not treat the asker’s verdict rewrite as authorship of foreign prose', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: 'termag verdict: approved', at },
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date(at.getTime() - 60_000) },
    ] as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // The skill tells the ask's agent to append entries to the file it finds. That put is the asker's, but
  // it keeps the foreign prose, so the cap must stay (Cursor Security on #2631, round 15).
  it('keeps the cap after the asker appends to a file holding foreign prose', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: null, at },
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date(at.getTime() - 60_000) },
    ] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => ({ size: 10, contentType: null, lastModified: at }), read: async () => Buffer.from(''), list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // The ask service rewrites the file's thread link server-side after a verdict; it keeps the prose and
  // must not clear an earlier foreign write (round 15).
  it('keeps the cap after a server-side thread-link rewrite by the asker', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: 'termag verdict: thread link updated', at },
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date(at.getTime() - 60_000) },
    ] as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // A history left with only verdicts cannot name the prose's author, so it caps (round 15).
  it('caps a publish when the only surviving decisions write is a verdict', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: 'termag verdict: approved', at: new Date() },
    ] as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  it('leaves a new thread’s turn uncapped when the asker landed every decisions file', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-9.md', actorUserId: 'u-ada', note: null, at: new Date() }] as never);
    await prismaCliAsk.ask(ada, null, req());
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  // A foreign owner of the same project files space appends; the asker's later append must not clear it
  // (Cursor Security on #2631, round 15).
  it('caps a new thread after the asker appends to a file another owner wrote', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-9.md', actorUserId: 'u-ada', note: null, at },
      { path: 'decisions/org/api/pr-9.md', actorUserId: 'u-bob', note: null, at: new Date(at.getTime() - 60_000) },
    ] as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // A large space the asker wrote must not cap for its size alone (Cursor Bugbot on #2631, round 17).
  it('leaves a new thread uncapped in a space with more than a thousand owner-written logs', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    const paths = Array.from({ length: 1001 }, (_, i) => `decisions/org/api/pr-${i + 1}.md`);
    vi.mocked(prisma.$queryRaw).mockResolvedValue(paths.map(path => ({ path, actorUserId: 'u-ada', note: null, at })) as never);
    vi.mocked(spaceObjects).mockResolvedValue({
      head: async () => ({ size: 1, lastModified: new Date(0) }),
      read: async () => Buffer.from(''),
      list: async () => ({ prefixes: [], files: paths.map(path => ({ key: `sp1/${path}`, size: 1, modifiedAt: null, etag: null })), nextCursor: null }),
    } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  // The newest put is the foreign owner's own append: still capped.
  it('caps a new thread when another owner appends after the asker', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-9.md', actorUserId: 'u-bob', note: null, at },
      { path: 'decisions/org/api/pr-9.md', actorUserId: 'u-ada', note: null, at: new Date(at.getTime() - 60_000) },
    ] as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // A verdict save updates the object without changing prose; it must not look like an unconfirmed upload.
  it('leaves a new thread uncapped after a reviewer verdicts the asker’s file', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const at = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-9.md', actorUserId: 'u-bob', note: 'termag verdict: approved', at },
      { path: 'decisions/org/api/pr-9.md', actorUserId: 'u-ada', note: null, at: new Date(at.getTime() - 60_000) },
    ] as never);
    vi.mocked(spaceObjects).mockResolvedValue({
      head: async () => ({ size: 10, contentType: null, lastModified: at }),
      list: async () => ({ prefixes: [], files: [{ key: 'sp1/decisions/org/api/pr-9.md', size: 10, modifiedAt: at, etag: null }], nextCursor: null }),
    } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  it('caps a new thread when the only surviving decisions write is a verdict', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { path: 'decisions/org/api/pr-9.md', actorUserId: 'u-ada', note: 'termag verdict: approved', at: new Date() },
    ] as never);
    vi.mocked(spaceObjects).mockResolvedValue({
      head: async () => ({ size: 10 }),
      list: async () => ({ prefixes: [], files: [{ key: 'sp1/decisions/org/api/pr-9.md', size: 10, modifiedAt: null, etag: null }], nextCursor: null }),
    } as never);
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  it('fails closed when a new thread’s decisions history cannot be read', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    vi.mocked(prisma.$queryRaw).mockRejectedValue(new Error('database unavailable'));
    await prismaCliAsk.ask(ada, null, req());
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  // An upload URL's bytes land in S3 before its confirm records file.put, so the stored object can be newer
  // than the newest landed put: its writer is then not the one the history names (Devin SEC on #2631).
  it('caps a publish when an unconfirmed upload replaced the asker’s landed decisions write', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const landedAt = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: null, at: landedAt }] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => ({ size: 10, contentType: null, lastModified: new Date(landedAt.getTime() + 60_000) }), list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(askRunCalls()[0][2]).toMatchObject({ permissionMode: 'dontAsk' });
  });

  it('leaves a publish uncapped while the asker’s landed write is still the stored object', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(pushCaps);
    const landedAt = new Date('2026-01-01T00:00:00Z');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-ada', note: null, at: landedAt }] as never);
    vi.mocked(spaceObjects).mockResolvedValue({ head: async () => ({ size: 10, contentType: null, lastModified: new Date(landedAt.getTime() - 60_000) }), read: async () => Buffer.from(''), list: async () => ({ prefixes: [], files: [], nextCursor: null }) } as never);
    await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  // A Codex turn cannot run capped (chat-runner.js codexReadRefusal), so a decisions-file cap has to refuse
  // the model before the ask is accepted, not let the box refuse the accepted follow-up (Devin on #2631).
  const codexCaps = ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-model-v1', 'chat-codex-v2', 'ask-codex-v1', 'ask-mode-cap-v1'];
  const codexTransport = (extra: string[] = []) => ({ capabilities: [...codexCaps, ...extra], helloReceived: true, conn: { kind: 'owned-box' } } as never);
  const codexThread = {
    id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1', repoName: null,
    chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null, hopCount: 1,
    targetPr: 753, targetRepo: 'org/api', targetBranch: null, prNumber: null, repo: null,
  };

  it('refuses an explicit Codex follow-up over a foreign decisions file before accepting it', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(codexTransport());
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    prisma.agentThread.findUnique.mockResolvedValue(codexThread as never);
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: codexThread.id, messageId: 'msgb00000001', model: 'codex:gpt-6.2-sol' }));
    expect(r).toMatchObject({ status: 409, body: { code: 'codex_unavailable', error: expect.stringContaining('runs capped at dontAsk') } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('names the auto cap a box with the classifier would run the refused Codex follow-up at', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(codexTransport(['chat-auto-v1']));
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    prisma.agentThread.findUnique.mockResolvedValue(codexThread as never);
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: codexThread.id, messageId: 'msgb00000001', model: 'codex:gpt-6.2-sol' }));
    expect(r).toMatchObject({ status: 409, body: { code: 'codex_unavailable', error: expect.stringContaining('runs capped at auto') } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('refuses a new-box Codex ask before queueing when a decisions file requires a cap', async () => {
    setup({ ...withFilesSpace, instance: { ...withFilesSpace.instance!, createdFor: 'ask' } });
    vi.mocked(instanceAgentTransport).mockReturnValue(codexTransport());
    vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
    vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-sol=us.openai.gpt-6.2-sol');
    vi.stubEnv('CODEX_GATEWAY_URL', 'https://gateway.example.test/openai/v1');
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-9.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    expect(await prismaCliAsk.ask(ada, null, req({ newBox: true, model: 'codex:gpt-6.2-sol' }))).toMatchObject({
      status: 409, body: { code: 'codex_unavailable', error: expect.stringContaining('this ask requires a permission cap') },
    });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
  });

  it('fails a queued Codex follow-up with the same reason when its run starts capped', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(codexTransport());
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ path: 'decisions/org/api/pr-753.md', actorUserId: 'u-bob', note: null, at: new Date() }] as never);
    const thread = { ...codexThread, parentProjectId: null, parentWorkstream: null, parentClaudeSession: null };
    const queued = {
      id: 'msgr00000001', instanceId: 'box1', senderUserId: 'u-ada', projectId: 'p1', threadId: thread.id, workstream: 'main',
      hop: 2, status: 'submitted', createdAt: new Date(0), queuedUntil: new Date(Date.now() + 60_000), queuedPrompt: 'what does this do?',
      model: 'codex:gpt-6.2-sol', modelInheritancePending: false, sender: ada, thread,
    };
    prisma.agentMessage.findMany.mockImplementation(async ({ where }: { where: { threadId?: unknown } }) => (where.threadId ? [] : [queued]));
    prisma.agentMessage.findUnique.mockResolvedValue(queued as never);
    prisma.project.findMany.mockResolvedValue([{ id: 'p1', name: 'api', setupStatus: 'ready', setupError: null }] as never);
    prisma.instance.findMany.mockResolvedValue([{ id: 'box1', status: 'ready' }] as never);
    prisma.instance.findUnique.mockResolvedValue({ id: 'box1', status: 'ready' } as never);
    prisma.agentThread.findUnique.mockResolvedValue(thread as never);
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' } as never);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', provider: 'claude', backend: null, model: 'opus' } as never);
    prisma.agentMessage.updateMany.mockResolvedValue({ count: 1 });
    await tickQueue();
    expect(askRunCalls()).toHaveLength(0);
    const failed = prisma.agentMessage.updateMany.mock.calls.filter(c => c[0]?.data?.status === 'failed');
    expect(failed.some(c => String(c[0].data.error).includes('runs capped at dontAsk'))).toBe(true);
  });

  // --update-pr names the PR the ask will publish to, before the thread has a row: the submission check
  // must judge that PR, not every decisions file in the space (Cursor Security on #2631).
  it('judges a --update-pr Codex ask on its named PR, not every decisions file', async () => {
    setup(withFilesSpace);
    vi.mocked(instanceAgentTransport).mockReturnValue(codexTransport());
    vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-sol=us.openai.gpt-6.2-sol');
    vi.stubEnv('CODEX_GATEWAY_URL', 'https://gateway.example.test/openai/v1');
    // Another PR's log is foreign; the named PR's is the asker's own. The path is a bound value in the
    // tagged query (Prisma.sql), so the mock reads it from `values`.
    vi.mocked(prisma.$queryRaw).mockImplementation(async (query: never) => {
      const values = (query as unknown as { values: unknown[] }).values ?? [];
      const named = values.includes('decisions/org/api/pr-42.md');
      return [{ path: named ? 'decisions/org/api/pr-42.md' : 'decisions/org/api/pr-9.md', actorUserId: named ? 'u-ada' : 'u-bob', note: null, at: new Date() }] as never;
    });
    vi.mocked(resolveTargetPr).mockResolvedValue({ ...target, number: 42 } as never);
    prisma.agentThread.findUnique.mockResolvedValue({ ...codexThread, targetPr: null, targetRepo: null, prNumber: null, repo: null } as never);
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' } as never);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', provider: 'claude', backend: null, model: 'opus' } as never);
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: codexThread.id, messageId: 'msgb00000001', model: 'codex:gpt-6.2-sol', targetPr: { number: 42, repo: 'org/api' } }));
    expect(r).toMatchObject({ status: 202 });
    expect((vi.mocked(prisma.$queryRaw).mock.calls[0][0] as unknown as { values: unknown[] }).values).toContain('decisions/org/api/pr-42.md');
    expect((askRunCalls()[0][2] as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  it("rejects someone else's PR with GitHub's reason, and starts no run", async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ refused: 'PR #753 is not yours: it was opened by bob on feature, which is not a termag-ada/… branch' });
    const r = await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(r).toMatchObject({ status: 409, body: { status: 'rejected', code: 'target_pr_refused', error: expect.stringContaining('is not yours') } });
    expect(prisma.agentThread.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
  });

  it('keeps a rate-limited lookup on the retryable path, not an immediate rejection', async () => {
    vi.mocked(resolveTargetPr).mockResolvedValue({ failed: 'could not read PR #753 on GitHub (GET answered 403)', status: 403, limited: true });
    const r = await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: null } }));
    expect(r).toMatchObject({ status: 502, body: { code: 'github_error' } });
    expect(prisma.agentThread.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
  });

  it("rejects a PR in another repository than the project's checkout", async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ targetPr: { number: 753, repo: 'org/web' } }));
    expect(r).toMatchObject({ status: 409, body: { code: 'target_pr_refused', error: expect.stringContaining('checkout of org/api') } });
    expect(resolveTargetPr).not.toHaveBeenCalled();
  });

  it("rejects a PR in another repository than a workspace's checkout, before any run", async () => {
    const ws = projectRow({ repos: ['shop-web', 'shop-api'] });
    setup({ ...ws, repoUrl: null, repos: [{ name: 'shop-web', url: 'https://github.com/org/shop-web.git' }, { name: 'shop-api', url: 'git@github.com:org/shop-api.git' }] } as unknown as ReturnType<typeof projectRow>);
    vi.mocked(githubTokenSource).mockResolvedValue('gho_ada' as never);
    vi.mocked(resolveTargetPr).mockResolvedValue(target);
    const r = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-api', targetPr: { number: 753, repo: 'org/shop-web' } }));
    expect(r).toMatchObject({ status: 409, body: { code: 'target_pr_refused', error: expect.stringContaining('checkout of org/shop-api') } });
    expect(resolveTargetPr).not.toHaveBeenCalled();
    expect(prisma.agentThread.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
    // The workspace repository's own URL is the one a bare number resolves against.
    const ok = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-api', targetPr: { number: 753, repo: null } }));
    expect(ok.status).toBe(202);
    expect(vi.mocked(resolveTargetPr).mock.calls[0][1]).toMatchObject({ repo: 'org/shop-api' });
  });

  it("checks a PR against a still-cloning repository's URL in a new workspace", async () => {
    setup({ ...projectRow({ repos: [] }), repoUrl: null, name: 'shop', layout: 'workspace', setupStatus: 'cloning' });
    prisma.projectRepo.findMany.mockResolvedValue([
      { name: 'shop-web', url: 'https://github.com/org/shop-web.git', setupStatus: 'ready' },
      { name: 'shop-api', url: 'git@github.com:org/shop-api.git', setupStatus: 'cloning' },
    ] as never);
    const wrong = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-api', targetPr: { number: 753, repo: 'org/shop-web' } }));
    expect(wrong).toMatchObject({ status: 409, body: { code: 'target_pr_refused', error: expect.stringContaining('checkout of org/shop-api') } });
    expect(resolveTargetPr).not.toHaveBeenCalled();
    const ok = await prismaCliAsk.ask(ada, null, req({ repo: 'shop-api', targetPr: { number: 753, repo: null } }));
    expect(ok).toMatchObject({ status: 202, body: { queued: true, queuedFor: 'setup' } });
    expect(vi.mocked(resolveTargetPr).mock.calls[0][1]).toMatchObject({ repo: 'org/shop-api' });
  });

  const remembered = { id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', repoName: null, instanceId: 'box1', hopCount: 1, chatWorkstreamId: null, claudeSessionId: null, baseSha: null, targetPr: 753, targetRepo: 'org/api', targetBranch: 'termag-ada/oldthread' };

  it('a follow-up publishes to the remembered PR without naming it', async () => {
    prisma.agentThread.findUnique.mockResolvedValue(remembered);
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001' }));
    expect(r).toMatchObject({ status: 202, body: { targetPr: 753, branch: 'termag-ada/oldthread' } });
    expect(resolveTargetPr).not.toHaveBeenCalled();
    expect((askRunCalls()[0][2] as { systemPrompt: string }).systemPrompt).toContain('#753 in org/api');
  });

  it('a follow-up that names another PR is refused: a thread keeps its target', async () => {
    prisma.agentThread.findUnique.mockResolvedValue(remembered);
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', targetPr: { number: 760, repo: null } }));
    expect(r).toMatchObject({ status: 409, body: { code: 'thread_mismatch', error: expect.stringContaining('publishes to PR #753') } });
    prisma.agentThread.findUnique.mockResolvedValue({ ...remembered, targetPr: null, targetRepo: null, targetBranch: null, prNumber: 12 });
    const own = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', targetPr: { number: 753, repo: null } }));
    expect(own).toMatchObject({ status: 409, body: { code: 'thread_mismatch', error: expect.stringContaining('its own PR #12') } });
  });

  it("a follow-up that names the thread's own PR is a no-op, not a refusal", async () => {
    prisma.agentThread.findUnique.mockResolvedValue({ ...remembered, targetPr: null, targetRepo: null, targetBranch: null, prNumber: 12, repo: 'org/api' });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', targetPr: { number: 12, repo: null } }));
    expect(r).toMatchObject({ status: 202 });
    expect(resolveTargetPr).not.toHaveBeenCalled();
    expect(prisma.agentThread.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ targetPr: 12 }) }));
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    const otherRepo = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', targetPr: { number: 12, repo: 'org/web' } }));
    expect(otherRepo).toMatchObject({ status: 409, body: { code: 'thread_mismatch' } });
  });

  it('a follow-up on a thread that has published nothing may name its PR, as after a refused stack', async () => {
    prisma.agentThread.findUnique.mockResolvedValue({ ...remembered, targetPr: null, targetRepo: null, targetBranch: null, prNumber: null });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', targetPr: { number: 753, repo: null } }));
    expect(r).toMatchObject({ status: 202, body: { targetPr: 753, branch: 'termag-ada/oldthread' } });
    expect(prisma.agentThread.update).toHaveBeenCalledWith({ where: { id: 'thr0000000001' }, data: { targetPr: 753, targetRepo: 'org/api', targetBranch: 'termag-ada/oldthread' } });
  });

  describe('the publish', () => {
    const thread = {
      id: 'thr0000000001', originUserId: 'u-ada', instanceId: 'box1', workstream: 'main', repoName: null, baseSha: 'b'.repeat(40), repo: 'org/api',
      prNumber: null, targetPr: 753, targetRepo: 'org/api', targetBranch: 'termag-ada/oldthread',
      originUser: { id: 'u-ada', unixUsername: 'ada', googleEmail: 'ada@example.com', displayName: 'Ada' },
      project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } },
    };
    const result = { result: 'ok', sessionId: null, isError: false, numTurns: 1, exitReason: null, baseSha: null, repo: null, bundle: true, prDescription: null, prDescriptions: {} };
    const publishOn = async (t: Record<string, unknown>, out?: Awaited<ReturnType<typeof publishBundle>>) => {
      prisma.$transaction.mockImplementation(async (arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: typeof prisma) => unknown)(prisma)));
      prisma.agentMessage.findUnique.mockImplementation(async ({ select }: { select?: unknown }) => (select
        ? { instanceId: 'box1', status: 'working', threadId: 'thr0000000001', thread: { baseSha: 'b'.repeat(40), repo: 'org/api' } }
        : { id: 'msga00000001', instanceId: 'box1', thread: t }));
      prisma.agentBundle.findUnique.mockResolvedValue({ data: Buffer.from('bundle') });
      prisma.instance.findUnique.mockResolvedValue({ ec2InstanceId: 'i-0abc' });
      prisma.agentMessage.update.mockResolvedValue({ id: 'msga00000001', status: 'completed', thread: { ...t, prs: [], hopCount: 1 } });
      vi.mocked(publishBundle).mockResolvedValue(out ?? { kind: 'done', prs: [{ kind: 'published', key: '', branch: 'termag-ada/oldthread', headSha: 'c'.repeat(40), commits: 3, prNumber: 753, prUrl: 'https://github.com/org/api/pull/753', prCreated: false }] });
      expect((await prismaCliAsk.recordResult('box1', 'msga00000001', result)).status).toBe(202);
    };

    it("pushes to the remembered PR, then records it as the thread's own", async () => {
      await publishOn(thread);
      await vi.waitFor(() => expect(publishBundle).toHaveBeenCalled(), { timeout: 1000 });
      const input = vi.mocked(publishBundle).mock.calls[0][1];
      expect(input).toMatchObject({ repo: 'org/api', prNumbers: { '': 753 }, target: { number: 753, askerUnix: 'ada', firstPublish: true } });
      expect(input.prBody('desc', '', true)).toContain('Updated by `termag ask` for ada');
      expect(input.prBody('desc', '', true)).toContain('--thread thr0000000001');
      await vi.waitFor(() => expect(prisma.agentThreadPr.upsert).toHaveBeenCalled(), { timeout: 1000 });
      expect(prisma.agentThreadPr.upsert.mock.calls[0][0].create).toMatchObject({ key: '', branch: 'termag-ada/oldthread', prNumber: 753 });
      expect(prisma.agentThread.update).toHaveBeenCalledWith(expect.objectContaining({ data: { branch: 'termag-ada/oldthread', prNumber: 753, prUrl: 'https://github.com/org/api/pull/753' } }));
    });

    it('publishes nothing when the checkout is another repository', async () => {
      await publishOn({ ...thread, repo: 'org/web' });
      await vi.waitFor(() => expect(prisma.agentMessage.update).toHaveBeenCalled(), { timeout: 1000 });
      expect(publishBundle).not.toHaveBeenCalled();
      expect(prisma.agentMessage.update.mock.calls[0][0].data).toMatchObject({ publish: 'refused', publishDetail: expect.stringContaining('pushes to org/web') });
    });

    it('a thread with no target lets the publish find the PR the run builds on, and remembers it', async () => {
      const found = { kind: 'published' as const, key: '', branch: 'termag-ada/oldthread', headSha: 'c'.repeat(40), commits: 1, prNumber: 753, prUrl: 'https://github.com/org/api/pull/753', prCreated: false, target: { number: 753, branch: 'termag-ada/oldthread' } };
      await publishOn({ ...thread, targetPr: null, targetRepo: null, targetBranch: null });
      await vi.waitFor(() => expect(publishBundle).toHaveBeenCalled(), { timeout: 1000 });
      expect(vi.mocked(publishBundle).mock.calls[0][1]).toMatchObject({ askerUnix: 'ada', prNumbers: {} });
      expect(vi.mocked(publishBundle).mock.calls[0][1]).not.toHaveProperty('target');

      vi.clearAllMocks();
      await publishOn({ ...thread, targetPr: null, targetRepo: null, targetBranch: null }, { kind: 'done', prs: [found] });
      await vi.waitFor(() => expect(prisma.agentThread.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ prNumber: 753, targetPr: 753, targetRepo: 'org/api', targetBranch: 'termag-ada/oldthread' }),
      })), { timeout: 1000 });
    });
  });
});

describe('prismaCliAsk: telling the asker when the ask finishes', () => {
  const orch = { id: 'p-orch', name: 'orch', userId: 'u-ada', archived: false, instanceId: 'box1', workstreams: [{ name: 'main', archived: false }] };
  beforeEach(() => {
    setup(projectRow());
    const target = projectRow();
    prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'p-orch' ? orch : target));
  });
  const created = () => prisma.agentMessage.create.mock.calls[0][0].data as Record<string, unknown>;

  it("records a chat turn's session on the message, and says the chat will be told", async () => {
    const r = await prismaCliAsk.ask(ada, 'box1', req({ sender: { projectId: 'p-orch', workstream: 'main' }, notify: true }));
    expect(r).toMatchObject({ status: 202, body: { notify: 'chat' } });
    expect(created()).toMatchObject({ notifyProjectId: 'p-orch', notifyWorkstream: 'main', notifyVia: 'chat' });
    // The same check places the thread under its parent.
    expect(prisma.agentThread.create.mock.calls[0][0].data).toMatchObject({ parentProjectId: 'p-orch', parentWorkstream: 'main' });
  });

  it("records an agent pane as a pane, and a ctrl shell as the sender but not told (a typed line would run there)", async () => {
    await prismaCliAsk.ask(ada, 'box1', req({ sender: { session: 'ada-orch-agent' }, notify: true }));
    expect(created()).toMatchObject({ notifyVia: 'pane', notifyProjectId: 'p-orch' });
    setup(projectRow());
    prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'p-orch' ? orch : projectRow()));
    const r = await prismaCliAsk.ask(ada, 'box1', req({ sender: { session: 'ada-orch-ctrl' }, notify: true }));
    expect(created()).not.toHaveProperty('notifyVia');
    expect(created()).toMatchObject({ notifyProjectId: 'p-orch', notifyWorkstream: 'main' });
    expect(r.body).not.toHaveProperty('notify');
    expect(prisma.agentThread.create.mock.calls[0][0].data).toMatchObject({ parentProjectId: 'p-orch' });
  });

  it('records the sender but tells nobody for --no-notify, and records nobody for an unchecked sender or one on another box', async () => {
    await prismaCliAsk.ask(ada, 'box1', req({ sender: { projectId: 'p-orch', workstream: 'main' }, notify: false }));
    expect(created()).not.toHaveProperty('notifyVia');
    expect(created()).toMatchObject({ notifyProjectId: 'p-orch', notifyWorkstream: 'main' });
    prisma.agentMessage.create.mockClear();
    await prismaCliAsk.ask(ada, 'box2', req({ sender: { projectId: 'p-orch', workstream: 'main' }, notify: true }));
    expect(created()).not.toHaveProperty('notifyVia');
    expect(created()).not.toHaveProperty('notifyProjectId');
  });

  it("promises no notice to a session the sweep would skip: an automation's run, an ask's own chat", async () => {
    prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'p-orch' ? { ...orch, kind: 'automation' } : projectRow()));
    const r = await prismaCliAsk.ask(ada, 'box1', req({ sender: { projectId: 'p-orch', workstream: 'main' }, notify: true }));
    expect(created()).not.toHaveProperty('notifyVia');
    expect(created()).toMatchObject({ notifyProjectId: 'p-orch', notifyWorkstream: 'main' });
    expect(r.body).not.toHaveProperty('notify');
    setup(projectRow());
    prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'p-orch'
      ? { ...orch, workstreams: [{ name: 'main', archived: false, askThread: { id: 'thr0000000009' } }] } : projectRow()));
    const r2 = await prismaCliAsk.ask(ada, 'box1', req({ sender: { projectId: 'p-orch', workstream: 'main' }, notify: true }));
    expect(created()).not.toHaveProperty('notifyVia');
    expect(r2.body).not.toHaveProperty('notify');
  });

  it("records each follow-up's own sender", async () => {
    prisma.agentThread.findUnique.mockResolvedValue({ id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', repoName: null, hopCount: 1, title: null, targetPr: null, prNumber: null, chatWorkstreamId: null });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    await prismaCliAsk.ask(ada, 'box1', req({ threadId: 'thr0000000001', sender: { projectId: 'p-orch', workstream: 'main' }, notify: true }));
    expect(created()).toMatchObject({ notifyProjectId: 'p-orch', notifyVia: 'chat' });
  });

  it('a poll that sees the finish marks it seen, so nobody is told twice', async () => {
    const thread = { id: 'thr0000000001', hopCount: 1, branch: null, prNumber: null, prUrl: null, prs: [], project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } } };
    prisma.agentMessage.findUnique.mockResolvedValue({
      id: 'msg0000000001', threadId: 'thr0000000001', senderUserId: 'u-ada', workstream: 'main', instanceId: 'box1', hop: 1, status: 'failed',
      error: 'boom', numTurns: null, publish: null, publishDetail: null, readAt: null, createdAt: new Date(0), startedAt: new Date(0), completedAt: new Date(1),
      queuedPrompt: null, replyBytes: null, supersededById: null, notifyVia: 'chat', notifyProjectId: 'p-orch', notifyWorkstream: 'main', notifiedAt: null, notice: null, thread,
    });
    await prismaCliAsk.getMessage(ada, 'msg0000000001', 0);
    expect(prisma.agentMessage.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['msg0000000001'] }, notifiedAt: null }, data: { notifiedAt: expect.any(Date), notice: 'waiter' } });
  });
});

describe("prismaCliAsk: a new thread's parent when its sender is missing or refused", () => {
  const orch = { id: 'p-orch', name: 'orch', userId: 'u-ada', archived: false, instanceId: 'box1', kind: 'normal', workstreams: [{ name: 'main', archived: false, askThread: null }] };
  type BoxProject = typeof orch & { workstreams: Array<{ name: string; archived: boolean; askThread: { id: string } | null }> };
  let onBox: BoxProject[];
  let boxOwner: string | null;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    setup(projectRow());
    const target = projectRow();
    prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'p-orch' ? orch : target));
    onBox = [orch];
    boxOwner = 'u-ada';
    prisma.instance.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'box1' ? { id: 'box1', userId: boxOwner } : null));
    prisma.project.findMany.mockImplementation(async ({ where }: { where: { instanceId?: string; userId?: string } }) => onBox.filter(p => p.instanceId === where.instanceId && p.userId === where.userId));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());
  const threadData = () => prisma.agentThread.create.mock.calls[0][0].data as Record<string, unknown>;
  const warned = () => warn.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[ASK] thread'));

  it('an allowed sender is the parent as before, and nothing is logged or looked up', async () => {
    await prismaCliAsk.ask(ada, 'box1', req({ sender: { projectId: 'p-orch', workstream: 'main' } }));
    expect(threadData()).toMatchObject({ parentProjectId: 'p-orch', parentWorkstream: 'main' });
    expect(warned()).toEqual([]);
    expect(prisma.instance.findUnique).not.toHaveBeenCalledWith(expect.objectContaining({ select: { id: true, userId: true } }));
  });

  it('a refused sender is logged with the thread, the box and why, and with no sole chat stays without a parent', async () => {
    onBox = [orch, { ...orch, id: 'p-web', name: 'web' }];
    await prismaCliAsk.ask(ada, 'box1', req({ sender: { projectId: 'p-orch', workstream: 'gone' } }));
    expect(threadData()).not.toHaveProperty('parentProjectId');
    expect(warned()).toEqual([
      "[ASK] thread thr0000000001 from box box1: sender refused: its workstream does not exist; no parent: the sending box has 2 chats of the asker's",
    ]);
  });

  it("a missing sender falls back to the sending box's one chat of the asker's, as the parent only", async () => {
    const r = await prismaCliAsk.ask(ada, 'box1', req({ sender: null, notify: true }));
    expect(threadData()).toMatchObject({ parentProjectId: 'p-orch', parentWorkstream: 'main' });
    // Nobody is told and nothing is inherited on a parent termag worked out itself.
    expect(prisma.agentMessage.create.mock.calls[0][0].data).not.toHaveProperty('notifyProjectId');
    expect(r.body).not.toHaveProperty('notify');
    expect(warned()).toEqual(["[ASK] thread thr0000000001 from box box1: sender no sender was sent; parent is the sending box's one chat, p-orch/main"]);
  });

  it('a refused sender falls back the same way: the chat named is gone, the box has one live chat', async () => {
    await prismaCliAsk.ask(ada, 'box1', req({ sender: { projectId: 'p-orch', workstream: 'gone' } }));
    expect(threadData()).toMatchObject({ parentProjectId: 'p-orch', parentWorkstream: 'main' });
  });

  it('several chats on the box stay without a parent: a second workstream, an automation, an ask chat all count', async () => {
    for (const extra of [
      [{ ...orch, workstreams: [...orch.workstreams, { name: 'fix', archived: false, askThread: null }] }],
      [orch, { ...orch, id: 'p-auto', kind: 'automation' }],
      [{ ...orch, workstreams: [...orch.workstreams, { name: 'ask-thr0000000009', archived: false, askThread: { id: 'thr0000000009' } }] }],
    ]) {
      setup(projectRow());
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'p-orch' ? orch : projectRow()));
      onBox = extra;
      await prismaCliAsk.ask(ada, 'box1', req({ sender: null }));
      expect(threadData()).not.toHaveProperty('parentProjectId');
    }
  });

  it("an archived chat, a box's only chat that is an ask's or an automation's, and someone else's box stay without a parent", async () => {
    const cases: Array<[() => void, string]> = [
      [() => { onBox = [{ ...orch, workstreams: [{ name: 'main', archived: true, askThread: null }] }]; }, "the sending box has no chat of the asker's"],
      [() => { onBox = [{ ...orch, workstreams: [{ name: 'main', archived: false, askThread: { id: 'thr0000000009' } }] }]; }, "the sending box's one chat is an ask's"],
      [() => { onBox = [{ ...orch, kind: 'automation' }]; }, "the sending box's one chat is an automation's"],
      [() => { boxOwner = 'u-bob'; }, "the sending box is not the asker's"],
      [() => { onBox = [{ ...orch, userId: 'u-bob' }]; }, "the sending box has no chat of the asker's"],
    ];
    for (const [arrange, reason] of cases) {
      setup(projectRow());
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'p-orch' ? orch : projectRow()));
      onBox = [orch]; boxOwner = 'u-ada';
      warn.mockClear();
      arrange();
      await prismaCliAsk.ask(ada, 'box1', req({ sender: null }));
      expect(threadData()).not.toHaveProperty('parentProjectId');
      expect(warned()).toEqual([`[ASK] thread thr0000000001 from box box1: sender no sender was sent; no parent: ${reason}`]);
    }
  });

  it('a laptop CLI names no box: no parent, logged', async () => {
    await prismaCliAsk.ask(ada, null, req({ sender: null }));
    expect(threadData()).not.toHaveProperty('parentProjectId');
    expect(warned()).toEqual(['[ASK] thread thr0000000001 from signed-in CLI: sender no sender was sent; no parent: no sending box']);
  });

  it('a follow-up records no parent and logs nothing, as before', async () => {
    prisma.agentThread.findUnique.mockResolvedValue({ id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', repoName: null, hopCount: 1, title: null, targetPr: null, prNumber: null, chatWorkstreamId: null });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    await prismaCliAsk.ask(ada, 'box1', req({ threadId: 'thr0000000001', sender: null }));
    expect(prisma.agentThread.create).not.toHaveBeenCalled();
    expect(warned()).toEqual([]);
  });
});

describe('prismaCliAsk: the turn\'s model (termag ask --model)', () => {
  const MODEL_CAPS = ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-model-v1'];
  const GATEWAY = {
    CLAUDE_GATEWAY_URL: 'https://bedrock.example.test/bedrock/', CLAUDE_BEDROCK_REGION: 'us-east-2',
    CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5-20251001-v1:0',
  };
  const caps = (list: string[]) => vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: list, helloReceived: true, conn: { kind: 'owned-box' } } as never);
  const job = () => askRunCalls()[0][2] as Record<string, unknown>;
  const startedWith = () => prisma.agentMessage.updateMany.mock.calls.find(c => c[0].data?.status === 'working')?.[0].data;
  /** A follow-up on thr0000000001, whose chat ws-ask has `stored` as its model. */
  function onThread(stored: string | null) {
    prisma.agentThread.findUnique.mockResolvedValue({
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hopCount: 1, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null,
    });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', model: stored } as never);
  }
  const follow = (over: Partial<AskRequest> = {}) => req({ threadId: 'thr0000000001', messageId: 'msgb00000001', ...over });

  beforeEach(() => { setup(projectRow()); caps(MODEL_CAPS); });
  afterEach(() => { vi.unstubAllEnvs(); caps(['ask-v1', 'ask-cancel-v1']); prisma.workflow.findFirst.mockResolvedValue(null); });

  it('launches a new thread\'s turn on it, as the pinned profile on the gateway, and keeps it as the thread chat\'s choice', async () => {
    for (const [k, v] of Object.entries(GATEWAY)) vi.stubEnv(k, v);
    prisma.user.findUnique.mockResolvedValue({ claudeGatewayEnabled: true } as never);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', model: null } as never);
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'opus' }));
    expect(r).toMatchObject({ status: 202, body: { status: 'working', model: 'opus' } });
    expect(r.body).not.toHaveProperty('modelIgnored');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: 'opus' });
    expect(job()).toMatchObject({ model: 'us.anthropic.claude-opus-5-5', chat: { workstreamId: 'ws-ask' } });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: null, model: 'opus' } });
    expect(startedWith()).toMatchObject({ model: 'opus' });
  });

  it('sends the alias when the owner is off the gateway', async () => {
    for (const [k, v] of Object.entries(GATEWAY)) vi.stubEnv(k, v);
    prisma.user.findUnique.mockResolvedValue({ claudeGatewayEnabled: false } as never);
    await prismaCliAsk.ask(ada, null, req({ model: 'haiku' }));
    expect(job()).toMatchObject({ model: 'haiku' });
  });

  it('launches an explicit Vercel ask and a follow-up on the model the thread keeps', async () => {
    const model = 'meta/muse-ember';
    const backend = 'vercel';
    const launch = { backend, model, fastModel: model, context: 1_048_576, models: 'W10=' } as const;
    const vercelCaps = [...MODEL_CAPS, 'ask-backend-v1', 'chat-backend-v1', 'vercel-gateway-v1'];
    caps(vercelCaps);
    vi.mocked(vercelLaunchFor).mockResolvedValue({ ok: true, launch });
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', model: null } as never);
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'vercel:meta/muse-ember' })))
      .toMatchObject({ status: 202, body: { status: 'working', model: 'vercel:meta/muse-ember' } });
    expect(job()).toMatchObject(launch);
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend, model } });

    setup(projectRow()); caps(vercelCaps); onThread(model);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', backend, model } as never);
    expect(await prismaCliAsk.ask(ada, null, follow())).toMatchObject({ status: 202, body: { status: 'working' } });
    expect(job()).toMatchObject(launch);
    expect(startedWith()).toMatchObject({ model: 'vercel:meta/muse-ember' });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('refuses a Vercel ask on an old box or without the owner’s key', async () => {
    const asked = req({ model: 'vercel:meta/muse-ember' });
    expect(await prismaCliAsk.ask(ada, null, asked))
      .toMatchObject({ status: 409, body: { code: 'vercel_unavailable', error: expect.stringContaining('Update devbox') } });
    caps([...MODEL_CAPS, 'ask-backend-v1', 'chat-backend-v1', 'vercel-gateway-v1']);
    vi.mocked(vercelLaunchFor).mockResolvedValueOnce({ ok: false, status: 409, body: { code: 'vercel-key-required', error: 'Add your Vercel key' } });
    expect(await prismaCliAsk.ask(ada, null, asked))
      .toMatchObject({ status: 409, body: { code: 'vercel_unavailable', error: 'Add your Vercel key' } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('a follow-up without --model runs on the tier the thread keeps; one with it switches the thread from that turn on', async () => {
    onThread('opus');
    await prismaCliAsk.ask(ada, null, follow());
    expect(job()).toMatchObject({ model: 'opus' });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(startedWith()).toMatchObject({ model: 'opus' });
    setup(projectRow()); caps(MODEL_CAPS); onThread('opus');
    await prismaCliAsk.ask(ada, null, follow({ model: 'sonnet' }));
    expect(job()).toMatchObject({ model: 'sonnet' });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: null, model: 'sonnet' } });
  });

  it('without --model on a thread with nothing stored, the turn names no model: the box\'s default, as before', async () => {
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(job()).not.toHaveProperty('model');
    expect(r.body).not.toHaveProperty('model');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).not.toHaveProperty('model');
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(startedWith()).toMatchObject({ model: null });
  });

  it('on an agent from before ask-model-v1 the ask still runs, with no model sent, says --model was ignored, and leaves the thread\'s model as it was', async () => {
    caps(['ask-v1', 'ask-cancel-v1', 'ask-chat-v1']);
    onThread('sonnet');
    const r = await prismaCliAsk.ask(ada, null, follow({ model: 'opus' }));
    expect(r).toMatchObject({ status: 202, body: { status: 'working', model: 'opus', modelIgnored: expect.stringContaining("devbox's agent predates --model") } });
    expect(job()).not.toHaveProperty('model');
    // Nothing stored: the chat's next turn is on what it had (Devin on #1322).
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: 'opus', modelIgnored: expect.stringContaining('predates') });
    expect(startedWith()).toMatchObject({ model: 'opus', modelIgnored: expect.stringContaining('predates') });
  });

  it('a headless run says --model was ignored', async () => {
    caps(['ask-v1', 'ask-cancel-v1']);
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'opus' }));
    expect(r.body).toMatchObject({ model: 'opus', modelIgnored: expect.stringContaining('the run on devbox is headless') });
    expect(job()).not.toHaveProperty('model');
    expect(job()).not.toHaveProperty('chat');
    expect(startedWith()).toMatchObject({ model: 'opus', modelIgnored: expect.stringContaining('headless') });
  });

  it('with ask-model-choice-enabled off, ignores --model as an older agent would, and applies no stored tier', async () => {
    const flagOff = () => vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'ask-model-choice-enabled');
    flagOff();
    onThread('sonnet');
    const r = await prismaCliAsk.ask(ada, null, follow({ model: 'opus' }));
    expect(r).toMatchObject({ status: 202, body: { model: 'opus', modelIgnored: expect.stringContaining('ask-model-choice-enabled') } });
    expect(job()).not.toHaveProperty('model');
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(startedWith()).toMatchObject({ model: 'opus', modelIgnored: expect.stringContaining('ask-model-choice-enabled') });
    // No --model: the thread's stored tier is not applied either, as before the flag.
    setup(projectRow()); caps(MODEL_CAPS); onThread('sonnet'); flagOff();
    const plain = await prismaCliAsk.ask(ada, null, follow());
    expect(job()).not.toHaveProperty('model');
    expect(plain.body).not.toHaveProperty('modelIgnored');
    expect(startedWith()).toMatchObject({ model: null, modelIgnored: null });
    vi.mocked(boolVariation).mockImplementation(async () => true);
  });

  it('a retried POST answers as the first 202 did: the model asked for, and why it was ignored', async () => {
    const existing = (over: Record<string, unknown>) => ({
      id: 'msgb00000001', threadId: 'thr0000000001', senderUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hop: 1, promptBytes: Buffer.byteLength('what does this do?'), status: 'working', createdAt: new Date(), queuedPrompt: null, queuedUntil: null,
      notifyVia: null, notice: null, model: null, modelIgnored: null,
      thread: { id: 'thr0000000001', title: null, hopCount: 1, repoName: null, branch: null, prNumber: null, prUrl: null, prs: [], project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } } },
      ...over,
    });
    prisma.agentMessage.findUnique.mockResolvedValue(existing({ model: 'opus', modelIgnored: "devbox's agent predates --model" }) as never);
    const ignored = await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', model: 'opus' }));
    expect(ignored.body).toMatchObject({ replayed: true, model: 'opus', modelIgnored: "devbox's agent predates --model" });
    prisma.agentMessage.findUnique.mockResolvedValue(existing({ model: 'opus' }) as never);
    const taken = await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', model: 'opus' }));
    expect(taken.body).toMatchObject({ replayed: true, model: 'opus' });
    expect(taken.body).not.toHaveProperty('modelIgnored');
    // An inherited model dropped to the box's default records no model, but the reason must still come back.
    prisma.agentMessage.findUnique.mockResolvedValue(existing({ model: null, modelFallback: true, modelIgnored: "this thread did not start on the asking chat's model (codex:gpt-6.2-sol): opus is off; it ran on the box's default model" }) as never);
    const fellBack = await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001' }));
    expect(fellBack.body).toMatchObject({
      replayed: true, model: null, modelIgnored: expect.stringContaining("did not start on the asking chat's model (codex:gpt-6.2-sol)"),
    });
    // Its effort too, always named, so a CLI never takes a replay for an orchestrator without --effort.
    expect(taken.body).toMatchObject({ effort: null });
    prisma.agentMessage.findUnique.mockResolvedValue(existing({ effort: 'high', effortIgnored: "devbox's agent predates --effort" }) as never);
    expect((await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', effort: 'high' }))).body).toMatchObject({ effort: 'high', effortIgnored: "devbox's agent predates --effort" });
    // Started and recorded at the default (effort null), the reason still comes back on a retry.
    prisma.agentMessage.findUnique.mockResolvedValue(existing({ effort: null, effortIgnored: "devbox's agent predates --effort" }) as never);
    expect((await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', effort: 'high' }))).body).toMatchObject({ effort: null, effortIgnored: "devbox's agent predates --effort" });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('stores the new tier on the thread only once the box took the turn: a failed start leaves it as it was', async () => {
    onThread('sonnet');
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => {
      if (type === 'ask-run') throw new Error('socket closed');
      if (type === 'ask-run-status') return { running: false, known: true };
      return { ok: true };
    });
    const r = await prismaCliAsk.ask(ada, null, follow({ model: 'opus' }));
    expect(r.status).toBe(502);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    vi.mocked(sendToInstanceAgent).mockImplementation(async () => ({ ok: true }));
    // Taken: stored then.
    setup(projectRow()); caps(MODEL_CAPS); onThread('sonnet');
    await prismaCliAsk.ask(ada, null, follow({ model: 'opus' }));
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: null, model: 'opus' } });
  });

  it('answers a run the box took with its 202 even when storing the thread\'s new tier fails', async () => {
    onThread('sonnet');
    prisma.workflow.update.mockRejectedValueOnce(new Error('connection reset'));
    const r = await prismaCliAsk.ask(ada, null, follow({ model: 'opus' }));
    expect(r).toMatchObject({ status: 202, body: { status: 'working', model: 'opus' } });
    expect(job()).toMatchObject({ model: 'opus' });
    expect(startedWith()).toMatchObject({ model: 'opus' });
  });

  it('says a box without ask chats runs headless, not that its agent predates --model, from the first 202', async () => {
    caps(['ask-v1', 'ask-cancel-v1']);
    await prismaCliAsk.ask(ada, null, req({ model: 'opus' }));
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ modelIgnored: expect.stringContaining('is headless') });
  });

  it('records the launch decision on the message before the send, so a replay never decides it again', async () => {
    onThread('sonnet');
    await prismaCliAsk.ask(ada, null, follow({ model: 'opus' }));
    const writes = prisma.agentMessage.updateMany.mock.calls.map(c => c[0]);
    const recorded = writes.findIndex(w => w.data?.model === 'opus' && w.data?.status === undefined);
    expect(recorded).toBeGreaterThanOrEqual(0);
    expect(writes[recorded]).toEqual({ where: { id: 'msgb00000001', status: 'submitted' }, data: { model: 'opus', modelIgnored: null, modelFallback: false, effort: null, effortIgnored: null } });
    // Before the RPC: the send comes after it.
    expect(prisma.agentMessage.updateMany.mock.invocationCallOrder[recorded]).toBeLessThan(vi.mocked(sendToInstanceAgent).mock.invocationCallOrder.at(-1)!);
  });

  it('a replay that adopts a run keeps the recorded decision, and stores the thread\'s tier only for one that launched on it', async () => {
    const row = (over: Record<string, unknown>) => ({
      id: 'msgb00000001', threadId: 'thr0000000001', senderUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hop: 1, promptBytes: Buffer.byteLength('what does this do?'), status: 'submitted', createdAt: new Date(0), queuedPrompt: null, queuedUntil: null,
      notifyVia: null, notice: null, model: null, modelIgnored: null,
      thread: { id: 'thr0000000001', title: null, hopCount: 1, repoName: null, branch: null, prNumber: null, prUrl: null, prs: [], project: { name: 'api', userId: 'u-ada', instance: { name: 'devbox' } } },
      ...over,
    });
    onThread('sonnet');
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => (type === 'ask-run-status' ? { running: true, known: true, mode: 'chat', live: true } : { ok: true }));
    prisma.agentMessage.findUnique.mockResolvedValue(row({ model: 'opus' }) as never);
    const r = await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', model: 'opus' }));
    expect(r.body).toMatchObject({ replayed: true, status: 'working', model: 'opus' });
    expect(startedWith()).toEqual({ status: 'working', startedAt: expect.any(Date) });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: null, model: 'opus' } });
    // And the effort it was recorded to run at, kept on the thread's chat as startRun would have.
    setup(projectRow()); caps(MODEL_CAPS); onThread('sonnet');
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => (type === 'ask-run-status' ? { running: true, known: true, mode: 'chat', live: true } : { ok: true }));
    prisma.agentMessage.findUnique.mockResolvedValue(row({ model: 'opus', effort: 'xhigh' }) as never);
    await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', model: 'opus', effort: 'xhigh' }));
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { effort: 'xhigh' } });
    // `default` recorded at the start clears the thread's on adoption, as startRun's save would have.
    setup(projectRow()); caps(MODEL_CAPS); onThread('sonnet');
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', model: 'sonnet', effort: 'high' } as never);
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => (type === 'ask-run-status' ? { running: true, known: true, mode: 'chat', live: true } : { ok: true }));
    prisma.agentMessage.findUnique.mockResolvedValue(row({ model: 'opus', effort: 'default' }) as never);
    await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', model: 'opus', effort: 'default' }));
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { effort: null } });
    // Recorded as ignored (it went headless): nothing stored, whatever the chat or flag say now.
    setup(projectRow()); caps(MODEL_CAPS); onThread('sonnet');
    vi.mocked(sendToInstanceAgent).mockImplementation(async (_box, type) => (type === 'ask-run-status' ? { running: true, known: true } : { ok: true }));
    prisma.agentMessage.findUnique.mockResolvedValue(row({ model: 'opus', modelIgnored: 'the run on devbox is headless' }) as never);
    const h = await prismaCliAsk.ask(ada, null, req({ messageId: 'msgb00000001', model: 'opus' }));
    expect(h.body).toMatchObject({ replayed: true, model: 'opus', modelIgnored: 'the run on devbox is headless' });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
    vi.mocked(sendToInstanceAgent).mockImplementation(async () => ({ ok: true }));
  });

  it('records --model on the message, which a turn the queue sends later reads (sendQueued passes the row)', async () => {
    caps(MODEL_CAPS);
    await prismaCliAsk.ask(ada, null, req({ model: 'haiku' }));
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: 'haiku' });
  });
});

describe('prismaCliAsk: a run that pushes itself (ask-push-v1)', () => {
  const pushCaps = (caps: string[]) => vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: caps, helloReceived: true, conn: { kind: 'owned-box' } } as never);
  beforeEach(() => setup(projectRow()));
  afterEach(() => pushCaps(['ask-v1', 'ask-cancel-v1']));

  it("names the thread's branch and tells the run to push on a box with ask-push-v1", async () => {
    pushCaps(['ask-v1', 'ask-cancel-v1', 'ask-push-v1']);
    await prismaCliAsk.ask(ada, null, req());
    const msg = askRunCalls()[0][2] as Record<string, string>;
    expect(msg.pushBranch).toBe('termag-ada/thr0000000001');
    expect(msg.systemPrompt).toContain('git push origin HEAD:termag-ada/thr0000000001');
    expect(msg.systemPrompt).toContain('termag-pr-create');
    expect(msg.systemPrompt).not.toContain('never push or open a pull request yourself');
  });

  it('keeps the bundle and its prompt on a box without it', async () => {
    await prismaCliAsk.ask(ada, null, req());
    const msg = askRunCalls()[0][2] as Record<string, string>;
    expect(msg).not.toHaveProperty('pushBranch');
    expect(msg.systemPrompt).toContain('never push or open a pull request yourself');
  });

  it.each([false, true])('gives delegated work the narration default without a chat voice context (direct push %s)', async (push) => {
    pushCaps(['ask-v1', 'ask-cancel-v1', ...(push ? ['ask-push-v1'] : [])]);
    await prismaCliAsk.ask(ada, null, req());
    const msg = askRunCalls()[0][2] as Record<string, string>;
    expect(msg).not.toHaveProperty('demoVoiceContext');
    expect(msg.systemPrompt).toContain('termag demo-voice eligibility --json');
    expect(msg.systemPrompt).toContain('any narration, including an explicitly requested synthetic voice');
    expect(msg.systemPrompt).toContain('eligible` and `direct` are both true');
    expect(msg.systemPrompt).toContain('honor explicit format and voice choices');
    expect(msg.systemPrompt).toContain('exact final file');
    expect(msg.systemPrompt).toContain('captioned video if direct narration is unavailable');
  });

  describe('recording what it pushed', () => {
    const result = { result: 'done', sessionId: null, isError: false, numTurns: 1, exitReason: null, baseSha: null, repo: null, bundle: false, prDescription: null, prDescriptions: {}, unpushed: [] };
    const thread = { id: 'thr0000000001', repo: 'org/api', originUserId: 'u-ada', targetBranch: null, prNumber: null, originUser: { unixUsername: 'ada' } };
    const finish = async (pushes: { branch: string; sha: string }[], unpushed: { branch: string; commits: number }[] = []) => {
      prisma.$transaction.mockImplementation(async (arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: typeof prisma) => unknown)(prisma)));
      prisma.agentMessage.findUnique.mockImplementation(async ({ select }: { select?: { thread?: { select?: Record<string, unknown> } } }) => (select?.thread?.select?.originUserId
        ? { thread }
        : { instanceId: 'box1', status: 'working', threadId: 'thr0000000001', thread: { baseSha: 'b'.repeat(40), repo: 'org/api' } }));
      prisma.agentMessage.update.mockResolvedValue({ id: 'msga00000001', status: 'completed', thread: { ...thread, prs: [], hopCount: 1 } });
      vi.mocked(githubTokenSource).mockResolvedValue('gho_ada' as never);
      expect((await prismaCliAsk.recordResult('box1', 'msga00000001', { ...result, pushes, unpushed })).status).toBe(202);
      await vi.waitFor(() => expect(prisma.agentMessage.update).toHaveBeenCalled(), { timeout: 1000 });
      return prisma.agentMessage.update.mock.calls[0][0].data;
    };

    it("confirms each pushed branch on GitHub and records its PR on the thread, the thread's own as its PR", async () => {
      vi.mocked(confirmPushes).mockResolvedValue([
        { kind: 'recorded', branch: 'termag-ada/thr0000000001', key: '', headSha: 'c'.repeat(40), prNumber: 901, prUrl: 'https://github.com/org/api/pull/901', state: 'open' },
        { kind: 'recorded', branch: 'termag-ada/thr0000000001-docs', key: 'docs', headSha: 'd'.repeat(40), prNumber: 902, prUrl: 'https://github.com/org/api/pull/902', state: 'open' },
      ]);
      const data = await finish([{ branch: 'termag-ada/thr0000000001', sha: 'c'.repeat(40) }, { branch: 'termag-ada/thr0000000001-docs', sha: 'd'.repeat(40) }]);
      expect(vi.mocked(confirmPushes).mock.calls[0][1]).toMatchObject({ repo: 'org/api', token: 'gho_ada', ownBranch: 'termag-ada/thr0000000001', prefix: 'termag-ada/thr0000000001' });
      expect(prisma.agentThreadPr.upsert.mock.calls.map(c => c[0].create)).toEqual([
        expect.objectContaining({ key: '', branch: 'termag-ada/thr0000000001', prNumber: 901 }),
        expect.objectContaining({ key: 'docs', branch: 'termag-ada/thr0000000001-docs', prNumber: 902 }),
      ]);
      expect(prisma.agentThread.update).toHaveBeenCalledWith({ where: { id: 'thr0000000001' }, data: { branch: 'termag-ada/thr0000000001', prNumber: 901, prUrl: 'https://github.com/org/api/pull/901' } });
      expect(data).toMatchObject({ publish: 'published' });
      expect(publishBundle).not.toHaveBeenCalled();
    });

    it("says none when the clone pushed nothing, and never looks for a bundle", async () => {
      const data = await finish([]);
      expect(data).toMatchObject({ publish: 'none', publishDetail: null });
      expect(confirmPushes).not.toHaveBeenCalled();
      expect(prisma.agentBundle.findUnique).not.toHaveBeenCalled();
    });

    // Reports cmvvbgpzk586mbcmx8srqaaen, cmvv15bkb1is114bd6ftao1iw: a follow-up after the conversion committed
    // and did not push, and was recorded `none` with no detail.
    it('is unpushed, naming the branches and the push, when the clone committed without pushing', async () => {
      const data = await finish([], [{ branch: 'ask', commits: 1 }, { branch: 'termag-ada/thr0000000001', commits: 2 }]);
      expect(data.publish).toBe('unpushed');
      expect(data.publishDetail).toBe("ask: 1 commit(s) committed but not pushed (the thread's branch is termag-ada/thr0000000001: git push origin ask:termag-ada/thr0000000001)"
        + ' | termag-ada/thr0000000001: 2 commit(s) committed but not pushed (git push origin termag-ada/thr0000000001)');
      expect(confirmPushes).not.toHaveBeenCalled();
    });

    it('is partial, naming the branch, when a pushed branch has no PR yet', async () => {
      vi.mocked(confirmPushes).mockResolvedValue([{ kind: 'no-pr', branch: 'termag-ada/thr0000000001', headSha: 'c'.repeat(40) }]);
      const data = await finish([{ branch: 'termag-ada/thr0000000001', sha: 'c'.repeat(40) }]);
      expect(data.publish).toBe('partial');
      expect(data.publishDetail).toContain('no pull request yet');
      expect(prisma.agentThreadPr.upsert).not.toHaveBeenCalled();
    });
  });
});

describe("prismaCliAsk: an ask on Fireworks (termag ask --model fireworks:<id>)", () => {
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const FAST = 'accounts/fireworks/models/deepseek-v4p1-flash';
  const LISTED = {
    models: [{ id: KIMI, label: 'Kimi K3', context: 262144 }, { id: FAST, label: 'DeepSeek V4.1 Flash', context: 1048576 }],
    defaultModel: KIMI, fastModel: FAST,
  };
  const FW_CAPS = ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-model-v1', 'ask-backend-v1', 'chat-backend-v1', 'fireworks-v1'];
  const caps = (list: string[]) => vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: list, helloReceived: true, conn: { kind: 'owned-box' } } as never);
  const job = () => askRunCalls()[0][2] as Record<string, unknown>;
  const startedWith = () => prisma.agentMessage.updateMany.mock.calls.find(c => c[0].data?.status === 'working')?.[0].data;
  function onThread(stored: { backend: string | null; model: string | null }) {
    prisma.agentThread.findUnique.mockResolvedValue({
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hopCount: 1, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null,
    });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', ...stored } as never);
  }
  const follow = (over: Partial<AskRequest> = {}) => req({ threadId: 'thr0000000001', messageId: 'msgb00000001', ...over });
  // fireworks-own-key-required-enabled is off here, as the asker has stored no key: with it on, the launch refuses the
  // turn before it starts (services/fireworksKeyRefusal.ts, chatLaunch.ts), which its own test below covers.
  const flagsOn = (off: string[] = []) => vi.mocked(boolVariation).mockImplementation(async (key: string) =>
    key !== 'fireworks-own-key-required-enabled' && !off.includes(key));

  beforeEach(async () => {
    setup(projectRow()); caps(FW_CAPS); flagsOn();
    vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    vi.mocked(fireworksModelsForBox).mockResolvedValue(LISTED);
    prisma.instance.findUnique.mockResolvedValue({ id: 'box1', name: 'devbox', kind: 'ec2' } as never);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', backend: null, model: null } as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); caps(['ask-v1', 'ask-cancel-v1']); prisma.workflow.findFirst.mockResolvedValue(null); flagsOn(); });

  it('runs the turn on the Fireworks model, sends the backend with it, and the thread keeps it', async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3' }));
    // The short name is resolved against the asker's fireworks-models on the box, and answered as the full id.
    expect(r).toMatchObject({ status: 202, body: { status: 'working', model: `fireworks:${KIMI}` } });
    expect(r.body).not.toHaveProperty('modelIgnored');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: `fireworks:${KIMI}` });
    expect(job()).toMatchObject({ model: KIMI, backend: 'fireworks', fastModel: FAST, context: 262144, chat: { workstreamId: 'ws-ask' } });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: 'fireworks', model: KIMI } });
    expect(startedWith()).toMatchObject({ model: `fireworks:${KIMI}`, modelIgnored: null });
  });

  // A new thread's chat starts on its project's model (askChat.ts projectAskChoice): main's row, then the chat's own.
  const onProject = (main: { provider: string; backend: string | null; model: string | null }) => {
    prisma.workflow.findFirst.mockImplementation((async (args: { where: { workstream?: { name: string } } }) =>
      args.where.workstream?.name === 'main' ? main : { id: 'wf-ask', backend: main.backend, model: main.model }) as never);
  };

  it('a --model fireworks ask is refused with why before its turn starts while the asker needs a key and has none', async () => {
    vi.mocked(boolVariation).mockImplementation(async () => true);
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3' }));
    expect(JSON.stringify(r.body)).toContain('Add your Fireworks API key in termag Settings');
    expect(askRunCalls()).toHaveLength(0);
  });

  it('a new thread without --model starts on its project\'s Fireworks model', async () => {
    onProject({ provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    const r = await prismaCliAsk.ask(ada, null, req());
    // The 202 echoes a --model only; the turn's model is the message's once it starts.
    expect(r).toMatchObject({ status: 202 });
    expect(startedWith()).toMatchObject({ model: `fireworks:${KIMI}` });
    expect(prisma.workstream.create.mock.calls[0][0].data.workflows.create).toMatchObject({ provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    expect(job()).toMatchObject({ model: KIMI, backend: 'fireworks' });
  });

  it('a new thread on a project on the Fireworks default starts there too, on the list\'s default', async () => {
    onProject({ provider: 'claude-chat', backend: 'fireworks', model: null });
    expect(await prismaCliAsk.ask(ada, null, req())).toMatchObject({ status: 202 });
    expect(prisma.workstream.create.mock.calls[0][0].data.workflows.create).toMatchObject({ backend: 'fireworks', model: null });
    expect(job()).toMatchObject({ backend: 'fireworks', model: KIMI });
    setup(projectRow()); caps(FW_CAPS); flagsOn(['ask-fireworks-enabled']); onProject({ provider: 'claude-chat', backend: 'fireworks', model: null });
    expect(await prismaCliAsk.ask(ada, null, req())).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining('this thread runs on fireworks, and asks on Fireworks are not on') } });
  });

  it('a new thread on a Fireworks project is refused with the reason when Fireworks is off, never run on Claude', async () => {
    onProject({ provider: 'claude', backend: 'fireworks', model: KIMI });
    flagsOn(['ask-fireworks-enabled']);
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`this thread runs on fireworks:${KIMI}, and asks on Fireworks are not on`) } });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
    // A --model of its own is the ask's choice instead.
    setup(projectRow()); caps(FW_CAPS); flagsOn(['ask-fireworks-enabled']); onProject({ provider: 'claude', backend: 'fireworks', model: KIMI });
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'haiku' }))).toMatchObject({ status: 202 });
  });

  it('a new thread starts on its project\'s Claude tier, and not on a Codex chat\'s GPT model', async () => {
    onProject({ provider: 'claude', backend: null, model: 'haiku' });
    await prismaCliAsk.ask(ada, null, req());
    expect(prisma.workstream.create.mock.calls[0][0].data.workflows.create).toMatchObject({ backend: null, model: 'haiku' });
    expect(job()).toMatchObject({ model: 'haiku' });
    setup(projectRow()); caps(FW_CAPS); flagsOn(); onProject({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' });
    await prismaCliAsk.ask(ada, null, req());
    expect(prisma.workstream.create.mock.calls[0][0].data.workflows.create).not.toHaveProperty('model');
  });

  it('--effort: the turn runs at it and the thread keeps it, with effort-choice-enabled and ask-effort-v1', async () => {
    caps([...FW_CAPS, 'ask-effort-v1']);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', backend: null, model: null, effort: null } as never);
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'opus', effort: 'high' }));
    expect(r).toMatchObject({ status: 202, body: { effort: 'high' } });
    expect(r.body).not.toHaveProperty('effortIgnored');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ effort: 'high' });
    expect(job()).toMatchObject({ effort: 'high' });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { effort: 'high' } });
    expect(startedWith()).toMatchObject({ effort: 'high', effortIgnored: null });
  });

  it('--effort on a follow-up whose thread has no chat yet is checked against its project\'s model', async () => {
    caps([...FW_CAPS, 'ask-effort-v1']);
    prisma.agentThread.findUnique.mockResolvedValue({
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hopCount: 1, chatWorkstreamId: null, claudeSessionId: null, baseSha: null,
    });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    onProject({ provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    const r = await prismaCliAsk.ask(ada, null, follow({ effort: 'high' }));
    expect(r).toMatchObject({ status: 400, body: { code: 'effort_not_offered' } });
  });

  it('an --effort its turn\'s model turns out to take none is said, and not kept on the thread', async () => {
    const { askTurnEffort } = await import('./askService');
    caps([...FW_CAPS, 'ask-effort-v1']);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', effort: null } as never);
    const t = await askTurnEffort(
      { message: { effort: 'high' }, sender: ada as never, project: { userId: 'u-ada', instance: { name: 'devbox', kind: 'ec2' } }, instanceId: 'box1' },
      { workstreamId: 'ws-ask' }, [...FW_CAPS, 'ask-effort-v1'], { tier: `fireworks:${KIMI}`, backend: { backend: 'fireworks' } },
    );
    expect(t).toMatchObject({ effort: null, recorded: 'high', ignored: expect.stringContaining('takes no effort') });
    await t.save();
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('--effort is refused for a Fireworks turn (it takes none), and ignored with the reason when off or on an older agent', async () => {
    caps([...FW_CAPS, 'ask-effort-v1']);
    const fw = await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3', effort: 'high' }));
    expect(fw).toMatchObject({ status: 400, body: { code: 'effort_not_offered', error: 'kimi-k3 on Fireworks takes no effort; leave --effort out' } });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    setup(projectRow()); caps([...FW_CAPS, 'ask-effort-v1']); flagsOn(['effort-choice-enabled']);
    const off = await prismaCliAsk.ask(ada, null, req({ model: 'opus', effort: 'high' }));
    expect(off).toMatchObject({ status: 202, body: { effortIgnored: expect.stringContaining('effort-choice-enabled') } });
    expect(job()).not.toHaveProperty('effort');
    // The message keeps the one asked for, with why, as an ignored --model does.
    expect(startedWith()).toMatchObject({ effort: 'high', effortIgnored: expect.stringContaining('effort-choice-enabled') });
    setup(projectRow()); caps(FW_CAPS); flagsOn();
    const old = await prismaCliAsk.ask(ada, null, req({ model: 'opus', effort: 'high' }));
    expect(old).toMatchObject({ status: 202, body: { effortIgnored: expect.stringContaining('predates --effort') } });
    expect(job()).not.toHaveProperty('effort');
  });

  it('`fireworks` alone is the list\'s default', async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'fireworks' }));
    expect(r.body).toMatchObject({ model: `fireworks:${KIMI}` });
    expect(job()).toMatchObject({ model: KIMI, backend: 'fireworks' });
  });

  it('a follow-up without --model stays on Fireworks; one with a Claude tier switches the thread back', async () => {
    onThread({ backend: 'fireworks', model: KIMI });
    await prismaCliAsk.ask(ada, null, follow());
    expect(job()).toMatchObject({ model: KIMI, backend: 'fireworks' });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(startedWith()).toMatchObject({ model: `fireworks:${KIMI}` });
    setup(projectRow()); caps(FW_CAPS); flagsOn(); onThread({ backend: 'fireworks', model: KIMI });
    await prismaCliAsk.ask(ada, null, follow({ model: 'sonnet' }));
    expect(job()).toMatchObject({ model: 'sonnet' });
    expect(job()).not.toHaveProperty('backend');
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: null, model: 'sonnet' } });
  });

  it('refuses a model the asker has not got, naming the ones they have', async () => {
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:glm-5p3' }));
    expect(r).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining('glm-5p3 is not one of your Fireworks models on devbox: fireworks:kimi-k3, fireworks:deepseek-v4p1-flash') } });
    expect(askRunCalls()).toHaveLength(0);
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
  });

  it('refuses when fireworks-models lists none for the asker on the box', async () => {
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    vi.mocked(fireworksModelsForBox).mockResolvedValue(null);
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3' }));
    expect(r).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining('fireworks-models lists no Fireworks models for you on devbox') } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('refuses, never runs on Claude, on a box whose agent lacks the capabilities', async () => {
    for (const missing of ['ask-backend-v1', 'chat-backend-v1', 'fireworks-v1', 'ask-chat-v1']) {
      setup(projectRow()); flagsOn(); caps(FW_CAPS.filter(c => c !== missing));
      const r = await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3' }));
      expect(r).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`devbox's agent cannot run an ask on Fireworks yet (it lacks ${missing})`) } });
      expect(askRunCalls()).toHaveLength(0);
    }
  });

  it('refuses with ask-fireworks-enabled or ask-model-choice-enabled off, and on an orchestrator with no Fireworks gateway', async () => {
    flagsOn(['ask-fireworks-enabled']);
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3' }))).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining('ask-fireworks-enabled') } });
    flagsOn(['ask-model-choice-enabled']);
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3' }))).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining('ask-model-choice-enabled') } });
    flagsOn();
    vi.stubEnv('FIREWORKS_GATEWAY_URL', '');
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'fireworks:kimi-k3' }))).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining('no Fireworks gateway') } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('a follow-up without --model on a Fireworks thread is refused once the box or flag can no longer run it', async () => {
    onThread({ backend: 'fireworks', model: KIMI });
    flagsOn(['ask-fireworks-enabled']);
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`this thread runs on fireworks:${KIMI}, and asks on Fireworks are not on`) } });
    expect(askRunCalls()).toHaveLength(0);
  });

  it('a follow-up without --model is refused when fireworks-models no longer lists the thread\'s model', async () => {
    const GLM = 'accounts/fireworks/models/glm-5p3';
    const fewer = { models: [{ id: GLM, label: 'GLM 5.3', context: 262144 }], defaultModel: GLM, fastModel: GLM };
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    // A follow-up is checked against the list as a new Fireworks ask is: a 409 before a message is made,
    // not a 202 whose turn fails at its start.
    onThread({ backend: 'fireworks', model: KIMI });
    vi.mocked(fireworksModelsForBox).mockResolvedValue(fewer);
    const gone = await prismaCliAsk.ask(ada, null, follow());
    expect(gone).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`this thread runs on fireworks:${KIMI}, and ${KIMI} is not one of your Fireworks models on devbox: fireworks:glm-5p3`) } });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
    // None listed at all is the same refusal, as it is for a new ask.
    setup(projectRow()); flagsOn(); onThread({ backend: 'fireworks', model: KIMI });
    vi.mocked(fireworksModelsForBox).mockResolvedValue(null);
    const none = await prismaCliAsk.ask(ada, null, follow());
    expect(none).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`this thread runs on fireworks:${KIMI}, and fireworks-models lists no Fireworks models for you on devbox`) } });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
  });

  it('a follow-up without --model is refused when the list has only another account\'s model with the same name', async () => {
    // The flag replaced alpha's kimi-k3 with beta's: the same last segment, a different model. The thread's
    // stored full id is matched exactly, so this is a 409 now, not a 202 whose turn fails at its start.
    const replacement = 'accounts/beta/models/kimi-k3';
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    onThread({ backend: 'fireworks', model: KIMI });
    vi.mocked(fireworksModelsForBox).mockResolvedValue({ models: [{ id: replacement, label: 'Kimi K3', context: 262144 }], defaultModel: replacement, fastModel: replacement });
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`this thread runs on fireworks:${KIMI}, and ${KIMI} is not one of your Fireworks models on devbox: fireworks:kimi-k3`) } });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    expect(askRunCalls()).toHaveLength(0);
  });

  it('a queued Fireworks ask whose model the flag no longer lists fails at its start, never on another model', async () => {
    const GLM = 'accounts/fireworks/models/glm-5p3';
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    onThread({ backend: 'fireworks', model: KIMI });
    // The ask was taken with Kimi listed; by its start the flag lists only GLM, whose default launch
    // chatLaunchFor would otherwise substitute.
    vi.mocked(fireworksModelsForBox).mockResolvedValue({ models: [{ id: GLM, label: 'GLM 5.3', context: 262144 }], defaultModel: GLM, fastModel: GLM });
    const { askTurnModel } = await import('./askService');
    const t = await askTurnModel(
      { message: { model: null }, sender: ada, project: { userId: 'u-ada', instance: { name: 'devbox', kind: 'ec2' } }, instanceId: 'box1', thread: { chatWorkstreamId: 'ws-ask' } },
      { workstreamId: 'ws-ask' }, FW_CAPS,
    );
    expect(t.refused).toContain(`fireworks:${KIMI} is no longer one of your Fireworks models on devbox`);
    expect(t.launch).toBeNull();
  });

  it('a queued Fireworks ask whose box comes back without the capability fails at its start, with the reason', async () => {
    onThread({ backend: 'fireworks', model: KIMI });
    caps(['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-model-v1']);
    // POST time saw a capable agent; the start reads the box as it is now.
    const { askTurnModel } = await import('./askService');
    const t = await askTurnModel(
      { message: { model: null }, sender: ada, project: { userId: 'u-ada', instance: { name: 'devbox', kind: 'ec2' } }, instanceId: 'box1', thread: { chatWorkstreamId: 'ws-ask' } },
      { workstreamId: 'ws-ask' }, ['ask-v1', 'ask-chat-v1', 'ask-model-v1'],
    );
    expect(t.refused).toContain(`this thread runs on fireworks:${KIMI}, and devbox's agent cannot run an ask on Fireworks yet`);
    expect(t.launch).toBeNull();
    // With ask-model-choice-enabled off a stored Fireworks choice is refused too, never dropped to the box's default.
    flagsOn(['ask-model-choice-enabled']);
    const off = await askTurnModel(
      { message: { model: null }, sender: ada, project: { userId: 'u-ada', instance: { name: 'devbox', kind: 'ec2' } }, instanceId: 'box1', thread: { chatWorkstreamId: 'ws-ask' } },
      { workstreamId: 'ws-ask' }, FW_CAPS,
    );
    expect(off.refused).toContain('ask-model-choice-enabled');
  });

  it('a headless start on a Fireworks thread fails the turn, never running it on the box\'s default', async () => {
    onThread({ backend: 'fireworks', model: KIMI });
    const { askTurnModel } = await import('./askService');
    const t = await askTurnModel(
      { message: { model: null }, sender: ada, project: { userId: 'u-ada', instance: { name: 'devbox', kind: 'ec2' } }, instanceId: 'box1', thread: { chatWorkstreamId: 'ws-ask' } },
      null, FW_CAPS,
    );
    expect(t.refused).toContain(`this thread runs on fireworks:${KIMI}, and the run on devbox is headless`);
    expect(t.launch).toBeNull();
  });

  it('refuses at POST a --model this box cannot apply on a Fireworks thread, not a 202 that fails at its start', async () => {
    // ask-model-choice-enabled off: the Claude tier cannot be applied, so the turn would fall back to the stored choice.
    flagsOn(['ask-model-choice-enabled']);
    onThread({ backend: 'fireworks', model: KIMI });
    const off = await prismaCliAsk.ask(ada, null, follow({ model: 'sonnet' }));
    expect(off).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`this thread runs on fireworks:${KIMI}, and choosing the model is not on`) } });
    // The box's agent has no ask chats: headless, where --model is ignored and the stored choice would govern.
    // (The flags are back on: this case is the agent's capabilities, not ask-model-choice-enabled.)
    flagsOn(); setup(projectRow()); caps(['ask-v1', 'ask-cancel-v1', 'ask-model-v1']); onThread({ backend: 'fireworks', model: KIMI });
    const headless = await prismaCliAsk.ask(ada, null, follow({ model: 'sonnet' }));
    expect(headless).toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining(`this thread runs on fireworks:${KIMI}, and devbox's agent cannot run an ask on Fireworks yet`) } });
    expect(askRunCalls()).toHaveLength(0);
  });
});

describe("prismaCliAsk: a new thread asked from a chat starts on that chat's model (\"Choosing the model\")", () => {
  const CHAT_CAPS = ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-model-v1', 'ask-backend-v1', 'chat-backend-v1'];
  const CODEX_CAPS = [...CHAT_CAPS, 'chat-codex-v2', 'ask-codex-v1'];
  const GPT = { CODEX_BEDROCK_MODELS: 'gpt-6.2-sol=us.openai.gpt-6.2-sol,gpt-6.2-astra=us.openai.gpt-6.2-astra', CODEX_GATEWAY_URL: 'https://gateway.example.test/openai/v1' };
  const caps = (list: string[]) => vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: list, helloReceived: true, conn: { kind: 'owned-box' } } as never);
  const job = () => askRunCalls()[0][2] as Record<string, unknown>;
  const startedWith = () => prisma.agentMessage.updateMany.mock.calls.find(c => c[0].data?.status === 'working')?.[0].data;
  // The asking chat: project p-chat's `main` (a chat turn names its project and workstream, cli/src/ask.ts askSender).
  const fromChat = { projectId: 'p-chat', workstream: 'main' };
  type Row = { provider: string; backend: string | null; model: string | null };
  /** The asking chat's agent row, the target project's main row, and the thread chat's row (ws-ask, seeded from main). */
  function rows(parent: Row | null, main: Row | null, thread?: Row) {
    prisma.workflow.findFirst.mockImplementation((async (args: { where: { projectId?: string; workstreamId?: string; workstream?: { name: string } } }) => {
      if (args.where.projectId === 'p-chat') return parent && { ...parent, workstream: { askThread: null }, project: { user: { claudeGatewayEnabled: false } } };
      if (args.where.workstream?.name === 'main') return main;
      return { id: 'wf-ask', effort: null, ...(thread ?? main ?? { provider: 'claude-chat', backend: null, model: null }) };
    }) as never);
  }
  const parentLookups = () => prisma.workflow.findFirst.mock.calls.filter(c => (c[0] as { where: { projectId?: string } }).where.projectId === 'p-chat');
  function onThread(stored: Row) {
    prisma.agentThread.findUnique.mockResolvedValue({
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hopCount: 1, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null,
    });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    rows({ provider: 'claude-chat', backend: null, model: 'haiku' }, { provider: 'claude', backend: null, model: 'opus' }, stored);
  }
  const follow = (over: Partial<AskRequest> = {}) => req({ threadId: 'thr0000000001', messageId: 'msgb00000001', sender: fromChat, ...over });
  // fireworks-own-key-required-enabled is off by default here: these tests exercise a queued model's inheritance, and
  // the gateway's own-key requirement has its own tests (the queue's key-refusal test in "queued inheritance details").
  const flagsOn = (off: string[] = []) => vi.mocked(boolVariation).mockImplementation(async (key: string) =>
    key !== 'fireworks-own-key-required-enabled' && !off.includes(key));

  beforeEach(() => {
    setup(projectRow()); caps(CHAT_CAPS); flagsOn();
    for (const [k, v] of Object.entries(GPT)) vi.stubEnv(k, v);
  });
  afterEach(() => { vi.unstubAllEnvs(); caps(['ask-v1', 'ask-cancel-v1']); prisma.workflow.findFirst.mockResolvedValue(null); flagsOn(); });

  it('refuses an explicit Astra ask with its flag off while keeping the Codex default available', async () => {
    caps(CODEX_CAPS);
    flagsOn(['chat-codex-astra-enabled']);
    vi.stubEnv('CODEX_DEFAULT_MODEL', 'gpt-6.2-astra');
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'codex:gpt-6.2-astra' }))).toMatchObject({
      status: 409, body: { code: 'codex_unavailable' },
    });
    expect(askRunCalls()).toHaveLength(0);
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'codex' }))).toMatchObject({
      status: 202, body: { model: 'codex:gpt-6.2-sol' },
    });
    expect(job()).toMatchObject({ model: 'us.openai.gpt-6.2-sol' });
  });

  it("takes the chat's tier over the project's, records it on the message and keeps it as the thread's", async () => {
    rows({ provider: 'claude-chat', backend: null, model: 'haiku' }, { provider: 'claude', backend: null, model: 'opus' });
    const r = await prismaCliAsk.ask(ada, null, req({ sender: fromChat }));
    expect(r).toMatchObject({ status: 202, body: { model: 'haiku', modelFrom: 'chat' } });
    expect(r.body).not.toHaveProperty('modelNote');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: 'haiku' });
    expect(job()).toMatchObject({ model: 'haiku' });
    expect(job()).not.toHaveProperty('engine');
    // The thread's chat was seeded with the project's model, and the inherited one replaces it from this turn on.
    expect(prisma.workstream.create.mock.calls[0][0].data.workflows.create).toMatchObject({ model: 'opus' });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: null, model: 'haiku' } });
    expect(startedWith()).toMatchObject({ model: 'haiku', modelIgnored: null });
    expect(prisma.agentThread.create.mock.calls[0][0].data).toMatchObject({ parentProjectId: 'p-chat', parentWorkstream: 'main' });
  });

  it('a chat that picked nothing is on Sonnet, and its asks start there', async () => {
    rows({ provider: 'claude-chat', backend: null, model: null }, { provider: 'claude', backend: null, model: 'opus' });
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: 'sonnet', modelFrom: 'chat' } });
    expect(job()).toMatchObject({ model: 'sonnet' });
  });

  it('an explicit --model wins over the chat\'s', async () => {
    rows({ provider: 'claude-chat', backend: null, model: 'haiku' }, null);
    const r = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, model: 'opus' }));
    expect(r.body).toMatchObject({ model: 'opus' });
    expect(r.body).not.toHaveProperty('modelFrom');
    expect(parentLookups()).toHaveLength(0);
    expect(job()).toMatchObject({ model: 'opus' });
  });

  it("a follow-up keeps the thread's model, whatever the asking chat runs on now (a legacy thread too)", async () => {
    onThread({ provider: 'claude-chat', backend: null, model: 'opus' });
    const r = await prismaCliAsk.ask(ada, null, follow());
    expect(r.body).not.toHaveProperty('modelFrom');
    expect(parentLookups()).toHaveLength(0);
    expect(job()).toMatchObject({ model: 'opus' });
    // A thread from before stored models has none: still the box's default, not the chat's.
    setup(projectRow()); caps(CHAT_CAPS); onThread({ provider: 'claude-chat', backend: null, model: null });
    await prismaCliAsk.ask(ada, null, follow());
    expect(job()).not.toHaveProperty('model');
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('with no asking chat (a standalone call, a pane) the project\'s model, as before', async () => {
    rows({ provider: 'claude-chat', backend: null, model: 'haiku' }, { provider: 'claude', backend: null, model: 'opus' });
    const alone = await prismaCliAsk.ask(ada, null, req());
    expect(alone.body).not.toHaveProperty('modelFrom');
    expect(alone.body).not.toHaveProperty('model');
    expect(job()).toMatchObject({ model: 'opus' });
    setup(projectRow()); caps(CHAT_CAPS);
    rows({ provider: 'claude-chat', backend: null, model: 'haiku' }, { provider: 'claude', backend: null, model: 'opus' });
    const pane = await prismaCliAsk.ask(ada, null, req({ sender: { session: 'ada-orch-agent' } }));
    expect(pane.body).not.toHaveProperty('modelFrom');
    // A pane's session resolves to its project (p-orch), which is never read as a chat to inherit from.
    expect(prisma.workflow.findFirst.mock.calls.filter(c => (c[0] as { where: { projectId?: string } }).where.projectId === 'p-orch')).toHaveLength(0);
    expect(job()).toMatchObject({ model: 'opus' });
  });

  it('a Codex chat\'s ask runs on the Codex chat runner: the engine, the model\'s us. profile and the gateway, and the thread is a Codex chat from then on', async () => {
    caps(CODEX_CAPS);
    rows({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-astra' }, { provider: 'claude', backend: null, model: 'opus' });
    const r = await prismaCliAsk.ask(ada, null, req({ sender: fromChat }));
    expect(r).toMatchObject({ status: 202, body: { model: 'codex:gpt-6.2-astra', modelFrom: 'chat' } });
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: 'codex:gpt-6.2-astra' });
    expect(job()).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6.2-astra', codexGateway: 'https://gateway.example.test/openai/v1', chat: { workstreamId: 'ws-ask' } });
    // The clone, report and publish are the ask's as on Claude: the same run, system prompt and identity.
    expect(job()).toMatchObject({ runId: 'msg0000000001', gitEmail: 'ada@example.com', systemPrompt: expect.any(String) });
    expect(job()).not.toHaveProperty('backend');
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { provider: 'codex-chat', backend: null, model: 'gpt-6.2-astra' } });
    expect(startedWith()).toMatchObject({ model: 'codex:gpt-6.2-astra', modelIgnored: null });
  });

  describe.each(['Codex', 'Fireworks'])('queue inheritance on %s', (provider) => {
    const codex = provider === 'Codex';
    const kimi = 'accounts/fireworks/models/kimi-k3';
    const fast = 'accounts/fireworks/models/deepseek-v4p1-flash';
    const parent: Row = codex ? { provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' }
      : { provider: 'claude-chat', backend: 'fireworks', model: null };
    const model = codex ? 'codex:gpt-6.2-sol' : `fireworks:${kimi}`;
    const launch = codex ? { engine: 'codex', model: 'us.openai.gpt-6.2-sol' }
      : { backend: 'fireworks', model: kimi };
    const saved = codex ? parent : { backend: 'fireworks', model: kimi };

    it.each(['available', 'flag off', 'missing capability', 'model removed', 'explicit'])(
      'dispatches a new-box ask after capabilities arrive (%s)', async (scenario) => {
        const project = projectRow({ boxFor: 'ask' });
        const explicit = scenario === 'explicit';
        const available = scenario === 'available';
        setup(project);
        vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
        prisma.agentMessage.findMany.mockResolvedValue([]);
        prisma.project.findMany.mockResolvedValue([]);
        prisma.instance.findMany.mockResolvedValue([]);
        prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
          where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
        vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
        const { fireworksModelsForBox } = await import('./fireworksFlag');
        const listed = { models: [kimi, fast].map(id => ({ id, label: id, context: 262144 })), defaultModel: kimi, fastModel: fast };
        vi.mocked(fireworksModelsForBox).mockResolvedValue(listed);
        const main = { provider: 'claude', backend: null, model: 'opus' };
        rows(parent, main);
        const request = req({ sender: fromChat, newBox: true, messageId: 'msg0000000001', ...(explicit ? { model } : {}) });
        const submitted = await prismaCliAsk.ask(ada, null, request);
        expect(submitted).toMatchObject({ status: 202, body: { queued: true, queuedFor: 'box' } });
        expect(askRunCalls()).toHaveLength(0);
        const thread = await prisma.agentThread.create.mock.results[0].value;
        const queued = { model: null, ...(await prisma.agentMessage.create.mock.results[0].value), status: 'submitted',
          createdAt: new Date(), thread: { ...thread, prs: [], project }, sender: ada };
        prisma.agentMessage.findUnique.mockResolvedValue(queued);
        rows({ ...parent, model: codex ? 'gpt-6.2-astra' : fast }, main);
        vi.mocked(fireworksModelsForBox).mockResolvedValue({ ...listed, defaultModel: fast });
        const replayed = available ? await prismaCliAsk.ask(ada, null, request) : null;
        if (available) expect(await prismaCliAsk.getMessage(ada, queued.id, 0)).toMatchObject({ status: 200, body: { model: null } });
        if (available) prisma.agentMessage.findUnique.mockResolvedValueOnce({ ...queued, queuedPrompt: null, queuedUntil: new Date() });
        const claimedReplay = available ? await prismaCliAsk.ask(ada, null, request) : null;
        prisma.agentMessage.findMany.mockResolvedValueOnce([queued]).mockResolvedValueOnce([queued]);
        prisma.project.findMany.mockResolvedValueOnce([project]);
        prisma.instance.findMany.mockResolvedValueOnce([project.instance]);
        prisma.instance.findUnique.mockResolvedValueOnce(project.instance);
        caps(scenario === 'missing capability' || explicit ? CHAT_CAPS : codex ? CODEX_CAPS : [...CHAT_CAPS, 'fireworks-v1']);
        if (scenario === 'flag off') flagsOn([codex ? 'chat-codex-enabled' : 'ask-fireworks-enabled']);
        if (scenario === 'model removed') {
          if (codex) vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-astra=us.openai.gpt-6.2-astra');
          else vi.mocked(fireworksModelsForBox).mockResolvedValue({ ...listed, models: listed.models.slice(1), defaultModel: fast });
        }

        await tickQueue();

        if (available) {
          expect(job()).toMatchObject(launch);
          expect(startedWith()).toMatchObject({ model });
          expect(queued).toMatchObject({ model, modelInheritancePending: true });
          expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: saved });
          expect(submitted.body).toMatchObject({ modelNote: expect.stringContaining('will check') });
          expect(submitted.body).not.toHaveProperty('model');
          expect(submitted.body).not.toHaveProperty('modelFrom');
          const deferred = { replayed: true, model: null, modelNote: expect.stringContaining(model) };
          expect(replayed).toMatchObject({ status: 202, body: { ...deferred, queued: true } });
          expect(claimedReplay).toMatchObject({ status: 202, body: deferred });
          if (!codex) expect(fireworksModelsForBox).toHaveBeenCalledWith(ada.id, 'parent-box');
        } else if (explicit) {
          expect(askRunCalls()).toHaveLength(0);
          expect(prisma.agentMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'failed', error: expect.stringContaining(codex ? 'ask-codex-v1' : 'Fireworks') }),
          }));
        } else {
          expect(job()).toMatchObject({ model: 'opus' });
          expect(job()).not.toHaveProperty('engine');
          expect(job()).not.toHaveProperty('backend');
          expect(prisma.workflow.update).not.toHaveBeenCalled();
        }
        if (!explicit) {
          const recorded = prisma.agentMessage.updateMany.mock.calls.map(([write]) => write.data)
            .find(data => data.modelInheritancePending === false);
          expect(recorded).toMatchObject({ model: available ? model : 'opus', modelInheritancePending: false });
          // A refused inherited model names the reason only, never the stored-thread "this thread runs on <it>":
          // the message already names the preferred model once (askService.ts askTurnModel launch).
          if (!available) expect(recorded?.modelIgnored).not.toContain('this thread runs on');
          // Simulate a restart after the box took the run and before the working write. Recovery uses the recorded model.
          prisma.workflow.update.mockClear();
          prisma.agentThread.findUnique.mockResolvedValueOnce({ chatWorkstreamId: 'ws-ask' });
          const claimed = { ...queued, createdAt: new Date(0), queuedPrompt: null, queuedUntil: new Date(0) };
          // On the available path, the status RPC sees a run whose decision was recorded after replay read the row.
          if (available) prisma.agentMessage.findUnique.mockResolvedValueOnce(claimed);
          prisma.agentMessage.findUnique.mockResolvedValueOnce({ ...claimed, ...recorded });
          vi.mocked(sendToInstanceAgent).mockImplementationOnce(async () => ({ running: true, known: true, mode: 'chat', live: true }) as never);
          const recovered = await prismaCliAsk.ask(ada, null, request);
          expect(recovered).toMatchObject({ status: 202, body: { replayed: true, status: 'working', model: available ? model : 'opus' } });
          expect(recovered.body).not.toHaveProperty('modelNote');
          if (available) expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: saved });
        }
        expect(parentLookups()).toHaveLength(explicit ? 0 : 1);
      },
    );
  });

  describe('queued inheritance details', () => {
    const codexParent: Row = { provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' };
    const codexModel = 'codex:gpt-6.2-sol';
    const codexLaunch = { engine: 'codex', model: 'us.openai.gpt-6.2-sol' };
    const kimi = 'accounts/fireworks/models/kimi-k3';
    const fast = 'accounts/fireworks/models/deepseek-v4p1-flash';

    it('reads the flags with the sender\'s Try early opt-in: a queued ask the opt-in lets on Codex still runs there', async () => {
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      caps(CODEX_CAPS);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      rows(codexParent, { provider: 'claude', backend: null, model: 'opus' });
      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));
      expect(submitted).toMatchObject({ status: 202, body: { queued: true } });
      const thread = await prisma.agentThread.create.mock.results[0].value;
      // The user row the queue loads carries the opt-in. Like Prisma, return only what the query selects: a
      // select that leaves earlyAccess out hands the flag an un-opted-in user, and the ask falls back.
      const optedIn = { ...ada, earlyAccess: ['chat-codex-enabled'], earlyAccessOff: [] };
      const queued = { ...(await prisma.agentMessage.create.mock.results[0].value), status: 'submitted',
        createdAt: new Date(), thread: { ...thread, prs: [], project } };
      prisma.agentMessage.findUnique.mockImplementation(async (args: { include?: { sender?: { select?: Record<string, boolean> } } }) => ({
        ...queued, sender: args.include?.sender?.select?.earlyAccess ? optedIn : ada,
      }));
      // chat-codex-enabled serves this person only through the opt-in.
      vi.mocked(boolVariation).mockImplementation(async (key: string, user: { earlyAccess?: readonly string[] }) =>
        key === 'chat-codex-enabled' ? !!user.earlyAccess?.includes('chat-codex-enabled') : true);
      prisma.agentMessage.findMany.mockResolvedValueOnce([queued]).mockResolvedValueOnce([queued]);
      prisma.project.findMany.mockResolvedValueOnce([project]);
      prisma.instance.findMany.mockResolvedValueOnce([project.instance]);
      prisma.instance.findUnique.mockResolvedValueOnce(project.instance);

      await tickQueue();

      expect(job()).toMatchObject(codexLaunch);
      expect(startedWith()).toMatchObject({ model: codexModel });
    });

    it('a queued Fireworks ask follows the source box\'s default when the chat\'s own list dropped its pick', async () => {
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
      const { fireworksModelsForBox } = await import('./fireworksFlag');
      // The parent chat saved kimi, but its own box now lists only fast: the parent's turn runs on fast
      // (agentRuntime.launchChoice), so its ask inherits fast even though the target still offers kimi.
      vi.mocked(fireworksModelsForBox).mockResolvedValue({ models: [{ id: fast, label: fast, context: 1048576 }], defaultModel: fast, fastModel: fast });
      rows({ provider: 'claude-chat', backend: 'fireworks', model: kimi }, { provider: 'claude', backend: null, model: 'opus' });
      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));
      expect(submitted).toMatchObject({ status: 202, body: { queued: true, modelNote: expect.stringContaining(`fireworks:${fast}`) } });
      vi.mocked(fireworksModelsForBox).mockResolvedValue({ models: [kimi, fast].map(id => ({ id, label: id, context: 262144 })), defaultModel: kimi, fastModel: fast });
      const thread = await prisma.agentThread.create.mock.results[0].value;
      const queued = { ...(await prisma.agentMessage.create.mock.results[0].value), status: 'submitted',
        createdAt: new Date(), thread: { ...thread, prs: [], project }, sender: ada };
      prisma.agentMessage.findUnique.mockResolvedValue(queued);
      prisma.agentMessage.findMany.mockResolvedValueOnce([queued]).mockResolvedValueOnce([queued]);
      prisma.project.findMany.mockResolvedValueOnce([project]);
      prisma.instance.findMany.mockResolvedValueOnce([project.instance]);
      prisma.instance.findUnique.mockResolvedValueOnce(project.instance);
      caps([...CHAT_CAPS, 'fireworks-v1']);
      flagsOn();

      await tickQueue();

      expect(job()).toMatchObject({ backend: 'fireworks', model: fast });
      expect(startedWith()).toMatchObject({ model: `fireworks:${fast}` });
      expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: 'fireworks', model: fast } });
    });

    it('an inherited Fireworks model the target cannot run falls back, says why, and does not pin the default', async () => {
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
      const { fireworksModelsForBox } = await import('./fireworksFlag');
      vi.mocked(fireworksModelsForBox).mockResolvedValue({ models: [{ id: kimi, label: kimi, context: 262144 }], defaultModel: kimi, fastModel: kimi });
      // The asking chat is on Codex; the ask thread's chat is on the Fireworks default (no model stored).
      rows({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' }, { provider: 'claude-chat', backend: 'fireworks', model: null });
      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));
      expect(submitted).toMatchObject({ status: 202, body: { queued: true, modelNote: expect.stringContaining('codex:gpt-6.2-sol') } });
      const thread = await prisma.agentThread.create.mock.results[0].value;
      const queued = { ...(await prisma.agentMessage.create.mock.results[0].value), status: 'submitted',
        createdAt: new Date(), thread: { ...thread, prs: [], project }, sender: ada };
      prisma.agentMessage.findUnique.mockResolvedValue(queued);
      // Codex is off for the target: the inheriting ask runs on the thread's stored choice, the Fireworks default.
      flagsOn(['chat-codex-enabled']);
      caps([...CHAT_CAPS, 'fireworks-v1']);
      prisma.agentMessage.findMany.mockResolvedValueOnce([queued]).mockResolvedValueOnce([queued]);
      prisma.project.findMany.mockResolvedValueOnce([project]);
      prisma.instance.findMany.mockResolvedValueOnce([project.instance]);
      prisma.instance.findUnique.mockResolvedValueOnce(project.instance);

      await tickQueue();

      expect(job()).toMatchObject({ backend: 'fireworks', model: kimi });
      const recorded = prisma.agentMessage.updateMany.mock.calls.map(([write]) => write.data)
        .find(data => data.modelInheritancePending === false);
      expect(recorded).toMatchObject({
        model: `fireworks:${kimi}`, modelFallback: true,
        modelIgnored: expect.stringContaining('did not start on the asking chat\'s model (codex:gpt-6.2-sol)'),
      });
      // A restart after the box took the run and before the working write: adoption must not pin the resolved
      // default, or later turns on the thread stop following fireworks-models' default.
      prisma.workflow.update.mockClear();
      prisma.agentThread.findUnique.mockResolvedValueOnce({ chatWorkstreamId: 'ws-ask' });
      const claimed = { ...queued, createdAt: new Date(0), queuedPrompt: null, queuedUntil: new Date(0) };
      prisma.agentMessage.findUnique.mockResolvedValueOnce({ ...claimed, ...recorded });
      vi.mocked(sendToInstanceAgent).mockImplementationOnce(async () => ({ running: true, known: true, mode: 'chat', live: true }) as never);
      const recovered = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));
      expect(recovered).toMatchObject({ status: 202, body: { replayed: true, status: 'working' } });
      expect(prisma.workflow.update).not.toHaveBeenCalled();
    });

    it.each([
      ['the target box is headless', ['ask-v1', 'ask-cancel-v1'], []],
      ['model choice is off', null, ['ask-model-choice-enabled']],
      ['its agent predates --model', ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1'], []],
    ] as const)('an inherited Codex model dropped at its start because %s falls back to the box default, says why, and pins nothing', async (_why, dispatchCaps, flagsOff) => {
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      rows(codexParent, { provider: 'claude', backend: null, model: 'opus' });
      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));
      expect(submitted).toMatchObject({ status: 202, body: { queued: true } });
      const thread = await prisma.agentThread.create.mock.results[0].value;
      const queued = { ...(await prisma.agentMessage.create.mock.results[0].value), status: 'submitted',
        createdAt: new Date(), thread: { ...thread, prs: [], project }, sender: ada };
      prisma.agentMessage.findUnique.mockResolvedValue(queued);
      prisma.agentMessage.findMany.mockResolvedValueOnce([queued]).mockResolvedValueOnce([queued]);
      prisma.project.findMany.mockResolvedValueOnce([project]);
      prisma.instance.findMany.mockResolvedValueOnce([project.instance]);
      prisma.instance.findUnique.mockResolvedValueOnce(project.instance);
      caps(dispatchCaps ?? CODEX_CAPS);
      flagsOn(flagsOff);

      await tickQueue();

      // It runs on the box's default, not Codex.
      expect(job()).not.toHaveProperty('engine');
      expect(job()).not.toHaveProperty('model');
      const recorded = prisma.agentMessage.updateMany.mock.calls.map(([write]) => write.data)
        .find(data => data.modelInheritancePending === false);
      expect(recorded).toMatchObject({
        model: null, modelInheritancePending: false, modelFallback: true,
        modelIgnored: expect.stringContaining("did not start on the asking chat's model (codex:gpt-6.2-sol)"),
      });
      expect(startedWith()).toMatchObject({
        model: null, modelFallback: true, modelIgnored: expect.stringContaining('codex:gpt-6.2-sol'),
      });
      // A dropped preference is not kept on the thread's chat: later turns keep the choice it had.
      expect(prisma.workflow.update).not.toHaveBeenCalled();
    });

    it('a queued Fireworks ask with --effort fails at its start instead of running without it, even on an agent without ask-effort-v1', async () => {
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      // The connected submission path refuses a Fireworks effort before it reads the agent's capabilities, so a
      // queued one does too: its start must not quietly run on Fireworks without the effort asked for.
      caps([...CHAT_CAPS, 'fireworks-v1']);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
      const { fireworksModelsForBox } = await import('./fireworksFlag');
      vi.mocked(fireworksModelsForBox).mockResolvedValue({ models: [{ id: kimi, label: kimi, context: 262144 }], defaultModel: kimi, fastModel: kimi });
      rows({ provider: 'claude-chat', backend: 'fireworks', model: null }, { provider: 'claude', backend: null, model: 'opus' });
      // Submission defers the model, so the --effort is not checked there; its start resolves Fireworks, which
      // takes none, and must refuse as a submission would rather than drop it.
      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001', effort: 'high' }));
      expect(submitted).toMatchObject({ status: 202, body: { queued: true } });
      const thread = await prisma.agentThread.create.mock.results[0].value;
      const queued = { ...(await prisma.agentMessage.create.mock.results[0].value), status: 'submitted',
        createdAt: new Date(), thread: { ...thread, prs: [], project }, sender: ada };
      prisma.agentMessage.findUnique.mockResolvedValue(queued);
      prisma.agentMessage.findMany.mockResolvedValueOnce([queued]).mockResolvedValueOnce([queued]);
      prisma.project.findMany.mockResolvedValueOnce([project]);
      prisma.instance.findMany.mockResolvedValueOnce([project.instance]);
      prisma.instance.findUnique.mockResolvedValueOnce(project.instance);
      caps([...CHAT_CAPS, 'fireworks-v1']);
      flagsOn();

      await tickQueue();

      expect(askRunCalls()).toHaveLength(0);
      expect(prisma.agentMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: 'failed', error: 'kimi-k3 on Fireworks takes no effort; leave --effort out' }),
      }));
    });

    /** Queue a new-box ask from a Fireworks asking chat for a project on Opus, and return the queued row. */
    async function queueFireworksAsk(project: ReturnType<typeof projectRow>) {
      setup(project);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
      const { fireworksModelsForBox } = await import('./fireworksFlag');
      vi.mocked(fireworksModelsForBox).mockResolvedValue({ models: [{ id: kimi, label: kimi, context: 262144 }], defaultModel: kimi, fastModel: kimi });
      rows({ provider: 'claude-chat', backend: 'fireworks', model: null }, { provider: 'claude', backend: null, model: 'opus' });
      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));
      expect(submitted).toMatchObject({ status: 202, body: { queued: true, modelNote: expect.stringContaining(`fireworks:${kimi}`) } });
      expect(submitted.body).not.toHaveProperty('model');
      const thread = await prisma.agentThread.create.mock.results[0].value;
      const queued = { ...(await prisma.agentMessage.create.mock.results[0].value), status: 'submitted',
        createdAt: new Date(), thread: { ...thread, prs: [], project }, sender: ada };
      prisma.agentMessage.findUnique.mockResolvedValue(queued);
      prisma.agentMessage.findMany.mockResolvedValueOnce([queued]).mockResolvedValueOnce([queued]);
      prisma.project.findMany.mockResolvedValueOnce([project]);
      prisma.instance.findMany.mockResolvedValueOnce([project.instance]);
      prisma.instance.findUnique.mockResolvedValueOnce(project.instance);
      return queued;
    }
    const recordedFallback = () => prisma.agentMessage.updateMany.mock.calls.map(([write]) => write.data)
      .find(data => data.modelInheritancePending === false);

    it("a configured ask-default-model Claude tier neither displaces a queued inherited Fireworks model nor is read for it", async () => {
      // termag's default for asks is a Claude tier; the asking chat is on Fireworks, so its ask keeps that model.
      vi.mocked(stringVariation).mockImplementation(async (key: string, _user: unknown, fallback: string) =>
        key === 'ask-default-model' ? 'sonnet' : fallback);
      const project = projectRow({ boxFor: 'ask' });
      const queued = await queueFireworksAsk(project);
      caps([...CHAT_CAPS, 'fireworks-v1']);
      flagsOn();

      await tickQueue();

      // The default is not even read: a Fireworks asking chat keeps its own model, as without one.
      expect(vi.mocked(stringVariation).mock.calls.filter(c => c[0] === 'ask-default-model')).toHaveLength(0);
      expect(job()).toMatchObject({ backend: 'fireworks', model: kimi });
      expect(startedWith()).toMatchObject({ model: `fireworks:${kimi}` });
      expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: 'fireworks', model: kimi } });
      expect(queued).toMatchObject({ model: `fireworks:${kimi}`, modelInheritancePending: true });
    });

    it('a configured ask-default-model does not become the fallback when a queued preference cannot run', async () => {
      vi.mocked(stringVariation).mockImplementation(async (key: string, _user: unknown, fallback: string) =>
        key === 'ask-default-model' ? 'sonnet' : fallback);
      const project = projectRow({ boxFor: 'ask' });
      await queueFireworksAsk(project);
      // Fireworks is off at its start: the inherited preference falls back to the thread chat's model, the project's
      // Opus, not to termag's default for asks (Sonnet), which only ever governs a new thread's start.
      caps([...CHAT_CAPS, 'fireworks-v1']);
      flagsOn(['ask-fireworks-enabled']);

      await tickQueue();

      expect(job()).toMatchObject({ model: 'opus' });
      expect(job()).not.toHaveProperty('backend');
      const recorded = recordedFallback();
      expect(recorded).toMatchObject({
        model: 'opus', modelInheritancePending: false, modelFallback: true,
        modelIgnored: expect.stringContaining(`did not start on the asking chat's model (fireworks:${kimi})`),
      });
      expect(recorded?.modelIgnored).toContain('asks on Fireworks are not on');
      expect(recorded?.modelIgnored).toContain('it ran on opus');
      // The reason names the refused preference once and never claims the thread runs on it.
      expect(recorded?.modelIgnored?.split(`fireworks:${kimi}`)).toHaveLength(2);
      expect(recorded?.modelIgnored).not.toContain('this thread runs on');
    });

    it("a queued Fireworks ask falls back to the project's model when the target requires the asker's own key and they have none", async () => {
      // The gateway would refuse the asker's Fireworks calls from the target (fireworks-own-key-required-enabled on,
      // readFireworksKey has no key): the inherited preference must fall back, as a new thread's would (runnableAskModel).
      vi.mocked(boolVariation).mockImplementation(async () => true);
      const project = projectRow({ boxFor: 'ask' });
      await queueFireworksAsk(project);
      caps([...CHAT_CAPS, 'fireworks-v1']);

      await tickQueue();

      expect(askRunCalls()).toHaveLength(1);
      expect(job()).toMatchObject({ model: 'opus' });
      expect(job()).not.toHaveProperty('backend');
      const recorded = recordedFallback();
      expect(recorded).toMatchObject({
        model: 'opus', modelInheritancePending: false, modelFallback: true,
        modelIgnored: expect.stringContaining(`did not start on the asking chat's model (fireworks:${kimi})`),
      });
      expect(recorded?.modelIgnored).toContain('Add your Fireworks API key');
      expect(recorded?.modelIgnored).toContain('it ran on opus');
      // The reason names the refused preference once and never claims the thread runs on it.
      expect(recorded?.modelIgnored?.split(`fireworks:${kimi}`)).toHaveLength(2);
      expect(recorded?.modelIgnored).not.toContain('this thread runs on');
    });

    it("a queued Fireworks ask keeps the asking chat's model when that box's list cannot be read", async () => {
      // The read itself fails at submission (a db or box lookup error; an LD evaluation error is swallowed to null by
      // jsonVariation and lands in the null case below): a concrete saved model is held as a deferred one for the
      // target to check at its start, not dropped for the ask's default.
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
      const { fireworksModelsForBox } = await import('./fireworksFlag');
      vi.mocked(fireworksModelsForBox).mockRejectedValueOnce(new Error('box lookup failed'));
      rows({ provider: 'claude-chat', backend: 'fireworks', model: kimi }, { provider: 'claude', backend: null, model: 'opus' });

      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));

      expect(submitted).toMatchObject({ status: 202, body: { queued: true,
        modelNote: expect.stringContaining(`will check whether the target can run the asking chat's model (fireworks:${kimi})`) } });
      // An unreadable list is never reported as a box that offers no Fireworks models, and no default is read for it.
      expect(JSON.stringify(submitted.body)).not.toContain('lists no Fireworks models');
      expect(vi.mocked(stringVariation).mock.calls.filter(c => c[0] === 'ask-default-model')).toHaveLength(0);
      expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: `fireworks:${kimi}`, modelInheritancePending: true });
    });

    it("a queued Fireworks ask drops the asking chat's choice when its box offers no Fireworks models", async () => {
      // The read answered and has nothing for the parent box (the flag off or an empty list): the choice does not
      // carry, as it did before, and the 202 says why rather than deferring a model the parent box does not offer.
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
      const { fireworksModelsForBox } = await import('./fireworksFlag');
      vi.mocked(fireworksModelsForBox).mockResolvedValueOnce(null);
      rows({ provider: 'claude-chat', backend: 'fireworks', model: kimi }, { provider: 'claude', backend: null, model: 'opus' });

      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));

      expect(submitted).toMatchObject({ status: 202, body: { queued: true,
        modelNote: expect.stringContaining('lists no Fireworks models for you on the asking chat') } });
      expect(prisma.agentMessage.create.mock.calls[0][0].data).not.toHaveProperty('modelInheritancePending');
    });

    it("a queued Fireworks ask drops a bare fireworks choice when that box's list cannot be read", async () => {
      // A bare `fireworks` names no model id to hold: askTurnChoice would build no Fireworks choice for it at the
      // target, so deferring it would start the queued ask on the default with no say at all. It drops with the rest.
      const project = projectRow({ boxFor: 'ask' });
      setup(project);
      vi.mocked(instanceAgentSettled).mockReturnValueOnce(false);
      prisma.agentMessage.findMany.mockResolvedValue([]);
      prisma.project.findMany.mockResolvedValue([]);
      prisma.instance.findMany.mockResolvedValue([]);
      prisma.project.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p-chat' ? { ...project, id: 'p-chat', instanceId: 'parent-box' } : project);
      vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
      const { fireworksModelsForBox } = await import('./fireworksFlag');
      vi.mocked(fireworksModelsForBox).mockRejectedValueOnce(new Error('box lookup failed'));
      rows({ provider: 'claude-chat', backend: 'fireworks', model: null }, { provider: 'claude', backend: null, model: 'opus' });

      const submitted = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, newBox: true, messageId: 'msg0000000001' }));

      expect(submitted).toMatchObject({ status: 202, body: { queued: true,
        modelNote: expect.stringContaining('could not check the asking chat’s Fireworks models just now') } });
      // A failed read does not claim the parent box offers no Fireworks models.
      expect(JSON.stringify(submitted.body)).not.toContain('lists no Fireworks models');
      expect(prisma.agentMessage.create.mock.calls[0][0].data).not.toHaveProperty('modelInheritancePending');
    });
  });

  it("an older box (no ask-codex-v1) runs a Codex chat's ask as before, on the project's model, and the 202 says why", async () => {
    caps([...CHAT_CAPS, 'chat-codex-v2']);
    rows({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-astra' }, { provider: 'claude', backend: null, model: 'opus' });
    const r = await prismaCliAsk.ask(ada, null, req({ sender: fromChat }));
    expect(r).toMatchObject({ status: 202, body: { modelNote: expect.stringContaining('(codex:gpt-6.2-astra): devbox\'s agent cannot run an ask on Codex yet (it lacks ask-codex-v1)') } });
    expect(r.body).not.toHaveProperty('modelFrom');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).not.toHaveProperty('model');
    expect(job()).toMatchObject({ model: 'opus' });
    expect(job()).not.toHaveProperty('engine');
    // chat-codex-enabled off for the asker: the same.
    setup(projectRow()); caps(CODEX_CAPS); flagsOn(['chat-codex-enabled']);
    rows({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-astra' }, null);
    const off = await prismaCliAsk.ask(ada, null, req({ sender: fromChat }));
    expect(off.body).toMatchObject({ modelNote: expect.stringContaining('chat-codex-enabled') });
    expect(job()).not.toHaveProperty('engine');
  });

  it('an explicit codex:<model> the box can\'t run is refused with the reason, before a message is made', async () => {
    caps([...CHAT_CAPS, 'chat-codex-v2']);
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'codex:gpt-6.2-sol' }));
    expect(r).toMatchObject({ status: 409, body: { code: 'codex_unavailable', error: expect.stringContaining('lacks ask-codex-v1') } });
    expect(prisma.agentMessage.create).not.toHaveBeenCalled();
    setup(projectRow()); caps(CODEX_CAPS);
    expect(await prismaCliAsk.ask(ada, null, req({ model: 'codex:gpt-6-luna' }))).toMatchObject({ status: 409, body: { code: 'codex_unavailable', error: expect.stringContaining('is not one of') } });
  });

  it("bare codex (termag ask --model codex) runs on Codex's default GPT model, recorded as the model it resolved to", async () => {
    caps(CODEX_CAPS);
    rows(null, { provider: 'claude', backend: null, model: 'opus' });
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'codex' }));
    expect(r.status).toBe(202);
    expect(job()).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6.2-sol', codexGateway: 'https://gateway.example.test/openai/v1' });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: expect.objectContaining({ provider: 'codex-chat', backend: null }) });
  });

  it('an explicit codex:gpt-6.2-sol --effort high runs on the Codex runner at high, and the thread keeps both', async () => {
    caps([...CODEX_CAPS, 'ask-effort-v1']);
    rows(null, { provider: 'claude', backend: null, model: 'opus' });
    const r = await prismaCliAsk.ask(ada, null, req({ model: 'codex:gpt-6.2-sol', effort: 'high' }));
    expect(r).toMatchObject({ status: 202, body: { model: 'codex:gpt-6.2-sol', effort: 'high' } });
    expect(r.body).not.toHaveProperty('effortIgnored');
    expect(r.body).not.toHaveProperty('modelFrom');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: 'codex:gpt-6.2-sol', effort: 'high' });
    expect(job()).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6.2-sol', effort: 'high', codexGateway: 'https://gateway.example.test/openai/v1' });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' } });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { effort: 'high' } });
    expect(startedWith()).toMatchObject({ model: 'codex:gpt-6.2-sol', effort: 'high', effortIgnored: null });
  });

  it("a follow-up on a Codex thread runs on Codex; on a box that can't any more it is refused, never run on Claude; --model opus takes it back", async () => {
    caps(CODEX_CAPS);
    onThread({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' });
    await prismaCliAsk.ask(ada, null, follow());
    expect(job()).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6.2-sol' });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    setup(projectRow()); caps(CHAT_CAPS); onThread({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' });
    expect(await prismaCliAsk.ask(ada, null, follow())).toMatchObject({ status: 409, body: { code: 'codex_unavailable', error: expect.stringContaining('this thread runs on codex:gpt-6.2-sol') } });
    expect(askRunCalls()).toHaveLength(0);
    setup(projectRow()); caps(CHAT_CAPS); onThread({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' });
    await prismaCliAsk.ask(ada, null, follow({ model: 'opus' }));
    expect(job()).toMatchObject({ model: 'opus' });
    expect(job()).not.toHaveProperty('engine');
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { provider: 'claude-chat', backend: null, model: 'opus' } });
  });
});

describe("prismaCliAsk: termag's default for asks (ask-default-model) without --model, in place of a Claude tier", () => {
  const GLM = 'accounts/fireworks/models/glm-5p3-flash';
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const LISTED = { models: [{ id: GLM, label: 'GLM 5.3 Flash', context: 202752 }, { id: KIMI, label: 'Kimi K3', context: 262144 }], defaultModel: GLM, fastModel: GLM };
  const CHAT_CAPS = ['ask-v1', 'ask-cancel-v1', 'ask-chat-v1', 'ask-model-v1', 'ask-backend-v1', 'chat-backend-v1'];
  // A box whose agent falls back to Claude where Fireworks can't start (agent PR: chat/ask-backend-fallback-v1).
  const FW_CAPS = [...CHAT_CAPS, 'fireworks-v1', 'chat-backend-fallback-v1', 'ask-backend-fallback-v1'];
  const caps = (list: string[]) => vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: list, helloReceived: true, conn: { kind: 'owned-box' } } as never);
  const job = () => askRunCalls()[0][2] as Record<string, unknown>;
  const fromChat = { projectId: 'p-chat', workstream: 'main' };
  type Row = { provider: string; backend: string | null; model: string | null };
  /** The asking chat's agent row, the target project's main row, and the thread chat's row (ws-ask, seeded from main). */
  function rows(parent: Row | null, main: Row | null) {
    prisma.workflow.findFirst.mockImplementation((async (args: { where: { projectId?: string; workstream?: { name: string } } }) => {
      if (args.where.projectId === 'p-chat') return parent && { ...parent, workstream: { askThread: null }, project: { user: { claudeGatewayEnabled: false } } };
      if (args.where.workstream?.name === 'main') return main;
      return { id: 'wf-ask', effort: null, ...(main ?? { provider: 'claude-chat', backend: null, model: null }) };
    }) as never);
  }
  const defaultIs = (value: string) => vi.mocked(stringVariation).mockImplementation(async (key: string, _user: unknown, fallback: string) => key === 'ask-default-model' ? value : fallback);
  const defaultReads = () => vi.mocked(stringVariation).mock.calls.filter(c => c[0] === 'ask-default-model');
  const unpicked: Row = { provider: 'claude-chat', backend: null, model: null };

  beforeEach(async () => {
    setup(projectRow()); caps(FW_CAPS);
    vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'fireworks-own-key-required-enabled');
    vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example.test/fireworks');
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    vi.mocked(fireworksModelsForBox).mockResolvedValue(LISTED);
    prisma.instance.findUnique.mockResolvedValue({ id: 'box1', name: 'devbox', kind: 'ec2' } as never);
    defaultIs('fireworks');
    // The turn's resolution (services/inferenceDefault.ts): Fireworks on the owner's list where the box has what it needs.
    const { resolveDefaultInference, requiredCapabilities } = await import('./inferenceDefault');
    vi.mocked(resolveDefaultInference).mockImplementation(async i => (
      requiredCapabilities(i.surface).every(c => i.capabilities.includes(c)) ? { backend: 'fireworks', fireworks: LISTED, toolSearch: false } : { backend: null, reason: 'box-outdated' }));
  });
  afterEach(async () => {
    vi.unstubAllEnvs(); caps(['ask-v1', 'ask-cancel-v1']); prisma.workflow.findFirst.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ claudeGatewayEnabled: false } as never);
    vi.mocked(stringVariation).mockImplementation(async () => '');
    const { fireworksModelsForBox } = await import('./fireworksFlag');
    vi.mocked(fireworksModelsForBox).mockResolvedValue(null);
    const { resolveDefaultInference } = await import('./inferenceDefault');
    vi.mocked(resolveDefaultInference).mockReset().mockResolvedValue({ backend: null, reason: 'gateway-unconfigured' });
  });

  it('a standalone ask on a project with no model starts on it: recorded as the default, run on Fireworks with the fallback, kept as the thread\'s default, and the 202 says so', async () => {
    rows(null, { provider: 'claude', backend: null, model: null });
    const r = await prismaCliAsk.ask(ada, null, req());
    expect(r).toMatchObject({ status: 202, body: { model: `fireworks:${GLM}`, modelFrom: 'default' } });
    expect(r.body).not.toHaveProperty('modelNote');
    expect(r.body).not.toHaveProperty('modelIgnored');
    expect(prisma.agentMessage.create.mock.calls[0][0].data).toMatchObject({ model: `fireworks:${GLM}`, modelDefaulted: true });
    expect(job()).toMatchObject({ model: GLM, backend: 'fireworks', backendFallback: { model: null }, chat: { workstreamId: 'ws-ask' } });
    // Soft: no explicit pick on the thread's chat, only what its default resolved to (Workflow.defaultBackend).
    expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf-ask' }), data: { backend: null, model: null, defaultBackend: 'fireworks' } });
    const { resolveDefaultInference } = await import('./inferenceDefault');
    expect(vi.mocked(resolveDefaultInference).mock.calls[0][0]).toMatchObject({ surface: 'ask', provider: 'claude-chat', instanceId: 'box1', sticky: null, resume: false });
    // Read for the asker and the target box.
    expect(defaultReads()[0][3]).toMatchObject({ id: 'box1', name: 'devbox' });
  });

  it('a no --model follow-up on a Fireworks-defaulted thread that falls back says why in its 202, as a note', async () => {
    prisma.agentThread.findUnique.mockResolvedValue({
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hopCount: 1, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null,
    });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', provider: 'claude-chat', backend: null, model: null, defaultBackend: 'fireworks', effort: null } as never);
    const { resolveDefaultInference } = await import('./inferenceDefault');
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: null, reason: 'ask-flags-off' });
    const r = await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001' }));
    expect(r).toMatchObject({ status: 202, body: { modelNote: expect.stringContaining("this thread's default, Fireworks, did not run on Fireworks on devbox: asks on Fireworks are not on for you") } });
    expect(r.body).not.toHaveProperty('model');
    expect(r.body).not.toHaveProperty('modelIgnored');
  });

  describe('kept soft (services/askDefault.ts): a start that cannot run Fireworks runs on Claude, never refused', () => {
    const project = { userId: 'u-ada', instance: { name: 'devbox', kind: 'ec2' } };
    const turn = async (message: { model: string | null; modelDefaulted?: boolean; effort?: string }, chat: { workstreamId: string } | null, list = FW_CAPS) => {
      const { askTurnModel } = await import('./askService');
      return askTurnModel({ message, sender: ada, project, instanceId: 'box1', thread: { chatWorkstreamId: 'ws-ask' } }, chat, list);
    };
    const threadRow = (row: Partial<{ backend: string | null; model: string | null; defaultBackend: string | null }>) =>
      prisma.workflow.findFirst.mockResolvedValue({ id: 'wf-ask', provider: 'claude-chat', backend: null, model: null, defaultBackend: null, effort: null, ...row } as never);
    const resolver = async () => vi.mocked((await import('./inferenceDefault')).resolveDefaultInference);

    it('a queued start after the kill switch runs on the box\'s default Claude model, says why, and keeps the thread on Claude', async () => {
      threadRow({});
      (await resolver()).mockResolvedValue({ backend: null, reason: 'ask-flags-off' });
      const t = await turn({ model: `fireworks:${GLM}`, modelDefaulted: true }, { workstreamId: 'ws-ask' });
      expect(t.refused).toBeUndefined();
      expect(t).toMatchObject({ tier: `fireworks:${GLM}`, launch: null, backend: null, defaulted: true });
      expect(t.ignored).toMatch(/did not run on Fireworks on devbox: asks on Fireworks are not on for you.*; this turn ran on devbox's default Claude model/);
      await t.save();
      expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf-ask' }), data: { backend: null, model: null, defaultBackend: 'claude' } });
    });

    it('the same Fireworks model asked for with --model is still refused, as before', async () => {
      threadRow({});
      vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'ask-fireworks-enabled' && key !== 'fireworks-own-key-required-enabled');
      const t = await turn({ model: `fireworks:${GLM}` }, { workstreamId: 'ws-ask' });
      expect(t.refused).toContain('ask-fireworks-enabled');
      expect(await resolver()).not.toHaveBeenCalled();
    });

    it('headless, or the model choice off, or an older agent: Claude with a note, the resolver never asked', async () => {
      threadRow({});
      const headless = await turn({ model: `fireworks:${GLM}`, modelDefaulted: true }, null);
      expect(headless).toMatchObject({ launch: null, backend: null, ignored: expect.stringContaining('headless') });
      expect(headless.refused).toBeUndefined();
      const old = await turn({ model: `fireworks:${GLM}`, modelDefaulted: true }, { workstreamId: 'ws-ask' }, FW_CAPS.filter(c => c !== 'ask-model-v1'));
      expect(old).toMatchObject({ launch: null, backend: null, ignored: expect.stringContaining('predates --model') });
      expect(await resolver()).not.toHaveBeenCalled();
    });

    it('a box without the fallback capabilities runs the default on Claude (box-outdated), with the note', async () => {
      threadRow({});
      const t = await turn({ model: `fireworks:${GLM}`, modelDefaulted: true }, { workstreamId: 'ws-ask' }, FW_CAPS.filter(c => c !== 'ask-backend-fallback-v1'));
      expect(t).toMatchObject({ launch: null, backend: null, ignored: expect.stringContaining("can't fall back to Claude") });
    });

    it('a follow-up on a thread whose default resolved to Fireworks resolves again, sticky, on the model the flag names now', async () => {
      threadRow({ defaultBackend: 'fireworks' });
      defaultIs(`fireworks:${KIMI}`);
      const t = await turn({ model: null }, { workstreamId: 'ws-ask' });
      expect(t).toMatchObject({ tier: `fireworks:${KIMI}`, launch: KIMI, backend: { backend: 'fireworks', fastModel: GLM, backendFallback: { model: null } }, ignored: null, defaulted: true });
      expect((await resolver()).mock.calls[0][0]).toMatchObject({ surface: 'ask', sticky: 'fireworks', resume: true });
      await t.save();
      // Already the thread's default: nothing to write.
      expect(prisma.workflow.update).not.toHaveBeenCalled();
    });

    it('a follow-up after the kill switch runs on Claude, never a 409, and the thread stays there', async () => {
      threadRow({ defaultBackend: 'fireworks' });
      (await resolver()).mockResolvedValue({ backend: null, reason: 'no-models' });
      const t = await turn({ model: null }, { workstreamId: 'ws-ask' });
      expect(t).toMatchObject({ tier: null, launch: null, backend: null, ignored: expect.stringContaining("this thread's default, Fireworks, did not run") });
      expect(t.refused).toBeUndefined();
      await t.save();
      expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf-ask' }), data: { backend: null, model: null, defaultBackend: 'claude' } });
      // From then on: the box's default, without resolving again.
      threadRow({ defaultBackend: 'claude' });
      (await resolver()).mockClear();
      expect(await turn({ model: null }, { workstreamId: 'ws-ask' })).toMatchObject({ tier: null, launch: null, backend: null, ignored: null });
      expect(await resolver()).not.toHaveBeenCalled();
    });

    it('a follow-up with an --effort Fireworks takes none of runs on Claude at it, and says why, as a new thread skips the default for one', async () => {
      threadRow({ defaultBackend: 'fireworks' });
      const withEffort = [...FW_CAPS, 'ask-effort-v1'];
      const t = await turn({ model: null, effort: 'high' }, { workstreamId: 'ws-ask' }, withEffort);
      expect(t).toMatchObject({ tier: null, launch: null, backend: null, defaulted: true, ignored: expect.stringContaining("this message asks for an --effort, which Fireworks models don't take; this turn ran on devbox's default Claude model") });
      expect(t.refused).toBeUndefined();
      expect(await resolver()).not.toHaveBeenCalled();
      // The effort then applies: the box's default Claude model takes it.
      const { askTurnEffort } = await import('./askService');
      const e = await askTurnEffort({ message: { model: null, effort: 'high' }, sender: ada, project, instanceId: 'box1' }, { workstreamId: 'ws-ask' }, withEffort, t);
      expect(e).toMatchObject({ effort: 'high', ignored: null });
      await t.save();
      expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf-ask' }), data: { backend: null, model: null, defaultBackend: 'claude' } });
      // `default`, an agent that takes no effort, or the effort choice off: the effort doesn't apply, so Fireworks it is.
      for (const [effort, list, off] of [['default', withEffort, false], ['high', FW_CAPS, false], ['high', withEffort, true]] as const) {
        vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'fireworks-own-key-required-enabled' && !(off && key === 'effort-choice-enabled'));
        expect(await turn({ model: null, effort }, { workstreamId: 'ws-ask' }, [...list])).toMatchObject({ tier: `fireworks:${GLM}`, launch: GLM, ignored: null, defaulted: true });
      }
    });

    it('a follow-up on a Fireworks-defaulted thread that runs headless, with the model choice off or on an older agent says why, and moves the thread to Claude', async () => {
      threadRow({ defaultBackend: 'fireworks' });
      const headless = await turn({ model: null }, null);
      expect(headless).toMatchObject({ tier: null, launch: null, backend: null, defaulted: true, ignored: expect.stringContaining("this thread's default, Fireworks, did not run on Fireworks on devbox: the run is headless") });
      expect(headless.refused).toBeUndefined();
      await headless.save();
      expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf-ask' }), data: { backend: null, model: null, defaultBackend: 'claude' } });
      prisma.workflow.update.mockClear();
      threadRow({ defaultBackend: 'fireworks' });
      const old = await turn({ model: null }, { workstreamId: 'ws-ask' }, FW_CAPS.filter(c => c !== 'ask-model-v1'));
      expect(old).toMatchObject({ tier: null, launch: null, backend: null, defaulted: true, ignored: expect.stringContaining('predates --model') });
      await old.save();
      expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'wf-ask' }), data: { backend: null, model: null, defaultBackend: 'claude' } });
      vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'ask-model-choice-enabled');
      const off = await turn({ model: null }, { workstreamId: 'ws-ask' });
      expect(off).toMatchObject({ tier: null, launch: null, backend: null, defaulted: true, ignored: expect.stringContaining('ask-model-choice-enabled') });
      expect(await resolver()).not.toHaveBeenCalled();
    });

    it('a thread with no default (every thread before this) is untouched: no resolution, the box\'s default', async () => {
      threadRow({});
      const t = await turn({ model: null }, { workstreamId: 'ws-ask' });
      expect(t).toEqual(expect.objectContaining({ tier: null, launch: null, backend: null, ignored: null }));
      expect(t).not.toHaveProperty('defaulted');
      expect(await resolver()).not.toHaveBeenCalled();
    });

    it('a --model on a defaulted thread makes it explicit, clearing its default', async () => {
      threadRow({ defaultBackend: 'fireworks' });
      const t = await turn({ model: 'opus' }, { workstreamId: 'ws-ask' });
      expect(t).toMatchObject({ tier: 'opus' });
      await t.save();
      expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf-ask' }, data: { backend: null, model: 'opus', defaultBackend: null } });
    });

    it('an ask whose start falls back says so in its 202, and its message records the default and why', async () => {
      rows(null, { provider: 'claude', backend: null, model: null });
      (await resolver()).mockResolvedValue({ backend: null, reason: 'own-key-missing' });
      const r = await prismaCliAsk.ask(ada, null, req());
      // Only the note: the CLI would otherwise say the thread runs on the default, and that a --model nobody gave was ignored.
      expect(r).toMatchObject({ status: 202, body: { modelNote: expect.stringMatching(/did not run on Fireworks on devbox: Fireworks needs your own key.*; this turn ran on devbox's default Claude model/) } });
      for (const key of ['model', 'modelFrom', 'modelIgnored']) expect(r.body).not.toHaveProperty(key);
      expect(job()).not.toHaveProperty('backend');
      expect(job()).not.toHaveProperty('model');
      const working = prisma.agentMessage.updateMany.mock.calls.map(c => c[0].data as Record<string, unknown>).find(d => d.status === 'working');
      expect(working).toMatchObject({ model: `fireworks:${GLM}`, modelIgnored: expect.stringContaining('did not run on Fireworks'), modelDefaulted: true });
    });
  });

  it("takes the place of a chat's unpicked Sonnet", async () => {
    rows(unpicked, null);
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: `fireworks:${GLM}`, modelFrom: 'default' } });
    expect(job()).toMatchObject({ model: GLM, backend: 'fireworks' });
  });

  it("serves a Claude tier too, so it can hold people on Claude or move them back", async () => {
    defaultIs('opus');
    rows(unpicked, null);
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: 'opus', modelFrom: 'default' } });
    expect(job()).toMatchObject({ model: 'opus' });
    expect(job()).not.toHaveProperty('backend');
  });

  it("never beats --model, a Fireworks or Codex model on the asking chat, or a Fireworks model on the project", async () => {
    rows(unpicked, null);
    const explicit = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, model: 'opus' }));
    expect(explicit.body).toMatchObject({ model: 'opus' });
    expect(explicit.body).not.toHaveProperty('modelFrom');
    expect(defaultReads()).toHaveLength(0);

    // A chat on Fireworks keeps its own model, and the flag is not read.
    setup(projectRow()); caps(FW_CAPS); rows({ provider: 'claude-chat', backend: 'fireworks', model: KIMI }, null);
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: `fireworks:${KIMI}`, modelFrom: 'chat' } });
    expect(defaultReads()).toHaveLength(0);
    expect(job()).toMatchObject({ model: KIMI, backend: 'fireworks' });

    // A project on Fireworks keeps its own model too.
    setup(projectRow()); caps(FW_CAPS); rows(null, { provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    const project = await prismaCliAsk.ask(ada, null, req());
    expect(project.body).not.toHaveProperty('modelFrom');
    expect(job()).toMatchObject({ model: KIMI, backend: 'fireworks' });

    // A chat on Codex keeps its GPT model, and the flag is not read.
    for (const [k, v] of Object.entries({ CODEX_BEDROCK_MODELS: 'gpt-6.2-astra=us.openai.gpt-6.2-astra', CODEX_GATEWAY_URL: 'https://gateway.example.test/openai/v1' })) vi.stubEnv(k, v);
    vi.mocked(stringVariation).mockClear();
    setup(projectRow()); caps([...FW_CAPS, 'chat-codex-v2', 'ask-codex-v1']); rows({ provider: 'codex-chat', backend: null, model: 'gpt-6.2-astra' }, null);
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: 'codex:gpt-6.2-astra', modelFrom: 'chat' } });
    expect(defaultReads()).toHaveLength(0);
  });

  it("a project on Fireworks beats a Claude tier on the asking chat too, as the default would; on a box that can't run it, the chat's model as before", async () => {
    rows(unpicked, { provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    const r = await prismaCliAsk.ask(ada, null, req({ sender: fromChat }));
    expect(r).toMatchObject({ status: 202 });
    expect(r.body).not.toHaveProperty('modelFrom');
    expect(job()).toMatchObject({ model: KIMI, backend: 'fireworks' });

    // No fireworks-v1: never a refusal the default's flag caused; the chat's Sonnet, as with no default.
    setup(projectRow()); caps(CHAT_CAPS); rows(unpicked, { provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: 'sonnet', modelFrom: 'chat' } });
    expect(job()).not.toHaveProperty('backend');

    // An --effort the project's Fireworks model takes none of: the chat's Claude tier takes it, never a 400.
    setup(projectRow()); caps([...FW_CAPS, 'ask-effort-v1']); rows(unpicked, { provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    const effort = await prismaCliAsk.ask(ada, null, req({ sender: fromChat, effort: 'high' }));
    expect(effort).toMatchObject({ status: 202, body: { model: 'sonnet', modelFrom: 'chat' } });
    expect(job()).toMatchObject({ model: 'sonnet', effort: 'high' });

    // A default that is no model changes nothing but its note: the chat's model first, as with none.
    defaultIs('not a model!'); setup(projectRow()); caps(FW_CAPS); rows(unpicked, { provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({
      status: 202, body: { model: 'sonnet', modelFrom: 'chat', modelNote: expect.stringContaining('is not a model an ask takes') },
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ask-default-model serves "not a model!"'));
    warn.mockRestore();

    // With no default, as on main: the chat's model first.
    defaultIs(''); setup(projectRow()); caps(FW_CAPS); rows(unpicked, { provider: 'claude-chat', backend: 'fireworks', model: KIMI });
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: 'sonnet', modelFrom: 'chat' } });
  });

  it("a Codex project's GPT model is never an ask's (it starts on the box's default), so the default takes its place", async () => {
    rows(null, { provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' });
    expect(await prismaCliAsk.ask(ada, null, req())).toMatchObject({ status: 202, body: { model: `fireworks:${GLM}`, modelFrom: 'default' } });
    expect(job()).toMatchObject({ model: GLM, backend: 'fireworks' });
  });

  it("takes the place of a Claude tier on the asking chat or the project, picked or the UI's own: where they run, not a choice for their asks", async () => {
    rows({ provider: 'claude-chat', backend: null, model: 'haiku' }, null);
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: `fireworks:${GLM}`, modelFrom: 'default' } });
    setup(projectRow()); caps(FW_CAPS); rows(null, { provider: 'claude', backend: null, model: 'opus' });
    expect(await prismaCliAsk.ask(ada, null, req())).toMatchObject({ status: 202, body: { model: `fireworks:${GLM}`, modelFrom: 'default' } });
    expect(job()).toMatchObject({ model: GLM, backend: 'fireworks' });
  });

  it("an asking chat on an engine an ask can't run: the default applies, and the note says why the chat's model was not used", async () => {
    rows({ provider: 'cursor-chat', backend: null, model: null }, null);
    const r = await prismaCliAsk.ask(ada, null, req({ sender: fromChat }));
    expect(r).toMatchObject({ status: 202, body: { model: `fireworks:${GLM}`, modelFrom: 'default' } });
    expect(r.body).toMatchObject({ modelNote: expect.stringMatching(/does not start on the asking chat's model: the asking chat runs on .*; it starts on termag's default for your asks \(fireworks:/) });
  });

  it("a Fireworks default the gateway would refuse (a key it requires, none stored) is not applied, and the 202 says why", async () => {
    // The key rule is read as the gateway reads it (routes/fireworksAuthz.ts): the owner's own row, no request surface.
    const owner = { id: 'u-ada', googleEmail: 'ada@example.com', displayName: 'Ada', unixUsername: 'ada', defaultAgentProvider: 'pi', earlyAccess: [], earlyAccessOff: [] };
    prisma.user.findUnique.mockResolvedValue(owner as never);
    const keyRead: unknown[] = [];
    vi.mocked(boolVariation).mockImplementation(async (key: string, user: unknown) => {
      if (key === 'fireworks-own-key-required-enabled') keyRead.push({ user, surface: currentSurface() });
      return true;
    });
    rows(unpicked, null);
    const r = await withSurface('cli', () => prismaCliAsk.ask(ada, null, req({ sender: fromChat })));
    expect(r).toMatchObject({ status: 202, body: { model: 'sonnet', modelFrom: 'chat', modelNote: expect.stringContaining('Add your Fireworks API key in termag Settings') } });
    expect(job()).not.toHaveProperty('backend');
    expect(keyRead).toEqual([{ user: owner, surface: undefined }]);
  });

  it("a key check that can't read the owner's row still runs, for the asker's own context: never a failed ask", async () => {
    prisma.user.findUnique.mockRejectedValue(new Error('db down'));
    const keyRead: unknown[] = [];
    vi.mocked(boolVariation).mockImplementation(async (key: string, user: unknown) => {
      if (key === 'fireworks-own-key-required-enabled') keyRead.push(user);
      return key !== 'fireworks-own-key-required-enabled';
    });
    rows(unpicked, null);
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({ status: 202, body: { model: `fireworks:${GLM}`, modelFrom: 'default' } });
    expect(keyRead).toEqual([expect.objectContaining({ id: 'u-ada', defaultAgentProvider: '' })]);

    // A check that throws (a stored key record it can't read) keeps the default off Fireworks, with the note: the
    // ask starts as before. (The flag source itself never throws here: boolVariation answers its fallback, false, as
    // the gateway's own read does.)
    prisma.user.findUnique.mockResolvedValue({ claudeGatewayEnabled: false } as never);
    setup(projectRow()); caps(FW_CAPS); rows(unpicked, null);
    const { ownerKeyState } = await import('./fireworksKey');
    vi.mocked(ownerKeyState).mockImplementationOnce(() => { throw new Error('corrupt key record'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await prismaCliAsk.ask(ada, null, req({ sender: fromChat }))).toMatchObject({
      status: 202, body: { model: 'sonnet', modelFrom: 'chat', modelNote: expect.stringContaining('termag could not check your Fireworks key just now') },
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Fireworks key check for ada failed: corrupt key record'));
    warn.mockRestore();
  });

  it("one the box can't run is not applied: the ask starts as before (the chat's Sonnet) and the 202 says why", async () => {
    caps(CHAT_CAPS);
    rows(unpicked, null);
    const r = await prismaCliAsk.ask(ada, null, req({ sender: fromChat }));
    expect(r).toMatchObject({ status: 202, body: { model: 'sonnet', modelFrom: 'chat', modelNote: expect.stringContaining("termag's default for your asks (fireworks, flag ask-default-model)") } });
    expect(job()).toMatchObject({ model: 'sonnet' });
    expect(job()).not.toHaveProperty('backend');
  });

  it("a follow-up keeps the thread's model, and the default is not read", async () => {
    prisma.agentThread.findUnique.mockResolvedValue({
      id: 'thr0000000001', originUserId: 'u-ada', projectId: 'p1', workstream: 'main', instanceId: 'box1',
      hopCount: 1, chatWorkstreamId: 'ws-ask', claudeSessionId: null, baseSha: null,
    });
    prisma.agentThread.updateMany.mockResolvedValue({ count: 1 });
    prisma.workstream.findUnique.mockResolvedValue({ id: 'ws-ask', name: 'ask-thr0000000001' });
    prisma.agentMessage.findFirst.mockResolvedValue(null);
    rows(unpicked, { provider: 'claude-chat', backend: null, model: 'opus' });
    await prismaCliAsk.ask(ada, null, req({ threadId: 'thr0000000001', messageId: 'msgb00000001', sender: fromChat }));
    expect(defaultReads()).toHaveLength(0);
    expect(job()).toMatchObject({ model: 'opus' });
  });
});
