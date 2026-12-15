import { describe, expect, it, vi } from 'vitest';
import { CheckBodyTooLargeError, type AuthzBox } from './gatewayAuthz';
import { decideMcpRequest, type McpAuthzDeps, type McpConnectorRecord, type McpRunScope } from './mcpAuthz';
import { McpNeedsLinkError } from './mcpOAuth';
import { OWNER_SUSPENDED_MESSAGE } from './ownerAccess';

const BOX: AuthzBox = { userId: 'u1', instanceId: 'i1', managed: true };
const FIGMA: McpConnectorRecord = {
  id: 'c1', userId: 'u1', name: 'figma', upstream: 'https://mcp.figma.example/mcp', authType: 'static',
  headerTemplates: { authorization: 'Bearer {{secret.token}}', 'x-team': 'team-1' },
};
const OTHER: McpConnectorRecord = { ...FIGMA, id: 'c2', userId: 'u2' };

function deps(over: Partial<McpAuthzDeps> = {}): McpAuthzDeps {
  return {
    boxForToken: async (t) => (t === 'tmag_good' ? BOX : null),
    connector: async (id) => [FIGMA, OTHER].find(c => c.id === id) ?? null,
    secrets: async () => ({ token: 'up-secret' }),
    accessToken: async () => { throw new McpNeedsLinkError('not linked'); },
    termagUrl: 'https://termag.example/termag',
    allow: new Set(),
    upstreamRefusal: async () => null,
    ...over,
  };
}

const AUTH = 'Bearer tmag_good';

describe('broker restrictions for a verified run scope', () => {
  const request = (tool: string) => ({
    path: '/c/c1',
    authorization: AUTH,
    body: async () => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool } })),
  });
  const scope = (): McpRunScope => ({
    userId: BOX.userId,
    instanceId: BOX.instanceId,
    expiresAt: Date.now() + 60_000,
    connectors: new Map([[FIGMA.id, { upstream: FIGMA.upstream, rules: [{ allow: ['read*'] }] }]]),
  });

  it('intersects the parent tool scope with current broker rules before reading secrets', async () => {
    const secrets = vi.fn(async () => ({ token: 'up-secret' }));
    const options = deps({ secrets, toolRules: async () => [{ deny: ['readPrivate'] }] });
    for (const tool of ['write', 'readPrivate']) {
      expect(await decideMcpRequest(request(tool), options, scope())).toMatchObject({ allow: false, status: 400 });
    }
    expect(secrets).not.toHaveBeenCalled();
    expect((await decideMcpRequest(request('readPublic'), options, scope())).allow).toBe(true);
  });

  it('passes a tool only when both overlapping allowlists allow it', async () => {
    // The run's scope allows read*; the connector's current rules allow readPublic
    // and write. Only readPublic is on both, so only it passes.
    const secrets = vi.fn(async () => ({ token: 'up-secret' }));
    const options = deps({ secrets, toolRules: async () => [{ allow: ['readPublic', 'write'] }] });
    for (const tool of ['write', 'readPrivate']) {
      // write is on today's rules only; readPrivate on the run's scope only.
      expect(await decideMcpRequest(request(tool), options, scope())).toMatchObject({ allow: false, status: 400 });
    }
    expect(secrets).not.toHaveBeenCalled();
    expect((await decideMcpRequest(request('readPublic'), options, scope())).allow).toBe(true);
  });

  it('refuses an expired scope, a different owner or box, and revoked box credentials', async () => {
    for (const change of [{ expiresAt: 0 }, { userId: 'u2' }, { instanceId: 'i2' }]) {
      expect(await decideMcpRequest(request('readPublic'), deps(), { ...scope(), ...change })).toMatchObject({ allow: false, status: 403 });
    }
    expect(await decideMcpRequest(request('readPublic'), deps({ boxForToken: async () => null }), scope()))
      .toMatchObject({ allow: false, status: 403 });
  });

  it('refuses a connector outside the snapshot, removed, reassigned, or pointing at a different upstream', async () => {
    const req = request('readPublic');
    expect(await decideMcpRequest(req, deps(), { ...scope(), connectors: new Map() })).toMatchObject({ allow: false, status: 404 });
    for (const record of [null, { ...FIGMA, userId: 'u2' }, { ...FIGMA, upstream: 'https://elsewhere.example/mcp' }]) {
      expect(await decideMcpRequest(req, deps({ connector: async () => record }), scope())).toMatchObject({ allow: false, status: 404 });
    }
  });

  it('forwards the run scope through the cached-body audit path and records each scoped decision', async () => {
    // With an audit sink, decideMcpRequest reads the body once and returns a settle() the router
    // calls with the final outcome. The scope must reach the policy through that cached body too.
    const audit = vi.fn();
    const allowed = await decideMcpRequest(request('readPublic'), deps({ audit }), scope());
    await allowed.settle?.({ allow: allowed.allow });
    expect(allowed.allow).toBe(true);

    const refused = await decideMcpRequest(
      request('readPrivate'),
      deps({ audit, toolRules: async () => [{ deny: ['readPrivate'] }] }),
      scope(),
    );
    await refused.settle?.({ allow: refused.allow });
    expect(refused).toMatchObject({ allow: false, status: 400 });

    expect(audit.mock.calls.map(c => c[0])).toEqual([
      expect.objectContaining({ tool: 'readPublic', decision: 'allow' }),
      expect.objectContaining({ tool: 'readPrivate', decision: 'refuse', reason: 'tool-policy' }),
    ]);
  });
});

