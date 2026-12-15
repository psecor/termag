/**
 * The Prisma record store against a real Postgres: a record is stored once per project and dedupe key (whichever
 * process it came in through), every process of the project reads it (briefs, show, lookback), a held record is the
 * newest one of its kind and key that never reached the instance, lookback matches keys and entities through the
 * GIN-indexed arrays, and the retention sweep deletes records (and their deliveries) older than 180 days only.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as attemptsPrisma.integration.test.ts). Skipped without it. Each run
 * creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import { prepareRecord, sweepRecords, type RecordRow } from './records';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_records_prisma_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_records_prisma_${process.pid}$1`); });

const row = (kind: string, keys: string[], body: unknown = {}, entities: string[] = []): RecordRow => {
  const p = prepareRecord({ userProjectId: 'up1', processId: 'p1', kind, keys, entities, body, source: 'adapter:test', trust: 'adapter' });
  if (!p.ok) throw new Error(p.error);
  return p.row;
};

describe.skipIf(!adminUrl)('the record store, against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let store: typeof import('./recordsPrisma').prismaRecordStore;
  let attempts: typeof import('./attemptsPrisma').prismaAttemptStore;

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
    ({ prismaRecordStore: store } = await import('./recordsPrisma'));
    ({ prismaAttemptStore: attempts } = await import('./attemptsPrisma'));
    // Two projects, and the process rows alone: A (p1) and B (p2) in up1, C (p3) in up2 (spaces and users don't matter here).
    // On a connection of its own, so the store's connections keep their foreign keys (the sweep's cascade).
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    await db.query(`INSERT INTO user_projects (id, "userId", name, "nameKey", "repoSetKey", "updatedAt")
      VALUES ('up1', 'u1', 'Shop', 'shop', 'acme/shop', now()), ('up2', 'u1', 'Other', 'other', 'acme/other', now())`);
    await db.query(`INSERT INTO agent_processes (id, "userProjectId", "spaceId", slug, "engineKey", "tenantId", "createdById", "updatedAt")
      VALUES ('p1', 'up1', 's1', 'ci', 'ap_p1', 'up1', 'u1', now()), ('p2', 'up1', 's1', 'review', 'ap_p2', 'up1', 'u1', now()),
             ('p3', 'up2', 's2', 'ci', 'ap_p3', 'up2', 'u1', now())`);
    await db.end();
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('stores a record without a body (JSON null)', async () => {
    const r = await store.insert(row('ci-result', ['sha:n0ne'], null));
    expect(r).toMatchObject({ created: true, record: { payload: null } });
    const [raw] = await prisma.$queryRaw<{ t: string }[]>`SELECT jsonb_typeof(payload) AS t FROM agent_process_records WHERE id = ${r.record.id}`;
    expect(raw.t).toBe('null');
    expect(await store.insert(row('ci-result', ['sha:n0ne'], null))).toMatchObject({ created: false, record: { id: r.record.id } });
  });

  it('stores a record once per dedupe key', async () => {
    const a = await store.insert(row('ci-result', ['sha:ab12'], { conclusion: 'success' }));
    const b = await store.insert(row('ci-result', ['sha:ab12'], { conclusion: 'success' }));
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ created: false, record: { id: a.record.id } });
  });

  it('holds the newest record of a kind and key until it reaches the instance', async () => {
    const old = (await store.insert(row('deploy', ['sha:cd34'], { n: 1 }))).record;
    const newer = (await store.insert(row('deploy', ['sha:cd34', 'env:prod'], { n: 2 }))).record;
    await store.insert(row('deploy', ['sha:ffff'], { n: 3 }));
    const since = new Date(Date.now() - 86_400_000);
    expect((await store.heldFor('up1', 'deploy', 'sha:cd34', 'pi1', since))?.id).toBe(newer.id);
    expect(await store.heldFor('up2', 'deploy', 'sha:cd34', 'pi1', since)).toBeNull();
    await store.addDelivery({ recordId: newer.id, messageName: 'deploy/sha:cd34', correlation: {}, result: 'correlated', processInstanceId: 'pi1' });
    expect((await store.heldFor('up1', 'deploy', 'sha:cd34', 'pi1', since))?.id).toBe(old.id);
    // Another instance still gets the newest; a no-match delivery doesn't count as reaching one.
    await store.addDelivery({ recordId: old.id, messageName: 'deploy', correlation: {}, result: 'no-match', processInstanceId: null });
    expect((await store.heldFor('up1', 'deploy', 'sha:cd34', 'pi2', since))?.id).toBe(newer.id);
    expect(await store.heldFor('up1', 'ci-result', 'sha:cd34', 'pi2', since)).toBeNull();
    expect((await store.deliveries(newer.id)).map((d) => d.result)).toEqual(['correlated']);
  });

  it('holds the later of two records received in the same millisecond', async () => {
    const first = (await store.insert(row('ci-result', ['sha:tie1'], { n: 1 }))).record;
    const second = (await store.insert(row('ci-result', ['sha:tie1'], { n: 2 }))).record;
    const at = new Date();
    // The later record's row is rewritten first, so the earlier one's is last in the table.
    await prisma.agentProcessRecord.update({ where: { id: second.id }, data: { receivedAt: at } });
    await prisma.agentProcessRecord.update({ where: { id: first.id }, data: { receivedAt: at } });
    const since = new Date(Date.now() - 86_400_000);
    expect(second.id > first.id).toBe(true);
    expect((await store.heldFor('up1', 'ci-result', 'sha:tie1', 'piTie', since))?.id).toBe(second.id);
  });

  it('lists the refused starts open to a retry, with their records, and drops one a new try replaced', async () => {
    const r = (await store.insert(row('job-request', ['job:retry1'], { n: 1 }))).record;
    const at = Date.now();
    const refuse = (process: string, c: Record<string, unknown>) => store.addDelivery({ recordId: r.id, messageName: 'p/job-request', correlation: { process, attempt: 1, ...c }, result: 'refused', processInstanceId: null });
    await refuse('p1', { retry: true, deadline: at + 60_000 });
    await refuse('p2', {});
    await refuse('p3', { retry: true, deadline: at - 1 });
    const open = () => store.refusedStarts(new Date(at), 100).then((x) => x.filter((y) => y.record.id === r.id));
    expect((await open()).map((x) => [x.delivery.correlation.process, x.record.keys])).toEqual([['p1', ['job:retry1']]]);
    await store.supersedeRefusedStarts(r.id, 'p1', 2);
    expect(await open()).toEqual([]);
  });

  it('looks back by key or entity, newest first, within a kind and time', async () => {
    await store.insert(row('alert', ['ghsa:GHSA-1'], {}, ['repo:a/b', 'package:lodash']));
    await store.insert(row('alert', ['ghsa:GHSA-2'], {}, ['repo:a/b']));
    const since = new Date(Date.now() - 86_400_000);
    const byEntity = await store.lookback('up1', { keys: [], entities: ['package:lodash'], since, limit: 10 });
    expect(byEntity.map((r) => r.keys)).toEqual([['ghsa:GHSA-1']]);
    const byRepo = await store.lookback('up1', { keys: ['ghsa:GHSA-9'], entities: ['repo:a/b'], kinds: ['alert'], since, limit: 10 });
    expect(byRepo.map((r) => r.keys[0])).toEqual(['ghsa:GHSA-2', 'ghsa:GHSA-1']);
    expect(await store.lookback('up1', { keys: ['ghsa:GHSA-1'], entities: [], since: new Date(Date.now() + 60_000), limit: 10 })).toEqual([]);
    // Excluded records leave the window before its limit, so a limit of one still finds the next match.
    const [newest] = await store.lookback('up1', { keys: [], entities: ['repo:a/b'], since, limit: 10 });
    const next = await store.lookback('up1', { keys: [], entities: ['repo:a/b'], since, limit: 1, excludeIds: [newest.id] });
    expect(next).toHaveLength(1);
    expect(next[0].id).not.toBe(newest.id);
  });

  it("keeps one row per fact per project: a record input through A is B's too, in its brief and lookback, and not another project's", async () => {
    const r = await store.insert(row('pr-opened', ['pr:acme/shop#7'], { title: 'Bump lodash' }));
    expect(r.record).toMatchObject({ userProjectId: 'up1', processId: 'p1' });
    // The same fact through B: the same row.
    expect(await store.insert({ ...row('pr-opened', ['pr:acme/shop#7'], { title: 'Bump lodash' }), processId: 'p2' })).toMatchObject({ created: false, record: { id: r.record.id } });
    // Another project's is its own row.
    const other = await store.insert({ ...row('pr-opened', ['pr:acme/shop#7'], { title: 'Bump lodash' }), userProjectId: 'up2', processId: 'p3' });
    expect(other.created).toBe(true);
    // It started an instance of B: B's brief has it, as do B's lookback and A's.
    await store.addDelivery({ recordId: r.record.id, messageName: 'review/pr-opened', correlation: { process: 'p2' }, result: 'started', processInstanceId: 'piB' });
    expect((await attempts.recordsOf('p2', 'piB', 50)).map((x) => x.id)).toEqual([r.record.id]);
    expect((await attempts.recordsOf('p3', 'piB', 50)).map((x) => x.id)).toEqual([]);
    // One the engine says reached an instance, before its delivery is stored: its project's only.
    expect((await attempts.recordsOf('p2', 'piNew', 50, [r.record.id])).map((x) => x.id)).toEqual([r.record.id]);
    expect(await attempts.recordsOf('p3', 'piNew', 50, [r.record.id])).toEqual([]);
    const since = new Date(Date.now() - 86_400_000);
    for (const p of ['p1', 'p2']) expect((await attempts.relatedRecords!(p, ['pr:acme/shop#7'], since, 10, { processInstanceId: 'piA', ids: [] })).map((x) => x.id)).toEqual([r.record.id]);
    expect((await attempts.relatedRecords!('p3', ['pr:acme/shop#7'], since, 10, { processInstanceId: 'piA', ids: [] })).map((x) => x.id)).toEqual([other.record.id]);
    // Deleting the process a record came in through keeps the record, without its provenance.
    const viaB = await store.insert({ ...row('deploy', ['sha:b0b'], {}), processId: 'p2' });
    await prisma.agentProcess.delete({ where: { id: 'p2' } });
    expect(await prisma.agentProcessRecord.findUnique({ where: { id: viaB.record.id }, select: { userProjectId: true, processId: true } })).toEqual({ userProjectId: 'up1', processId: null });
  });

  it("lists the wait names of records received since a time, or null past the limit", async () => {
    const since = new Date();
    await store.insert(row('ci-result', ['sha:r1', 'pr:a/b#1'], { recent: 1 }));
    expect(await store.recentWaitNames(since, 10)).toEqual(new Set(['ci-result/sha:r1', 'ci-result/pr:a/b#1']));
    await store.insert(row('ci-result', ['sha:r2'], { recent: 2 }));
    expect(await store.recentWaitNames(since, 1)).toBeNull();
    expect(await store.recentWaitNames(new Date(Date.now() + 60_000), 10)).toEqual(new Set());
  });

  it("briefs an instance on the record that just reached it however many newer ones it has, and finds related records beyond all of its own", async () => {
    const delivered = async (kind: string, keys: string[], body: unknown, pi: string) => {
      const r = (await store.insert(row(kind, keys, body))).record;
      await store.addDelivery({ recordId: r.id, messageName: `${kind}/${keys[0]}`, correlation: {}, result: 'correlated', processInstanceId: pi });
      return r;
    };
    // The record the engine just set on piM, older than the 50 the instance has had since; its delivery isn't stored yet.
    const arrived = (await store.insert(row('ci-result', ['sha:m1'], { arrived: true }))).record;
    await prisma.agentProcessRecord.update({ where: { id: arrived.id }, data: { receivedAt: new Date(Date.now() - 3_600_000) } });
    for (let i = 0; i < 55; i++) await delivered('ci-result', ['sha:m1'], { own: i }, 'piM');
    const brief = await attempts.recordsOf('p1', 'piM', 50, [arrived.id]);
    expect(brief.map((x) => x.id)).toContain(arrived.id);
    expect(brief).toHaveLength(51);
    // Another instance's record about the same sha, older than all of piM's own: the related one.
    const other = await delivered('ci-result', ['sha:m1'], { other: true }, 'piOther');
    await prisma.agentProcessRecord.update({ where: { id: other.id }, data: { receivedAt: new Date(Date.now() - 7_200_000) } });
    const since = new Date(Date.now() - 86_400_000);
    expect((await attempts.relatedRecords!('p1', ['sha:m1'], since, 20, { processInstanceId: 'piM', ids: [arrived.id] })).map((x) => x.id)).toEqual([other.id]);
  });

  it('sweeps records older than 180 days, with their deliveries, and keeps the rest', async () => {
    const old = (await store.insert(row('ci-result', ['sha:0ld'], { old: true }))).record;
    await store.addDelivery({ recordId: old.id, messageName: 'ci-result', correlation: {}, result: 'no-match', processInstanceId: null });
    const edge = (await store.insert(row('ci-result', ['sha:edge'], { edge: true }))).record;
    const now = new Date();
    await prisma.agentProcessRecord.update({ where: { id: old.id }, data: { receivedAt: new Date(now.getTime() - 181 * 86_400_000) } });
    await prisma.agentProcessRecord.update({ where: { id: edge.id }, data: { receivedAt: new Date(now.getTime() - 179 * 86_400_000) } });
    const before = await prisma.agentProcessRecord.count();
    expect(await sweepRecords(store, now, { batch: 1 })).toBe(1);
    expect(await prisma.agentProcessRecord.count()).toBe(before - 1);
    expect(await prisma.agentProcessRecord.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.agentProcessDelivery.count({ where: { recordId: old.id } })).toBe(0);
    expect(await prisma.agentProcessRecord.findUnique({ where: { id: edge.id } })).not.toBeNull();
  });
});
