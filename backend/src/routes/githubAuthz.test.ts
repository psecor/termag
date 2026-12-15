import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const BOX_TOKEN = 'tmag_box_token_sentinel_0123456789'; // gitleaks:allow (test sentinel)
const OWNER_TOKEN = 'gho_OWNERsentinelOWNERsentinel0123'; // gitleaks:allow (test sentinel)
const POOL_TOKEN = 'github_pat_POOLsentinelPOOLsentinel0123'; // gitleaks:allow (test sentinel)

const state = vi.hoisted(() => ({
  tokens: new Map<string, unknown>(),
  ownerToken: null as string | null,
  orgs: {} as Record<string, unknown>,
  rechecks: [] as unknown[],
  callerOk: true,
  callerThrows: false,
  poolToken: null as string | null,
}));

// The source binding has its own tests (services/boxSourceBinding.test.ts, routes/gatewayCheck.test.ts).
vi.mock('../services/boxSourceBinding', () => ({ bindGatewayAllow: async () => ({ ok: true }) }));
vi.mock('./agentTokens', () => ({
  checkAgentToken: async (t: string) => { const v = state.tokens.get(t); return v ? { ok: true, value: v } : { ok: false, cause: 'unknown-token' }; },
}));
vi.mock('../services/credentialStore', () => ({
  githubTokenSource: async () => state.ownerToken,
  githubOrgsSource: async () => state.orgs,
  getCredentialStoreConfig: () => ({}),
  githubStoreDeps: (_cfg: unknown, userId: string) => ({ userId }),
}));
vi.mock('../services/githubCredential', () => ({ recheckGithub: async (deps: unknown) => { state.rechecks.push(deps); } }));
vi.mock('../services/poolCredential', () => ({ poolGithubTokenSource: async () => state.poolToken }));
vi.mock('../services/poolEnvironmentRepos', () => ({
  poolEnvironmentRepos: async (id: string) => (id === 'env-termag' ? ['example-org/termag', 'example-org/webapp'] : null),
}));
vi.mock('../services/callerIdentity', () => ({
  verifyCallerProof: async (h: Record<string, string>) => {
    if (state.callerThrows) throw new Error('STS 400 Throttling');
    return state.callerOk && h['x-termag-caller-authorization'] ? 'arn:gateway' : null;
  },
}));

const { githubAuthzRouter } = await import('./githubAuthz');

const user = { id: 'owner1', googleEmail: 'o@example.com' };
// An ownerless pool box's token, as validateAgentToken resolves it: no user, the instance row as it is now.
const poolBox = (status: string) => ({ user: null, instance: { id: `pool-${status}`, userId: null, kind: 'ec2', status, poolEnvironmentId: 'env-termag' }, token: { id: `tok-${status}`, scope: 'agent', name: status } });
const box = (kind: string) => ({ user, instance: { id: `inst-${kind}`, userId: 'owner1', kind }, token: { id: `tok-${kind}`, scope: 'agent', name: kind } });

let server: Server;
let base: string;
const logs: string[] = [];

