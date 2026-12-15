// A session's last activity (Workstream.lastActivityAt): one write a minute per session at most, by raw SQL
// that holds the minute in its own condition, and a session name that resolves to no project, or two, is skipped.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../db';
import { resolveSessionProject } from './sessionResolver';
import {
  ACTIVITY_THROTTLE_MS, due, noteSessionActivity, noteWorkstreamActivity, resetSessionActivityForTests,
} from './sessionActivity';

vi.mock('../db', () => ({ prisma: { $executeRaw: vi.fn() } }));
vi.mock('./sessionResolver', () => ({
  resolveSessionProject: vi.fn(),
  isAmbiguousSession: (v: unknown) => !!v && typeof v === 'object' && (v as { ambiguous?: boolean }).ambiguous === true,
}));

const raw = () => vi.mocked(prisma.$executeRaw);
const T0 = new Date('2026-11-18T15:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const flush = () => new Promise(r => setTimeout(r, 0));

describe('due', () => {
  it('lets a key through once a minute', () => {
    const seen = new Map<string, number>();
    expect(due(seen, 'a', 0)).toBe(true);
    expect(due(seen, 'a', ACTIVITY_THROTTLE_MS - 1)).toBe(false);
    expect(due(seen, 'b', 10)).toBe(true);
    expect(due(seen, 'a', ACTIVITY_THROTTLE_MS)).toBe(true);
  });
});

describe('noteWorkstreamActivity', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetSessionActivityForTests();
    raw().mockResolvedValue(1 as never);
  });

  it('writes the time by raw SQL, only over a time more than a minute old, for that one session', async () => {
    expect(await noteWorkstreamActivity('p1', 'main', T0)).toBe(true);
    const [strings, ...values] = raw().mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?');
    expect(sql).toMatch(/UPDATE "workstreams" SET "lastActivityAt" = \?/);
    expect(sql).toMatch(/"projectId" = \? AND "name" = \?/);
    // A minute or more ago, as the map counts it: the two agree on the minute's last instant.
    expect(sql).toMatch(/"lastActivityAt" IS NULL OR "lastActivityAt" <= \?/);
    // Not updatedAt: the row's own write time stays as it was.
    expect(sql).not.toMatch(/updatedAt/);
    expect(values).toEqual([T0, 'p1', 'main', later(-ACTIVITY_THROTTLE_MS)]);
  });

  it('writes a session at most once a minute; another session is its own', async () => {
    await noteWorkstreamActivity('p1', 'main', T0);
    expect(await noteWorkstreamActivity('p1', 'main', later(30_000))).toBe(false);
    await noteWorkstreamActivity('p1', 'ws-2', later(30_000));
    await noteWorkstreamActivity('p1', 'main', later(ACTIVITY_THROTTLE_MS));
    expect(raw().mock.calls.map(c => c.slice(1, 4))).toEqual([
      [T0, 'p1', 'main'], [later(30_000), 'p1', 'ws-2'], [later(ACTIVITY_THROTTLE_MS), 'p1', 'main'],
    ]);
  });

  it('never throws: a failed write is no write, and takes no minute, so the next activity tries again', async () => {
    raw().mockRejectedValueOnce(new Error('db down'));
    await expect(noteWorkstreamActivity('p1', 'main', T0)).resolves.toBe(false);
    await expect(noteWorkstreamActivity('p1', 'main', later(5_000))).resolves.toBe(true);
    expect(raw().mock.calls.map(c => c[1])).toEqual([T0, later(5_000)]);
  });
});

describe('noteSessionActivity', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetSessionActivityForTests();
    raw().mockResolvedValue(1 as never);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("resolves the session's name to its project and workstream, and writes that", async () => {
    vi.mocked(resolveSessionProject).mockResolvedValue({ userId: 'u', instanceId: 'i1', projectId: 'p1', workstream: 'ws-2' });
    noteSessionActivity('u-proj-ws-2-agent', 'i1', T0);
    await flush();
    expect(resolveSessionProject).toHaveBeenCalledWith('u-proj-ws-2-agent', 'i1');
    expect(raw().mock.calls[0].slice(1, 4)).toEqual([T0, 'p1', 'ws-2']);
  });

  it('skips a name that matches no project, or more than one; one lookup at a time per name', async () => {
    vi.mocked(resolveSessionProject).mockResolvedValueOnce({ userId: 'u', instanceId: null, projectId: null, workstream: null });
    noteSessionActivity('u-attach-target', null, T0);
    vi.mocked(resolveSessionProject).mockResolvedValueOnce({ ambiguous: true });
    noteSessionActivity('u-twice-agent', 'i1', T0);
    // While its lookup runs, a name isn't looked up again.
    noteSessionActivity('u-twice-agent', 'i1', later(10));
    await flush();
    expect(resolveSessionProject).toHaveBeenCalledTimes(2);
    expect(raw()).not.toHaveBeenCalled();
  });

  // Bugbot, #2037: a working session's rename writes its new name before the project row has it.
  it("a name that matched nothing is asked again, so it counts once its rename lands", async () => {
    vi.mocked(resolveSessionProject).mockResolvedValueOnce({ userId: 'u', instanceId: 'i1', projectId: null, workstream: null });
    noteSessionActivity('u-proj-renamed-agent', 'i1', T0);
    await flush();
    vi.mocked(resolveSessionProject).mockResolvedValueOnce({ userId: 'u', instanceId: 'i1', projectId: 'p1', workstream: 'renamed' });
    noteSessionActivity('u-proj-renamed-agent', 'i1', later(5_000));
    await flush();
    expect(raw().mock.calls.map(c => c.slice(1, 4))).toEqual([[later(5_000), 'p1', 'renamed']]);
  });

  it('looks a name up once for many writes, and writes by the session’s own minute', async () => {
    vi.mocked(resolveSessionProject).mockResolvedValue({ userId: 'u', instanceId: 'i1', projectId: 'p1', workstream: 'main' });
    noteSessionActivity('u-proj-agent', 'i1', T0);
    await flush();
    for (const ms of [5_000, 20_000, ACTIVITY_THROTTLE_MS, ACTIVITY_THROTTLE_MS + 5_000]) noteSessionActivity('u-proj-agent', 'i1', later(ms));
    await flush();
    expect(resolveSessionProject).toHaveBeenCalledTimes(1);
    expect(raw().mock.calls.map(c => c[1])).toEqual([T0, later(ACTIVITY_THROTTLE_MS)]);
  });

  // Devin, #2037: a send and the turn it starts share one minute, so the turn's end isn't lost to a second window.
  it("a send and its turn's status writes count against one minute: the turn's end still lands", async () => {
    vi.mocked(resolveSessionProject).mockResolvedValue({ userId: 'u', instanceId: 'i1', projectId: 'p1', workstream: 'main' });
    await noteWorkstreamActivity('p1', 'main', T0);
    noteSessionActivity('u-proj-agent', 'i1', later(30_000));
    await flush();
    noteSessionActivity('u-proj-agent', 'i1', later(89_000));
    await flush();
    expect(raw().mock.calls.map(c => c[1])).toEqual([T0, later(89_000)]);
  });
});
