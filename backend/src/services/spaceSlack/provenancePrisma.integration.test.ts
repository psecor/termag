/**
 * The provenance store and Clear's compare-and-set (clear.ts) against a real Postgres: the conditional clear
 * reads JSON columns with Prisma's `equals`, which only a database can check.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as schema.integration.test.ts). Skipped without it. Each run creates
 * and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_provenance_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_provenance_${process.pid}$1`); });

const backendDir = join(__dirname, '../../..');

describe.skipIf(!adminUrl)('provenance store and Clear against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let mod: typeof import('./provenancePrisma');

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(backendDir, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'], { cwd: backendDir, env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../../db'));
    mod = await import('./provenancePrisma');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('clears only while the provenance columns are unchanged, whatever else touched the row', async () => {
    const store = mod.prismaProvenanceStore();
    const key = 'C9:1.0';
    await prisma.slackAgentThread.create({ data: { channelId: 'C9', threadTs: '1.0', scope: 'space', spaceId: 'sp1' } });
    await store.markMixed(key, [{ kind: 'messages', authors: ['u-e'] }], new Date());
    await store.setMemoryVersions(key, [{ path: '.termag/memory/a.md', versionId: 'v1', etag: 'e1' }]);
    const seen = await mod.prismaClearDeps.thread('C9', '1.0');
    // A run's claim release (agentStore.ts releaseRun) moves updatedAt but not provenance: the clear still goes through.
    await prisma.slackAgentThread.updateMany({ where: { channelId: 'C9', threadTs: '1.0' }, data: { runHolder: null, runBeatAt: null } });
    expect(await mod.prismaClearDeps.clearProvenanceIfUnchanged('C9', '1.0', seen!)).toBe(true);
    expect(await store.get(key)).toMatchObject({ mixedAt: null, mixedReasons: null, memoryVersions: null });

    // Mixed again, read, then the same reasons merged again (a newer editor turn): the clear is refused.
    await store.markMixed(key, [{ kind: 'messages', authors: ['u-e'] }], new Date());
    const seen2 = await mod.prismaClearDeps.thread('C9', '1.0');
    await store.markMixed(key, [{ kind: 'messages', authors: ['u-e'] }], new Date());
    expect(await mod.prismaClearDeps.clearProvenanceIfUnchanged('C9', '1.0', seen2!)).toBe(false);
    expect((await store.get(key))?.mixedAt).toBeInstanceOf(Date);
  });

  it('the session mark moves while another process holds the turn\'s run claim (review 4498140817)', async () => {
    await prisma.slackAgentThread.create({ data: { channelId: 'C10', threadTs: '1.0', scope: 'space', spaceId: 'sp1', runHolder: 'other-process', runBeatAt: new Date() } });
    const at = new Date('2026-11-06T12:00:00Z');
    await mod.prismaClearDeps.markReset('C10', '1.0', at);
    expect(await mod.sessionMarkOf('C10:1.0')).toBe(at.toISOString());
  });

  it('an owed box reset only moves forward, and a reset settles only what it covers (review 4593625933)', async () => {
    await prisma.slackAgentThread.create({ data: { channelId: 'C11', threadTs: '1.0', scope: 'space', spaceId: 'sp1' } });
    const older = new Date('2026-11-06T12:00:00Z');
    const newer = new Date('2026-11-06T12:05:00Z');
    expect(await mod.prismaClearDeps.owedReset('C11', '1.0')).toBeNull();
    await mod.prismaClearDeps.oweReset('C11', '1.0', newer);
    await mod.prismaClearDeps.oweReset('C11', '1.0', older);
    expect(await mod.prismaClearDeps.owedReset('C11', '1.0')).toEqual(newer);
    // A reset for the older Clear doesn't settle the newer one's.
    await mod.prismaClearDeps.settleReset('C11', '1.0', older);
    expect(await mod.prismaClearDeps.owedReset('C11', '1.0')).toEqual(newer);
    await mod.prismaClearDeps.settleReset('C11', '1.0', newer);
    expect(await mod.prismaClearDeps.owedReset('C11', '1.0')).toBeNull();
  });
});
