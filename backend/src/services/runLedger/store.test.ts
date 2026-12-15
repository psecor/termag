import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()), boolVariation: vi.fn(async () => false) }));

import { _resetAskPublishes, continues, linkAskPrs, linkPrToAttempts, openedPrWorkstream, queueLedgerTurn, recordLedgerTurn, type LedgerDeps, type LedgerSession } from './store';

interface Attempt { id: string; workstreamId: string; provider: string; model: string; effort: string; sessionId: string | null; startedAt: Date; prs: Array<{ repo: string; number: number }> }

/** Just enough of prisma for the writers: attempts, turns, PR links and the session's own PR links. */
type WsPr = { repo: string; number: number; createdAt: Date; source?: string };
function fakeDb(opts: { wsPrs?: WsPr[]; askPrs?: Array<{ prNumber: number; updatedAt: Date }>; askRepo?: string } = {}) {
  const attempts: Attempt[] = [];

  const turns: Array<Record<string, unknown>> = [];
  let n = 0;
  const latestFirst = () => [...attempts].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  const db = {
    agentAttempt: {
      findFirst: async ({ where }: { where: { workstreamId: string; id?: { not: string } } }) => latestFirst().find(a => a.workstreamId === where.workstreamId && a.id !== where.id?.not) ?? null,
      findMany: async ({ where }: { where: { workstreamId: string } }) => latestFirst().filter(a => a.workstreamId === where.workstreamId).map(a => ({ id: a.id, prs: a.prs.slice(0, 1) })),
      create: async ({ data }: { data: Omit<Attempt, 'id' | 'prs'> }) => { const a = { ...data, id: `a${++n}`, prs: [] }; attempts.push(a); return { id: a.id }; },
    },
    agentAttemptTurn: {
      findFirst: async ({ where }: { where: { turnId: string; attempt: { workstreamId: string } } }) =>
        turns.find(t => t.turnId === where.turnId && attempts.find(a => a.id === t.attemptId)?.workstreamId === where.attempt.workstreamId) ? { id: 'x' } : null,
      createMany: async ({ data }: { data: Array<{ attemptId: string; turnId: string }> }) => {
        const fresh = data.filter(d => !turns.some(t => t.attemptId === d.attemptId && t.turnId === d.turnId));
        turns.push(...fresh);
        return { count: fresh.length };
      },
    },
    agentAttemptPr: {
      createMany: async ({ data }: { data: Array<{ attemptId: string; repo: string; number: number }> }) => {
        let count = 0;
        for (const d of data) {
          const a = attempts.find(x => x.id === d.attemptId)!;
          if (a.prs.some(p => p.repo === d.repo && p.number === d.number)) continue;
          a.prs.push({ repo: d.repo, number: d.number });
          count++;
        }
        return { count };
      },
    },
    workstreamPr: {
      findFirst: async ({ where }: { where: { source: string } }) => [...(opts.wsPrs ?? [])].filter(p => (p.source ?? 'created') === where.source).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
    },
    agentThread: {
      findFirst: async () => (opts.askRepo ? { repo: opts.askRepo, prs: (opts.askPrs ?? []).map(p => ({ prNumber: p.prNumber, createdAt: p.updatedAt })) } : null),
      findUnique: async () => (opts.askRepo ? { repo: opts.askRepo, chatWorkstreamId: 'ws1', originUser: SESSION.user, prs: (opts.askPrs ?? []).map(p => ({ prNumber: p.prNumber })) } : null),
    },
    agentThreadPr: {
      findFirst: async () => [...(opts.askPrs ?? [])].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null,
    },
    workstream: {
      findFirst: async () => ({ id: 'ws1', project: { user: SESSION.user } }),
    },
  };
  return { db: db as unknown as LedgerDeps['db'], attempts, turns };
}

beforeEach(() => _resetAskPublishes());

const SESSION: LedgerSession = {
  user: { id: 'u1', googleEmail: 'a@example.com', displayName: 'A', unixUsername: 'a', defaultAgentProvider: 'claude', earlyAccess: [], earlyAccessOff: [] } as unknown as LedgerSession['user'],
  projectId: 'p1', workstreamId: 'ws1', repo: 'example-org/termag', kind: 'chat', provider: 'claude', effort: 'high', sessionId: 's1',
};

const end = (at: string, over: Record<string, unknown> = {}) => ({
  type: 'turn-end', exitCode: 0, at, durationMs: 1000, costUsd: 0.2, sessionCostUsd: 1, mainCostUsd: 0.2, model: 'claude-opus-5-5',
  tokens: { input: 10, cacheWrite: 100, cacheRead: 1000, output: 50 }, ...over,
});

