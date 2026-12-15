import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { inspect } from 'node:util';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

// The MCP broker's check carries credentials in its headers: the box token in
// Authorization, the gateway's caller proof, and (on an allow) the upstream
// credential in x-termag-mcp-h-*. This sends a recognisable sentinel in each
// through the real mcpAuthzRouter with TERMAG_DEBUG=MCP-AUTHZ on (the most
// verbose setting) and asserts it appears in nothing the process writes.
// The nginx and Envoy halves: deploy/termag-mcp-sentinel.test.sh and
// scripts/e2e/mcp-broker-envoy.test.sh.

const SENT = {
  boxToken: 'tmag_SENTINEL_box_token_7f3a9c', // gitleaks:allow (test sentinel)
  unknownToken: 'tmag_SENTINEL_unknown_token_7f3a9c', // gitleaks:allow (test sentinel)
  caller: 'SENTINEL_caller_proof_7f3a9c',
  cookie: 'termag.sid=SENTINEL_cookie_7f3a9c',
  upstream: 'SENTINEL_upstream_secret_7f3a9c',
  oauth: 'SENTINEL_oauth_access_token_7f3a9c',
  query: 'SENTINEL_query_7f3a9c',
  spoofed: 'SENTINEL_client_mcp_h_7f3a9c',
};

process.env.TERMAG_DEBUG = 'MCP-AUTHZ';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('../services/callerIdentity', () => ({
  verifyCallerProof: async (h: Record<string, string>) => (h['x-termag-caller-authorization'] ? 'arn:gateway' : null),
}));
vi.mock('../services/boxSourceBinding', () => ({ bindGatewayAllow: async () => ({ ok: true }) }));
vi.mock('./gatewayCheck', async orig => ({
  ...(await orig<typeof import('./gatewayCheck')>()),
  boxForTokenAt: () => async (t: string) => (t === SENT.boxToken ? { userId: 'u1', instanceId: 'i1', managed: true } : null),
}));
const connectors: Record<string, { id: string; userId: string; name: string; upstream: string; authType: string; headerTemplates: unknown }> = {
  cstatic: { id: 'cstatic', userId: 'u1', name: 'static', upstream: 'https://mcp.example/mcp', authType: 'static', headerTemplates: { authorization: 'Bearer {{secret.token}}' } },
  coauth: { id: 'coauth', userId: 'u1', name: 'oauth', upstream: 'https://mcp.example/mcp', authType: 'oauth', headerTemplates: {} },
  cbroken: { id: 'cbroken', userId: 'u1', name: 'broken', upstream: 'https://mcp.example/mcp', authType: 'static', headerTemplates: {} },
};
vi.mock('../services/mcpConnectorStore', () => ({
  findConnector: async (id: string) => {
    if (id === 'cthrows') throw new Error('database unavailable');
    return connectors[id] ?? null;
  },
  listConnectors: async () => [],
  readConnectorSecrets: async (_u: string, id: string) => {
    if (id === 'cbroken') throw new Error('secret store unavailable');
    return { token: SENT.upstream };
  },
  oauthAccessToken: async () => SENT.oauth,
  apiBrokerEnabledForBox: async () => false,
  toolPolicyForUserId: async () => [],
  upstreamAllowlistForUserId: async () => ({ loaded: false }),
}));
vi.mock('../services/mcpUpstreamAllowlist', async orig => ({ ...(await orig<typeof import('../services/mcpUpstreamAllowlist')>()), upstreamRefusal: () => null }));

const { mcpAuthzRouter } = await import('./mcpAuthz');
const { resetDebugLogForTests } = await import('../services/debugLog');

const written: string[] = [];
const spies: Array<{ mockRestore: () => void }> = [];
let server: Server;
let base: string;

beforeAll(async () => {
  resetDebugLogForTests();
  // Everything the process could write: console, and the streams under it.
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spies.push(vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { written.push(a.map(x => (typeof x === 'string' ? x : inspect(x, { depth: null }))).join(' ')); }));
  }
  spies.push(vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { written.push(String(c)); return true; }));
  spies.push(vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { written.push(String(c)); return true; }));
  const app = express();
  app.use('/mcp-authz', mcpAuthzRouter({ allowedRoleArns: ['arn:gateway'], stsUrl: 'http://sts' }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp-authz`;
});
afterAll(() => { server.close(); spies.forEach(s => s.mockRestore()); });

// The check as Envoy sends it, with every credential-carrying header a client or the gateway could add.
const check = (path: string, token: string, extra: Record<string, string> = {}) => fetch(`${base}${path}`, {
  headers: {
    authorization: `Bearer ${token}`,
    'x-termag-caller-authorization': SENT.caller,
    cookie: SENT.cookie,
    'proxy-authorization': `Basic ${SENT.spoofed}`,
    'x-termag-mcp-h-authorization': `Bearer ${SENT.spoofed}`,
    ...extra,
  },
});

describe('the MCP broker check never logs an auth header', () => {
  it('captures an object logged to the console, so the scan below can see a headers dump', () => {
    console.log({ headers: { authorization: `Bearer ${SENT.boxToken}` } });
    expect(written.join('\n')).toContain(SENT.boxToken);
    written.length = 0;
  });

  it('through an allow, refusals and an error, with MCP-AUTHZ debug on', async () => {
    const results = await Promise.all([
      check('/c/cstatic/mcp', SENT.boxToken),
      check('/c/coauth/mcp', SENT.boxToken),
      check(`/c/cstatic/mcp?token=${SENT.query}`, SENT.boxToken),
      check('/c/cstatic/mcp', SENT.unknownToken),
      check('/c/nobody/mcp', SENT.boxToken),
      check('/c/cbroken/mcp', SENT.boxToken),
      check('/c/cthrows/mcp', SENT.boxToken),
      fetch(`${base}/c/cstatic/mcp`, { headers: { authorization: `Bearer ${SENT.boxToken}`, cookie: SENT.cookie } }),
    ]);
    expect(results.map(r => r.status)).toEqual([200, 200, 200, 403, 404, 403, 503, 403]);
    // The allow carries the upstream credential to Envoy, as it must…
    expect(results[0].headers.get('x-termag-mcp-h-authorization')).toBe(`Bearer ${SENT.upstream}`);
    expect(results[1].headers.get('x-termag-mcp-h-authorization')).toBe(`Bearer ${SENT.oauth}`);
    // …and the debug line for the allow is really printed, so the scan below covers it.
    const log = written.join('\n');
    expect(log).toContain('[MCP-AUTHZ] user=u1 instance=i1 connector=cstatic');
    expect(log).toContain('[MCP-AUTHZ] GET /c/cthrows/mcp -> 503');
    for (const [name, value] of Object.entries(SENT)) expect({ name, logged: log.includes(value) }).toEqual({ name, logged: false });
    expect(log).not.toMatch(/SENTINEL/i);
  });
});
