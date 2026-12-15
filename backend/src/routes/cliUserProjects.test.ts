// /api/cli/v1/user-projects and /me/my-files (routes/cliUserProjects.ts): a device sign-in gets what the browser's
// handlers answer for its person's whole row; a box's own token gets 403 and no handler runs.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';

const users = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('../db', () => ({
  prisma: { user: { findUnique: async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null } },
}));
const handlers = vi.hoisted(() => {
  const seen = (name: string) => vi.fn(async (user: { id: string; myFilesOnBoxes?: boolean }, ...args: unknown[]) => ({
    status: name === 'create' ? 201 : 200, body: { name, user: user.id, onBoxes: user.myFilesOnBoxes, args },
  }));
  return {
    listUserProjectsFor: seen('list'), userProjectFor: seen('one'), createUserProjectFor: seen('create'),
    patchUserProjectRouteFor: seen('patch'), archivePlanRouteFor: seen('archivePlan'), ensureProjectFilesFor: seen('files'),
    addUserProjectRepoFor: seen('addRepo'), removeUserProjectRepoFor: seen('removeRepo'),
    myFilesFor: seen('myFiles'), ensureMyFilesFor: seen('ensureMyFiles'), setMyFilesOnBoxesFor: seen('setMyFiles'),
  };
});
vi.mock('./userProjects', () => handlers);
vi.mock('./myFiles', () => handlers);
vi.mock('../middleware/auth', () => ({ requireAuth: () => {} }));

const { cliApiRouter } = await import('./cliApi');
const { prismaCliUserProjects } = await import('./cliUserProjectsPrisma');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');

const alice: CliUser = { id: 'alice', googleEmail: 'alice@example.com', unixUsername: 'alice', displayName: 'Alice' };
const ghost: CliUser = { id: 'ghost', googleEmail: 'ghost@example.com', unixUsername: 'ghost', displayName: 'Ghost' };
const DEVICE = 'tmcli_' + 'd'.repeat(64);
const GHOST = 'tmcli_' + 'g'.repeat(64);
const BOX = 'tmag_box';
const now = new Date('2026-12-03T00:00:00Z');

const session = (user: CliUser): CliSessionRecord => ({
  id: `s-${user.id}`, userId: user.id, user, deviceName: 'mbp', tokenPrefix: 'tmcli_ddd', createdAt: now, lastUsedAt: now, revokedAt: null,
});
const store: CliStore = {
  async findSessionByHash(hash) {
    if (hash === sha256Hex(DEVICE)) return session(alice);
    if (hash === sha256Hex(GHOST)) return session(ghost);
    return null;
  },
  async validateAgentToken(raw) { return raw === BOX ? { user: alice, instanceId: null } : null; },
  createSession: async () => { throw new Error('unused'); },
  touchSession: async () => {},
  revokeSession: async () => {},
  listBoxes: async () => [],
  listProjects: async () => [],
  listDevices: async () => [],
  revokeDevice: async () => false,
};

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), now: () => now, userProjects: prismaCliUserProjects }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cli/v1`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => {
  vi.clearAllMocks();
  users.clear();
  users.set('alice', { id: 'alice', unixUsername: 'alice', myFilesOnBoxes: false });
});

const call = async (method: string, path: string, token = DEVICE, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};

describe('/api/cli/v1 user-projects and My files', () => {
  it("answers each route with the browser handler's own answer, for the person's whole row", async () => {
    expect(await call('GET', '/user-projects')).toEqual({ status: 200, body: { name: 'list', user: 'alice', onBoxes: false, args: [] } });
    expect(await call('GET', '/user-projects/p1')).toMatchObject({ status: 200, body: { name: 'one', args: ['p1'] } });
    expect(await call('POST', '/user-projects', DEVICE, { name: 'relay', repos: [] }))
      .toMatchObject({ status: 201, body: { name: 'create', args: [{ name: 'relay', repos: [] }] } });
    expect(await call('PATCH', '/user-projects/p1', DEVICE, { archived: true })).toMatchObject({ body: { name: 'patch', args: ['p1', { archived: true }] } });
    expect(await call('GET', '/user-projects/p1/archive-plan')).toMatchObject({ body: { name: 'archivePlan', args: ['p1'] } });
    expect(await call('POST', '/user-projects/p1/files')).toMatchObject({ body: { name: 'files', args: ['p1'] } });
    expect(await call('GET', '/me/my-files')).toMatchObject({ body: { name: 'myFiles', user: 'alice' } });
    expect(await call('POST', '/me/my-files')).toMatchObject({ body: { name: 'ensureMyFiles', user: 'alice' } });
    // Project settings' repositories, and Settings' "Put My files on my boxes".
    expect(await call('POST', '/user-projects/p1/repos', DEVICE, { url: 'https://github.com/acme/web' }))
      .toMatchObject({ body: { name: 'addRepo', args: ['p1', { url: 'https://github.com/acme/web' }] } });
    expect(await call('DELETE', '/user-projects/p1/repos/acme/web')).toMatchObject({ body: { name: 'removeRepo', args: ['p1', 'acme/web'] } });
    expect(await call('PATCH', '/me/my-files', DEVICE, { myFilesOnBoxes: true }))
      .toMatchObject({ body: { name: 'setMyFiles', user: 'alice', args: [{ myFilesOnBoxes: true }] } });
  });

  it("refuses a box's own token, before any handler runs", async () => {
    for (const [method, path] of [['GET', '/user-projects'], ['POST', '/user-projects'], ['PATCH', '/user-projects/p1'], ['POST', '/user-projects/p1/files'], ['GET', '/me/my-files'], ['POST', '/me/my-files'],
      ['POST', '/user-projects/p1/repos'], ['DELETE', '/user-projects/p1/repos/acme/web'], ['PATCH', '/me/my-files']] as const) {
      expect(await call(method, path, BOX, method === 'GET' || method === 'DELETE' ? undefined : {})).toMatchObject({ status: 403, body: { code: 'box_credential' } });
    }
    for (const fn of Object.values(handlers)) expect(fn).not.toHaveBeenCalled();
  });

  it('asks a sign-in whose person termag no longer has to sign in again', async () => {
    expect(await call('GET', '/user-projects', GHOST)).toMatchObject({ status: 401, body: { code: 'auth_required' } });
    expect(handlers.listUserProjectsFor).not.toHaveBeenCalled();
  });
});
