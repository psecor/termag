// Keep in project: a run kept in its automation's project, under automations-rework-enabled.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ld = vi.hoisted(() => ({ on: new Set<string>() }));
const db = vi.hoisted(() => ({
  automation: { findFirst: vi.fn() },
  automationRun: { findFirst: vi.fn(), update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
  instance: { findUnique: vi.fn(async () => ({ id: 'b1', name: 'dev-box', kind: 'ec2' })) },
}));
vi.mock('../db', () => ({ prisma: db }));
vi.mock('../middleware/auth', () => ({ requireAuth: () => {} }));
vi.mock('./workstreams', () => ({ removeWorkstreamFor: vi.fn(async () => ({ status: 200, body: {} })) }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => ld.on.has(key)), jsonVariation: async () => null }));

const { keepRunFor, retireRunFor } = await import('./automations');
const { removeWorkstreamFor } = await import('./workstreams');
const user = { id: 'u1' } as unknown as Express.User;
const automation = (over: Record<string, unknown> = {}) => ({
  id: 'a1', userId: 'u1', projectId: 'p1', userProjectId: 'up1', project: { archived: false, instanceId: 'b1', userId: 'u1', name: 'triage' }, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  ld.on = new Set(['automations-rework-enabled']);
  db.automation.findFirst.mockResolvedValue(automation());
  db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: null });
});

describe('keepRunFor', () => {
  it('keeps a run of an automation with a project, by its id or its workstream’s', async () => {
    expect(await keepRunFor(user, 'a1', 'w1', { kept: true })).toMatchObject({ status: 200, body: { kept: true } });
    expect(db.automationRun.findFirst).toHaveBeenCalledWith({ where: { automationId: 'a1', OR: [{ id: 'w1' }, { workstreamId: 'w1' }] } });
    // Only while no removal has claimed it (runRetire.ts).
    expect(db.automationRun.updateMany).toHaveBeenCalledWith({
      where: { id: 'r1', workstreamId: { not: null }, OR: [{ retiredAt: null }, { retiredAt: { lt: expect.any(Date) } }] }, data: { keptAt: expect.any(Date), retiredAt: null },
    });
  });

  it('refuses a keep once a removal has claimed the run, so it is never confirmed and then lost', async () => {
    db.automationRun.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await keepRunFor(user, 'a1', 'r1', { kept: true })).toMatchObject({ status: 409, body: { code: 'retiring' } });
  });

  it('stops keeping a run of an automation whose project was cleared', async () => {
    db.automation.findFirst.mockResolvedValueOnce(automation({ userProjectId: null }));
    db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: new Date() });
    expect(await keepRunFor(user, 'a1', 'r1', { kept: false })).toMatchObject({ status: 200 });
    expect(db.automationRun.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { keptAt: null } });
  });

  it('stops keeping it', async () => {
    db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: new Date() });
    expect(await keepRunFor(user, 'a1', 'r1', { kept: false })).toMatchObject({ status: 200 });
    expect(db.automationRun.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { keptAt: null } });
  });

  it('refuses one with no project, a run whose worktree is gone, or a bad body', async () => {
    db.automation.findFirst.mockResolvedValueOnce(automation({ userProjectId: null }));
    expect(await keepRunFor(user, 'a1', 'r1', { kept: true })).toMatchObject({ status: 409, body: { code: 'no_project' } });
    db.automationRun.findFirst.mockResolvedValueOnce({ id: 'r1', workstreamId: null, keptAt: null });
    expect(await keepRunFor(user, 'a1', 'r1', { kept: true })).toMatchObject({ status: 409, body: { code: 'retired' } });
    expect(await keepRunFor(user, 'a1', 'r1', {})).toMatchObject({ status: 400 });
    expect(db.automationRun.update).not.toHaveBeenCalled();
    expect(db.automationRun.updateMany).not.toHaveBeenCalled();
  });

  it('is not there with the flag off', async () => {
    ld.on = new Set();
    expect(await keepRunFor(user, 'a1', 'r1', { kept: true })).toMatchObject({ status: 404, body: { code: 'rework_off' } });
    expect(db.automationRun.update).not.toHaveBeenCalled();
  });
});

