import { beforeEach, describe, expect, it, vi } from 'vitest';
// These tests pin a box pane's launch, not the checkout guard: the keys are kept as an unmarked checkout runs them.
import { unguardedSend } from '../services/fixtures/unguardedLaunch';

/**
 * A reconnect during the pane checkout's delivery wait used to type the bare
 * resume command, because reconstruction launches from the agent workflow
 * row. The launch then probed "running" and never typed the clone. The row is
 * now committed up front and the session gate keeps reconstruction off the
 * project until the clone is typed. These tests drive that reconnect through
 * the real runtime.
 */

type WorkflowRow = { id: string; type: string; provider: string; workstream: { name: string } };
type ProjectRow = {
  id: string; name: string; userId: string; instanceId: string | null;
  repoUrl: string | null; setupStatus: string; setupAttempt: number; kind?: string;
};
type Box = ReturnType<typeof box>;

const state = {
  workflows: [] as WorkflowRow[],
  project: null as ProjectRow | null,
  box: null as Box | null,
  deliveryReads: 0,
  foreground: '' as string,
  sent: [] as { type: string; payload: Record<string, unknown> }[],
  order: [] as string[],
};

const prisma = {
  instance: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
  },
  project: {
    findFirst: vi.fn(async (_args: { where: Record<string, unknown> }): Promise<unknown> => null),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(),
    delete: vi.fn(async () => ({})),
  },
  workstream: {
    upsert: vi.fn(async () => ({ id: 'ws1', name: 'main' })),
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
  workflow: {
    create: vi.fn(),
  },
  user: {
    findUnique: vi.fn(async () => ({ defaultAgentProvider: 'claude' })),
  },
  userCredential: {
    findUnique: vi.fn(async () => ({ provider: 'github' })),
  },
};

const sendForProject = vi.fn(async (_host: unknown, type: string, payload: Record<string, unknown> = {}) => {
  state.sent.push(unguardedSend({ type, payload }));
  if (type === 'tmux-send-keys') {
    const keys = String(payload.keys ?? '');
    // A bare resume is what reconstruction types. Once that is in the pane the
    // next probe reports the agent, and the clone is no longer typed.
    if (!keys.includes('git fetch')) state.foreground = 'claude';
  }
  if (type === 'tmux-foreground-cmd') return { cmd: state.foreground };
  return {};
});

