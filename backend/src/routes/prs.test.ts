import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

// The route's own wiring only: GitHub, the boxes and the database are behind
// PipelineDeps, so nothing here reaches the network.
vi.mock('../db', () => ({ prisma: {} }));
vi.mock('../services/agentRegistry', () => ({ connectedOwnedBoxes: () => [], isProjectAgentConnected: () => false, sendForProject: vi.fn() }));
vi.mock('../services/credentialStore', () => ({ githubTokenSource: async () => null }));
vi.mock('../middleware/auth', () => ({
  requireAuth: (req: { headers: Record<string, string>; user?: unknown }, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) => {
    if (!req.headers['x-test-user']) { res.status(401).json({ error: 'Unauthorized' }); return; }
    req.user = { id: req.headers['x-test-user'] };
    next();
  },
  requireAuthOrAgentToken: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'u1' }; next(); },
}));

const { prsRouter, prWorkstreamProvider, prWorkstreamCopy, prWorkstreamFor, prWorkstreamOwnBranch, loadPipeline, termagDeploys, pipelineNotes, withJustOpened, _resetPipelineMemos, _resetReleaseLookups, _releaseBackgroundCount, mergedReleases } = await import('./prs');
const { GithubLoadTally, GithubRateLimitError, _resetGithubGates, gateFor } = await import('../services/githubGate');
const { _resetContainmentCache, commitContains, compareCommits, flushCommitFacts, resolveCommit, useCommitFactStore } = await import('../services/prPipelineGithub');
const { memoryCommitFacts } = await import('../services/githubCommitFacts');
const { GithubApiError } = await import('../services/githubCredential');
const { GithubRetryableError, GithubTimeoutError, searchPrs } = await import('../services/prPipelineGithub');
const { deferredUntil } = await import('../services/prDeferrals');
type Deps = Parameters<typeof loadPipeline>[2] & object;
type Merged = Parameters<typeof termagDeploys>[1][number];

const TOKEN_A = 'gho_' + 'a'.repeat(36);
const TOKEN_B = 'gho_' + 'b'.repeat(36);
const PROD = 'a1'.repeat(20);
const MERGE = 'b2'.repeat(20);

function mergedPr(over: Partial<Merged> = {}): Merged {
  return {
    repo: 'example-org/termag', number: 7, title: 'm', url: 'u', author: 'me', headRefName: 'done', baseRefName: 'main',
    mergedAt: '2026-10-08T00:00:00Z', mergedBy: 'me', mergeCommit: MERGE, files: ['backend/x.ts'], ...over,
  };
}

function deps(over: Partial<Deps> = {}): Deps {
  return {
    search: vi.fn(async () => ({ viewer: 'me', authored: [], reviewRequested: [], merged: [], truncated: [] })),
    branches: vi.fn(async () => ({ branches: [], workstreams: [], offline: 0, outdatedAgent: 0, failed: 0 })),
    version: vi.fn(async () => ({ sha: PROD, source: 'git' as const })),
    contains: vi.fn(async () => true),
    mergedHeads: vi.fn(async () => ({ merged: new Set<string>(), checked: new Set<string>() })),
    boxCommits: () => [],
    orchestratorImage: vi.fn(async () => null),
    bakeRuns: vi.fn(async () => []),
    now: () => new Date('2026-10-09T12:00:00Z'),
    ...over,
  };
}

let server: Server;
let base: string;
let current: { deps: Deps; token: string | null; actions: Actions; deferrals: Store; links: Links; createWorkstream: CreateWs };

type Store = NonNullable<Parameters<typeof prsRouter>[3]>;
/** An in-memory deferral store, by user then key. */
function store(): Store & { rows: Map<string, Map<string, string>> } {
  const rows = new Map<string, Map<string, string>>();
  const of = (u: string) => { if (!rows.has(u)) rows.set(u, new Map()); return rows.get(u)!; };
  return {
    rows,
    list: vi.fn(async (u: string, now: Date) => [...of(u)].filter(([, until]) => Date.parse(until) > now.getTime()).map(([key, until]) => ({ key, until }))),
    // The real store's rule: a running deferral is extended from its end (deferredUntil).
    defer: vi.fn(async (u: string, input: { key: string; days: number }, now: Date) => {
      const current = of(u).get(input.key);
      const until = deferredUntil(current ? new Date(current) : null, input.days, now).toISOString();
      of(u).set(input.key, until);
      return { key: input.key, until };
    }),
    undefer: vi.fn(async (u: string, key: string) => { of(u).delete(key); }),
  };
}

type Links = NonNullable<Parameters<typeof prsRouter>[4]>;
type CreateWs = NonNullable<Parameters<typeof prsRouter>[5]>;
const WS_LINK = { projectId: 'p1', projectName: 'termag', workstream: 'termag-pr-dash' };
/** An in-memory link store: one workstream (p1/termag-pr-dash) belongs to u1, with the real store's precedence. */
function linkStore(): Links & { rows: Map<string, { repo: string; number: number; source: 'created' | 'branch' | 'manual' }> } {
  const rows = new Map<string, { repo: string; number: number; source: 'created' | 'branch' | 'manual' }>();
  return {
    rows,
    list: vi.fn(async (u: string) => (u === 'u1' ? [...rows.values()].map(r => ({ ...r, workstream: WS_LINK })) : [])),
    record: vi.fn(async (u: string, pr: { repo: string; number: number }, at: { projectId: string; workstream: string }, source: 'created' | 'branch' | 'manual') => {
      if (u !== 'u1' || at.projectId !== 'p1' || at.workstream !== 'termag-pr-dash') return false;
      const key = `${pr.repo.toLowerCase()}#${pr.number}`;
      if (!rows.has(key) || source === 'manual') rows.set(key, { repo: pr.repo.toLowerCase(), number: pr.number, source });
      return true;
    }),
    detach: vi.fn(async (_u: string, pr: { repo: string; number: number }) => { rows.delete(`${pr.repo.toLowerCase()}#${pr.number}`); }),
  };
}

