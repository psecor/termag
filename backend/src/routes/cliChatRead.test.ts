import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthCodeStore, sha256Hex } from '../services/cliAuth';
import { CHAT_GRANT_TTL_MS, CliChatGrants } from '../services/cliChatGrants';
import type { CliStore, CliUser } from '../services/cliStore';
import { cliChatReadEnabled } from '../services/cliChatReadFlag';
import { withSurface } from '../services/requestSurface';
import { cliChatReadApprovalRouter } from './cliChatReadApproval';

vi.mock('../db', () => ({ prisma: {} }));
// cli-chat-read-enabled: on for the access tests, off for the disabled one.
// Every other flag read delegates to the real helper (no client: its fallback).
const ld = vi.hoisted(() => ({ chatReadEnabled: true }));
vi.mock('../services/featureFlags', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/featureFlags')>();
  const { currentSurface } = await import('../services/requestSurface');
  return {
    ...actual,
    boolVariation: (key: string, user: unknown, fallback: boolean, box?: unknown) =>
      key === 'cli-chat-read-enabled'
        // The helper must evaluate without a surface: a surface-targeted flag would
        // otherwise split the CLI's grant request from its browser approval.
        ? Promise.resolve(ld.chatReadEnabled && currentSurface() === undefined)
        : actual.boolVariation(key as never, user as never, fallback, box as never),
  };
});
const { cliApiRouter } = await import('./cliApi');

const user = (id: string) => ({ id, googleEmail: `${id}@example.test`, unixUsername: id, displayName: id });
const device = 'tmcli_' + 'a'.repeat(64);
const shareDevice = 'tmcli_' + 'b'.repeat(64);
const strangerDevice = 'tmcli_' + 'c'.repeat(64);
const boxDevice = 'tmcli_' + 'd'.repeat(64);
const box = 'tmag_fixture_box';
const otherBox = 'tmag_other_fixture_box';
const rotated = 'tmag_rotated_fixture_box';
const date = new Date('2026-11-25T12:00:00Z');
const selected = { projectId: 'p-example', workstream: 'feature' };

