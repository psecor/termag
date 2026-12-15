import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()), boolVariation: vi.fn(async () => false), boolVariationForContext: vi.fn(async () => false) }));

import { blamedCommits, blameTargets, deletedRanges, BLAME_FILES } from './blame';
import { BLAME_TRIES, BlameRetries, blamePass, HourlyBudget, RETRY_MS, type BlameDeps } from './outcomeStore';
import { BlameIncompleteError, blamePassFailure, fetchBlame, fetchCommitFiles, isGoneCommit, isRateLimited, isRestRateLimited } from '../prAnalytics/github';
import { GithubApiError } from '../githubCredential';

const PATCH = [
  '@@ -10,6 +10,7 @@ function a() {',
  '   keep',
  '-  old one',
  '-  old two',
  '+  new',
  '   keep',
  '+  added',
  '   keep',
  '@@ -40,3 +41,2 @@',
  '   keep',
  '-  gone',
  '\\ No newline at end of file',
].join('\n');

describe('deletedRanges', () => {
  it("gives the old file's deleted and changed lines as ranges", () => {
    expect(deletedRanges(PATCH)).toEqual([[11, 12], [41, 41]]);
  });
  it('has none for a pure addition or no patch', () => {
    expect(deletedRanges('@@ -1,2 +1,3 @@\n a\n+b\n c')).toEqual([]);
    expect(deletedRanges(null)).toEqual([]);
  });
});

describe('blameTargets', () => {
  it('blames changed files by their old path, never added ones, boilerplate or pure additions', () => {
    const files = [
      { filename: 'src/a.ts', status: 'modified', patch: PATCH },
      { filename: 'src/new.ts', status: 'renamed', previous_filename: 'src/old.ts', patch: PATCH },
      { filename: 'src/added.ts', status: 'added', patch: '@@ -0,0 +1 @@\n+x' },
      { filename: 'package-lock.json', status: 'modified', patch: PATCH },
      { filename: 'docs/agents/gotchas.md', status: 'modified', patch: PATCH },
      { filename: 'backend/src/flags.ts', status: 'modified', patch: PATCH },
      { filename: 'src/only-adds.ts', status: 'modified', patch: '@@ -1,1 +1,2 @@\n a\n+b' },
    ];
    expect(blameTargets(files).map(t => t.path)).toEqual(['src/a.ts', 'src/old.ts']);
  });
  it(`blames ${BLAME_FILES} files at most`, () => {
    const many = Array.from({ length: BLAME_FILES + 5 }, (_, i) => ({ filename: `f${i}.ts`, status: 'modified', patch: PATCH }));
    expect(blameTargets(many)).toHaveLength(BLAME_FILES);
  });
});

describe('blamedCommits', () => {
  it('names the commits whose blame ranges overlap a deleted line', () => {
    const blame = new Map([['src/a.ts', [
      { startingLine: 1, endingLine: 10, commit: { oid: 'AAA' } },
      { startingLine: 11, endingLine: 11, commit: { oid: 'bbb' } },
      { startingLine: 12, endingLine: 30, commit: { oid: 'ccc' } },
      { startingLine: 31, endingLine: 50, commit: { oid: 'bbb' } },
    ]]]);
    expect(blamedCommits([{ path: 'src/a.ts', ranges: [[11, 12], [41, 41]] }], blame).sort()).toEqual(['bbb', 'ccc']);
  });
});