type Actions = NonNullable<Parameters<typeof prsRouter>[2]>;
function actions(over: Partial<Actions> = {}): Actions {
  return {
    overview: vi.fn(async (_t, ref) => ({ repo: `${ref.owner}/${ref.name}`, number: ref.number, title: 'PR' }) as never),
    review: vi.fn(async () => ({ id: 1, state: 'APPROVED', url: null })),
    merge: vi.fn(async () => ({ merged: true, sha: 'd'.repeat(40), autoMerge: false, message: null })),
    rerun: vi.fn(async () => ({ rerun: [{ runId: 1, workflow: 'ci' }], refused: [], other: [] })),
    reviewers: vi.fn(async () => ({ users: ['bob'], teams: [] })),
    comment: vi.fn(async () => ({ url: 'https://github.com/c/1' })),
    bake: vi.fn(async () => undefined),
    head: vi.fn(async () => ({ state: 'OPEN' as const, branch: 'feat/pr-defer', sameRepo: true, headOid: 'a'.repeat(40) })),
    ...over,
  };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // The router is built once; each test swaps what it reads through `current`.
  const proxy: Deps = {
    search: (...a) => current.deps.search(...a),
    branches: (...a) => current.deps.branches(...a),
    version: () => current.deps.version(),
    contains: (...a) => current.deps.contains(...a),
    mergedHeads: (...a) => current.deps.mergedHeads(...a),
    boxCommits: () => current.deps.boxCommits(),
    orchestratorImage: () => current.deps.orchestratorImage(),
    bakeRuns: (...a) => current.deps.bakeRuns(...a),
    now: () => current.deps.now(),
  };
  app.use('/api', prsRouter(proxy, async () => current.token, {
    overview: (...a) => current.actions.overview(...a),
    review: (...a) => current.actions.review(...a),
    merge: (...a) => current.actions.merge(...a),
    rerun: (...a) => current.actions.rerun(...a),
    reviewers: (...a) => current.actions.reviewers(...a),
    comment: (...a) => current.actions.comment(...a),
    bake: (...a) => current.actions.bake(...a),
    head: (...a) => current.actions.head(...a),
  }, {
    list: (...a) => current.deferrals.list(...a),
    defer: (...a) => current.deferrals.defer(...a),
    undefer: (...a) => current.deferrals.undefer(...a),
  }, {
    list: (...a) => current.links.list(...a),
    record: (...a) => current.links.record(...a),
    detach: (...a) => current.links.detach(...a),
  }, (...a) => current.createWorkstream(...a)));
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
afterAll(() => { server.close(); });
// Unpaced: these tests are about the pipeline, not the token's pace (githubGate.test.ts).
beforeEach(() => { _resetPipelineMemos(); _resetGithubGates(Infinity); current = { deps: deps(), token: TOKEN_A, actions: actions(), deferrals: store(), links: linkStore(), createWorkstream: vi.fn(async (_u, _p, input) => ({ status: 201, body: { id: 'w9', name: input.name, branch: input.branch } })) }; });

const get = (path: string, user = 'u1') => fetch(`${base}${path}`, { headers: user ? { 'x-test-user': user } : {} });

describe('GET /api/prs', () => {
  it('needs a signed-in user', async () => {
    expect((await get('/prs', '')).status).toBe(401);
  });
  it('without a GitHub token answers connected: false and reads nothing', async () => {
    current.token = null;
    const res = await get('/prs');
    expect(await res.json()).toEqual({ connected: false });
    expect(current.deps.search).not.toHaveBeenCalled();
  });
  it('answers the lanes', async () => {
    const body = await (await get('/prs')).json();
    expect(body).toMatchObject({ connected: true, viewer: 'me', prod: { sha: PROD, source: 'git' }, notes: [], mergedWindowDays: 14 });
    expect(body.lanes.map((l: { id: string }) => l.id)).toContain('needs_my_review');
  });
  it('maps a rejected token to a 502 that says to reconnect, without the token', async () => {
    current.deps = deps({ search: vi.fn(async () => { throw new GithubApiError('GitHub search failed (HTTP 401)', 401); }) });
    const res = await get('/prs');
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).toContain('Reconnect GitHub in Settings');
    expect(text).not.toContain(TOKEN_A);
  });
  it('passes other GitHub failures through as a 502', async () => {
    current.deps = deps({ search: vi.fn(async () => { throw new GithubApiError('GitHub search failed: bad query', 502); }) });
    const res = await get('/prs');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('GitHub search failed: bad query');
  });
  it('does not word a generic GitHub failure as a timeout', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    current.deps = deps({ search: vi.fn(async () => { throw new GithubRetryableError('GitHub search failed: Something went wrong while executing your query', 502); }) });
    const res = await get('/prs');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('GitHub search failed: Something went wrong while executing your query');
    warn.mockRestore();
  });
  it('says a GitHub timeout is one (504), and logs every failure with the user', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    current.deps = deps({ search: vi.fn(async () => { throw new GithubTimeoutError('GitHub search failed (HTTP 504)', 504); }) });
    const res = await get('/prs');
    expect(res.status).toBe(504);
    expect((await res.json()).error).toBe('GitHub timed out listing your pull requests. It retries in a minute.');
    expect(warn.mock.calls.map(c => String(c[0])).some(m => m.startsWith('[PRS] ') && m.includes('HTTP 504'))).toBe(true);
    expect(warn.mock.calls.map(c => String(c[0])).join('\n')).not.toContain(TOKEN_A);
    warn.mockRestore();
  });
  // 2026-12-02 22:40–23:07 UTC: connections to api.github.com timed out, fetch rejected with a bare
  // `TypeError: fetch failed`, and one search's failure answered the whole list with a 500.
  describe('when GitHub stops answering one of its searches', () => {
    const connectTimeout = () => new TypeError('fetch failed', {
      cause: Object.assign(new Error('Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms)'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    });
    /** The real searches over a fake GitHub that never connects for the operations in `down`. */
    const github = (down: string[]) => (async (_url: string, init?: RequestInit) => {
      const op = /query (\w+)/.exec(JSON.parse(String(init?.body)).query)![1];
      if (down.includes(op)) throw connectTimeout();
      const pr = (n: number) => ({
        number: n, title: `PR ${n}`, url: `https://github.com/example-org/termag/pull/${n}`, isDraft: false, updatedAt: '2026-10-09T01:00:00Z',
        headRefName: `b${n}`, baseRefName: 'main', author: { login: op === 'Review' ? 'alice' : 'me' }, repository: { nameWithOwner: 'example-org/termag' },
        reviewRequests: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
      });
      const nodes = op === 'Authored' ? [pr(1)] : op === 'Review' ? [pr(2)] : [];
      return new Response(JSON.stringify({ data: { viewer: { login: 'me' }, search: { issueCount: nodes.length, nodes, pageInfo: { hasNextPage: false } } } }));
    }) as unknown as typeof fetch;
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => { warn.mockRestore(); });

    it('answers the searches that did answer, and says which part is missing', async () => {
      current.deps = deps({ search: (token, now) => searchPrs(token, now, github(['Review'])) });
      const res = await get('/prs');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.incomplete).toEqual(['review']);
      expect(body.notes).toContain('GitHub did not answer for the pull requests that ask for your review: they may be missing from this list until the next read.');
      const rows = body.lanes.flatMap((l: { rows: { number: number }[] }) => l.rows).map((r: { number: number }) => r.number);
      expect(rows).toContain(1);
      expect(rows).not.toContain(2);
      // Logged with the reason, not just the class name, and never the token.
      const logged = warn.mock.calls.map(c => String(c[0])).join('\n');
      expect(logged).toContain('UND_ERR_CONNECT_TIMEOUT');
      expect(logged).not.toContain(TOKEN_A);
    });
    it('is a 504 that says GitHub did not answer, not a 500, when no search answers', async () => {
      current.deps = deps({ search: (token, now) => searchPrs(token, now, github(['Authored', 'Review', 'Merged'])) });
      const res = await get('/prs');
      expect(res.status).toBe(504);
      expect((await res.json()).error).toBe('GitHub did not answer in time. Try again in a minute.');
    });
    it("still answers when the boxes' branches cannot be read", async () => {
      current.deps = deps({ branches: vi.fn(async () => { throw new TypeError("Cannot read properties of undefined (reading 'findMany')"); }) });
      const res = await get('/prs');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.incomplete).toEqual(['branches']);
      expect(body.notes.join(' ')).toContain("branches could not be read");
      expect(warn.mock.calls.map(c => String(c[0])).join('\n')).toContain("reading 'findMany'");
    });
    it('answers incomplete: [] when everything was read', async () => {
      expect((await (await get('/prs')).json()).incomplete).toEqual([]);
    });
    it('does not offer Needs a PR for a pushed branch while the authored search is unread', async () => {
      current.deps = deps({
        search: (token, now) => searchPrs(token, now, github(['Authored'])),
        branches: vi.fn(async () => ({
          branches: [{
            repo: 'example-org/termag', branch: 'feat-x', baseBranch: 'main', aheadOfBase: 2, pushed: true, dirty: false, lastCommitAt: null,
            workstream: { projectId: 'p1', projectName: 'termag', workstream: 'feat-x' },
          }],
          workstreams: [], offline: 0, outdatedAgent: 0, failed: 0,
        })),
      });
      const body = await (await get('/prs')).json();
      expect(body.incomplete).toEqual(['authored']);
      // The branch's PR may be one GitHub did not list: it is not filed as needing one.
      const branchLanes = body.lanes.flatMap((l: { rows: { kind: string; lane: string }[] }) => l.rows.filter(r => r.kind === 'branch').map(r => r.lane));
      expect(branchLanes).not.toContain('needs_pr');
    });
    it('keeps an unchecked pushed branch out of Needs a PR when the merged search is unread', async () => {
      const branches = vi.fn(async () => ({
        branches: [{
          repo: 'example-org/termag', branch: 'shipped', baseBranch: 'main', aheadOfBase: 2, pushed: true, dirty: false, lastCommitAt: null,
          workstream: { projectId: 'p1', projectName: 'termag', workstream: 'shipped' },
        }],
        workstreams: [], offline: 0, outdatedAgent: 0, failed: 0,
      }));
      const branchLanes = (body: { lanes: { rows: { kind: string; lane: string }[] }[] }) =>
        body.lanes.flatMap(l => l.rows.filter(r => r.kind === 'branch').map(r => r.lane));
      // The merged-head lookup could not answer: the branch's PR may already have merged, so
      // Needs a PR would offer to open it again. The list says the attention count may be short.
      current.deps = deps({
        search: (token, now) => searchPrs(token, now, github(['Merged'])),
        branches,
        mergedHeads: vi.fn(async () => null),
      });
      const unread = await (await get('/prs')).json();
      expect(unread.incomplete).toEqual(['merged', 'merged_heads']);
      expect(branchLanes(unread)).not.toContain('needs_pr');
      expect(unread.notes.join(' ')).toContain('is not shown in Needs a PR');
      // Answered for the head without a merged PR: Needs a PR is true, and only the merges are missing.
      current.deps = deps({
        search: (token, now) => searchPrs(token, now, github(['Merged'])),
        branches,
        mergedHeads: vi.fn(async () => ({ merged: new Set<string>(), checked: new Set(['example-org/termag:shipped']) })),
      });
      const checked = await (await get('/prs?refresh=1')).json();
      expect(checked.incomplete).toEqual(['merged']);
      expect(branchLanes(checked)).toContain('needs_pr');
    });
    it('does not call a branch the answered search covers a coverage gap', async () => {
      // The authored search answered with a PR for this head, so assignLanes drops the branch
      // row before Needs a PR: nothing is withheld, and the attention count stays exact.
      current.deps = deps({
        search: (token, now) => searchPrs(token, now, github(['Merged'])),
        branches: vi.fn(async () => ({
          branches: [{
            repo: 'example-org/termag', branch: 'b1', baseBranch: 'main', aheadOfBase: 2, pushed: true, dirty: false, lastCommitAt: null,
            workstream: { projectId: 'p1', projectName: 'termag', workstream: 'b1' },
          }],
          workstreams: [], offline: 0, outdatedAgent: 0, failed: 0,
        })),
        mergedHeads: vi.fn(async () => null),
      });
      const body = await (await get('/prs')).json();
      expect(body.incomplete).toEqual(['merged']);
      expect(body.notes.join(' ')).not.toContain('is not shown in Needs a PR');
    });
    it('does not treat a same-named branch in another repository as covered', async () => {
      // The answered authored PR is example-org/termag#b1; this pushed branch is b1 in another
      // repo, which assignLanes does not cover by it: the merged-head gap still counts.
      current.deps = deps({
        search: (token, now) => searchPrs(token, now, github(['Merged'])),
        branches: vi.fn(async () => ({
          branches: [{
            repo: 'example-org/webapp', branch: 'b1', baseBranch: 'main', aheadOfBase: 2, pushed: true, dirty: false, lastCommitAt: null,
            workstream: { projectId: 'p2', projectName: 'webapp', workstream: 'b1' },
          }],
          workstreams: [], offline: 0, outdatedAgent: 0, failed: 0,
        })),
        mergedHeads: vi.fn(async () => null),
      });
      const body = await (await get('/prs')).json();
      expect(body.incomplete).toEqual(['merged', 'merged_heads']);
      expect(body.notes.join(' ')).toContain('is not shown in Needs a PR');
    });
  });

  it('memoizes per user, and a replaced token starts over', async () => {
    await get('/prs'); await get('/prs');
    expect(current.deps.search).toHaveBeenCalledTimes(1);
    current.token = TOKEN_B;
    await get('/prs');
    expect(current.deps.search).toHaveBeenCalledTimes(2);
    expect(vi.mocked(current.deps.search).mock.calls[1][0]).toBe(TOKEN_B);
    await get('/prs', 'u2');
    expect(current.deps.search).toHaveBeenCalledTimes(3);
  });

  it('?refresh=1 reads GitHub again after a partial answer, where an ordinary poll serves the memo', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let reads = 0;
      current.deps = deps({
        search: vi.fn(async () => {
          reads++;
          // The review search did not answer on the first read; GitHub is back on the second.
          return reads === 1
            ? { viewer: 'me', authored: [], reviewRequested: [], merged: [], truncated: [], checksMissing: 0, failed: ['review' as const] }
            : { viewer: 'me', authored: [], reviewRequested: [], merged: [], truncated: [], checksMissing: 0 };
        }),
      });
      expect((await (await get('/prs')).json()).incomplete).toEqual(['review']);
      // A poll keeps the memo's partial answer: no new GitHub read within its window.
      expect((await (await get('/prs')).json()).incomplete).toEqual(['review']);
      expect(current.deps.search).toHaveBeenCalledTimes(1);
      // "Try again" asks again and waits for the fresh read, which is complete.
      const body = await (await get('/prs?refresh=1')).json();
      expect(current.deps.search).toHaveBeenCalledTimes(2);
      expect(body.incomplete).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

const post = (path: string, body: unknown, user = 'u1') => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
  body: JSON.stringify(body),
});