const store: CliStore = {
  async findSessionByHash(hash) {
    const match = [device, shareDevice, strangerDevice, boxDevice].findIndex(token => sha256Hex(token) === hash);
    if (match < 0) return null;
    const viewer = user(['owner', 'sharee', 'stranger', 'owner'][match]);
    return { user: viewer, userId: viewer.id, id: `session-${match}`, tokenPrefix: 'fixture', createdAt: date, lastUsedAt: date, revokedAt: null, deviceName: 'fixture', issuedOnBoxId: match === 3 ? 'box-1' : null };
  },
  async validateAgentToken(raw) {
    return [box, otherBox, rotated].includes(raw)
      ? { user: user('owner'), instanceId: raw === otherBox ? 'box-2' : 'box-1', tokenId: raw }
      : null;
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

let ms = date.getTime();
let allowed = true;
let workstreamId = 'workstream-1';
const grants = new CliChatGrants(() => ms);
const history = vi.fn(async (viewer: CliUser, projectId: string, workstream: string, page: { before?: string; cursor?: string }, wantedId?: string) => {
  if (!allowed || viewer.id === 'stranger' || projectId !== selected.projectId || workstream !== selected.workstream || wantedId && wantedId !== workstreamId) {
    return { status: 404, body: { error: 'Chat not found' } };
  }
  if (page.before) return { status: 200, body: { done: true, entries: [] } };
  return { status: 200, body: { more: true, entries: [
    { type: 'context-cleared', uuid: 'ignore' },
    { type: 'user', uuid: 'user-1', message: { role: 'user', content: 'Synthetic question' } },
    { type: 'assistant', isSynthetic: true, message: { role: 'assistant', content: 'Hidden synthetic text' } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'Internal reasoning' }, { type: 'tool_use', input: 'Tool data' }, { type: 'text', text: 'Synthetic answer' },
    ] } },
  ] } };
});

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/termag/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), jwt: new Promise(() => {}), now: () => date,
    chatRead: { grants, approvalBase: 'https://termag.example.test/termag', history },
  }));
  app.use('/termag/auth/chat-read', (req, _res, next) => {
    const account = req.get('x-fixture-account');
    if (account) req.user = user(account) as Express.User;
    next();
  }, cliChatReadApprovalRouter({ grants, basePath: '/termag', frontendUrl: 'https://termag.example.test',
    describe: async () => allowed ? { workstreamId, project: 'Fixture & project', box: 'box-1', title: 'Fixture chat', owner: { name: 'Project owner', email: 'po@example.test' } } : null,
  }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/termag`;
});
afterAll(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
beforeEach(() => { ms += CHAT_GRANT_TTL_MS * 2; allowed = true; workstreamId = 'workstream-1'; history.mockClear(); ld.chatReadEnabled = true; });

function api(path: string, token: string, body?: unknown) {
  return fetch(`${base}/api/cli/v1${path}`, body === undefined
    ? { headers: { authorization: `Bearer ${token}` } }
    : { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function requestGrant() {
  const response = await api('/chat/read-grants', box, selected);
  expect(response.status).toBe(201);
  const { id, approvalUrl } = await response.json();
  expect(approvalUrl).toBe(`https://termag.example.test/termag/auth/chat-read/${id}`);
  return id as string;
}

function approve(id: string, account = 'owner', origin = 'https://termag.example.test', idSeen = 'workstream-1') {
  return fetch(`${base}/auth/chat-read/${id}`, { method: 'POST',
    headers: { origin, 'x-fixture-account': account }, body: new URLSearchParams({ workstreamId: idSeen }),
  });
}

describe('CLI chat read access', () => {
  it('reads for a device as the owner or share recipient; rejects strangers, box devices and bare box credentials', async () => {
    const path = '/projects/p-example/chat/transcript?workstream=feature';
    const owner = await api(path, device);
    expect(owner.status).toBe(200);
    expect(await owner.json()).toEqual({ stored: false, incomplete: false, next: { before: 'user-1' }, messages: [
      { role: 'user', text: 'Synthetic question' }, { role: 'assistant', text: 'Synthetic answer' },
    ] });
    const share = await api(path, shareDevice);
    expect(share.status).toBe(200);
    expect(history).toHaveBeenLastCalledWith(user('sharee'), 'p-example', 'feature', {}, undefined);
    expect((await api(path, strangerDevice)).status).toBe(404);
    expect((await api(path, box)).status).toBe(403);
    expect((await api(path, boxDevice)).status).toBe(403);
    expect((await api(`${path}&workstream=main`, device)).status).toBe(400);
  });

  it('binds explicit approval to the requesting box credential and exact chat, and rechecks access on each page', async () => {
    expect((await api('/chat/read-grants', device, selected)).status).toBe(403);
    const id = await requestGrant();
    const path = `/chat/read-grants/${id}/read`;
    const confirmPage = await fetch(`${base}/auth/chat-read/${id}`, { headers: { 'x-fixture-account': 'owner' } });
    expect(confirmPage.status).toBe(200);
    // Named by its session title, not just the workstream name, and its
    // project's owner since that is not the person approving.
    const confirmHtml = await confirmPage.text();
    expect(confirmHtml).toContain('Fixture &amp; project / Fixture chat');
    expect(confirmHtml).toContain('This chat belongs to Project owner');
    expect((await api(path, box, selected)).status).toBe(202);
    expect(history).not.toHaveBeenCalled();
    expect((await approve(id, 'sharee')).status).toBe(404);
    expect((await approve(id, 'owner', 'https://elsewhere.example.test')).status).toBe(403);
    expect((await approve(id, 'owner', 'https://termag.example.test', 'other-workstream')).status).toBe(409);
    expect((await approve(id)).status).toBe(200);
    expect((await api(path, otherBox, selected)).status).toBe(404);
    expect((await api(path, rotated, selected)).status).toBe(404);
    expect((await api(path, box, { ...selected, workstream: 'main' })).status).toBe(404);
    expect((await api(path, box, { ...selected, projectId: 'p-other' })).status).toBe(404);
    expect((await api(path, box, selected)).status).toBe(200);
    const page = { before: 'user-1', cursor: 'example:123' };
    expect((await api(path, box, { ...selected, ...page })).status).toBe(200);
    expect(history).toHaveBeenLastCalledWith(user('owner'), 'p-example', 'feature', page, 'workstream-1');
    workstreamId = 'replacement';
    expect((await api(path, box, selected)).status).toBe(404);
    workstreamId = 'workstream-1';
    allowed = false;
    expect((await api(path, box, { ...selected, ...page })).status).toBe(404);
    allowed = true;
    ms += CHAT_GRANT_TTL_MS;
    expect((await api(path, box, selected)).status).toBe(404);
  });

  it('answers a history failure with only its error and code, never the body chat state', async () => {
    const leaky = { error: 'Box away', code: 'box-away', continuation: { held: [{ text: 'an unsent prompt' }] } };
    history.mockResolvedValueOnce({ status: 503, body: leaky });
    const response = await api('/projects/p-example/chat/transcript?workstream=feature', device);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Box away', code: 'box-away' });
  });

  it('refuses approval if access disappeared before confirmation', async () => {
    const id = await requestGrant();
    allowed = false;
    expect((await approve(id)).status).toBe(404);
    expect(history).not.toHaveBeenCalled();
  });

  it('serves the approval form with a CSP that allows its same-origin POST', async () => {
    const id = await requestGrant();
    const page = await fetch(`${base}/auth/chat-read/${id}`, { headers: { 'x-fixture-account': 'owner' } });
    expect(page.status).toBe(200);
    const csp = page.headers.get('content-security-policy') ?? '';
    // Without an explicit form-action, default-src 'none' blocks the form.
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('tells the owner an approval link was already used, on GET and POST, without re-approving', async () => {
    const id = await requestGrant();
    expect((await approve(id)).status).toBe(200);
    const page = await fetch(`${base}/auth/chat-read/${id}`, { headers: { 'x-fixture-account': 'owner' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('already approved');
    const again = await approve(id);
    expect(again.status).toBe(200);
    expect(await again.text()).toContain('already approved');
    // Only the requesting box's owner sees the already-used page.
    expect((await fetch(`${base}/auth/chat-read/${id}`, { headers: { 'x-fixture-account': 'sharee' } })).status).toBe(404);
    // The approval it granted still stands for the requesting box.
    expect((await api(`/chat/read-grants/${id}/read`, box, selected)).status).toBe(200);
  });

  it('answers chat_read_disabled on every route and refuses the approval page while the flag is off', async () => {
    ld.chatReadEnabled = false;
    const transcript = await api('/projects/p-example/chat/transcript?workstream=feature', device);
    expect(transcript.status).toBe(403);
    expect(await transcript.json()).toEqual({ error: 'Chat reading is not enabled', code: 'chat_read_disabled' });
    const grant = await api('/chat/read-grants', box, selected);
    expect(grant.status).toBe(403);
    expect((await grant.json()).code).toBe('chat_read_disabled');
    expect((await api(`/chat/read-grants/${'a'.repeat(43)}/read`, box, selected)).status).toBe(403);
    const page = await fetch(`${base}/auth/chat-read/${'a'.repeat(43)}`, { headers: { 'x-fixture-account': 'owner' } });
    expect(page.status).toBe(404);
    expect(await page.text()).toContain('not available');
    expect(history).not.toHaveBeenCalled();
  });

  it('reads the kill switch for the person, the same from the CLI and its browser approval', async () => {
    ld.chatReadEnabled = true;
    const ldUser = { ...user('owner'), defaultAgentProvider: '' };
    expect(await cliChatReadEnabled(ldUser)).toBe(true);
    // A surface-targeted evaluation must not split the CLI step from the browser one.
    expect(await withSurface('cli', () => cliChatReadEnabled(ldUser))).toBe(true);
    ld.chatReadEnabled = false;
    expect(await withSurface('cli', () => cliChatReadEnabled(ldUser))).toBe(false);
  });
});