beforeAll(async () => {
  const app = express();
  app.use('/termag/internal/github-authz', githubAuthzRouter({ allowedRoleArns: ['arn:gateway'], stsUrl: 'http://sts' }));
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/termag/internal/github-authz`;
  vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
});
afterAll(() => { server.close(); vi.restoreAllMocks(); });

beforeEach(() => {
  state.tokens = new Map([[BOX_TOKEN, box('ec2')], ['tmag_external_box', box('external')]]);
  state.ownerToken = OWNER_TOKEN;
  state.orgs = {};
  state.callerOk = true;
  state.callerThrows = false;
  state.poolToken = POOL_TOKEN;
  logs.length = 0;
});

// What Envoy's ext_authz sends: the box's method, path and Authorization, the
// TLS listener's secret (nginx) and the caller proof (the gateway's Lua filter).
function check(path: string, opts: { auth?: string; proof?: boolean; method?: string; body?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.proof !== false) headers['x-termag-caller-authorization'] = 'AWS4-HMAC-SHA256 Credential=x';
  if (opts.auth) headers.authorization = opts.auth;
  return fetch(`${base}${path}`, { method: opts.method ?? 'GET', headers, body: opts.body });
}
const basic = (token: string) => `Basic ${Buffer.from(`termag-box:${token}`).toString('base64')}`;
const REFS = '/o/r.git/info/refs?service=git-upload-pack';

describe('the GitHub broker check (ext_authz)', () => {
  it("answers 200 with the owner's Authorization for a managed box", async () => {
    const res = await check(REFS, { auth: basic(BOX_TOKEN) });
    expect(res.status).toBe(200);
    expect(res.headers.get('authorization')).toBe(`Basic ${Buffer.from(`x-access-token:${OWNER_TOKEN}`).toString('base64')}`);
    expect(res.headers.get('x-termag-user')).toBe('owner1');
    expect(res.headers.get('x-termag-instance')).toBe('inst-ec2');
    // An allow is a debug line (services/debugLog.ts; TERMAG_DEBUG unset here):
    // one per git and gh request from every box was a third of the journal.
    expect(logs.join('\n')).not.toMatch(/\[GH-AUTHZ\] .* allowed/);
  });

  it('refuses a caller without a valid proof, even over the TLS listener with a good box token', async () => {
    state.callerOk = false;
    const res = await check(REFS, { auth: basic(BOX_TOKEN) });
    expect(res.status).toBe(403);
    expect(res.headers.get('authorization')).toBeNull();
    expect((await check(REFS, { auth: basic(BOX_TOKEN), proof: false })).status).toBe(403);
  });

  it('answers a retryable 503, not a refusal, when STS cannot check the proof just now (bug cmw5ja1m)', async () => {
    state.callerThrows = true;
    const res = await check(REFS, { auth: basic(BOX_TOKEN) });
    expect(res.status).toBe(503);
    expect(res.headers.get('authorization')).toBeNull();
    expect((await res.json()).message).toBe('The termag GitHub broker could not check this request');
    expect(logs.join('\n')).toMatch(/\[GH-AUTHZ\] GET .* -> 503 error STS 400 Throttling/);
  });

  it('takes no header for proof of the TLS listener: a client-sent one changes nothing', async () => {
    state.callerOk = false;
    const forged = await fetch(`${base}${REFS}`, { headers: { authorization: basic(BOX_TOKEN), 'x-termag-agent-tls': 's'.repeat(64), 'x-forwarded-proto': 'https' } });
    expect(forged.status).toBe(403);
    state.callerOk = true;
    expect((await check(REFS, { auth: basic(BOX_TOKEN) })).status).toBe(200);
  });

  it('refuses an external box, with 401 for no or an unknown token', async () => {
    expect((await check(REFS, { auth: basic('tmag_external_box') })).status).toBe(403);
    const none = await check(REFS);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/Basic/);
    expect((await check(REFS, { auth: basic('tmag_nope') })).status).toBe(401);
  });

  it('checks a GraphQL body Envoy forwards', async () => {
    const res = await check('/api/graphql', {
      method: 'POST', auth: `token ${BOX_TOKEN}`, body: '{"query":"mutation { addDeployKey(input:{}) { x } }"}',
    });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toMatch(/Blocked by the termag GitHub broker: graphql addDeployKey/);
    const ok = await check('/api/graphql', { method: 'POST', auth: `token ${BOX_TOKEN}`, body: '{"query":"{viewer{login}}"}' });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('authorization')).toBe(`Bearer ${OWNER_TOKEN}`);
  });

  it("refuses an org whose SSO has not authorized the owner's token, says how to fix it, and re-checks once", async () => {
    const url = 'https://github.com/orgs/o/sso?authorization_request=abc';
    state.orgs = { o: { status: 'sso-required', ssoUrl: url } };
    const git = await check(REFS, { auth: basic(BOX_TOKEN) });
    expect(git.status).toBe(403);
    expect(git.headers.get('authorization')).toBeNull();
    expect((await git.json()).message).toContain(url);
    const api = await check('/api/v3/repos/o/r/pulls', { auth: `token ${BOX_TOKEN}` });
    expect(api.status).toBe(403);
    expect((await api.json()).message).toMatch(/termag Settings/);
    expect(state.rechecks).toEqual([{ userId: 'owner1' }]);
    expect((await check('/api/v3/repos/other/r', { auth: `token ${BOX_TOKEN}` })).status).toBe(200);
  });

  it('never logs a token', async () => {
    await check(REFS, { auth: basic(BOX_TOKEN) });
    await check('/api/v3/user/keys', { method: 'POST', auth: `token ${BOX_TOKEN}` });
    const all = logs.join('\n');
    expect(all).not.toContain(BOX_TOKEN);
    expect(all).not.toContain(OWNER_TOKEN);
  });
});

describe('the GitHub broker check: a pool box', () => {
  const pool = (status: string) => {
    const t = `tmag_pool_${status}`;
    state.tokens.set(t, poolBox(status));
    return t;
  };
  const FETCH = '/example-org/termag.git/info/refs?service=git-upload-pack';

  it("answers a preparing pool box's fetch with the pool credential, and logs no token", async () => {
    const res = await check(FETCH, { auth: basic(pool('env-preparing')) });
    expect(res.status).toBe(200);
    expect(res.headers.get('authorization')).toBe(`Basic ${Buffer.from(`x-access-token:${POOL_TOKEN}`).toString('base64')}`);
    expect(res.headers.get('x-termag-user')).toBe('pool');
    expect(logs.join('\n')).not.toContain(POOL_TOKEN);
  });

  it('refuses a push, the API, another repository and a stopped box, each saying which rule', async () => {
    const t = pool('env-preparing');
    const cases: Array<[string, { method?: string; auth: string }, RegExp]> = [
      ['/example-org/termag.git/git-receive-pack', { method: 'POST', auth: basic(t) }, /\(fetch only\).*may not push/],
      ['/api/v3/repos/example-org/termag', { auth: `token ${t}` }, /\(fetch only\).*REST API/],
      ['/example-org/other.git/info/refs?service=git-upload-pack', { auth: basic(t) }, /\(its environment\).*example-org\/other/],
      [FETCH, { auth: basic(pool('env-stopped')) }, /\(preparing only\).*env-stopped/],
    ];
    for (const [path, opts, message] of cases) {
      const res = await check(path, opts);
      expect(res.status).toBe(403);
      expect(res.headers.get('authorization')).toBeNull();
      expect((await res.json()).message).toMatch(message);
    }
    expect(logs.filter(l => /refused \(pool rule/.test(l))).toHaveLength(4);
    expect(logs.join('\n')).not.toContain(POOL_TOKEN);
  });
});