describe('GET /api/prs/:owner/:repo/:number', () => {
  it('reads the PR with the user\'s token', async () => {
    const res = await get('/prs/example-org/termag/9');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ repo: 'example-org/termag', number: 9 });
    expect(current.actions.overview).toHaveBeenCalledWith(TOKEN_A, { owner: 'example-org', name: 'termag', number: 9 });
  });
  it('reads a repository outside the pipeline orgs (a review group member), with the user\'s own token', async () => {
    // Writes stay with the orgs: see the review and merge tests.
    const res = await get('/prs/someone/else/9');
    expect(res.status).toBe(200);
    expect(current.actions.overview).toHaveBeenCalledWith(TOKEN_A, { owner: 'someone', name: 'else', number: 9 });
  });
  it('answers 409 with no GitHub token', async () => {
    current.token = null;
    expect((await get('/prs/example-org/termag/9')).status).toBe(409);
  });
  it('never passes GitHub\'s 401 through, and keeps a 404', async () => {
    current.actions = actions({ overview: vi.fn(async () => { throw new GithubApiError('x', 401); }) });
    const res = await get('/prs/example-org/termag/9');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain('Reconnect GitHub');
    current.actions = actions({ overview: vi.fn(async () => { throw new GithubApiError('no such PR', 404); }) });
    expect((await get('/prs/example-org/termag/9')).status).toBe(404);
  });
});

describe('POST /api/prs/:owner/:repo/:number/review', () => {
  it('needs a signed-in user', async () => {
    expect((await post('/prs/example-org/termag/9/review', { event: 'APPROVE' }, '')).status).toBe(401);
  });
  it('submits the review and makes the next list read afresh', async () => {
    await get('/prs');
    const res = await post('/prs/example-org/termag/9/review', { event: 'COMMENT', body: 'nice' });
    expect(res.status).toBe(200);
    expect(current.actions.review).toHaveBeenCalledWith(TOKEN_A, { owner: 'example-org', name: 'termag', number: 9 }, { event: 'COMMENT', body: 'nice' });
    await get('/prs');
    expect(current.deps.search).toHaveBeenCalledTimes(2);
  });
  it('refuses a comment with no text before calling GitHub', async () => {
    const res = await post('/prs/example-org/termag/9/review', { event: 'COMMENT', body: '' });
    expect(res.status).toBe(400);
    expect(current.actions.review).not.toHaveBeenCalled();
  });
  it('passes GitHub\'s 422 reason through', async () => {
    current.actions = actions({ review: vi.fn(async () => { throw new GithubApiError('GitHub refused the review: Can not approve your own pull request', 422); }) });
    const res = await post('/prs/example-org/termag/9/review', { event: 'APPROVE' });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain('Can not approve your own pull request');
  });
});

describe('POST /api/prs/:owner/:repo/:number/merge', () => {
  const sha = 'c'.repeat(40);
  it('merges now and makes the next list read afresh', async () => {
    await get('/prs');
    const res = await post('/prs/example-org/termag/9/merge', { mode: 'now', method: 'SQUASH', sha });
    expect(res.status).toBe(200);
    expect(current.actions.merge).toHaveBeenCalledWith(TOKEN_A, { owner: 'example-org', name: 'termag', number: 9 }, { mode: 'now', method: 'SQUASH', sha });
    await get('/prs');
    expect(current.deps.search).toHaveBeenCalledTimes(2);
  });
  it('refuses a merge with no pinned sha before calling GitHub', async () => {
    expect((await post('/prs/example-org/termag/9/merge', { mode: 'now', method: 'SQUASH' })).status).toBe(400);
    expect(current.actions.merge).not.toHaveBeenCalled();
  });
  it('keeps GitHub\'s 405 and 409', async () => {
    current.actions = actions({ merge: vi.fn(async () => { throw new GithubApiError('GitHub refused the merge: Head branch was modified', 409); }) });
    const res = await post('/prs/example-org/termag/9/merge', { mode: 'now', method: 'SQUASH', sha });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('Head branch was modified');
    current.actions = actions({ merge: vi.fn(async () => { throw new GithubApiError('not mergeable', 405); }) });
    expect((await post('/prs/example-org/termag/9/merge', { mode: 'now', method: 'SQUASH', sha })).status).toBe(405);
  });
});

