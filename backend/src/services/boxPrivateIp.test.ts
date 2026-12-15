import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./boxProvisioner', () => ({ getBoxConfig: () => null }));
vi.mock('./ec2Box', () => ({ ec2For: () => { throw new Error('no EC2 in tests'); } }));

const { primaryPrivateIp, refreshPrivateIp, resetPrivateIpRefreshForTests, REFRESH_EVERY_MS } = await import('./boxPrivateIp');

const box = { id: 'box-a', kind: 'ec2', ec2InstanceId: 'i-a', region: 'us-east-2' };

function deps(ip: string | null) {
  let t = 0;
  const recorded: Array<[string, string | null]> = [];
  let asks = 0;
  return {
    recorded, asks: () => asks, advance: (ms: number) => { t += ms; },
    d: { describe: async () => { asks++; return ip; }, record: async (id: string, v: string | null) => { recorded.push([id, v]); return true; }, now: () => t },
  };
}

beforeEach(() => resetPrivateIpRefreshForTests());

describe('primaryPrivateIp', () => {
  it("is the instance's primary private IPv4, or null", () => {
    expect(primaryPrivateIp({ PrivateIpAddress: '10.0.1.10' })).toBe('10.0.1.10');
    expect(primaryPrivateIp({ PrivateIpAddress: '' })).toBeNull();
    expect(primaryPrivateIp({ PrivateIpAddress: 'ip-10-0-1-10.ec2.internal' })).toBeNull();
    expect(primaryPrivateIp(undefined)).toBeNull();
  });
});

describe('refreshPrivateIp', () => {
  it("asks EC2 and records a restarted box's new address", async () => {
    const x = deps('10.0.3.30');
    expect(await refreshPrivateIp(box, x.d)).toBe('10.0.3.30');
    expect(x.recorded).toEqual([['box-a', '10.0.3.30']]);
  });

  it('asks at most once a minute per box, so a copied token cannot make a DescribeInstances per request', async () => {
    const x = deps('10.0.1.10');
    await refreshPrivateIp(box, x.d);
    expect(await refreshPrivateIp(box, x.d)).toBeUndefined();
    expect(x.asks()).toBe(1);
    x.advance(REFRESH_EVERY_MS);
    expect(await refreshPrivateIp(box, x.d)).toBe('10.0.1.10');
    expect(x.asks()).toBe(2);
  });

  it('never asks for an external box or one with no instance yet', async () => {
    const x = deps('10.0.1.10');
    expect(await refreshPrivateIp({ ...box, kind: 'external' }, x.d)).toBeUndefined();
    expect(await refreshPrivateIp({ ...box, ec2InstanceId: null }, x.d)).toBeUndefined();
    expect(x.asks()).toBe(0);
  });

  it('an EC2 failure is no answer, not a missing address', async () => {
    const d = { describe: async () => { throw new Error('Rate exceeded'); }, record: async () => true, now: () => 0 };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await refreshPrivateIp(box, d)).toBeUndefined();
  });
});
