// A session's agents: GET …/chat/agents lists the asks
// a chat sent and the sessions it spawned, the caller's own, newest first with
// their dollars, behind chat-agents-panel-enabled.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  agentThread: { findMany: vi.fn(), count: vi.fn() },
  agentSpawn: { findMany: vi.fn(), count: vi.fn() },
  workstream: { findMany: vi.fn(), aggregate: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
}));
vi.mock('../db', () => ({ prisma }));
const ld = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => ld.on.has(key)) }));
const locks = vi.hoisted(() => ({ keys: [] as string[], tails: new Map<string, Promise<unknown>>() }));
vi.mock('../services/agentRuntime', () => ({
  paneLockKey: (instanceId: string | null, session: string) => `${instanceId}|${session}`,
  // Serial per key, as agentRuntime.withPaneLock is, so a test can hold a pane's lock as the sweep's retire does.
  withPaneLock: <T>(key: string, fn: () => Promise<T>) => {
    locks.keys.push(key);
    const run = (locks.tails.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    locks.tails.set(key, run);
    return run;
  },
}));
import { withPaneLock } from '../services/agentRuntime';

import { chatAgentsFor, keepAgentFor } from './chatAgents';
import { askState, encodeCursor, parseCursor, spawnState } from '../services/chatAgents';

const me = { id: 'u1', googleEmail: 'j@example.com', displayName: 'J', unixUsername: 'javery', defaultAgentProvider: 'claude' } as never;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 24, 13, minute));

function ask(id: string, minute: number, msg?: Partial<{ status: string; queuedPrompt: string | null; model: string | null; modelIgnored: string | null; modelFallback: boolean; modelInheritancePending: boolean; completedAt: Date | null }>, costUsd: number | null = null, keptAsSessionAt: Date | null = null) {
  return {
    id, title: `ask ${id}`, createdAt: at(minute),
    chatWorkstream: { projectId: 'p2', name: `ask-${id}`, costUsd, keptAsSessionAt },
    messages: msg ? [{ status: 'working', queuedPrompt: null, model: null, modelIgnored: null, completedAt: null, ...msg }] : [],
  };
}
type SpawnFixture = ReturnType<typeof spawn>;
function spawn(id: string, minute: number, state = 'running', child = `ws-${id}`, endedAt: Date | null = null, launchedAt: Date | null = at(minute + 1)) {
  return { id, title: `spawn ${id}`, createdAt: at(minute), state, provider: 'codex', endedAt, launchedAt, childProjectId: 'p1' as string | null, childWorkstream: child, childWorkstreamId: null as string | null };
}

/**
 * agentSpawn.findMany as Prisma runs it on these rows: the where's cursor
 * first, then newest first, then the first row per child (distinct), then take.
 */
