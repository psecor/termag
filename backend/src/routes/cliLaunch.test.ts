/**
 * `termag launch` under /api/cli/v1 (routes/cliLaunch.ts) through the real cliApiRouter and its
 * bearer check: any CLI credential, a box's own with its box; the flag off is 404 agents-panel-off
 * before the body is read; a malformed body is 400 before anything launches.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { CliLaunch } from './cliLaunch';

vi.mock('../db', () => ({ prisma: {} }));

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');
const { LAUNCH_BODY_LIMIT } = await import('../services/sessionLaunch');

const cliUser = (id: string): CliUser => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id });
const DEVICE = 'tmcli_' + 'b'.repeat(64);
const BOX = 'tmag_alice_a1';
const now = new Date('2026-11-24T12:00:00Z');

const store: CliStore = {
  async findSessionByHash(hash) {
    if (sha256Hex(DEVICE) !== hash) return null;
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

let enabled: boolean;
let calls: unknown[][];
const launch: CliLaunch = {
  enabled: async () => enabled,
  launch: async (user, credential, req) => {
    calls.push([user.id, credential, req]);
    return { status: 201, body: { address: 'ws:w-new', workstreamId: 'w-new', projectId: 'p-new', workstream: 'main' } };
  },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  // As index.ts mounts it: its own limit ahead of the global 100 KB one.
  app.use('/api/cli/v1/launch', express.json({ limit: LAUNCH_BODY_LIMIT }));
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), jwt: new Promise(() => {}), now: () => now, launch }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => { enabled = true; calls = []; });

const post = (token: string, body: unknown) => fetch(`${base}/api/cli/v1/launch`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('POST /api/cli/v1/launch', () => {
  it('takes a box\'s own credential with its box, and a device sign-in with none', async () => {
    const res = await post(BOX, { title: 'Fix the flaky test', text: 'look at the e2e run', sender: { projectId: 'p1', workstream: 'main' } });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ address: 'ws:w-new', workstreamId: 'w-new', projectId: 'p-new', workstream: 'main' });
    expect(calls[0]).toEqual(['alice', { kind: 'box', boxId: 'i-a1' }, {
      title: 'Fix the flaky test', text: 'look at the e2e run', sender: { projectId: 'p1', workstream: 'main' },
    }]);
    await post(DEVICE, { title: 't', text: 'x', sender: { session: 'alice-desktop' } });
    expect(calls[1].slice(0, 2)).toEqual(['alice', { kind: 'device', boxId: null }]);
    expect(calls[1][2]).toMatchObject({ sender: { session: 'alice-desktop' } });
  });

  it('is 404 agents-panel-off while the flag is off for the caller, before the body is read', async () => {
    enabled = false;
    const res = await post(BOX, { text: 'no title' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'agents-panel-off' });
    expect(calls).toEqual([]);
  });

  it('is 400 without a title or a prompt, and launches nothing', async () => {
    for (const body of [{ text: 'hi' }, { title: '   ', text: 'hi' }, { title: 'T' }, { title: 'T', text: '  ' }]) {
      const res = await post(BOX, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'bad_request' });
    }
    expect(calls).toEqual([]);
  });

  it('takes a prompt at its longest, past the default 100 KB body once UTF-8 and JSON-escaped', async () => {
    // 100,000 UTF-16 units: 300 KB of UTF-8, and a control character escapes to 6 bytes.
    for (const text of ['界'.repeat(100_000), '\u0001'.repeat(99_999) + 'x']) {
      const res = await post(BOX, { title: 'T', text });
      expect(res.status).toBe(201);
    }
    expect(calls).toHaveLength(2);
    // index.ts mounts that limit for the route ahead of the global parser, as this test's app does.
    const src = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');
    const mount = src.indexOf('app.use(`${BASE_PATH}/api/cli/v1/launch`, express.json({ limit: LAUNCH_BODY_LIMIT }));');
    expect(mount).toBeGreaterThanOrEqual(0);
    expect(mount).toBeLessThan(src.indexOf('const globalJson = express.json();'));
  });

  it('needs a credential', async () => {
    expect((await post('tmag_nobody', { title: 'T', text: 'hi' })).status).toBe(401);
    expect(calls).toEqual([]);
  });
});
