import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { CliGoLaptop } from './cliGoLaptop';
import type { LaptopAnswer, LaptopOs } from '../services/cliGoLaptop';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('../middleware/auth', () => ({ requireAuth: () => {} }));

const { FlagUnknownError } = await import('../services/cliGoLaptop');

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');

const alice: CliUser = { id: 'alice', googleEmail: 'alice@example.com', unixUsername: 'alice', displayName: 'Alice' };
const DEVICE = 'tmcli_' + 'd'.repeat(64);
const BOX = 'tmag_box';
const now = new Date('2026-10-31T00:00:00Z');

const store: CliStore = {
  async findSessionByHash(hash) {
    if (hash !== sha256Hex(DEVICE)) return null;
    return {
      id: 's1', userId: 'alice', user: alice, deviceName: 'mbp', tokenPrefix: 'tmcli_ddd',
      createdAt: now, lastUsedAt: now, revokedAt: null,
    } satisfies CliSessionRecord;
  },
  async validateAgentToken(raw) {
    return raw === BOX ? { user: alice, instanceId: 'b1' } : null;
  },
  createSession: async () => { throw new Error('unused'); },
  touchSession: async () => {},
  revokeSession: async () => {},
  listBoxes: async () => [],
  listProjects: async () => [],
  listDevices: async () => [],
  revokeDevice: async () => false,
};

const KEY = 'a'.repeat(40);
const state = { answer: { enabled: false, reason: 'off' } as LaptopAnswer | 'unknown', asked: [] as Array<[string, LaptopOs, string | null]>, opts: [] as unknown[] };
const deps: CliGoLaptop = {
  answer: async (user, os, key, opts) => {
    state.asked.push([user.id, os, key]);
    state.opts.push(opts);
    if (state.answer === 'unknown') throw new FlagUnknownError();
    return state.answer;
  },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), now: () => now, cliGoLaptop: deps }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  state.answer = { enabled: false, reason: 'off' };
  state.asked = [];
  state.opts = [];
});

const ask = (query: string, token: string | null = DEVICE) =>
  fetch(`${base}/api/cli/v1/cli-go/laptop${query}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('GET /cli-go/laptop', () => {
  it('answers a device sign-in with the service\'s answer, uncached', async () => {
    state.answer = { enabled: true, artifact: { name: 'n', id: 1, digest: `sha256:${'c'.repeat(64)}`, size: 1, url: 'https://x.blob.core.windows.net/a', key: KEY, behind: 0 } };
    const res = await ask(`?os=darwin&key=${KEY}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(state.answer);
    expect(state.asked).toEqual([['alice', 'darwin', KEY]]);
  });

  it('fallback=1 asks for main\'s newest build; without it, only the key\'s own', async () => {
    await ask(`?os=darwin&key=${KEY}&fallback=1`);
    await ask(`?os=darwin&key=${KEY}`);
    await ask(`?os=darwin&key=${KEY}&fallback=yes`);
    expect(state.opts).toEqual([{ fallback: true }, {}, {}]);
  });

  it('without a key it asks only the opt-in', async () => {
    const res = await ask('?os=linux');
    expect(await res.json()).toEqual({ enabled: false, reason: 'off' });
    expect(state.asked).toEqual([['alice', 'linux', null]]);
  });

  it('Flag unknown is a 503 flag_unknown, which the laptop reads as "keep what you have"', async () => {
    state.answer = 'unknown';
    const res = await ask('?os=darwin');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'flag_unknown' });
  });

  it("refuses a box's own token and no token", async () => {
    expect((await ask('?os=darwin', BOX)).status).toBe(403);
    expect((await ask('?os=darwin', null)).status).toBe(401);
    expect(state.asked).toEqual([]);
  });

  it.each(['', '?os=windows', '?os=darwin&key=abc', `?os=darwin&key=${'A'.repeat(40)}`, `?os=darwin&key=${KEY}&key=${KEY}`])('refuses %s with 400', async (q) => {
    expect((await ask(q)).status).toBe(400);
    expect(state.asked).toEqual([]);
  });
});