function deps(fake: ReturnType<typeof fakeDb>, session: Partial<LedgerSession> = {}, enabled = true): LedgerDeps {
  return { db: fake.db, session: async () => ({ ...SESSION, ...session }), enabled: async () => enabled };
}

describe('continues', () => {
  const k = { provider: 'claude', model: 'm', effort: 'high', sessionId: 's' };
  it('only on the same engine, model, effort and engine session', () => {
    expect(continues(k, { ...k })).toBe(true);
    expect(continues(null, k)).toBe(false);
    for (const change of [{ provider: 'codex' }, { model: 'n' }, { effort: 'low' }, { sessionId: null }]) expect(continues(k, { ...k, ...change })).toBe(false);
  });
});

describe('recordLedgerTurn', () => {
  it('starts an attempt at its first turn, and keeps adding turns to it', async () => {
    const fake = fakeDb();
    expect(await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake))).toBe('recorded');
    expect(await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:05:00Z'), deps(fake))).toBe('recorded');
    expect(fake.attempts).toHaveLength(1);
    expect(fake.attempts[0]).toMatchObject({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', sessionId: 's1', startedAt: new Date('2026-11-25T05:59:59Z') });
    expect(fake.turns.map(t => t.turnId)).toEqual(['t1', 't2']);
    expect(fake.turns[0]).toMatchObject({ costUsd: 0.2, inputTokens: 10n, cacheReadTokens: 1000n, subagentUsd: 0 });
  });

  it('writes nothing for a turn end heard again', async () => {
    const fake = fakeDb();
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake));
    expect(await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake))).toBe('duplicate');
    expect(fake.turns).toHaveLength(1);
  });

  it('starts the next attempt when the model, effort or engine session changes', async () => {
    const fake = fakeDb();
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake));
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:01:00Z'), deps(fake, { effort: 'max' }));
    await recordLedgerTurn('p1', 'ws1', 't3', end('2026-11-25T06:02:00Z', { model: 'claude-sonnet-5-5' }), deps(fake, { effort: 'max' }));
    await recordLedgerTurn('p1', 'ws1', 't4', end('2026-11-25T06:03:00Z', { model: 'claude-sonnet-5-5' }), deps(fake, { effort: 'max', sessionId: 's2' }));
    expect(fake.attempts.map(a => [a.model, a.effort, a.sessionId])).toEqual([
      ['claude-opus-5-5', 'high', 's1'], ['claude-opus-5-5', 'max', 's1'], ['claude-sonnet-5-5', 'max', 's1'], ['claude-sonnet-5-5', 'max', 's2'],
    ]);
  });

  it('is off for an owner without run-ledger-enabled, and skips other events and unknown sessions', async () => {
    const fake = fakeDb();
    expect(await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake, {}, false))).toBe('off');
    expect(await recordLedgerTurn('p1', 'ws1', 't1', { type: 'assistant' }, deps(fake))).toBe('not-a-turn');
    expect(await recordLedgerTurn('p1', 'ws1', '', end('2026-11-25T06:00:00Z'), deps(fake))).toBe('not-a-turn');
    expect(await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), { ...deps(fake), session: async () => null })).toBe('no-session');
    expect(fake.attempts).toHaveLength(0);
  });

  it("links the turn's attempt to the session's newest PR", async () => {
    const fake = fakeDb({ wsPrs: [{ repo: 'example-org/termag', number: 7, createdAt: new Date('2026-11-25T05:00:00Z') }, { repo: 'example-org/termag', number: 9, createdAt: new Date('2026-11-25T05:30:00Z') }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake));
    expect(fake.attempts[0]!.prs).toEqual([{ repo: 'example-org/termag', number: 9 }]);
  });

  it("splits a pi turn's whole cost, having no subagents to tell apart", async () => {
    const fake = fakeDb();
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z', { mainCostUsd: undefined, model: 'accounts/fireworks/models/kimi-k3' }), deps(fake, { provider: 'pi' }));
    const t = fake.turns[0] as Record<string, number>;
    expect(t.inputUsd + t.cacheWriteUsd + t.cacheReadUsd + t.outputUsd).toBeCloseTo(0.2, 9);
  });
});