function spawnTable(rows: SpawnFixture[]) {
  prisma.agentSpawn.findMany.mockImplementation(async (args: { where: { OR?: Array<{ createdAt: Date | { lt: Date }; id?: { lt: string } }> }; distinct?: string[]; take?: number }) => {
    const past = args.where.OR;
    const kept = rows.filter(r => !past || past.some(c => c.createdAt instanceof Date
      ? r.createdAt.getTime() === c.createdAt.getTime() && r.id < c.id!.lt
      : r.createdAt < c.createdAt.lt));
    kept.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    const seen = new Set<string>();
    const distinct = args.distinct ? kept.filter(r => { const k = `${r.childProjectId}|${r.childWorkstream}`; if (seen.has(k)) return false; seen.add(k); return true; }) : kept;
    return distinct.slice(0, args.take);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  ld.on = new Set(['chat-agents-panel-enabled']);
  prisma.agentThread.findMany.mockResolvedValue([]);
  prisma.agentThread.count.mockResolvedValue(0);
  prisma.agentSpawn.findMany.mockResolvedValue([]);
  prisma.workstream.findMany.mockResolvedValue([]);
  prisma.workstream.aggregate.mockResolvedValue({ _sum: { costUsd: null } });
});

describe('GET …/chat/agents', () => {
  it('is not found with chat-agents-panel-enabled off, and reads nothing', async () => {
    ld.on = new Set();
    expect(await chatAgentsFor('u1', 'p1', {}, me)).toEqual({ status: 404, body: { error: 'Not found', code: 'agents-panel-off' } });
    expect(prisma.agentThread.findMany).not.toHaveBeenCalled();
    expect(prisma.agentSpawn.findMany).not.toHaveBeenCalled();
  });

  it('reads only the caller\'s own asks and live spawns of this session', async () => {
    await chatAgentsFor('u1', 'p1', { workstream: 'review' }, me);
    expect(prisma.agentThread.findMany.mock.calls[0][0].where).toEqual({ originUserId: 'u1', parentProjectId: 'p1', parentWorkstream: 'review' });
    expect(prisma.agentSpawn.findMany.mock.calls[0][0].where).toEqual({ userId: 'u1', parentProjectId: 'p1', parentWorkstream: 'review', retiredAt: null });
    expect(prisma.workstream.aggregate.mock.calls[0][0].where).toEqual({ askThread: { is: { originUserId: 'u1', parentProjectId: 'p1', parentWorkstream: 'review' } } });
  });

  it('defaults to main and refuses a bad workstream, cursor or limit', async () => {
    await chatAgentsFor('u1', 'p1', {}, me);
    expect(prisma.agentThread.findMany.mock.calls[0][0].where.parentWorkstream).toBe('main');
    expect((await chatAgentsFor('u1', 'p1', { workstream: 'x'.repeat(201) }, me)).status).toBe(400);
    expect((await chatAgentsFor('u1', 'p1', { cursor: 'nope' }, me)).status).toBe(400);
    for (const limit of ['0', '201', 'ten', '1.5']) expect((await chatAgentsFor('u1', 'p1', { limit }, me)).status).toBe(400);
  });

  it('merges asks and spawns newest first, with their state and dollars', async () => {
    prisma.agentThread.findMany.mockResolvedValue([ask('t2', 30, { status: 'completed', completedAt: at(40), model: 'opus' }, 1.25), ask('t1', 10, { status: 'submitted', queuedPrompt: 'next' })]);
    prisma.agentSpawn.findMany.mockResolvedValue([spawn('s1', 20)]);
    prisma.workstream.findMany.mockResolvedValue([{ projectId: 'p1', name: 'ws-s1', costUsd: 0.5 }]);
    prisma.agentThread.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    prisma.workstream.aggregate.mockResolvedValue({ _sum: { costUsd: 1.25 } });
    const r = await chatAgentsFor('u1', 'p1', {}, me);
    const body = r.body as { agents: Array<Record<string, unknown>>; next: string | null; counts: unknown };
    expect(body.agents.map(a => [a.kind, a.id, a.state, a.costUsd])).toEqual([
      ['ask', 't2', 'done', 1.25],
      ['session', 's1', 'working', 0.5],
      ['ask', 't1', 'queued', null],
    ]);
    expect(body.agents[0]).toMatchObject({ chat: { projectId: 'p2', workstream: 'ask-t2' }, model: 'opus', endedAt: at(40).toISOString() });
    expect(body.agents[1]).toMatchObject({ chat: { projectId: 'p1', workstream: 'ws-s1' }, provider: 'codex', endedAt: null });
    expect(body.next).toBeNull();
    expect(body.counts).toEqual({ total: 3, active: 2, costUsd: 1.75, costEstimatedUsd: 0 });
  });

  it('reads a spawn that recorded its child by id from that row, whatever took its name since', async () => {
    const byId = { ...spawn('s1', 20, 'done', 'feature', at(30)), childWorkstreamId: 'w1' };
    const gone = { ...spawn('s2', 10, 'done', 'old-name', at(15)), childWorkstreamId: 'w-gone' };
    prisma.agentSpawn.findMany.mockResolvedValue([byId, gone]);
    // w1 was renamed (its spawn's name follows a rename, but the row is the truth); a later 'old-name' isn't s2's.
    prisma.workstream.findMany.mockResolvedValue([
      { id: 'w1', projectId: 'p1', name: 'feature-2', costUsd: 0.75, createdAt: at(19), keptAsSessionAt: null },
      { id: 'w9', projectId: 'p1', name: 'old-name', costUsd: 9, createdAt: at(40), keptAsSessionAt: null },
    ]);
    const r = await chatAgentsFor('u1', 'p1', {}, me);
    // Asked by id only: neither spawn's name is in the read.
    expect(prisma.workstream.findMany.mock.calls[0][0].where).toEqual({ OR: [{ id: { in: ['w1', 'w-gone'] } }] });
    const body = r.body as { agents: Array<Record<string, unknown>>; counts: { costUsd: number } };
    expect(body.agents.map(a => [a.id, a.chat, a.costUsd, a.keepable])).toEqual([
      ['s1', { projectId: 'p1', workstream: 'feature-2' }, 0.75, true],
      ['s2', null, null, false],
    ]);
    expect(body.counts.costUsd).toBe(0.75);
  });

  it('pages both kinds past one cursor and hands back the next', async () => {
    prisma.agentThread.findMany.mockResolvedValue([ask('t3', 30), ask('t1', 10)]);
    spawnTable([spawn('s4', 60), spawn('s2', 20)]);
    const r = await chatAgentsFor('u1', 'p1', { limit: '2', cursor: `${at(50).getTime()}.zz` }, me);
    const body = r.body as { agents: Array<{ id: string; createdAt: string }>; next: string };
    expect(body.agents.map(a => a.id)).toEqual(['t3', 's2']);
    expect(body.next).toBe(encodeCursor(body.agents[1]));
    const past = { OR: [{ createdAt: { lt: at(50) } }, { createdAt: at(50), id: { lt: 'zz' } }] };
    expect(prisma.agentThread.findMany.mock.calls[0][0]).toMatchObject({ where: past, take: 3 });
  });

  it('lists a respawned child once across pages, by its newest spawn', async () => {
    // `review` spawned, removed in the Lab (its spawn stays unretired), and spawned again.
    spawnTable([spawn('s-old', 10, 'running', 'review', at(15)), spawn('s-new', 20, 'running', 'review'), spawn('s-other', 5)]);
    const first = (await chatAgentsFor('u1', 'p1', { limit: '1' }, me)).body as { agents: Array<{ id: string }>; next: string; counts: { total: number } };
    expect(first.agents.map(a => a.id)).toEqual(['s-new']);
    const second = (await chatAgentsFor('u1', 'p1', { limit: '1', cursor: first.next }, me)).body as { agents: Array<{ id: string }>; next: string | null; counts: { total: number } };
    expect(second.agents.map(a => a.id)).toEqual(['s-other']);
    expect(second.next).toBeNull();
    expect(first.counts.total).toBe(2);
  });

  it('counts a spawn as going while it starts, runs or waits on someone, and not once it ended', async () => {
    spawnTable([
      spawn('s1', 10, 'starting'), spawn('s2', 11, 'running'), spawn('s3', 12, 'blocked'), spawn('s4', 13, 'needs_input'),
      spawn('s5', 14, 'running', 'ws-s5', at(20)), spawn('s6', 15, 'done'), spawn('s7', 16, 'failed'),
    ]);
    const body = (await chatAgentsFor('u1', 'p1', {}, me)).body as { counts: { total: number; active: number } };
    expect(body.counts).toMatchObject({ total: 7, active: 4 });
  });

  it('does not credit a spawn with a later workstream that took its child\'s name', async () => {
    spawnTable([spawn('s1', 10, 'done', 'review', at(30)), spawn('s2', 12, 'done', 'kept', at(30))]);
    prisma.workstream.findMany.mockResolvedValue([
      { projectId: 'p1', name: 'review', costUsd: 2, createdAt: at(45) }, // made after s1 ended: someone else's
      { projectId: 'p1', name: 'kept', costUsd: 0.75, createdAt: at(12) },
    ]);
    const body = (await chatAgentsFor('u1', 'p1', {}, me)).body as { agents: Array<Record<string, unknown>>; counts: { costUsd: number } };
    expect(body.agents.map(a => [a.id, a.costUsd, a.chat])).toEqual([
      ['s2', 0.75, { projectId: 'p1', workstream: 'kept' }],
      ['s1', null, null],
    ]);
    expect(body.counts.costUsd).toBe(0.75);
  });

  it('credits a spawn with its own child when the end sweep stamped it ended while its create was making the checkout', async () => {
    const midCreate = new Date(at(10).getTime() + 1000);
    spawnTable([
      // Ended a second in, before its workstream row existed; launched into it once it did.
      spawn('s1', 10, 'running', 'raced', midCreate, at(12)),
      // The same race, its first launch not typed yet: the brief is still claimable, so the workstream is its own.
      spawn('s2', 20, 'starting', 'unlaunched', new Date(at(20).getTime() + 1000), null),
      // Never launched, and the name was taken past the claim window: someone else's.
      spawn('s3', 30, 'starting', 'stale', at(31), null),
    ]);
    prisma.workstream.findMany.mockResolvedValue([
      { projectId: 'p1', name: 'raced', costUsd: 1.5, createdAt: at(11) },
      { projectId: 'p1', name: 'unlaunched', costUsd: 0.25, createdAt: at(21) },
      { projectId: 'p1', name: 'stale', costUsd: 9, createdAt: at(30 + 7 * 60) },
    ]);
    const body = (await chatAgentsFor('u1', 'p1', {}, me)).body as { agents: Array<Record<string, unknown>>; counts: { costUsd: number } };
    expect(body.agents.map(a => [a.id, a.costUsd, a.chat])).toEqual([
      ['s3', null, null],
      ['s2', 0.25, { projectId: 'p1', workstream: 'unlaunched' }],
      ['s1', 1.5, { projectId: 'p1', workstream: 'raced' }],
    ]);
    expect(body.counts.costUsd).toBe(1.75);
  });

  it('shows the box\'s default, not the asked-for tier, for an ask whose turn could not take it', async () => {
    prisma.agentThread.findMany.mockResolvedValue([ask('t1', 10, { model: 'opus', modelIgnored: 'headless' }), ask('t2', 5, { model: 'sonnet' })]);
    const body = (await chatAgentsFor('u1', 'p1', {}, me)).body as { agents: Array<{ id: string; model: string | null }> };
    expect(body.agents.map(a => [a.id, a.model])).toEqual([['t1', null], ['t2', 'sonnet']]);
  });

  it('shows the fallback an inherited preference ran on, and none while the inherited model is unsettled', async () => {
    prisma.agentThread.findMany.mockResolvedValue([
      ask('t1', 10, { model: 'sonnet', modelIgnored: 'unavailable', modelFallback: true }),
      ask('t2', 5, { model: 'opus', modelInheritancePending: true }),
    ]);
    const body = (await chatAgentsFor('u1', 'p1', {}, me)).body as { agents: Array<{ id: string; model: string | null }> };
    expect(body.agents.map(a => [a.id, a.model])).toEqual([['t1', 'sonnet'], ['t2', null]]);
  });
});

describe('states and cursors', () => {
  it('reads an ask by its latest message', () => {
    expect(askState(undefined)).toBe('starting');
    expect(askState({ status: 'submitted', queuedPrompt: null })).toBe('starting');
    expect(askState({ status: 'submitted', queuedPrompt: 'x' })).toBe('queued');
    expect(askState({ status: 'working', queuedPrompt: null })).toBe('working');
    expect(askState({ status: 'completed', queuedPrompt: null })).toBe('done');
    expect(askState({ status: 'failed', queuedPrompt: null })).toBe('failed');
    expect(askState({ status: 'canceled', queuedPrompt: null })).toBe('canceled');
  });

  it('reads a spawn\'s running as working and keeps the rest', () => {
    expect(['starting', 'running', 'done', 'blocked', 'needs_input', 'failed', 'odd'].map(spawnState))
      .toEqual(['starting', 'working', 'done', 'blocked', 'needs_input', 'failed', 'starting']);
  });

  it('round-trips a cursor', () => {
    const c = encodeCursor({ createdAt: at(5).toISOString(), id: 'abc' });
    expect(parseCursor(c)).toEqual({ at: at(5), id: 'abc' });
    expect(parseCursor(undefined)).toBeNull();
    expect(parseCursor(['a'])).toBe('bad');
  });
});

describe('Keep as a session', () => {
  it('says which asks and spawned sessions were kept', async () => {
    prisma.agentThread.findMany.mockResolvedValueOnce([ask('t1', 5, { status: 'completed' }, null, at(9)), ask('t2', 4)]);
    prisma.agentSpawn.findMany.mockResolvedValue([spawn('s1', 3)]);
    prisma.workstream.findMany.mockResolvedValue([{ projectId: 'p1', name: 'ws-s1', costUsd: 0.5, keptAsSessionAt: at(8) }]);
    const r = await chatAgentsFor('u1', 'p1', {}, me);
    const agents = (r.body as { agents: Array<{ id: string; kept: boolean; costUsd: number | null }> }).agents;
    expect(agents.map(a => [a.id, a.kept])).toEqual([['t1', true], ['t2', false], ['s1', true]]);
    expect(agents[2].costUsd).toBe(0.5);
  });

  it("says an archived chat, or one in an archived project, can't be kept (its keep answers 404)", async () => {
    const archivedAsk = ask('t1', 5, { status: 'completed' });
    const inArchived = ask('t2', 4, { status: 'completed' });
    Object.assign(archivedAsk.chatWorkstream, { archived: true });
    Object.assign(inArchived.chatWorkstream, { project: { archived: true } });
    prisma.agentThread.findMany.mockResolvedValueOnce([archivedAsk, inArchived, ask('t3', 3)]);
    prisma.agentSpawn.findMany.mockResolvedValue([spawn('s1', 2), spawn('s2', 1)]);
    prisma.workstream.findMany.mockResolvedValue([
      { projectId: 'p1', name: 'ws-s1', costUsd: 0.5, keptAsSessionAt: null, archived: false, project: { archived: false } },
      { projectId: 'p1', name: 'ws-s2', costUsd: 0.5, keptAsSessionAt: null, archived: true, project: { archived: false } },
    ]);
    const r = await chatAgentsFor('u1', 'p1', {}, me);
    const agents = (r.body as { agents: Array<{ id: string; keepable: boolean }> }).agents;
    expect(agents.map(a => [a.id, a.keepable])).toEqual([['t1', false], ['t2', false], ['t3', true], ['s1', true], ['s2', false]]);
  });

  it('is not found with the flag off, and writes nothing', async () => {
    ld.on = new Set();
    expect(await keepAgentFor('u1', 'p2', { workstream: 'ask-t1', kept: true }, me)).toEqual({ status: 404, body: { error: 'Not found', code: 'agents-panel-off' } });
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it('refuses a body without a workstream or a boolean kept', async () => {
    expect((await keepAgentFor('u1', 'p2', { kept: true }, me)).status).toBe(400);
    expect((await keepAgentFor('u1', 'p2', { workstream: 'ask-t1', kept: 'yes' }, me)).status).toBe(400);
    expect(prisma.workstream.findFirst).not.toHaveBeenCalled();
  });

  const childProject = { name: 'proj', instanceId: 'box1', user: { unixUsername: 'javery' } };

  it("keeps the caller's own ask, on an unarchived project of theirs, and folds it back", async () => {
    prisma.workstream.findFirst.mockResolvedValue({ id: 'w1', name: 'ask-t1', askThread: { originUserId: 'u1' }, project: childProject });
    prisma.workstream.update.mockImplementation(async ({ data }: { data: { keptAsSessionAt: Date | null } }) => data);
    locks.keys = [];
    const r = await keepAgentFor('u1', 'p2', { workstream: 'ask-t1', kept: true }, me);
    expect(prisma.workstream.findFirst.mock.calls[0][0].where).toEqual({ projectId: 'p2', name: 'ask-t1', archived: false, project: { userId: 'u1', archived: false } });
    expect(r.status).toBe(200);
    expect((r.body as { keptAsSessionAt: string }).keptAsSessionAt).toMatch(/^\d{4}-/);
    const back = await keepAgentFor('u1', 'p2', { workstream: 'ask-t1', kept: false }, me);
    expect(back).toEqual({ status: 200, body: { workstream: 'ask-t1', keptAsSessionAt: null } });
    // A keep unarchives it from its space's Files, which the sidebar hides; folding it back leaves that alone.
    expect(prisma.workstream.update.mock.calls[0][0].data).toEqual({ keptAsSessionAt: expect.any(Date), explorerArchivedAt: null });
    expect(prisma.workstream.update.mock.calls[1][0].data).toEqual({ keptAsSessionAt: null });
    // The workspace notifier reads who to tell every tab from the row's projectId (services/workspaceWrites.ts).
    expect(prisma.workstream.update.mock.calls[0][0].select).toMatchObject({ id: true, projectId: true });
    // Only a spawned session is swept: an ask's keep takes no pane lock.
    expect(locks.keys).toEqual([]);
  });

  it("keeps a session the caller spawned, and refuses one nobody spawned or another's ask", async () => {
    prisma.workstream.findFirst.mockResolvedValue({ id: 'w2', name: 'ws-s1', askThread: null, project: childProject });
    prisma.workstream.update.mockResolvedValue({ keptAsSessionAt: at(9) });
    prisma.agentSpawn.count.mockResolvedValueOnce(1);
    locks.keys = [];
    expect((await keepAgentFor('u1', 'p1', { workstream: 'ws-s1', kept: true }, me)).status).toBe(200);
    // Under the lock the sweep's retire removes it under (spawnActions.ts retireSpawn), for the same pane.
    expect(locks.keys).toEqual(['box1|javery-proj-ws-s1-agent']);
    expect(prisma.workstream.update.mock.calls[0][0].where).toEqual({ id: 'w2', archived: false, project: { archived: false } });
    expect(prisma.agentSpawn.count.mock.calls[0][0].where).toEqual({ userId: 'u1', childProjectId: 'p1', OR: [{ childWorkstreamId: 'w2' }, { childWorkstreamId: null, childWorkstream: 'ws-s1' }], retiredAt: null });
    prisma.agentSpawn.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    expect((await keepAgentFor('u1', 'p1', { workstream: 'feature', kept: true }, me)).status).toBe(409);
    prisma.workstream.findFirst.mockResolvedValue({ id: 'w3', askThread: { originUserId: 'someone-else' } });
    expect((await keepAgentFor('u1', 'p2', { workstream: 'ask-t9', kept: true }, me)).status).toBe(409);
    expect(prisma.workstream.update).toHaveBeenCalledTimes(1);
  });

  it('waits on a retire that holds the pane, and is not found for the spawned session it removed', async () => {
    prisma.workstream.findFirst.mockResolvedValue({ id: 'w2', name: 'ws-s1', askThread: null, project: childProject });
    prisma.workstream.update.mockReset();
    prisma.agentSpawn.count.mockReset();
    let release!: () => void;
    const retire = withPaneLock('box1|javery-proj-ws-s1-agent', () => new Promise<void>(r => { release = r; }));
    const keep = keepAgentFor('u1', 'p1', { workstream: 'ws-s1', kept: true }, me);
    // Let go even when an assertion fails, so the next test's keep isn't queued behind this lock.
    try {
      for (let i = 0; i < 5; i++) await Promise.resolve();
      // The retire holds the lock: the keep has read nothing under it and written nothing.
      expect(prisma.agentSpawn.count).not.toHaveBeenCalled();
      expect(prisma.workstream.update).not.toHaveBeenCalled();
      // It removed the workstream while the spawn was still live, and let go.
      prisma.agentSpawn.count.mockResolvedValueOnce(1);
      prisma.workstream.update.mockRejectedValueOnce(Object.assign(new Error('Record to update not found.'), { code: 'P2025' }));
    } finally {
      release();
      await retire;
    }
    expect(await keep).toMatchObject({ status: 404 });
  });

  it('is not found for a spawned session the sweep retired before the keep got the lock, and writes nothing', async () => {
    prisma.workstream.findFirst.mockResolvedValue({ id: 'w2', name: 'ws-s1', askThread: null, project: childProject });
    prisma.workstream.update.mockReset();
    prisma.agentSpawn.count.mockReset();
    prisma.agentSpawn.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    expect(await keepAgentFor('u1', 'p1', { workstream: 'ws-s1', kept: true }, me)).toMatchObject({ status: 404 });
    expect(prisma.agentSpawn.count.mock.calls[1][0].where).toEqual({ userId: 'u1', childProjectId: 'p1', OR: [{ childWorkstreamId: 'w2' }, { childWorkstreamId: null, childWorkstream: 'ws-s1' }] });
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it("is not found for a session that isn't on the caller's project", async () => {
    prisma.workstream.findFirst.mockResolvedValue(null);
    expect((await keepAgentFor('u1', 'p9', { workstream: 'ask-t1', kept: true }, me)).status).toBe(404);
  });
});
