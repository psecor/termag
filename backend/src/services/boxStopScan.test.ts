import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connected = vi.hoisted(() => ({ agents: [] as Array<{ userId: string; unixUsername: string; instanceId: string | null }> }));
vi.mock('./agentRegistry', () => ({ getConnectedAgents: () => connected.agents }));
const scan = vi.hoisted(() => ({ run: vi.fn(async (_userId: string) => {}) }));
vi.mock('./tokenUsageSampler', () => ({ runUserScan: scan.run }));
// The flag read: on, off, or one that never answers (flag stalled).
const flag = vi.hoisted(() => ({ on: true as boolean | 'hang', resolveLate: null as ((v: boolean) => void) | null }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()),
  boolVariationForContext: () => (flag.on === 'hang' ? new Promise<boolean>(r => { flag.resolveLate = r; }) : Promise.resolve(flag.on)),
}));

const { preStopScan, scansBeforeStop } = await import('./boxStopScan');
const box = { id: 'inst_1', name: 'box-1', userId: 'u1', kind: 'ec2' };
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  connected.agents = [{ userId: 'u1', unixUsername: 'zane', instanceId: 'inst_1' }];
  scan.run.mockReset();
  scan.run.mockImplementation(async () => {});
  flag.on = true;
  flag.resolveLate = null;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe('preStopScan', () => {
  it("runs the sampler once for the box's owner and says it scanned", async () => {
    await expect(preStopScan(box)).resolves.toBe('scanned');
    expect(scan.run.mock.calls).toEqual([['u1']]);
  });

  it('off, nothing is scanned', async () => {
    flag.on = false;
    await expect(preStopScan(box)).resolves.toBe('off');
    expect(scan.run).not.toHaveBeenCalled();
  });

  it('a scan that fails is logged and the stop goes on', async () => {
    scan.run.mockRejectedValueOnce(new Error('Agent not connected'));
    await expect(preStopScan(box)).resolves.toBe('failed');
    expect(warn.mock.calls.flat().join(' ')).toMatch(/box-1: pre-stop scan failed \(Agent not connected\); stopping anyway/);
  });

  it('a scan that never answers times out on the one deadline', async () => {
    scan.run.mockImplementation(() => new Promise<void>(() => {}));
    await expect(preStopScan(box, 5)).resolves.toBe('timeout');
    expect(warn.mock.calls.flat().join(' ')).toMatch(/box-1: pre-stop scan timed out/);
  });

  it('a flag read that hangs is under the same deadline, and answering late starts no scan (Devin on #2590)', async () => {
    flag.on = 'hang';
    await expect(preStopScan(box, 5)).resolves.toBe('timeout');
    flag.resolveLate!(true);
    await new Promise(r => setTimeout(r, 5));
    expect(scan.run).not.toHaveBeenCalled();
  });

  it('is null at once, with no flag read, for a box with no owner, a disconnected box, and a box connected as someone else', () => {
    expect(preStopScan({ ...box, userId: null })).toBeNull();
    connected.agents = [];
    expect(preStopScan(box)).toBeNull();
    connected.agents = [{ userId: 'u2', unixUsername: 'yara', instanceId: 'inst_1' }];
    expect(scansBeforeStop(box)).toBe(false);
    expect(preStopScan(box)).toBeNull();
    expect(flag.resolveLate).toBeNull();
    expect(scan.run).not.toHaveBeenCalled();
  });
});
