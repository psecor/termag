/**
 * Saving an automation with `backend` and `model` (routes/automations.ts,
 * services/automations/model.ts): the owner changes what the next run starts
 * on, validated as create is; main's agent row is the only row written, so a
 * run whose workstream exists keeps its own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_ENV } from '../services/fixtures/codexBedrockEnv';

const db = vi.hoisted(() => ({
  automation: null as Record<string, unknown> | null,
  mainAgent: null as { id: string; provider: string | null; backend: string | null; model: string | null; effort?: string | null } | null,
  codexFlag: true,
  astraFlag: false,
  effortFlag: true,
  hooksFlag: true,
  workflowUpdates: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
  automationUpdates: [] as Array<Record<string, unknown>>,
  /** automation_triggers: the backfill makes the automation's from its legacy columns. */
  triggers: [] as Array<Record<string, unknown> & { id: string; automationId: string; kind: string }>,
  fireworks: null as unknown,
  flag: true,
  box: { id: 'box1', userId: 'alice', name: 'box', kind: 'ec2', status: 'ready' },
  /** The box agent has said its hello (services/agentRegistry.ts). */
  helloReceived: true,
}));
const createProject = vi.hoisted(() => vi.fn());

vi.mock('../db', () => {
  const automationTrigger = {
    findMany: async ({ where }: { where: { automationId: string } }) => db.triggers.filter(t => t.automationId === where.automationId),
    create: async ({ data }: { data: Record<string, unknown> & { automationId: string; kind: string } }) => {
      const row = { id: `t${db.triggers.length + 1}`, createdAt: new Date(), ...data };
      db.triggers.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(db.triggers.find(t => t.id === where.id)!, data),
    deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => { db.triggers = db.triggers.filter(t => !where.id.in.includes(t.id)); return { count: 0 }; },
  };
  const prisma = {
    automationTrigger,
    // A row lock (triggerStore.ts lockAutomation): nothing to lock in a fake.
    $queryRaw: async () => [],
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    instance: { findFirst: async () => db.box, findUnique: async () => db.box },
    user: { findUnique: async () => ({ id: 'alice' }) },
    projectShare: { findFirst: async () => null },
    project: { updateMany: async () => ({ count: 0 }), findFirst: async () => null },
    automation: {
      findFirst: async ({ where }: { where: { project: { OR: Array<{ userId?: string; shares?: { some: { userId: string } } }> } } }) => {
        const viewer = where.project.OR[0].userId!;
        const a = db.automation as { userId: string; shares: string[] } | null;
        return a && (a.userId === viewer || a.shares.includes(viewer)) ? db.automation : null;
      },
      // The trigger backfill: the automation with its schedule triggers, and its read of it with the lock held.
      findMany: async () => (db.automation ? [{ ...db.automation, triggers: db.triggers.filter(t => t.kind === 'schedule') }] : []),
      findUnique: async () => (db.automation ? { ...db.automation, triggers: db.triggers.filter(t => t.kind === 'schedule') } : null),
      count: async () => 0,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ ...db.automation!, ...data, triggers: [] }),
      update: async ({ data }: { data: Record<string, unknown> }) => { db.automationUpdates.push(data); return { ...db.automation!, ...data }; },
    },
    automationRun: { findFirst: async () => null, findMany: async () => [] },
    workflow: {
      findFirst: async () => db.mainAgent,
      update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        db.workflowUpdates.push(args);
        db.mainAgent = { ...db.mainAgent!, ...args.data } as typeof db.mainAgent;
        return db.mainAgent;
      },
    },
  };
  return { prisma };
});
vi.mock('../middleware/auth', () => ({ requireAuth: () => {} }));
vi.mock('../services/effortChoice', async (orig) => ({ ...(await orig<typeof import('../services/effortChoice')>()), effortChoiceOnForBox: async () => db.effortFlag }));
vi.mock('../services/automations/incomingWebhookFlag', async (orig) => ({ ...(await orig<typeof import('../services/automations/incomingWebhookFlag')>()), incomingWebhooksOnForBox: async () => db.hooksFlag }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: async (key: string, _user: unknown, _fallback: boolean, box?: { id: string }) => (
    key === 'vercel-gateway-enabled' ? box?.id === db.box.id
      : key === 'chat-codex-astra-enabled' ? db.astraFlag
      : key === 'chat-codex-enabled' ? db.codexFlag : key === 'automations-enabled' ? db.flag : key === 'effort-choice-enabled' ? db.effortFlag : false
  ),
  jsonVariation: async () => null,
}));
vi.mock('../services/credentialStore', async importOriginal => ({
  ...await importOriginal<typeof import('../services/credentialStore')>(),
  getCredentialStoreConfig: () => ({ kmsKeyArn: 'test' }),
  readCredential: async () => ({ key: `vck_${'a'.repeat(20)}` }),
}));
vi.mock('../services/vercelModels', async importOriginal => ({
  ...await importOriginal<typeof import('../services/vercelModels')>(),
  vercelLaunchModel: async (model: string) => ({ model, fastModel: model, models: 'W10=' }),
}));
vi.mock('../services/fireworksFlag', () => ({ fireworksOfferedTo: async () => db.fireworks }));
vi.mock('./projects', () => ({ createProjectFor: createProject, archiveOwnedProject: async () => ({}) }));
vi.mock('./workstreams', () => ({ removeWorkstreamFor: async () => ({ status: 200, body: {} }) }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: () => (db.box.status === 'ready'
    ? { capabilities: db.helloReceived ? ['chat-codex-auto-v1', 'chat-backend-v1', 'vercel-gateway-v1', 'fireworks-v1'] : [], helloReceived: db.helloReceived }
    : null),
  sendForProject: async () => ({}),
}));
vi.mock('../services/automations/scheduler', () => ({ AUTOMATIONS_FLAG: 'automations-enabled', NOTES_PUSH_DELAY_MS: 0, decideAndStart: async () => ({ kind: 'start' }) }));
vi.mock('../services/automations/complete', () => ({ settleInterruptedRun: async () => {} }));
vi.mock('../services/automations/runner', () => ({ memoryDir: (home: string, id: string) => `${home}/.termag/automations/${id}/memory` }));
vi.mock('../services/automations/spaceSync', () => ({ SPACE_FOLDER_FLAG: 'automation-space-folder-enabled', SYNC_REFUSAL_TEXT: {}, checkSpaceForOwner: async () => ({ ok: true }), publishReadmeFor: async () => {} }));
vi.mock('../services/chatRunner', () => ({ chatKeyFor: (p: string, w: string) => `${p}--${w}` }));