vi.mock('../db', () => ({ prisma }));
// The viewer is offered Fireworks unless a test says otherwise (services/fireworksFlag.ts fireworksOfferedTo).
const offered = vi.hoisted(() => ({ value: { defaultModel: 'accounts/fireworks/models/kimi-k3', fastModel: 'accounts/fireworks/models/kimi-k3', models: [{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3', context: null }] } as unknown }));
vi.mock('../services/fireworksFlag', () => ({ fireworksOfferedTo: vi.fn(async () => offered.value) }));
const vercel = vi.hoisted(() => ({ enabled: false, model: 'deepseek/deepseek-v4-pro' }));
vi.mock('../services/featureFlags', async importOriginal => {
  const ld = await importOriginal<typeof import('../services/featureFlags')>();
  return { ...ld, boolVariation: vi.fn((key, ...args) => key === 'chat-codex-enabled' ? Promise.resolve(vercel.enabled) : ld.boolVariation(key, ...args)) };
});
vi.mock('../services/vercelGateway', async importOriginal => ({
  ...(await importOriginal<object>()),
  vercelOfferedTo: vi.fn(async () => vercel.enabled),
}));
vi.mock('../services/vercelCodex', async importOriginal => ({
  ...(await importOriginal<object>()),
  findVercelCodexModel: vi.fn(async (id: string) => id === vercel.model ? { id, label: 'DeepSeek V4 Pro' } : undefined),
}));
vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn(), requireAuthOrAgentToken: vi.fn() }));
vi.mock('../slack/channels', () => ({ createProjectChannel: vi.fn(async () => null) }));
vi.mock('../slack/lts', () => ({ setNotificationTarget: vi.fn() }));
vi.mock('../services/status', () => ({ deleteStatus: vi.fn(), setStatus: vi.fn(), notifyStatusChange: vi.fn() }));
// The project record is off unless a test turns it on.
const record = vi.hoisted(() => ({ on: false }));
vi.mock('../services/userProjects', async importOriginal => ({
  ...(await importOriginal<object>()),
  userProjectsEnabled: vi.fn(async () => record.on),
  checkRequestedUserProject: vi.fn(async (_u: string, id: string) => ({ ok: true, id })),
  attachCheckout: vi.fn(async (_u: string, _c: string, requested: string | null) => requested),
}));
vi.mock('../services/agentRegistry', () => ({
  isAgentConnected: vi.fn(() => true),
  isProjectAgentConnected: vi.fn(() => true),
  projectAgentCapabilities: vi.fn(() => []),
  instanceAgentTransport: vi.fn(() => ({ conn: {}, capabilities: [], agentCommit: null, helloReceived: true })),
  onBoxAgentHello: vi.fn(() => () => {}),
  onBoxAgentFrame: vi.fn(() => () => {}),
  sendForProject,
  sendToAgent: vi.fn(),
  sendToInstanceAgent: vi.fn(),
}));

const { createProjectFor } = await import('./projects');
const { reconstructInstanceSessions, setPaneLaunchSettleForTests } = await import('../services/agentRuntime');
// Launches here follow one another into the same pane; the post-launch settle would only add waits.
setPaneLaunchSettleForTests(0);

const user = {
  id: 'u1', unixUsername: 'alice', defaultAgentProvider: 'claude',
  role: 'admin', adminSource: 'grant', googleEmail: 'alice@example.com',
} as unknown as Express.User;

function box(kind: 'ec2' | 'external') {
  return {
    id: 'box1', userId: 'u1', kind, status: 'ready', hostHome: '/home/alice', name: 'alice-box',
  };
}

async function findProject(args: { where: Record<string, unknown> }) {
  const { where } = args;
  const p = state.project;
  if (!p || where.archived === true) return null;
  if (where.id !== undefined && where.id !== p.id) return null;
  if (where.name !== undefined && where.name !== p.name) return null;
  return {
    ...p,
    workflows: state.workflows,
    workstreams: [{ branch: 'HEAD' }],
    instance: state.box && { hostHome: state.box.hostHome, kind: state.box.kind, userId: state.box.userId },
    user: { unixUsername: 'alice', defaultAgentProvider: 'claude' },
  };
}

beforeEach(() => {
  vercel.enabled = false;
  record.on = false;
  state.workflows = [];
  state.project = null;
  state.box = null;
  state.deliveryReads = 0;
  state.foreground = '';
  state.sent = [];
  state.order = [];
  vi.clearAllMocks();

  prisma.instance.findFirst.mockImplementation(async () => state.box);
  prisma.project.findFirst.mockImplementation(findProject);
  prisma.project.updateMany.mockImplementation(async (args: { where: { setupStatus: string }; data: { setupStatus: string } }) => {
    if (!state.project || state.project.setupStatus !== args.where.setupStatus) return { count: 0 };
    state.project.setupStatus = args.data.setupStatus;
    return { count: 1 };
  });
  prisma.workstream.upsert.mockResolvedValue({ id: 'ws1', name: 'main' });
  prisma.user.findUnique.mockResolvedValue({ defaultAgentProvider: 'claude' });
  prisma.userCredential.findUnique.mockResolvedValue({ provider: 'github' });
  prisma.project.create.mockImplementation(async (args: { data: Omit<ProjectRow, 'id' | 'setupAttempt'> }) => {
    state.order.push('project');
    const { name, userId, instanceId, repoUrl, setupStatus, kind } = args.data;
    state.project = { id: 'p1', name, userId, instanceId, repoUrl, setupStatus, setupAttempt: 0, ...(kind ? { kind } : {}) };
    return state.project;
  });
  prisma.project.findUnique.mockImplementation(async (args: { select?: unknown }) => {
    if (args?.select) {
      return { name: state.project?.name ?? 'research', instanceId: state.project?.instanceId ?? null, user: { unixUsername: 'alice' } };
    }
    return { ...state.project, workflows: state.workflows, workstreams: [{ id: 'ws1', name: 'main' }] };
  });
  prisma.project.findUniqueOrThrow.mockImplementation(async () => ({
    ...state.project, workflows: state.workflows, workstreams: [{ id: 'ws1', name: 'main' }],
  }));
  prisma.project.findMany.mockImplementation(async () => (state.project ? [{
    ...state.project,
    workflows: state.workflows.map(w => ({ ...w, workstream: { name: 'main' } })),
    instance: { hostHome: '/home/alice' },
  }] : []));
  prisma.workflow.create.mockImplementation(async (args: { data: { provider: string } }) => {
    state.order.push('workflow');
    const row = { id: 'w1', type: 'agent', provider: args.data.provider, workstream: { name: 'main' } };
    state.workflows.push(row);
    return row;
  });
});

function keysSent(): string[] {
  return state.sent.filter(s => s.type === 'tmux-send-keys').map(s => String(s.payload.keys));
}

describe('repo create checkout', () => {
  it('creates a trusted Ergo chat only when the existing Codex gate and model mapping are available', async () => {
    vercel.enabled = true;
    state.box = box('ec2');
    const input = {
      name: 'research', instanceId: 'box1', chatTrusted: true,
      initialAgent: { enabled: true, provider: 'codex-chat', model: 'ergo-1.0' },
    };
    vi.stubEnv('CODEX_GATEWAY_URL', 'https://gateway.example/openai/v1');
    vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-sol=us.openai.gpt-6.2-sol');
    try {
      expect(await createProjectFor(user, input)).toMatchObject({ status: 400 });
      vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-sol=us.openai.gpt-6.2-sol,ergo-1.0=us.amazon.ergo-1.0');
      vercel.enabled = false;
      expect(await createProjectFor(user, input)).toMatchObject({ status: 403, body: { code: 'codex-off' } });
      vercel.enabled = true;
      expect(await createProjectFor(user, input)).toMatchObject({ status: 201 });
      expect(prisma.workflow.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ provider: 'codex-chat', backend: null, model: 'ergo-1.0' }),
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { provider: 'codex-chat', backend: null, model: vercel.model },
    { provider: 'claude-chat', backend: 'vercel', model: `claude-code/${vercel.model}[1m]` },
  ])('starts a trusted new Gateway chat on Codex from a $provider request', async initial => {
    vercel.enabled = true;
    state.box = box('ec2');
    const input = {
      name: 'research', instanceId: 'box1',
      initialAgent: { enabled: true, ...initial },
    };
    expect(await createProjectFor(user, input)).toMatchObject({ status: 409, body: { code: 'codex-refused' } });
    expect(await createProjectFor(user, {
      ...input, chatTrusted: true, initialAgent: { ...input.initialAgent, model: 'example/unavailable' },
    })).toMatchObject({ status: 400 });
    expect(prisma.project.create).not.toHaveBeenCalled();

    expect(await createProjectFor(user, { ...input, chatTrusted: true })).toMatchObject({ status: 201 });
    expect(prisma.project.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ chatTrustedAt: expect.any(Date) }),
    }));
    expect(prisma.workflow.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ provider: 'codex-chat', backend: null, model: vercel.model }),
    }));
  });

  it('refuses Vercel on the orchestrator before creating or launching an admin project', async () => {
    expect(await createProjectFor(user, {
      name: 'on-this-host', instanceId: null, initialAgent: { enabled: true, provider: 'claude', backend: 'vercel', model: 'meta/muse-ember' },
    })).toMatchObject({ status: 400, body: { error: 'Vercel AI Gateway runs only on a box.' } });
    expect(state.project).toBeNull();
    expect(state.sent).toEqual([]);
  });

  it('a reconnect during the delivery wait still runs the clone', async () => {
    state.box = box('ec2');
    let reconstructed = false;
    let sentDuringReconnect: typeof state.sent | null = null;
    prisma.instance.findUnique.mockImplementation(async () => {
      state.order.push('delivery-read');
      state.deliveryReads += 1;
      if (!reconstructed) {
        reconstructed = true;
        const before = state.sent.length;
        await reconstructInstanceSessions('box1', 'u1', 'alice');
        sentDuringReconnect = state.sent.slice(before);
        return { githubDeliveredAt: null, onClaimStatus: 'pending' };
      }
      return { githubDeliveredAt: new Date('2026-10-09T00:00:00Z'), onClaimStatus: 'succeeded' };
    });

    const result = await createProjectFor(user, {
      name: 'research',
      instanceId: 'box1',
      initialAgent: { enabled: true, provider: 'claude' },
      repoUrl: 'https://github.com/example-org/research.git',
    });

    expect(result.status).toBe(201);
    // The create answers before the wait is over; the clone follows in the background (deferDeliveryWait).
    await vi.waitFor(() => expect(keysSent()).toHaveLength(1));
    expect(state.deliveryReads).toBe(2);
    expect(sentDuringReconnect).toEqual([]);
    const keys = keysSent();
    expect(keys).toEqual([
      expect.stringContaining('git fetch --progress origin'),
    ]);
    expect(keys[0]).toContain('GIT_CONFIG_GLOBAL=/dev/null git fetch --progress origin');
    expect(keys[0]).toContain('&& TERMAG_SESSION_KIND=interactive claude');
    expect(keys.some(k => k === 'TERMAG_SESSION_KIND=interactive claude' || k === 'TERMAG_SESSION_KIND=interactive claude --continue')).toBe(false);
  });

  it('keeps the user gitconfig for an external box and a host create', async () => {
    state.box = box('external');
    const external = await createProjectFor(user, {
      name: 'research',
      instanceId: 'box1',
      initialAgent: { enabled: true, provider: 'claude' },
      repoUrl: 'https://github.com/example-org/research.git',
    });
    expect(external.status).toBe(201);
    expect(state.deliveryReads).toBe(0);
    expect(keysSent()).toHaveLength(1);
    expect(keysSent()[0]).toContain('git fetch --progress origin');
    expect(keysSent()[0]).not.toContain('GIT_CONFIG_GLOBAL');

    state.workflows = [];
    state.project = null;
    state.box = null;
    state.foreground = '';
    state.sent = [];
    const host = await createProjectFor(user, {
      name: 'notes',
      initialAgent: { enabled: true, provider: 'claude' },
      repoUrl: 'https://github.com/example-org/research.git',
    });
    expect(host.status).toBe(201);
    expect(state.deliveryReads).toBe(0);
    expect(keysSent()).toHaveLength(1);
    expect(keysSent()[0]).toContain("{ git remote add origin 'https://github.com/example-org/research.git'");
    expect(keysSent()[0]).not.toContain('GIT_CONFIG_GLOBAL');
  });

  it('records a listed default branch on the main workstream', async () => {
    state.box = box('ec2');
    const result = await createProjectFor(user, {
      name: 'widget',
      instanceId: 'box1',
      initialAgent: { enabled: true, provider: 'claude' },
      repoUrl: 'https://github.com/acme/widget.git',
      defaultBranch: 'develop',
    });
    expect(result.status).toBe(201);
    expect(prisma.project.create.mock.calls[0][0].data.repoUrl).toBe('https://github.com/acme/widget.git');
    expect(prisma.workstream.upsert.mock.calls[0][0].create.branch).toBe('develop');
  });

  it('records HEAD when a repo create names no branch', async () => {
    state.box = box('ec2');
    const result = await createProjectFor(user, {
      name: 'widget',
      instanceId: 'box1',
      initialAgent: { enabled: true, provider: 'claude' },
      repoUrl: 'https://github.com/acme/widget.git',
    });
    expect(result.status).toBe(201);
    expect(prisma.workstream.upsert.mock.calls[0][0].create.branch).toBe('HEAD');
  });

  it('records main for an empty boxed project', async () => {
    state.box = box('ec2');
    const result = await createProjectFor(user, {
      name: 'notes',
      instanceId: 'box1',
      initialAgent: { enabled: true, provider: 'claude' },
    });
    expect(result.status).toBe(201);
    expect(prisma.project.create.mock.calls[0][0].data.repoUrl).toBe(null);
    expect(prisma.workstream.upsert.mock.calls[0][0].create.branch).toBe('main');
    expect(prisma.project.findFirst.mock.calls[0][0].where).toEqual({
      userId: 'u1', name: 'notes', archived: true, instanceId: 'box1', kind: { in: ['normal', 'automation'] },
    });
    expect(prisma.project.findFirst.mock.calls[1][0].where).toEqual({
      userId: 'u1', name: 'notes', archived: true, kind: { in: ['normal', 'automation'] }, NOT: { userProject: { is: { teamAt: { not: null }, archivedAt: { not: null } } } },
    });
  });

  it('un-archives onto the backend and model the New project form picked', async () => {
    state.box = box('ec2');
    for (const [backend, model] of [[null, 'sonnet'], ['fireworks', null]] as const) {
      prisma.workflow.create.mockClear();
      prisma.project.findFirst.mockResolvedValueOnce({
        id: 'old', name: 'notes', archived: true, instanceId: 'box1', workflows: [], workstreams: [],
      });
      const result = await createProjectFor(user, {
        name: 'notes',
        instanceId: 'box1',
        initialAgent: { enabled: true, provider: 'claude', backend, model },
      });
      expect(result.status).toBeLessThan(300);
      expect(prisma.workflow.create.mock.calls[0][0].data).toMatchObject({ provider: 'claude', backend, model });
    }
  });

  describe('a managed kind (space-orchestrator), from termag\'s own caller', () => {
    const orch = { name: 'space-pay', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude-chat' }, chatTrusted: true, chatOrchestrator: true, kind: 'space-orchestrator' as const };

    it('keeps the kind only when the caller names it as managed; a body\'s kind alone is dropped', async () => {
      state.box = box('ec2');
      expect((await createProjectFor(user, orch, { managedKind: 'space-orchestrator' })).status).toBe(201);
      expect(prisma.project.create.mock.calls[0][0].data).toMatchObject({ kind: 'space-orchestrator', chatOrchestrator: true, chatTrustedAt: expect.any(Date) });
      prisma.project.create.mockClear();
      expect((await createProjectFor(user, orch)).status).toBe(201);
      expect(prisma.project.create.mock.calls[0][0].data).not.toHaveProperty('kind');
    });

    it('makes no proj- Slack channel for it, which would name a private space publicly (review 4590625285)', async () => {
      state.box = box('ec2');
      const { createProjectChannel } = await import('../slack/channels');
      vi.mocked(createProjectChannel).mockClear();
      expect((await createProjectFor(user, orch, { managedKind: 'space-orchestrator' })).status).toBe(201);
      expect(createProjectChannel).not.toHaveBeenCalled();
      // A person's project still gets its channel.
      expect((await createProjectFor(user, { ...orch, name: 'notes', kind: undefined })).status).toBe(201);
      expect(vi.mocked(createProjectChannel).mock.calls.map(c => c.slice(0, 2))).toEqual([[user.unixUsername, 'notes']]);
    });

    it('brings back only an archived project of that kind, with its trust and orchestrator flags', async () => {
      state.box = box('ec2');
      prisma.project.findFirst.mockResolvedValueOnce({ id: 'old', name: 'space-pay', archived: true, instanceId: 'box1', kind: 'space-orchestrator', workflows: [], workstreams: [] });
      const result = await createProjectFor(user, orch, { managedKind: 'space-orchestrator' });
      expect(result.status).toBeLessThan(300);
      // Every archived lookup is filtered to the managed kind, so a person's archived project of that name is never taken.
      const archivedLookups = prisma.project.findFirst.mock.calls.filter(c => (c[0].where as { archived?: boolean }).archived === true);
      expect(archivedLookups.length).toBeGreaterThan(0);
      for (const call of archivedLookups) expect(call[0].where).toMatchObject({ kind: 'space-orchestrator' });
      // Only on its own box: an archived orchestrator on another of the runner's boxes may be another space's (review 4606289562).
      for (const call of archivedLookups) expect(call[0].where).toMatchObject({ instanceId: 'box1' });
      const update = prisma.project.update.mock.calls.find(c => (c[0] as { data: { archived?: boolean } }).data.archived === false)!;
      expect(update[0].data).toMatchObject({ chatTrustedAt: expect.any(Date), chatOrchestrator: true });
    });

    it('an ordinary un-archive still comes back untrusted', async () => {
      state.box = box('ec2');
      prisma.project.findFirst.mockResolvedValueOnce({ id: 'old', name: 'notes', archived: true, instanceId: 'box1', workflows: [], workstreams: [] });
      await createProjectFor(user, { name: 'notes', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude-chat' }, chatTrusted: true, chatOrchestrator: true });
      const update = prisma.project.update.mock.calls.find(c => (c[0] as { data: { archived?: boolean } }).data.archived === false)!;
      expect(update[0].data).toMatchObject({ chatTrustedAt: null, chatOrchestrator: false });
    });
  });

  it("keeps a simple-UI chat's model on its agent row, not the project", async () => {
    state.box = box('ec2');
    const result = await createProjectFor(user, {
      name: 'notes',
      instanceId: 'box1',
      initialAgent: { enabled: true, provider: 'claude-chat' },
      claudeModel: 'haiku',
    });
    expect(result.status).toBe(201);
    expect(prisma.project.create.mock.calls[0][0].data).not.toHaveProperty('claudeModel');
    expect(prisma.workflow.create.mock.calls[0][0].data).toMatchObject({ provider: 'claude-chat', backend: null, model: 'haiku' });
  });

  it('refuses Fireworks with no model named while the creator is not offered it', async () => {
    state.box = box('ec2');
    const was = offered.value;
    offered.value = null;
    try {
      const result = await createProjectFor(user, { name: 'notes', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude', backend: 'fireworks' } });
      expect(result).toEqual({ status: 400, body: { error: 'Fireworks models are not on for you' } });
      expect(prisma.project.create).not.toHaveBeenCalled();
    } finally { offered.value = was; }
  });

  it('refuses Fireworks for a host project: only a box gets its credentials', async () => {
    const result = await createProjectFor(user, {
      name: 'notes',
      initialAgent: { enabled: true, provider: 'claude', backend: 'fireworks' },
    });
    expect(result).toEqual({ status: 400, body: { error: 'Fireworks models run only on a box' } });
    expect(prisma.project.create).not.toHaveBeenCalled();
  });

  it('refuses a repo create when that name is archived on this box', async () => {
    state.box = box('ec2');
    prisma.project.findFirst.mockResolvedValue(archivedWidget());
    const result = await createProjectFor(user, widgetRepoCreate());
    expect(result).toEqual({
      status: 409,
      body: {
        error: 'An archived project named widget is on this box',
        code: 'archived-name-taken',
        archived: { id: 'old', name: 'widget', archivedAt: ARCHIVED_AT, repoUrl: 'https://github.com/acme/widget.git', workstreams: 1 },
      },
    });
    expect(prisma.project.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.project.findFirst.mock.calls[0][0].where).toEqual({
      userId: 'u1', name: 'widget', archived: true, instanceId: 'box1', kind: { in: ['normal', 'automation'] },
    });
    expect(state.sent).toEqual([]);
  });

  it('renames the archived project aside, folder and all, then creates the new one', async () => {
    state.box = box('ec2');
    let renamed = false;
    prisma.project.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      const { where } = args;
      if (where.archived === true) return renamed ? null : archivedWidget();
      if (where.id === 'old') return { ...archivedWidget(), instance: { hostHome: '/home/alice', status: 'ready' } };
      if (where.name === 'widget-archived-2026-10-21') return null;
      return findProject(args);
    });
    prisma.project.update.mockImplementation(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      if (args.where.id === 'old' && args.data.name) renamed = true;
      return {};
    });
    const result = await createProjectFor(user, { ...widgetRepoCreate(), archivedName: 'rename-aside' });
    expect(result.status).toBe(201);
    const rename = state.sent.find(s => s.type === 'project-rename');
    expect(rename?.payload).toMatchObject({ fromDir: expect.stringMatching(/\/widget$/), toDir: expect.stringMatching(/\/widget-archived-2026-10-21$/) });
    expect(prisma.project.update).toHaveBeenCalledWith({ where: { id: 'old' }, data: { name: 'widget-archived-2026-10-21' } });
    expect(prisma.project.create.mock.calls[0][0].data).toMatchObject({ name: 'widget', instanceId: 'box1', repoUrl: 'https://github.com/acme/widget.git' });
  });

  it('creates nothing when the archived project cannot be renamed aside', async () => {
    state.box = box('ec2');
    prisma.project.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      if (args.where.archived === true) return archivedWidget();
      if (args.where.id === 'old') return { ...archivedWidget(), instance: { hostHome: '/home/alice', status: 'ready' } };
      return null;
    });
    sendForProject.mockImplementationOnce(async () => { throw new Error('/home/alice/projects/widget-archived-2026-10-21 already exists'); });
    const result = await createProjectFor(user, { ...widgetRepoCreate(), archivedName: 'rename-aside' });
    expect(result.status).not.toBe(201);
    expect((result.body as { error: string }).error).toMatch(/^Could not rename the archived widget aside: /);
    expect(prisma.project.create).not.toHaveBeenCalled();
  });

  it('un-archives the project for a repo create that asks to', async () => {
    state.box = box('ec2');
    prisma.project.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      (args.where.archived === true ? archivedWidget() : findProject(args)));
    const result = await createProjectFor(user, { ...widgetRepoCreate(), archivedName: 'unarchive' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ restored: true });
    expect(prisma.project.update.mock.calls[0][0]).toMatchObject({ where: { id: 'old' }, data: { archived: false, instanceId: 'box1' } });
    expect(prisma.project.create).not.toHaveBeenCalled();
  });

  it('never brings an archived checkout back for a create that names a project: its name is taken, for New session to retry past', async () => {
    record.on = true;
    state.box = box('ec2');
    prisma.project.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      (args.where.archived === true ? archivedWidget() : findProject(args)));
    const repo = await createProjectFor(user, { ...widgetRepoCreate(), userProjectId: 'up1' });
    expect(repo).toEqual({ status: 409, body: { error: 'An archived checkout is named widget', code: 'checkout_name_taken' } });
    // A no-repo create would un-archive it, from any box: with a project named, it's taken too.
    const blank = await createProjectFor(user, { name: 'widget', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude' }, userProjectId: 'up1' });
    expect(blank).toEqual({ status: 409, body: { error: 'An archived checkout is named widget', code: 'checkout_name_taken' } });
    // An answer to the archived name (unarchive, rename-aside) doesn't bring it back either.
    for (const archivedName of ['unarchive', 'rename-aside'] as const) {
      expect((await createProjectFor(user, { ...widgetRepoCreate(), userProjectId: 'up1', archivedName })).body).toMatchObject({ code: 'checkout_name_taken' });
    }
    expect(prisma.project.update).not.toHaveBeenCalled();
    expect(prisma.project.create).not.toHaveBeenCalled();
  });

  it("looks for a fresh checkout's archived name only on its own box", async () => {
    record.on = true;
    state.box = box('ec2');
    await createProjectFor(user, { name: 'widget', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude' }, userProjectId: 'up1' });
    const lookups = prisma.project.findFirst.mock.calls.map(c => c[0].where).filter(w => w.archived === true);
    expect(lookups).toEqual([{ userId: 'u1', name: 'widget', archived: true, instanceId: 'box1', kind: { in: ['normal', 'automation'] } }]);
    expect(prisma.project.create).toHaveBeenCalled();
    // The set it was checked on goes to the attach, so a repository added to the project meanwhile keeps the checkout there.
    const { attachCheckout } = await import('../services/userProjects');
    expect(attachCheckout).toHaveBeenCalledWith('u1', 'p1', 'up1', '');
  });

  it("never brings back another box's archived no-repo checkout for termag's own fresh create (termag launch)", async () => {
    state.box = box('ec2');
    // An archived scratch on another box: a plain no-repo create would move it here and un-archive it.
    prisma.project.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      (args.where.archived === true ? (args.where.instanceId === undefined ? { ...archivedWidget(), instanceId: 'box2', repoUrl: null } : null) : findProject(args)));
    const result = await createProjectFor(user, { name: 'widget', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude' } }, { fresh: true });
    expect(result.status).toBe(201);
    const lookups = prisma.project.findFirst.mock.calls.map(c => c[0].where).filter(w => w.archived === true);
    expect(lookups).toEqual([{ userId: 'u1', name: 'widget', archived: true, instanceId: 'box1', kind: { in: ['normal', 'automation'] } }]);
    expect(prisma.project.update).not.toHaveBeenCalled();
    // One on its own box holds the name: refused as taken, never restored.
    prisma.project.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      (args.where.archived === true ? { ...archivedWidget(), repoUrl: null } : findProject(args)));
    expect(await createProjectFor(user, { name: 'widget', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude' } }, { fresh: true }))
      .toEqual({ status: 409, body: { error: 'An archived checkout is named widget', code: 'checkout_name_taken' } });
    expect(prisma.project.update).not.toHaveBeenCalled();
  });

  it('still un-archives for a plain no-repo create, as before', async () => {
    record.on = true;
    state.box = box('ec2');
    prisma.project.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      (args.where.archived === true ? { ...archivedWidget(), repoUrl: null } : findProject(args)));
    const result = await createProjectFor(user, { name: 'widget', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude' } });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ restored: true });
  });

  it('says a live name clash is checkout_name_taken', async () => {
    state.box = box('ec2');
    prisma.project.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    const result = await createProjectFor(user, widgetRepoCreate());
    expect(result).toEqual({ status: 409, body: { error: 'Project name already exists', code: 'checkout_name_taken' } });
  });

  it('refuses an archivedName that is not a choice', async () => {
    const result = await createProjectFor(user, { ...widgetRepoCreate(), archivedName: 'delete' as never });
    expect(result).toEqual({ status: 400, body: { error: 'archivedName must be unarchive or rename-aside' } });
  });

  it("looks on the requested box before any other for a plain create's un-archive", async () => {
    state.box = box('ec2');
    await createProjectFor(user, { name: 'widget', instanceId: 'box1', initialAgent: { enabled: true, provider: 'claude' } });
    const archivedLookups = prisma.project.findFirst.mock.calls
      .map(c => c[0].where)
      .filter(w => w.archived === true);
    // Only kinds a person makes come back from a person's create: never an archived space orchestrator (review 4606289562).
    const hand = { in: ['normal', 'automation'] };
    expect(archivedLookups).toEqual([
      { userId: 'u1', name: 'widget', archived: true, instanceId: 'box1', kind: hand },
      { userId: 'u1', name: 'widget', archived: true, kind: hand, NOT: { userProject: { is: { teamAt: { not: null }, archivedAt: { not: null } } } } },
    ]);
  });
});

const ARCHIVED_AT = new Date('2026-10-21T04:39:59.296Z');

function archivedWidget() {
  return {
    id: 'old', name: 'widget', archived: true, instanceId: 'box1', kind: 'normal',
    repoUrl: 'https://github.com/acme/widget.git', updatedAt: ARCHIVED_AT,
    workflows: [], workstreams: [{ id: 'ws-old', name: 'main' }],
  };
}

function widgetRepoCreate() {
  return {
    name: 'widget',
    instanceId: 'box1',
    initialAgent: { enabled: true, provider: 'claude' },
    repoUrl: 'https://github.com/acme/widget.git',
    defaultBranch: 'develop',
  };
}