describe('decideMcpRequest', () => {
  it("refuses a suspended owner's box token with the reason", async () => {
    const d = await decideMcpRequest({ path: '/c/c1/mcp/x', authorization: AUTH }, deps({ boxForToken: async () => ({ ...BOX, ownerRefusal: OWNER_SUSPENDED_MESSAGE }) }));
    expect(d).toMatchObject({ allow: false, status: 403, message: OWNER_SUSPENDED_MESSAGE });
  });

  it("allows the owner's connector with the upstream target and its rendered headers", async () => {
    const d = await decideMcpRequest({ path: '/c/c1/mcp/x', authorization: AUTH }, deps());
    expect(d).toEqual({
      allow: true,
      audit: 'user=u1 instance=i1 connector=c1 /c/c1/mcp/x allowed',
      headers: {
        'x-termag-user': 'u1',
        'x-termag-instance': 'i1',
        'x-termag-mcp-connector': 'c1',
        'x-termag-mcp-relink': 'MCP server "figma" is not linked. Link it at https://termag.example/termag/settings/mcp?server=c1',
        'x-termag-mcp-upstream': 'https://mcp.figma.example:443/mcp',
        'x-termag-mcp-h-authorization': 'Bearer up-secret',
        'x-termag-mcp-h-x-team': 'team-1',
      },
    });
  });

  it('matches the connector at the path root and before a query', async () => {
    for (const path of ['/c/c1', '/c/c1/', '/c/c1?x=1']) {
      expect((await decideMcpRequest({ path, authorization: AUTH }, deps())).allow).toBe(true);
    }
  });

  it('refuses without a token, or with an unknown one, with 403 so Claude Code does not start OAuth', async () => {
    expect(await decideMcpRequest({ path: '/c/c1', authorization: undefined }, deps())).toMatchObject({ allow: false, status: 403, audit: 'no box token' });
    expect(await decideMcpRequest({ path: '/c/c1', authorization: 'Bearer nope' }, deps())).toMatchObject({ allow: false, status: 403, audit: 'unknown box token' });
  });

  it('refuses a connector off the owner\'s allowlist with a readable 403, before reading any token or secret', async () => {
    const secrets = vi.fn(async () => ({ token: 'up-secret' }));
    const accessToken = vi.fn(async () => 'tok');
    const d = await decideMcpRequest({ path: '/c/c1/mcp', authorization: AUTH }, deps({ secrets, accessToken, upstreamRefusal: async () => "This MCP server isn't on termag's allowlist" }));
    expect(d).toEqual({
      allow: false,
      status: 403,
      message: 'MCP server "figma": This MCP server isn\'t on termag\'s allowlist, so the termag MCP broker does not forward to it',
      audit: "user=u1 instance=i1 connector=c1 upstream refused: This MCP server isn't on termag's allowlist",
    });
    expect(secrets).not.toHaveBeenCalled();
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('says so when termag could not load its allowlist', async () => {
    const d = await decideMcpRequest({ path: '/c/c1/mcp', authorization: AUTH }, deps({ upstreamRefusal: async () => "termag couldn't load its MCP server allowlist" }));
    expect(d).toMatchObject({ allow: false, status: 403, message: 'MCP server "figma": termag couldn\'t load its MCP server allowlist, so the termag MCP broker does not forward to it' });
  });

  it('checks the allowlist for the connector it found, and forwards when it allows it', async () => {
    const upstreamRefusal = vi.fn(async () => null);
    expect((await decideMcpRequest({ path: '/c/c1/mcp', authorization: AUTH }, deps({ upstreamRefusal }))).allow).toBe(true);
    expect(upstreamRefusal).toHaveBeenCalledWith(FIGMA);
  });

  it('still answers 404 for someone else\'s connector, whatever the allowlist says', async () => {
    const d = await decideMcpRequest({ path: '/c/c2', authorization: AUTH }, deps({ upstreamRefusal: async () => "This MCP server isn't on termag's allowlist" }));
    expect(d).toMatchObject({ allow: false, status: 404 });
  });

  it('refuses a box that is not managed', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({ boxForToken: async () => ({ ...BOX, managed: false }) }));
    expect(d).toMatchObject({ allow: false, status: 403 });
  });

  it("answers 404 for another user's connector exactly as for one that does not exist", async () => {
    const other = await decideMcpRequest({ path: '/c/c2/mcp', authorization: AUTH }, deps());
    const none = await decideMcpRequest({ path: '/c/zzz/mcp', authorization: AUTH }, deps());
    expect(other).toMatchObject({ allow: false, status: 404 });
    expect(none).toMatchObject({ allow: false, status: 404 });
    expect(other.allow === false && other.message).toBe(none.allow === false && none.message);
  });

  it('answers 404 for a path outside /c/<id>', async () => {
    for (const path of ['/', '/c/', '/mcp', '/c/C1', '/x/c/c1']) {
      expect(await decideMcpRequest({ path, authorization: AUTH }, deps())).toMatchObject({ allow: false, status: 404 });
    }
  });

  it('refuses with the Settings message when a secret is missing, never with an empty header', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({ secrets: async () => ({}) }));
    expect(d).toMatchObject({ allow: false, status: 403 });
    expect(d.allow === false && d.message).toContain('secret "token" is not set');
  });

  it('refuses an oauth connector with the link message until it is linked', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({ connector: async () => ({ ...FIGMA, authType: 'oauth' }) }));
    expect(d).toMatchObject({ allow: false, status: 403, message: expect.stringContaining('is not linked') });
  });

  it('sends a linked oauth connector upstream with its access token and nothing from the templates', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({
      connector: async () => ({ ...FIGMA, authType: 'oauth' }),
      accessToken: async () => 'at-123',
    }));
    expect(d.allow).toBe(true);
    if (!d.allow) return;
    expect(d.headers['x-termag-mcp-h-authorization']).toBe('Bearer at-123');
    expect(d.headers['x-termag-mcp-h-x-team']).toBeUndefined();
    expect(d.audit).not.toContain('at-123');
  });

  it('refuses an oauth connector whose token could not be had, without the token error reaching the box', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({
      connector: async () => ({ ...FIGMA, authType: 'oauth' }),
      accessToken: async () => { throw new Error('ECONNRESET at idp'); },
    }));
    expect(d).toMatchObject({ allow: false, status: 403, message: expect.stringContaining('could not get a token') });
    expect(d.allow === false && d.message).not.toContain('ECONNRESET');
  });

  it('refuses a stored upstream that no longer passes the rules', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({ connector: async () => ({ ...FIGMA, upstream: 'https://10.0.0.1/mcp' }) }));
    expect(d).toMatchObject({ allow: false, status: 403 });
  });

  it('gives an oauth connector with a now-invalid upstream the link message, not the upstream one', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH },
      deps({ connector: async () => ({ ...FIGMA, authType: 'oauth', upstream: 'https://10.0.0.1/mcp' }) }));
    expect(d).toMatchObject({ allow: false, status: 403, message: expect.stringContaining('is not linked') });
  });

  it('re-checks stored header templates, so a row written under looser rules cannot set a reserved header', async () => {
    for (const headerTemplates of [{ host: 'evil.example' }, { 'x-termag-user': 'u2' }, { authorization: 'a\r\nx: y' }, {}, null]) {
      const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({ connector: async () => ({ ...FIGMA, headerTemplates }) }));
      expect(d, JSON.stringify(headerTemplates)).toMatchObject({ allow: false, status: 403 });
    }
  });

  it('refuses headers too long for Envoy with the Settings message', async () => {
    const d = await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps({ secrets: async () => ({ token: 'x'.repeat(9000) }) }));
    expect(d).toMatchObject({ allow: false, status: 403, message: expect.stringContaining('longer than 8192') });
  });

  it('never puts a secret in an audit line', async () => {
    const all = [
      await decideMcpRequest({ path: '/c/c1', authorization: AUTH }, deps()),
      await decideMcpRequest({ path: '/c/c1', authorization: 'Bearer tmag_good' }, deps({ secrets: async () => ({ other: 'x' }) })),
    ];
    for (const d of all) expect(d.audit).not.toMatch(/up-secret|tmag_good/);
  });

  it('refuses a connector of kind "api" on its own route, so its token only goes where the API allowlist says', async () => {
    let read = false;
    const google: McpConnectorRecord = { ...FIGMA, id: 'cg', name: 'google', upstream: 'https://www.googleapis.com', authType: 'oauth', oauthMetadata: { api: 'google' } };
    const d = await decideMcpRequest({ path: '/c/cg/drive/v3/files', authorization: AUTH }, deps({
      connector: async () => google, accessToken: async () => { read = true; return 'x'; },
    }));
    expect(d).toMatchObject({ allow: false, status: 404 });
    expect(read).toBe(false);
  });
});

