/**
 * The triggers release against a real Postgres (
 * "Triggers", "Migration"): the backfill is idempotent and safe beside a
 * second process doing it, an occurrence an older orchestrator already ran
 * collides on the run's unique key and runs once, the scheduler writes its
 * advance back to the legacy columns the older one reads, and two schedule
 * triggers in the same minute make one run. The in-memory fakes can't show
 * the unique keys or the NOT EXISTS of the backfill's query.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_triggers_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_triggers_${process.pid}$1`); });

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

describe.skipIf(!adminUrl)('automation triggers, against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let store: typeof import('./triggerStore');
  let scheduler: typeof import('./scheduler');
  let runner: typeof import('./runner');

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
    store = await import('./triggerStore');
    scheduler = await import('./scheduler');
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
    await prisma.automationRun.deleteMany({});
    await prisma.automationTrigger.deleteMany({});
    await prisma.automation.deleteMany({});
    await prisma.project.deleteMany({});
  });

  /** An automation as the release before triggers left it: the legacy columns, no trigger row. */
  async function legacyAutomation(id: string, fields: { schedule: string | null; timezone?: string; lastOccurrence?: Date; nextRunAt?: Date | null }) {
    await prisma.project.create({ data: { id: `p-${id}`, name: id, userId: 'u1', instanceId: 'box1', kind: 'automation' } });
    return prisma.automation.create({
      data: {
        id, projectId: `p-${id}`, userId: 'u1', prompt: 'do it', schedule: fields.schedule, timezone: fields.schedule ? (fields.timezone ?? 'UTC') : null,
        lastOccurrence: fields.lastOccurrence ?? null, nextRunAt: fields.nextRunAt ?? null, createdAt: new Date('2026-10-01T00:00:00Z'),
      },
    });
  }

  it('backfills each automation with a schedule once, even with two processes at it, and leaves one without alone', async () => {
    await legacyAutomation('a1', { schedule: '0 9 * * 1-5', timezone: 'Europe/Paris', lastOccurrence: new Date('2026-10-20T07:00:00Z'), nextRunAt: new Date('2026-10-21T07:00:00Z') });
    await legacyAutomation('a2', { schedule: '*/30 * * * *' });
    await legacyAutomation('a3', { schedule: null });
    const made = await Promise.all([store.backfillScheduleTriggers(), store.backfillScheduleTriggers()]);
    expect(made[0] + made[1]).toBe(2);
    const rows = await prisma.automationTrigger.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map(r => r.id)).toEqual(['sched-a1', 'sched-a2']);
    expect(rows[0]).toMatchObject({
      automationId: 'a1', kind: 'schedule', spec: 'schedule[0 9 * * 1-5] tz=Europe/Paris', cron: '0 9 * * 1-5', timezone: 'Europe/Paris',
      lastOccurrence: new Date('2026-10-20T07:00:00Z'), nextRunAt: new Date('2026-10-21T07:00:00Z'),
    });
    expect(await store.backfillScheduleTriggers()).toBe(0);
    expect(await prisma.automationTrigger.count()).toBe(2);
  });

  it('runs an occurrence an older orchestrator already ran exactly once: the new pass collides on the run key and only advances', async () => {
    const now = new Date('2026-10-20T09:00:30Z');
    await legacyAutomation('a1', { schedule: '*/30 * * * *', lastOccurrence: new Date('2026-10-20T08:30:00Z'), nextRunAt: new Date('2026-10-20T09:00:00Z') });
    await store.backfillScheduleTriggers();
    // The older process got there first: its row for 09:00, keyed as it always was.
    await prisma.automationRun.create({ data: { automationId: 'a1', trigger: 'schedule', scheduledFor: new Date('2026-10-20T09:00:00Z'), state: 'running', startedAt: now } });
    expect(await scheduler.startDue(now)).toBe(0);
    expect(runner.startRun).not.toHaveBeenCalled();
    expect(await prisma.automationRun.count({ where: { automationId: 'a1' } })).toBe(1);
    expect(await prisma.automationTrigger.findUnique({ where: { id: 'sched-a1' } })).toMatchObject({ lastOccurrence: new Date('2026-10-20T09:00:00Z'), nextRunAt: new Date('2026-10-20T09:30:00Z') });
    // What the older process reads next: the same advance on its columns.
    expect(await prisma.automation.findUnique({ where: { id: 'a1' } })).toMatchObject({ schedule: '*/30 * * * *', timezone: 'UTC', lastOccurrence: new Date('2026-10-20T09:00:00Z'), nextRunAt: new Date('2026-10-20T09:30:00Z') });
  });

  it('a new pass first, then an older one: the older one collides the same way', async () => {
    const now = new Date('2026-10-20T09:00:30Z');
    await legacyAutomation('a1', { schedule: '*/30 * * * *', lastOccurrence: new Date('2026-10-20T08:30:00Z'), nextRunAt: new Date('2026-10-20T09:00:00Z') });
    await store.backfillScheduleTriggers();
    expect(await scheduler.startDue(now)).toBe(1);
    // The older scheduler's own insert for the occurrence it would enumerate from its (stale) columns.
    await expect(prisma.automationRun.create({ data: { automationId: 'a1', trigger: 'schedule', scheduledFor: new Date('2026-10-20T09:00:00Z'), state: 'pending' } }))
      .rejects.toMatchObject({ code: 'P2002' });
  });

  it('enumerates as before: older occurrences missed, the newest run, next and last written to the trigger and the columns', async () => {
    const now = new Date('2026-10-20T09:00:30Z');
    await legacyAutomation('a1', { schedule: '0 9 * * 1-5', lastOccurrence: new Date('2026-10-16T09:00:00Z'), nextRunAt: new Date('2026-10-19T09:00:00Z') });
    await store.backfillScheduleTriggers();
    expect(await scheduler.startDue(now)).toBe(1);
    const runs = await prisma.automationRun.findMany({ where: { automationId: 'a1' }, orderBy: { scheduledFor: 'asc' } });
    expect(runs.map(r => [r.scheduledFor.toISOString(), r.trigger, r.state, r.reason])).toEqual([
      ['2026-10-19T09:00:00.000Z', 'schedule', 'skipped', 'missed'],
      ['2026-10-20T09:00:00.000Z', 'schedule', 'running', null],
    ]);
    expect(await prisma.automation.findUnique({ where: { id: 'a1' } })).toMatchObject({ lastOccurrence: new Date('2026-10-20T09:00:00Z'), nextRunAt: new Date('2026-10-21T09:00:00Z') });
  });

  it('two schedule triggers that fire in the same minute make one run; the columns carry the first trigger and the soonest next run', async () => {
    const now = new Date('2026-10-24T12:00:30Z'); // a Saturday
    await legacyAutomation('a1', { schedule: '0 12 * * *', lastOccurrence: new Date('2026-10-23T12:00:00Z'), nextRunAt: new Date('2026-10-24T12:00:00Z') });
    await store.backfillScheduleTriggers();
    await prisma.automationTrigger.create({ data: { automationId: 'a1', kind: 'schedule', spec: 'schedule[0 12 * * 6] tz=UTC', cron: '0 12 * * 6', timezone: 'UTC', lastOccurrence: new Date('2026-10-17T12:00:00Z'), nextRunAt: new Date('2026-10-24T12:00:00Z'), createdAt: new Date('2026-10-23T00:00:00Z') } });
    expect(await scheduler.startDue(now)).toBe(1);
    expect(await prisma.automationRun.count({ where: { automationId: 'a1', state: { not: 'skipped' } } })).toBe(1);
    expect(await prisma.automation.findUnique({ where: { id: 'a1' } })).toMatchObject({ schedule: '0 12 * * *', lastOccurrence: new Date('2026-10-24T12:00:00Z'), nextRunAt: new Date('2026-10-25T12:00:00Z') });
  });

  it('two triggers due in one late pass make one run, the newest; the other is missed, as one schedule\'s older occurrence is', async () => {
    const now = new Date('2026-10-20T09:10:30Z');
    await legacyAutomation('a1', { schedule: '0 9 * * *', lastOccurrence: new Date('2026-10-19T09:00:00Z'), nextRunAt: new Date('2026-10-20T09:00:00Z') });
    await store.backfillScheduleTriggers();
    await prisma.automationTrigger.create({ data: { automationId: 'a1', kind: 'schedule', spec: 'schedule[5 9 * * *] tz=UTC', cron: '5 9 * * *', timezone: 'UTC', lastOccurrence: new Date('2026-10-19T09:05:00Z'), nextRunAt: new Date('2026-10-20T09:05:00Z'), createdAt: new Date('2026-10-02T00:00:00Z') } });
    expect(await scheduler.startDue(now)).toBe(1);
    expect(runner.startRun).toHaveBeenCalledTimes(1);
    const runs = await prisma.automationRun.findMany({ where: { automationId: 'a1' }, orderBy: { scheduledFor: 'asc' } });
    expect(runs.map(r => [r.scheduledFor.toISOString(), r.state, r.reason])).toEqual([
      ['2026-10-20T09:00:00.000Z', 'skipped', 'missed'],
      ['2026-10-20T09:05:00.000Z', 'running', null],
    ]);
    // Both triggers advanced past the pass.
    expect((await prisma.automationTrigger.findMany({ where: { automationId: 'a1' } })).map(t => t.nextRunAt?.toISOString()).sort()).toEqual(['2026-10-21T09:00:00.000Z', '2026-10-21T09:05:00.000Z']);
  });

  it('never picks up an automation with no schedule trigger', async () => {
    await legacyAutomation('a1', { schedule: null });
    await store.backfillScheduleTriggers();
    expect(await scheduler.startDue(new Date())).toBe(0);
    expect(await prisma.automationRun.count()).toBe(0);
  });

  it('replaceTriggers keeps a same-spec trigger by id, drops the rest, adds new ones after it, and restarts the clocks', async () => {
    await legacyAutomation('a1', { schedule: '0 9 * * *', lastOccurrence: new Date('2026-10-01T09:00:00Z') });
    await store.backfillScheduleTriggers();
    const now = new Date('2026-10-20T10:00:00Z');
    const { parseTriggerList } = await import('./triggers');
    const list = parseTriggerList(['schedule[0 9 * * *] tz=UTC', 'schedule[0 12 * * 6] tz=UTC']);
    if (!list.ok) throw new Error(list.error);
    const legacy = await prisma.$transaction(tx => store.replaceTriggers(tx, 'a1', list.triggers, now));
    const rows = await prisma.automationTrigger.findMany({ where: { automationId: 'a1' }, orderBy: { createdAt: 'asc' } });
    expect(rows.map(r => r.spec)).toEqual(['schedule[0 9 * * *] tz=UTC', 'schedule[0 12 * * 6] tz=UTC']);
    expect(rows[0].id).toBe('sched-a1');
    expect(rows.every(r => r.lastOccurrence?.getTime() === now.getTime())).toBe(true);
    expect(legacy).toEqual({ schedule: '0 9 * * *', timezone: 'UTC', lastOccurrence: now, nextRunAt: new Date('2026-10-21T09:00:00Z') });
    const again = parseTriggerList(['schedule[0 12 * * 6] tz=UTC']);
    if (!again.ok) throw new Error(again.error);
    expect(await prisma.$transaction(tx => store.replaceTriggers(tx, 'a1', again.triggers, now))).toMatchObject({ schedule: '0 12 * * 6' });
    expect(await prisma.automationTrigger.count({ where: { automationId: 'a1' } })).toBe(1);
  });

  it('replaceTriggers leaves a trigger of another kind alone', async () => {
    await legacyAutomation('a1', { schedule: '0 9 * * *' });
    await store.backfillScheduleTriggers();
    await prisma.automationTrigger.create({ data: { id: 'other1', automationId: 'a1', kind: 'other', spec: 'other' } });
    const { parseTriggerList } = await import('./triggers');
    const list = parseTriggerList(['schedule[0 12 * * 6] tz=UTC']);
    if (!list.ok) throw new Error(list.error);
    await prisma.$transaction(tx => store.replaceTriggers(tx, 'a1', list.triggers, new Date('2026-10-20T10:00:00Z')));
    const rows = await prisma.automationTrigger.findMany({ where: { automationId: 'a1' }, orderBy: { createdAt: 'asc' } });
    expect(rows.map(r => r.kind).sort()).toEqual(['other', 'schedule']);
    expect(rows.find(r => r.kind === 'schedule')?.spec).toBe('schedule[0 12 * * 6] tz=UTC');
  });

  it('a null schedule becomes NEVER_SCHEDULE: the older client reads every row, and nothing ever runs it', async () => {
    await legacyAutomation('a1', { schedule: null });
    await store.backfillScheduleTriggers();
    expect(await prisma.automation.findUnique({ where: { id: 'a1' } })).toMatchObject({ schedule: store.NEVER_SCHEDULE, timezone: 'UTC', nextRunAt: null });
    expect(await prisma.automationTrigger.count()).toBe(0);
    // A save that leaves no schedule writes the same.
    const { parseTriggerList } = await import('./triggers');
    await legacyAutomation('a2', { schedule: '0 9 * * *' });
    await store.backfillScheduleTriggers();
    const none = parseTriggerList([]);
    if (!none.ok) throw new Error(none.error);
    expect(await prisma.$transaction(tx => store.replaceTriggers(tx, 'a2', none.triggers, new Date()))).toEqual({ schedule: store.NEVER_SCHEDULE, timezone: 'UTC', lastOccurrence: null, nextRunAt: null });
    expect(await scheduler.startDue(new Date())).toBe(0);
  });

  it('takes a schedule an older process saved onto the first schedule trigger', async () => {
    await legacyAutomation('a1', { schedule: '0 9 * * *' });
    await store.backfillScheduleTriggers();
    const savedAt = new Date('2026-10-20T09:30:00Z');
    const now = new Date('2026-10-20T10:00:00Z');
    // The older process's PATCH: the columns only, its clock restarted at its save.
    await prisma.automation.update({ where: { id: 'a1' }, data: { schedule: '0 10 * * *', timezone: 'Europe/Paris', lastOccurrence: savedAt, nextRunAt: new Date('2026-10-21T08:00:00Z') } });
    expect(await store.backfillScheduleTriggers(undefined, now)).toBe(1);
    expect(await prisma.automationTrigger.findUnique({ where: { id: 'sched-a1' } })).toMatchObject({
      spec: 'schedule[0 10 * * *] tz=Europe/Paris', cron: '0 10 * * *', timezone: 'Europe/Paris', lastOccurrence: savedAt, nextRunAt: new Date('2026-10-21T08:00:00Z'),
    });
    expect(await store.backfillScheduleTriggers(undefined, now)).toBe(0);
  });

  it('an older process\'s edit that came due before the backfill took it still runs that occurrence', async () => {
    await legacyAutomation('a1', { schedule: '0 10 * * *', lastOccurrence: new Date('2026-10-19T10:00:00Z'), nextRunAt: new Date('2026-10-20T10:00:00Z') });
    await store.backfillScheduleTriggers();
    // At 08:59:40 the older process moves it to 09:00; the new leader's next pass is at 09:00:10.
    await prisma.automation.update({ where: { id: 'a1' }, data: { schedule: '0 9 * * *', lastOccurrence: new Date('2026-10-20T08:59:40Z'), nextRunAt: new Date('2026-10-20T09:00:00Z') } });
    const now = new Date('2026-10-20T09:00:10Z');
    await store.backfillScheduleTriggers(undefined, now);
    expect(await prisma.automationTrigger.findUnique({ where: { id: 'sched-a1' } })).toMatchObject({ cron: '0 9 * * *', nextRunAt: new Date('2026-10-20T09:00:00Z') });
    expect(await scheduler.startDue(now)).toBe(1);
    expect(await prisma.automationRun.findMany({ select: { scheduledFor: true } })).toEqual([{ scheduledFor: new Date('2026-10-20T09:00:00Z') }]);
  });

  it('an older process\'s resume restarts the trigger\'s clock: the occurrences while it was off are not owed', async () => {
    await legacyAutomation('a1', { schedule: '0 9 * * *', lastOccurrence: new Date('2026-10-19T09:00:00Z'), nextRunAt: new Date('2026-10-20T09:00:00Z') });
    await store.backfillScheduleTriggers();
    // Off through today's 09:00; the older process resumes it at 12:00 (same schedule, clock restarted).
    await prisma.automation.update({ where: { id: 'a1' }, data: { enabled: true, lastOccurrence: new Date('2026-10-20T12:00:00Z'), nextRunAt: new Date('2026-10-21T09:00:00Z') } });
    const now = new Date('2026-10-20T12:01:00Z');
    expect(await store.backfillScheduleTriggers(undefined, now)).toBe(1);
    expect(await prisma.automationTrigger.findUnique({ where: { id: 'sched-a1' } })).toMatchObject({ lastOccurrence: new Date('2026-10-20T12:00:00Z'), nextRunAt: new Date('2026-10-21T09:00:00Z') });
    expect(await scheduler.startDue(now)).toBe(0);
    expect(await prisma.automationRun.count()).toBe(0);
    expect(await store.backfillScheduleTriggers(undefined, now)).toBe(0);
  });

  it('a pass that read the triggers before an older process saved a new schedule leaves that save for the backfill', async () => {
    await legacyAutomation('a1', { schedule: '0 9 * * *', lastOccurrence: new Date('2026-10-19T09:00:00Z'), nextRunAt: new Date('2026-10-20T09:00:00Z') });
    await store.backfillScheduleTriggers();
    const now = new Date('2026-10-20T09:30:00Z');
    // The older process's PATCH lands after this pass has read the trigger rows.
    const realFindMany = prisma.automationTrigger.findMany.bind(prisma.automationTrigger);
    const spy = vi.spyOn(prisma.automationTrigger, 'findMany').mockImplementationOnce((async (args: Parameters<typeof realFindMany>[0]) => {
      const rows = await realFindMany(args);
      await prisma.automation.update({ where: { id: 'a1' }, data: { schedule: '0 10 * * *', timezone: 'Europe/Paris', nextRunAt: new Date('2026-10-21T08:00:00Z') } });
      return rows;
    }) as never);
    await scheduler.startDue(now);
    spy.mockRestore();
    expect(await prisma.automation.findUnique({ where: { id: 'a1' } })).toMatchObject({ schedule: '0 10 * * *', timezone: 'Europe/Paris' });
    expect(await store.backfillScheduleTriggers(undefined, now)).toBe(1);
    expect(await prisma.automationTrigger.findUnique({ where: { id: 'sched-a1' } })).toMatchObject({ cron: '0 10 * * *', timezone: 'Europe/Paris' });
  });

  it('a backfill beside a save that replaces the schedule waits for it, and brings back nothing it deleted', async () => {
    await legacyAutomation('a1', { schedule: '0 9 * * *' });
    const { parseTriggerList } = await import('./triggers');
    const list = parseTriggerList(['schedule[0 12 * * 6] tz=UTC']);
    if (!list.ok) throw new Error(list.error);
    let backfill: Promise<number> | null = null;
    await prisma.$transaction(async tx => {
      await tx.automationTrigger.create({ data: { id: 'sched-a1', automationId: 'a1', kind: 'schedule', spec: 'schedule[0 9 * * *] tz=UTC', cron: '0 9 * * *', timezone: 'UTC' } });
      const legacy = await store.replaceTriggers(tx, 'a1', list.triggers, new Date());
      // Another process's pass, while the save holds the row: it read the automation before the save.
      backfill = store.backfillScheduleTriggers();
      await new Promise(r => setTimeout(r, 300));
      await tx.automation.update({ where: { id: 'a1' }, data: legacy });
    });
    expect(await backfill).toBe(0);
    const rows = await prisma.automationTrigger.findMany({ where: { automationId: 'a1' } });
    expect(rows.map(r => r.spec)).toEqual(['schedule[0 12 * * 6] tz=UTC']);
  });

  it('after an outage, the newest occurrence over all the triggers runs and every older one is missed, whichever trigger it is', async () => {
    const now = new Date('2026-10-20T09:00:30Z');
    await legacyAutomation('a1', { schedule: '0 * * * *', lastOccurrence: new Date('2026-10-20T07:00:00Z'), nextRunAt: new Date('2026-10-20T08:00:00Z') });
    await store.backfillScheduleTriggers();
    await prisma.automationTrigger.create({
      data: { id: 'daily', automationId: 'a1', kind: 'schedule', spec: 'schedule[0 8 * * *] tz=UTC', cron: '0 8 * * *', timezone: 'UTC', lastOccurrence: new Date('2026-10-19T08:00:00Z'), nextRunAt: new Date('2026-10-20T08:00:00Z'), createdAt: new Date('2026-10-02T00:00:00Z') },
    });
    expect(await scheduler.startDue(now)).toBe(1);
    const runs = await prisma.automationRun.findMany({ where: { automationId: 'a1' }, orderBy: { scheduledFor: 'asc' } });
    expect(runs.map(r => [r.scheduledFor.toISOString(), r.state, r.reason])).toEqual([
      ['2026-10-20T08:00:00.000Z', 'skipped', 'missed'],
      ['2026-10-20T09:00:00.000Z', 'running', null],
    ]);
  });
});