describe('POST /api/prs/:owner/:repo/:number/rerun-failed', () => {
  it('re-runs with the user\'s token and makes the next list read afresh', async () => {
    await get('/prs');
    const res = await post('/prs/example-org/termag/9/rerun-failed', {});
    expect(await res.json()).toEqual({ rerun: [{ runId: 1, workflow: 'ci' }], refused: [], other: [] });
    expect(current.actions.rerun).toHaveBeenCalledWith(TOKEN_A, { owner: 'example-org', name: 'termag', number: 9 });
    await get('/prs');
    expect(current.deps.search).toHaveBeenCalledTimes(2);
  });
  it('passes "nothing to re-run" through as a 422', async () => {
    current.actions = actions({ rerun: vi.fn(async () => { throw new GithubApiError('No failed checks on the latest commit', 422); }) });
    const res = await post('/prs/example-org/termag/9/rerun-failed', {});
    expect(res.status).toBe(422);
  });
});

describe('POST reviewers and comment', () => {
  it('re-requests reviews and makes the next list read afresh', async () => {
    await get('/prs');
    const res = await post('/prs/example-org/termag/9/reviewers', { users: ['@bob'] });
    expect(await res.json()).toEqual({ users: ['bob'], teams: [] });
    expect(current.actions.reviewers).toHaveBeenCalledWith(TOKEN_A, { owner: 'example-org', name: 'termag', number: 9 }, { users: ['bob'], teams: [] });
    await get('/prs');
    expect(current.deps.search).toHaveBeenCalledTimes(2);
  });
  it('refuses an empty reviewer list before calling GitHub', async () => {
    expect((await post('/prs/example-org/termag/9/reviewers', {})).status).toBe(400);
    expect(current.actions.reviewers).not.toHaveBeenCalled();
  });
  it('posts a comment, and refuses an empty one', async () => {
    expect(await (await post('/prs/example-org/termag/9/comment', { body: '@bob ping' })).json()).toEqual({ url: 'https://github.com/c/1' });
    expect(current.actions.comment).toHaveBeenCalledWith(TOKEN_A, { owner: 'example-org', name: 'termag', number: 9 }, '@bob ping');
    expect((await post('/prs/example-org/termag/9/comment', { body: '' })).status).toBe(400);
  });
});

describe('the deploy stage', () => {
  it('asks for bakes in flight only while a merge waits on one, and answers the image', async () => {
    const image = { sha: 'e5'.repeat(20), createdAt: '2026-10-09T11:00:00Z' };
    const d = deps({ orchestratorImage: vi.fn(async () => image), bakeRuns: vi.fn(async () => [{ url: 'r', status: 'in_progress', event: 'schedule', createdAt: null }]) });
    const idle = await loadPipeline('u1', TOKEN_A, d);
    expect(d.bakeRuns).not.toHaveBeenCalled();
    expect(idle.deploy).toEqual({ image, bakes: null, workflowUrl: 'https://github.com/example-org/termag/actions/workflows/publish-ami.yml' });
    const waiting = deps({
      ...d,
      search: vi.fn(async () => ({ viewer: 'me', authored: [], reviewRequested: [], merged: [mergedPr()], truncated: [] })),
      contains: vi.fn(async () => false),
    });
    const got = await loadPipeline('u1', TOKEN_A, waiting);
    expect(d.bakeRuns).toHaveBeenCalledWith(TOKEN_A);
    expect(got.deploy.bakes).toHaveLength(1);
  });
  it('POST /prs/bake dispatches as the user and answers 202', async () => {
    const res = await post('/prs/bake', {});
    expect(res.status).toBe(202);
    expect(current.actions.bake).toHaveBeenCalledWith(TOKEN_A);
  });
  it('POST /prs/bake keeps GitHub\'s 403 and needs a token', async () => {
    current.actions = actions({ bake: vi.fn(async () => { throw new GithubApiError('GitHub did not start the bake: no access', 403); }) });
    expect((await post('/prs/bake', {})).status).toBe(403);
    current.token = null;
    expect((await post('/prs/bake', {})).status).toBe(409);
  });
});

describe('GET /api/version', () => {
  it('answers the running commit', async () => {
    expect(await (await get('/version')).json()).toEqual({ sha: PROD, source: 'git' });
  });
});

describe('loadPipeline', () => {
  it("asks for merged heads only for branch rows, as the viewer", async () => {
    const branch = {
      repo: 'example-org/termag', branch: 'feat', baseBranch: 'main', aheadOfBase: 1, pushed: true, dirty: false, lastCommitAt: null,
      workstream: { projectId: 'p1', projectName: 'termag', workstream: 'feat' },
    };
    const d = deps({
      branches: vi.fn(async () => ({ branches: [branch, { ...branch, branch: 'main' }], workstreams: [], offline: 0, outdatedAgent: 0, failed: 0 })),
      mergedHeads: vi.fn(async () => ({ merged: new Set(['example-org/termag:feat']), checked: new Set(['example-org/termag:feat']) })),
    });
    const got = await loadPipeline('u1', TOKEN_A, d);
    expect(d.mergedHeads).toHaveBeenCalledWith(TOKEN_A, 'me', [{ repo: 'example-org/termag', branch: 'feat' }]);
    expect(got.lanes.find(l => l.id === 'needs_pr')?.rows).toEqual([]);
  });
  it('says which repository each workstream is a checkout of, for the Attach picker', async () => {
    const got = await loadPipeline('u1', TOKEN_A, deps({
      branches: vi.fn(async () => ({ branches: [], workstreams: [
        { projectId: 'p1', projectName: 'termag', workstream: 'main', branch: 'main', repo: 'example-org/termag' },
        { projectId: 'p2', projectName: 'notes', workstream: 'main', branch: 'main', repo: null },
      ], offline: 0, outdatedAgent: 0, failed: 0 })),
    }));
    expect(got.checkouts).toEqual([{ projectId: 'p1', workstream: 'main', repo: 'example-org/termag' }]);
  });
  it('skips the merged-heads query when there is no branch row', async () => {
    const d = deps();
    await loadPipeline('u1', TOKEN_A, d);
    expect(d.mergedHeads).not.toHaveBeenCalled();
  });
});

describe('PRs a session just opened (pr-live-updates-enabled)', () => {
  const open = (number: number, author: string | null = 'me') => ({
    repo: 'example-org/termag', number, title: `PR ${number}`, url: `https://github.com/example-org/termag/pull/${number}`, author,
    isDraft: false, headRefName: `feat-${number}`, baseRefName: 'main', updatedAt: '2026-10-09T11:59:00Z', reviewDecision: null,
    mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', autoMerge: false, checkRollup: null, checks: [], requestedReviewers: [],
  });
  const numbered = (pr: ReturnType<typeof open>) => ({
    repo: pr.repo, number: pr.number, found: true, state: 'OPEN' as const, open: pr, title: pr.title, url: pr.url, author: pr.author,
    headRefName: pr.headRefName, baseRefName: 'main', mergedAt: null, closedAt: null, yourReview: null, reviewers: null,
  });
  const rows = (got: Awaited<ReturnType<typeof loadPipeline>>) => got.lanes.flatMap(l => l.rows).map(r => r.number);

  it("reads one the search doesn't have yet by number, so the first list after it opens has it", async () => {
    const d = deps({
      justOpened: vi.fn(async () => [{ repo: 'Example-Org/Termag', number: 931 }]),
      byNumber: vi.fn(async () => [numbered(open(931))]),
    });
    const got = await loadPipeline('u1', TOKEN_A, d);
    expect(d.justOpened).toHaveBeenCalledWith('u1', new Date('2026-10-09T11:50:00Z'));
    expect(d.byNumber).toHaveBeenCalledWith(TOKEN_A, 'me', [{ repo: 'Example-Org/Termag', number: 931 }]);
    expect(rows(got)).toEqual([931]);
  });

  it('asks GitHub nothing more once the search has it, or when nothing was just opened', async () => {
    const d = deps({
      search: vi.fn(async () => ({ viewer: 'me', authored: [open(931)], reviewRequested: [], merged: [], truncated: [] })),
      justOpened: vi.fn(async () => [{ repo: 'example-org/termag', number: 931 }]),
      byNumber: vi.fn(async () => []),
    });
    expect(rows(await loadPipeline('u1', TOKEN_A, d))).toEqual([931]);
    const none = deps({ justOpened: vi.fn(async () => []), byNumber: vi.fn(async () => []) });
    await loadPipeline('u1', TOKEN_A, none);
    expect(d.byNumber).not.toHaveBeenCalled();
    expect(none.byNumber).not.toHaveBeenCalled();
  });

  it("adds only the viewer's own open PRs, and nothing when the read fails", async () => {
    const search = { viewer: 'Me', authored: [], reviewRequested: [], merged: [], truncated: [] };
    const refs = [{ repo: 'example-org/termag', number: 1 }, { repo: 'example-org/termag', number: 2 }, { repo: 'example-org/termag', number: 3 }];
    const merged = { ...numbered(open(3)), state: 'MERGED' as const, open: null };
    const got = await withJustOpened(search, refs, TOKEN_A, { byNumber: async () => [numbered(open(1, 'me')), numbered(open(2, 'someone')), merged] });
    expect(got.authored.map(p => p.number)).toEqual([1]);
    const failed = await withJustOpened(search, refs, TOKEN_A, { byNumber: async () => { throw new Error('502'); } });
    expect(failed).toBe(search);
  });

  it("reads none outside the orgs the search lists, which would show for ten minutes and then go", async () => {
    const byNumber = vi.fn(async () => []);
    const search = { viewer: 'me', authored: [], reviewRequested: [], merged: [], truncated: [] };
    await withJustOpened(search, [{ repo: 'jonnyd/dotfiles', number: 3 }, { repo: 'Example-Team/team-tools', number: 4 }], TOKEN_A, { byNumber });
    expect(byNumber).toHaveBeenCalledWith(TOKEN_A, 'me', [{ repo: 'Example-Team/team-tools', number: 4 }]);
  });

  it('a failed lookup of the just-opened PRs costs the list nothing', async () => {
    const got = await loadPipeline('u1', TOKEN_A, deps({ justOpened: vi.fn(async () => { throw new Error('db down'); }), byNumber: vi.fn(async () => []) }));
    expect(rows(got)).toEqual([]);
  });
});

