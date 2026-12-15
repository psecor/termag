/**
 * A Mac's own routes (routes/cliDesktopThreads.ts) through the real cliApiRouter and its
 * bearer check: a device sign-in reaches them; a box's own credential gets 403; with
 * desktop-mac-threads-enabled off every one is 404 but the delete of a Mac, which turning
 * the sync off must always be able to do.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { CliDesktopThreads } from './cliDesktopThreads';

vi.mock('../db', () => ({ prisma: {} }));

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');

const cliUser = (id: string): CliUser => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id });
const DEVICE = 'tmcli_' + 'b'.repeat(64);
const BOX = 'tmag_alice_a1';
const now = new Date('2026-11-18T12:00:00Z');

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

let on: boolean;
let asked: unknown[][];
const ok = (what: string) => async (...args: unknown[]) => {
  asked.push([what, (args[0] as CliUser).id, ...args.slice(1)]);
  return { status: 200, body: { what } };
};
const deps: CliDesktopThreads = {
  enabled: async () => on,
  register: ok('register'),
  forget: ok('forget'),
  saveThread: ok('saveThread'),
  forgetThread: ok('forgetThread'),
  pull: ok('pull'),
  finish: ok('finish'),
};

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), jwt: new Promise(() => {}), now: () => now, desktopThreads: deps }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => { on = true; asked = []; });

const call = (method: string, path: string, token: string, body?: unknown) => fetch(`${base}/api/cli/v1${path}`, {
  method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const MAC = 'alices-macbook-1';
const THREAD = encodeURIComponent('thread:1.a');

describe('/api/cli/v1/desktop/devices', () => {
  it("hands each route its person, Mac, thread and body", async () => {
    await call('PUT', `/desktop/devices/${MAC}`, DEVICE, { name: 'Alice MBP' });
    await call('PUT', `/desktop/devices/${MAC}/threads/${THREAD}`, DEVICE, { title: 'T' });
    await call('DELETE', `/desktop/devices/${MAC}/threads/${THREAD}`, DEVICE);
    await call('POST', `/desktop/devices/${MAC}/replies/pull`, DEVICE);
    await call('POST', `/desktop/devices/${MAC}/replies/r1`, DEVICE, { error: 'gone' });
    await call('DELETE', `/desktop/devices/${MAC}`, DEVICE);
    expect(asked).toEqual([
      ['register', 'alice', MAC, { name: 'Alice MBP' }],
      ['saveThread', 'alice', MAC, 'thread:1.a', { title: 'T' }],
      ['forgetThread', 'alice', MAC, 'thread:1.a'],
      ['pull', 'alice', MAC],
      ['finish', 'alice', MAC, 'r1', { error: 'gone' }],
      ['forget', 'alice', MAC],
    ]);
  });

  it("refuses a box's own credential", async () => {
    for (const [method, path] of [['PUT', `/desktop/devices/${MAC}`], ['DELETE', `/desktop/devices/${MAC}`], ['POST', `/desktop/devices/${MAC}/replies/pull`]]) {
      expect((await call(method!, path!, BOX, {})).status).toBe(403);
    }
    expect(asked).toEqual([]);
  });

  it('is 404 with the flag off, but a Mac can always be deleted', async () => {
    on = false;
    for (const [method, path] of [['PUT', `/desktop/devices/${MAC}`], ['PUT', `/desktop/devices/${MAC}/threads/${THREAD}`], ['POST', `/desktop/devices/${MAC}/replies/pull`], ['POST', `/desktop/devices/${MAC}/replies/r1`]]) {
      const res = await call(method!, path!, DEVICE, {});
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'not_found' });
    }
    expect(asked).toEqual([]);
    expect((await call('DELETE', `/desktop/devices/${MAC}`, DEVICE)).status).toBe(200);
    expect(asked).toEqual([['forget', 'alice', MAC]]);
  });
});
