import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  ec2: undefined as string | null | undefined,
  asked: 0,
  contexts: [] as Array<Record<string, any>>,
  down: false,
  mode: 'enforce',
}));

vi.mock('../db', () => ({ prisma: { instance: {
  findUnique: async () => { if (state.down) throw new Error('connection refused'); return state.row; },
  findFirst: async () => null,
} } }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), stringVariationForContext: async (_k: string, ctx: Record<string, any>) => { state.contexts.push(ctx); return state.mode; } }));
// EC2's answer, with refreshPrivateIp's one-ask-a-minute limit: after the first ask it answers undefined.
vi.mock('./boxPrivateIp', () => ({
  refreshPrivateIp: async () => {
    state.asked++;
    if (state.asked > 1) return undefined;
    return state.ec2;
  },
}));

const { bindGatewayAllow, bindDirectRequest, rememberPrivateIp, resetSourceBindingForTests, SOURCE_IP_HEADER } = await import('./boxSourceBinding');

const owner = { id: 'u1', googleEmail: 'a@example.com', displayName: 'A', unixUsername: 'a', defaultAgentProvider: 'claude' };
const allow = { 'x-termag-user': 'u1', 'x-termag-instance': 'box-a' };
const from = (ip: string) => ({ [SOURCE_IP_HEADER]: ip });
const row = (privateIp: string | null) => ({ id: 'box-a', name: 'a', kind: 'ec2', userId: 'u1', ec2InstanceId: 'i-a', region: 'us-east-2', privateIp, user: owner });

beforeEach(() => {
  resetSourceBindingForTests();
  state.asked = 0;
  state.ec2 = undefined;
  state.contexts = [];
  state.down = false;
  state.mode = 'enforce';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('the box row cached for a check follows a refresh that recorded a new address (enforce)', () => {
  it('a box back on a new IP: every check from it inside the cache window passes, and its old address is refused', async () => {
    state.row = row('10.0.1.10');
    state.ec2 = '10.0.3.30';
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', allow, from('10.0.3.30'))).toEqual({ ok: true });
    // The refresh is now throttled (undefined); the cached row must already hold the new address.
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', allow, from('10.0.3.30'))).toEqual({ ok: true });
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', allow, from('10.0.1.10'))).toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it("a box whose row had no address: the first check fills it and the next check from that address passes", async () => {
    state.row = row(null);
    state.ec2 = '10.0.1.10';
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', allow, from('10.0.1.10'))).toEqual({ ok: true });
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', allow, from('10.0.1.10'))).toEqual({ ok: true });
  });
});

describe('the address-to-box cache of the direct path follows a recorded address (enforce)', () => {
  const boxB = { id: 'box-b', name: 'b', kind: 'ec2', userId: 'u2', ec2InstanceId: 'i-b', region: 'us-east-2', privateIp: '10.0.2.20' };
  const fromPeer = (peer: string) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-termag-peer-addr': peer } }) as never;

  it("an address first seen as no box's, then recorded for box A, is box A's at once", async () => {
    // The lookup misses (the row is not written yet) and the miss is cached.
    expect(await bindDirectRequest('STATUS', fromPeer('10.0.3.30'), boxB, owner)).toMatchObject({ ok: false, reason: 'not-via-box-alb' });
    rememberPrivateIp('box-a', '10.0.3.30');
    // Box B's token from box A's new address is a copied token.
    expect(await bindDirectRequest('STATUS', fromPeer('10.0.3.30'), boxB, owner)).toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it("an address a box left no longer names it", async () => {
    // 10.0.1.10 is cached as box A's, then box A moves away.
    state.row = row('10.0.1.10');
    rememberPrivateIp('box-a', '10.0.1.10');
    expect(await bindDirectRequest('STATUS', fromPeer('10.0.1.10'), boxB, owner)).toMatchObject({ ok: false });
    rememberPrivateIp('box-a', '10.0.3.30');
    expect(await bindDirectRequest('STATUS', fromPeer('10.0.1.10'), boxB, owner)).toMatchObject({ ok: false, reason: 'not-via-box-alb' });
  });
});

describe('a failed box lookup reads the flag for the context a successful one would', () => {
  const owned = { 'x-termag-user': 'u1', 'x-termag-instance': 'box-a' };
  const pooled = { 'x-termag-user': 'pool', 'x-termag-instance': 'box-p' };
  const poolRow = { id: 'box-p', name: 'p', kind: 'ec2', userId: null, ec2InstanceId: 'i-p', region: 'us-east-2', privateIp: '10.0.5.50', user: null };

  it("a pool box: the fixed pool context, not a user named 'pool'", async () => {
    state.down = true;
    expect(await bindGatewayAllow('GH-AUTHZ', pooled, from('10.0.5.50'))).toEqual({ ok: false, status: 403, reason: 'lookup-failed', message: expect.any(String), audit: expect.any(String) });
    expect(state.contexts).toEqual([{ kind: 'box', key: 'termag-warm-pool', name: 'warm pool', instanceKind: 'ec2' }]);
  });

  it("a pool box that loaded before: the same pool context on the failure as on the success", async () => {
    state.row = poolRow;
    await bindGatewayAllow('GH-AUTHZ', pooled, from('10.0.5.50'));
    const ok = state.contexts[0];
    state.contexts = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      state.down = true;
      await bindGatewayAllow('GH-AUTHZ', pooled, from('10.0.5.50'));
      expect(state.contexts).toEqual([ok]);
    } finally { vi.useRealTimers(); }
  });

  it("an owned box that loaded before: the owner's real context on the failure, so a rule on the owner still matches", async () => {
    state.row = row('10.0.1.10');
    await bindGatewayAllow('CLAUDE-AUTHZ', owned, from('10.0.1.10'));
    const ok = state.contexts[0];
    expect(ok.user).toBe('u1');
    state.contexts = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      state.down = true;
      expect(await bindGatewayAllow('CLAUDE-AUTHZ', owned, from('10.0.3.30'))).toMatchObject({ ok: false, reason: 'lookup-failed' });
      expect(state.contexts).toEqual([ok]);
    } finally { vi.useRealTimers(); }
  });

  it('an owned box never loaded: the flag is not read for a made-up user; the fallback (log-only) applies, whatever the flag says', async () => {
    state.down = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await bindGatewayAllow('CLAUDE-AUTHZ', owned, from('10.0.3.30'))).toEqual({ ok: true });
    expect(state.contexts).toEqual([]);
  });

  it('an external box that loaded before is never refused when a later lookup fails: it is not checked at all', async () => {
    state.row = { ...row(null), kind: 'external' };
    expect(await bindGatewayAllow('GH-AUTHZ', owned, from('203.0.113.9'))).toEqual({ ok: true });
    state.contexts = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      state.down = true;
      expect(await bindGatewayAllow('GH-AUTHZ', owned, from('203.0.113.9'))).toEqual({ ok: true });
      expect(state.contexts).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});