describe('termagDeploys', () => {
  it('compares box commits only for a box-side merge that is already in prod', async () => {
    const contains = vi.fn(async (_t: string, _r: string, running: string) => running === PROD);
    const d = { contains, boxCommits: () => ['c3'.repeat(20), null] };
    const got = await termagDeploys(TOKEN_A, [
      mergedPr({ number: 1, mergeCommit: 'e1'.repeat(20) }),
      mergedPr({ number: 2, mergeCommit: 'e2'.repeat(20), files: ['agent/agent.js'] }),
      mergedPr({ number: 3, mergeCommit: 'e3'.repeat(20), files: ['backend/x.ts'], filesTruncated: true }),
    ], { sha: PROD, source: 'git' }, d, 'u1');
    expect(got.get('example-org/termag#1')).toEqual({ state: 'deployed', boxes: 0, boxesUnknown: 0 });
    expect(got.get('example-org/termag#2')).toEqual({ state: 'orchestrator_only', boxesBehind: 1, boxesUnknown: 1, boxes: 2 });
    expect(got.get('example-org/termag#3')?.state).toBe('orchestrator_only');
    // 3 prod compares + one per box with a commit for #2 and #3.
    expect(contains).toHaveBeenCalledTimes(5);
  });
  it('compares a pair once, however many boxes run the same commit', async () => {
    const contains = vi.fn(async () => false);
    const boxes = Array.from({ length: 5 }, () => 'c3'.repeat(20));
    await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/agent.js'] })], { sha: PROD, source: 'git' },
      { contains: vi.fn(async (_t: string, _r: string, running: string) => (running === PROD ? true : contains())), boxCommits: () => boxes }, 'u1');
    expect(contains).toHaveBeenCalledTimes(1);
  });
  it('checks only the viewer\'s own boxes', async () => {
    const boxCommits = vi.fn((userId: string) => (userId === 'u1' ? ['c3'.repeat(20)] : []));
    const contains = vi.fn(async (_t: string, _r: string, running: string) => running === PROD);
    const got = await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/agent.js'] })], { sha: PROD, source: 'git' }, { contains, boxCommits }, 'u1');
    expect(boxCommits).toHaveBeenCalledWith('u1');
    expect(got.get('example-org/termag#7')).toMatchObject({ state: 'orchestrator_only', boxesBehind: 1, boxes: 1 });
    const body = await loadPipeline('u2', TOKEN_A, deps({ boxCommits }));
    expect(body.boxes).toBe(0);
  });
  it('makes no compare when the merge is not in prod, or prod is unknown', async () => {
    const contains = vi.fn(async () => false);
    const got = await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/x.js'] })], { sha: PROD, source: 'git' }, { contains, boxCommits: () => ['c3'.repeat(20)] }, 'u1');
    expect(got.get('example-org/termag#7')).toEqual({ state: 'not_deployed', baked: null });
    expect(contains).toHaveBeenCalledTimes(1);
    const unknown = await termagDeploys(TOKEN_A, [mergedPr()], { sha: null, source: 'unknown' }, { contains, boxCommits: () => [] }, 'u1');
    expect(unknown.get('example-org/termag#7')?.state).toBe('unknown');
    expect(contains).toHaveBeenCalledTimes(1);
  });
  it('says whether a merge not on prod is in the newest orchestrator image', async () => {
    const IMAGE = 'e5'.repeat(20);
    const contains = vi.fn(async (_t: string, _r: string, running: string, commit: string) => running === IMAGE && commit === MERGE);
    const got = await termagDeploys(TOKEN_A, [mergedPr(), mergedPr({ number: 8, mergeCommit: 'f6'.repeat(20) })], { sha: PROD, source: 'git' },
      { contains, boxCommits: () => [] }, 'u1', { sha: IMAGE, createdAt: null });
    expect(got.get('example-org/termag#7')).toEqual({ state: 'not_deployed', baked: true });
    expect(got.get('example-org/termag#8')).toEqual({ state: 'not_deployed', baked: false });
  });
  it('answers by its budget: a compare still queued then is unknown, and runs on', async () => {
    let answer!: (v: boolean) => void;
    const contains = vi.fn(() => new Promise<boolean | null>(r => { answer = r; }));
    const started = Date.now();
    const got = await termagDeploys(TOKEN_A, [mergedPr()], { sha: PROD, source: 'git' }, { contains, boxCommits: () => [] }, 'u1', null, undefined, 20);
    expect(Date.now() - started).toBeLessThan(200);
    expect(got.get('example-org/termag#7')?.state).toBe('unknown');
    answer(true);
  });
  it('counts a compare refused past its budget in the load\'s one warning', async () => {
    let refuse!: () => void;
    const contains = vi.fn(() => new Promise<boolean | null>((_r, reject) => { refuse = () => reject(new GithubRateLimitError(403, 1_000)); }));
    const tally = new GithubLoadTally();
    await termagDeploys(TOKEN_A, [mergedPr()], { sha: PROD, source: 'git' }, { contains, boxCommits: () => [] }, 'u1', null, tally, 20);
    const lines: string[] = [];
    const done = tally.finish(l => lines.push(l));
    await new Promise(r => setTimeout(r, 5));
    expect(lines).toEqual([]);
    refuse();
    await done;
    expect(lines).toEqual(['[PRS] GitHub release-status lookups: 1 rate-limited (403), token paused']);
  });
  it('is unknown, never deployed, when a box compare has no answer by the budget', async () => {
    const BOX = 'c3'.repeat(20);
    let answer!: (v: boolean) => void;
    const contains = vi.fn((_t: string, _r: string, running: string) =>
      running === PROD ? Promise.resolve(true) : new Promise<boolean | null>(r => { answer = r; }));
    const got = await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/agent.js'] })], { sha: PROD, source: 'git' },
      { contains, boxCommits: () => [BOX, null] }, 'u1', null, undefined, 20);
    expect(got.get('example-org/termag#7')).toEqual({ state: 'unknown', reason: 'cannot tell yet whether every box runs it' });
    answer(true);
    // Answered (and cached by commitContains in production), the next load says deployed; the box with no commit stays unverifiable.
    const again = await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/agent.js'] })], { sha: PROD, source: 'git' },
      { contains: vi.fn(async () => true), boxCommits: () => [BOX, null] }, 'u1', null, undefined, 20);
    expect(again.get('example-org/termag#7')).toEqual({ state: 'deployed', boxes: 2, boxesUnknown: 1 });
  });
  it('is unknown when a box compare is refused', async () => {
    const contains = vi.fn(async (_t: string, _r: string, running: string) => {
      if (running === PROD) return true;
      throw new GithubApiError('GitHub refused (403)', 403);
    });
    const got = await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/agent.js'] })], { sha: PROD, source: 'git' },
      { contains, boxCommits: () => ['c3'.repeat(20)] }, 'u1');
    expect(got.get('example-org/termag#7')?.state).toBe('unknown');
  });
  it('a box compare GitHub cannot place (null) stays unverifiable, and does not hold the merge back', async () => {
    const contains = vi.fn(async (_t: string, _r: string, running: string) => (running === PROD ? true : null));
    const got = await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/agent.js'] })], { sha: PROD, source: 'git' },
      { contains, boxCommits: () => ['c3'.repeat(20)] }, 'u1');
    expect(got.get('example-org/termag#7')).toEqual({ state: 'deployed', boxes: 1, boxesUnknown: 1 });
  });
  it('with the real compare: a box compare GitHub fails (503, network) is unknown, one it cannot place (404) is unverifiable', async () => {
    const BOX = 'c3'.repeat(20);
    const run = async (box: () => Promise<Response>) => {
      _resetContainmentCache();
      const fetchImpl = vi.fn(async (url: string) => (url.includes(`/compare/${PROD}...`) ? Response.json({ status: 'behind' }) : box()));
      const got = await termagDeploys(TOKEN_A, [mergedPr({ files: ['agent/agent.js'] })], { sha: PROD, source: 'git' }, {
        contains: (t, repo, running, commit, signal) => compareCommits(t, repo, running, commit, fetchImpl as unknown as typeof fetch, signal),
        boxCommits: () => [BOX],
      }, 'u1');
      return got.get('example-org/termag#7');
    };
    expect(await run(async () => new Response('', { status: 503 }))).toMatchObject({ state: 'unknown' });
    expect(await run(async () => { throw new TypeError('fetch failed'); })).toMatchObject({ state: 'unknown' });
    expect(await run(async () => Response.json({ message: 'Not Found' }, { status: 404 }))).toEqual({ state: 'deployed', boxes: 1, boxesUnknown: 1 });
  });
  it('ignores other repositories and merges into other bases', async () => {
    const contains = vi.fn(async () => true);
    const got = await termagDeploys(TOKEN_A, [mergedPr({ repo: 'example-org/webapp' }), mergedPr({ baseRefName: 'stacked' })], { sha: PROD, source: 'git' }, { contains, boxCommits: () => [] }, 'u1');
    expect(got.size).toBe(0);
    expect(contains).not.toHaveBeenCalled();
  });
});

