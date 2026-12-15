/**
 * The incoming webhook against a real Postgres (
 * "Incoming webhook"): a call's checks and dedupe key, a burst merged into
 * one run after the settle, a call during a run waiting for the next one,
 * the hourly cap, rotate and revoke, and the Events list's words. The
 * in-memory fakes can't show the unique keys the dedupe and the batch claim
 * rest on.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_hooks_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_hooks_${process.pid}$1`); });

vi.mock('../agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['chat-runner-v1', 'chat-auto-v1'] })),
  isInstanceAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../boxPower', () => ({ requestPower: vi.fn(async () => 'starting') }));
vi.mock('../boxLifecycle', () => ({ registerBoxBusyCheck: vi.fn() }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()), boolVariation: vi.fn(async () => true), jsonVariation: vi.fn(async () => null) }));
vi.mock('../../routes/workstreams', () => ({ removeWorkstreamFor: vi.fn(async () => ({ status: 200, body: {} })) }));
vi.mock('./complete', () => ({ reportRun: vi.fn(async () => undefined), settleInterruptedRun: vi.fn(async () => undefined) }));
vi.mock('./runner', () => ({ startRun: vi.fn(async () => ({ kind: 'started', workstreamId: 'w1', workstream: 'run-x', branch: 'automation/x' })) }));
// A test can run code while a secret is being sealed (the KMS call), or make the seal fail.
const sealHook = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
// The credential store with no KMS: the value as JSON, in the same row.
vi.mock('../credentialStore', async () => {
  const { prisma } = await import('../../db');
  return {
    getCredentialStoreConfig: () => ({ kmsKeyArn: 'test' }),
    sealCredential: async (_cfg: unknown, _u: string, _p: string, value: unknown) => { await sealHook.run?.(); return Buffer.from(JSON.stringify(value)); },
    readCredential: async (_cfg: unknown, userId: string, provider: string) => {
      const row = await prisma.userCredential.findUnique({ where: { userId_provider: { userId, provider } } });
      return row ? JSON.parse(Buffer.from(row.ciphertext).toString('utf8')) : null;
    },
  };
});

describe.skipIf(!adminUrl)('incoming webhook, against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let hooks: typeof import('./incomingWebhook');
  let scheduler: typeof import('./scheduler');
  let events: typeof import('./events');
  let runner: typeof import('./runner');
  const dispatch = vi.fn();

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../../db'));
    hooks = await import('./incomingWebhook');
    scheduler = await import('./scheduler');
    events = await import('./events');
    runner = await import('./runner');
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.instance.create({ data: { id: 'box1', name: 'box1', userId: 'u1', status: 'ready', kind: 'ec2' } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    vi.mocked(runner.startRun).mockClear();
    dispatch.mockClear();
    await prisma.automationEvent.deleteMany({});
    await prisma.automationRun.deleteMany({});
    await prisma.automationTrigger.deleteMany({});
    await prisma.automation.deleteMany({});
    await prisma.project.deleteMany({});
    await prisma.userCredential.deleteMany({});
  });

  /** A webhook-only automation and its trigger's whole URL. */
  async function hooked(id: string, settleSeconds: number | null = null) {
    await prisma.project.create({ data: { id: `p-${id}`, name: id, userId: 'u1', instanceId: 'box1', kind: 'automation' } });
    await prisma.automation.create({ data: { id, projectId: `p-${id}`, userId: 'u1', prompt: 'triage it' } });
    const minted = await hooks.addWebhookTrigger('u1', id, { spec: settleSeconds === null ? 'webhook' : `webhook settle=${settleSeconds}s`, settleSeconds });
    const secret = minted.url.split('/').pop()!;
    return { triggerId: minted.triggerId, secret };
  }

  const jira = (key: string) => Buffer.from(JSON.stringify({ issue: { key, fields: { summary: `Bug ${key}` } } }));
  const json = { 'content-type': 'application/json' };
  const at = (iso: string) => new Date(iso);

  it('accepts the secret URL, the secret header and a signature; refuses a wrong one, an unknown trigger and a stale signature', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 202, body: { status: 'queued' } });
    expect(await hooks.receiveCall({ triggerId, headers: { ...json, 'x-termag-secret': secret }, body: jira('T-2') }, dispatch, now)).toMatchObject({ status: 202 });
    expect(await hooks.receiveCall({ triggerId, headers: { ...json, authorization: `Bearer ${secret}` }, body: jira('T-3') }, dispatch, now)).toMatchObject({ status: 202 });
    const t = Math.floor(now.getTime() / 1000);
    const signed = { ...json, 'x-termag-signature': `t=${t},v1=${hooks.signBody(secret, t, jira('T-4'))}` };
    expect(await hooks.receiveCall({ triggerId, headers: signed, body: jira('T-4') }, dispatch, now)).toMatchObject({ status: 202 });
    // The same signed call again (a replay) is the same dedupe key.
    expect(await hooks.receiveCall({ triggerId, headers: signed, body: jira('T-4') }, dispatch, now)).toEqual({ status: 200, body: { status: 'duplicate' } });
    // Ten minutes later it is outside the window.
    expect(await hooks.receiveCall({ triggerId, headers: signed, body: jira('T-4') }, dispatch, at('2026-11-19T10:10:00Z'))).toMatchObject({ status: 401, body: { error: expect.stringMatching(/minutes from now/) } });
    expect(await hooks.receiveCall({ triggerId, pathSecret: `${secret}x`, headers: json, body: jira('T-5') }, dispatch, now)).toMatchObject({ status: 401 });
    expect(await hooks.receiveCall({ triggerId, headers: { ...json, 'x-termag-signature': `t=${t},v1=${'0'.repeat(64)}` }, body: jira('T-5') }, dispatch, now)).toMatchObject({ status: 401, body: { error: 'wrong signature' } });
    expect(await hooks.receiveCall({ triggerId, headers: json, body: jira('T-5') }, dispatch, now)).toMatchObject({ status: 401 });
    expect(await hooks.receiveCall({ triggerId: 'nosuchtrigger1', pathSecret: secret, headers: json, body: jira('T-5') }, dispatch, now)).toMatchObject({ status: 404 });
    expect(await prisma.automationEvent.count()).toBe(4);
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(dispatch).toHaveBeenLastCalledWith('a1', 10);
  });

  it('a sender\'s retry is one event: by its delivery header, else by its body within ten minutes', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    const withId = { ...json, 'x-atlassian-webhook-identifier': 'delivery-1' };
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: withId, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 202 });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: withId, body: jira('T-1-changed') }, dispatch, now)).toMatchObject({ status: 200, body: { status: 'duplicate' } });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-2') }, dispatch, now)).toMatchObject({ status: 202 });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-2') }, dispatch, at('2026-11-19T10:01:00Z'))).toMatchObject({ status: 200 });
    expect(await prisma.automationEvent.count()).toBe(2);
    // A tracing header is new on each attempt, and names no delivery: the retry is still the same body.
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: { ...json, 'x-request-id': 'attempt-2' }, body: jira('T-2') }, dispatch, at('2026-11-19T10:02:00Z'))).toMatchObject({ status: 200, body: { status: 'duplicate' } });
    expect(await prisma.automationEvent.count()).toBe(2);
    // The same delivery id and body at another webhook of the automation is another source's call.
    const other = await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null });
    expect(await hooks.receiveCall({ triggerId: other.triggerId, pathSecret: other.url.split('/').pop()!, headers: withId, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 202 });
    expect(await prisma.automationEvent.count()).toBe(3);
  });

  it('a burst becomes one run once the first event has settled: one event started it, the rest merged', async () => {
    const { triggerId, secret } = await hooked('a1');
    for (const [i, s] of ['10:00:00', '10:00:03', '10:00:07'].entries()) {
      await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira(`T-${i}`) }, dispatch, at(`2026-11-19T${s}Z`));
    }
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:08Z'))).toBe('waiting');
    expect(runner.startRun).not.toHaveBeenCalled();
    expect((await events.eventsFor('a1'))[0].outcome).toBe('waiting (for more events to merge in)');
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:10Z'))).toBe('started');
    expect(runner.startRun).toHaveBeenCalledTimes(1);
    const runs = await prisma.automationRun.findMany({ where: { automationId: 'a1' } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: 'webhook', scheduledFor: at('2026-11-19T10:00:00Z'), state: 'running' });
    const list = await events.eventsFor('a1');
    expect(list.map(e => e.state)).toEqual(['merged', 'merged', 'started']);
    expect(list[2].outcome).toBe('started run-20261119-100000-webhook → running');
    expect(list[0].outcome).toBe('merged into run-20261119-100000-webhook → running');
    expect(list[0].preview).toBe('{"issue":{"key":"T-2","fields":{"summary":"Bug T-2"}}}');
    // text: false (a box's credential) leaves out all that the sender chose.
    const bare = await events.eventsFor('a1', { runId: runs[0].id, full: true, text: false });
    expect(bare.map(e => [e.preview, e.contentType, 'payload' in e, e.textHidden])).toEqual([['', null, false, true], ['', null, false, true], ['', null, false, true]]);
    expect(list.every(e => e.textHidden === false)).toBe(true);
    expect(bare[0].bytes).toBeGreaterThan(0);
    expect((await events.eventsFor('a1', { runId: runs[0].id, full: true })).map(e => (e.payload as { issue: { key: string } }).issue.key)).toEqual(['T-0', 'T-1', 'T-2']);
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:20Z'))).toBe('none');
  });

  /** The box is parked: not connected, status stopped. */
  async function park(on: boolean) {
    const registry = await import('../agentRegistry');
    await prisma.instance.update({ where: { id: 'box1' }, data: { status: on ? 'stopped' : 'ready' } });
    vi.mocked(registry.isInstanceAgentConnected).mockReturnValue(!on);
  }

  it('a parked box with Wake box on is asked to start, and the events wait with no run', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    await prisma.automation.update({ where: { id: 'a1' }, data: { wakeBox: true } });
    const power = await import('../boxPower');
    try {
      await park(true);
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:20Z'))).toBe('waiting');
      expect(power.requestPower).toHaveBeenCalled();
      expect(await prisma.automationRun.count({ where: { automationId: 'a1' } })).toBe(0);
      expect(await prisma.automationEvent.findMany({ select: { state: true, runId: true, reason: true } })).toEqual([{ state: 'queued', runId: null, reason: 'box_starting' }]);
      expect((await events.eventsFor('a1', { now: at('2026-11-19T10:00:30Z') }))[0].outcome).toBe('waiting (the box is starting)');
    } finally {
      await park(false);
    }
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:01:00Z'))).toBe('started');
    expect(await prisma.automationEvent.findMany({ select: { state: true, reason: true } })).toEqual([{ state: 'started', reason: null }]);
  });

  it('a parked box with Wake box off leaves the events queued, saying why, and makes no run', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    await prisma.automation.update({ where: { id: 'a1' }, data: { wakeBox: false } });
    try {
      await park(true);
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:20Z'))).toBe('waiting');
    } finally {
      await park(false);
    }
    expect(runner.startRun).not.toHaveBeenCalled();
    expect(await prisma.automationRun.count({ where: { automationId: 'a1' } })).toBe(0);
    expect(await prisma.automationEvent.findMany({ select: { state: true, runId: true, reason: true } })).toEqual([{ state: 'queued', runId: null, reason: 'box_unavailable' }]);
    expect((await events.eventsFor('a1', { now: at('2026-11-19T10:00:30Z') }))[0].outcome).toBe('waiting (the box is asleep and Wake box is off)');
    // The box is up again: the same event starts a run.
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:01:00Z'))).toBe('started');
  });

  it('a checkout still being cloned on a box that is up leaves the events queued as waiting for the checkout, not for the box', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    await prisma.project.update({ where: { id: 'p-a1' }, data: { setupStatus: 'cloning' } });
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:20Z'))).toBe('waiting');
    expect(await prisma.automationEvent.findMany({ select: { state: true, reason: true } })).toEqual([{ state: 'queued', reason: 'checkout_pending' }]);
    expect((await events.eventsFor('a1', { now: at('2026-11-19T10:00:30Z') }))[0].outcome).toBe('waiting (its checkout is still being set up)');
    await prisma.project.update({ where: { id: 'p-a1' }, data: { setupStatus: 'ready' } });
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:01:00Z'))).toBe('started');
  });

  it('a used-up run budget leaves the events queued', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    const spy = vi.spyOn(await import('./admit'), 'admitRun').mockReturnValueOnce({ kind: 'skip', reason: 'budget' });
    try {
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:20Z'))).toBe('waiting');
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.automationRun.count({ where: { automationId: 'a1' } })).toBe(0);
    expect(await prisma.automationEvent.findMany({ select: { state: true, reason: true } })).toEqual([{ state: 'queued', reason: 'budget' }]);
  });

  it('runs skipped for a wait do not count toward the hourly cap', async () => {
    const { triggerId, secret } = await hooked('a1', 0);
    const now = at('2026-11-19T10:30:00Z');
    for (let i = 0; i < 6; i++) {
      await prisma.automationRun.create({ data: { automationId: 'a1', trigger: 'webhook', scheduledFor: at(`2026-11-19T10:0${i}:00Z`), state: 'skipped', reason: 'box_concurrent', createdAt: at(`2026-11-19T10:0${i}:00Z`) } });
    }
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, now);
    expect(await scheduler.dispatchWebhookEvents('a1', now)).toBe('started');
  });

  it('a call during a run waits for it, then starts the next', async () => {
    const { triggerId, secret } = await hooked('a1', 0);
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:00Z'))).toBe('started');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-2') }, dispatch, at('2026-11-19T10:01:00Z'));
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:01:00Z'))).toBe('waiting');
    expect((await events.eventsFor('a1'))[0].outcome).toBe('waiting (a run is going; it goes into the next one)');
    await prisma.automationRun.updateMany({ where: { automationId: 'a1' }, data: { state: 'done', finishedAt: at('2026-11-19T10:05:00Z') } });
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:05:00Z'))).toBe('started');
    expect(await prisma.automationRun.count({ where: { automationId: 'a1', trigger: 'webhook' } })).toBe(2);
  });

  it('an event in the same second as the last run\'s lead still gets a run, and a log name, of its own', async () => {
    const { triggerId, secret } = await hooked('a1', 0);
    const t = at('2026-11-19T10:00:00Z');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, t);
    expect(await scheduler.dispatchWebhookEvents('a1', t)).toBe('started');
    await prisma.automationRun.updateMany({ where: { automationId: 'a1' }, data: { state: 'done', finishedAt: t } });
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-2') }, dispatch, t);
    expect(await scheduler.dispatchWebhookEvents('a1', t)).toBe('started');
    const runs = await prisma.automationRun.findMany({ where: { automationId: 'a1' }, orderBy: { scheduledFor: 'asc' } });
    expect(runs.map(r => r.scheduledFor.getTime() - t.getTime())).toEqual([0, 1000]);
    const { runLogName } = await import('./runLog');
    expect(runs.map(r => runLogName(r))).toEqual(['run-20261119-100000-webhook', 'run-20261119-100001-webhook']);
  });

  it('stops at the hourly cap of webhook runs and says so', async () => {
    const { triggerId, secret } = await hooked('a1', 0);
    const now = at('2026-11-19T10:30:00Z');
    for (let i = 0; i < 6; i++) {
      await prisma.automationRun.create({ data: { automationId: 'a1', trigger: 'webhook', scheduledFor: at(`2026-11-19T10:0${i}:00Z`), state: 'done', createdAt: at(`2026-11-19T10:0${i}:00Z`) } });
    }
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, now);
    expect(await scheduler.dispatchWebhookEvents('a1', now)).toBe('waiting');
    expect((await events.eventsFor('a1', { now, webhookRunsPerHour: 6 }))[0].outcome).toBe('waiting (the hourly cap on webhook runs is reached)');
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T11:00:30Z'))).toBe('started');
  });

  it('a paused automation records the call as skipped; a disabled one refuses it', async () => {
    const { triggerId, secret } = await hooked('a1');
    await prisma.automation.update({ where: { id: 'a1' }, data: { pausedReason: 'failures' } });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 202, body: { status: 'skipped', reason: 'paused' } });
    expect((await events.eventsFor('a1'))[0].outcome).toBe('skipped: the automation was paused');
    expect(dispatch).not.toHaveBeenCalled();
    await prisma.automation.update({ where: { id: 'a1' }, data: { pausedReason: null, enabled: false } });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-2') }, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 409 });
  });

  it('events queued before the owner disabled it are skipped, not run', async () => {
    const { triggerId, secret } = await hooked('a1', 0);
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    await prisma.automation.update({ where: { id: 'a1' }, data: { enabled: false } });
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:01Z'))).toBe('none');
    expect((await events.eventsFor('a1'))[0].outcome).toBe('skipped: the automation was disabled');
    expect(runner.startRun).not.toHaveBeenCalled();
  });

  it('rotate: the old secret is refused and the new one works; revoke: the URL is gone and its secret deleted', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    const rotated = await hooks.rotateWebhookTrigger('u1', triggerId);
    const fresh = rotated.url.split('/').pop()!;
    expect(fresh).not.toBe(secret);
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 401 });
    expect(await hooks.receiveCall({ triggerId, pathSecret: fresh, headers: json, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 202 });
    // A signature with the new secret: the cached old secret is not used.
    const t = Math.floor(now.getTime() / 1000);
    expect(await hooks.receiveCall({ triggerId, headers: { ...json, 'x-termag-signature': `t=${t},v1=${hooks.signBody(fresh, t, jira('T-2'))}` }, body: jira('T-2') }, dispatch, now)).toMatchObject({ status: 202 });
    await hooks.revokeWebhookTrigger('u1', triggerId, now);
    expect(await hooks.receiveCall({ triggerId, pathSecret: fresh, headers: json, body: jira('T-3') }, dispatch, now)).toMatchObject({ status: 404 });
    expect(await prisma.userCredential.count({ where: { provider: `awt-${triggerId}` } })).toBe(0);
    expect(await hooks.revealUrl('u1', { id: triggerId, secretHash: null })).toBeNull();
    expect(await prisma.automationEvent.count({ where: { automationId: 'a1' } })).toBe(2);
  });

  it('revoked webhooks count toward the cap, and one can always be removed to make room', async () => {
    const { addTriggerFor, deleteTriggerFor, revokeTriggerFor } = await import('../../routes/automations');
    const user = (await prisma.user.findUniqueOrThrow({ where: { id: 'u1' } })) as unknown as Express.User;
    const ids = [(await hooked('a1')).triggerId];
    for (let i = 0; i < 4; i++) ids.push((await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null })).triggerId);
    for (const tid of ids) expect(await revokeTriggerFor(user, 'a1', tid)).toMatchObject({ status: 200 });
    // Five revoked: the cap is full, and nothing can start a run.
    expect(await addTriggerFor(user, 'a1', { kind: 'webhook' })).toMatchObject({ status: 409, body: { code: 'trigger_limit' } });
    // A revoked one goes while another trigger remains, which makes room.
    expect(await deleteTriggerFor(user, 'a1', ids[0])).toMatchObject({ status: 200, body: { removed: true } });
    const added = await addTriggerFor(user, 'a1', { kind: 'webhook' });
    expect(added).toMatchObject({ status: 201 });
    const live = (added.body as { triggerId: string }).triggerId;
    // The live one is the only trigger that can start a run: it stays (revoke it instead), and the revoked ones may go.
    expect(await deleteTriggerFor(user, 'a1', live)).toMatchObject({ status: 409, body: { code: 'last_trigger' } });
    for (const tid of ids.slice(1)) expect(await deleteTriggerFor(user, 'a1', tid)).toMatchObject({ status: 200 });
    expect(await prisma.automationTrigger.findMany({ where: { automationId: 'a1' }, select: { id: true } })).toEqual([{ id: live }]);
  });

  it('two overlapping deletes of an automation\'s last two triggers leave one', async () => {
    const { deleteTriggerFor } = await import('../../routes/automations');
    const user = (await prisma.user.findUniqueOrThrow({ where: { id: 'u1' } })) as unknown as Express.User;
    const a = (await hooked('a1')).triggerId;
    const b = (await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null })).triggerId;
    const answers = await Promise.all([deleteTriggerFor(user, 'a1', a), deleteTriggerFor(user, 'a1', b)]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1' } })).toBe(1);
  });

  it('a delete does not deadlock with a delivery that holds the hook lock and then inserts its event', async () => {
    const a = (await hooked('a1')).triggerId;
    const b = (await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null })).triggerId;
    let deleting: Promise<unknown> = Promise.resolve();
    // receiveCall's order: the per-automation hook lock, then the event insert (which share-locks the automation row).
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'hook:a1'}))`;
      deleting = hooks.deleteWebhookTrigger('u1', a);
      await new Promise(r => setTimeout(r, 300));
      await tx.automationEvent.create({ data: { automationId: 'a1', triggerId: b, kind: 'webhook', dedupeKey: `${b}:x`, receivedAt: new Date(), payload: {}, bytes: 1, state: 'queued' } });
    });
    await expect(deleting).resolves.toBe('removed');
    expect(await prisma.automationEvent.count({ where: { automationId: 'a1' } })).toBe(1);
  });

  it('a rotate waits for a delivery that holds the hook lock, so the old URL is dead once the rotate returns', async () => {
    const { triggerId, secret } = await hooked('a1');
    let settled = false;
    let rotating: Promise<{ url: string }> = Promise.resolve({ url: '' });
    // receiveCall's order: the hook lock, the re-check against the old secret, then the event insert.
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'hook:a1'}))`;
      rotating = hooks.rotateWebhookTrigger('u1', triggerId);
      void rotating.then(() => { settled = true; }, () => { settled = true; });
      await new Promise(r => setTimeout(r, 300));
      expect(settled).toBe(false);
      await tx.automationEvent.create({ data: { automationId: 'a1', triggerId, kind: 'webhook', dedupeKey: `${triggerId}:x`, receivedAt: new Date(), payload: {}, bytes: 1, state: 'queued' } });
    });
    const minted = await rotating;
    // The call was accepted before the rotate returned; from then on only the new secret works.
    expect(await prisma.automationEvent.count({ where: { automationId: 'a1' } })).toBe(1);
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-2') }, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 401 });
    const fresh = minted.url.split('/').pop()!;
    expect(await hooks.receiveCall({ triggerId, pathSecret: fresh, headers: json, body: jira('T-3') }, dispatch, at('2026-11-19T10:00:01Z'))).toMatchObject({ status: 202 });
  });

  it('a full backlog answers 429 and stores nothing', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    await prisma.automationEvent.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({ automationId: 'a1', triggerId, kind: 'webhook', dedupeKey: `k${i}`, receivedAt: now, payload: {}, bytes: 2, state: 'queued' })),
    });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 429, body: { code: 'backlog_full' } });
    expect(await prisma.automationEvent.count()).toBe(200);
  });

  it('reads a malformed body of many quotes in linear time', () => {
    const body = Buffer.from(`{"a":${'"\\'.repeat(30000)}`);
    const t = Date.now();
    expect(hooks.payloadOf(body, 'application/json')).toEqual({ text: body.toString('utf8') });
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('keeps a JSON integer beyond the safe range exact, as its digits in a string, and leaves the others alone', async () => {
    const { triggerId, secret } = await hooked('a1');
    const body = Buffer.from('{"id":12345678901234567890,"neg":-9007199254740993,"safe":9007199254740991,"f":1.5,"s":"12345678901234567890","list":[9007199254740993]}');
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body }, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 202 });
    const [e] = await prisma.automationEvent.findMany({ select: { payload: true } });
    expect(e.payload).toEqual({ id: '12345678901234567890', neg: '-9007199254740993', safe: 9007199254740991, f: 1.5, s: '12345678901234567890', list: ['9007199254740993'] });
  });

  it('stores a body with a null byte, in JSON or in text, instead of failing', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: Buffer.from('{"a":"x\\u0000y","k\\u0000":1}') }, dispatch, now)).toMatchObject({ status: 202 });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: { 'content-type': 'text/plain' }, body: Buffer.from('disk\u0000 full') }, dispatch, now)).toMatchObject({ status: 202 });
    expect(await prisma.automationEvent.count()).toBe(2);
  });

  it('counts the events a paused automation keeps toward the backlog cap', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    await prisma.automation.update({ where: { id: 'a1' }, data: { pausedReason: 'consecutive_failures' } });
    await prisma.automationEvent.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({ automationId: 'a1', triggerId, kind: 'webhook', dedupeKey: `k${i}`, receivedAt: now, payload: {}, bytes: 2, state: 'skipped', reason: 'paused' })),
    });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 429 });
  });

  it('answers a repeat of an accepted delivery with 200 duplicate even when the backlog is full', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    const first = { triggerId, pathSecret: secret, headers: { ...json, 'x-atlassian-webhook-identifier': 'd-1' }, body: jira('T-1') };
    expect(await hooks.receiveCall(first, dispatch, now)).toMatchObject({ status: 202 });
    await prisma.automationEvent.createMany({
      data: Array.from({ length: 199 }, (_, i) => ({ automationId: 'a1', triggerId, kind: 'webhook', dedupeKey: `k${i}`, receivedAt: now, payload: {}, bytes: 2, state: 'queued' })),
    });
    expect(await hooks.receiveCall(first, dispatch, now)).toMatchObject({ status: 200, body: { status: 'duplicate' } });
  });

  it('concurrent calls never take the backlog past its cap', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    await prisma.automationEvent.createMany({
      data: Array.from({ length: 198 }, (_, i) => ({ automationId: 'a1', triggerId, kind: 'webhook', dedupeKey: `k${i}`, receivedAt: now, payload: {}, bytes: 2, state: 'queued' })),
    });
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira(`C-${i}`) }, dispatch, now)));
    expect(answers.filter(a => a.status === 202)).toHaveLength(2);
    expect(await prisma.automationEvent.count({ where: { state: 'queued' } })).toBe(200);
  });

  it('events accepted before a revoke or a delete never start a run', async () => {
    const { triggerId, secret } = await hooked('a1');
    const live = await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null });
    const liveSecret = live.url.split('/').pop()!;
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    await hooks.receiveCall({ triggerId: live.triggerId, pathSecret: liveSecret, headers: json, body: jira('T-2') }, dispatch, at('2026-11-19T10:00:01Z'));
    await hooks.revokeWebhookTrigger('u1', triggerId);
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:30Z'))).toBe('started');
    const rows = await prisma.automationEvent.findMany({ orderBy: { receivedAt: 'asc' }, select: { triggerId: true, state: true, reason: true } });
    expect(rows).toEqual([{ triggerId, state: 'skipped', reason: 'revoked' }, { triggerId: live.triggerId, state: 'started', reason: null }]);
  });

  it('a webhook run the runner refuses as outdated gives its events back', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    vi.mocked(runner.startRun).mockResolvedValueOnce({ kind: 'failed', reason: 'runner_outdated', error: 'old' } as never);
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:30Z'))).toBe('waiting');
    expect(await prisma.automationEvent.findMany({ select: { state: true, runId: true, reason: true } })).toEqual([{ state: 'queued', runId: null, reason: 'runner_outdated' }]);
  });

  it('a launch the runner refused as outdated is not tried again at every dispatch, but after a pause', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    vi.mocked(runner.startRun).mockClear();
    vi.mocked(runner.startRun).mockResolvedValue({ kind: 'failed', reason: 'runner_outdated', error: 'old' } as never);
    try {
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:30Z'))).toBe('waiting');
      // The refusal is stamped with the real clock; the test's clock is fixed.
      await prisma.automationRun.updateMany({ data: { finishedAt: at('2026-11-19T10:00:31Z') } });
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:01:00Z'))).toBe('waiting');
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:02:00Z'))).toBe('waiting');
      expect(runner.startRun).toHaveBeenCalledTimes(1);
      expect(await prisma.automationRun.count({ where: { automationId: 'a1', state: 'skipped', reason: 'runner_outdated' } })).toBe(1);
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:20:00Z'))).toBe('waiting');
      expect(runner.startRun).toHaveBeenCalledTimes(2);
    } finally {
      vi.mocked(runner.startRun).mockResolvedValue({ kind: 'started', workstreamId: 'w1', workstream: 'run-x', branch: 'automation/x' } as never);
    }
  });

  it('a run ending starts the follow-up after a delay, so an interrupted run queues its notes first', async () => {
    const { runFinished } = await import('./runFinished');
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      runFinished('a1');
      expect(timer).toHaveBeenCalledWith(expect.any(Function), scheduler.RUN_END_DISPATCH_DELAY_MS);
    } finally {
      timer.mockRestore();
    }
  });

  it('the paused calls stop counting once the automation is resumed', async () => {
    const { triggerId, secret } = await hooked('a1');
    const now = at('2026-11-19T10:00:00Z');
    await prisma.automationEvent.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({ automationId: 'a1', triggerId, kind: 'webhook', dedupeKey: `k${i}`, receivedAt: now, payload: {}, bytes: 2, state: 'skipped', reason: 'paused' })),
    });
    expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, now)).toMatchObject({ status: 202 });
  });

  it('events a skipped run gives back are not restored when their webhook was revoked meanwhile', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    const run = await prisma.automationRun.create({ data: { automationId: 'a1', trigger: 'webhook', scheduledFor: at('2026-11-19T10:00:30Z'), state: 'skipped', reason: 'box_concurrent' } });
    await prisma.automationEvent.updateMany({ data: { state: 'merged', runId: run.id } });
    await hooks.revokeWebhookTrigger('u1', triggerId);
    await prisma.$transaction(tx => scheduler.giveBackEvents(tx, run.id, 'box_concurrent'));
    expect(await prisma.automationEvent.findMany({ select: { state: true, reason: true } })).toEqual([{ state: 'skipped', reason: 'revoked' }]);
  });

  it('the dispatcher skips queued events whose webhook is revoked or gone, even when they were queued some other way', async () => {
    const { triggerId } = await hooked('a1');
    const live = await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null });
    const base = { automationId: 'a1', kind: 'webhook', receivedAt: at('2026-11-19T10:00:00Z'), payload: {}, bytes: 2, state: 'queued' };
    await prisma.automationEvent.createMany({ data: [
      { ...base, triggerId, dedupeKey: 'k1' }, { ...base, triggerId: null, dedupeKey: 'k2' }, { ...base, triggerId: live.triggerId, dedupeKey: 'k3' },
    ] });
    await prisma.automationTrigger.update({ where: { id: triggerId }, data: { secretHash: null, revokedAt: at('2026-11-19T09:00:00Z') } });
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:30Z'))).toBe('started');
    const rows = await prisma.automationEvent.findMany({ orderBy: { dedupeKey: 'asc' }, select: { dedupeKey: true, state: true, reason: true } });
    expect(rows).toEqual([{ dedupeKey: 'k1', state: 'skipped', reason: 'revoked' }, { dedupeKey: 'k2', state: 'skipped', reason: 'revoked' }, { dedupeKey: 'k3', state: 'started', reason: null }]);
  });

  it('a call that passed the checks before a revoke is not stored once the revoke has committed', async () => {
    const { triggerId, secret } = await hooked('a1');
    // The revoke commits between the call's checks and its insert.
    // The duplicate check is the call's last read before the insert.
    const real = prisma.$executeRaw.bind(prisma);
    const spy = vi.spyOn(prisma, '$executeRaw').mockImplementationOnce((async (...args: Parameters<typeof real>) => {
      const row = await real(...args);
      await hooks.revokeWebhookTrigger('u1', triggerId);
      return row;
    }) as never);
    try {
      expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 404 });
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.automationEvent.count()).toBe(0);
  });

  it('a repeat answers 200 duplicate and is counted on the event it repeats, which Events shows', async () => {
    const { triggerId, secret } = await hooked('a1');
    const first = { triggerId, pathSecret: secret, headers: json, body: Buffer.from('{"issue":"T-1"}') };
    expect(await hooks.receiveCall(first, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 202 });
    expect(await hooks.receiveCall(first, dispatch, at('2026-11-19T10:01:00Z'))).toMatchObject({ status: 200, body: { status: 'duplicate' } });
    expect(await hooks.receiveCall(first, dispatch, at('2026-11-19T10:02:00Z'))).toMatchObject({ status: 200, body: { status: 'duplicate' } });
    expect(await prisma.automationEvent.count()).toBe(1);
    const [e] = await events.eventsFor('a1', { full: false });
    expect(e).toMatchObject({ repeats: 2, lastRepeatAt: '2026-11-19T10:02:00.000Z' });
  });

  it('a repeat that finishes late never moves lastRepeatAt back', async () => {
    const { triggerId, secret } = await hooked('a1');
    const call = { triggerId, pathSecret: secret, headers: { ...json, 'idempotency-key': 'k1' }, body: Buffer.from('{"issue":"T-1"}') };
    await hooks.receiveCall(call, dispatch, at('2026-11-19T10:00:00Z'));
    await hooks.receiveCall(call, dispatch, at('2026-11-19T10:05:00Z'));
    await hooks.receiveCall(call, dispatch, at('2026-11-19T10:01:00Z'));
    const [e] = await events.eventsFor('a1', { full: false });
    expect(e).toMatchObject({ repeats: 2, lastRepeatAt: '2026-11-19T10:05:00.000Z' });
  });

  it('overlapping adds at four webhooks make one more, not two', async () => {
    const { addTriggerFor } = await import('../../routes/automations');
    const user = (await prisma.user.findUniqueOrThrow({ where: { id: 'u1' } })) as unknown as Express.User;
    await hooked('a1');
    for (let i = 0; i < 3; i++) await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null });
    const answers = await Promise.all([addTriggerFor(user, 'a1', { kind: 'webhook' }), addTriggerFor(user, 'a1', { kind: 'webhook' }), addTriggerFor(user, 'a1', { kind: 'webhook' })]);
    expect(answers.map(r => r.status).sort()).toEqual([201, 409, 409]);
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1', kind: 'webhook' } })).toBe(5);
  });

  it('the triggers of all kinds stay within the cap: a PATCH of schedules counts the webhooks it keeps, and an add counts the schedules', async () => {
    const { updateAutomationFor, addTriggerFor } = await import('../../routes/automations');
    const user = (await prisma.user.findUniqueOrThrow({ where: { id: 'u1' } })) as unknown as Express.User;
    await hooked('a1');
    for (let i = 0; i < 4; i++) await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null });
    const schedules = (n: number) => Array.from({ length: n }, (_, i) => `schedule[0 ${i} * * *] tz=UTC`);
    // Five webhooks are kept, so 20 schedules would make 25 rows.
    expect(await updateAutomationFor(user, 'a1', { triggers: schedules(20) })).toMatchObject({ status: 400, body: { error: 'at most 20 triggers' } });
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1' } })).toBe(5);
    expect(await updateAutomationFor(user, 'a1', { triggers: schedules(15) })).toMatchObject({ status: 200 });
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1' } })).toBe(20);
    // A sixth webhook is refused by its own cap; with one removed, the 20 rows leave no room for another kind.
    const [gone] = await prisma.automationTrigger.findMany({ where: { automationId: 'a1', kind: 'webhook' }, select: { id: true } });
    await prisma.automationTrigger.delete({ where: { id: gone.id } });
    await prisma.automationTrigger.create({ data: { automationId: 'a1', kind: 'schedule', spec: 'schedule[30 9 * * *] tz=UTC', cron: '30 9 * * *', timezone: 'UTC', nextRunAt: at('2026-11-20T09:00:00Z') } });
    expect(await addTriggerFor(user, 'a1', { kind: 'webhook' })).toMatchObject({ status: 409, body: { code: 'trigger_limit' } });
  });

  it('a webhook being made is not a row until its secret is sealed, and a failed seal leaves none', async () => {
    await prisma.project.create({ data: { id: 'p-a1', name: 'a1', userId: 'u1', instanceId: 'box1', kind: 'automation' } });
    await prisma.automation.create({ data: { id: 'a1', projectId: 'p-a1', userId: 'u1', prompt: 'triage it' } });
    // A save of the automation's triggers reads the rows as they are while the KMS call runs.
    let seen = -1;
    sealHook.run = async () => { seen = await prisma.automationTrigger.count({ where: { automationId: 'a1', kind: 'webhook' } }); };
    try {
      await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null });
    } finally {
      sealHook.run = null;
    }
    expect(seen).toBe(0);
    sealHook.run = async () => { throw new Error('kms down'); };
    try {
      await expect(hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null })).rejects.toThrow('kms down');
    } finally {
      sealHook.run = null;
    }
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1', kind: 'webhook' } })).toBe(1);
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1', kind: 'webhook', secretHash: null } })).toBe(0);
  });

  it('a PATCH that empties the schedules is refused when the webhook it relied on was revoked after it read the automation', async () => {
    const { updateAutomationFor } = await import('../../routes/automations');
    const user = (await prisma.user.findUniqueOrThrow({ where: { id: 'u1' } })) as unknown as Express.User;
    const { triggerId } = await hooked('a1');
    await prisma.automationTrigger.create({ data: { automationId: 'a1', kind: 'schedule', spec: 'schedule[0 9 * * *] tz=UTC', cron: '0 9 * * *', timezone: 'UTC', nextRunAt: at('2026-11-20T09:00:00Z') } });
    // The revoke commits after the PATCH has read the automation (the box lookup that follows its read is the second).
    const real = prisma.instance.findUnique.bind(prisma.instance);
    let reads = 0;
    const spy = vi.spyOn(prisma.instance, 'findUnique').mockImplementation((async (args: Parameters<typeof real>[0]) => {
      if (++reads === 2) await hooks.revokeWebhookTrigger('u1', triggerId);
      return real(args);
    }) as never);
    try {
      expect(await updateAutomationFor(user, 'a1', { triggers: [] })).toMatchObject({ status: 400, body: { code: 'last_trigger' } });
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1', kind: 'schedule' } })).toBe(1);
  });

  it('with automation-incoming-webhooks-enabled off, a call, add, rotate and create-with-webhook are refused; revoke, remove and the URL still work', async () => {
    const { addTriggerFor, createAutomationFor, rotateTriggerFor, revokeTriggerFor, triggerUrlFor, deleteTriggerFor } = await import('../../routes/automations');
    const user = (await prisma.user.findUniqueOrThrow({ where: { id: 'u1' } })) as unknown as Express.User;
    const { triggerId, secret } = await hooked('a1');
    const second = (await hooks.addWebhookTrigger('u1', 'a1', { spec: 'webhook', settleSeconds: null })).triggerId;
    const ld = await import('../featureFlags');
    vi.mocked(ld.boolVariation).mockImplementation((async (key: string) => key !== 'automation-incoming-webhooks-enabled') as never);
    try {
      expect(await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 409, body: { code: 'webhooks_off' } });
      expect(await prisma.automationEvent.count()).toBe(0);
      expect(await addTriggerFor(user, 'a1', { kind: 'webhook' })).toMatchObject({ status: 403, body: { code: 'incoming_webhooks_disabled' } });
      expect(await rotateTriggerFor(user, 'a1', triggerId)).toMatchObject({ status: 403, body: { code: 'incoming_webhooks_disabled' } });
      expect(await createAutomationFor(user, { name: 'made', prompt: 'p', instanceId: 'box1', triggers: ['webhook'] })).toMatchObject({ status: 403, body: { code: 'incoming_webhooks_disabled' } });
      expect(await prisma.project.count({ where: { name: 'made' } })).toBe(0);
      // Closing one stays possible.
      expect(await triggerUrlFor(user, 'a1', triggerId)).toMatchObject({ status: 200 });
      expect(await revokeTriggerFor(user, 'a1', triggerId)).toMatchObject({ status: 200 });
      expect(await deleteTriggerFor(user, 'a1', second)).toMatchObject({ status: 409 });
    } finally {
      vi.mocked(ld.boolVariation).mockResolvedValue(true);
    }
    expect(await hooks.receiveCall({ triggerId: second, pathSecret: (await hooks.revealUrl('u1', (await prisma.automationTrigger.findUniqueOrThrow({ where: { id: second } })))!).split('/').pop()!, headers: json, body: jira('T-2') }, dispatch, at('2026-11-19T10:00:00Z'))).toMatchObject({ status: 202 });
  });

  it('with automations off for the owner (or the flag source down), the events stay queued and no run is made', async () => {
    const { triggerId, secret } = await hooked('a1');
    await hooks.receiveCall({ triggerId, pathSecret: secret, headers: json, body: jira('T-1') }, dispatch, at('2026-11-19T10:00:00Z'));
    const ld = await import('../featureFlags');
    vi.mocked(ld.boolVariation).mockResolvedValue(false);
    try {
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:00:30Z'))).toBe('waiting');
      // The refusal is stamped with the real clock; the test's clock is fixed.
      await prisma.automationRun.updateMany({ data: { finishedAt: at('2026-11-19T10:00:31Z') } });
      expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:01:00Z'))).toBe('waiting');
    } finally {
      vi.mocked(ld.boolVariation).mockResolvedValue(true);
    }
    expect(await prisma.automationRun.count({ where: { automationId: 'a1' } })).toBe(0);
    expect(await prisma.automationEvent.findMany({ select: { state: true, runId: true, reason: true } })).toEqual([{ state: 'queued', runId: null, reason: 'flag_off' }]);
    expect(await scheduler.dispatchWebhookEvents('a1', at('2026-11-19T10:02:00Z'))).toBe('started');
  });

});
