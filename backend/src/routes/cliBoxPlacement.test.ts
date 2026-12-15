/**
 * Runs on: Auto under /api/cli/v1 (routes/cliBoxPlacement.ts) through the real
 * cliApiRouter and its bearer check: a sign-in asks for its own person, with
 * the query passed through as the web route reads it; the web route's answer
 * (a 404 with the flag off included) comes back as it is.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { CliBoxPlacement } from './cliBoxPlacement';
import type { RouteResult } from './routeResult';

vi.mock('../db', () => ({ prisma: {} }));

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');

const cliUser = (id: string): CliUser => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id });
const DEVICE = 'tmcli_' + 'a'.repeat(64);
const BOX = 'tmag_alice_a1';
const now = new Date('2026-12-02T12:00:00Z');

const store: CliStore = {
  async findSessionByHash(hash) {
    if (hash !== sha256Hex(DEVICE)) return null;
    return { id: 's-alice', userId: 'alice', user: cliUser('alice'), deviceName: 'mbp', tokenPrefix: 'tmcli_xxx', createdAt: now, lastUsedAt: now, revokedAt: null } satisfies CliSessionRecord;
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

let calls: Array<{ user: string; repos: unknown; size: string | null; userProjectId: string | null }>;
let answer: RouteResult;

const boxPlacement: CliBoxPlacement = {
  async placement(user, repos, size, userProjectId) {
    calls.push({ user: user.id, repos, size, userProjectId });
    return answer;
  },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), jwt: new Promise(() => {}), now: () => now, boxPlacement }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => {
  calls = [];
  answer = { status: 200, body: { recommended: { kind: 'box', instanceId: 'i-a1', reason: ['Last used', 'has termag'] }, boxes: [], newBox: { source: 'pool' } } };
});

const get = (path: string, token: string | null) => fetch(`${base}/api/cli/v1${path}`, {
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

describe('GET /api/cli/v1/boxes/placement', () => {
  it("answers the web route's placement for the signed-in person, with the query as it came", async () => {
    const res = await get('/boxes/placement?repos=example-org/termag,example-org/webapp&size=%20xl%20', DEVICE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(answer.body);
    expect(calls).toEqual([{ user: 'alice', repos: 'example-org/termag,example-org/webapp', size: 'xl', userProjectId: null }]);
  });

  it('passes a picked project, and reads a blank size or project as none', async () => {
    await get('/boxes/placement?userProjectId=up-1&size=', DEVICE);
    await get('/boxes/placement?userProjectId=%20', DEVICE);
    expect(calls.map(c => [c.size, c.userProjectId])).toEqual([[null, 'up-1'], [null, null]]);
  });

  it("returns the web route's refusal as it is (box-placement-enabled off)", async () => {
    answer = { status: 404, body: { error: 'Runs on: Auto is not on for you', code: 'box_placement_disabled' } };
    const res = await get('/boxes/placement', DEVICE);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Runs on: Auto is not on for you', code: 'box_placement_disabled' });
  });

  it("answers a box's own credential for its owner, as /boxes does", async () => {
    const res = await get('/boxes/placement?repos=example-org/termag', BOX);
    expect(res.status).toBe(200);
    expect(calls[0]?.user).toBe('alice');
  });

  it('needs a sign-in', async () => {
    const res = await get('/boxes/placement', null);
    expect(res.status).toBe(401);
    expect(calls).toEqual([]);
  });
});