describe('pipelineNotes', () => {
  it('says when check names could not be read', () => {
    expect(pipelineNotes({ truncated: [], checksMissing: 3 }, { offline: 0, outdatedAgent: 0, failed: 0 }, { sha: 'a'.repeat(40), source: 'git' }))
      .toEqual(['GitHub did not list the checks of 3 pull requests: their failing or pending state shows, the check names do not.']);
  });
  it('says what is missing and why', () => {
    const notes = pipelineNotes(
      { truncated: [{ search: 'authored', total: 73, shown: 50 }] },
      { offline: 1, outdatedAgent: 2, failed: 3 },
      { sha: null, source: 'unknown' },
    );
    expect(notes).toEqual([
      'Showing 50 of 73 your open pull requests.',
      '1 workstream on a box that is offline or stopped: not shown in In progress / Needs a PR.',
      '2 workstreams on a box whose agent predates the branch read; restart that agent.',
      '3 workstreams could not be read (a timeout, or a missing worktree): not shown in In progress / Needs a PR.',
      'The orchestrator cannot tell which commit it runs, so termag merges stay in "Merged, not deployed".',
    ]);
  });
});

const send = (method: string, path: string, body?: unknown, user = 'u1') => fetch(`${base}${path}`, {
  method,
  headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe('deferrals', () => {
  const KEY = 'example-org/termag#99';
  it('defers a row for a day and lists it with the lanes, outside the memo', async () => {
    expect((await get('/prs')).status).toBe(200);
    const res = await send('PUT', '/prs/deferrals', { key: KEY });
    expect(await res.json()).toEqual({ key: KEY, until: '2026-10-10T12:00:00.000Z' });
    const body = await (await get('/prs')).json();
    expect(body.deferred).toEqual([{ key: KEY, until: '2026-10-10T12:00:00.000Z' }]);
    expect(current.deps.search).toHaveBeenCalledTimes(1);
  });
  it('defers again from the current end ("another day")', async () => {
    await send('PUT', '/prs/deferrals', { key: KEY });
    const res = await send('PUT', '/prs/deferrals', { key: KEY });
    expect(await res.json()).toEqual({ key: KEY, until: '2026-10-11T12:00:00.000Z' });
  });
  it('is per user', async () => {
    await send('PUT', '/prs/deferrals', { key: KEY, days: 2 });
    expect((await (await get('/prs', 'u2')).json()).deferred).toEqual([]);
  });
  it('brings a row back', async () => {
    await send('PUT', '/prs/deferrals', { key: KEY });
    const res = await send('DELETE', `/prs/deferrals?key=${encodeURIComponent(KEY)}`);
    expect(res.status).toBe(204);
    expect((await (await get('/prs')).json()).deferred).toEqual([]);
  });
  it('refuses a bad key or day count, and needs a signed-in user', async () => {
    expect((await send('PUT', '/prs/deferrals', { key: 'nope' })).status).toBe(400);
    expect((await send('PUT', '/prs/deferrals', { key: KEY, days: 0 })).status).toBe(400);
    expect((await send('DELETE', '/prs/deferrals')).status).toBe(400);
    expect((await send('PUT', '/prs/deferrals', { key: KEY }, '')).status).toBe(401);
  });
  it('still answers the lanes when the deferrals cannot be read', async () => {
    current.deferrals.list = vi.fn(async () => { throw new Error('db down'); });
    const body = await (await get('/prs')).json();
    expect(body).toMatchObject({ connected: true, deferred: [] });
  });
});

describe('workstream links', () => {
  const merged = () => vi.fn(async () => ({ viewer: 'me', authored: [], reviewRequested: [], merged: [mergedPr({ repo: 'Example-Org/termag' })], truncated: [] }));
  const row7 = (body: { lanes: { rows: { number: number; workstream: unknown; linkedBy?: unknown }[] }[] }) =>
    body.lanes.flatMap(l => l.rows).find(r => r.number === 7)!;
  it('attaches a PR by hand and shows it on the next read, outside the memo', async () => {
    current.deps.search = merged();
    expect(row7(await (await get('/prs')).json()).workstream).toBeNull();
    const res = await send('PUT', '/prs/links', { repo: 'example-org/termag', number: 7, projectId: 'p1', workstream: 'termag-pr-dash' });
    expect(res.status).toBe(200);
    expect(row7(await (await get('/prs')).json())).toMatchObject({ workstream: WS_LINK, linkedBy: 'manual' });
    expect(current.deps.search).toHaveBeenCalledTimes(1);
  });
  it('refuses a workstream that is not the user\'s, and bad input', async () => {
    expect((await send('PUT', '/prs/links', { repo: 'example-org/termag', number: 7, projectId: 'p2', workstream: 'x' })).status).toBe(404);
    expect((await send('PUT', '/prs/links', { repo: 'nope', number: 7, projectId: 'p1', workstream: 'x' })).status).toBe(400);
    expect((await send('PUT', '/prs/links', { repo: 'a/b', number: 0, projectId: 'p1', workstream: 'x' })).status).toBe(400);
    expect((await send('DELETE', '/prs/links?repo=a/b')).status).toBe(400);
  });
  it('detaches', async () => {
    current.deps.search = merged();
    await send('PUT', '/prs/links', { repo: 'example-org/termag', number: 7, projectId: 'p1', workstream: 'termag-pr-dash' });
    expect((await send('DELETE', '/prs/links?repo=example-org/termag&number=7')).status).toBe(204);
    expect(row7(await (await get('/prs')).json()).workstream).toBeNull();
  });
  it('stores the live checkout links a load finds', async () => {
    const recordLinks = vi.fn(async () => undefined);
    await loadPipeline('u1', TOKEN_A, deps({
      recordLinks,
      search: vi.fn(async () => ({ viewer: 'me', authored: [], reviewRequested: [], merged: [mergedPr({ headRefName: 'feat/x' })], truncated: [] })),
      branches: vi.fn(async () => ({ branches: [], workstreams: [{ ...WS_LINK, branch: 'feat/x', repo: 'example-org/termag' }], offline: 0, outdatedAgent: 0, failed: 0 })),
    }));
    expect(recordLinks).toHaveBeenCalledWith('u1', [expect.objectContaining({ number: 7, workstream: WS_LINK })]);
  });
  it('sends the stored links no lane lists as earlier PRs', async () => {
    await send('PUT', '/prs/links', { repo: 'example-org/termag', number: 41, projectId: 'p1', workstream: 'termag-pr-dash' });
    const body = await (await get('/prs')).json();
    expect(body.earlier).toEqual([{ repo: 'example-org/termag', number: 41, workstream: WS_LINK, at: null, source: 'manual' }]);
  });
  it('still answers the lanes when the links cannot be read', async () => {
    current.links.list = vi.fn(async () => { throw new Error('db down'); });
    expect((await get('/prs')).status).toBe(200);
  });
});

describe('POST /api/prs/:owner/:repo/:number/workstream', () => {
  const url = '/prs/example-org/termag/359/workstream';
  it('creates a workstream on the PR\'s own branch and attaches the PR to it', async () => {
    const res = await send('POST', url, { projectId: 'p1', name: 'termag-pr-dash' });
    expect(res.status).toBe(201);
    expect(current.createWorkstream).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), 'p1',
      { name: 'termag-pr-dash', branch: 'feat/pr-defer', pr: { repo: 'example-org/termag', number: 359, sameRepo: true, headOid: 'a'.repeat(40) }, firstPrompt: null });
    expect(current.links.rows.get('example-org/termag#359')).toMatchObject({ source: 'manual' });
  });
  it('passes a first prompt for the agent through, trimmed, and refuses one that is not text', async () => {
    await send('POST', url, { projectId: 'p1', name: 'termag-pr359-pr-defer', prompt: '  Describe termag#359.\n' });
    expect(current.createWorkstream).toHaveBeenCalledWith(expect.anything(), 'p1', expect.objectContaining({ firstPrompt: 'Describe termag#359.' }));
    expect((await send('POST', url, { projectId: 'p1', name: 'n', prompt: 42 })).status).toBe(400);
    expect((await send('POST', url, { projectId: 'p1', name: 'n', prompt: 'x'.repeat(9000) })).status).toBe(400);
  });
  it('attaches under the adopted name when the workstream took one', async () => {
    current.createWorkstream = vi.fn(async () => ({ status: 201, body: { id: 'w9', name: 'termag-pr-dash', branch: 'feat/pr-defer' } }));
    await send('POST', url, { projectId: 'p1', name: 'something-else' });
    expect(current.links.record).toHaveBeenCalledWith('u1', { repo: 'example-org/termag', number: 359 }, { projectId: 'p1', workstream: 'termag-pr-dash' }, 'manual');
  });
  it('refuses a closed or merged PR, bad input and a missing GitHub token, and passes creation errors through', async () => {
    current.actions.head = vi.fn(async () => ({ state: 'MERGED' as const, branch: 'x', sameRepo: true, headOid: 'a'.repeat(40) }));
    expect((await send('POST', url, { projectId: 'p1', name: 'n' })).status).toBe(409);
    expect((await send('POST', url, { name: 'n' })).status).toBe(400);
    current.token = null;
    expect((await send('POST', url, { projectId: 'p1', name: 'n' })).status).toBe(409);
    current.token = TOKEN_A;
    current.actions.head = vi.fn(async () => ({ state: 'OPEN' as const, branch: 'x', sameRepo: true, headOid: 'a'.repeat(40) }));
    current.createWorkstream = vi.fn(async () => ({ status: 409, body: { error: 'update termag on the box' } }));
    const res = await send('POST', url, { projectId: 'p1', name: 'n' });
    expect(res.status).toBe(409);
    expect(current.links.record).not.toHaveBeenCalled();
  });
  it('refuses a provider while simple-ui-review-chat-enabled is off for the caller, and makes nothing', async () => {
    const res = await send('POST', url, { projectId: 'p1', name: 'n', provider: 'claude-chat' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'review-chat-off' });
    expect(current.createWorkstream).not.toHaveBeenCalled();
  });
});