describe('blamePass', () => {
  const RATE = { remaining: 4000, limit: 5000, resetAt: '2026-11-25T07:00:00Z' };
  function fake(due: Array<{ id: string; repo: string; number: number; mergeSha: string; mergedAt: Date }>, prs: Array<{ id: string; repo: string; number: number; mergeSha: string; mergedAt: Date }>) {
    const links: Array<Record<string, unknown>> = [];
    const blamedAt = new Map<string, Date>();
    const db = {
      // The due query's one array parameter is the fixes still waiting out a failed try.
      $queryRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => { const waiting = values.find(Array.isArray) as string[] | undefined; return due.filter(d => !waiting?.includes(d.id)); },
      $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops),
      githubPr: { findMany: async ({ where }: { where: { repo: string; mergeSha: { in: string[] }; mergedAt: { lt: Date }; NOT: { id: string } } }) =>
        prs.filter(p => p.repo === where.repo && where.mergeSha.in.includes(p.mergeSha) && p.mergedAt < where.mergedAt.lt && p.id !== where.NOT.id).map(p => ({ repo: p.repo, number: p.number })) },
      githubPrLink: {
        deleteMany: async () => undefined,
        createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => { links.push(...data); },
      },
      githubPrOutcome: { update: async ({ where, data }: { where: { prId: string }; data: { blameAt: Date } }) => { blamedAt.set(where.prId, data.blameAt); } },
    };
    return { db: db as unknown as BlameDeps['db'], links, blamedAt };
  }
  const at = (d: string) => new Date(`2026-11-${d}T00:00:00Z`);
  const fix = { id: 'PR_9', repo: 'example-org/termag', number: 9, mergeSha: 'fff', mergedAt: at('20') };

  it("links a fix to the earlier PRs whose squash commits wrote the lines it changed", async () => {
    const f = fake([fix], [
      { id: 'PR_3', repo: 'example-org/termag', number: 3, mergeSha: 'ccc', mergedAt: at('10') },
      { id: 'PR_12', repo: 'example-org/termag', number: 12, mergeSha: 'bbb', mergedAt: at('21') }, // merged after the fix
    ]);
    const deps: BlameDeps = {
      db: f.db,
      commit: async () => ({ parent: 'ppp', files: [{ filename: 'src/a.ts', status: 'modified', patch: PATCH }] }),
      blame: async () => ({ blame: new Map([['src/a.ts', [{ startingLine: 1, endingLine: 20, commit: { oid: 'ccc' } }, { startingLine: 21, endingLine: 60, commit: { oid: 'bbb' } }]]]), rateLimit: RATE }),
      shouldPause: () => false,
      stopsPass: () => false,
      settles: () => false,
    };
    expect(await blamePass(deps, 5, Date.parse('2026-11-25T00:00:00Z'))).toEqual({ blamed: 1, rate: RATE, paused: false });
    expect(f.links).toEqual([{ fromPrId: 'PR_9', toRepo: 'example-org/termag', toNumber: 3, kind: 'fixes', source: 'blame', at: at('20') }]);
    expect(f.blamedAt.has('PR_9')).toBe(true);
  });

  it('blames no more fixes in an hour than its budget', async () => {
    const f = fake([fix], []);
    const deps: BlameDeps = { db: f.db, commit: async () => ({ parent: null, files: [] }), blame: async () => { throw new Error('unused'); }, shouldPause: () => false, stopsPass: () => false, settles: () => false };
    const budget = new HourlyBudget(1);
    const t = Date.parse('2026-11-25T00:00:00Z');
    expect((await blamePass(deps, 5, t, budget)).blamed).toBe(1);
    expect((await blamePass(deps, 5, t + 60_000, budget)).blamed).toBe(0);
  });

  it('marks a fix whose commit is gone as blamed, and stops for the rate limit', async () => {
    const f = fake([fix], []);
    const gone = new GithubApiError('GitHub commit read failed (HTTP 404)', 404);
    const broken = { db: f.db, commit: async () => { throw gone; }, blame: async () => { throw new Error('unused'); }, shouldPause: () => false, settles: isGoneCommit };
    await blamePass({ ...broken, stopsPass: () => false }, 5, Date.now(), new HourlyBudget(10), new BlameRetries());
    expect(f.blamedAt.has('PR_9')).toBe(true);
    const g = fake([fix], []);
    await expect(blamePass({ ...broken, db: g.db, stopsPass: () => true }, 5, Date.now(), new HourlyBudget(10), new BlameRetries())).rejects.toThrow('404');
    expect(g.blamedAt.has('PR_9')).toBe(false);
  });

  it('leaves a fix due after a transient error, tries it again after the wait, and gives up after its tries', async () => {
    const f = fake([fix], []);
    let reads = 0;
    const deps: BlameDeps = {
      db: f.db, commit: async () => { reads++; throw new GithubApiError('GitHub GraphQL failed (HTTP 502)', 502); },
      blame: async () => { throw new Error('unused'); }, shouldPause: () => false, stopsPass: isRateLimited, settles: isGoneCommit,
    };
    const retries = new BlameRetries();
    const budget = new HourlyBudget(100);
    let t = Date.parse('2026-11-25T00:00:00Z');
    expect(await blamePass(deps, 5, t, budget, retries)).toMatchObject({ blamed: 0 });
    expect(f.blamedAt.has('PR_9')).toBe(false);
    // Within the wait it isn't due; after it, it is.
    await blamePass(deps, 5, t + 60_000, budget, retries);
    expect(reads).toBe(1);
    for (let i = 1; i < BLAME_TRIES; i++) {
      t += RETRY_MS + 1;
      expect(f.blamedAt.has('PR_9')).toBe(false);
      await blamePass(deps, 5, t, budget, retries);
    }
    expect(reads).toBe(BLAME_TRIES);
    expect(f.blamedAt.has('PR_9')).toBe(true);
  });
});

