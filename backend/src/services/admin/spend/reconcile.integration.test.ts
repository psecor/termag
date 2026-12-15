/**
 * reconcileSpend against a real Postgres (T13): the token tables, the cloud
 * sessions' usage posts, the run ledger's turns and the seat readings seeded
 * in the shapes the live tables hold (the audit fixture's patterns), the
 * The analytics source round stood in for by a stub `run`. Needs TERMAG_TEST_PG_URL (an
 * admin URL); skipped without it. Set RECONCILE_DEMO=1 to print the report.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_reconcile_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => {
  if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_reconcile_${process.pid}$1`);
});

const DATE = '2026-12-02';
const NOW = new Date('2026-12-03T18:00:00Z'); // days=3 looks back over 12-01..12-03, the fixture's days inside it
const cell = (bucket: number, group: string[], metricType: string, column: string, value: number) =>
  ({ bucket_id: bucket, group, column, metric_type: metricType, metric_value: value });

/** The analytics source round's answer: Opus's api_request events and the classifier's Haiku spans, day bucket 1 = 12-02. */
const insightsRun = async (queries: Array<{ query_id: string }>) => queries.map(q => {
  if (q.query_id === 'reconcile_llm') {
    return {
      query_id: q.query_id,
      metrics: {
        bucket_count: 3,
        buckets: [
          // 0.9M in, 80k out, 1.9M read, 750k written → 3.63M tokens, within 2% of the ledger's 3.6M.
          cell(1, ['us.anthropic.claude-opus-5-5'], 'Count', '', 12),
          cell(1, ['us.anthropic.claude-opus-5-5'], 'Sum', 'input_tokens', 900_000),
          cell(1, ['us.anthropic.claude-opus-5-5'], 'Sum', 'output_tokens', 80_000),
          cell(1, ['us.anthropic.claude-opus-5-5'], 'Sum', 'cache_read_tokens', 1_900_000),
          cell(1, ['us.anthropic.claude-opus-5-5'], 'Sum', 'cache_creation_tokens', 750_000),
          cell(1, ['us.anthropic.claude-opus-5-5'], 'Sum', 'cache_creation_1h_tokens', 600_000),
        ],
      },
    };
  }
  // This fixture runs no Auto calls, so the Auto spans' own statement answers empty: the classifier
  // above is not a serving-model row the join may add.
  if (q.query_id === 'reconcile_llm_auto') return { query_id: q.query_id, metrics: { bucket_count: 3, buckets: [] } };
  return {
    query_id: q.query_id,
    metrics: {
      bucket_count: 3,
      buckets: [cell(1, ['claude-haiku-5-5'], 'Sum', 'input_tokens', 40_000)],
    },
  };
});