describe('prWorkstreamProvider (simple-ui-review-chat-enabled)', () => {
  const on = async () => true;
  const off = async () => false;
  it('takes none from a body that names none, without reading the flag', async () => {
    const flag = vi.fn(on);
    expect(await prWorkstreamProvider({ projectId: 'p1' }, flag)).toEqual({});
    expect(await prWorkstreamProvider({ provider: null }, flag)).toEqual({});
    expect(await prWorkstreamProvider(undefined, flag)).toEqual({});
    expect(flag).not.toHaveBeenCalled();
  });
  it('takes the chat runner\'s Claude with the flag on, and refuses it off', async () => {
    expect(await prWorkstreamProvider({ provider: 'claude-chat' }, on)).toEqual({ provider: 'claude-chat' });
    expect(await prWorkstreamProvider({ provider: 'claude-chat' }, off)).toMatchObject({ status: 403, body: { code: 'review-chat-off' } });
  });
  it('refuses any other provider, flag or not: a pane agent, or something unknown', async () => {
    for (const provider of ['claude', 'cursor', 'devin', 'pi-chat', 'nope', 42]) {
      expect(await prWorkstreamProvider({ provider }, on)).toMatchObject({ status: 400 });
    }
  });
  it("takes Cursor's and Devin's chats with the flag on, whatever the box's agent runs, and refuses them off", async () => {
    // Never refused for an older agent, or one not connected (a box asleep or waking): the review is the chat, and
    // its first send says what the box needs until its agent runs the engine (chatEngineRefusal).
    for (const provider of ['cursor-chat', 'devin-chat']) {
      expect(await prWorkstreamProvider({ provider }, on)).toEqual({ provider });
      expect(await prWorkstreamProvider({ provider }, off)).toMatchObject({ status: 403, body: { code: 'review-chat-off' } });
    }
  });
});

    // Like commitContains, the request waits in the token's gate with the load's signal.
    const compare = vi.fn(() => new Promise<boolean | null>(r => setTimeout(() => r(null), 15)));
    const slow = {
      contains: (t: string, _r: string, _running: string, _commit: string, signal?: AbortSignal) => gateFor(t).run(compare, signal),
      resolveCommit: vi.fn(async (_t: string, _r: string, s: string) => s.padEnd(40, '0')),
    };
    const atStop = compare.mock.calls.length;
    expect(compare.mock.calls.length).toBe(atStop);
        // A cache hit answers at once; only a request waits in the token's gate.
        contains: vi.fn(async (t: string, _repo: string, running: string, commit: string, signal?: AbortSignal) =>
          cache.get(`${running}...${commit}`) ?? gateFor(t).run(() => slow(running, commit), signal)),
