/**
 * The Prisma process store against a real Postgres: the deployed pointer only
 * moves forward, whatever order two approvals finish in.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as schema.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_process_store_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
const { priorDatabaseUrl } = vi.hoisted(() => {
  const priorDatabaseUrl = process.env.DATABASE_URL;
  if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_process_store_${process.pid}$1`);
  return { priorDatabaseUrl };
});

describe.skipIf(!adminUrl)('the Prisma process store against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let store: typeof import('./processesPrisma').prismaProcessStore;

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
    ({ prismaProcessStore: store } = await import('./processesPrisma'));
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.space.create({ data: { id: 'sp1', name: 'factory-files', createdById: 'u1' } });
    await prisma.userProject.create({ data: { id: 'up1', userId: 'u1', name: 'factory', nameKey: 'factory', repoSetKey: '', filesSpaceId: 'sp1' } });
    await prisma.agentProcess.create({ data: { id: 'p1', userProjectId: 'up1', spaceId: 'sp1', slug: 'triage', engineKey: 'ap_p1', tenantId: 'up1', createdById: 'u1' } });
    for (const version of [1, 2, 3]) {
      await prisma.agentProcessVersion.create({
        data: { id: `v${version}`, processId: 'p1', version, source: 'hand-written', requestedById: 'u1', summary: '', bpmnSha: `sha${version}`, bpmnSpaceVersionId: 's', checker: { ok: true }, state: 'approved', approvedById: 'u1' },
      });
    }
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

  it('an older version finishing after a newer one is superseded, not deployed', async () => {
    const engine = (n: number) => ({ deploymentId: `d${n}`, definitionId: `def${n}`, version: n });
    await store.markDeployed('p1', 'v3', engine(3));
    await store.markDeployed('p1', 'v2', engine(2));
    const process = await prisma.agentProcess.findUniqueOrThrow({ where: { id: 'p1' } });
    expect(process.deployedVersionId).toBe('v3');
    const states = Object.fromEntries((await prisma.agentProcessVersion.findMany()).map((v) => [v.version, v.state]));
    expect(states).toEqual({ 1: 'approved', 2: 'superseded', 3: 'deployed' });
  });

  it('a newer version takes over and supersedes the one before; two at once end on the newest', async () => {
    await prisma.agentProcess.update({ where: { id: 'p1' }, data: { deployedVersionId: null } });
    await prisma.agentProcessVersion.updateMany({ data: { state: 'approved' } });
    const engine = (n: number) => ({ deploymentId: `d${n}`, definitionId: `def${n}`, version: n });
    await Promise.all([store.markDeployed('p1', 'v2', engine(2)), store.markDeployed('p1', 'v3', engine(3)), store.markDeployed('p1', 'v1', engine(1))]);
    expect((await prisma.agentProcess.findUniqueOrThrow({ where: { id: 'p1' } })).deployedVersionId).toBe('v3');
    const states = Object.fromEntries((await prisma.agentProcessVersion.findMany()).map((v) => [v.version, v.state]));
    expect(states).toEqual({ 1: 'superseded', 2: 'superseded', 3: 'deployed' });
  });

  it('a recheck is refused by the write itself once a newer version is deployed', async () => {
    const checker = { ok: true, violations: [], notes: [], authoredId: null };
    await prisma.agentProcessVersion.updateMany({ data: { state: 'checked' } });
    await prisma.agentProcess.update({ where: { id: 'p1' }, data: { deployedVersionId: 'v2' } });
    expect(await store.recheckVersion('v1', checker)).toBeNull();
    expect((await store.recheckVersion('v3', checker))?.state).toBe('awaiting-approval');
    await prisma.agentProcess.update({ where: { id: 'p1' }, data: { deployedVersionId: null } });
    await prisma.agentProcessVersion.update({ where: { id: 'v1' }, data: { state: 'checked' } });
    expect((await store.recheckVersion('v1', checker))?.state).toBe('awaiting-approval');
  });
});
