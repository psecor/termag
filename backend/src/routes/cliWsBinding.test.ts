import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CliStore, CliUser } from '../services/cliStore';

const state = vi.hoisted(() => ({
  mode: 'enforce',
  down: false,
  boxA: { id: 'box-a', name: 'a', kind: 'ec2', userId: 'alice', ec2InstanceId: 'i-a', region: 'us-east-2', privateIp: '10.0.1.10',
    user: { id: 'alice', displayName: 'Alice', googleEmail: 'alice@example.com', unixUsername: 'alice', defaultAgentProvider: 'claude', earlyAccess: [], earlyAccessOff: [] } },
}));

vi.mock('../db', () => ({
  prisma: { instance: {
    findUnique: async () => { if (state.down) throw new Error('connection refused'); return state.boxA; },
    findFirst: async ({ where }: { where: { privateIp: string } }) => (where.privateIp === '10.0.2.20' ? { id: 'box-b' } : null),
  } },
}));
vi.mock('../middleware/auth', () => ({ requireAuth: () => {} }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), stringVariationForContext: async () => state.mode }));

const { authenticateCliUpgrade, refusalResponse } = await import('./cliWs');
const { resetSourceBindingForTests } = await import('../services/boxSourceBinding');

const alice: CliUser = { id: 'alice', googleEmail: 'alice@example.com', unixUsername: 'alice', displayName: 'Alice' };
const store = {
  validateAgentToken: async (raw: string) => (raw === 'tmag_box_a' ? { user: alice, instanceId: 'box-a' } : null),
} as unknown as CliStore;
const deps = { store, jwt: Promise.resolve({}) as never, now: () => new Date('2026-10-07T00:00:00Z') };
const url = new URL('/termag/api/cli/v1/ws/terminal', 'http://localhost');
// A request nginx handed over: its socket is loopback and X-Termag-Peer-Addr is the peer it accepted.
const viaNginx = (peer: string) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: 'Bearer tmag_box_a', 'x-termag-peer-addr': peer } }) as never;

beforeEach(() => { resetSourceBindingForTests(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

describe('a box credential on a CLI socket upgrade works only from its own box (enforce)', () => {
  it("is refused with 403 from another box's address", async () => {
    const r = await authenticateCliUpgrade(deps, viaNginx('10.0.2.20'), url);
    expect(r).toMatchObject({ status: 403 });
    expect(refusalResponse(r as never)).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
  });
  it('is accepted from its own box', async () => {
    expect('auth' in await authenticateCliUpgrade(deps, viaNginx('10.0.1.10'), url)).toBe(true);
  });
  it("is refused from an address that is no box's (the public ALB through NAT): a box token belongs on the internal path", async () => {
    expect(await authenticateCliUpgrade(deps, viaNginx('10.0.9.9'), url)).toMatchObject({ status: 403 });
  });
});

describe("a box credential on a CLI socket upgrade through the boxes' internal ALB (enforce)", () => {
  // nginx's :3042 block: the marker and the last X-Forwarded-For entry; the peer is the ALB node.
  const viaBoxAlb = (source: string | null) => ({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { authorization: 'Bearer tmag_box_a', 'x-termag-peer-addr': '10.0.9.9', 'x-termag-box-alb': '1', ...(source ? { 'x-termag-box-source-ip': source } : {}) },
  }) as never;
  it('is accepted from its own box, and refused from any other address, a box or not', async () => {
    expect('auth' in await authenticateCliUpgrade(deps, viaBoxAlb('10.0.1.10'), url)).toBe(true);
    expect(await authenticateCliUpgrade(deps, viaBoxAlb('10.0.2.20'), url)).toMatchObject({ status: 403 });
    expect(await authenticateCliUpgrade(deps, viaBoxAlb('10.0.77.7'), url)).toMatchObject({ status: 403 });
  });
  it('is refused with no source address', async () => {
    expect(await authenticateCliUpgrade(deps, viaBoxAlb(null), url)).toMatchObject({ status: 403 });
  });
});

describe('a failing box lookup on a CLI socket upgrade follows the flag', () => {
  it('refuses nothing under off or log-only, and refuses lookup-failed under enforce', async () => {
    // The box loaded once, so the flag is read for its real context.
    expect('auth' in await authenticateCliUpgrade(deps, viaNginx('10.0.1.10'), url)).toBe(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    state.down = true;
    try {
      vi.setSystemTime(Date.now() + 60_000);
      for (const mode of ['off', 'log-only']) {
        state.mode = mode;
        expect('auth' in await authenticateCliUpgrade(deps, viaNginx('10.0.2.20'), url)).toBe(true);
      }
      state.mode = 'enforce';
      expect(await authenticateCliUpgrade(deps, viaNginx('10.0.2.20'), url)).toMatchObject({ status: 403 });
    } finally { state.down = false; vi.useRealTimers(); state.mode = 'enforce'; }
  });

  it('never refuses an external box, whatever the flag says', async () => {
    const saved = state.boxA.kind;
    state.boxA.kind = 'external';
    try {
      expect('auth' in await authenticateCliUpgrade(deps, viaNginx('10.0.2.20'), url)).toBe(true);
      vi.useFakeTimers({ toFake: ['Date'] });
      state.down = true;
      vi.setSystemTime(Date.now() + 60_000);
      expect('auth' in await authenticateCliUpgrade(deps, viaNginx('10.0.2.20'), url)).toBe(true);
    } finally { state.down = false; state.boxA.kind = saved; vi.useRealTimers(); }
  });
});
