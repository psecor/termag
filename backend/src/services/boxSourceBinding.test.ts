import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), stringVariationForContext: async (_k: string, _c: unknown, fallback: string) => fallback }));

const {
  bindTokenToSource, bindGatewayAllow, bindDirectToken, bindDirectRequest, bindStrictBoxRequest, viaBoxAlb, normalizeIp, parseSourceBindingMode,
  resetSourceBindingForTests, SOURCE_IP_HEADER, LOG_EVERY_MS,
} = await import('./boxSourceBinding');
type BindingBox = import('./boxSourceBinding').BindingBox;
type SourceBindingMode = import('./boxSourceBinding').SourceBindingMode;

const TOKEN = 'tmag_copied_token_sentinel_0123456789'; // gitleaks:allow (test sentinel)

const owner = { id: 'u1', googleEmail: 'a@example.com', displayName: 'A', unixUsername: 'a', defaultAgentProvider: 'claude' };
const boxA = (privateIp: string | null = '10.0.1.10'): BindingBox => ({
  id: 'box-a', name: 'a-box', kind: 'ec2', userId: 'u1', ec2InstanceId: 'i-aaa', region: 'us-east-2', privateIp, user: owner,
});

function deps(mode: SourceBindingMode, ec2Has: string | null | undefined = undefined) {
  let t = 1_000_000;
  const lines: string[] = [];
  const refreshes: string[] = [];
  return {
    lines, refreshes,
    advance: (ms: number) => { t += ms; },
    d: {
      mode: async () => mode,
      refresh: async (b: BindingBox) => { refreshes.push(b.id); return ec2Has; },
      log: (l: string) => { lines.push(l); },
      now: () => t,
      boxAt: async (ip: string) => (ip === '10.0.2.20' ? { id: 'box-b' } : ip === '10.0.1.10' ? { id: 'box-a' } : null),
    },
  };
}

beforeEach(() => resetSourceBindingForTests());

describe('bindTokenToSource', () => {
  it('accepts the token from its own box, without asking EC2 or logging', async () => {
    const x = deps('enforce');
    expect(await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA(), source: '10.0.1.10' }, x.d)).toEqual({ ok: true });
    expect(x.refreshes).toEqual([]);
    expect(x.lines).toEqual([]);
  });

  it('enforce refuses a copied token from another box with a readable 403, and logs the box and both addresses', async () => {
    const x = deps('enforce', '10.0.1.10');
    const r = await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d);
    expect(r).toMatchObject({ ok: false, status: 403, reason: 'mismatch' });
    if (r.ok) throw new Error('unreachable');
    expect(r.message).toBe('This box token works only from its own box, and this request came from another address (10.0.2.20). Use the token of the box you are on.');
    expect(r.message).not.toContain('10.0.1.10');
    expect(x.lines).toEqual(['[BOX-SOURCE] CLAUDE-AUTHZ mismatch instance=box-a user=u1 expected=10.0.1.10 actual=10.0.2.20 mode=enforce refused']);
  });

  it('log-only lets the same request through and logs it as allowed', async () => {
    const x = deps('log-only', '10.0.1.10');
    expect(await bindTokenToSource({ site: 'GH-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d)).toEqual({ ok: true });
    expect(x.lines).toEqual(['[BOX-SOURCE] GH-AUTHZ mismatch instance=box-a user=u1 expected=10.0.1.10 actual=10.0.2.20 mode=log-only allowed (log-only)']);
  });

  it('off compares nothing', async () => {
    const x = deps('off');
    expect(await bindTokenToSource({ site: 'GH-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d)).toEqual({ ok: true });
    expect(x.refreshes).toEqual([]);
    expect(x.lines).toEqual([]);
  });

  it('a request with no source address is refused under enforce and logged under log-only', async () => {
    const e = deps('enforce', '10.0.1.10');
    expect(await bindTokenToSource({ site: 'MCP-AUTHZ', box: boxA(), source: null }, e.d)).toMatchObject({ ok: false, status: 403, reason: 'no-source' });
    expect(e.lines[0]).toBe('[BOX-SOURCE] MCP-AUTHZ no-source instance=box-a user=u1 expected=10.0.1.10 actual=none mode=enforce refused');
    expect(e.refreshes).toEqual([]);
    resetSourceBindingForTests();
    const l = deps('log-only', '10.0.1.10');
    expect(await bindTokenToSource({ site: 'MCP-AUTHZ', box: boxA(), source: 'not-an-ip' }, l.d)).toEqual({ ok: true });
    expect(l.lines[0]).toContain('no-source');
  });

  it('a box with no recorded address asks EC2; still none is no-recorded-ip', async () => {
    const x = deps('enforce', null);
    const r = await bindTokenToSource({ site: 'FIREWORKS-AUTHZ', box: boxA(null), source: '10.0.1.10' }, x.d);
    expect(r).toMatchObject({ ok: false, reason: 'no-recorded-ip' });
    expect(x.refreshes).toEqual(['box-a']);
    expect(x.lines[0]).toBe('[BOX-SOURCE] FIREWORKS-AUTHZ no-recorded-ip instance=box-a user=u1 expected=none actual=10.0.1.10 mode=enforce refused');
  });

  it('a box EC2 has since moved (restarted with a new address) is accepted from the new one once EC2 says so', async () => {
    const x = deps('enforce', '10.0.3.30');
    expect(await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA('10.0.1.10'), source: '10.0.3.30' }, x.d)).toEqual({ ok: true });
    expect(x.refreshes).toEqual(['box-a']);
    expect(x.lines).toEqual([]);
    // ... and its old address is then another host's.
    expect(await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA('10.0.1.10'), source: '10.0.1.10' }, x.d)).toEqual({ ok: true });
  });

  it('an EC2 answer that is not there (throttled or failed) keeps the recorded address', async () => {
    const x = deps('enforce', undefined);
    expect(await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d)).toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it('never checks an external box (no address on record by design)', async () => {
    const x = deps('enforce');
    expect(await bindTokenToSource({ site: 'GH-AUTHZ', box: { ...boxA(null), kind: 'external' }, source: '203.0.113.9' }, x.d)).toEqual({ ok: true });
  });

  it('logs a repeated mismatch once a minute, with how many it stood for', async () => {
    const x = deps('log-only', '10.0.1.10');
    for (let i = 0; i < 5; i++) await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d);
    expect(x.lines).toHaveLength(1);
    x.advance(LOG_EVERY_MS);
    await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d);
    expect(x.lines).toHaveLength(2);
    expect(x.lines[1]).toMatch(/\(and 4 more since the last line\)$/);
  });
});