describe('decideMcpRequest with a tool policy', () => {
  const rules = async () => [{ deny: ['send_message'] }];
  const rpc = (name: string, id = 1) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }));
  const post = (body: Buffer, over: Record<string, unknown> = {}) => ({ path: '/c/c1/mcp', authorization: AUTH, method: 'POST', body: async () => body, ...over });

  it('forwards an allowed tools/call, naming the tool in the audit line', async () => {
    const d = await decideMcpRequest(post(rpc('read_channel')), deps({ toolRules: rules }));
    expect(d).toMatchObject({ allow: true, audit: 'user=u1 instance=i1 connector=c1 /c/c1/mcp tools="read_channel" allowed' });
  });

  it('refuses a denied tools/call with a 400 JSON-RPC error, before reading any secret', async () => {
    const secrets = vi.fn(async () => ({ token: 'up-secret' }));
    const d = await decideMcpRequest(post(rpc('send_message', 9)), deps({ toolRules: rules, secrets }));
    expect(d).toMatchObject({
      allow: false,
      status: 400,
      audit: 'user=u1 instance=i1 connector=c1 tool policy refused "send_message"',
      body: { jsonrpc: '2.0', id: 9, error: { code: -32002, message: expect.stringContaining("termag's policy doesn't allow send_message on MCP server \"figma\"") } },
    });
    expect(secrets).not.toHaveBeenCalled();
  });

  it('refuses a batch with one denied call', async () => {
    const body = Buffer.from(JSON.stringify([JSON.parse(rpc('read_channel', 1).toString()), JSON.parse(rpc('send_message', 2).toString())]));
    expect(await decideMcpRequest(post(body), deps({ toolRules: rules }))).toMatchObject({ allow: false, status: 400 });
  });

  it('refuses a malformed or gzipped body, and a POST that brought none', async () => {
    expect(await decideMcpRequest(post(Buffer.from('{nope')), deps({ toolRules: rules }))).toMatchObject({ allow: false, status: 400 });
    expect(await decideMcpRequest(post(rpc('read_channel'), { contentEncoding: 'gzip' }), deps({ toolRules: rules }))).toMatchObject({ allow: false, status: 400 });
    expect(await decideMcpRequest(post(Buffer.alloc(0)), deps({ toolRules: rules }))).toMatchObject({
      allow: false, status: 400, audit: 'user=u1 instance=i1 connector=c1 POST without a body',
    });
  });

  it('refuses a body over the check\'s limit with 413', async () => {
    const d = await decideMcpRequest(post(Buffer.alloc(0), { body: async () => { throw new CheckBodyTooLargeError(10); } }), deps({ toolRules: rules }));
    expect(d).toMatchObject({ allow: false, status: 413, audit: 'user=u1 instance=i1 connector=c1 body over 10 bytes' });
  });

  it('lets the GET stream and DELETE through without a body', async () => {
    for (const method of ['GET', 'DELETE']) {
      expect((await decideMcpRequest(post(Buffer.alloc(0), { method }), deps({ toolRules: rules }))).allow).toBe(true);
    }
  });

  it('checks the POSTs of the HTTP+SSE transport the same way, whatever the path', async () => {
    const at = { path: '/c/c1/messages?sessionId=abc' };
    expect((await decideMcpRequest(post(rpc('read_channel'), at), deps({ toolRules: rules }))).allow).toBe(true);
    expect(await decideMcpRequest(post(rpc('send_message'), at), deps({ toolRules: rules }))).toMatchObject({ allow: false, status: 400 });
    expect((await decideMcpRequest(post(Buffer.alloc(0), { path: '/c/c1/sse', method: 'GET' }), deps({ toolRules: rules }))).allow).toBe(true);
  });

  it('never reads the body of a connector with no policy', async () => {
    const body = vi.fn(async () => rpc('send_message'));
    expect((await decideMcpRequest(post(Buffer.alloc(0), { body }), deps({ toolRules: async () => [] }))).allow).toBe(true);
    expect((await decideMcpRequest(post(Buffer.alloc(0), { body }), deps())).allow).toBe(true);
    expect(body).not.toHaveBeenCalled();
  });
});

