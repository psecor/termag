// Keep in project: the detail's run list carries every kept run, however old, so the page can let one go.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({ automationRun: { findMany: vi.fn() } }));
vi.mock('../../db', () => ({ prisma }));

import { runsFor } from './store';

const row = (id: string, keptAt: Date | null = null) => ({
  id, automationId: 'a1', state: 'done', trigger: 'schedule', reason: null, scheduledFor: new Date('2026-11-01T09:00:00Z'),
  createdAt: new Date('2026-11-01T09:00:00Z'), startedAt: null, finishedAt: null, reportedAt: null, retiredAt: null, keptAt,
  workstreamId: `w-${id}`, workstream: { name: `run-${id}` }, branch: null, prUrl: null, summary: null, costUsd: null,
});

beforeEach(() => vi.clearAllMocks());

describe('runsFor', () => {
  it('adds the kept runs past the newest ones, once each, newest first after them', async () => {
    prisma.automationRun.findMany
      .mockResolvedValueOnce([row('r60'), row('r59', new Date())])
      .mockResolvedValueOnce([row('r59', new Date()), row('r3', new Date())]);
    const runs = await runsFor('a1', 2, { withKept: true, owner: true });
    expect(runs.map(r => r.id)).toEqual(['r60', 'r59', 'r3']);
    expect(prisma.automationRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { automationId: 'a1', keptAt: { not: null }, workstreamId: { not: null } } }));
  });

  it("shows a sharee no keeps, and none of the kept runs past the newest (Cursor security review, #2354)", async () => {
    prisma.automationRun.findMany.mockResolvedValueOnce([row('r60'), row('r59', new Date())]);
    const runs = await runsFor('a1', 2, { withKept: true, owner: false });
    expect(runs.map(r => [r.id, r.keptAt])).toEqual([['r60', null], ['r59', null]]);
    expect(prisma.automationRun.findMany).toHaveBeenCalledTimes(1);
  });

  it('reads only the newest without it', async () => {
    prisma.automationRun.findMany.mockResolvedValueOnce([row('r60')]);
    expect((await runsFor('a1', 1)).map(r => r.id)).toEqual(['r60']);
    expect(prisma.automationRun.findMany).toHaveBeenCalledTimes(1);
  });
});
