import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('../services/callerIdentity', () => ({
  verifyCallerProof: async (h: Record<string, string>) => (h['x-termag-caller-authorization'] ? 'arn:gateway' : null),
}));

const { gatewayCheckRouter } = await import('./gatewayCheck');
const { bindGatewayAllow, resetSourceBindingForTests } = await import('../services/boxSourceBinding');
type BindingBox = import('../services/boxSourceBinding').BindingBox;

const TOKEN = 'tmag_gateway_route_sentinel_0123456789'; // gitleaks:allow (test sentinel)
const settled: Array<{ allow: boolean; code?: string }> = [];
const state = { mode: 'enforce' as 'off' | 'log-only' | 'enforce', ec2: '10.0.1.10' as string | null };
const box: BindingBox = { id: 'box-a', name: 'a', kind: 'ec2', userId: 'u1', ec2InstanceId: 'i-a', region: 'us-east-2', privateIp: '10.0.1.10', user: null };
const lines: string[] = [];

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/check', gatewayCheckRouter({ allowedRoleArns: ['arn:gateway'], stsUrl: 'http://sts' }, 'CLAUDE-AUTHZ', 'could not check',
    async ({ req }) => (req.headers.authorization === `Bearer ${TOKEN}`
      ? { allow: true, headers: { 'x-termag-user': 'u1', 'x-termag-instance': 'box-a' }, audit: 'user=u1 instance=box-a allowed', settle: async o => { settled.push(o); } }
      : { allow: false, status: 401, message: 'Unknown or revoked box token', audit: 'unknown box token' }),
    {
      bindSource: (site, allow, headers) => bindGatewayAllow(site, allow, headers, {
        mode: async () => state.mode, refresh: async () => state.ec2, log: l => { lines.push(l); }, now: () => 0,
      }, async id => (id === 'box-a' ? box : null)),
    }));
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/check`;
  vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
});
afterAll(() => { server.close(); vi.restoreAllMocks(); });
beforeEach(() => { lines.length = 0; settled.length = 0; state.mode = 'enforce'; state.ec2 = '10.0.1.10'; resetSourceBindingForTests(); });

const check = (headers: Record<string, string>) =>
  fetch(`${base}/model/x/invoke`, { headers: { 'x-termag-caller-authorization': 'proof', authorization: `Bearer ${TOKEN}`, ...headers } });

describe('a gateway check binds the token to its box', () => {
  it('tells the decision its final outcome: an allow settles as one, a source refusal as a refusal with its reason', async () => {
    await check({ 'x-termag-source-ip': '10.0.1.10' });
    await check({ 'x-termag-source-ip': '10.0.2.20', 'x-forwarded-for': '10.0.1.10' });
    await vi.waitFor(() => expect(settled).toEqual([{ allow: true }, { allow: false, code: 'source-binding-mismatch' }]));
  });

  it('allows the token from its own box', async () => {
    const res = await check({ 'x-termag-source-ip': '10.0.1.10' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-termag-instance')).toBe('box-a');
  });

  it('refuses a copied token from another box with 403 and a message, and logs it without the token', async () => {
    const res = await check({ 'x-termag-source-ip': '10.0.2.20', 'x-forwarded-for': '10.0.1.10' });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toMatch(/works only from its own box/);
    expect(lines.some(l => l.includes('[BOX-SOURCE] CLAUDE-AUTHZ mismatch instance=box-a user=u1 expected=10.0.1.10 actual=10.0.2.20 mode=enforce refused'))).toBe(true);
    expect(lines.some(l => l.startsWith('[CLAUDE-AUTHZ] GET /model/x/invoke -> 403 box token from another address'))).toBe(true);
    expect(lines.join('\n')).not.toContain(TOKEN);
  });

  it('in log-only allows it and logs the mismatch', async () => {
    state.mode = 'log-only';
    expect((await check({ 'x-termag-source-ip': '10.0.2.20' })).status).toBe(200);
    expect(lines.some(l => l.includes('mismatch') && l.includes('allowed (log-only)'))).toBe(true);
  });

  it('refuses under enforce when Envoy sent no source address', async () => {
    expect((await check({})).status).toBe(403);
  });

  it('never binds a refusal: the decision answers first', async () => {
    const res = await fetch(`${base}/x`, { headers: { 'x-termag-caller-authorization': 'proof', authorization: 'Bearer nope' } });
    expect(res.status).toBe(401);
    expect(lines.some(l => l.includes('[BOX-SOURCE]'))).toBe(false);
  });
});
