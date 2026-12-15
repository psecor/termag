/**
 * spendReport's raw SQL against a real Postgres: tokenDays over the per-model
 * source, an infra pool's peak concurrency on the pool's own backend (a token
 * row served by another inference backend must not size the pool's boxes), the
 * price-table upgrade path (a v1 table with an admin-deleted default takes the
 * Fireworks rows and nothing else, with the migration's own backfill), and the
 * fresh-install seed. Needs TERMAG_TEST_PG_URL (an admin URL, e.g.
 * postgresql://postgres:pw@127.0.0.1:55499/postgres). Skipped without it.
 * Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import { DEFAULT_CONFIG, DEFAULT_POOLS, DEFAULT_PRICES, PRICES_BY_VERSION, PRICES_VERSION } from './config';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_spend_queries_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_spend_queries_${process.pid}$1`); });

const NOW = new Date('2026-11-05T12:00:00Z');
const D = '2026-11-04';
const tok = (input: number) => ({ input: BigInt(input), output: 0n, cacheRead: 0n, cacheCreate: 0n, reasoning: 0n, calls: 1 });

describe.skipIf(!adminUrl)('spend report against Postgres', () => {
  let prisma: typeof import('../../../db').prisma;
  let spendReport: typeof import('./queries').spendReport;
  let range: import('../range').Range;

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../../../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../../../db'));
    ({ spendReport } = await import('./queries'));
    const { parseRange } = await import('../range');
    range = parseRange({ range: '7d' }, NOW) as import('../range').Range;

    // The upgraded install, for real. Deploys run `prisma db push`
    // (docs/agents/data-and-schema.md), so a settings row from before this
    // change gets the schema's column default — inserted raw with the column
    // omitted, this row's pricesVersion is that default, and the claude-count
    // assertion below fails unless it is 1 (a 0 would re-run v1 and restore
    // the deleted default). It holds the v1 Claude catalog minus a price an
    // admin deleted, and no Fireworks rows yet; the first read's top-up must
    // add Fireworks only.
    await prisma.$executeRaw`INSERT INTO "spend_settings" ("id", "seeded", "modelMix", "updatedAt") VALUES ('settings', true, ${JSON.stringify(DEFAULT_CONFIG.modelMix)}::jsonb, now())`;
    await prisma.modelPrice.createMany({ data: PRICES_BY_VERSION[1].filter(p => p.model !== 'claude-sonnet-5-5') });
    await prisma.spendPool.createMany({ data: DEFAULT_POOLS });

    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.project.create({ data: { id: 'p1', name: 'proj', userId: 'u1' } });
    await prisma.workstream.create({ data: { projectId: 'p1', name: 'main', branch: 'main' } });
    const base = { hostKey: 'box1', date: D, scannedAt: NOW, userId: 'u1', sourceKey: '/home/u1/proj' };
    // The pool's own tokens (selfhost on the internal box)...
    await prisma.tokenUsageDay.create({ data: { ...base, provider: 'pi', projectId: 'p1', workstream: 'main', agentSchema: 2, ...tok(50) } });
    await prisma.tokenUsageModelDay.create({ data: { ...base, provider: 'pi', projectId: 'p1', workstream: 'main', model: 'kimi-k3', ...tok(50) } });
    // ...and pi on Fireworks in the same workstream: priced as fireworks, and not the pool's peak.
    await prisma.tokenUsageModelDay.create({ data: { ...base, provider: 'pi', projectId: 'p1', workstream: 'main', model: 'accounts/fireworks/models/kimi-k3', backend: 'fireworks', ...tok(60_000) } });
    await prisma.contextSample.create({ data: { projectId: 'p1', workstream: 'main', bucket: new Date('2026-11-04T10:00:00Z'), meanTokens: 1000, maxTokens: 1000, sampleCount: 1 } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    if (!adminUrl) return;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('prices the pool and the fireworks rows, and sizes the pool by its own backend only', async () => {
    const r = await spendReport(range, false);
    const byProvider = Object.fromEntries(r.providers.map(p => [p.provider, p]));
    // Fireworks' seeded rows price it; the pool's tokens exclude the fireworks row.
    expect(byProvider['fireworks'].tokens).toBe(60_000); // 60k Kimi input tokens price at $0.18, above the 2-decimal report rounding
    expect(byProvider['fireworks'].costUsd).toBeGreaterThan(0);
    expect(byProvider['pi'].tokens).toBe(50);
    const pool = r.pools.find(p => p.name === 'Internal models')!;
    expect(pool.tokens).toBe(50);
    expect(pool.infra?.peakConcurrent).toBe(1);
    expect(pool.infra?.utilization).toBeCloseTo(1 / 30, 5);
  });

  it('tops the price table up to the latest version without restoring the deleted default', async () => {
    await spendReport(range, false); // idempotent; ensures the top-up ran
    const models = (await prisma.modelPrice.findMany()).map(p => `${p.provider}:${p.model}`);
    expect(models.filter(m => m.startsWith('claude:')).sort()).toEqual(
      [...PRICES_BY_VERSION[1].filter(p => p.model !== 'claude-sonnet-5-5'), ...PRICES_BY_VERSION[3]].map(p => `claude:${p.model}`).sort());
    expect(models.filter(m => m.startsWith('fireworks:')).sort()).toEqual(PRICES_BY_VERSION[2].map(p => `fireworks:${p.model}`).sort());
    const s = await prisma.spendSettings.findUniqueOrThrow({ where: { id: 'settings' } });
    expect(s.pricesVersion).toBe(PRICES_VERSION);
  });

  it('seeds a fresh install: the full default catalog, pools, and version, in one first read', async () => {
    // Runs last: it empties the config the earlier tests read.
    await prisma.spendSettings.delete({ where: { id: 'settings' } });
    await prisma.modelPrice.deleteMany();
    await prisma.spendPool.deleteMany();
    const r = await spendReport(range, false);
    expect(await prisma.modelPrice.count()).toBe(DEFAULT_PRICES.length);
    expect(r.pools.map(p => p.name)).toEqual(DEFAULT_POOLS.map(p => p.name));
    const s = await prisma.spendSettings.findUniqueOrThrow({ where: { id: 'settings' } });
    expect(s.seeded).toBe(true);
    expect(s.pricesVersion).toBe(PRICES_VERSION);
  });
});