describe('queueLedgerTurn', () => {
  it("writes one workstream's turn ends in order, so two at once make one attempt", async () => {
    const fake = fakeDb();
    await Promise.all([
      queueLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), () => {}, deps(fake)),
      queueLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:00:01Z'), () => {}, deps(fake)),
    ]);
    expect(fake.attempts).toHaveLength(1);
    expect(fake.turns).toHaveLength(2);
  });

  it('reports a failed write and still runs the next', async () => {
    const fake = fakeDb();
    const errors: unknown[] = [];
    const broken = { ...deps(fake), session: async () => { throw new Error('db down'); } };
    await queueLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), e => errors.push(e), broken);
    await queueLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:00:01Z'), e => errors.push(e), deps(fake));
    expect(errors).toHaveLength(1);
    expect(fake.turns).toHaveLength(1);
  });
});

describe('recordLedgerTurn, the effort and replays', () => {
  it("takes the effort the turn end says it was sent with over the session's", async () => {
    const fake = fakeDb();
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z', { effort: 'max' }), deps(fake));
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:01:00Z', { effort: '' }), deps(fake));
    await recordLedgerTurn('p1', 'ws1', 't3', end('2026-11-25T06:02:00Z'), deps(fake));
    expect(fake.attempts.map(a => a.effort)).toEqual(['max', '', 'high']);
  });

  it('writes nothing for a turn end replayed after the effort changed', async () => {
    const fake = fakeDb();
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake));
    expect(await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake, { effort: 'max' }))).toBe('duplicate');
    expect(fake.attempts).toHaveLength(1);
    expect(fake.turns).toHaveLength(1);
  });
});