describe('fetchCommitFiles', () => {
  const respond = (status: number, headers: Record<string, string>, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;

  it("reads a commit's parent and files, and REST's remaining budget", async () => {
    const r = await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(200, { 'x-ratelimit-remaining': '4321', 'x-ratelimit-reset': '1795590000' }, { parents: [{ sha: 'p1' }], files: [{ filename: 'a.ts', status: 'modified', patch: '' }] }));
    expect(r.parent).toBe('p1');
    expect(r.files).toHaveLength(1);
    expect(r.rateLimit).toMatchObject({ remaining: 4321, limit: 5000 });
  });

  it("throws a rate-limit error the ingester pauses for on REST's 403", async () => {
    const err = await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(403, { 'x-ratelimit-remaining': '0' }, { message: 'API rate limit exceeded' })).catch(e => e);
    expect(isRateLimited(err)).toBe(true);
    expect(isRestRateLimited(err)).toBe(true); // the ingester stops only the blame pass for it
    const denied = await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(403, { 'x-ratelimit-remaining': '4000' }, { message: 'Resource not accessible' })).catch(e => e);
    expect(isRateLimited(denied)).toBe(false);
  });

  it("takes every 429, and a 403 that says it's the secondary limit, as REST's rate limit", async () => {
    const bare = await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(429, {}, {})).catch(e => e);
    expect(isRestRateLimited(bare)).toBe(true);
    const secondary = await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(403, { 'x-ratelimit-remaining': '4000' }, { message: 'You have exceeded a secondary rate limit.' })).catch(e => e);
    expect(isRestRateLimited(secondary)).toBe(true);
  });

  it('says a commit GitHub has no more is gone, and nothing else', async () => {
    expect(isGoneCommit(await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(404, {}, { message: 'Not Found' })).catch(e => e))).toBe(true);
    expect(isGoneCommit(await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(422, {}, { message: 'No commit found' })).catch(e => e))).toBe(true);
    expect(isGoneCommit(await fetchCommitFiles('t', 'example-org/termag', 'abc', respond(500, {}, {})).catch(e => e))).toBe(false);
    expect(isGoneCommit(new GithubApiError('GitHub GraphQL failed (HTTP 404)', 404))).toBe(false);
  });
});

describe('fetchBlame', () => {
  const RATE = { remaining: 4000, limit: 5000, resetAt: '2026-11-25T07:00:00Z' };
  const answer = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const ranges = [{ startingLine: 1, endingLine: 3, commit: { oid: 'ccc' } }];

  it("reads each file's ranges, and a file GitHub has nothing for as empty", async () => {
    const r = await fetchBlame('t', 'example-org/termag', 'ppp', ['a.ts', 'b.png'], answer({ data: { rateLimit: RATE, repository: { object: { f0: { ranges }, f1: null } } } }));
    expect(r.blame.get('a.ts')).toEqual(ranges);
    expect(r.blame.get('b.png')).toEqual([]);
  });

  it('throws on errors beside the data, so a fix is never marked blamed on part of an answer', async () => {
    const partial = await fetchBlame('t', 'example-org/termag', 'ppp', ['a.ts', 'b.ts'], answer({
      data: { rateLimit: RATE, repository: { object: { f0: { ranges }, f1: null } } },
      errors: [{ type: 'TIMEOUT', message: 'timed out' }],
    })).catch(e => e);
    expect(partial).toBeInstanceOf(GithubApiError);
    expect(partial.rateLimit).toEqual(RATE); // the reserve check still sees the balance
    expect(isGoneCommit(partial)).toBe(false); // tried again later
    expect(isRateLimited(partial)).toBe(false);
    const limited = await fetchBlame('t', 'example-org/termag', 'ppp', ['a.ts'], answer({ data: { rateLimit: RATE, repository: null }, errors: [{ type: 'RATE_LIMITED' }] })).catch(e => e);
    expect(isRateLimited(limited)).toBe(true); // stops the pass
  });
});