describe.skipIf(!adminUrl)('reconcileSpend against Postgres', () => {
  let prisma: typeof import('../../../db').prisma;
  let reconcile: typeof import('./reconcile');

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
    reconcile = await import('./reconcile');

    await prisma.user.create({ data: { id: 'u', googleId: 'g-u', googleEmail: 'u@example.com', unixUsername: 'u', displayName: 'u' } });
    await prisma.instance.create({ data: { id: 'box1', name: 'box1' } });
    await prisma.project.create({ data: { id: 'proj-p', name: 'p', userId: 'u' } });
    await prisma.workstream.create({ data: { id: 'w1', projectId: 'proj-p', name: 'main', branch: 'main', costUsd: 1.25, costTurnAt: NOW } });

    // The ledger, as the guarded sampler writes it. Opus on box1: day and model rows agree ($9.50).
    const opus = { userId: 'u', hostKey: 'box1', provider: 'claude', date: DATE, sourceKey: '-home-u-termag-projects-p', projectId: 'proj-p', workstream: 'main',
      input: BigInt(1_000_000), output: BigInt(100_000), cacheRead: BigInt(2_000_000), cacheCreate: BigInt(500_000), cacheCreate1h: BigInt(200_000), calls: 12, scannedAt: NOW };
    await prisma.tokenUsageDay.create({ data: { ...opus, agentSchema: 2 } });
    await prisma.tokenUsageModelDay.create({ data: { ...opus, model: 'us.anthropic.claude-opus-5-5', backend: 'anthropic' } });
    // vibe (mistral): a day row with no model rows (model '' when read), unpriced tokens.
    await prisma.tokenUsageDay.create({ data: { userId: 'u', hostKey: 'box1', provider: 'mistral', date: DATE, sourceKey: '', input: BigInt(10_000), calls: 1, agentSchema: 2, scannedAt: NOW } });
    // A broken bucket on box2: the model rows sum below their day row (the consistency check's catch).
    const sonnet = { userId: 'u', hostKey: 'box2', provider: 'claude', date: '2026-12-03', sourceKey: '-home-u-termag-projects-q',
      input: BigInt(800_000), calls: 3, scannedAt: NOW };
    await prisma.tokenUsageDay.create({ data: { ...sonnet, agentSchema: 2 } });
    await prisma.tokenUsageModelDay.create({ data: { ...sonnet, model: 'claude-sonnet-5-5', backend: 'bedrock', input: BigInt(500_000) } });

    // A cloud session's usage post: the ledger's claude-cloud half must carry exactly these tokens.
    await prisma.claudeRunnerSession.create({ data: { orderId: 'ord1', userId: 'u', instanceId: 'box1', slot: 2, startedAt: new Date(`${DATE}T10:00:00Z`),
      inputTokens: BigInt(100_000), outputTokens: BigInt(5_000), cacheReadTokens: BigInt(200_000), cacheCreateTokens: BigInt(50_000), usageCalls: 3, usageAt: NOW } });

    // The run ledger: one attempt, one turn, and the workstream's running total above.
    const attempt = await prisma.agentAttempt.create({ data: { userId: 'u', projectId: 'proj-p', workstreamId: 'w1', kind: 'chat', provider: 'claude',
      model: 'us.anthropic.claude-opus-5-5', effort: '', sessionId: 'engine-1', startedAt: new Date(`${DATE}T09:00:00Z`) } });
    await prisma.agentAttemptTurn.create({ data: { attemptId: attempt.id, turnId: 't1', at: new Date(`${DATE}T09:05:00Z`),
      inputTokens: BigInt(120_000), cacheWriteTokens: BigInt(30_000), cacheReadTokens: BigInt(400_000), outputTokens: BigInt(8_000), costUsd: 0.5 } });

    // The seat's latest reading.
    await prisma.seatSpendSample.create({ data: { userId: 'u', readAt: new Date(`${DATE}T17:00:00Z`), usedUsd: 12, limitUsd: 200 } });
    await prisma.seatSpendSample.create({ data: { userId: 'u', readAt: new Date(`${DATE}T16:00:00Z`), usedUsd: 11.5, limitUsd: 200 } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    if (!adminUrl) return;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('reconciles the ledger, the two token tables, the uploads, the turn ledger and the seat', async () => {
    const report = await reconcile.reconcileSpend(NOW, 3, { insightsRun });
    if (process.env.RECONCILE_DEMO) console.log(`RECONCILE_DEMO ${JSON.stringify(report, null, 1)}`);
    expect(report.window).toEqual({ from: '2026-12-01', to: '2026-12-03', days: 3 });

    // The ledger at the bucket granularity, priced through the adapter; the cloud half is a provider of its
    // own, unpriced here because this session posted no model (a session that posts one prices at it).
    expect(report.ledger.rows.map(r => [r.date, r.hostKey, r.provider, r.model, r.usd])).toEqual([
      [DATE, 'box1', 'claude', 'us.anthropic.claude-opus-5-5', 9.5],
      [DATE, 'box1', 'claude-cloud', '', null],
      [DATE, 'box1', 'mistral', '', null],
      ['2026-12-03', 'box2', 'claude', 'claude-sonnet-5-5', expect.any(Number)],
    ]);
    // Opus $9.50 + the sonnet model row (500k × $2/M input).
    expect(report.ledger.totals.usd).toBeCloseTo(10.5, 6);
    expect(report.ledger.totals.unpricedTokens).toBe(10_000 + 355_000);

    // The two token tables disagree exactly where the model rows were left short. (The cloud half
    // lives in neither table, so it is in neither sum; all token categories count.)
    expect(report.consistency).toMatchObject({ mismatchedBuckets: 1, dayTokens: 3_600_000 + 800_000 + 10_000, modelTokens: 3_600_000 + 500_000 });
    expect(report.consistency.samples).toEqual([
      { userId: 'u', hostKey: 'box2', provider: 'claude', date: '2026-12-03', sourceKey: '-home-u-termag-projects-q', dayTokens: 800_000, modelTokens: 500_000 },
    ]);

    // The uploads and the ledger's claude-cloud half carry the same columns.
    expect(report.uploads.byDay).toHaveLength(1);
    expect(report.uploads.byDay[0]).toMatchObject({ date: DATE, sessions: 1, calls: 3, input: 100_000, output: 5_000, cacheRead: 200_000, cacheCreate: 50_000, ledgerTokens: 355_000, match: true });
    expect(report.uploads.matches).toBe(true);

    // The turn ledger, beside the ledger, never differenced against it.
    expect(report.turnLedger.byDay).toEqual([{ date: DATE, attempts: 1, turns: 1, input: 120_000, cacheWrite: 30_000, cacheRead: 400_000, output: 8_000, costUsd: 0.5 }]);
    expect(report.turnLedger.totals).toEqual({ attempts: 1, turns: 1, tokens: 558_000, costUsd: 0.5 });
    expect(report.turnLedger.workstreamCostUsd).toBe(1.25);

    // The seat: the latest reading per person only.
    expect(report.seat).toEqual({ users: 1, usedUsd: 12, limitUsd: 200, latestReadAt: `${DATE}T17:00:00.000Z` });
  });

  it('compares Claude tokens against the analytics source, tokens only, when asked', async () => {
    const report = await reconcile.reconcileSpend(NOW, 3, { insights: true, insightsRun });
    expect(report.insights.error).toBeNull();
    expect(report.insights.rows.map(r => [r.date, r.model, r.tokens])).toEqual([
      [DATE, 'claude-haiku-5-5', 40_000],
      [DATE, 'claude-opus-5-5', 3_630_000],
    ]);
    // 3.6M ≥ 3.63M − 2% (3.5574M): the criterion holds, on the row and on the totals.
    expect(report.insights.comparison!.rows).toEqual([
      { date: DATE, model: 'claude-haiku-5-5', ledgerTokens: 0, insightsTokens: 40_000, delta: -40_000, pass: false },
      { date: DATE, model: 'claude-opus-5-5', ledgerTokens: 3_600_000, insightsTokens: 3_630_000, delta: -30_000, pass: true },
    ]);
    expect(report.insights.comparison!.pass).toBe(true);
    // The ledger seeing more is expected; the ledger-only pair is named, not hidden.
    expect(report.insights.comparison!.missing).toEqual([{ date: '2026-12-03', model: 'claude-sonnet-5-5', ledgerTokens: 500_000 }]);
  });

  it('counts every mismatched bucket, not just the ten it samples', async () => {
    // 501 model rows with no day row (one past the old 500-row cap), on a November day outside the other cases' window.
    await prisma.tokenUsageModelDay.createMany({ data: Array.from({ length: 501 }, (_, i) => ({
      userId: 'u', hostKey: 'box3', provider: 'claude', date: '2026-11-10', sourceKey: `-src-${String(i).padStart(3, '0')}`,
      model: 'claude-sonnet-5-5', backend: 'bedrock', input: BigInt(1_000), calls: 1, scannedAt: NOW })) });
    const report = await reconcile.reconcileSpend(new Date('2026-11-10T12:00:00Z'), 1);
    expect(report.consistency.mismatchedBuckets).toBe(501);
    expect(report.consistency.samples).toHaveLength(10);
    expect(report.consistency.samples[0]).toMatchObject({ hostKey: 'box3', sourceKey: '-src-000', dayTokens: 0, modelTokens: 1_000 });
  });

  it("counts an attempt once over the window and the seat only from the end's billing month", async () => {
    // Early November, outside the other cases' windows. One attempt whose two turns end on different days.
    const attempt = await prisma.agentAttempt.create({ data: { userId: 'u', projectId: 'proj-p', workstreamId: 'w1', kind: 'chat', provider: 'claude',
      model: 'claude-opus-5-5', effort: '', sessionId: 'engine-2', startedAt: new Date('2026-11-01T09:00:00Z') } });
    for (const [turnId, at] of [['t-nov1', '2026-11-01T09:05:00Z'], ['t-nov2', '2026-11-02T09:05:00Z']]) {
      await prisma.agentAttemptTurn.create({ data: { attemptId: attempt.id, turnId, at: new Date(at), inputTokens: BigInt(1_000), outputTokens: BigInt(10), costUsd: 0.01 } });
    }
    // u2's only reading is October's month to date: last month's spend, not November's.
    await prisma.user.create({ data: { id: 'u2', googleId: 'g-u2', googleEmail: 'u2@example.com', unixUsername: 'u2', displayName: 'u2' } });
    await prisma.seatSpendSample.create({ data: { userId: 'u2', readAt: new Date('2026-10-31T20:00:00Z'), usedUsd: 80, limitUsd: 200 } });
    await prisma.seatSpendSample.create({ data: { userId: 'u', readAt: new Date('2026-11-02T08:00:00Z'), usedUsd: 5, limitUsd: 200 } });

    const report = await reconcile.reconcileSpend(new Date('2026-11-02T12:00:00Z'), 3); // 10-31..11-02
    expect(report.turnLedger.byDay.map(d => [d.date, d.attempts])).toEqual([['2026-11-01', 1], ['2026-11-02', 1]]);
    expect(report.turnLedger.totals).toMatchObject({ attempts: 1, turns: 2 });
    expect(report.seat).toEqual({ users: 1, usedUsd: 5, limitUsd: 200, latestReadAt: '2026-11-02T08:00:00.000Z' });
  });

  // Both of db.ts's clients: the native engine (URL auth) and the pg driver adapter (IAM auth), whose
  // transactions ignore Prisma's isolationLevel option, so the level has to come from the SQL.
  it.each([
    ['native', '2026-09-15', false],
    ['pg driver adapter', '2026-09-16', true],
  ] as const)('reads every table from one snapshot (%s client), so a write between two statements cannot look like drift', async (_label, day, adapter) => {
    // September, outside the other cases' windows. Right after the report's first statement (the ledger),
    // another connection posts a cloud session's usage and a turn end; the later statements must not see them.
    const writer = new Client({ connectionString: dbUrl });
    await writer.connect();
    const { PrismaClient } = await import('@prisma/client');
    const { PrismaPg } = await import('@prisma/adapter-pg');
    const { Pool } = await import('pg');
    const pool = adapter ? new Pool({ connectionString: dbUrl }) : null;
    const client = pool ? new PrismaClient({ adapter: new PrismaPg(pool) }) : prisma;
    const orig = client.$transaction.bind(client) as (...a: unknown[]) => Promise<unknown>;
    let wrote = false;
    let isolation: string | null = null;
    const db = {
      $transaction: ((fn: (tx: unknown) => Promise<unknown>, opts: unknown) =>
        orig(async (tx: Record<string | symbol, unknown>) => fn(new Proxy(tx, {
          get(t, k) {
            const v = t[k];
            if (k !== '$queryRaw') return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
            return async (...args: unknown[]) => {
              const r = await (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
              if (!wrote) {
                wrote = true;
                const shown = await (t.$queryRawUnsafe as (q: string) => Promise<Array<{ transaction_isolation: string }>>)('SHOW transaction_isolation');
                isolation = shown[0].transaction_isolation;
                await writer.query(`INSERT INTO claude_runner_sessions ("id", "orderId", "userId", "instanceId", "slot", "startedAt", "inputTokens", "usageCalls", "usageAt")
                  VALUES ($1, $1, 'u', 'box1', 3, $2, 4000, 1, now())`, [`race-${day}`, `${day}T10:00:00Z`]);
                const a2 = await prisma.agentAttempt.create({ data: { userId: 'u', projectId: 'proj-p', workstreamId: 'w1', kind: 'chat', provider: 'claude',
                  model: 'claude-opus-5-5', effort: '', sessionId: `engine-${day}`, startedAt: new Date(`${day}T09:00:00Z`) } });
                await writer.query(`INSERT INTO agent_attempt_turns ("id", "attemptId", "turnId", "at", "inputTokens") VALUES ($1, $2, $1, $3, 1000)`, [`turn-${day}`, a2.id, `${day}T09:05:00Z`]);
              }
              return r;
            };
          },
        })), opts)) as typeof prisma.$transaction,
    };
    try {
      const now = new Date(`${day}T12:00:00Z`);
      const report = await reconcile.reconcileSpend(now, 1, { db });
      expect(wrote).toBe(true);
      expect(isolation).toBe('repeatable read');
      // The ledger (read first) saw no cloud post, and neither did the uploads or the turn ledger read after it.
      expect(report.ledger.rows).toEqual([]);
      expect(report.uploads).toEqual({ byDay: [], matches: true });
      expect(report.turnLedger.totals).toMatchObject({ attempts: 0, turns: 0 });
      // The writes did land: a fresh report sees both, and they agree.
      const after = await reconcile.reconcileSpend(now, 1, { db: client });
      expect(after.uploads.matches).toBe(true);
      expect(after.uploads.byDay).toHaveLength(1);
      expect(after.turnLedger.totals).toMatchObject({ attempts: 1, turns: 1 });
    } finally {
      if (pool) { await client.$disconnect(); await pool.end(); }
      await writer.end();
    }
  });

  it('reports a failed analytics source round instead of throwing', async () => {
    const failed = await reconcile.fetchInsightsClaude('2026-12-01', '2026-12-03', async () => {
      throw new Error('graph down');
    });
    expect(failed).toMatchObject({ ok: false, configured: true, error: expect.stringContaining('graph down') });
  });
});