describe('bindGatewayAllow', () => {
  const load = async (id: string) => (id === 'box-a' ? boxA() : null);
  const allow = { 'x-termag-user': 'u1', 'x-termag-instance': 'box-a' };

  it('reads where Envoy saw the request come from, and only that', async () => {
    const x = deps('enforce', '10.0.1.10');
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', allow, { [SOURCE_IP_HEADER]: '10.0.1.10' }, x.d, load)).toEqual({ ok: true });
  });

  it('a box naming its owner box in X-Forwarded-For changes nothing: the check never reads it', async () => {
    const x = deps('enforce', '10.0.1.10');
    const r = await bindGatewayAllow('CLAUDE-AUTHZ', allow, {
      [SOURCE_IP_HEADER]: '10.0.2.20', 'x-forwarded-for': '10.0.1.10', 'x-envoy-external-address': '10.0.1.10',
    }, x.d, load);
    expect(r).toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it("does not check a user agent's token or a box it cannot find", async () => {
    const x = deps('enforce');
    expect(await bindGatewayAllow('GH-AUTHZ', { 'x-termag-instance': '-' }, {}, x.d, load)).toEqual({ ok: true });
    expect(await bindGatewayAllow('GH-AUTHZ', { 'x-termag-instance': 'gone' }, {}, x.d, load)).toEqual({ ok: true });
  });

  it('never logs the token', async () => {
    const x = deps('enforce', '10.0.1.10');
    await bindGatewayAllow('CLAUDE-AUTHZ', allow, { [SOURCE_IP_HEADER]: '10.0.2.20', authorization: `Bearer ${TOKEN}` }, x.d, load);
    expect(x.lines.join('\n')).not.toContain(TOKEN);
  });
});

describe('bindGatewayAllow when the box lookup fails', () => {
  // A pool allow names its context without a row: the flag decides in every mode.
  const pooled = { 'x-termag-user': 'pool', 'x-termag-instance': 'box-p' };
  const down = async (): Promise<never> => { throw new Error('connection refused'); };

  it('off is a kill switch: the decided allow stands and nothing is logged', async () => {
    const x = deps('off');
    expect(await bindGatewayAllow('GH-AUTHZ', pooled, {}, x.d, down)).toEqual({ ok: true });
    expect(x.lines).toEqual([]);
  });

  it('log-only lets the allow stand and logs the failure', async () => {
    const x = deps('log-only');
    expect(await bindGatewayAllow('GH-AUTHZ', pooled, {}, x.d, down)).toEqual({ ok: true });
    expect(x.lines).toEqual(['[BOX-SOURCE] GH-AUTHZ lookup-failed instance=box-p user=- error=connection refused mode=log-only allowed (log-only)']);
  });

  it('enforce refuses with lookup-failed', async () => {
    const x = deps('enforce');
    expect(await bindGatewayAllow('GH-AUTHZ', pooled, {}, x.d, down)).toMatchObject({ ok: false, status: 403, reason: 'lookup-failed' });
    expect(x.lines[0]).toContain('mode=enforce refused');
  });

  it("an owner's box never loaded takes the fallback (log-only) without reading the flag", async () => {
    const x = deps('enforce');
    const mode = vi.spyOn(x.d, 'mode');
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', { 'x-termag-user': 'u1', 'x-termag-instance': 'box-a' }, {}, x.d, down)).toEqual({ ok: true });
    expect(mode).not.toHaveBeenCalled();
    expect(x.lines[0]).toContain('lookup-failed instance=box-a user=u1');
    expect(x.lines[0]).toContain('mode=log-only allowed (log-only)');
  });
});

describe('bindDirectToken (requests straight to the orchestrator)', () => {
  it("accepts the token from its own box's address and from this host", async () => {
    const x = deps('enforce', '10.0.1.10');
    expect(await bindDirectToken('AGENT-WS', boxA(), '10.0.1.10', x.d)).toEqual({ ok: true });
    expect(await bindDirectToken('AGENT-WS', boxA(), '127.0.0.1', x.d)).toEqual({ ok: true });
  });

  it("refuses it from another box's address", async () => {
    const x = deps('enforce', '10.0.1.10');
    expect(await bindDirectToken('AGENT-WS', boxA(), '10.0.2.20', x.d)).toMatchObject({ ok: false, reason: 'mismatch' });
    expect(x.lines[0]).toContain('AGENT-WS mismatch instance=box-a user=u1 expected=10.0.1.10 actual=10.0.2.20');
  });

  it('a peer that is no box (an ALB node, the NAT path) is a box token on the public path: refused under enforce', async () => {
    const x = deps('enforce', '10.0.1.10');
    const r = await bindDirectToken('AGENT-ROUTES', boxA(), '10.0.9.9', x.d);
    expect(r).toMatchObject({ ok: false, status: 403, reason: 'not-via-box-alb' });
    expect(x.lines).toEqual(['[BOX-SOURCE] AGENT-ROUTES not-via-box-alb instance=box-a user=u1 peer=10.0.9.9 mode=enforce refused']);
    expect(x.refreshes).toEqual([]);
  });

  it('is logged and allowed under log-only (how the rollout sees the NAT path), and ignored when off', async () => {
    const l = deps('log-only');
    expect(await bindDirectToken('AGENT-ROUTES', boxA(), '10.0.9.9', l.d)).toEqual({ ok: true });
    expect(l.lines).toEqual(['[BOX-SOURCE] AGENT-ROUTES not-via-box-alb instance=box-a user=u1 peer=10.0.9.9 mode=log-only allowed (log-only)']);
    const o = deps('off');
    expect(await bindDirectToken('AGENT-ROUTES', boxA(), '10.0.9.9', o.d)).toEqual({ ok: true });
    expect(o.lines).toEqual([]);
  });

  it('this host (loopback) and an external box are not on the public path', async () => {
    const x = deps('enforce');
    expect(await bindDirectToken('AGENT-ROUTES', boxA(), '127.0.0.1', x.d)).toEqual({ ok: true });
    expect(await bindDirectToken('AGENT-ROUTES', { ...boxA(null), kind: 'external' } as never, '10.0.9.9', x.d)).toEqual({ ok: true });
    expect(x.lines).toEqual([]);
  });

  it('reads the peer nginx saw, never X-Forwarded-For, and ignores a peer header from anything but nginx', async () => {
    const x = deps('enforce', '10.0.1.10');
    // Box B through nginx, naming box A in X-Forwarded-For.
    const viaNginx = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-termag-peer-addr': '10.0.2.20', 'x-forwarded-for': '10.0.1.10' } };
    expect(await bindDirectRequest('STATUS', viaNginx as never, boxA(), owner, x.d)).toMatchObject({ ok: false, reason: 'mismatch' });
    // Box B straight to the backend port, claiming box A's address as its peer.
    const direct = { socket: { remoteAddress: '10.0.2.20' }, headers: { 'x-termag-peer-addr': '10.0.1.10' } };
    expect(await bindDirectRequest('STATUS', direct as never, boxA(), owner, x.d)).toMatchObject({ ok: false, reason: 'mismatch' });
  });
});

describe("bindDirectRequest through the boxes' internal ALB", () => {
  // What nginx's :3042 block hands the backend: a loopback peer, the marker and the last X-Forwarded-For entry.
  const viaAlb = (source: string | null, extra: Record<string, string> = {}) => ({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-termag-peer-addr': '10.0.9.9', 'x-termag-box-alb': '1', ...(source ? { 'x-termag-box-source-ip': source } : {}), ...extra },
  }) as never;

  it.each(['off', 'log-only'] as const)('requires an attested source for inference when rollout mode is %s', async mode => {
    const { d } = deps(mode);
    expect(await bindStrictBoxRequest('VERCEL-GATEWAY', viaAlb('10.0.1.10'), boxA(), d)).toEqual({ ok: true });
    expect(await bindStrictBoxRequest('VERCEL-GATEWAY', viaAlb('10.0.2.20'), boxA(), d)).toMatchObject({ ok: false, reason: 'mismatch' });
    expect(await bindStrictBoxRequest('VERCEL-GATEWAY', viaAlb(null), boxA(), d)).toMatchObject({ ok: false, reason: 'no-source' });
    const loopback = { socket: { remoteAddress: '127.0.0.1' }, headers: {} } as never;
    expect(await bindStrictBoxRequest('VERCEL-GATEWAY', loopback, boxA(), d)).toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it("accepts the token from its own box's address", async () => {
    const x = deps('enforce');
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('10.0.1.10'), boxA(), owner, x.d)).toEqual({ ok: true });
    expect(x.lines).toEqual([]);
  });

  it('refuses a copied token under enforce, even from an address that is no box (the check is not skipped as it is for a NAT peer)', async () => {
    const x = deps('enforce', '10.0.1.10');
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('10.0.2.20'), boxA(), owner, x.d)).toMatchObject({ ok: false, status: 403, reason: 'mismatch' });
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('10.0.77.7'), boxA(), owner, x.d)).toMatchObject({ ok: false, reason: 'mismatch' });
    expect(x.lines[0]).toBe('[BOX-SOURCE] AGENT-ROUTES mismatch instance=box-a user=u1 expected=10.0.1.10 actual=10.0.2.20 mode=enforce refused');
  });

  it('logs it and goes on under log-only', async () => {
    const x = deps('log-only', '10.0.1.10');
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('10.0.2.20'), boxA(), owner, x.d)).toEqual({ ok: true });
    expect(x.lines).toEqual(['[BOX-SOURCE] AGENT-ROUTES mismatch instance=box-a user=u1 expected=10.0.1.10 actual=10.0.2.20 mode=log-only allowed (log-only)']);
  });

  it('a request with no source address is no-source: refused under enforce, logged under log-only', async () => {
    const e = deps('enforce');
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb(null), boxA(), owner, e.d)).toMatchObject({ ok: false, reason: 'no-source' });
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('not-an-ip'), boxA(), owner, e.d)).toMatchObject({ ok: false, reason: 'no-source' });
    resetSourceBindingForTests();
    const l = deps('log-only');
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb(null), boxA(), owner, l.d)).toEqual({ ok: true });
    expect(l.lines[0]).toContain('no-source');
    expect(l.lines[0]).toContain('mode=log-only allowed (log-only)');
  });

  it("accepts a restarted box on a new address once EC2 says so, as a gateway check does", async () => {
    const x = deps('enforce', '10.0.3.30');
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('10.0.3.30'), boxA(), owner, x.d)).toEqual({ ok: true });
    expect(x.refreshes).toEqual(['box-a']);
  });

  it('off compares nothing', async () => {
    const x = deps('off');
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('10.0.2.20'), boxA(), owner, x.d)).toEqual({ ok: true });
    expect(x.lines).toEqual([]);
  });

  it('believes the marker only from a loopback socket: a box straight to the backend port gets the direct-path rules', async () => {
    const x = deps('enforce', '10.0.1.10');
    const straight = { socket: { remoteAddress: '10.0.2.20' }, headers: { 'x-termag-box-alb': '1', 'x-termag-box-source-ip': '10.0.1.10' } } as never;
    expect(viaBoxAlb(straight)).toBe(false);
    // Its own peer (box B's address) is what is checked, and it names another box's token.
    expect(await bindDirectRequest('AGENT-ROUTES', straight, boxA(), owner, x.d)).toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it('a request without the marker is not read for a box-ALB source, whatever else it carries', () => {
    expect(viaBoxAlb(viaAlb('10.0.1.10', { 'x-termag-box-alb': '' }))).toBe(false);
    expect(viaBoxAlb({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-termag-box-source-ip': '10.0.1.10' } } as never)).toBe(false);
    expect(viaBoxAlb(viaAlb('10.0.1.10'))).toBe(true);
  });

  it('never reads X-Forwarded-For: only the source nginx extracted', async () => {
    const x = deps('enforce', '10.0.1.10');
    const r = viaAlb('10.0.2.20', { 'x-forwarded-for': '10.0.1.10' });
    expect(await bindDirectRequest('AGENT-ROUTES', r, boxA(), owner, x.d)).toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it('an external box is never checked', async () => {
    const x = deps('enforce');
    const ext = { ...boxA(null), kind: 'external' } as never;
    expect(await bindDirectRequest('AGENT-ROUTES', viaAlb('10.0.2.20'), ext, owner, x.d)).toEqual({ ok: true });
  });
});

describe('parsing', () => {
  it('reads the flag as off, log-only or enforce, anything else as log-only', () => {
    expect(parseSourceBindingMode('off')).toBe('off');
    expect(parseSourceBindingMode('enforce')).toBe('enforce');
    expect(parseSourceBindingMode('log-only')).toBe('log-only');
    expect(parseSourceBindingMode('on')).toBe('log-only');
    expect(parseSourceBindingMode(undefined)).toBe('log-only');
  });

  it('takes a plain IP, unwraps IPv4-mapped IPv6, and refuses anything else', () => {
    expect(normalizeIp(' 10.0.1.10 ')).toBe('10.0.1.10');
    expect(normalizeIp('::ffff:10.0.1.10')).toBe('10.0.1.10');
    expect(normalizeIp(['10.0.1.10', '10.0.2.20'])).toBe('10.0.1.10');
    expect(normalizeIp('10.0.1.10, 10.0.2.20')).toBeNull();
    expect(normalizeIp('')).toBeNull();
    expect(normalizeIp(undefined)).toBeNull();
  });
});

describe('a failing address lookup on the direct path', () => {
  const failing = (mode: SourceBindingMode) => {
    const x = deps(mode, '10.0.1.10');
    return { ...x, d: { ...x.d, boxAt: async () => { throw new Error('connection refused'); } } };
  };
  const viaNginx = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-termag-peer-addr': '10.0.2.20' } } as never;

  it('resolves, never rejects: refused under enforce, allowed otherwise, and logged', async () => {
    const e = failing('enforce');
    expect(await bindDirectRequest('STATUS', viaNginx, boxA(), owner, e.d)).toMatchObject({ ok: false, reason: 'lookup-failed' });
    expect(e.lines[0]).toMatch(/^\[BOX-SOURCE\] STATUS lookup-failed instance=box-a user=u1 .*connection refused/);
    resetSourceBindingForTests();
    const l = failing('log-only');
    expect(await bindDirectRequest('STATUS', viaNginx, boxA(), owner, l.d)).toEqual({ ok: true });
    expect(l.lines).toHaveLength(1);
  });
});

describe('the log summary', () => {
  it('reports the repeats of a key that is pruned before it logs again', async () => {
    const x = deps('log-only', '10.0.1.10');
    for (let i = 0; i < 4; i++) await bindTokenToSource({ site: 'CLAUDE-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d);
    expect(x.lines).toHaveLength(1);
    x.advance(LOG_EVERY_MS);
    // A different key logs: the first key's 3 suppressed repeats are reported, not dropped.
    await bindTokenToSource({ site: 'GH-AUTHZ', box: boxA(), source: '10.0.2.20' }, x.d);
    expect(x.lines.some(l => l.includes('CLAUDE-AUTHZ mismatch') && l.includes('(and 3 more'))).toBe(true);
  });
});