describe('blamePass and the REST reserve', () => {
  it("pauses on the GraphQL balance a partial blame reported, before the next fix", async () => {
    const at = new Date('2026-11-20T00:00:00Z');
    const due = [{ id: 'PR_9', repo: 'example-org/termag', number: 9, mergeSha: 'f9', mergedAt: at }, { id: 'PR_8', repo: 'example-org/termag', number: 8, mergeSha: 'f8', mergedAt: at }];
    const db = { $queryRaw: async () => due, $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops), githubPr: { findMany: async () => [] }, githubPrLink: { deleteMany: async () => undefined, createMany: async () => undefined }, githubPrOutcome: { update: async () => undefined } } as unknown as BlameDeps['db'];
    let blames = 0;
    const low = { remaining: 10, limit: 5000, resetAt: '2026-11-25T07:00:00Z' };
    const r = await blamePass({
      db, commit: async () => ({ parent: 'p', files: [{ filename: 'a.ts', status: 'modified', patch: PATCH }] }),
      blame: async () => { blames++; throw new BlameIncompleteError('GitHub GraphQL blame incomplete: TIMEOUT', low); },
      shouldPause: rate => !!rate && rate.remaining < 100, stopsPass: () => false, settles: () => false,
    }, 5, Date.parse('2026-11-25T00:00:00Z'), new HourlyBudget(10), new BlameRetries());
    expect(r).toMatchObject({ blamed: 0, paused: true, rate: low });
    expect(blames).toBe(1);
  });

  it('stops before the next fix once REST falls under the reserve, without pausing the ingester', async () => {
    const at = new Date('2026-11-20T00:00:00Z');
    const due = [{ id: 'PR_9', repo: 'example-org/termag', number: 9, mergeSha: 'f9', mergedAt: at }, { id: 'PR_8', repo: 'example-org/termag', number: 8, mergeSha: 'f8', mergedAt: at }];
    const db = { $queryRaw: async () => due, $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops), githubPr: { findMany: async () => [] }, githubPrLink: { deleteMany: async () => undefined, createMany: async () => undefined }, githubPrOutcome: { update: async () => undefined } } as unknown as BlameDeps['db'];
    let reads = 0;
    const r = await blamePass({
      db, commit: async () => { reads++; return { parent: null, files: [], rateLimit: { remaining: 10, limit: 5000, resetAt: '' } }; },
      blame: async () => { throw new Error('unused'); }, shouldPause: rate => !!rate && rate.remaining < 100, stopsPass: () => false, settles: () => false,
    }, 5, Date.parse('2026-11-25T00:00:00Z'), new HourlyBudget(10));
    expect(r).toMatchObject({ blamed: 1, paused: false });
    expect(reads).toBe(1);
  });
});

describe('blamePassFailure', () => {
  it("pauses by the reset a partial blame reported, not an earlier one, and lets REST's own limit end only the pass", async () => {
    const reported = { remaining: 0, limit: 5000, resetAt: '2026-11-25T07:00:00Z' };
    const answer = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
    const limited = await fetchBlame('t', 'example-org/termag', 'ppp', ['a.ts'], answer({ data: { rateLimit: reported, repository: null }, errors: [{ type: 'RATE_LIMITED' }] })).catch(e => e);
    expect(blamePassFailure(limited)).toEqual({ blamed: 0, rate: reported, paused: true });
    const rest = await fetchCommitFiles('t', 'example-org/termag', 'f9', (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch).catch(e => e);
    expect(isRestRateLimited(rest)).toBe(true);
    expect(blamePassFailure(rest)).toEqual({ blamed: 0, rate: null, paused: false });
    expect(blamePassFailure(new Error('socket hang up'))).toEqual({ blamed: 0, rate: null, paused: false });
  });
});