describe('decideMcpRequest audit', () => {
  const call = (name: string) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { secret: 'never-logged' } } }));
  const post = (body: Buffer) => ({ path: '/c/c1/mcp', authorization: AUTH, method: 'POST', body: async () => body });
  const run = async (req: ReturnType<typeof post>, over: Partial<McpAuthzDeps> = {}) => {
    const audit = vi.fn();
    const d = await decideMcpRequest(req, deps({ audit, ...over }));
    await d.settle?.({ allow: d.allow });
    return { d, lines: audit.mock.calls.map(c => c[0]) };
  };

  it('records an allowed tools/call without its arguments, on a connector with no tool policy', async () => {
    const { d, lines } = await run(post(call('get_file')));
    expect(d.allow).toBe(true);
    expect(lines).toEqual([{
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), box_id: 'i1', owner: 'u1', chat_id: null, turn_id: null, permission_mode: null, turn_source: 'none',
      connector_id: 'c1', server_host: 'mcp.figma.example', tool: 'get_file', decision: 'allow', reason: 'allowed',
    }]);
    expect(JSON.stringify(lines)).not.toContain('never-logged');
  });

  it('records a call the tool policy refuses, with the decision and its reason', async () => {
    const { d, lines } = await run(post(call('send_message')), { toolRules: async () => [{ allow: ['get_*'] }] });
    expect(d).toMatchObject({ allow: false, status: 400 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ tool: 'send_message', decision: 'refuse', reason: 'tool-policy' });
  });

  it('records each call of a batch, and reads the body once for the policy and the audit', async () => {
    const body = Buffer.from(JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'b' } },
    ]));
    const read = vi.fn(async () => body);
    const { lines } = await run({ ...post(body), body: read }, { toolRules: async () => [{ deny: ['zzz'] }] });
    expect(lines.map(l => l.tool)).toEqual(['a', 'b']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('records a call refused before the policy runs, such as an upstream off the allowlist', async () => {
    const { lines } = await run(post(call('get_file')), { upstreamRefusal: async () => 'not on the allowlist' });
    expect(lines).toEqual([expect.objectContaining({ tool: 'get_file', decision: 'refuse', reason: 'upstream-refused' })]);
  });

  it('records no line for requests that are not a tools/call, or have no box or connector', async () => {
    const list = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    expect((await run(post(list))).lines).toEqual([]);
    expect((await run({ path: '/c/c1/mcp', authorization: AUTH, method: 'GET' } as ReturnType<typeof post>)).lines).toEqual([]);
    expect((await run({ ...post(call('x')), authorization: 'Bearer nope' })).lines).toEqual([]);
    expect((await run({ ...post(call('x')), path: '/c/c2/mcp' })).lines).toEqual([]);
  });

  it('records a null tool for a body it cannot read, and for one over the size limit', async () => {
    const bad = await run(post(Buffer.from('not json')));
    expect(bad.d.allow).toBe(true);
    expect(bad.lines).toEqual([expect.objectContaining({ tool: null, decision: 'allow', reason: 'allowed:body-unreadable' })]);
    const big = await run({ ...post(Buffer.alloc(0)), body: async () => { throw new CheckBodyTooLargeError(10); } });
    expect(big.lines).toEqual([expect.objectContaining({ tool: null, decision: 'allow', reason: 'allowed:body-too-large' })]);
  });

  it('names the one turn running on the box, from the orchestrator\'s records, as inferred', async () => {
    const runningTurns = vi.fn(() => [{ chatKey: 'p1--w1', turnId: 'abc-1', permissionMode: 'dontAsk', startedAt: 1 }]);
    const { lines } = await run(post(call('get_file')), { runningTurns });
    expect(runningTurns).toHaveBeenCalledWith('i1');
    expect(lines[0]).toMatchObject({ chat_id: 'p1--w1', turn_id: 'abc-1', permission_mode: 'dontAsk', turn_source: 'inferred' });
  });

  it('names every running turn, as parallel arrays, when there are several', async () => {
    const runningTurns = () => [
      { chatKey: 'p1--w1', turnId: 'abc-1', permissionMode: 'dontAsk', startedAt: 1 },
      { chatKey: 'p2--w2', turnId: 'abc-2', permissionMode: null, startedAt: 2 },
    ];
    const { lines } = await run(post(call('get_file')), { runningTurns });
    expect(lines[0]).toMatchObject({ chat_id: ['p1--w1', 'p2--w2'], turn_id: ['abc-1', 'abc-2'], permission_mode: ['dontAsk', null], turn_source: 'inferred-ambiguous' });
  });

  it('says none when no turn is running on the box, and ignores anything the request carries', async () => {
    const req = { ...post(call('get_file')), headers: { 'x-termag-chat': 'forged' } };
    const { lines } = await run(req, { runningTurns: () => [] });
    expect(lines[0]).toMatchObject({ chat_id: null, turn_id: null, permission_mode: null, turn_source: 'none' });
  });

  it('never fails the request when the audit throws', async () => {
    const d = await decideMcpRequest(post(call('x')), deps({ audit: () => { throw new Error('boom'); } }));
    expect(d.allow).toBe(true);
    await expect(d.settle?.({ allow: true })).resolves.toBeUndefined();
  });

  it('writes nothing until the outcome is settled, and records a source-binding refusal as one', async () => {
    const audit = vi.fn();
    const d = await decideMcpRequest(post(call('get_file')), deps({ audit }));
    expect(d.allow).toBe(true);
    expect(audit).not.toHaveBeenCalled();
    await d.settle?.({ allow: false, code: 'source-binding-mismatch' });
    expect(audit.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ tool: 'get_file', decision: 'refuse', reason: 'source-binding-mismatch' })]);
  });

  it('gives refusals a stable reason code, never the text of an upstream error', async () => {
    const leak = 'invalid_grant: refresh_token=rt-SECRET-123 client_secret=cs-SECRET-456';
    const oauth = { ...FIGMA, authType: 'oauth' };
    const failing = (err: Error) => ({ connector: async () => oauth, accessToken: async () => { throw err; } });
    const a = await run(post(call('get_file')), failing(new Error(leak)));
    const b = await run(post(call('get_file')), failing(new McpNeedsLinkError(leak)));
    expect(a.lines[0]).toMatchObject({ decision: 'refuse', reason: 'token-error' });
    expect(b.lines[0]).toMatchObject({ decision: 'refuse', reason: 'needs-link' });
    expect(JSON.stringify([a.lines, b.lines])).not.toContain('SECRET');
    const policy = await run(post(call('send_message')), { toolRules: async () => [{ allow: ['get_*'] }] });
    expect(policy.lines[0]).toMatchObject({ reason: 'tool-policy' });
    expect((await run(post(call('x')), { upstreamRefusal: async () => 'not on the allowlist' })).lines[0]).toMatchObject({ reason: 'upstream-refused' });
  });

  it('records unreadable and oversize bodies with a code', async () => {
    expect((await run(post(Buffer.from('not json')))).lines[0]).toMatchObject({ tool: null, reason: 'allowed:body-unreadable' });
    const big = await run({ ...post(Buffer.alloc(0)), body: async () => { throw new CheckBodyTooLargeError(10); } });
    expect(big.lines[0]).toMatchObject({ tool: null, reason: 'allowed:body-too-large' });
  });

  it('does not parse the body again for a restricted connector whose policy already read it', async () => {
    const parse = vi.spyOn(JSON, 'parse');
    const rules = async () => [{ allow: ['get_*'] }];
    const count = async (audit?: () => void) => {
      parse.mockClear();
      const d = await decideMcpRequest(post(call('get_file')), deps({ toolRules: rules, ...(audit ? { audit } : {}) }));
      await d.settle?.({ allow: true });
      return parse.mock.calls.length;
    };
    const without = await count();
    const withAudit = await count(() => undefined);
    parse.mockRestore();
    expect(withAudit).toBe(without);
  });

  it('has the body in hand before it answers, so a connection that closes after the reply loses no record', async () => {
    let replied = false;
    const body = call('get_file');
    const audit = vi.fn();
    const d = await decideMcpRequest({ ...post(body), body: async () => { if (replied) throw new Error('connection closed'); return body; } }, deps({ audit }));
    replied = true;
    await d.settle?.({ allow: true });
    expect(audit.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ tool: 'get_file', decision: 'allow' })]);
  });

  it('does not read the body of a request that has none to read', async () => {
    const read = vi.fn(async () => Buffer.alloc(0));
    await decideMcpRequest({ path: '/c/c1/mcp', authorization: AUTH, method: 'GET', body: read }, deps({ audit: vi.fn() }));
    expect(read).not.toHaveBeenCalled();
  });

  it('records a restricted connector\'s empty POST, which the policy refuses as unreadable', async () => {
    const { d, lines } = await run(post(Buffer.alloc(0)), { toolRules: async () => [{ allow: ['get_*'] }] });
    expect(d.allow).toBe(false);
    expect(lines).toEqual([expect.objectContaining({ tool: null, decision: 'refuse', reason: 'body-unreadable' })]);
  });

  it('records a null tool when the body cannot be read at all, and none for an empty body that was let through', async () => {
    const broken = await run({ ...post(Buffer.alloc(0)), body: async () => { throw new Error('connection reset'); } });
    expect(broken.lines).toEqual([expect.objectContaining({ tool: null, decision: 'allow', reason: 'allowed:body-unreadable' })]);
    expect((await run(post(Buffer.alloc(0)))).lines).toEqual([]);
  });

  it('records the refusal when the check itself fails on a restricted connector\'s body read, then rethrows', async () => {
    const audit = vi.fn();
    const failing = { ...post(Buffer.alloc(0)), body: async () => { throw new Error('connection reset'); } };
    await expect(decideMcpRequest(failing, deps({ audit, toolRules: async () => [{ allow: ['get_*'] }] }))).rejects.toThrow('connection reset');
    await vi.waitFor(() => expect(audit).toHaveBeenCalled());
    expect(audit.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ tool: null, decision: 'refuse', reason: 'check-error:body-unreadable' })]);
  });

  it('stops waiting for a body that does not arrive, so it cannot hold the answer', async () => {
    vi.useFakeTimers();
    try {
      const pending = decideMcpRequest({ ...post(Buffer.alloc(0)), body: () => new Promise<Buffer>(() => undefined) }, deps({ audit: vi.fn() }));
      await vi.advanceTimersByTimeAsync(2000);
      const d = await pending;
      expect(d).toMatchObject({ allow: true });
      // The settle does not wait for it either.
      const audit = vi.fn();
      const late = decideMcpRequest({ ...post(Buffer.alloc(0)), body: () => new Promise<Buffer>(() => undefined) }, deps({ audit }));
      await vi.advanceTimersByTimeAsync(2000);
      await (await late).settle?.({ allow: true });
      expect(audit.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ tool: null, decision: 'allow', reason: 'allowed:body-unreadable' })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses a body that arrives after the wait but before the settle', async () => {
    vi.useFakeTimers();
    try {
      const audit = vi.fn();
      let arrive: (b: Buffer) => void = () => undefined;
      const late = decideMcpRequest({ ...post(Buffer.alloc(0)), body: () => new Promise<Buffer>(r => { arrive = r; }) }, deps({ audit }));
      await vi.advanceTimersByTimeAsync(2000);
      const d = await late;
      arrive(call('get_file'));
      await vi.advanceTimersByTimeAsync(0);
      await d.settle?.({ allow: true });
      expect(audit.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ tool: 'get_file', decision: 'allow' })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the calls of a readable body when the check fails before it was read, without delaying the failure', async () => {
    const audit = vi.fn();
    const batch = Buffer.from(JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_file' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_files' } },
    ]));
    await expect(decideMcpRequest({ ...post(batch), body: async () => batch }, deps({ audit, upstreamRefusal: async () => { throw new Error('flag store down'); } }))).rejects.toThrow('flag store down');
    await vi.waitFor(() => expect(audit).toHaveBeenCalledTimes(2));
    expect(audit.mock.calls.map(c => c[0])).toEqual([
      expect.objectContaining({ tool: 'get_file', decision: 'refuse', reason: 'check-error' }),
      expect.objectContaining({ tool: 'list_files', decision: 'refuse', reason: 'check-error' }),
    ]);
  });

  it('records a null tool, after the wait, when the check fails and the body never arrives', async () => {
    vi.useFakeTimers();
    try {
      const audit = vi.fn();
      const pending = { ...post(Buffer.alloc(0)), body: () => new Promise<Buffer>(() => undefined) };
      await expect(decideMcpRequest(pending, deps({ audit, upstreamRefusal: async () => { throw new Error('flag store down'); } }))).rejects.toThrow('flag store down');
      expect(audit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500);
      expect(audit.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ tool: null, decision: 'refuse', reason: 'check-error:body-unreadable' })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('attributes a record to the turns running when the decision was made, not when the audit is written', async () => {
    let running = [{ chatKey: 'p--w', turnId: 't-1', permissionMode: 'dontAsk', startedAt: 1 }];
    const audit = vi.fn();
    const d = await decideMcpRequest(post(call('get_file')), deps({ audit, runningTurns: () => running }));
    running = [];
    await d.settle?.({ allow: true });
    expect(audit.mock.calls[0][0]).toMatchObject({ turn_id: 't-1', turn_source: 'inferred' });
  });

  it('attributes a record to the turns running at the decision even when one ends during the body wait', async () => {
    let running = [{ chatKey: 'p--w', turnId: 't-1', permissionMode: 'dontAsk', startedAt: 1 }];
    const audit = vi.fn();
    const body = call('get_file');
    const d = await decideMcpRequest({ ...post(body), body: async () => { running = []; return body; } }, deps({ audit, runningTurns: () => running }));
    await d.settle?.({ allow: true });
    expect(audit.mock.calls[0][0]).toMatchObject({ turn_id: 't-1', turn_source: 'inferred' });
  });
});