const { createAutomationFor, updateAutomationFor, automationDetailFor } = await import('./automations');

const KIMI = 'accounts/fireworks/models/kimi-k3';
const FIREWORKS = { models: [{ id: KIMI, label: 'Kimi K3' }], defaultModel: KIMI, fastModel: KIMI };
const user = (id: string) => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id }) as unknown as Express.User;
const now = new Date('2026-10-29T12:00:00Z');

beforeEach(() => {
  db.automation = {
    id: 'a1', projectId: 'p1', userId: 'alice', shares: ['bob'], schedule: '0 9 * * *', timezone: 'UTC', prompt: 'triage', tier: 'full',
    enabled: true, prOnChange: true, wakeBox: false, notifySlack: false, maxRunMinutes: 60, keepRuns: 20,
    spaceName: null, spaceFolder: null, pausedReason: null, consecutiveFailures: 0, nextRunAt: null, lastOccurrence: null,
    createdAt: now, updatedAt: now,
    project: { name: 'triage', instanceId: 'box1', repoUrl: null, repoDefaultBranch: null, archived: false, userId: 'alice' },
  };
  db.mainAgent = { id: 'wf-main', provider: 'claude-chat', backend: null, model: 'sonnet' };
  db.workflowUpdates = [];
  db.automationUpdates = [];
  db.triggers = [];
  db.fireworks = FIREWORKS;
  db.flag = true;
  db.codexFlag = true;
  db.astraFlag = false;
  db.effortFlag = true;
  db.hooksFlag = true;
  db.box.status = 'ready';
  db.helloReceived = true;
  createProject.mockReset();
});

it('creates a Vercel automation on a box whose agent has yet to connect', async () => {
  db.box.status = 'provisioning';
  createProject.mockResolvedValueOnce({ status: 201, body: { id: 'p1' } });
  const choice = { backend: 'vercel', model: 'meta/muse-ember' };
  expect(await createAutomationFor(user('alice'), {
    name: 'triage', instanceId: db.box.id, schedule: '0 9 * * *', timezone: 'UTC', prompt: 'triage', ...choice,
  })).toMatchObject({ status: 201, body: { automation: { instanceId: db.box.id } } });
  expect(createProject).toHaveBeenCalledWith(user('alice'), expect.objectContaining({
    instanceId: db.box.id, kind: 'automation', initialAgent: expect.objectContaining(choice),
  }));
});

