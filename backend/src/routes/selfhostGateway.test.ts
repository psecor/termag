import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { selfhostAssertion, selfhostConfig } from '../services/selfhost';
import { selfhostGatewayRouter } from './selfhostGateway';

const model = 'glm-5.3-flash';
const config = selfhostConfig({
  SELFHOST_UPSTREAM_URL: 'http://gpu.internal:8080',
  SELFHOST_ROLE_ARN: 'arn:aws:iam::123456789012:role/test-selfhost',
})!;
const credentials = vi.fn(async (_config: typeof config, _userId: string) => ({
  accessKeyId: 'fixture-access-key', secretAccessKey: 'fixture-secret-key', sessionToken: 'fixture-session',
}));
const fetchImpl = vi.fn<typeof fetch>();
const box = { id: 'box-1', name: 'box', kind: 'ec2', userId: 'user-1', status: 'ready', region: null, privateIp: '10.0.0.7', ec2InstanceId: null };
const user = { id: 'user-1', googleEmail: 'user@example.test', unixUsername: 'user', displayName: 'User', defaultAgentProvider: 'claude' };
const token = 'turn-grant';
let active = true;
const identify = vi.fn(async (bearer: string) => bearer === token && active
  ? { id: 'grant-id', projectId: 'project-1', user, box, model, expiresAt: new Date(Date.now() + 60000) }
  : null);
const allowed = vi.fn(async () => true);
const revoke = vi.fn(async () => { active = false; });
const slide = vi.fn(async (_id: string) => new Date(Date.now() + 60_000));
let base: string;
let server: ReturnType<ReturnType<typeof express>['listen']>;

beforeAll(async () => {
  const app = express();
  app.use(selfhostGatewayRouter({
    identify, config: () => config, allowed, revoke, slide, fetchImpl, credentials,
  }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
beforeEach(() => { vi.clearAllMocks(); active = true; });

function send({ source = box.privateIp, internal = true, bearer = token, selected = model, content = 'Hi' as unknown, end = false } = {}) {
  return fetch(`${base}${end ? '/v1/turn/end' : '/v1/chat/completions'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: `Bearer ${bearer}`,
      ...(internal ? { 'x-termag-box-alb': '1', 'x-termag-box-source-ip': source } : {}),
      'x-termag-user': 'forged-user',
    },
    body: JSON.stringify({ model: selected, messages: [{ role: 'user', content }], stream: true, user: 'forged-user', max_tokens: 10_000_000 }),
  });
}

it('authenticates the scoped grant, signs the GPU request for its Termag user, and forwards SSE', async () => {
  fetchImpl.mockResolvedValueOnce(new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const response = await send();
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('data: [DONE]\n\n');
  expect(credentials).toHaveBeenCalledWith(config, 'user-1');
  // An authorized call slides the grant forward (bounded by its hard cap) rather than letting it age out.
  expect(slide).toHaveBeenCalledExactlyOnceWith('grant-id');
  const [url, req] = fetchImpl.mock.calls[0];
  expect(url).toBe('http://gpu.internal:8080/v1/chat/completions');
  const headers = new Headers(req?.headers);
  expect(headers.get('x-termag-user')).toBeNull();
  expect(headers.get('authorization')).not.toContain(token);
  const assertion = JSON.parse(Buffer.from(headers.get('authorization')!.slice(7), 'base64').toString('utf8'));
  expect(assertion).toMatchObject({ 'X-Deployment-ID': 'glm-flash', 'X-Amz-Security-Token': 'fixture-session' });
  expect(assertion['X-LD-Nonce']).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(JSON.parse(String(req?.body))).not.toHaveProperty('user');
  expect(JSON.parse(String(req?.body))).toHaveProperty('max_tokens', 131_072);
});

it('refuses the public path, a grant from another box, box tokens, and other models before using AWS', async () => {
  expect((await send({ internal: false })).status).toBe(403);
  expect((await send({ source: '10.0.0.8' })).status).toBe(403);
  expect((await send({ bearer: 'box-token' })).status).toBe(401);
  expect((await send({ selected: 'another-model' })).status).toBe(400);
  expect((await send({ content: [{ type: 'image_url', image_url: { url: 'https://example.test/image' } }] })).status).toBe(400);
  expect(credentials).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('checks entitlement on inference and revokes the grant on completion', async () => {
  allowed.mockResolvedValueOnce(false);
  expect((await send()).status).toBe(403);
  expect((await send({ end: true, source: '10.0.0.8' })).status).toBe(403);
  expect((await send({ end: true })).status).toBe(204);
  expect(revoke).toHaveBeenCalledExactlyOnceWith(token);
  expect((await send()).status).toBe(401);
  expect(credentials).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('revokes on turn end even when the lookup cannot see the still-live grant', async () => {
  // findSelfhostTurnGrant returns null for a grant whose box is not ready or whose project is
  // archived, while the row (and so the bearer) still works once the box is ready again.
  active = false;
  expect((await send({ end: true })).status).toBe(204);
  expect(revoke).toHaveBeenCalledExactlyOnceWith(token);
  // A token nothing issued simply deletes nothing, and the end still answers 204.
  expect((await send({ end: true, bearer: 'never-issued' })).status).toBe(204);
  expect(revoke).toHaveBeenLastCalledWith('never-issued');
});

it('logs a model-connection failure with its ids, its cause chain, never the token or credentials, and answers 502', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    // Node's fetch says only "fetch failed" and puts the DNS/refused reason on `error.cause`.
    const failure = new TypeError('fetch failed');
    (failure as { cause?: Error }).cause = new AggregateError([new Error('getaddrinfo ENOTFOUND gpu.internal')], 'getaddrinfo ENOTFOUND gpu.internal');
    fetchImpl.mockRejectedValueOnce(failure);
    expect((await send()).status).toBe(502);
    const line = logged.mock.calls.at(-1)?.join(' ') ?? '';
    expect(line).toContain('[SELFHOST-GATEWAY]');
    expect(line).toContain('user=user-1');
    expect(line).toContain('box=box-1');
    expect(line).toContain('grant=grant-id');
    expect(line).toContain('TypeError: fetch failed');
    expect(line).toContain('AggregateError: getaddrinfo ENOTFOUND gpu.internal');
    expect(line).not.toContain(token);
    expect(line).not.toContain('fixture-secret-key');
    expect(line).not.toContain('fixture-access-key');
  } finally {
    logged.mockRestore();
  }
});

it('signs the STS request the Self-hosted broker replays, for the default deployment (glm-flash)', () => {
  const token = selfhostAssertion({
    accessKeyId: 'fixture-access-key', secretAccessKey: 'fixture-secret-key', sessionToken: 'fixture-session',
  }, config, new Date('2026-11-24T01:02:03Z'), 'fixture-nonce');
  const decoded = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
  expect(decoded.Authorization).toBe(
    'AWS4-HMAC-SHA256 Credential=fixture-access-key/20261124/us-east-1/sts/aws4_request, ' +
    'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-ld-deployment-id;x-ld-nonce, ' +
    'Signature=102054c511cfbef8904ed3aa949480430b6e065e6b5358b0ecba1855532cb252',
  );
});