describe('prWorkstreamOwnBranch (review-chat-own-branch-enabled)', () => {
  it('is for a review chat that copies no session, with the flag on, and reads the flag only then', async () => {
    const on = vi.fn(async () => true);
    expect(await prWorkstreamOwnBranch({}, 'claude-chat', {}, on)).toEqual({ reviewBranch: true });
    expect(await prWorkstreamOwnBranch({ copyKeepsLink: true }, 'claude-chat', {}, on)).toEqual({ reviewBranch: true, ownBranchKeepsLink: true });
    expect(await prWorkstreamOwnBranch({ copyKeepsLink: true }, 'cursor-chat', {}, async () => false)).toEqual({});
    on.mockClear();
    expect(await prWorkstreamOwnBranch({ copyKeepsLink: true }, undefined, {}, on)).toEqual({});
    expect(await prWorkstreamOwnBranch({ copyKeepsLink: true }, 'claude-chat', { copyFrom: 'jo/feature' }, on)).toEqual({});
    expect(on).not.toHaveBeenCalled();
  });
  it("asks the box for a branch named for the chat where the PR's branch is already there, and nothing more without it", async () => {
    const createWorkstream = vi.fn(async (_u: unknown, _p: string, input: { name: string }) => ({ status: 201, body: { id: 'w9', name: input.name, branch: 'x' } }));
    const links = { record: vi.fn(async () => true) } as unknown as Parameters<typeof prWorkstreamFor>[7];
    const head = vi.fn(async () => ({ state: 'OPEN' as const, branch: 'sammy/s3', sameRepo: true, headOid: 'a'.repeat(40) }));
    const call = (options: Parameters<typeof prWorkstreamFor>[3]) => prWorkstreamFor({ id: 'u1' } as Express.User,
      { owner: 'example-org', repo: 'termag', number: '13' }, { projectId: 'p1', name: 'termag-pr13-s3' }, options, async () => 'tok', head, createWorkstream as never, links, async () => true);
    await call({ provider: 'claude-chat', reviewBranch: true });
    // The chat's own name, as a copy's branch is, so a later copy's `<name>-review` (ReviewMenu) never meets it (Devin).
    expect(createWorkstream).toHaveBeenLastCalledWith(expect.anything(), 'p1', {
      name: 'termag-pr13-s3', branch: 'sammy/s3', firstPrompt: null, provider: 'claude-chat',
      pr: { repo: 'example-org/termag', number: 13, sameRepo: true, headOid: 'a'.repeat(40), reviewBranch: 'termag-pr13-s3' },
    });
    await call({ provider: 'claude-chat' });
    expect(createWorkstream).toHaveBeenLastCalledWith(expect.anything(), 'p1', expect.objectContaining({
      branch: 'sammy/s3', pr: { repo: 'example-org/termag', number: 13, sameRepo: true, headOid: 'a'.repeat(40) },
    }));
  });
  it("a review of your own PR on a branch the box made leaves the PR's link where it is; on the PR's own checkout it links as before (Devin)", async () => {
    let made = 'termag-pr13-s3';
    const createWorkstream = vi.fn(async (_u: unknown, _p: string, input: { name: string }) => ({ status: 201, body: { id: 'w9', name: input.name, branch: made } }));
    const links = { record: vi.fn(async () => true) } as unknown as Parameters<typeof prWorkstreamFor>[7];
    const head = vi.fn(async () => ({ state: 'OPEN' as const, branch: 'sammy/s3', sameRepo: true, headOid: 'a'.repeat(40) }));
    const call = (options: Parameters<typeof prWorkstreamFor>[3]) => prWorkstreamFor({ id: 'u1' } as Express.User,
      { owner: 'example-org', repo: 'termag', number: '13' }, { projectId: 'p1', name: 'termag-pr13-s3' }, options, async () => 'tok', head, createWorkstream as never, links, async () => true);
    const linkKind = () => (links.record as ReturnType<typeof vi.fn>).mock.lastCall?.[3];
    await call({ provider: 'claude-chat', reviewBranch: true, ownBranchKeepsLink: true });
    expect(linkKind()).toBe('created');
    // Someone else's PR (no copyKeepsLink): the review takes the link, as a copy of theirs does.
    await call({ provider: 'claude-chat', reviewBranch: true });
    expect(linkKind()).toBe('manual');
    // The PR's branch wasn't on the box, so the review is on the PR's own branch: it takes the link, as before.
    made = 'sammy/s3';
    await call({ provider: 'claude-chat', reviewBranch: true, ownBranchKeepsLink: true });
    expect(linkKind()).toBe('manual');
  });
});

describe('prWorkstreamCopy (a review chat beside a session on its own PR)', () => {
  const branchOf = async (ws: string) => (ws === 'feature' ? 'jo/feature' : null);
  it('takes nothing from a body that names no copy', async () => {
    expect(await prWorkstreamCopy({ projectId: 'p1' }, 'claude-chat', branchOf)).toEqual({});
  });
  it("is the named session's branch, only for a review chat, and only a workstream there is", async () => {
    expect(await prWorkstreamCopy({ copyOf: 'feature' }, 'cursor-chat', branchOf)).toEqual({ copyFrom: 'jo/feature' });
    expect(await prWorkstreamCopy({ copyOf: 'feature' }, undefined, branchOf)).toMatchObject({ status: 400 });
    expect(await prWorkstreamCopy({ copyOf: 'gone' }, 'claude-chat', branchOf)).toMatchObject({ status: 404 });
    for (const copyOf of ['../x', 'a b', 7, '']) expect(await prWorkstreamCopy({ copyOf }, 'claude-chat', branchOf)).toMatchObject({ status: 400 });
  });
  it("checks the PR out on a branch of its own (fetched, read-only, tracking nothing), not a second checkout of the PR's branch, and still links the PR", async () => {
    const createWorkstream = vi.fn(async (_u: unknown, _p: string, input: { name: string }) => ({ status: 201, body: { id: 'w9', name: input.name, branch: input.name } }));
    const links = { record: vi.fn(async () => true) } as unknown as Parameters<typeof prWorkstreamFor>[7];
    const head = vi.fn(async () => ({ state: 'OPEN' as const, branch: 'jo/feature', sameRepo: true, headOid: 'a'.repeat(40) }));
    const res = await prWorkstreamFor({ id: 'u1' } as Express.User, { owner: 'example-org', repo: 'termag', number: '359' },
      { projectId: 'p1', name: 'termag-pr359-feature-review', prompt: 'Review it.' }, { provider: 'claude-chat', copyFrom: 'jo/feature' },
      async () => 'tok', head, createWorkstream as never, links);
    expect(res.status).toBe(201);
    // The box's PR checkout (git-worktree-add-pr), which fetches pull/359/head first, so a head past the project's lands;
    // as a fork's, so the copy tracks nothing and no push from it updates the PR.
    expect(createWorkstream).toHaveBeenCalledWith(expect.anything(), 'p1', {
      name: 'termag-pr359-feature-review', branch: 'termag-pr359-feature-review',
      pr: { repo: 'example-org/termag', number: 359, sameRepo: false, headOid: 'a'.repeat(40) },
      firstPrompt: 'Review it.', provider: 'claude-chat',
    });
    expect(links.record).toHaveBeenCalledWith('u1', { repo: 'example-org/termag', number: 359 }, { projectId: 'p1', workstream: 'termag-pr359-feature-review' }, 'manual');
  });

  it("a copy of your own PR's session leaves the PR's link on that session: 'created', which never replaces one", async () => {
    const createWorkstream = vi.fn(async (_u: unknown, _p: string, input: { name: string }) => ({ status: 201, body: { id: 'w9', name: input.name, branch: input.name } }));
    const links = { record: vi.fn(async () => true) } as unknown as Parameters<typeof prWorkstreamFor>[7];
    const head = vi.fn(async () => ({ state: 'OPEN' as const, branch: 'jo/feature', sameRepo: true, headOid: 'a'.repeat(40) }));
    await prWorkstreamFor({ id: 'u1' } as Express.User, { owner: 'example-org', repo: 'termag', number: '359' },
      { projectId: 'p1', name: 'termag-pr359-feature-review', prompt: 'Review it.' }, { provider: 'claude-chat', copyFrom: 'jo/feature', keepLink: true },
      async () => 'tok', head, createWorkstream as never, links);
    expect(links.record).toHaveBeenCalledWith('u1', { repo: 'example-org/termag', number: 359 }, { projectId: 'p1', workstream: 'termag-pr359-feature-review' }, 'created');
    expect(await prWorkstreamCopy({ copyOf: 'feat', copyKeepsLink: true }, 'claude-chat', async () => 'jo/feature')).toEqual({ copyFrom: 'jo/feature', keepLink: true });
    expect(await prWorkstreamCopy({ copyOf: 'feat' }, 'claude-chat', async () => 'jo/feature')).toEqual({ copyFrom: 'jo/feature' });
  });

  it("names the new session for its PR, as Claude's title, where GitHub gives the PR's title", async () => {
    const createWorkstream = vi.fn(async (_u: unknown, _p: string, input: { name: string }) => ({ status: 201, body: { id: 'w9', name: input.name, branch: input.name } }));
    const links = { record: vi.fn(async () => true) } as unknown as Parameters<typeof prWorkstreamFor>[7];
    const seed = vi.fn(async () => true);
    const head = vi.fn(async () => ({ state: 'OPEN' as const, branch: 'fix/bug-x', sameRepo: true, headOid: 'a'.repeat(40), title: 'Fix the archive', author: 'peter' }));
    await prWorkstreamFor({ id: 'u1' } as Express.User, { owner: 'example-org', repo: 'termag', number: '1463' },
      { projectId: 'p1', name: 'termag-pr1463-bug-x' }, { provider: 'claude-chat' }, async () => 'tok', head, createWorkstream as never, links, seed);
    expect(seed).toHaveBeenCalledWith({ projectId: 'p1', workstream: 'termag-pr1463-bug-x' }, 'termag#1463 · Fix the archive');
    // No title from GitHub: nothing is written, and the session keeps its name until Claude titles it.
    seed.mockClear();
    head.mockResolvedValueOnce({ state: 'OPEN', branch: 'fix/bug-x', sameRepo: true, headOid: 'a'.repeat(40), title: null, author: null } as never);
    await prWorkstreamFor({ id: 'u1' } as Express.User, { owner: 'example-org', repo: 'termag', number: '1463' },
      { projectId: 'p1', name: 'termag-pr1463-bug-y' }, { provider: 'claude-chat' }, async () => 'tok', head, createWorkstream as never, links, seed);
    expect(seed).not.toHaveBeenCalled();
  });
});