describe('retireRunFor and kept runs', () => {
  it("refuses a kept run under the rework, from Lab's or the workspace's menu alike", async () => {
    db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: new Date(), state: 'done' });
    expect(await retireRunFor(user, 'a1', 'r1')).toMatchObject({ status: 409, body: { code: 'kept' } });
    expect(removeWorkstreamFor).not.toHaveBeenCalled();
  });

  it('retires a kept run with the rework off, dropping the keep only once the worktree is gone', async () => {
    ld.on = new Set();
    db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: new Date(), state: 'done' });
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce({ status: 409, body: { error: 'dirty' } });
    expect(await retireRunFor(user, 'a1', 'r1')).toMatchObject({ status: 409 });
    const [claim] = db.automationRun.updateMany.mock.calls.map(c => c[0]);
    // The claim leaves the keep alone, so a refused removal leaves the run kept (Bugbot, Devin, #2354).
    expect(claim).toEqual({ where: expect.not.objectContaining({ keptAt: null }), data: { retiredAt: expect.any(Date) } });
    expect(db.automationRun.update).not.toHaveBeenCalled();
    expect(await retireRunFor(user, 'a1', 'r1')).toMatchObject({ status: 200 });
    expect(db.automationRun.updateMany).toHaveBeenLastCalledWith({ where: { id: 'r1', retiredAt: expect.any(Date) }, data: { workstreamId: null, keptAt: null, retireFailures: 0, retireError: null } });
  });

  it("never clears a keep that took the row over after its claim lapsed; it only drops the worktree it removed", async () => {
    db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: null, state: 'done' });
    db.automationRun.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await retireRunFor(user, 'a1', 'r1')).toMatchObject({ status: 200 });
    expect(db.automationRun.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { workstreamId: null, keptAt: null, retireFailures: 0, retireError: null } });
  });

  it('gives the claim back when the removal throws, as the sweep does', async () => {
    db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: null, state: 'done' });
    vi.mocked(removeWorkstreamFor).mockRejectedValueOnce(new Error('agent went away'));
    expect(await retireRunFor(user, 'a1', 'r1')).toMatchObject({ status: 500 });
    const [claim, release] = db.automationRun.updateMany.mock.calls.map(c => c[0]);
    expect(release).toEqual({ where: { id: 'r1', retiredAt: claim.data.retiredAt, workstreamId: { not: null } }, data: { retiredAt: null } });
  });

  it('claims the run before removing it, and gives the claim back when the removal fails', async () => {
    db.automationRun.findFirst.mockResolvedValue({ id: 'r1', workstreamId: 'w1', keptAt: null, state: 'done' });
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce({ status: 502, body: { error: 'box away' } });
    expect(await retireRunFor(user, 'a1', 'r1')).toMatchObject({ status: 502 });
    const [claim, release] = db.automationRun.updateMany.mock.calls.map(c => c[0]);
    expect(claim).toMatchObject({ where: { id: 'r1', keptAt: null }, data: { retiredAt: expect.any(Date) } });
    // Its own claim only, by the stamp it wrote: a later claim isn't wiped (Bugbot, #2354).
    expect(release).toEqual({ where: { id: 'r1', retiredAt: claim.data.retiredAt, workstreamId: { not: null } }, data: { retiredAt: null } });
    // A keep that won the row first: no removal.
    db.automationRun.updateMany.mockResolvedValueOnce({ count: 0 });
    vi.mocked(removeWorkstreamFor).mockClear();
    expect(await retireRunFor(user, 'a1', 'r1')).toMatchObject({ status: 409, body: { code: 'retiring' } });
    expect(removeWorkstreamFor).not.toHaveBeenCalled();
  });
});
