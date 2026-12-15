import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()), boolVariation: vi.fn(async () => false), boolVariationForContext: vi.fn(async () => false) }));

import { HourlyBudget, outcomePass, writeReadPrs, type PassDeps } from './outcomeStore';
import { fetchPrOutcomes } from '../prAnalytics/github';
import type { OutcomeNode } from './outcomes';

const LISTS = { agentLogins: ['cursor[bot]'], botLogins: [] };
const RATE = { remaining: 4000, limit: 5000, resetAt: '2026-11-25T07:00:00Z' };

/** Just enough of prisma: outcome rows and links in maps, writes run as a transaction's array. */
function fakeDb(due: string[][] = [], prs: Array<{ id: string; authorLogin: string; authorClass: string; agentAssisted: boolean }> = [], merged: Array<{ mergeSha: string; repo: string; number: number }> = []) {
  const outcomes = new Map<string, Record<string, unknown>>();
  const links: Array<Record<string, unknown>> = [];
  const db = {
    $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops),
    $queryRaw: async () => (due.shift() ?? []).map(id => ({ id })),
    githubPr: {
      findMany: async ({ where }: { where: { mergeSha?: { in: string[] }; id?: { in: string[] } } }) => where.mergeSha
        ? merged.filter(m => where.mergeSha!.in.includes(m.mergeSha))
        : prs.filter(p => where.id!.in.includes(p.id)).map(p => ({ ...p, outcome: outcomes.has(p.id) ? { termagMarker: outcomes.get(p.id)!.termagMarker } : null })),
    },
    githubPrOutcome: {
      upsert: async ({ where, create, update }: { where: { prId: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        outcomes.set(where.prId, { ...(outcomes.get(where.prId) ?? create), ...update });
      },
      update: async ({ where, data }: { where: { prId: string }; data: Record<string, unknown> }) => { outcomes.set(where.prId, { ...outcomes.get(where.prId), ...data }); },
    },
    githubPrLink: {
      deleteMany: async ({ where }: { where: { fromPrId: string; source: string | { in: string[] } } }) => {
        const hit = (src: unknown) => (typeof where.source === 'string' ? src === where.source : where.source.in.includes(src as string));
        for (let i = links.length - 1; i >= 0; i--) if (links[i]!.fromPrId === where.fromPrId && hit(links[i]!.source)) links.splice(i, 1);
      },
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => { links.push(...data); },
    },
  };
  return { db: db as unknown as PassDeps['db'], outcomes, links };
}

const read = (over: Record<string, unknown> = {}) => ({ id: 'PR_2', repo: 'example-org/termag', number: 2, title: 'fix: y', body: 'Fixes: #1 ("feat: x")', mergedAt: '2026-11-20T00:00:00Z', createdAt: '2026-11-19T00:00:00Z', ...over });

describe('writeReadPrs', () => {
  it("writes a PR's marker, task type and links, and replaces its links on the next read", async () => {
    const f = fakeDb();
    await writeReadPrs([read({ body: 'Fixes: #1 ("feat: x")\n<!-- termag: box=b project=p model=m effort=high task=fix -->' })], f.db);
    expect(f.outcomes.get('PR_2')).toMatchObject({ termagMarker: true, markerModel: 'm', markerEffort: 'high', markerTask: 'fix', taskType: 'fix' });
    expect(f.links).toEqual([{ fromPrId: 'PR_2', toRepo: 'example-org/termag', toNumber: 1, kind: 'fixes', source: 'trailer', at: new Date('2026-11-20T00:00:00Z') }]);
    await writeReadPrs([read({ body: 'Follow-up to #1' })], f.db);
    expect(f.links.map(l => l.kind)).toEqual(['follow-up']);
    expect(f.outcomes.get('PR_2')).toMatchObject({ termagMarker: false, taskType: 'fix' });
  });

  it('drops the blame links of a PR that is no longer a fix, and keeps a fix\'s', async () => {
    const f = fakeDb();
    f.links.push({ fromPrId: 'PR_2', toRepo: 'example-org/termag', toNumber: 1, kind: 'fixes', source: 'blame' });
    await writeReadPrs([read({ body: '' })], f.db);
    expect(f.links.filter(l => l.source === 'blame')).toHaveLength(1); // still fix: by its title
    await writeReadPrs([read({ title: 'feat: y', body: '' })], f.db);
    expect(f.links.filter(l => l.source === 'blame')).toHaveLength(0);
    expect(f.outcomes.get('PR_2')).toMatchObject({ taskType: 'feature', blameAt: null });
  });

  it("resolves a revert's merge commit to its PR", async () => {
    const sha = 'b'.repeat(40);
    const f = fakeDb([], [], [{ mergeSha: sha, repo: 'example-org/termag', number: 1 }]);
    await writeReadPrs([read({ title: 'Revert "feat: x"', body: `This reverts commit ${sha}.` })], f.db);
    expect(f.links).toMatchObject([{ toNumber: 1, kind: 'reverts', source: 'revert' }]);
  });
});

function outcomeNode(id: string): OutcomeNode {
  return {
    id, number: Number(id.slice(3)), title: 'feat: x', body: null, createdAt: '2026-11-19T00:00:00Z', mergedAt: '2026-11-20T00:00:00Z', repository: { nameWithOwner: 'Example-Org/Termag' },
    reviews: { nodes: [{ author: { login: 'cursor', __typename: 'Bot' }, state: 'COMMENTED', commit: { oid: 'c1' } }] },
    reviewThreads: { nodes: [{ comments: { nodes: [{ author: { login: 'cursor', __typename: 'Bot' } }] } }] },
    commits: { totalCount: 1, nodes: [{ commit: { oid: 'c1', message: 'feat: x', checkSuites: { nodes: [{ status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { nodes: [{ name: 'backend' }] } }] } } }] },
  };
}

describe('outcomePass', () => {
  const prs = ['PR_1', 'PR_2', 'PR_3'].map(id => ({ id, authorLogin: 'me', authorClass: 'human', agentAssisted: false }));

  it("marks a PR GitHub says is gone (NOT_FOUND only) read, and takes the marker from the body just read", async () => {
    const f = fakeDb([['PR_1', 'PR_2']], prs);
    const marked = (id: string): OutcomeNode => ({ ...outcomeNode(id), body: '<!-- termag: box=b project=p -->', commits: { totalCount: 1, nodes: [{ commit: { oid: 'c1', message: 'by hand', checkSuites: { nodes: [] } } }] } });
    const deps: PassDeps = { db: f.db, fetch: async () => ({ nodes: [marked('PR_1')], rateLimit: RATE, complete: true }), shouldPause: () => false };
    await outcomePass(LISTS, deps, 2, 1, Date.parse('2026-11-25T06:00:00Z'), new HourlyBudget(10));
    expect(f.outcomes.get('PR_1')).toMatchObject({ termagMarker: true, humanCommits: 1 }); // an agent PR on its first read
    expect(f.outcomes.get('PR_2')).toMatchObject({ signalsAt: new Date('2026-11-25T06:00:00Z') });
  });

  it("reads due PRs' signals batch by batch, and keeps one GitHub didn't return due, tried", async () => {
    const f = fakeDb([['PR_1', 'PR_2'], ['PR_3']], prs);
    const fetched: string[][] = [];
    const deps: PassDeps = { db: f.db, fetch: async ids => { fetched.push(ids); return { nodes: ids.filter(id => id !== 'PR_2').map(outcomeNode), rateLimit: RATE }; }, shouldPause: () => false };
    const r = await outcomePass(LISTS, deps, 2, 3, Date.parse('2026-11-25T06:00:00Z'));
    expect(r).toEqual({ read: 3, rate: RATE, paused: false });
    expect(fetched).toEqual([['PR_1', 'PR_2'], ['PR_3']]);
    expect(f.outcomes.get('PR_1')).toMatchObject({ bugbotFindings: 1, reviewRounds: 1, ciFirstPush: 'pass', taskType: 'feature', signalsAt: new Date('2026-11-25T06:00:00Z') });
    expect(f.outcomes.get('PR_2')).toMatchObject({ signalsTriedAt: new Date('2026-11-25T06:00:00Z') });
    expect(f.outcomes.get('PR_2')?.signalsAt).toBeUndefined();
  });

  it('reads no more PRs in an hour than its budget', async () => {
    const f = fakeDb([['PR_1', 'PR_2'], ['PR_3']], prs);
    const asked: number[] = [];
    const db = { ...(f.db as object), $queryRaw: async (_s: TemplateStringsArray, ...v: unknown[]) => { asked.push(v[2] as number); return (['PR_1', 'PR_2', 'PR_3'].slice(0, v[2] as number)).map(id => ({ id })); } } as unknown as PassDeps['db'];
    const deps: PassDeps = { db, fetch: async ids => ({ nodes: ids.map(outcomeNode), rateLimit: RATE }), shouldPause: () => false };
    const budget = new HourlyBudget(3);
    const t = Date.parse('2026-11-25T06:00:00Z');
    expect((await outcomePass(LISTS, deps, 2, 5, t, budget)).read).toBe(3);
    expect(asked).toEqual([2, 3]); // the second asks past the two already read
    expect((await outcomePass(LISTS, deps, 2, 5, t + 30 * 60_000, budget)).read).toBe(0);
    expect((await outcomePass(LISTS, deps, 2, 5, t + 61 * 60_000, budget)).read).toBe(3);
  });

  it("keeps a PR due when the response was partial, or its CI was still running a moment after it closed", async () => {
    const t = Date.parse('2026-11-25T06:00:00Z');
    const recent = [{ id: 'PR_1', authorLogin: 'me', authorClass: 'human', agentAssisted: false, closedAt: new Date(t - 60_000) }, { id: 'PR_2', authorLogin: 'me', authorClass: 'human', agentAssisted: false, closedAt: new Date(t - 60_000) }];
    const f = fakeDb([['PR_1', 'PR_2']], recent as typeof prs);
    const running = (id: string): OutcomeNode => ({ ...outcomeNode(id), commits: { totalCount: 1, nodes: [{ commit: { oid: 'c1', message: 'x', checkSuites: { nodes: [{ status: 'IN_PROGRESS', conclusion: null, checkRuns: { nodes: [] } }] } } }] } });
    const deps: PassDeps = { db: f.db, fetch: async () => ({ nodes: [running('PR_1')], rateLimit: RATE, complete: false }), shouldPause: () => false };
    await outcomePass(LISTS, deps, 2, 1, t, new HourlyBudget(10));
    expect(f.outcomes.get('PR_1')).toMatchObject({ signalsAt: null, ciFirstPush: null });
    expect(f.outcomes.get('PR_2')).toMatchObject({ signalsTriedAt: new Date(t) }); // left out: tried, not marked read
    expect(f.outcomes.get('PR_2')?.signalsAt).toBeUndefined();
  });

  it("writes no signals when the PR's own row can't be written, so they aren't marked current on a stale marker", async () => {
    const f = fakeDb([['PR_1']], prs);
    const db = { ...(f.db as object), githubPrLink: { deleteMany: async () => { throw new Error('db hiccup'); }, createMany: async () => undefined } } as unknown as PassDeps['db'];
    const deps: PassDeps = { db, fetch: async ids => ({ nodes: ids.map(outcomeNode), rateLimit: RATE }), shouldPause: () => false };
    await outcomePass(LISTS, deps, 2, 1, Date.parse('2026-11-25T06:00:00Z'), new HourlyBudget(10));
    expect(f.outcomes.get('PR_1')?.signalsAt).toBeUndefined();
    expect(f.outcomes.get('PR_1')).toMatchObject({ signalsTriedAt: new Date('2026-11-25T06:00:00Z') });
  });

  it('stops before a batch once the rate falls under the reserve', async () => {
    const f = fakeDb([['PR_1'], ['PR_2']], prs);
    const deps: PassDeps = { db: f.db, fetch: async ids => ({ nodes: ids.map(outcomeNode), rateLimit: { ...RATE, remaining: 10 } }), shouldPause: rate => !!rate && rate.remaining < 100 };
    const r = await outcomePass(LISTS, deps, 1, 3);
    expect(r.paused).toBe(true);
    expect(r.read).toBe(1);
  });
});

describe('fetchPrOutcomes', () => {
  const gql = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const rate = { remaining: 4000, limit: 5000, resetAt: '2026-11-25T07:00:00Z' };

  it('leaves out a node with a connection missing, and calls the answer incomplete', async () => {
    const broken = { ...outcomeNode('PR_2'), reviewThreads: null };
    const r = await fetchPrOutcomes('t', ['PR_1', 'PR_2'], gql({ data: { rateLimit: rate, nodes: [outcomeNode('PR_1'), broken] }, errors: [{ type: 'TIMEOUT' }] }));
    expect(r.nodes.map(n => n.id)).toEqual(['PR_1']);
    expect(r.complete).toBe(false);
  });

  it('leaves out a node with a null review in its list', async () => {
    const broken = { ...outcomeNode('PR_2'), reviews: { nodes: [null] } } as unknown as OutcomeNode;
    const r = await fetchPrOutcomes('t', ['PR_1', 'PR_2'], gql({ data: { rateLimit: rate, nodes: [outcomeNode('PR_1'), broken] } }));
    expect(r.nodes.map(n => n.id)).toEqual(['PR_1']);
  });

  it('leaves out a node with a null check run in a suite, which signalsOf would trip on', async () => {
    const good = outcomeNode('PR_2');
    const broken = { ...good, commits: { ...good.commits, nodes: good.commits.nodes.map(c => ({ commit: { ...c.commit, checkSuites: { ...c.commit.checkSuites, nodes: c.commit.checkSuites.nodes.map(st => ({ ...st, checkRuns: { nodes: [null] } })) } } })) } } as unknown as OutcomeNode;
    expect(broken.commits.nodes.some(c => c.commit.checkSuites.nodes.length > 0)).toBe(true);
    const r = await fetchPrOutcomes('t', ['PR_1', 'PR_2'], gql({ data: { rateLimit: rate, nodes: [outcomeNode('PR_1'), broken] } }));
    expect(r.nodes.map(n => n.id)).toEqual(['PR_1']);
  });

  it("is complete when the only errors are NOT_FOUND: a deleted PR, the rest whole", async () => {
    const r = await fetchPrOutcomes('t', ['PR_1', 'PR_9'], gql({ data: { rateLimit: rate, nodes: [outcomeNode('PR_1'), null] }, errors: [{ type: 'NOT_FOUND' }] }));
    expect(r.nodes.map(n => n.id)).toEqual(['PR_1']);
    expect(r.complete).toBe(true);
  });
});
