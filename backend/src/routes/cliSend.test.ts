/**
 * `termag send` under /api/cli/v1 (routes/cliSend.ts) through the real cliApiRouter and its bearer
 * check: any CLI credential may send, a box's own with its box; a malformed body is 400 before
 * anything is read; the flag off is the 404 of an endpoint this orchestrator doesn't have.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { CliSend } from './cliSend';

vi.mock('../db', () => ({ prisma: {} }));

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');

const cliUser = (id: string): CliUser => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id });
const DEVICE = 'tmcli_' + 'b'.repeat(64);
const BOX = 'tmag_alice_a1';
const now = new Date('2026-11-19T12:00:00Z');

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
const send: CliSend = {
  enabled: async () => enabled,
  send: async (user, credential, req) => { calls.push(['send', user.id, credential, req]); return { status: 202, body: { id: req.id, outcome: 'sent' } }; },
  address: async (user, credential, sender) => { calls.push(['address', user.id, credential, sender]); return { status: 200, body: { address: 'ws:w1' } }; },
  targets: async user => { calls.push(['targets', user.id]); return { status: 200, body: { sessions: [] } }; },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), jwt: new Promise(() => {}), now: () => now, send }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => { enabled = true; calls = []; });

const post = (token: string, body: unknown) => fetch(`${base}/api/cli/v1/send`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const get = (path: string, token: string) => fetch(`${base}/api/cli/v1${path}`, { headers: { authorization: `Bearer ${token}` } });

describe('POST /api/cli/v1/send', () => {
  it('takes a box\'s own credential with its box, and a device sign-in with none', async () => {
    const res = await post(BOX, { id: 'msg00000001', target: 'termag-23/desktop', text: 'hi', sender: { projectId: 'p1', workstream: 'main' } });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ id: 'msg00000001', outcome: 'sent' });
    expect(calls[0].slice(0, 3)).toEqual(['send', 'alice', { kind: 'box', boxId: 'i-a1' }]);
    expect(calls[0][3]).toMatchObject({ target: { kind: 'ref' }, text: 'hi', replyExpected: true, wake: true, sender: { projectId: 'p1', workstream: 'main' } });
    await post(DEVICE, { target: 'ws:wtarget00001', text: 'hi', reply: false, from: 'laptop' });
    expect(calls[1].slice(0, 3)).toEqual(['send', 'alice', { kind: 'device', boxId: null }]);
    expect(calls[1][3]).toMatchObject({ replyExpected: false, from: 'laptop' });
  });

  it('is 400 for a body it can\'t read, before anything else', async () => {
    const res = await post(BOX, { target: 'nowhere', text: 'hi' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'bad_request' });
    expect(calls).toEqual([]);
  });

  it('needs a credential', async () => {
    expect((await post('tmag_nobody', { target: 'self', text: 'hi' })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('is 404 with the flag off', async () => {
    enabled = false;
    const res = await post(BOX, { target: 'self', text: 'hi' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'not_found' });
    expect((await get('/send/address?projectId=p1&workstream=main', BOX)).status).toBe(404);
    expect((await get('/send/targets', DEVICE)).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe('GET /api/cli/v1/send/address and /send/targets', () => {
  it('reads the sender from the query', async () => {
    expect((await get('/send/address?projectId=p1&workstream=main', BOX)).status).toBe(200);
    await get('/send/address?session=alice-termag-agent-main', BOX);
    await get('/send/address', DEVICE);
    expect(calls).toEqual([
      ['address', 'alice', { kind: 'box', boxId: 'i-a1' }, { projectId: 'p1', workstream: 'main' }],
      ['address', 'alice', { kind: 'box', boxId: 'i-a1' }, { session: 'alice-termag-agent-main' }],
      ['address', 'alice', { kind: 'device', boxId: null }, null],
    ]);
  });

  it('lists the targets', async () => {
    const res = await get('/send/targets', BOX);
    expect(await res.json()).toEqual({ sessions: [] });
    expect(calls).toEqual([['targets', 'alice']]);
  });
});
