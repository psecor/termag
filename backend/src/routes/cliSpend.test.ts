/**
 * The person's spend under /api/cli/v1 (routes/cliSpend.ts) through the real
 * cliApiRouter and its bearer check: a device sign-in reads its own summary,
 * breakdown and per-workstream map, their GET /api/usage/spend[...] twins'
 * bodies, queries and 400s; a flag off is 404 usage_spend_disabled
 * (session_spend_disabled); a box's own credential gets 403 and nothing is
 * read; no sign-in is 401.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { BreakdownRow } from '../services/usageSpendBreakdown';
import type { SpendRow } from '../services/usageSpendSummary';
import type { CliSpend } from './cliSpend';

vi.mock('../db', () => ({ prisma: {} }));

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');
const { summarizeSpend } = await import('../services/usageSpendSummary');
const { buildBreakdown, breakdownWindow } = await import('../services/usageSpendBreakdown');

const cliUser = (id: string): CliUser => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id });
const DEVICE = { alice: 'tmcli_' + 'a'.repeat(64), bob: 'tmcli_' + 'b'.repeat(64), carol: 'tmcli_' + 'c'.repeat(64) };
const BOX = 'tmag_alice_a1';
const now = new Date('2026-12-04T12:00:00Z');

const store: CliStore = {
  async findSessionByHash(hash) {
    const who = (Object.keys(DEVICE) as Array<keyof typeof DEVICE>).find(u => sha256Hex(DEVICE[u]) === hash);
    if (!who) return null;
    return { id: `s-${who}`, userId: who, user: cliUser(who), deviceName: 'mbp', tokenPrefix: 'tmcli_xxx', createdAt: now, lastUsedAt: now, revokedAt: null } satisfies CliSessionRecord;
  },
  async validateAgentToken(raw) {
    return raw === BOX ? { user: cliUser('alice'), instanceId: 'i-a1' } : null;
  },
  createSession: async () => { throw new Error('unused'); },
  findSessionById: async () => null,
  touchSession: async () => {},
  revokeSession: async () => {},
  listBoxes: async () => [],
  listProjects: async () => [],
  listDevices: async () => [],
  revokeDevice: async () => false,
};

// One priced Claude row today and one earlier this month, as the ledger holds them ($4 / M input).
const row = (date: string, input: number): SpendRow => ({
  provider: 'claude', backend: 'anthropic', model: 'claude-opus-5-5', date, estimated: false, unattributed: false, sourceKey: '',
  input, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0,
});
const ROWS = [row('2026-12-04', 1_000_000), row('2026-12-01', 2_000_000)];

const BROWS: BreakdownRow[] = ROWS.map(r => ({ ...r, projectId: 'p1', workstream: 'main' }));

let on: Set<string>;
let sessionsOn: Set<string>;
let reads: unknown[][];
let zonesRead: Array<string | undefined>;

const spend: CliSpend = {
  enabled: async (user) => on.has(user.id),
  summary: async (user, at, tz) => { reads.push([user.id, at.toISOString()]); zonesRead.push(tz); return summarizeSpend(ROWS, at); },
  breakdown: async (user, at, by, days) => {
    reads.push(['breakdown', user.id, at.toISOString(), by, days]);
    return buildBreakdown(BROWS, by, breakdownWindow(at, days), [], [], {});
  },
  sessionsEnabled: async (user) => sessionsOn.has(user.id),
  sessions: async (user, ids, at) => { reads.push(['sessions', user.id, [...ids], at.toISOString()]); return Object.fromEntries(ids.map(id => [id, 1.5])); },
  sessionsSplit: async (user, ids, at) => { reads.push(['sessionsSplit', user.id, [...ids], at.toISOString()]); return Object.fromEntries(ids.map(id => [id, { usd: 1.5, ownUsd: 1, asksUsd: 0.5 }])); },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), jwt: new Promise(() => {}), now: () => now, spend }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => { on = new Set(['alice', 'bob']); sessionsOn = new Set(['alice', 'bob']); reads = []; zonesRead = []; });

const get = (path: string, token: string | null) => fetch(`${base}/api/cli/v1${path}`, {
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

describe('/api/cli/v1/usage/spend', () => {
  it("answers the signed-in person's own summary, GET /api/usage/spend's body, at the router's clock", async () => {
    const res = await get('/usage/spend', DEVICE.bob);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(JSON.parse(JSON.stringify(summarizeSpend(ROWS, now))));
    expect(body).toMatchObject({ month: { from: '2026-12-01' }, today: { date: '2026-12-04' } });
    expect(body.month.usd).toBe(12);
    expect(body.today.usd).toBe(4);
    expect(reads).toEqual([['bob', now.toISOString()]]);
  });

  it('passes the zone the desktop sends as tz (T12); none, undefined; one that is no zone, 400 bad_tz and no read', async () => {
    expect((await get('/usage/spend?tz=America%2FNew_York', DEVICE.bob)).status).toBe(200);
    expect((await get('/usage/spend', DEVICE.bob)).status).toBe(200);
    expect(zonesRead).toEqual(['America/New_York', undefined]);
    const bad = await get('/usage/spend?tz=Mars%2FOlympus', DEVICE.bob);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'tz must be an IANA time zone, such as Europe/Berlin', code: 'bad_tz' });
    expect(reads).toHaveLength(2);
  });

  it('answers 404 usage_spend_disabled with the flag off for the person, as the web route does, and reads nothing', async () => {
    on = new Set(['alice']);
    const res = await get('/usage/spend', DEVICE.bob);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Usage spend is off', code: 'usage_spend_disabled' });
    expect(reads).toEqual([]);
  });

  it("is a device sign-in's only: a box's own token gets 403, and no dollars are read", async () => {
    const res = await get('/usage/spend', BOX);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'forbidden' });
    expect(reads).toEqual([]);
  });

  it("doesn't count a box token's refused reads against the person's limit, so their desktop still reads", async () => {
    for (let i = 0; i < 40; i++) expect((await get('/usage/spend', BOX)).status).toBe(403);
    expect((await get('/usage/spend', DEVICE.alice)).status).toBe(200);
  });

  it('answers 401 without a sign-in', async () => {
    expect((await get('/usage/spend', null)).status).toBe(401);
    expect(reads).toEqual([]);
  });
});

describe('/api/cli/v1/usage/spend/breakdown', () => {
  it("answers the person's own breakdown, defaulting to by project over the month to date, at the router's clock", async () => {
    const res = await get('/usage/spend/breakdown', DEVICE.bob);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(JSON.parse(JSON.stringify(buildBreakdown(BROWS, 'project', breakdownWindow(now, null), [], [], {}))));
    expect(reads).toEqual([['breakdown', 'bob', now.toISOString(), 'project', null]]);
  });

  it('passes by and days through as the web route does', async () => {
    const res = await get('/usage/spend/breakdown?by=model&days=7', DEVICE.alice);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ by: 'model' });
    expect(reads).toEqual([['breakdown', 'alice', now.toISOString(), 'model', 7]]);
  });

  it("answers the web route's 400s for a by or days it does not know, reading nothing", async () => {
    const r1 = await get('/usage/spend/breakdown?by=provider', DEVICE.bob);
    expect(r1.status).toBe(400);
    expect(await r1.json()).toMatchObject({ code: 'bad_by' });
    const r2 = await get('/usage/spend/breakdown?days=0', DEVICE.bob);
    expect(r2.status).toBe(400);
    expect(await r2.json()).toMatchObject({ code: 'bad_days' });
    expect(reads).toEqual([]);
  });

  it('answers 404 usage_spend_disabled with usage-spend-enabled off for the person, before checking the query', async () => {
    on = new Set(['alice']);
    const res = await get('/usage/spend/breakdown?by=provider', DEVICE.bob);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Usage spend is off', code: 'usage_spend_disabled' });
    expect(reads).toEqual([]);
  });

  it("is a device sign-in's only: a box's own token gets 403, and nothing is read", async () => {
    const res = await get('/usage/spend/breakdown', BOX);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'forbidden' });
    expect(reads).toEqual([]);
  });

  it('answers 401 without a sign-in', async () => {
    expect((await get('/usage/spend/breakdown', null)).status).toBe(401);
    expect(reads).toEqual([]);
  });
});

describe('/api/cli/v1/usage/spend/sessions', () => {
  it('with split=1, answers the split as the web route does; any other split is 400 bad_split (review on #2549)', async () => {
    const res = await get('/usage/spend/sessions?ids=w1&split=1', DEVICE.bob);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ w1: { usd: 1.5, ownUsd: 1, asksUsd: 0.5 } });
    expect(reads).toEqual([['sessionsSplit', 'bob', ['w1'], now.toISOString()]]);
    const bad = await get('/usage/spend/sessions?ids=w1&split=yes', DEVICE.bob);
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe('bad_split');
    // An empty one too: only leaving it out reads the plain map (Devin on #2552).
    const empty = await get('/usage/spend/sessions?ids=w1&split=', DEVICE.bob);
    expect(empty.status).toBe(400);
    expect(reads).toHaveLength(1);
  });

  it("answers the person's own per-workstream map for the ids asked, deduplicated as the web route does", async () => {
    const res = await get('/usage/spend/sessions?ids=w1,w2,w1', DEVICE.bob);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ w1: 1.5, w2: 1.5 });
    expect(reads).toEqual([['sessions', 'bob', ['w1', 'w2'], now.toISOString()]]);
  });

  it('answers 400 bad_ids for a repeated parameter or too many ids, reading nothing', async () => {
    const r1 = await get('/usage/spend/sessions?ids=a&ids=b', DEVICE.bob);
    expect(r1.status).toBe(400);
    expect(await r1.json()).toMatchObject({ code: 'bad_ids' });
    const many = Array.from({ length: 201 }, (_, i) => `w${i}`).join(',');
    expect((await get(`/usage/spend/sessions?ids=${many}`, DEVICE.bob)).status).toBe(400);
    expect(reads).toEqual([]);
  });

  it('is behind session-spend-enabled, not usage-spend-enabled: off, 404 session_spend_disabled', async () => {
    on = new Set();
    expect((await get('/usage/spend/sessions?ids=w1', DEVICE.alice)).status).toBe(200);
    sessionsOn = new Set(['alice']);
    on = new Set(['alice', 'bob']);
    const res = await get('/usage/spend/sessions?ids=w1', DEVICE.bob);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Session spend is off', code: 'session_spend_disabled' });
    expect(reads).toEqual([['sessions', 'alice', ['w1'], now.toISOString()]]);
  });

  it("is a device sign-in's only: a box's own token gets 403, and nothing is read", async () => {
    const res = await get('/usage/spend/sessions?ids=w1', BOX);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'forbidden' });
    expect(reads).toEqual([]);
  });

  it('answers 401 without a sign-in', async () => {
    expect((await get('/usage/spend/sessions?ids=w1', null)).status).toBe(401);
    expect(reads).toEqual([]);
  });
});

describe('/api/cli/v1/usage/spend[...] rate limit', () => {
  it("shares one bucket per person across the three routes, as the web routes do, and box tokens' 403s spend none of it", async () => {
    for (let i = 0; i < 40; i++) expect((await get('/usage/spend/sessions?ids=w1', BOX)).status).toBe(403);
    const paths = ['/usage/spend', '/usage/spend/breakdown', '/usage/spend/sessions?ids=w1'];
    const statuses: number[] = [];
    // A fresh person, so earlier tests' reads haven't drawn their bucket down.
    on.add('carol'); sessionsOn.add('carol');
    for (let i = 0; i < 30; i++) statuses.push((await get(paths[i % 3], DEVICE.carol)).status);
    expect(statuses.slice(0, 20).every(s => s === 200)).toBe(true);
    expect(statuses).toContain(429);
  });
});