describe('the PR a turn works toward', () => {
  it("never takes a PR that only matched the checkout's branch", async () => {
    const fake = fakeDb({ wsPrs: [{ repo: 'example-org/termag', number: 7, createdAt: new Date('2026-11-25T05:00:00Z'), source: 'branch' }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake));
    expect(fake.attempts[0]!.prs).toEqual([]);
  });

  it("leaves an ask chat's turn to the PRs its runs publish, not the thread's older ones", async () => {
    const fake = fakeDb({ askRepo: 'Example-Org/Termag', askPrs: [{ prNumber: 21, updatedAt: new Date('2026-11-25T05:00:00Z') }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake, { kind: 'ask' }));
    expect(fake.attempts[0]!.prs).toEqual([]);
  });

  it("links an ask turn end that lands after its run published to what the thread recorded during that turn", async () => {
    // The run published PR 22 a minute after its turn ended; the turn end reached the ledger later still.
    const fake = fakeDb({ askRepo: 'Example-Org/Termag', askPrs: [{ prNumber: 21, updatedAt: new Date('2026-11-25T05:00:00Z') }, { prNumber: 22, updatedAt: new Date('2026-11-25T06:01:00Z') }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake, { kind: 'ask' }));
    expect(fake.attempts[0]!.prs).toEqual([{ repo: 'example-org/termag', number: 22 }]);
  });

  it("links a late ask turn end to a PR its run pushed to, though the thread recorded that PR long before", async () => {
    // PR 21 is the thread's from an earlier run, linked to that run's attempt. This run (the same attempt till now)
    // pushed a new head to it at 06:01, a minute after its turn ended; the turn end, with a new effort, landed later.
    const fake = fakeDb({ askRepo: 'Example-Org/Termag', askPrs: [{ prNumber: 21, updatedAt: new Date('2026-11-25T05:00:00Z') }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T05:00:00Z'), deps(fake, { kind: 'ask' }));
    await linkAskPrs('thr1', [21], { ...deps(fake), now: () => Date.parse('2026-11-25T06:01:00Z') });
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:00:00Z', { effort: 'max' }), { ...deps(fake, { kind: 'ask' }), now: () => Date.parse('2026-11-25T06:05:00Z') });
    expect(fake.attempts.map(a => a.prs)).toEqual([[{ repo: 'example-org/termag', number: 21 }], [{ repo: 'example-org/termag', number: 21 }]]);
    // A later run's turn, with nothing pushed in its window, takes none of it.
    await recordLedgerTurn('p1', 'ws1', 't3', end('2026-11-25T09:00:00Z', { effort: 'low' }), deps(fake, { kind: 'ask' }));
    expect(fake.attempts[2]!.prs).toEqual([]);
  });

  it("never gives a queued follow-up's new attempt a PR the ask before it pushed to while the follow-up ran", async () => {
    // The ask pushed to PR 21 and ended at 10:00; a queued follow-up (another effort) ran 10:00:01 to 10:00:30, and the
    // ask's report recorded the push at 10:00:04, during it. Recorded before the follow-up ended: never its.
    const fake = fakeDb({ askRepo: 'example-org/termag', askPrs: [{ prNumber: 21, updatedAt: new Date('2026-11-25T05:00:00Z') }] });
    const at = (t: string) => () => Date.parse(`2026-11-25T${t}Z`);
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T10:00:00Z'), { ...deps(fake, { kind: 'ask' }), now: at('10:00:00') });
    await linkAskPrs('thr1', [21], { ...deps(fake), now: at('10:00:04') });
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T10:00:30Z', { durationMs: 29_000, effort: 'max' }), { ...deps(fake, { kind: 'ask' }), now: at('10:00:31') });
    expect(fake.attempts.map(a => a.prs)).toEqual([[{ repo: 'example-org/termag', number: 21 }], []]);
  });

  it('forgets what linkAskPrs heard after an hour, whatever else is published', async () => {
    const fake = fakeDb({ askRepo: 'example-org/termag', askPrs: [{ prNumber: 21, updatedAt: new Date('2026-11-25T05:00:00Z') }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), { ...deps(fake, { kind: 'ask' }), now: () => Date.parse('2026-11-25T06:00:00Z') });
    await linkAskPrs('thr1', [21], { ...deps(fake), now: () => Date.parse('2026-11-25T06:01:00Z') });
    // A replay of a turn end that started a new attempt, read two hours on: the push is gone from memory.
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:00:30Z', { effort: 'max' }), { ...deps(fake, { kind: 'ask' }), now: () => Date.parse('2026-11-25T08:01:00Z') });
    expect(fake.attempts[1]!.prs).toEqual([]);
  });

  it("never gives a new ask attempt its predecessor's PRs, or the chat's own session PR", async () => {
    const fake = fakeDb({ askRepo: 'example-org/termag', askPrs: [{ prNumber: 22, updatedAt: new Date('2026-11-25T06:01:00Z') }], wsPrs: [{ repo: 'example-org/termag', number: 40, createdAt: new Date('2026-11-25T05:00:00Z') }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake, { kind: 'ask' }));
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T09:00:00Z', { effort: 'max' }), deps(fake, { kind: 'ask' }));
    expect(fake.attempts.map(a => a.prs)).toEqual([[{ repo: 'example-org/termag', number: 22 }], []]);
  });
});

describe('linking a PR to attempts', () => {
  const opened = { userId: 'u1', projectId: 'p1', workstream: 'main', pr: { repo: 'Example-Org/Termag', number: 12 }, via: 'chat' as const, newLink: true };

  it("links the session's attempts that have no PR yet, and its current one", async () => {
    const fake = fakeDb({ wsPrs: [] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake));
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:01:00Z'), deps(fake, { effort: 'max' }));
    expect(await linkPrToAttempts(fake.db, 'ws1', opened.pr, 'session')).toBe(2);
    expect(fake.attempts.map(a => a.prs)).toEqual([[{ repo: 'example-org/termag', number: 12 }], [{ repo: 'example-org/termag', number: 12 }]]);
    // The next PR: only the current attempt, the older one keeping its own.
    expect(await linkPrToAttempts(fake.db, 'ws1', { repo: 'example-org/termag', number: 13 }, 'session')).toBe(1);
    expect(fake.attempts[0]!.prs).toHaveLength(1);
  });

  it("finds no workstream for a PR the session didn't open, or with the flag off", async () => {
    const fake = fakeDb();
    expect(await openedPrWorkstream(opened, deps(fake))).toBe('ws1');
    expect(await openedPrWorkstream({ ...opened, newLink: false }, deps(fake))).toBeNull();
    expect(await openedPrWorkstream(opened, deps(fake, {}, false))).toBeNull();
  });

  it("links only the PRs an ask's run published, together, to its chat's attempts", async () => {
    const fake = fakeDb({ askRepo: 'example-org/termag', askPrs: [{ prNumber: 29, updatedAt: new Date('2026-11-25T05:00:00Z') }] });
    await recordLedgerTurn('p1', 'ws1', 't1', end('2026-11-25T06:00:00Z'), deps(fake, { kind: 'ask' }));
    await recordLedgerTurn('p1', 'ws1', 't2', end('2026-11-25T06:01:00Z', { effort: 'max' }), deps(fake, { kind: 'ask' }));
    // Two PRs from one run: both reach both unlinked attempts; the thread's older PR 29 isn't linked again.
    await linkAskPrs('thr1', [30, 31], deps(fake));
    const want = [{ repo: 'example-org/termag', number: 30 }, { repo: 'example-org/termag', number: 31 }];
    expect(fake.attempts.map(a => a.prs)).toEqual([want, want]);
    // A follow-up run that published nothing links nothing.
    await linkAskPrs('thr1', [], deps(fake));
    expect(fake.attempts[1]!.prs).toHaveLength(2);
  });
});