describe('PATCH an automation\'s model', () => {
  it('shows main\'s choice on the view', async () => {
    const r = await automationDetailFor(user('alice'), 'a1');
    expect(r.body).toMatchObject({ chatProvider: 'claude-chat', backend: null, model: 'sonnet' });
    // And what its Effort select offers: Claude's five levels, with effort-choice-enabled on.
    expect(r.body).toMatchObject({ effort: null, effortChoice: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
  });

  it('tells the page whether incoming webhooks are on for the owner and the box, which the user-only browser flag cannot say', async () => {
    expect((await automationDetailFor(user('alice'), 'a1')).body).toMatchObject({ incomingWebhooks: true });
    db.hooksFlag = false;
    expect((await automationDetailFor(user('alice'), 'a1')).body).toMatchObject({ incomingWebhooks: false });
  });

  it('changes provider, model and effort together and refuses an unavailable Codex choice', async () => {
    vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-sol=us.openai.gpt-6.2-sol,ergo-1.0=us.amazon.ergo-1.0');
    vi.stubEnv('CODEX_GATEWAY_URL', 'https://gateway.example/openai/v1');
    try {
      db.automation!.kind = 'chat';
      const body = { backend: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
      expect((await updateAutomationFor(user('alice'), 'a1', { ...body, tier: 'read' })).status).toBe(400);
      expect((await updateAutomationFor(user('alice'), 'a1', { ...body, model: 'unlisted' })).status).toBe(400);
      expect(await updateAutomationFor(user('alice'), 'a1', { ...body, model: 'ergo-1.0' }))
        .toMatchObject({ status: 400, body: { code: 'codex-model' } });
      db.codexFlag = false;
      expect((await updateAutomationFor(user('alice'), 'a1', body)).status).toBe(403);
      expect(db.workflowUpdates).toHaveLength(0);
      db.codexFlag = true;
      expect((await updateAutomationFor(user('alice'), 'a1', body)).body).toMatchObject({ chatProvider: 'codex-chat', model: body.model, backend: null, effort: 'high' });
      expect((await updateAutomationFor(user('alice'), 'a1', { tier: 'read' })).status).toBe(400);
      expect((await updateAutomationFor(user('alice'), 'a1', { model: 'opus', tier: 'read' })).body).toMatchObject({ chatProvider: 'claude-chat', model: 'opus', tier: 'read' });
    } finally { vi.unstubAllEnvs(); }
  });

  it('saves the validated Astra model only while the owner has access', async () => {
    for (const [key, value] of Object.entries(CODEX_ENV)) vi.stubEnv(key, value);
    try {
      db.automation!.kind = 'chat';
      db.mainAgent = { id: 'wf-main', provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' };
      const choice = { backend: 'codex', model: 'gpt-6.2-astra' };
      expect(await updateAutomationFor(user('alice'), 'a1', choice)).toMatchObject({ status: 400, body: { code: 'codex-model' } });
      expect(db.workflowUpdates).toEqual([]);
      expect(db.automationUpdates).toEqual([]);

      db.astraFlag = true;
      expect(await updateAutomationFor(user('alice'), 'a1', choice)).toMatchObject({
        status: 200, body: { chatProvider: 'codex-chat', backend: null, model: choice.model },
      });
      expect(db.workflowUpdates).toEqual([{ where: { id: 'wf-main' }, data: { backend: null, model: choice.model } }]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('moves the next runs to another Claude tier, writing only main\'s agent row', async () => {
    const r = await updateAutomationFor(user('alice'), 'a1', { backend: null, model: 'opus' });
    expect(r.status).toBe(200);
    expect(db.workflowUpdates).toEqual([{ where: { id: 'wf-main' }, data: { backend: null, model: 'opus' } }]);
    expect(r.body).toMatchObject({ backend: null, model: 'opus' });
    // The automation row itself gets no model column.
    expect(db.automationUpdates[0]).not.toHaveProperty('model');
  });

  it('moves them to one of the owner\'s Fireworks models, and back to Claude', async () => {
    let r = await updateAutomationFor(user('alice'), 'a1', { backend: 'fireworks', model: KIMI });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ backend: 'fireworks', model: KIMI });
    r = await updateAutomationFor(user('alice'), 'a1', { backend: null, model: 'haiku' });
    expect(r.body).toMatchObject({ backend: null, model: 'haiku' });
  });

  it('writes nothing when the choice is the one it has', async () => {
    const r = await updateAutomationFor(user('alice'), 'a1', { model: 'sonnet' });
    expect(r.status).toBe(200);
    expect(db.workflowUpdates).toEqual([]);
  });

  it('a pause alone leaves the pause reason and the failure count as they are; any other save clears them', async () => {
    db.automation!.pausedReason = 'failed 3 times';
    db.automation!.consecutiveFailures = 3;
    expect((await updateAutomationFor(user('alice'), 'a1', { enabled: false })).status).toBe(200);
    expect(db.automationUpdates[0]).toMatchObject({ enabled: false });
    expect(db.automationUpdates[0]).not.toHaveProperty('pausedReason');
    expect(db.automationUpdates[0]).not.toHaveProperty('consecutiveFailures');
    expect((await updateAutomationFor(user('alice'), 'a1', { prompt: 'triage harder' })).status).toBe(200);
    expect(db.automationUpdates[1]).toMatchObject({ pausedReason: null, consecutiveFailures: 0 });
  });

  it('saves a Vercel model while its agent is connected but has yet to hello', async () => {
    db.automation!.kind = 'chat';
    // A transport exists, but its capabilities are not said yet: not "runner-outdated".
    db.helloReceived = false;
    const r = await updateAutomationFor(user('alice'), 'a1', { backend: 'vercel', model: 'meta/muse-ember' });
    expect(r.status).toBe(200);
    expect(db.workflowUpdates).toEqual([{ where: { id: 'wf-main' }, data: { backend: 'vercel', model: 'meta/muse-ember' } }]);
  });

  it('leaves the model alone on a save that does not name it', async () => {
    const r = await updateAutomationFor(user('alice'), 'a1', { prompt: 'triage harder' });
    expect(r.status).toBe(200);
    expect(db.workflowUpdates).toEqual([]);
  });

  it('refuses what create refuses, before writing anything', async () => {
    for (const body of [
      { model: 'gpt-9' },
      { backend: 'fireworks', model: 'accounts/fireworks/models/not-offered' },
      { backend: 'bedrock', model: 'opus' },
      { backend: 'fireworks', model: 'opus' },
    ]) {
      const r = await updateAutomationFor(user('alice'), 'a1', { ...body, prompt: 'changed too' });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    db.fireworks = null;
    const off = await updateAutomationFor(user('alice'), 'a1', { backend: 'fireworks', model: KIMI });
    expect(off).toMatchObject({ status: 400, body: { error: 'Fireworks models are not on for you' } });
    expect(db.workflowUpdates).toEqual([]);
    expect(db.automationUpdates).toEqual([]);
  });

  it('is the owner\'s: a sharee is 403, a stranger 404, and the flag off is 403', async () => {
    expect((await updateAutomationFor(user('bob'), 'a1', { model: 'opus' })).status).toBe(403);
    expect((await updateAutomationFor(user('mallory'), 'a1', { model: 'opus' })).status).toBe(404);
    db.flag = false;
    expect((await updateAutomationFor(user('alice'), 'a1', { model: 'opus' })).status).toBe(403);
    expect(db.workflowUpdates).toEqual([]);
  });

  it('is a 409 on a project whose main has no agent row', async () => {
    db.mainAgent = null;
    const r = await updateAutomationFor(user('alice'), 'a1', { model: 'opus' });
    expect(r).toMatchObject({ status: 409, body: { code: 'no_agent' } });
    expect(db.automationUpdates).toEqual([]);
  });
});

describe('PATCH an automation\'s effort (services/effortChoice.ts)', () => {
  it('keeps it on main\'s row for the next runs, shows it, and default clears it', async () => {
    let r = await updateAutomationFor(user('alice'), 'a1', { effort: 'xhigh' });
    expect(r.status).toBe(200);
    expect(db.workflowUpdates).toEqual([{ where: { id: 'wf-main' }, data: { effort: 'xhigh' } }]);
    expect(r.body).toMatchObject({ effort: 'xhigh' });
    r = await updateAutomationFor(user('alice'), 'a1', { effort: 'default' });
    expect(db.workflowUpdates.at(-1)).toEqual({ where: { id: 'wf-main' }, data: { effort: null } });
    expect(r.body).toMatchObject({ effort: null });
  });

  it('checks it against the model the same save moves to, naming what that takes', async () => {
    const r = await updateAutomationFor(user('alice'), 'a1', { backend: 'fireworks', model: KIMI, effort: 'high' });
    expect(r).toMatchObject({ status: 400, body: { code: 'effort_not_offered', error: 'kimi-k3 on Fireworks takes no effort; leave --effort out' } });
    expect(db.workflowUpdates).toEqual([]);
    expect((await updateAutomationFor(user('alice'), 'a1', { effort: 'ultra' })).status).toBe(400);
  });

  it('with effort-choice-enabled off, writes nothing and says why', async () => {
    db.effortFlag = false;
    const r = await updateAutomationFor(user('alice'), 'a1', { effort: 'max' });
    expect(r).toMatchObject({ status: 200, body: { effortIgnored: expect.stringContaining('effort-choice-enabled') } });
    expect(db.workflowUpdates).toEqual([]);
  });
});
