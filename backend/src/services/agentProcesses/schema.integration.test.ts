/**
 * The agent processes schema (Q2) against a real
 * Postgres: one row of each model, linked the way the worker will link them,
 * plus the constraints later code leans on: one session per process instance
 * and termag:sessionKey, the records' GIN-indexed keys, a deleted session's
 * workstream nulled rather than its row dropped, and a process's rows going
 * with it. Nothing in the app reads these tables yet.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_agent_processes_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
// DATABASE_URL is set before ../../db loads and put back after, so a reused
// worker's later files never run against the database this file drops.
const { priorDatabaseUrl } = vi.hoisted(() => {
  const priorDatabaseUrl = process.env.DATABASE_URL;
  if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_agent_processes_${process.pid}$1`);
  return { priorDatabaseUrl };
});

describe.skipIf(!adminUrl)('agent processes schema against Postgres', () => {
  let prisma: typeof import('../../db').prisma;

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

    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.space.create({ data: { id: 'sp1', name: 'factory-files', createdById: 'u1' } });
    await prisma.userProject.create({ data: { id: 'up1', userId: 'u1', name: 'factory', nameKey: 'factory', repoSetKey: '', filesSpaceId: 'sp1' } });
    await prisma.instance.create({ data: { id: 'box1', name: 'box-1', userId: 'u1' } });
    await prisma.project.create({ data: { id: 'pa', name: 'factory-process', userId: 'u1', instanceId: 'box1', kind: 'automation', userProjectId: 'up1' } });
    await prisma.automation.create({ data: { id: 'au1', projectId: 'pa', userId: 'u1', prompt: '', kind: 'process', userProjectId: 'up1' } });
    await prisma.workstream.create({ data: { id: 'ws1', projectId: 'pa', name: 'process-dev', branch: 'process-dev' } });
    await prisma.automationRun.create({
      data: { id: 'run1', automationId: 'au1', trigger: 'process', scheduledFor: new Date('2026-12-08T12:00:00Z'), state: 'running', workstreamId: 'ws1', instanceId: 'box1' },
    });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = priorDatabaseUrl;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('stores one of each model, linked', async () => {
    const proc = await prisma.agentProcess.create({
      data: { id: 'ap1', userProjectId: 'up1', spaceId: 'sp1', slug: 'dependabot', engineKey: 'ap_ap1', tenantId: 'up1', automationId: 'au1', createdById: 'u1' },
    });
    expect(proc).toMatchObject({ identity: 'owner', suspendedAt: null, deployedVersionId: null });

    const version = await prisma.agentProcessVersion.create({
      data: {
        processId: 'ap1', version: 1, source: 'hand-written', requestedById: 'u1', summary: 'first version',
        bpmnSha: 'a'.repeat(64), bpmnSpaceVersionId: 'v1', checker: { ok: true, violations: [], lint: [] }, state: 'deployed',
        approvedById: 'u1', approvedAt: new Date(), engineDeploymentId: 'd1', engineDefinitionId: 'ap_ap1:1:x', engineVersion: 1,
      },
    });
    await prisma.agentProcess.update({ where: { id: 'ap1' }, data: { deployedVersionId: version.id } });

    const record = await prisma.agentProcessRecord.create({
      data: {
        userProjectId: 'up1', processId: 'ap1', kind: 'manual', direction: 'in', producer: 'person:u1', trust: 'person',
        keys: ['pr:example-org/termag#1'], entities: ['repo:example-org/termag'], payload: { note: 'start' }, summary: 'manual start', dedupeKey: 'manual:1',
      },
    });
    await prisma.agentProcessDelivery.create({
      data: { recordId: record.id, messageName: 'start', correlation: { businessKey: 'pr-1' }, result: 'started', processInstanceId: 'pi1' },
    });

    const session = await prisma.agentProcessSession.create({
      data: { processId: 'ap1', processInstanceId: 'pi1', sessionKey: 'dev', workstreamId: 'ws1', projectId: 'pa', instanceId: 'box1' },
    });
    expect(session).toMatchObject({ replacements: 0, replacedAt: null });

    await prisma.agentProcessAttempt.create({
      data: {
        processId: 'ap1', processInstanceId: 'pi1', businessKey: 'pr-1', externalTaskId: 'et1', activityId: 'build', topic: 'agent.developer',
        role: 'developer', roleVersion: 1, model: 'opus', effort: 'medium', sessionKey: 'dev', sessionId: session.id,
        automationRunId: 'run1', leaseToken: 'b'.repeat(64), lockUntil: new Date(Date.now() + 60_000), state: 'running',
      },
    });
    await prisma.agentProcessNotice.create({
      data: { processId: 'ap1', kind: 'space.dashboard', dedupeKey: 'dash:ap1:1', payload: { path: '.termag/processes/dependabot/dashboard.ui.json' } },
    });

    const all = await prisma.agentProcess.findUniqueOrThrow({
      where: { id: 'ap1' },
      include: {
        deployedVersion: true, versions: true, records: { include: { deliveries: true } }, attempts: { include: { automationRun: true, session: true } },
        sessions: { include: { workstream: true } }, notices: true, automation: true, userProject: true, space: true,
      },
    });
    expect(all.deployedVersion?.version).toBe(1);
    expect(all.versions).toHaveLength(1);
    expect(all.records[0].deliveries[0].result).toBe('started');
    expect(all.attempts[0].automationRun?.trigger).toBe('process');
    expect(all.attempts[0].session?.sessionKey).toBe('dev');
    expect(all.sessions[0].workstream?.name).toBe('process-dev');
    expect(all.notices[0]).toMatchObject({ attempts: 0, doneAt: null });
    expect(all.automation?.kind).toBe('process');
    expect(all.space.id).toBe('sp1');
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: 'up1' }, include: { agentProcesses: true } })).agentProcesses).toHaveLength(1);
    expect((await prisma.space.findUniqueOrThrow({ where: { id: 'sp1' }, include: { agentProcesses: true } })).agentProcesses).toHaveLength(1);
  });

  it('keeps one session per process instance and session key, and records a replacement', async () => {
    await expect(prisma.agentProcessSession.create({
      data: { processId: 'ap1', processInstanceId: 'pi1', sessionKey: 'dev', projectId: 'pa', instanceId: 'box2' },
    })).rejects.toMatchObject({ code: 'P2002' });
    // The same key in another instance is its own session.
    await prisma.agentProcessSession.create({ data: { processId: 'ap1', processInstanceId: 'pi2', sessionKey: 'dev', projectId: 'pa', instanceId: 'box1' } });

    const moved = await prisma.agentProcessSession.update({
      where: { processInstanceId_sessionKey: { processInstanceId: 'pi2', sessionKey: 'dev' } },
      data: { replacedAt: new Date(), replacedReason: 'box_gone', replacedInstanceId: 'box1', instanceId: 'box2', replacements: { increment: 1 } },
    });
    expect(moved).toMatchObject({ instanceId: 'box2', replacedInstanceId: 'box1', replacedReason: 'box_gone', replacements: 1 });
  });

  it('finds records by key and entity through the GIN indexes', async () => {
    const byKey = await prisma.agentProcessRecord.findMany({ where: { userProjectId: 'up1', keys: { hasSome: ['pr:example-org/termag#1', 'nope'] } } });
    expect(byKey).toHaveLength(1);
    expect(await prisma.agentProcessRecord.count({ where: { entities: { has: 'repo:example-org/other' } } })).toBe(0);
    await expect(prisma.agentProcessRecord.create({
      data: { userProjectId: 'up1', processId: 'ap1', kind: 'manual', direction: 'in', producer: 'x', trust: 'person', keys: [], entities: [], payload: {}, summary: '', dedupeKey: 'manual:1' },
    })).rejects.toMatchObject({ code: 'P2002' });
    const idx = await prisma.$queryRaw<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE tablename = 'agent_process_records' AND indexdef LIKE '%USING gin%' ORDER BY indexname`;
    expect(idx.map(i => i.indexname)).toEqual(['agent_process_records_entities_idx', 'agent_process_records_keys_idx']);
  });

  it("nulls a deleted session and a deleted run, and drops a process with its rows, keeping its project's records", async () => {
    await prisma.automationRun.delete({ where: { id: 'run1' } });
    await prisma.workstream.delete({ where: { id: 'ws1' } });
    const session = await prisma.agentProcessSession.findUniqueOrThrow({ where: { processInstanceId_sessionKey: { processInstanceId: 'pi1', sessionKey: 'dev' } } });
    expect(session.workstreamId).toBeNull();
    const attempt = await prisma.agentProcessAttempt.findFirstOrThrow({ where: { processId: 'ap1' } });
    expect(attempt).toMatchObject({ automationRunId: null, sessionId: session.id });

    await prisma.agentProcess.delete({ where: { id: 'ap1' } });
    const counts = await Promise.all([
      prisma.agentProcessVersion.count(), prisma.agentProcessRecord.count(), prisma.agentProcessDelivery.count(),
      prisma.agentProcessAttempt.count(), prisma.agentProcessSession.count(), prisma.agentProcessNotice.count(),
    ]);
    // A record belongs to the project: it stays, with its deliveries, and only loses its provenance.
    expect(counts).toEqual([0, 1, 1, 0, 0, 0]);
    expect(await prisma.agentProcessRecord.findFirstOrThrow({ select: { userProjectId: true, processId: true } })).toEqual({ userProjectId: 'up1', processId: null });
    expect(await prisma.automation.count({ where: { id: 'au1' } })).toBe(1);
  });
});
