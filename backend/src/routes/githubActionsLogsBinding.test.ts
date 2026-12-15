import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  mode: 'enforce',
  down: false,
  loads: 0,
  boxA: { id: 'box-a', name: 'a', kind: 'ec2', userId: 'alice', ec2InstanceId: 'i-a', region: 'us-east-2', privateIp: '10.0.1.10',
    user: { id: 'alice', displayName: 'Alice', googleEmail: 'alice@example.com', unixUsername: 'alice', defaultAgentProvider: 'claude', earlyAccess: [], earlyAccessOff: [] } },
}));

vi.mock('../db', () => ({
  prisma: { instance: {
    findUnique: async () => { state.loads++; if (state.down) throw new Error('connection refused'); return state.boxA; },
    findFirst: async ({ where }: { where: { privateIp: string } }) => (where.privateIp === '10.0.2.20' ? { id: 'box-b' } : null),
  } },
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), stringVariationForContext: async () => state.mode }));

const { bindLogTicketSource } = await import('./githubActionsLogs');
const { resetSourceBindingForTests } = await import('../services/boxSourceBinding');

// A request nginx handed over: its socket is loopback and X-Termag-Peer-Addr is the peer it accepted.
const viaNginx = (peer: string) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-termag-peer-addr': peer } }) as never;
// nginx's :3042 block: the marker and the last X-Forwarded-For entry; the peer is the ALB node.
const viaBoxAlb = (source: string | null) => ({
  socket: { remoteAddress: '127.0.0.1' },
  headers: { 'x-termag-peer-addr': '10.0.9.9', 'x-termag-box-alb': '1', ...(source ? { 'x-termag-box-source-ip': source } : {}) },
}) as never;
const bind = (req: never) => bindLogTicketSource(req, 'box-a', 'alice');

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetSourceBindingForTests();
  state.mode = 'enforce';
  state.loads = 0;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('an Actions log ticket works only from the box it names (enforce)', () => {
  it("is accepted from its box's own address", async () => {
    expect(await bind(viaNginx('10.0.1.10'))).toEqual({ ok: true });
  });
  it("is refused from another box's address", async () => {
    expect(await bind(viaNginx('10.0.2.20'))).toMatchObject({ ok: false, status: 403, reason: 'mismatch' });
  });
  it("is refused from an address that is no box's (the public ALB through NAT)", async () => {
    expect(await bind(viaNginx('10.0.9.9'))).toMatchObject({ ok: false, status: 403, reason: 'not-via-box-alb' });
  });
  it('passes from this host itself, which names no box, without loading the box', async () => {
    expect(await bind({ socket: { remoteAddress: '127.0.0.1' }, headers: {} } as never)).toEqual({ ok: true });
    expect(state.loads).toBe(0);
  });
});

describe("an Actions log ticket through the boxes' internal ALB (enforce)", () => {
  it('is accepted from its own box, and refused from any other address, a box or not', async () => {
    expect(await bind(viaBoxAlb('10.0.1.10'))).toEqual({ ok: true });
    expect(await bind(viaBoxAlb('10.0.2.20'))).toMatchObject({ ok: false, status: 403, reason: 'mismatch' });
    expect(await bind(viaBoxAlb('10.0.77.7'))).toMatchObject({ ok: false, status: 403, reason: 'mismatch' });
  });
  it('is refused with no source address', async () => {
    expect(await bind(viaBoxAlb(null))).toMatchObject({ ok: false, status: 403, reason: 'no-source' });
  });
});

describe('the box-token-ip-binding flag decides, as for a box token', () => {
  it('allows every one of those under log-only, and logs each with the GH-LOGS site', async () => {
    state.mode = 'log-only';
    expect(await bind(viaNginx('10.0.2.20'))).toEqual({ ok: true });
    expect(await bind(viaNginx('10.0.9.9'))).toEqual({ ok: true });
    expect(await bind(viaBoxAlb('10.0.77.7'))).toEqual({ ok: true });
    expect(await bind(viaBoxAlb(null))).toEqual({ ok: true });
    const lines = warn.mock.calls.map(c => String(c[0]));
    expect(lines).toEqual([
      expect.stringContaining('[BOX-SOURCE] GH-LOGS mismatch instance=box-a user=alice expected=10.0.1.10 actual=10.0.2.20 mode=log-only allowed'),
      expect.stringContaining('[BOX-SOURCE] GH-LOGS not-via-box-alb instance=box-a user=alice peer=10.0.9.9 mode=log-only allowed'),
      expect.stringContaining('[BOX-SOURCE] GH-LOGS mismatch instance=box-a user=alice expected=10.0.1.10 actual=10.0.77.7'),
      expect.stringContaining('[BOX-SOURCE] GH-LOGS no-source instance=box-a'),
    ]);
  });
  it('allows and logs nothing under off', async () => {
    state.mode = 'off';
    expect(await bind(viaNginx('10.0.2.20'))).toEqual({ ok: true });
    expect(await bind(viaNginx('10.0.9.9'))).toEqual({ ok: true });
    expect(await bind(viaBoxAlb(null))).toEqual({ ok: true });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('a failing box lookup for an Actions log ticket follows the flag', () => {
  it('refuses nothing under off or log-only, and refuses lookup-failed under enforce', async () => {
    // The box loaded once, so the flag is read for its real context.
    expect(await bind(viaNginx('10.0.1.10'))).toEqual({ ok: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    state.down = true;
    try {
      vi.setSystemTime(Date.now() + 60_000);
      for (const mode of ['off', 'log-only']) {
        state.mode = mode;
        expect(await bind(viaNginx('10.0.2.20'))).toEqual({ ok: true });
      }
      state.mode = 'enforce';
      expect(await bind(viaNginx('10.0.2.20'))).toMatchObject({ ok: false, status: 403, reason: 'lookup-failed' });
    } finally { state.down = false; vi.useRealTimers(); }
  });

  it('never refuses an external box, whatever the flag says', async () => {
    const saved = state.boxA.kind;
    state.boxA.kind = 'external';
    try {
      expect(await bind(viaNginx('10.0.2.20'))).toEqual({ ok: true });
      vi.useFakeTimers({ toFake: ['Date'] });
      state.down = true;
      vi.setSystemTime(Date.now() + 60_000);
      expect(await bind(viaNginx('10.0.2.20'))).toEqual({ ok: true });
    } finally { state.down = false; state.boxA.kind = saved; vi.useRealTimers(); }
  });
});
