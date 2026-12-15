/**
 * PR attachments under /api/cli/v1 (routes/cliGithubAttachments.ts) through the
 * real cliApiRouter and its bearer check, with GitHub faked: the flag, the
 * managed-box rule, the repository and push checks, the type and size checks,
 * and that the upload carries the user's token to uploads.github.com only.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { CliGithubAttachments } from './cliGithubAttachments';

vi.mock('../db', () => ({ prisma: {} }));

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');

const cliUser = (id: string): CliUser => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id });
const DEVICE = 'tmcli_' + 'a'.repeat(64);
const BOX = 'tmag_alice_a1';
const POOL_BOX = 'tmag_alice_pool';
const now = new Date('2026-11-06T12:00:00Z');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const ASSET = 'https://github.com/user-attachments/assets/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';

const store: CliStore = {
  async findSessionByHash(hash) {
    if (sha256Hex(DEVICE) !== hash) return null;
    return { id: 's-alice', userId: 'alice', user: cliUser('alice'), deviceName: 'mbp', tokenPrefix: 'tmcli_xxx', createdAt: now, lastUsedAt: now, revokedAt: null } satisfies CliSessionRecord;
  },
  async validateAgentToken(raw) {
    if (raw === BOX) return { user: cliUser('alice'), instanceId: 'i-a1' };
    if (raw === POOL_BOX) return { user: cliUser('alice'), instanceId: 'i-pool' };
    return null;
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

let token: string | null = 'gho_fake_alice';
let repoAnswer: { status: number; body: unknown };
let uploadAnswer: { status: number; body: unknown };
let calls: Array<{ url: string; method: string; auth: string | null; type: string | null; bytes: number }>;
const audit: string[] = [];

const github = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const h = new Headers(init?.headers);
  const body = init?.body as Uint8Array | undefined;
  calls.push({ url, method: init?.method ?? 'GET', auth: h.get('authorization'), type: h.get('content-type'), bytes: body?.byteLength ?? 0 });
  const a = url.startsWith('https://uploads.github.com/') ? uploadAnswer : repoAnswer;
  return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const deps: CliGithubAttachments = {
  managedBox: async (boxId, userId) => boxId === 'i-a1' && userId === 'alice',
  githubToken: async () => token,
  audit: line => audit.push(line),
  fetch: github,
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), jwt: Promise.resolve({ verify: () => null } as never), now: () => now, githubAttachments: deps }));
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cli/v1`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => {
  token = 'gho_fake_alice';
  repoAnswer = { status: 200, body: { id: 4242, full_name: 'acme/web', permissions: { push: true } } };
  uploadAnswer = { status: 201, body: { url: ASSET } };
  calls = [];
  audit.length = 0;
});

const post = (bearer: string | null, query: string, body: Buffer = PNG) => fetch(`${base}/github/attachments${query}`, {
  method: 'POST',
  headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), 'Content-Type': 'application/octet-stream' },
  body: new Uint8Array(body),
});

describe('POST /github/attachments', () => {
  it("uploads a box's PNG as its owner and answers GitHub's URL", async () => {
    const res = await post(BOX, '?repo=acme/web&name=shots/after.png');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: ASSET, name: 'after.png', contentType: 'image/png' });
    expect(calls.map(c => [c.method, c.url.split('?')[0], c.auth])).toEqual([
      ['GET', 'https://api.github.com/repos/acme/web', 'Bearer gho_fake_alice'],
      ['POST', 'https://uploads.github.com/user-attachments/assets', 'Bearer gho_fake_alice'],
    ]);
    const up = new URL(calls[1].url);
    expect(Object.fromEntries(up.searchParams)).toEqual({ name: 'after.png', content_type: 'image/png', repository_id: '4242' });
    expect(calls[1]).toMatchObject({ type: 'application/octet-stream', bytes: PNG.length });
    expect(audit).toEqual([`github attachment: user=alice via=box i-a1 repo=acme/web type=image/png bytes=${PNG.length}`]);
    expect(audit.join('')).not.toContain('gho_');
  });

  it('takes a device sign-in as its user', async () => {
    expect((await post(DEVICE, '?repo=acme/web')).status).toBe(200);
  });

  it('is 401 with no credential, before reading GitHub', async () => {
    expect((await post(null, '?repo=acme/web')).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("refuses a box that isn't a managed box of its owner, as the GitHub broker does", async () => {
    const res = await post(POOL_BOX, '?repo=acme/web');
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('box_credential');
    expect(calls).toEqual([]);
  });

  it('wants ?repo= as owner/name', async () => {
    for (const q of ['', '?repo=acme', '?repo=acme/web/x', '?repo=../web', '?repo=acme/..']) {
      expect((await post(BOX, q)).status, q).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('takes the type from the bytes: SVG, HTML and an empty body are refused', async () => {
    const svg = await post(BOX, '?repo=acme/web&name=x.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    expect(svg.status).toBe(415);
    expect((await post(BOX, '?repo=acme/web&name=x.png', Buffer.from('<html><script>1</script></html>'))).status).toBe(415);
    expect((await post(BOX, '?repo=acme/web', Buffer.alloc(0))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('is 413 over 10 MiB', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]);
    const res = await post(BOX, '?repo=acme/web', big);
    expect(res.status).toBe(413);
    expect(calls).toEqual([]);
  });

  it('is 412 without a stored GitHub token', async () => {
    token = null;
    const res = await post(BOX, '?repo=acme/web');
    expect(res.status).toBe(412);
    expect((await res.json()).code).toBe('github-required');
  });

  it("refuses a repository the user can't see or can only read, and never uploads", async () => {
    repoAnswer = { status: 404, body: { message: 'Not Found' } };
    expect((await post(BOX, '?repo=acme/web')).status).toBe(404);
    repoAnswer = { status: 200, body: { id: 1, full_name: 'acme/web', permissions: { pull: true, push: false } } };
    const res = await post(BOX, '?repo=acme/web');
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
    expect(calls.filter(c => c.url.startsWith('https://uploads.'))).toEqual([]);
  });

  it('answers GET with whether the caller may upload, reading nothing from GitHub', async () => {
    const probe = (bearer: string) => fetch(`${base}/github/attachments`, { headers: { Authorization: `Bearer ${bearer}` } });
    expect(await (await probe(BOX)).json()).toEqual({ enabled: true });
    token = null;
    const noToken = await probe(BOX);
    expect(noToken.status).toBe(412);
    expect((await noToken.json()).code).toBe('github-required');
    expect(calls).toEqual([]);
  });

  it("is 412 github-required, not 401, when GitHub rejects the stored token", async () => {
    repoAnswer = { status: 401, body: { message: 'Bad credentials' } };
    const lookup = await post(BOX, '?repo=acme/web');
    expect(lookup.status).toBe(412);
    expect((await lookup.json()).code).toBe('github-required');
    repoAnswer = { status: 200, body: { id: 4242, full_name: 'acme/web', permissions: { push: true } } };
    uploadAnswer = { status: 401, body: { message: 'Bad credentials' } };
    const upload = await post(BOX, '?repo=acme/web');
    expect(upload.status).toBe(412);
    expect((await upload.json()).code).toBe('github-required');
  });

  it("passes GitHub's refusal on, and won't hand back a URL that isn't github.com's", async () => {
    uploadAnswer = { status: 422, body: { message: 'Bad Size' } };
    const refused = await post(BOX, '?repo=acme/web');
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toContain('Bad Size');
    uploadAnswer = { status: 201, body: { url: 'https://evil.example.com/a.png' } };
    expect((await post(BOX, '?repo=acme/web')).status).toBe(502);
  });
});
