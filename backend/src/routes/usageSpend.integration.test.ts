/**
 * GET /api/usage/spend (T4), /breakdown (T5) and /sessions (T6) against a real Postgres: the golden fixture
 * (agent/fixtures/user-spend-golden) scanned, resolved and written through the
 * guarded sampler write (Codex chat turns included: T15; ask T1 sent from p's w1 chat), plus the rows the fixture doesn't have — a $HOME session, a session in an
 * unknown directory on another day, a /tmp-work session and last month's day —
 * with the poller's estimates from the poller itself, as the route reads them;
 * read back by the route's one query and priced through priceRow.
 * Needs TERMAG_TEST_PG_URL (an admin URL); skipped without it. Set
 * USAGE_SPEND_DEMO=1 to print the route's JSON.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import type { AddressInfo } from 'net';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_usage_spend_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_usage_spend_${process.pid}$1`); });

const flag = vi.hoisted(() => ({ on: true }));
vi.mock('../services/featureFlags', async (orig) => ({
  ...(await orig<typeof import('../services/featureFlags')>()),
  boolVariation: async (key: string, _ctx: unknown, fallback: boolean) => (key === 'usage-spend-enabled' || key === 'session-spend-enabled' ? flag.on : fallback),
}));
vi.mock('../middleware/auth', async (orig) => ({
  ...(await orig<typeof import('../middleware/auth')>()),
  requireAuth: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'u', unixUsername: 'u' }; next(); },
}));

// The tmux poller's live estimates (in memory, never in the token tables): 7,000 Cursor tokens today for u.
vi.mock('../services/tmuxPoller', async (orig) => ({
  ...(await orig<typeof import('../services/tmuxPoller')>()),
  getPollerUsage: (username: string) => (username === 'u' ? { '2026-12-02': { input: 7000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } } : {}),
}));
const GOLDEN = join(__dirname, '../../../agent/fixtures/user-spend-golden');
const expected = JSON.parse(readFileSync(join(GOLDEN, 'expected.json'), 'utf8'));
const DATE: string = expected.date; // 2026-12-02
const NOW = new Date(`${DATE}T18:00:00Z`);

describe.skipIf(!adminUrl)('GET /api/usage/spend against Postgres', () => {
  let prisma: typeof import('../db').prisma;
  let base = '';
  let close: () => void = () => {};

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
    const s = await import('../services/tokenUsageSampler');
    const { askCloneDir } = await import('../services/projectPaths');

    await prisma.user.create({ data: { id: 'u', googleId: 'g-u', googleEmail: 'u@example.com', unixUsername: 'u', displayName: 'u' } });
    await prisma.user.create({ data: { id: 'other', googleId: 'g-o', googleEmail: 'o@example.com', unixUsername: 'other', displayName: 'other' } });
    await prisma.project.create({ data: { id: 'proj-p', name: 'p', userId: 'u' } });
    await prisma.project.create({ data: { id: 'proj-q', name: 'q', userId: 'u' } });
    await prisma.project.create({ data: { id: 'proj-o', name: 'o', userId: 'other' } });
    // Ask T1 runs in q, sent from p's w1 chat: the breakdown shows it under w1.
    await prisma.agentThread.create({ data: { id: 'T1', originUserId: 'u', projectId: 'proj-q', workstream: 'main', instanceId: 'box1', title: 'Review the flag', parentProjectId: 'proj-p', parentWorkstream: 'w1', createdAt: new Date(`${DATE}T10:00:00Z`) } });
    // The workstreams T6 maps to (projectId, name): p's main from before the month, w1 and ask T1's chat from the fixture's day.
    await prisma.workstream.createMany({ data: [
      { id: 'ws-p-main', projectId: 'proj-p', name: 'main', branch: 'main', createdAt: new Date('2026-11-01T00:00:00Z') },
      { id: 'ws-p-w1', projectId: 'proj-p', name: 'w1', branch: 'w1', createdAt: new Date(`${DATE}T08:00:00Z`) },
      { id: 'ws-q-ask', projectId: 'proj-q', name: 'ask-T1', branch: 'ask-T1', createdAt: new Date(`${DATE}T10:00:00Z`) },
      // p's nightly automation (T15c): its Codex thread resolves by its chat key, proj-p--ws-p-nightly.
      { id: 'ws-p-nightly', projectId: 'proj-p', name: 'nightly', branch: 'nightly', createdAt: new Date('2026-11-15T00:00:00Z') },
      // Someone else's chat: left out of the caller's answer, like an unknown id.
      { id: 'ws-o-main', projectId: 'proj-o', name: 'main', branch: 'main', createdAt: new Date('2026-11-01T00:00:00Z') },
    ] });

    // The golden fixture, as the sampler writes it under usage-ledger-writes-enabled.
    const agentRequire = createRequire(import.meta.url);
    const { createScanner } = agentRequire('../../../agent/usage-scanner.js') as { createScanner: (o: { home: string }) => { scan: (o?: { subagents?: boolean; codexChats?: boolean }) => Promise<unknown> } };
    const norm = s.normalizeScanResponse(await createScanner({ home: join(GOLDEN, 'home') }).scan({ subagents: true, codexChats: true }));
    const projects = [{ id: 'proj-p', name: 'p', dir: '/home/u/termag/projects/p', instanceId: 'box1', workstreams: ['nightly'], workstreamIds: { 'ws-p-nightly': 'nightly' } }];
    const asks = [{ threadId: 'T1', projectId: 'proj-q', workstream: 'ask-T1', instanceId: 'box1', cloneDir: askCloneDir('/home/u', 'T1')! }];
    const at = (rows: Array<{ date: string }>) => rows.filter(r => r.date === DATE);
    await s.persistHostGuarded('u', 'box1', { ...norm, rows: at(norm.rows), modelRows: at(norm.modelRows) },
      at(s.resolveRows(norm.rows, 'u', projects, 'box1', asks)), at(s.resolveRows(norm.modelRows, 'u', projects, 'box1', asks)), NOW);

    // Rows the fixture lacks. Token columns default to 0.
    const day = async (d: { provider: string; date: string; sourceKey: string; projectId: string | null; model?: string; backend?: string; input: number; output?: number; cacheRead?: number; hostKey?: string; estimated?: boolean; userId?: string; cwdHint?: string; workstream?: string }) => {
      const common = { userId: d.userId ?? 'u', hostKey: d.hostKey ?? 'box1', provider: d.provider, date: d.date, sourceKey: d.sourceKey, projectId: d.projectId, workstream: d.workstream ?? null,
        input: BigInt(d.input), output: BigInt(d.output ?? 0), cacheRead: BigInt(d.cacheRead ?? 0), calls: 1 };
      await prisma.tokenUsageDay.create({ data: { ...common, cwdHint: d.cwdHint ?? null, estimated: !!d.estimated, agentSchema: 2, scannedAt: NOW } });
      if (d.model !== undefined) await prisma.tokenUsageModelDay.create({ data: { ...common, model: d.model, backend: d.backend ?? '', scannedAt: NOW } });
    };
    // A raw claude in $HOME ($2): unattributable by design, out of the share.
    await day({ provider: 'claude', date: DATE, sourceKey: '-home-u', projectId: null, model: 'claude-opus-5-5', backend: 'anthropic', input: 500_000 });
    // A session in a directory no project owns, yesterday ($1): unattributed.
    await day({ provider: 'claude', date: '2026-12-01', sourceKey: '-home-u-scratch', projectId: null, model: 'claude-opus-5-5', backend: 'anthropic', input: 250_000 });
    // A session in /tmp-work ($0.50): its encoded key is /tmp/work's too, but its cwdHint says it is not under /tmp.
    await day({ provider: 'claude', date: DATE, sourceKey: '-tmp-work', cwdHint: '/tmp-work', projectId: null, model: 'claude-opus-5-5', backend: 'anthropic', input: 125_000 });
    // Last month (counted only in p's main's own lifetime figure, /sessions; not in the month), and someone else's (never).
    await day({ provider: 'claude', date: '2026-11-30', sourceKey: '-home-u-termag-projects-p', projectId: 'proj-p', model: 'claude-opus-5-5', input: 1_000_000 });
    await day({ provider: 'claude', date: DATE, sourceKey: '-home-other-x', projectId: null, model: 'claude-opus-5-5', input: 1_000_000, userId: 'other' });

    const express = (await import('express')).default;
    const { usageSpendRouter } = await import('./usageSpend');
    const app = express();
    app.use('/api/usage/spend', usageSpendRouter());
    const server = app.listen(0);
    await new Promise(r => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  }, 120_000);

  afterAll(async () => {
    close();
    await prisma?.$disconnect();
    if (!adminUrl) return;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('answers the month, today, providers and coverage from the ledger, Codex priced net of cached input', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const res = await fetch(`${base}/api/usage/spend`);
    vi.useRealTimers();
    expect(res.status).toBe(200);
    const body = await res.json();
    if (process.env.USAGE_SPEND_DEMO) console.log(`USAGE_SPEND_DEMO ${JSON.stringify(body, null, 2)}`);
    // Fixture $15.514 (Claude, w1's $3 included) + $1.078 (the Codex chat turn, Bedrock, input net of cached) + $0.33 (p's nightly
    // automation's Codex thread, T15c) + $HOME $2 + unknown directory $1 + /tmp-work $0.50.
    expect(body.month).toEqual({ usd: 20.422, from: '2026-12-01', to: DATE });
    // No hour rows yet (an agent from before T12): today is the day rows of today's date, all named in dayRowsUsd.
    expect(body.today).toEqual({ usd: 19.422, date: DATE, timeZone: 'UTC', from: `${DATE}T00:00:00.000Z`, dayRowsUsd: 19.422 });
    expect(body.byProvider.map(({ byBackend: _, ...p }: { byBackend: unknown }) => p)).toEqual([
      { provider: 'claude', monthUsd: 19.014, todayUsd: 18.014, unpricedTokens: 500_000 },
      { provider: 'codex', monthUsd: 1.408, todayUsd: 1.408, unpricedTokens: 165_000 },
    ]);
    expect(body.coverage).toMatchObject({
      estimatedTokens: 7000, unpricedTokens: 665_000,
      unpriced: [
        { provider: 'claude', model: 'auto', backend: 'fireworks', tokens: 500_000 },
        { provider: 'codex', model: 'us.openai.gpt-6.1-terra', backend: 'openai', tokens: 110_000 },
        { provider: 'codex', model: 'openai/gpt-6.2', backend: 'vercel', tokens: 55_000 },
      ],
      unattributedUsd: 1.5, attributableUsd: 18.422, excluded: { cloudUsd: 0, homeOrTmpUsd: 2 },
    });
    expect(body.coverage.unattributedShare).toBeCloseTo(1.5 / 18.422, 12);
  });

  const get = async (path: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const res = await fetch(`${base}/api/usage/spend${path}`);
    vi.useRealTimers();
    return { status: res.status, body: await res.json() };
  };
  const cell = (usd: number, unpricedTokens = 0) => ({ usd, unpricedTokens });

  it('breaks the month down by project → workstream → asks: ask T1 under the w1 chat that sent it, adding up to the summary', async () => {
    const { status, body } = await get('/breakdown?by=project');
    expect(status).toBe(200);
    if (process.env.USAGE_SPEND_DEMO) console.log(`USAGE_SPEND_DEMO ${JSON.stringify(body, null, 2)}`);
    expect(body.total).toEqual({ ...cell(20.422, 665_000), days: { '2026-12-01': cell(1), [DATE]: cell(19.422, 665_000) } });
    expect(body.estimatedTokens).toBe(7000);
    // $HOME ($2) and /tmp-work ($0.50) today, and the unknown directory ($1) yesterday, have no project.
    expect(body.unattributed).toEqual({ ...cell(3.5), days: { '2026-12-01': cell(1), [DATE]: cell(2.5) } });
    expect(body.rows).toHaveLength(1);
    const [p] = body.rows;
    expect(p).toMatchObject({ projectId: 'proj-p', name: 'p', ...cell(16.922, 665_000) });
    expect(p.workstreams.map((w: { workstream: string; usd: number }) => [w.workstream, w.usd])).toEqual([['main', 12.064], ['w1', 4.528], ['nightly', 0.33]]);
    // main holds the Codex pane rollout on openai (110,000 unpriced tokens).
    expect(p.workstreams[0].unpricedTokens).toBe(110_000);
    // The ask: the fixture's GLM ($0.45) and Auto (unpriced), and its Codex chat turns (Bedrock $1.078, Vercel unpriced), all attributed to (q, ask-T1).
    expect(p.workstreams[1].asks).toEqual([{
      threadId: 'T1', projectId: 'proj-q', workstream: 'ask-T1', title: 'Review the flag', parent: { projectId: 'proj-p', workstream: 'w1' },
      ...cell(1.528, 555_000), days: { [DATE]: cell(1.528, 555_000) },
    }]);
    const summary = (await get('')).body;
    expect(p.usd + body.unattributed.usd).toBeCloseTo(summary.month.usd, 9);
    expect(body.total.usd).toBe(summary.month.usd);
  });

  it('by model sums Opus across workstreams; by backend splits Bedrock out; days=1 is today alone', async () => {
    const byModel = (await get('/breakdown?by=model')).body;
    if (process.env.USAGE_SPEND_DEMO) console.log(`USAGE_SPEND_DEMO ${JSON.stringify(byModel, null, 2)}`);
    expect(byModel.rows.map((r: { provider: string; model: string; backend: string; usd: number; unpricedTokens: number }) => [r.provider, r.model, r.backend, r.usd, r.unpricedTokens])).toEqual([
      ['claude', 'claude-opus-5-5', 'anthropic', 12.564, 0], // main $8.064, w1 $1, $HOME $2, unknown directory $1, /tmp-work $0.50
      ['claude', 'claude-fable-5-2', 'anthropic', 4, 0],
      ['claude', 'claude-sonnet-5-5', 'anthropic', 2, 0],
      ['codex', 'us.openai.gpt-6.2-sol', 'bedrock', 1.408, 0], // ask T1's chat $1.078, p's nightly automation $0.33
      ['claude', 'accounts/fireworks/models/glm-5p3-flash', 'fireworks', 0.45, 0],
      ['claude', 'auto', 'fireworks', 0, 500_000],
      ['codex', 'us.openai.gpt-6.1-terra', 'openai', 0, 110_000],
      ['codex', 'openai/gpt-6.2', 'vercel', 0, 55_000],
    ]);
    expect(byModel.unattributed).toBeNull();
    const byBackend = (await get('/breakdown?by=backend')).body;
    expect(byBackend.rows.map((r: { backend: string; usd: number }) => [r.backend, r.usd])).toEqual([['anthropic', 18.564], ['bedrock', 1.408], ['fireworks', 0.45], ['openai', 0], ['vercel', 0]]);
    const today = (await get('/breakdown?by=model&days=1')).body;
    expect([today.from, today.to, today.total.usd]).toEqual([DATE, DATE, 19.422]);
  });

  it('answers 400 for an unknown by', async () => {
    expect(await get('/breakdown?by=day')).toMatchObject({ status: 400, body: { code: 'bad_by' } });
  });

  it('maps workstream ids to their month to date, asks folded in, from each one\'s creation day', async () => {
    // A recreated w2: the old one's day before, and an ask the old one sent, must not count; its own day does.
    const extra = [
      { userId: 'u', hostKey: 'box1', provider: 'claude', date: '2026-12-01', sourceKey: '-home-u-termag-projects-p--worktrees-w2', projectId: 'proj-p', workstream: 'w2', input: 250_000n, calls: 1 },
      { userId: 'u', hostKey: 'box1', provider: 'claude', date: DATE, sourceKey: '-home-u-termag-projects-p--worktrees-w2', projectId: 'proj-p', workstream: 'w2', input: 250_000n, calls: 1 },
      { userId: 'u', hostKey: 'box1', provider: 'claude', date: DATE, sourceKey: '-home-u--termag-subagent-threads-T0-repo', projectId: 'proj-q', workstream: 'ask-T0', input: 250_000n, calls: 1 },
    ];
    await prisma.tokenUsageDay.createMany({ data: extra.map(r => ({ ...r, agentSchema: 2, scannedAt: NOW })) });
    await prisma.tokenUsageModelDay.createMany({ data: extra.map(r => ({ ...r, model: 'claude-opus-5-5', backend: 'anthropic', scannedAt: NOW })) });
    await prisma.workstream.create({ data: { id: 'ws-p-w2', projectId: 'proj-p', name: 'w2', branch: 'w2', createdAt: new Date(`${DATE}T12:00:00Z`) } });
    await prisma.agentThread.create({ data: { id: 'T0', originUserId: 'u', projectId: 'proj-q', instanceId: 'box1', parentProjectId: 'proj-p', parentWorkstream: 'w2', createdAt: new Date('2026-12-01T09:00:00Z') } });
    try {
      const { status, body } = await get('/sessions?ids=ws-p-main,ws-p-w1,ws-q-ask,ws-p-nightly,ws-p-w2,no-such-id,ws-o-main');
      expect(status).toBe(200);
      if (process.env.USAGE_SPEND_DEMO) console.log(`USAGE_SPEND_DEMO ${JSON.stringify(body, null, 2)}`);
      expect(body).toEqual({
        'ws-p-main': 16.064, // its lifetime: the fixture's main (Opus $8.064, Fable $4) and last month's Nov 30 row ($4)
        'ws-p-w1': 4.528, // its Sonnet $2 and Opus $1, plus ask T1's GLM $0.45 and Codex $1.078 (Auto and Vercel unpriced)
        'ws-q-ask': 1.528, // ask T1's chat on its own
        'ws-p-nightly': 0.33, // p's nightly automation, its Codex thread resolved by its chat key (T15c)
        'ws-p-w2': 1, // its creation day only, and not T0, sent by the w2 before it
      });
      // The fixture's own rows, without the Nov 30 row added above, which only ws-p-main's lifetime reaches.
      expect({ ...body, 'ws-p-main': Math.round((body['ws-p-main'] - 4) * 1e6) / 1e6 }).toMatchObject(expected.sessions.response);
    } finally {
      await prisma.tokenUsageModelDay.deleteMany({ where: { sourceKey: { in: extra.map(r => r.sourceKey) } } });
      await prisma.tokenUsageDay.deleteMany({ where: { sourceKey: { in: extra.map(r => r.sourceKey) } } });
      await prisma.agentThread.delete({ where: { id: 'T0' } });
      await prisma.workstream.delete({ where: { id: 'ws-p-w2' } });
    }
  });

  it('with split=1, splits each figure into its own chat and its asks against the real ledger, adding up (review on #2549)', async () => {
    const { status, body } = await get('/sessions?ids=ws-p-main,ws-p-w1&split=1');
    expect(status).toBe(200);
    expect(body).toEqual({
      // scannedAt is the chat's own box's last scan: proj-p has no instanceId, so the per-user agent's, which
      // has no rows here (the fixture's are box1's). Both have rows, so both are counted.
      'ws-p-main': { usd: 16.064, ownUsd: 16.064, asksUsd: 0, since: '2026-11-01', unpricedTokens: 110_000, scannedAt: null, counted: true }, // Nov 30's row too: its lifetime; its openai Codex pane unpriced
      'ws-p-w1': { usd: 4.528, ownUsd: 3, asksUsd: 1.528, since: DATE, unpricedTokens: 555_000, scannedAt: null, counted: true }, // Auto's 500k and T1's Vercel turn's 55k: reported, not priced // its Sonnet and Opus on its own box; ask T1's on the ask's
    });
  });

  it('today in the viewer\'s zone (T12): with box1\'s hour rows written, Los Angeles\' today is the fixture\'s hours, Tokyo\'s is the next day', async () => {
    const s = await import('../services/tokenUsageSampler');
    const agentRequire = createRequire(import.meta.url);
    const { createScanner } = agentRequire('../../../agent/usage-scanner.js') as { createScanner: (o: { home: string; now: () => number }) => { scan: (o?: { subagents?: boolean; codexChats?: boolean }) => Promise<unknown> } };
    const norm = s.normalizeScanResponse(await createScanner({ home: join(GOLDEN, 'home'), now: () => NOW.getTime() }).scan({ subagents: true, codexChats: true }));
    const projects = [{ id: 'proj-p', name: 'p', dir: '/home/u/termag/projects/p', instanceId: 'box1', workstreams: [] }];
    await s.persistHours('u', 'box1', norm, s.resolveRows(norm.hourRows, 'u', projects, 'box1'), NOW);
    const at = async (path: string) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
      try { return await (await fetch(`${base}/api/usage/spend${path}`)).json(); } finally { vi.useRealTimers(); }
    };
    try {
      const la = await at('?tz=America/Los_Angeles');
      if (process.env.USAGE_SPEND_DEMO) console.log(`USAGE_SPEND_DEMO tz=America/Los_Angeles ${JSON.stringify({ month: la.month, today: la.today, byProvider: la.byProvider }, null, 2)}`);
      // 10:00 in Los Angeles; its midnight was 08:00 UTC, after p's nightly automation's 06:00 Codex turn ($0.33), before
      // every other fixture line. box1 now has hours, so its day rows without any ($HOME's and /tmp-work's, written by
      // hand above) no longer count today: only the scanned hours do.
      expect(la.today).toEqual({ usd: 16.592, date: DATE, timeZone: 'America/Los_Angeles', from: `${DATE}T08:00:00.000Z`, dayRowsUsd: 0 });
      expect(la.month.usd).toBe(20.422);
      const tokyo = await at('?tz=Asia/Tokyo');
      if (process.env.USAGE_SPEND_DEMO) console.log(`USAGE_SPEND_DEMO tz=Asia/Tokyo ${JSON.stringify(tokyo.today, null, 2)}`);
      expect(tokyo.today).toEqual({ usd: 0, date: '2026-12-03', timeZone: 'Asia/Tokyo', from: `${DATE}T15:00:00.000Z`, dayRowsUsd: 0 });
      // The zone is recorded for the person, as a worktime read records it.
      await vi.waitFor(async () => expect((await prisma.user.findUnique({ where: { id: 'u' } }))?.timeZone).toBe('Asia/Tokyo'));
      expect((await fetch(`${base}/api/usage/spend?tz=Nowhere%2FAtAll`)).status).toBe(400);
    } finally {
      await prisma.tokenUsageHour.deleteMany({});
      await prisma.user.update({ where: { id: 'u' }, data: { timeZone: null } });
    }
  });

  it('answers 404 usage_spend_disabled with the flag off', async () => {
    flag.on = false;
    const res = await fetch(`${base}/api/usage/spend`);
    const breakdown = await fetch(`${base}/api/usage/spend/breakdown`);
    const sessions = await fetch(`${base}/api/usage/spend/sessions?ids=ws-p-w1`);
    flag.on = true;
    expect(sessions.status).toBe(404);
    expect(await sessions.json()).toEqual({ error: 'Session spend is off', code: 'session_spend_disabled' });
    expect(breakdown.status).toBe(404);
    expect(await breakdown.json()).toEqual({ error: 'Usage spend is off', code: 'usage_spend_disabled' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Usage spend is off', code: 'usage_spend_disabled' });
  });
});
