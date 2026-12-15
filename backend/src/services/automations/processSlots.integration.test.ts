/**
 * A process's run slots against a real Postgres: runs of a process step
 * decided at once (a fetch starts several steps, each kick deciding without waiting) never start past the
 * automation's `maxConcurrentRuns` or the box's `maxRunsPerBox`. The claim recounts under the owner's advisory lock
 * (scheduler.ts claimProcessSlot); the in-memory fakes can't show two transactions racing.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it. Each run creates and
 * drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import { isInstanceAgentConnected } from '../agentRegistry';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_process_slots_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_process_slots_${process.pid}$1`); });

vi.mock('../agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['chat-runner-v1', 'chat-auto-v1'] })),
  isInstanceAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../boxPower', () => ({ PowerRequestConflict: class extends Error {}, requestPower: vi.fn(async () => 'starting') }));
vi.mock('../boxLifecycle', () => ({ registerBoxBusyCheck: vi.fn() }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()), boolVariation: vi.fn(async () => true), jsonVariation: vi.fn(async () => null) }));
vi.mock('../agentProcessesFlag', () => ({ agentProcessesEnabled: vi.fn(async () => true), AGENT_PROCESSES_FLAG: 'agent-processes-enabled' }));
vi.mock('../../routes/workstreams', () => ({ removeWorkstreamFor: vi.fn(async () => ({ status: 200, body: {} })) }));
vi.mock('./complete', () => ({ reportRun: vi.fn(async () => undefined), settleInterruptedRun: vi.fn(async () => undefined) }));
// A started turn takes a moment, as on a box, so the parallel decisions overlap.
vi.mock('./runner', () => ({ startRun: vi.fn(async () => { await new Promise((r) => setTimeout(r, 20)); return { kind: 'started', workstreamId: null, workstream: 'run-x', branch: 'automation/x' }; }) }));

describe.skipIf(!adminUrl)("a process's run slots, against Postgres", () => {
  let prisma: typeof import('../../db').prisma;
  let scheduler: typeof import('./scheduler');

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
    scheduler = await import('./scheduler');
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.instance.create({ data: { id: 'box1', name: 'box1', userId: 'u1', status: 'ready', kind: 'ec2' } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    // FORCE: a pooled connection the scheduler reopened after the disconnect would otherwise fail the drop (55006).
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    await prisma.automationRun.deleteMany({});
    await prisma.automation.deleteMany({});
    await prisma.project.deleteMany({});
  });

  async function processAutomation(id: string, maxConcurrentRuns: number, pending: number): Promise<string[]> {
    await prisma.project.create({ data: { id: `p-${id}`, name: `ap-${id}`, userId: 'u1', instanceId: 'box1', kind: 'automation' } });
    await prisma.automation.create({
      data: {
        id, projectId: `p-${id}`, userId: 'u1', kind: 'process', prompt: 'steps', enabled: true, maxConcurrentRuns, keepRuns: 0,
        schedule: '0 0 31 2 *', timezone: 'UTC', wakeBox: true, healthAlerts: false, notifySlack: false, prOnChange: false,
      },
    });
    const ids: string[] = [];
    for (let n = 0; n < pending; n++) {
      const r = await prisma.automationRun.create({ data: { automationId: id, trigger: 'process', scheduledFor: new Date(Date.UTC(2026, 11, 8, 10, 0, 0, n)), state: 'pending', brief: `step ${n}` } });
      ids.push(r.id);
    }
    return ids;
  }

  const states = async (automationId: string) => (await prisma.automationRun.findMany({ where: { automationId }, select: { state: true } })).map((r) => r.state).sort();

  it("starts no more of an automation's runs at once than its maxConcurrentRuns; the rest wait as pending", async () => {
    const ids = await processAutomation('a1', 2, 5);
    await Promise.all(ids.map((id) => scheduler.decideRunNow(id)));
    expect(await states('a1')).toEqual(['pending', 'pending', 'pending', 'running', 'running']);
  });

  it("holds a box to maxRunsPerBox across a person's processes", async () => {
    const a = await processAutomation('a1', 4, 3);
    const b = await processAutomation('a2', 4, 3);
    await Promise.all([...a, ...b].map((id) => scheduler.decideRunNow(id)));
    const running = (await prisma.automationRun.count({ where: { state: 'running' } }));
    expect(running).toBe(3);
    expect(await prisma.automationRun.count({ where: { state: 'pending' } })).toBe(3);
  });

  describe('a step waiting past pendingMinutes', () => {
    const HOUR = 60 * 60_000;
    /** A one-slot process with a step running and another waiting since two hours ago. */
    async function queuedBehindARunningStep(): Promise<string> {
      const [first, waiting] = await processAutomation('a1', 1, 2);
      await prisma.automationRun.update({ where: { id: first }, data: { state: 'running', instanceId: 'box1', startedAt: new Date() } });
      await prisma.automationRun.update({ where: { id: waiting }, data: { createdAt: new Date(Date.now() - 2 * HOUR) } });
      return waiting;
    }

    it("stays pending while the wait is for a slot, though its box agent is not connected", async () => {
      const waiting = await queuedBehindARunningStep();
      vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
      try {
        await scheduler.resolvePending(new Date());
      } finally { vi.mocked(isInstanceAgentConnected).mockReturnValue(true); }
      expect((await prisma.automationRun.findUniqueOrThrow({ where: { id: waiting } })).state).toBe('pending');
    });

    it('still expires as box_unavailable when no slot is what it waits for and its box is not connected', async () => {
      const [only] = await processAutomation('a1', 1, 1);
      await prisma.automationRun.update({ where: { id: only }, data: { createdAt: new Date(Date.now() - 2 * HOUR) } });
      vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
      try {
        await scheduler.resolvePending(new Date());
      } finally { vi.mocked(isInstanceAgentConnected).mockReturnValue(true); }
      expect(await prisma.automationRun.findUniqueOrThrow({ where: { id: only } })).toMatchObject({ state: 'skipped', reason: 'box_unavailable' });
    });
  });
});
