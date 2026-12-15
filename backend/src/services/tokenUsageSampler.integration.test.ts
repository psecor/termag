/**
 * persistHost against a real Postgres: a rescan is authoritative for the model
 * rows of the buckets it reports, so token_usage_model_days always sums to the
 * token_usage_days row beside it.
 * Needs TERMAG_TEST_PG_URL (an admin URL, e.g. postgresql://postgres:pw@127.0.0.1:55499/postgres).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_usage_persist_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_usage_persist_${process.pid}$1`); });

// The box and the flag, as runUserScan sees them; no box is connected unless a test says so.
const box = vi.hoisted(() => ({
  agents: [] as Array<{ userId: string; unixUsername: string; instanceId: string }>,
  capabilities: [] as string[],
  flag: false,
  requests: [] as Array<Record<string, unknown>>,
  respond: async (): Promise<unknown> => ({ schema: 2, sources: {} }),
}));
vi.mock('./agentRegistry', async (orig) => ({
  ...(await orig<typeof import('./agentRegistry')>()),
  getConnectedAgents: () => box.agents,
  projectAgentCapabilities: () => box.capabilities,
  sendForProject: async (_host: unknown, _type: string, payload: Record<string, unknown>) => { box.requests.push(payload); return box.respond(); },
}));
vi.mock('./featureFlags', async (orig) => ({
  ...(await orig<typeof import('./featureFlags')>()),
  boolVariation: async (key: string, _user: unknown, fallback: boolean) => (key === 'usage-ledger-writes-enabled' ? box.flag : fallback),
}));

// POST /api/usage/rescan as user u1, for the route test.
vi.mock('../middleware/auth', async (orig) => ({
  ...(await orig<typeof import('../middleware/auth')>()),
  requireAuth: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'u1', unixUsername: 'u1' }; next(); },
}));

const NOW = new Date('2026-11-05T12:00:00Z');
const D = '2026-11-04';
const day = (input: number) => ({ input, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 });
const bucket = (dir: string, models: Record<string, number>) => ({
  dir, cwdHint: null,
  days: { [D]: day(Object.values(models).reduce((a, n) => a + n, 0)) },
  models: Object.entries(models).map(([model, n]) => ({ model, backend: '', days: { [D]: day(n) } })),
});

describe.skipIf(!adminUrl)('persistHost against Postgres', () => {
  let prisma: typeof import('../db').prisma;
  let s: typeof import('./tokenUsageSampler');
  let q: typeof import('./admin/usageQueries');
  let range: import('./admin/range').Range;

  const scan = async (raw: unknown, at = NOW) => {
    const norm = s.normalizeScanResponse(raw);
    await s.persistHost('u1', 'box1', norm, s.resolveRows(norm.rows, 'u1', []), s.resolveRows(norm.modelRows, 'u1', []), at);
  };
  // xmin changes whenever Postgres writes a new version of the row.
  const versions = async (table: 'token_usage_days' | 'token_usage_model_days') =>
    (await prisma.$queryRawUnsafe<Array<{ id: string; xmin: string; scannedAt: Date; updatedAt: Date }>>(
      `SELECT id, xmin::text AS xmin, "scannedAt", "updatedAt" FROM ${table} ORDER BY "sourceKey", id`));
  const models = async () => (await prisma.tokenUsageModelDay.findMany({ where: { userId: 'u1' }, orderBy: [{ sourceKey: 'asc' }, { model: 'asc' }] }))
    .map(r => [r.sourceKey, r.model, Number(r.input)]);
  const expectReportsAgree = async () => {
    const byModel = await q.tokenReport(range, ['model']);
    const byBackend = await q.tokenReport(range, ['backend']);
    const plain = await q.tokenReport(range, ['user']);
    expect(byModel.totals).toEqual(plain.totals);
    expect(byBackend.totals).toEqual(plain.totals);
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../db'));
    s = await import('./tokenUsageSampler');
    q = await import('./admin/usageQueries');
    const { parseRange } = await import('./admin/range');
    range = parseRange({ range: '7d' }, NOW) as import('./admin/range').Range;
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
  }, 120_000);

  beforeEach(async () => {
    await prisma.tokenUsageHour.deleteMany({});
    await prisma.claudeRunnerSession.deleteMany({});
    await prisma.tokenUsageModelDay.deleteMany({});
    await prisma.tokenUsageDay.deleteMany({});
    await prisma.agentThread.deleteMany({});
    Object.assign(box, { agents: [], capabilities: [], flag: false, requests: [], respond: async () => ({ schema: 2, sources: {} }) });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    if (!adminUrl) return;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('a rescan that no longer reports a model for a bucket deletes its model row; an errored dir keeps its rows', async () => {
    await scan({ schema: 2, sources: { claude: { buckets: [bucket('dir-a', { opus: 20, haiku: 10 }), bucket('dir-b', { opus: 5 })] } } });
    expect(await models()).toEqual([['dir-a', 'haiku', 10], ['dir-a', 'opus', 20], ['dir-b', 'opus', 5]]);
    await scan({ schema: 2, sources: { claude: { buckets: [bucket('dir-a', { opus: 20 })], errors: [{ dir: 'dir-b', file: 'x.jsonl', error: 'EACCES' }] } } });
    expect(await models()).toEqual([['dir-a', 'opus', 20], ['dir-b', 'opus', 5]]);
    await expectReportsAgree();
  });

  it('a rescan of a bucket from an agent without models[] deletes its model rows', async () => {
    await scan({ schema: 2, sources: { claude: { buckets: [bucket('dir-a', { opus: 20, haiku: 10 })] } } });
    await scan({ schema: 2, sources: { claude: { buckets: [{ dir: 'dir-a', cwdHint: null, days: { [D]: day(30) } }] } } });
    expect(await models()).toEqual([]);
    await expectReportsAgree();
  });

  it('a flip back to schema 1 deletes the model rows with the schema-2 day rows', async () => {
    await scan({ schema: 2, sources: { claude: { buckets: [bucket('dir-a', { opus: 20, haiku: 10 })] } } });
    await scan({ providers: { claude: { [D]: day(30) } } });
    expect(await prisma.tokenUsageDay.count({ where: { userId: 'u1', sourceKey: { not: '' } } })).toBe(0);
    expect(await models()).toEqual([]);
    await expectReportsAgree();
  });

  it('writes the scannedAt it is given as Prisma does (UTC), and ids and updatedAt for new rows', async () => {
    await scan({ schema: 2, sources: { claude: { buckets: [bucket('dir-a', { opus: 20 })] } } });
    const [d] = await prisma.tokenUsageDay.findMany({ where: { userId: 'u1' } });
    expect(d.scannedAt.toISOString()).toBe(NOW.toISOString());
    expect(d.id).toBeTruthy();
    expect(Math.abs(d.updatedAt.getTime() - Date.now())).toBeLessThan(60_000);
    expect(d.estimated).toBe(false);
    expect(Number(d.input)).toBe(20);
    const [m] = await prisma.tokenUsageModelDay.findMany({ where: { userId: 'u1' } });
    expect(m.scannedAt.toISOString()).toBe(NOW.toISOString());
  });

  it('a rescan with the same numbers rewrites no row; a changed day is rewritten, its neighbours are not', async () => {
    const raw = (opusA: number) => ({ schema: 2, sources: { claude: { buckets: [bucket('dir-a', { opus: opusA }), bucket('dir-b', { opus: 5 })] } } });
    await scan(raw(20));
    const days0 = await versions('token_usage_days');
    const models0 = await versions('token_usage_model_days');
    await scan(raw(20), new Date(NOW.getTime() + 300_000));
    expect(await versions('token_usage_days')).toEqual(days0);
    expect(await versions('token_usage_model_days')).toEqual(models0);

    const later = new Date(NOW.getTime() + 600_000);
    await scan(raw(25), later);
    const days1 = await versions('token_usage_days');
    expect(days1[0].xmin).not.toBe(days0[0].xmin);       // dir-a changed
    expect(days1[0].scannedAt.toISOString()).toBe(later.toISOString());
    expect(days1[1]).toEqual(days0[1]);                  // dir-b didn't
    expect((await models()).map(r => r[2])).toEqual([25, 5]);
    await expectReportsAgree();
  });

  it('a scan that reports one bucket-day twice keeps the last, as the per-row upserts did', async () => {
    await scan({ schema: 2, sources: { codex: { buckets: [
      { cwdHint: '/w/a', days: { [D]: day(1) } },
      { cwdHint: '/w/a', days: { [D]: day(7) } },
    ] } } });
    const rows = await prisma.tokenUsageDay.findMany({ where: { userId: 'u1' } });
    expect(rows.map(r => Number(r.input))).toEqual([7]);
  });

  it('writes a host of 2,500 rows (more than one statement) in full', async () => {
    const days: Record<string, ReturnType<typeof day>> = {};
    for (let i = 0; i < 250; i++) days[new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10)] = day(i + 1);
    const buckets = Array.from({ length: 10 }, (_, k) => ({ dir: `dir-${k}`, cwdHint: null, days }));
    await scan({ schema: 2, sources: { claude: { buckets } } });
    expect(await prisma.tokenUsageDay.count({ where: { userId: 'u1' } })).toBe(2500);
  });
  // ── T14 under usage-ledger-writes-enabled (persistHost's guarded path) ──
  const guarded = async (raw: unknown, at = NOW) => {
    const norm = s.normalizeScanResponse(raw);
    return s.persistHostGuarded('u1', 'box1', norm, s.resolveRows(norm.rows, 'u1', []), s.resolveRows(norm.modelRows, 'u1', []), at);
  };
  const claude = (...buckets: unknown[]) => ({ schema: 2, scannerVersion: 1, sources: { claude: { buckets } } });
  const OPUS = 'claude-opus-5-5';
  const days = async () => (await prisma.tokenUsageDay.findMany({ where: { userId: 'u1' }, orderBy: [{ sourceKey: 'asc' }, { date: 'asc' }] }))
    .map(r => [r.sourceKey, r.date, Number(r.input)]);

  it('guarded: prune — a day that lost a file keeps its day row and model set', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 100 })));
    const r = await guarded(claude(bucket('dir-a', { [OPUS]: 40 })));
    expect(r).toMatchObject({ written: 0, kept: 1 });
    expect(await models()).toEqual([['dir-a', OPUS, 100]]);
    expect(await days()).toEqual([['dir-a', D, 100]]);
    await expectReportsAgree();
  });

  it('guarded: a growing day is written, as on main', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 100 })));
    await guarded(claude(bucket('dir-a', { [OPUS]: 150, 'claude-haiku-5-5': 3 })));
    expect(await models()).toEqual([['dir-a', OPUS, 150], ['dir-a', 'claude-haiku-5-5', 3]].sort((a, b) => String(a[1]).localeCompare(String(b[1]))));
    expect(await days()).toEqual([['dir-a', D, 153]]);
  });

  it('guarded: model-set shrink keeps the set whole', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 20, 'claude-haiku-5-5': 10 })));
    await guarded(claude(bucket('dir-a', { [OPUS]: 20 })));
    expect(await models()).toEqual([['dir-a', 'claude-haiku-5-5', 10], ['dir-a', OPUS, 20]]);
    expect(await days()).toEqual([['dir-a', D, 30]]);
  });

  it('guarded: a same-token-total swap of expensive for cheap tokens is refused', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 1_000_000 })));
    expect(await guarded(claude(bucket('dir-a', { 'claude-haiku-5-5': 1_000_000 })))).toMatchObject({ kept: 1 });
    expect(await models()).toEqual([['dir-a', OPUS, 1_000_000]]);
  });

  it('guarded: reclassification replaces the set whole, so the old key is not left beside the new one', async () => {
    const at = (backend: string) => ({ dir: 'dir-a', cwdHint: null, days: { [D]: day(500) }, models: [{ model: 'auto', backend, days: { [D]: day(500) } }] });
    await guarded(claude(at('anthropic')));
    await guarded(claude(at('fireworks')));
    const rows = await prisma.tokenUsageModelDay.findMany({ where: { userId: 'u1' } });
    expect(rows.map(r => [r.backend, r.model, Number(r.input)])).toEqual([['fireworks', 'auto', 500]]);
    await expectReportsAgree();
  });

  it('guarded: buckets the scan does not report keep their rows, and an errored dir keeps its set', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 5 }), bucket('dir-b', { [OPUS]: 7 })));
    await guarded({ schema: 2, sources: { claude: { buckets: [bucket('dir-a', { [OPUS]: 6 })], errors: [{ dir: 'dir-b', file: 'x', error: 'EACCES' }] } } });
    expect(await models()).toEqual([['dir-a', OPUS, 6], ['dir-b', OPUS, 7]]);
  });

  it('guarded: a flip to schema 1 with fewer tokens writes nothing, and never leaves both schemas on a date', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 20, 'claude-haiku-5-5': 10 })));
    const r = await guarded({ providers: { claude: { [D]: day(25) } } });
    expect(r).toMatchObject({ flipKept: 1, written: 0 });
    expect(await days()).toEqual([['dir-a', D, 30]]);
    expect(await prisma.tokenUsageDay.count({ where: { userId: 'u1', sourceKey: '' } })).toBe(0);
  });

  it('guarded: a flip to schema 1 with as many tokens replaces the other schema (models too)', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 20, 'claude-haiku-5-5': 10 })));
    expect(await guarded({ providers: { claude: { [D]: day(30) } } })).toMatchObject({ flipReplaced: 1 });
    expect(await days()).toEqual([['', D, 30]]);
    expect(await models()).toEqual([]);
    await expectReportsAgree();
  });

  it('guarded: a schema-2 bucket with no cwd (sourceKey \'\') is not mistaken for schema 1', async () => {
    // A Codex bucket without a cwd has sourceKey '' under schema 2, like every schema-1 row.
    const codex = (cwdInput: number, bareInput: number) => ({ schema: 2, sources: { codex: { buckets: [
      { cwdHint: '/w/a', days: { [D]: day(cwdInput) }, models: [{ model: 'gpt', backend: 'openai', days: { [D]: day(cwdInput) } }] },
      { cwdHint: null, days: { [D]: day(bareInput) }, models: [{ model: 'gpt', backend: 'openai', days: { [D]: day(bareInput) } }] },
    ] } } });
    await guarded(codex(100, 5));
    const r = await guarded(codex(100, 4));
    expect(r).toMatchObject({ flipKept: 0, flipReplaced: 0, written: 1, kept: 1 });
    expect(await days()).toEqual([['', D, 5], ['/w/a', D, 100]]);
    expect(await models()).toEqual([['', 'gpt', 5], ['/w/a', 'gpt', 100]]);
  });

  it('guarded: a flip back to schema 2 keeps the larger set in either direction', async () => {
    await guarded({ providers: { claude: { [D]: day(30) } } });
    expect(await guarded(claude(bucket('dir-a', { [OPUS]: 10 })))).toMatchObject({ flipKept: 1 });
    expect(await days()).toEqual([['', D, 30]]);
    expect(await guarded(claude(bucket('dir-a', { [OPUS]: 20 }), bucket('dir-b', { [OPUS]: 15 })))).toMatchObject({ flipReplaced: 1, written: 2 });
    expect(await days()).toEqual([['dir-a', D, 20], ['dir-b', D, 15]]);
  });

  it('guarded: the first versioned scan does not lower rows stored before versions; nor does a version bump today', async () => {
    await guarded(claude(bucket('dir-a', { [OPUS]: 100 })));
    const lower = { ...bucket('dir-a', { [OPUS]: 50 }), fileSets: { [D]: { hash: 'h', count: 1 } } };
    expect(await guarded(claude(lower))).toMatchObject({ kept: 1 });
    // Stored rows carry no filesHash until T2, so even a higher version has no proof.
    expect(await guarded({ ...claude(lower), scannerVersion: 2 })).toMatchObject({ kept: 1 });
    expect(await days()).toEqual([['dir-a', D, 100]]);
  });

  // ── T2: the 1-hour column, scannerVersion and the day's file set ──
  const withSplit = (dir: string, cc: number, hour: number, extra: Record<string, unknown> = {}) => ({
    dir, cwdHint: null,
    days: { [D]: { ...day(0), cacheCreate: cc, cacheCreate1h: hour } },
    models: [{ model: OPUS, backend: '', days: { [D]: { ...day(0), cacheCreate: cc, cacheCreate1h: hour } } }],
    fileSets: { [D]: { hash: 'files-1', count: 2 } },
    ...extra,
  });

  it('T2: writes the 1-hour column, scannerVersion and the file set, on main\'s path and the guarded one', async () => {
    for (const write of [scan, guarded]) {
      await prisma.tokenUsageModelDay.deleteMany({});
      await prisma.tokenUsageDay.deleteMany({});
      await write({ ...claude(withSplit('dir-a', 1000, 600)), scannerVersion: 3 });
      const [d] = await prisma.tokenUsageDay.findMany({ where: { userId: 'u1' } });
      expect([Number(d.cacheCreate), Number(d.cacheCreate1h), d.scannerVersion, d.filesHash, d.filesCount]).toEqual([1000, 600, 3, 'files-1', 2]);
      const [m] = await prisma.tokenUsageModelDay.findMany({ where: { userId: 'u1' } });
      expect([Number(m.cacheCreate1h), m.scannerVersion]).toEqual([600, 3]);
    }
    // tokenSourceSql carries the column to every reader.
    const { tokenSourceSql } = await import('./admin/tokenSource');
    const [row] = await prisma.$queryRaw<Array<{ h: number }>>`SELECT SUM("cacheCreate1h")::float8 AS h FROM ${tokenSourceSql(D, D, 'u1')} t`;
    expect(row.h).toBe(600);
  });

  it('T2: a 1-hour write only the new split names replaces a row stored before T2', async () => {
    await guarded(claude(withSplit('dir-a', 1000, 0, { fileSets: undefined })));
    expect(await guarded(claude(withSplit('dir-a', 1000, 600)))).toMatchObject({ written: 1 });
    const [d] = await prisma.tokenUsageDay.findMany({ where: { userId: 'u1' } });
    expect(Number(d.cacheCreate1h)).toBe(600);
  });

  it('T2: a higher scannerVersion over the same files lowers a Claude day; over a changed file set it does not', async () => {
    await guarded({ ...claude(withSplit('dir-a', 1000, 600)), scannerVersion: 1 });
    // Same files, a fixed over-count: the day goes down.
    expect(await guarded({ ...claude(withSplit('dir-a', 800, 500)), scannerVersion: 2 })).toMatchObject({ written: 1 });
    expect((await days())[0][2]).toBe(0);
    expect(Number((await prisma.tokenUsageDay.findFirstOrThrow({ where: { userId: 'u1' } })).cacheCreate)).toBe(800);
    // A file pruned since (another hash): even a newer version keeps the stored day.
    const pruned = withSplit('dir-a', 100, 50, { fileSets: { [D]: { hash: 'files-2', count: 1 } } });
    expect(await guarded({ ...claude(pruned), scannerVersion: 3 })).toMatchObject({ kept: 1 });
    const kept = await prisma.tokenUsageDay.findFirstOrThrow({ where: { userId: 'u1' } });
    expect([Number(kept.cacheCreate), kept.scannerVersion, kept.filesHash]).toEqual([800, 2, 'files-1']);
  });

  // ── T3: ask clones resolve to (AgentThread.projectId, ask-<thread>) ──
  const askFixture = async () => {
    await prisma.agentThread.deleteMany({});
    await prisma.workstream.deleteMany({});
    await prisma.project.deleteMany({});
    await prisma.instance.deleteMany({});
    await prisma.instance.create({ data: { id: 'box1', name: 'box1', userId: 'u1', hostHome: '/home/termag' } });
    await prisma.project.create({ data: { id: 'proj-q', name: 'q', userId: 'u1', instanceId: 'box1' } });
    const ws = await prisma.workstream.create({ data: { projectId: 'proj-q', name: 'ask-thr1', branch: 'ask-thr1' } });
    await prisma.agentThread.create({ data: { id: 'thr1', originUserId: 'u1', projectId: 'proj-q', instanceId: 'box1', chatWorkstreamId: ws.id } });
    // A thread whose chat workstream is gone still names ask-<thread>.
    await prisma.agentThread.create({ data: { id: 'thr2', originUserId: 'u1', projectId: 'proj-q', instanceId: 'box1' } });
    return s.loadAskCandidates('u1', 'u1');
  };
  const CLONE1 = '-home-termag--termag-subagent-threads-thr1-repo';

  it('T3: loads the box\'s threads as ask candidates, the clone on the box\'s own home', async () => {
    const asks = await askFixture();
    expect(asks.sort((x, y) => x.threadId.localeCompare(y.threadId))).toEqual([
      { threadId: 'thr1', projectId: 'proj-q', instanceId: 'box1', workstream: 'ask-thr1', cloneDir: '/home/termag/.termag/subagent/threads/thr1/repo' },
      { threadId: 'thr2', projectId: 'proj-q', instanceId: 'box1', workstream: 'ask-thr2', cloneDir: '/home/termag/.termag/subagent/threads/thr2/repo' },
    ]);
  });

  it('T3: a scan resolves an ask clone\'s rows, day and model, when given the box\'s threads', async () => {
    const asks = await askFixture();
    const norm = s.normalizeScanResponse(claude(bucket(CLONE1, { [OPUS]: 7 })));
    await s.persistHostGuarded('u1', 'box1', norm, s.resolveRows(norm.rows, 'u1', [], 'box1', asks), s.resolveRows(norm.modelRows, 'u1', [], 'box1', asks), NOW);
    const [d] = await prisma.tokenUsageDay.findMany({ where: { userId: 'u1' } });
    const [m] = await prisma.tokenUsageModelDay.findMany({ where: { userId: 'u1' } });
    expect([d.projectId, d.workstream, m.projectId, m.workstream]).toEqual(['proj-q', 'ask-thr1', 'proj-q', 'ask-thr1']);
  });

  it('T3: the one-off backfill moves every stored row of a clone, attributed or not, and runs again as a no-op', async () => {
    const asks = await askFixture();
    await scan(claude(bucket(CLONE1, { [OPUS]: 7 }), bucket('-home-termag--termag-subagent-threads-thr9-repo', { [OPUS]: 3 })));
    // An old row from 2025, beyond any rescan, and one a bad rule once pinned elsewhere.
    await prisma.tokenUsageDay.create({ data: { userId: 'u1', hostKey: 'box1', provider: 'claude', date: '2025-01-02', sourceKey: CLONE1, input: 5n, calls: 1, agentSchema: 2, scannedAt: NOW, projectId: 'proj-q', workstream: 'main' } });
    // The same path on another box is another clone.
    await prisma.tokenUsageDay.create({ data: { userId: 'u1', hostKey: 'box2', provider: 'claude', date: D, sourceKey: CLONE1, input: 4n, calls: 1, agentSchema: 2, scannedAt: NOW } });
    expect(await s.backfillAskSources('u1', asks)).toBe(2);
    const rows = await prisma.tokenUsageDay.findMany({ where: { userId: 'u1' }, orderBy: [{ hostKey: 'asc' }, { sourceKey: 'asc' }, { date: 'asc' }] });
    expect(rows.map(r => [r.hostKey, r.sourceKey.includes('thr1') ? 'thr1' : 'thr9', r.date, r.projectId, r.workstream])).toEqual([
      ['box1', 'thr1', '2025-01-02', 'proj-q', 'ask-thr1'],
      ['box1', 'thr1', D, 'proj-q', 'ask-thr1'],
      ['box1', 'thr9', D, null, null], // no such thread: stays unattributed
      ['box2', 'thr1', D, null, null],
    ]);
    const models = await prisma.tokenUsageModelDay.findMany({ where: { userId: 'u1', sourceKey: CLONE1 } });
    expect(models.map(m => m.workstream)).toEqual(['ask-thr1']);
    expect(await s.backfillAskSources('u1', asks)).toBe(0);
  });

  it('T3: an owner with no box connected still gets the backfill, from a rescan, under the flag only', async () => {
    const asks = await askFixture();
    expect(asks.length).toBeGreaterThan(0);
    await prisma.tokenUsageDay.create({ data: { userId: 'u1', hostKey: 'box1', provider: 'claude', date: '2025-01-02', sourceKey: CLONE1, input: 5n, calls: 1, agentSchema: 2, scannedAt: NOW } });
    s.resetUserStateForTests('u1'); // as after a restart, whatever ran before this test
    box.agents = []; // the box hibernates
    box.flag = false;
    await s.runUserScan('u1');
    expect((await prisma.tokenUsageDay.findFirstOrThrow({ where: { sourceKey: CLONE1 } })).workstream).toBeNull();
    box.flag = true;
    await s.runUserScan('u1');
    expect(box.requests).toEqual([]); // nothing was scanned
    expect((await prisma.tokenUsageDay.findFirstOrThrow({ where: { sourceKey: CLONE1 } })).workstream).toBe('ask-thr1');
  });

  it('a parked box\'s rows resolve to a project made after they were written, on every offline scan, the backfill already done (Devin on #2539)', async () => {
    await askFixture();
    const row = { userId: 'u1', hostKey: 'box1', provider: 'claude', date: D, sourceKey: '-home-u1-code-web', input: 5n, calls: 1, scannedAt: NOW };
    await prisma.tokenUsageDay.create({ data: { ...row, cwdHint: '/home/u1/code/web', agentSchema: 2 } });
    await prisma.tokenUsageModelDay.create({ data: { ...row, model: OPUS, backend: '' } });
    s.resetUserStateForTests('u1');
    box.agents = []; // the box is parked
    box.flag = true;
    await s.runUserScan('u1'); // runs the once-per-process ask backfill; the row is under no project yet
    expect((await prisma.tokenUsageDay.findFirstOrThrow({ where: { sourceKey: row.sourceKey } })).projectId).toBeNull();
    await prisma.project.create({ data: { id: 'proj-web', name: 'web', userId: 'u1', instanceId: 'box1', dir: '/home/u1/code/web' } });
    box.flag = false;
    await s.runUserScan('u1'); // off, the offline scan touches nothing
    expect((await prisma.tokenUsageDay.findFirstOrThrow({ where: { sourceKey: row.sourceKey } })).projectId).toBeNull();
    box.flag = true;
    await s.runUserScan('u1');
    expect(box.requests).toEqual([]); // nothing was scanned
    const [d] = await prisma.tokenUsageDay.findMany({ where: { sourceKey: row.sourceKey } });
    const [m] = await prisma.tokenUsageModelDay.findMany({ where: { sourceKey: row.sourceKey } });
    expect([d.projectId, d.workstream, m.projectId, m.workstream]).toEqual(['proj-web', 'main', 'proj-web', 'main']);
  });

  // fireworks-gap-1207: a warm-pool box keeps the baked /home/termag whatever the owner's unixUsername,
  // and its agent has no path_remap, so its project rows only resolve through Instance.hostHome.
  const APP_DIR = '/home/termag/termag/projects/applications';
  const APP_KEY = '-home-termag-termag-projects-applications';
  const FW = 'accounts/fireworks/models/glm-5p3';

  it("a warm box's project chat resolves under the box's home on a connected scan (fireworks-gap-1207)", async () => {
    await askFixture(); // box1 at /home/termag, owner u1
    await prisma.project.create({ data: { id: 'proj-app', name: 'applications', userId: 'u1', instanceId: 'box1' } });
    s.resetUserStateForTests('u1');
    box.agents = [{ userId: 'u1', unixUsername: 'u1', instanceId: 'box1' }];
    box.flag = true;
    box.respond = async () => ({ schema: 2, scannerVersion: 1, sources: { claude: { buckets: [{
      dir: APP_KEY, cwdHint: APP_DIR, days: { [D]: day(9) }, models: [{ model: FW, backend: 'fireworks', days: { [D]: day(9) } }],
    }] } } });
    await s.runUserScan('u1');
    const [d] = await prisma.tokenUsageDay.findMany({ where: { sourceKey: APP_KEY } });
    const [m] = await prisma.tokenUsageModelDay.findMany({ where: { sourceKey: APP_KEY } });
    expect([d.projectId, d.workstream, m.projectId, m.workstream, m.backend]).toEqual(['proj-app', 'main', 'proj-app', 'main', 'fireworks']);
    box.agents = [];
  });

  it("a warm box's project rows written unattributed are tied to the project by the next sweep (fireworks-gap-1207 backfill)", async () => {
    await askFixture();
    await prisma.project.create({ data: { id: 'proj-app', name: 'applications', userId: 'u1', instanceId: 'box1' } });
    // As the old resolver wrote them: no project, under the box's own spelling.
    const row = { userId: 'u1', hostKey: 'box1', provider: 'claude', date: D, sourceKey: APP_KEY, input: 9n, calls: 1, scannedAt: NOW };
    await prisma.tokenUsageDay.create({ data: { ...row, cwdHint: APP_DIR, agentSchema: 2 } });
    await prisma.tokenUsageModelDay.create({ data: { ...row, model: FW, backend: 'fireworks' } });
    s.resetUserStateForTests('u1');
    box.agents = []; // offline: the sweep reads only the database (a connected scan runs the same sweep after it)
    box.flag = true;
    await s.runUserScan('u1');
    expect(box.requests).toEqual([]);
    const [d] = await prisma.tokenUsageDay.findMany({ where: { sourceKey: APP_KEY } });
    const [m] = await prisma.tokenUsageModelDay.findMany({ where: { sourceKey: APP_KEY } });
    expect([d.projectId, d.workstream, m.projectId, m.workstream]).toEqual(['proj-app', 'main', 'proj-app', 'main']);
  });

  it("a deleted warm-box project's rows stay unattributed, never moving to a same-named project on another warm box (Devin on #2589)", async () => {
    await askFixture(); // box1 at /home/termag
    await prisma.instance.create({ data: { id: 'box2', name: 'box2', userId: 'u1', hostHome: '/home/termag' } });
    // box2's `applications` is deleted (deleteChatFor): its rows keep their host and lose the project. box1's remains.
    await prisma.project.create({ data: { id: 'proj-app', name: 'applications', userId: 'u1', instanceId: 'box1' } });
    const row = { userId: 'u1', hostKey: 'box2', provider: 'claude', date: D, sourceKey: APP_KEY, input: 9n, calls: 1, scannedAt: NOW };
    await prisma.tokenUsageDay.create({ data: { ...row, cwdHint: APP_DIR, agentSchema: 2 } });
    await prisma.tokenUsageModelDay.create({ data: { ...row, model: FW, backend: 'fireworks' } });
    s.resetUserStateForTests('u1');
    box.agents = [];
    box.flag = true;
    for (let i = 0; i < 2; i++) await s.runUserScan('u1');
    const [d] = await prisma.tokenUsageDay.findMany({ where: { hostKey: 'box2' } });
    const [m] = await prisma.tokenUsageModelDay.findMany({ where: { hostKey: 'box2' } });
    expect([d.projectId, m.projectId]).toEqual([null, null]);
  });

  it('T3: POST /api/usage/rescan with no box connected runs the backfill and returns the ask\'s attribution, unthrottled', async () => {
    const express = (await import('express')).default;
    const { usageRouter } = await import('../routes/usage');
    await askFixture();
    await prisma.tokenUsageDay.create({ data: { userId: 'u1', hostKey: 'box1', provider: 'claude', date: new Date().toISOString().slice(0, 10), sourceKey: CLONE1, input: 5n, calls: 1, agentSchema: 2, scannedAt: NOW } });
    // A connected scan of the same user just succeeded (as an earlier test's might): it sets the rescan
    // throttle and marks the backfill done; the reset puts both back, as after a restart.
    box.agents = [{ userId: 'u1', unixUsername: 'u1', instanceId: 'box1' }];
    box.flag = true; // so the scan also runs, and marks done, the backfill
    box.respond = async () => ({ schema: 2, scannerVersion: 1, sources: { claude: { buckets: [] } } });
    await s.runUserScan('u1');
    expect((await prisma.tokenUsageDay.findFirstOrThrow({ where: { sourceKey: CLONE1 } })).workstream).toBe('ask-thr1');
    expect(s.lastSuccessfulRun('u1')).not.toBeNull();
    s.resetUserStateForTests('u1');
    expect(s.lastSuccessfulRun('u1')).toBeNull();
    await prisma.tokenUsageDay.updateMany({ where: { sourceKey: CLONE1 }, data: { projectId: null, workstream: null } }); // undo that scan's backfill
    box.agents = [];
    box.requests = [];
    box.flag = true;
    const app = express().use('/api/usage', usageRouter());
    const server = app.listen(0);
    try {
      const port = (server.address() as import('net').AddressInfo).port;
      const rescan = () => fetch(`http://127.0.0.1:${port}/api/usage/rescan`, { method: 'POST' });
      for (const attempt of [1, 2]) { // an offline scan records no successful run, so a second rescan is not throttled
        const res = await rescan();
        expect(res.status, `attempt ${attempt}`).toBe(200);
        const body = await res.json() as { throttled?: boolean; agentConnected: boolean; projects: Array<{ projectId: string; workstream: string }> };
        expect(body.throttled).toBeUndefined();
        expect(body.agentConnected).toBe(false);
        expect(body.projects.map(p => [p.projectId, p.workstream])).toEqual([['proj-q', 'ask-thr1']]);
      }
      expect(box.requests).toEqual([]); // nothing was scanned
    } finally {
      server.close();
    }
  });

  it('T3: the backfill finds a clone under Claude Code\'s own folder name on a home with an underscore', async () => {
    const asks = (await askFixture()).map(a => ({ ...a, cloneDir: a.cloneDir.replace('/home/termag', '/home/first_last') }));
    const slug = '-home-first-last--termag-subagent-threads-thr1-repo';
    await prisma.tokenUsageDay.create({ data: { userId: 'u1', hostKey: 'box1', provider: 'claude', date: D, sourceKey: slug, input: 5n, calls: 1, agentSchema: 2, scannedAt: NOW } });
    expect(await s.backfillAskSources('u1', asks)).toBe(1);
    expect((await prisma.tokenUsageDay.findFirstOrThrow({ where: { sourceKey: slug } })).workstream).toBe('ask-thr1');
  });

  it('T3: the ordered sweep visits every unresolved row, a page at a time, newest day first, and wraps', async () => {
    await askFixture();
    // 1,200 unresolved rows on 1,200 days; the resolvable ones (an ask clone) are the 3 oldest.
    const data = Array.from({ length: 1200 }, (_, i) => ({
      userId: 'u1', hostKey: 'box1', provider: 'claude', date: new Date(Date.UTC(2023, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
      sourceKey: i < 3 ? CLONE1 : `-home-termag-scratch-${i}`, input: 1n, calls: 1, agentSchema: 2, scannedAt: NOW,
    }));
    await prisma.tokenUsageDay.createMany({ data });
    const asks = await s.loadAskCandidates('u1', 'u1');
    const pages = [];
    for (let i = 0; i < 4; i++) pages.push(await s.reResolveOrdered('u1', 'u1', [], asks));
    expect(pages.map(p => p.read)).toEqual([500, 500, 200, 500]); // the 4th page wraps to the newest day
    expect(pages.map(p => p.resolved)).toEqual([0, 0, 3, 0]);
    expect(await prisma.tokenUsageDay.count({ where: { userId: 'u1', workstream: 'ask-thr1' } })).toBe(3);
  });

  it('guarded rename: re-keys every date of the old folder, and the larger set wins a date both names have', async () => {
    const OLD = '2025-01-02'; // older than HISTORY_DAYS: main's rename keeps it only if the new name lacks it
    const base = (sourceKey: string, date: string, input: number) => ({ userId: 'u1', hostKey: 'box1', provider: 'claude', date, sourceKey, input: BigInt(input), calls: 1, scannedAt: NOW });
    const data = [['-old', OLD, 9], ['-old', D, 40], ['-old', '2026-11-03', 5], ['-new', D, 10], ['-new', '2026-11-03', 8]] as const;
    await prisma.tokenUsageDay.createMany({ data: data.map(([k, d, n]) => ({ ...base(k, d, n), agentSchema: 2 })) });
    await prisma.tokenUsageModelDay.createMany({ data: data.map(([k, d, n]) => ({ ...base(k, d, n), backend: '', model: OPUS })) });
    const out = await s.moveUsageSources('u1', 'box1', [{ from: '-old', to: '-new' }], { guarded: true });
    expect(out).toEqual({ dropped: 1, rekeyed: 2 });
    expect(await days()).toEqual([['-new', OLD, 9], ['-new', '2026-11-03', 8], ['-new', D, 40]]);
    const byDate = (await prisma.tokenUsageModelDay.findMany({ where: { userId: 'u1' }, orderBy: { date: 'asc' } })).map(r => [r.sourceKey, r.date, Number(r.input)]);
    expect(byDate).toEqual(await days());
  });

  // ── Devin Review on #2510 ──
  const ON_BOX = [{ userId: 'u1', unixUsername: 'u1', instanceId: 'box1' }];
  const storeDay = async (sourceKey: string, date: string, input: number, extra: Record<string, unknown> = {}) => {
    const base = { userId: 'u1', hostKey: 'box1', provider: 'claude', date, sourceKey, input: BigInt(input), calls: 1, scannedAt: NOW, ...extra };
    await prisma.tokenUsageDay.create({ data: { ...base, agentSchema: 2 } });
    await prisma.tokenUsageModelDay.create({ data: { ...base, backend: '', model: OPUS } });
  };

  it('rollout: the flag on for the box owner asks for subagents and writes guarded; off, neither', async () => {
    box.agents = ON_BOX;
    box.capabilities = ['usage-scan-v2'];
    box.respond = async () => claude(bucket('dir-a', { [OPUS]: 50 }));
    await storeDay('dir-a', D, 100);

    box.flag = true;
    await s.runUserScan('u1');
    expect(box.requests.at(-1)).toMatchObject({ schema: 2, subagents: true });
    expect(await days()).toEqual([['dir-a', D, 100]]); // guarded: a lower scan keeps the stored day

    box.flag = false;
    await s.runUserScan('u1');
    expect(box.requests.at(-1)).not.toHaveProperty('subagents');
    expect(await days()).toEqual([['dir-a', D, 50]]); // main's writes: the scan replaces it
  });

  it('a rename\'s move and a scan do not interleave: a scan started during the move writes after it', async () => {
    box.agents = ON_BOX;
    box.flag = true;
    await storeDay('-old', D, 40);
    const oldRowsAtScan: number[] = [];
    box.respond = async () => {
      oldRowsAtScan.push(await prisma.tokenUsageDay.count({ where: { userId: 'u1', sourceKey: '-old' } }));
      return claude(bucket('-new', { [OPUS]: 40 }));
    };
    const move = s.moveUsageSources('u1', 'box1', [{ from: '-old', to: '-new' }], { guarded: true });
    const scan = s.runUserScan('u1'); // the sampler's tick, between the move's read and its write
    await move;
    await scan;
    await s.runUserScan('u1'); // the rescan the move starts
    expect(oldRowsAtScan.length).toBeGreaterThan(0);
    expect(oldRowsAtScan.every(n => n === 0)).toBe(true);
    expect(await days()).toEqual([['-new', D, 40]]);
  });

  it('a guarded rename moves the attribution with the key: rows whose logs are gone credit the new workstream', async () => {
    const { projectDir } = await import('./tmux');
    const { encodeClaudeDir } = await import('./tokenUsageResolve');
    await prisma.workstream.deleteMany({});
    await prisma.project.deleteMany({ where: { id: 'proj-rn' } });
    await prisma.project.create({ data: { id: 'proj-rn', name: 'rn', userId: 'u1' } });
    // routes/workstreams.ts renames the workstream before the folder moves.
    await prisma.workstream.create({ data: { projectId: 'proj-rn', name: 'review', branch: 'review' } });
    const from = encodeClaudeDir(projectDir('u1', 'rn', 'draft'));
    const to = encodeClaudeDir(projectDir('u1', 'rn', 'review'));
    await storeDay(from, '2025-01-02', 9, { projectId: 'proj-rn', workstream: 'draft' }); // logs long gone
    await s.moveUsageSources('u1', 'box1', [{ from, to }], { guarded: true });
    const day = await prisma.tokenUsageDay.findFirstOrThrow({ where: { userId: 'u1', date: '2025-01-02' } });
    const model = await prisma.tokenUsageModelDay.findFirstOrThrow({ where: { userId: 'u1', date: '2025-01-02' } });
    expect([day.sourceKey, day.projectId, day.workstream]).toEqual([to, 'proj-rn', 'review']);
    expect([model.sourceKey, model.projectId, model.workstream]).toEqual([to, 'proj-rn', 'review']);
    await prisma.workstream.deleteMany({});
    await prisma.project.deleteMany({ where: { id: 'proj-rn' } });
  });
  // ── T12: hour rows (token_usage_hours) and today in the viewer's zone ──
  const H = (hour: string, models: Record<string, number>) => Object.fromEntries(Object.entries(models).map(([m, n]) => [m, { [hour]: day(n) }]));
  /** A bucket of `dir` with per-model hours (and the day rows they sum to, on D). */
  const hourBucket = (dir: string, hours: Record<string, Record<string, number>>) => {
    const byModel: Record<string, Record<string, ReturnType<typeof day>>> = {};
    for (const [hour, models] of Object.entries(hours)) for (const [m, h] of Object.entries(H(hour, models))) Object.assign((byModel[m] ||= {}), h);
    const total = (m: string) => Object.values(byModel[m]).reduce((a, d) => a + d.input, 0);
    return {
      dir, cwdHint: null,
      days: { [D]: day(Object.keys(byModel).reduce((a, m) => a + total(m), 0)) },
      models: Object.entries(byModel).map(([model, hrs]) => ({ model, backend: 'anthropic', days: { [D]: day(total(model)) }, hours: hrs })),
    };
  };
  const writeHours = async (raw: Record<string, unknown>, host = 'box1') => {
    const norm = s.normalizeScanResponse(raw);
    return s.persistHours('u1', host, norm, s.resolveRows(norm.hourRows, 'u1', []), NOW);
  };
  const hourRows = async () => (await prisma.tokenUsageHour.findMany({ where: { userId: 'u1' }, orderBy: [{ hostKey: 'asc' }, { sourceKey: 'asc' }, { hour: 'asc' }, { model: 'asc' }] }))
    .map(r => [r.hostKey, r.sourceKey, r.hour.toISOString().slice(0, 13), r.model, Number(r.input)]);

  it('T12: writes each model\'s hours, the hour as its UTC start; a rescan with the same numbers rewrites none', async () => {
    const raw = { schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-a', { '2026-11-04T09': { opus: 20, haiku: 3 }, '2026-11-04T10': { opus: 5 } })] } } };
    expect(await writeHours(raw)).toEqual({ written: 3, deleted: 0 });
    expect(await hourRows()).toEqual([
      ['box1', 'dir-a', '2026-11-04T09', 'haiku', 3], ['box1', 'dir-a', '2026-11-04T09', 'opus', 20], ['box1', 'dir-a', '2026-11-04T10', 'opus', 5],
    ]);
    const stored = await prisma.tokenUsageHour.findFirst({ where: { model: 'opus', input: 20 } });
    expect(stored!.hour.toISOString()).toBe('2026-11-04T09:00:00.000Z');
    const before = await prisma.$queryRawUnsafe<Array<{ id: string; xmin: string }>>('SELECT id, xmin::text AS xmin FROM token_usage_hours ORDER BY id');
    await writeHours(raw);
    expect(await prisma.$queryRawUnsafe('SELECT id, xmin::text AS xmin FROM token_usage_hours ORDER BY id')).toEqual(before);
  });

  it('T12: a rescan is authoritative from hoursSince on: an hour it no longer names goes, an errored dir keeps its hours, older hours go, other hosts are untouched', async () => {
    await writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [
      hourBucket('dir-a', { '2026-11-02T13': { opus: 1 }, '2026-11-04T09': { opus: 20, haiku: 3 } }),
      hourBucket('dir-b', { '2026-11-04T09': { opus: 7 } }),
    ] } } });
    await writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-z', { '2026-11-04T11': { opus: 9 } })] } } }, 'box2');
    // An hour later: dir-a's haiku is gone (a corrected log), dir-b errored, the window moved past 2026-11-02T13.
    expect(await writeHours({ schema: 2, hoursSince: '2026-11-02T14', sources: { claude: {
      buckets: [hourBucket('dir-a', { '2026-11-02T13': { opus: 1 }, '2026-11-04T09': { opus: 20 } })],
      errors: [{ dir: 'dir-b', file: 'x.jsonl', error: 'EACCES' }],
    } } })).toEqual({ written: 1, deleted: 2 });
    expect(await hourRows()).toEqual([
      ['box1', 'dir-a', '2026-11-04T09', 'opus', 20], ['box1', 'dir-b', '2026-11-04T09', 'opus', 7], ['box2', 'dir-z', '2026-11-04T11', 'opus', 9],
    ]);
  });

  it('T12: expireHours deletes the person\'s rows older than 72 h on every host, by the server\'s clock: a terminated box\'s go, an offline box\'s recent ones stay (Devin on #2542)', async () => {
    await writeHours({ schema: 2, hoursSince: '2026-10-30T00', sources: { claude: { buckets: [hourBucket('dir-g', { '2026-10-30T05': { opus: 3 } })] } } }, 'box-gone');
    await writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-o', { '2026-11-04T08': { opus: 4 } })] } } }, 'box-off');
    await prisma.user.upsert({ where: { id: 'other' }, create: { id: 'other', googleId: 'g-other', googleEmail: 'other@example.com', unixUsername: 'other', displayName: 'other' }, update: {} });
    await prisma.tokenUsageHour.create({ data: { userId: 'other', hostKey: 'box-x', provider: 'claude', hour: new Date('2026-10-30T05:00:00Z'), sourceKey: 'x', model: 'opus', scannedAt: NOW } });
    expect(await s.expireHours('u1', new Date('2026-11-05T12:00:00Z'))).toBe(1);
    expect(await hourRows()).toEqual([['box-off', 'dir-o', '2026-11-04T08', 'opus', 4]]);
    // Someone else's rows are theirs to expire.
    expect(await prisma.tokenUsageHour.count({ where: { userId: 'other' } })).toBe(1);
  });

  it('T12: a box\'s scan never deletes another box\'s rows, whatever hoursSince its agent sends (Devin on #2542)', async () => {
    await writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-o', { '2026-11-04T08': { opus: 4 } })] } } }, 'box2');
    // A box claiming a window that starts in the future: its own rows are its own business, box2's are not.
    await writeHours({ schema: 2, hoursSince: '2099-01-01T00', sources: { claude: { buckets: [] } } });
    expect(await hourRows()).toEqual([['box2', 'dir-o', '2026-11-04T08', 'opus', 4]]);
  });

  it('T12: two boxes of one person write their hours at once, each in its own transaction, without blocking each other (Bugbot, Devin on #2542)', async () => {
    const one = (host: string, n: number) => ({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket(`dir-${host}`, { '2026-11-04T09': { opus: n } })] } } });
    await Promise.all([writeHours(one('a', 1), 'box-a'), writeHours(one('b', 2), 'box-b')]);
    // Each rescan replaces its own stale hour while the other does the same.
    const two = (host: string, n: number) => ({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket(`dir-${host}`, { '2026-11-04T10': { opus: n } })] } } });
    expect(await Promise.all([writeHours(two('a', 3), 'box-a'), writeHours(two('b', 4), 'box-b')])).toEqual([{ written: 1, deleted: 1 }, { written: 1, deleted: 1 }]);
    expect(await hourRows()).toEqual(expect.arrayContaining([['box-a', 'dir-a', '2026-11-04T10', 'opus', 3], ['box-b', 'dir-b', '2026-11-04T10', 'opus', 4]]));
    expect(await hourRows()).toHaveLength(2);
  });

  it('T12: the hour write is one transaction: a failure part-way keeps the last scan\'s rows as they were, never both scans\' (Devin on #2542)', async () => {
    await writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-a', { '2026-11-04T09': { haiku: 3 } })] } } });
    // The rescan names opus instead of haiku: its upsert lands, then deleting haiku fails.
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t12_no_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 't12: delete refused'; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe('CREATE TRIGGER t12_no_delete BEFORE DELETE ON token_usage_hours FOR EACH ROW EXECUTE FUNCTION t12_no_delete()');
    try {
      await expect(writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-a', { '2026-11-04T09': { opus: 20 } })] } } })).rejects.toThrow(/t12: delete refused/);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER t12_no_delete ON token_usage_hours');
    }
    expect(await hourRows()).toEqual([['box1', 'dir-a', '2026-11-04T09', 'haiku', 3]]);
  });

  it('T12: an agent that reports no hours (before T12, or schema 1) leaves its host none; its day rows are written as before', async () => {
    await writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-a', { '2026-11-04T09': { opus: 20 } })] } } });
    await writeHours({ schema: 2, hoursSince: '2026-11-02T13', sources: { claude: { buckets: [hourBucket('dir-z', { '2026-11-04T09': { opus: 9 } })] } } }, 'box2');
    const old = { schema: 2, sources: { claude: { buckets: [bucket('dir-a', { opus: 20 })] } } };
    expect(await writeHours(old)).toEqual({ written: 0, deleted: 1 });
    expect(await hourRows()).toEqual([['box2', 'dir-z', '2026-11-04T09', 'opus', 9]]);
    expect(await writeHours({ schema: 1, providers: { claude: { [D]: day(4) } } }, 'box2')).toEqual({ written: 0, deleted: 1 });
    expect(await hourRows()).toEqual([]);
  });

  it('T12: a scheduled scan writes the hour rows beside the day rows, attributed as they are', async () => {
    box.agents = [{ userId: 'u1', unixUsername: 'u1', instanceId: 'box1' }];
    await prisma.project.upsert({ where: { id: 'proj-h' }, create: { id: 'proj-h', name: 'h', userId: 'u1', dir: '/home/u1/termag/projects/h' }, update: {} });
    const dir = '-home-u1-termag-projects-h';
    box.respond = async () => ({ schema: 2, scannedAt: NOW.toISOString(), hoursSince: '2026-11-02T13', sources: { claude: { buckets: [{ ...hourBucket(dir, { '2026-11-04T09': { opus: 20 } }), cwdHint: '/home/u1/termag/projects/h' }] } } });
    s.resetUserStateForTests('u1');
    // The scan's clock is the fixture's: its expiry (expireHours, 72 h by the server's clock) keeps these hours.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try { await s.runUserScan('u1'); } finally { vi.useRealTimers(); }
    const [h] = await prisma.tokenUsageHour.findMany({ where: { userId: 'u1' } });
    expect({ sourceKey: h.sourceKey, projectId: h.projectId, workstream: h.workstream, input: Number(h.input) }).toEqual({ sourceKey: dir, projectId: 'proj-h', workstream: 'main', input: 20 });
    expect(await prisma.tokenUsageDay.count({ where: { userId: 'u1', sourceKey: dir } })).toBe(1);
    await prisma.tokenUsageHour.deleteMany({});
    await prisma.tokenUsageDay.deleteMany({});
    await prisma.project.delete({ where: { id: 'proj-h' } });
  });

  it('T12: loadTodayRows reads the hours since the viewer\'s midnight, day rows only for a host and harness with no hours, cloud sessions since midnight', async () => {
    const { loadTodayRows } = await import('./usageSpendSummary');
    const at = new Date('2026-11-05T02:00:00Z'); // 18:00 on Nov 4 in Los Angeles (midnight at 08:00 UTC, PST since Nov 1), 07:30 on Nov 5 in Kolkata
    // box1 reports hours: one before LA's midnight, two after, one beyond `at`.
    await writeHours({ schema: 2, hoursSince: '2026-11-02T03', sources: { claude: { buckets: [hourBucket('dir-a', {
      '2026-11-04T07': { 'claude-opus-5-5': 1000 }, '2026-11-04T08': { 'claude-opus-5-5': 2000 }, '2026-11-05T01': { 'claude-opus-5-5': 4000 }, '2026-11-05T03': { 'claude-opus-5-5': 8000 },
    })] } } });
    // Its day rows are not read again; box2 (an agent from before T12) has only day rows; vibe on box1 has only day rows.
    const dayRow = async (hostKey: string, provider: string, date: string, model: string, input: number) => {
      const common = { userId: 'u1', hostKey, provider, date, sourceKey: `${hostKey}-${provider}`, input: BigInt(input), calls: 1 };
      await prisma.tokenUsageDay.create({ data: { ...common, agentSchema: 2, scannedAt: NOW } });
      if (model) await prisma.tokenUsageModelDay.create({ data: { ...common, model, backend: 'anthropic', scannedAt: NOW } });
    };
    await dayRow('box1', 'claude', '2026-11-04', 'claude-opus-5-5', 3000);
    await dayRow('box2', 'claude', '2026-11-04', 'claude-opus-5-5', 16_000);
    await dayRow('box2', 'claude', '2026-11-05', 'claude-opus-5-5', 32_000);
    await dayRow('box1', 'mistral', '2026-11-04', '', 64_000);
    // Cloud sessions: one started before LA's midnight, one after.
    await prisma.instance.upsert({ where: { id: 'box1' }, create: { id: 'box1', name: 'box1', userId: 'u1', hostHome: '/home/termag' }, update: {} });
    for (const [id, startedAt, input] of [['o1', '2026-11-04T07:30:00Z', 128_000], ['o2', '2026-11-04T20:00:00Z', 256_000]] as const) {
      await prisma.claudeRunnerSession.create({ data: { orderId: id, userId: 'u1', instanceId: 'box1', slot: 0, startedAt: new Date(startedAt), usageAt: at, inputTokens: input, model: 'claude-opus-5-5' } as never });
    }
    const la = await loadTodayRows('u1', at, 'America/Los_Angeles');
    expect(la.date).toBe('2026-11-04');
    const sum = (rows: typeof la.rows, pred: (r: typeof la.rows[number]) => boolean) => rows.filter(pred).reduce((a, r) => a + r.input, 0);
    expect(sum(la.rows, r => r.provider === 'claude' && !r.dayRow)).toBe(2000 + 4000);
    expect(sum(la.rows, r => r.provider === 'claude' && r.dayRow)).toBe(16_000);
    expect(sum(la.rows, r => r.provider === 'mistral')).toBe(64_000);
    expect(la.rows.find(r => r.provider === 'mistral')!.dayRow).toBe(true);
    expect(sum(la.rows, r => r.provider === 'claude-cloud')).toBe(256_000);
    expect(la.rows.find(r => r.provider === 'claude-cloud')).toMatchObject({ date: '2026-11-04', backend: 'anthropic', model: 'claude-opus-5-5', dayRow: false });
    // Kolkata's today (Nov 5, from 18:30 UTC on Nov 4): the 01:00 hour, box2's Nov 5 day row and o2.
    const kol = await loadTodayRows('u1', at, 'Asia/Kolkata');
    expect(kol.date).toBe('2026-11-05');
    expect(sum(kol.rows, r => r.provider === 'claude' && !r.dayRow)).toBe(4000);
    expect(sum(kol.rows, r => r.provider === 'claude' && r.dayRow)).toBe(32_000);
    // o2 started at 20:00 UTC, after Kolkata's midnight too.
    expect(sum(kol.rows, r => r.provider === 'claude-cloud')).toBe(256_000);
    // 23:50 in Kolkata (18:20 UTC): the 18:00 UTC hour has started, but its midpoint is the next day's, so it is
    // tomorrow's alone and not counted twice (Bugbot on #2542).
    await writeHours({ schema: 2, hoursSince: '2026-11-02T03', sources: { claude: { buckets: [hourBucket('dir-k', {
      '2026-11-05T17': { 'claude-opus-5-5': 100 }, '2026-11-05T18': { 'claude-opus-5-5': 200 },
    })] } } }, 'box3');
    const late = await loadTodayRows('u1', new Date('2026-11-05T18:20:00Z'), 'Asia/Kolkata');
    expect(late.date).toBe('2026-11-05');
    expect(sum(late.rows, r => r.provider === 'claude' && !r.dayRow)).toBe(4000 + 8000 + 100); // box1's 01:00 and 03:00, dir-k's 17:00
    const next = await loadTodayRows('u1', new Date('2026-11-05T18:40:00Z'), 'Asia/Kolkata');
    expect(next.date).toBe('2026-11-06');
    expect(sum(next.rows, r => r.provider === 'claude' && !r.dayRow)).toBe(200);
    // Another user's rows never count.
    expect((await loadTodayRows('nobody', at, 'UTC')).rows).toEqual([]);
  });
});
