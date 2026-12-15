import { describe, it, expect } from 'vitest';
import { syncRepo, searchSync, pauseBelow, pauseBelowCurrent, prCommitShas, SEARCH_CAP, type PrNode, type Page, type SearchNode, type SearchPage, type SyncState } from './sync';

const node = (n: number, updatedAt: string): PrNode => ({
  id: `pr${n}`, number: n, state: 'MERGED', isDraft: false, createdAt: updatedAt, updatedAt, mergedAt: updatedAt, closedAt: updatedAt,
  baseRefName: 'main', additions: 1, deletions: 1, changedFiles: 1, body: '', author: { login: 'ada-dev', __typename: 'User' }, commits: { nodes: [] },
});

/** A fake repo: PRs kept newest-updated first, served in pages by an index cursor. */
function fakeRepo(prs: PrNode[], pageSize = 2, remaining = 5000) {
  const list = [...prs];
  const sort = () => list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  sort();
  const calls: Array<string | null> = [];
  return {
    calls,
    touch(n: number, updatedAt: string) { const p = list.find(x => x.number === n)!; p.updatedAt = updatedAt; sort(); },
    add(p: PrNode) { list.push(p); sort(); },
    async fetchPage(after: string | null): Promise<Page> {
      calls.push(after);
      const i = after === null ? 0 : Number(after);
      const nodes = list.slice(i, i + pageSize);
      return { visibility: 'internal', nodes, hasNextPage: i + pageSize < list.length, endCursor: String(i + pageSize), rateLimit: { remaining, limit: 5000, resetAt: '' } };
    },
  };
}

const fresh: SyncState = { backfillCursor: null, backfillTop: null, backfillDone: false, highWater: null };

function sink() {
  const seen = new Map<number, string>();
  return { seen, write: async (nodes: PrNode[]) => { for (const n of nodes) seen.set(n.number, n.updatedAt); } };
}

describe('syncRepo first pass', () => {
  const prs = [node(1, '2026-10-10T00:00:00Z'), node(2, '2026-10-09T00:00:00Z'), node(3, '2026-10-08T00:00:00Z'), node(4, '2026-10-01T00:00:00Z'), node(5, '2025-01-01T00:00:00Z')];
  const horizon = new Date('2026-09-01T00:00:00Z');

  it('pages down to the horizon, keeps nothing older, and sets the high-water mark', async () => {
    const repo = fakeRepo(prs); const s = sink();
    const r = await syncRepo(fresh, horizon, 10, { fetchPage: a => repo.fetchPage(a), write: s.write, shouldPause: () => false });
    expect([...s.seen.keys()].sort()).toEqual([1, 2, 3, 4]);
    expect(r.state).toEqual({ backfillCursor: null, backfillTop: new Date('2026-10-10T00:00:00Z'), backfillDone: true, highWater: new Date('2026-10-10T00:00:00Z') });
    expect(r.pages).toBe(3);
  });

  it('resumes from the saved cursor when the page budget runs out', async () => {
    const repo = fakeRepo(prs); const s = sink();
    const deps = { fetchPage: (a: string | null) => repo.fetchPage(a), write: s.write, shouldPause: () => false };
    const first = await syncRepo(fresh, horizon, 1, deps);
    expect(first.state).toMatchObject({ backfillDone: false, backfillCursor: '2' });
    const second = await syncRepo(first.state, horizon, 10, deps);
    expect(second.state.backfillDone).toBe(true);
    expect(repo.calls).toEqual([null, '2', '4']);
    expect([...s.seen.keys()].sort()).toEqual([1, 2, 3, 4]);
  });

  it('pauses on the rate limit and keeps its place', async () => {
    const repo = fakeRepo(prs, 2, 100); const s = sink();
    const r = await syncRepo(fresh, horizon, 10, { fetchPage: a => repo.fetchPage(a), write: s.write, shouldPause: pauseBelow(0.2) });
    expect(r).toMatchObject({ paused: true, pages: 1, state: { backfillDone: false, backfillCursor: '2' } });
  });
});

describe('syncRepo head pass', () => {
  it('picks up new PRs and PRs updated during the first pass, then advances the mark', async () => {
    const repo = fakeRepo([node(1, '2026-10-10T00:00:00Z'), node(2, '2026-10-09T00:00:00Z'), node(3, '2026-10-08T00:00:00Z')]);
    const s = sink(); const deps = { fetchPage: (a: string | null) => repo.fetchPage(a), write: s.write, shouldPause: () => false };
    const horizon = new Date('2026-09-01T00:00:00Z');
    const a = await syncRepo(fresh, horizon, 1, deps); // page 1 seen, cursor at 2
    repo.touch(3, '2026-10-11T00:00:00Z'); // PR 3 merged while the first pass ran: it jumps above the cursor
    const b = await syncRepo(a.state, horizon, 10, deps);
    expect(b.state.backfillDone).toBe(true);
    expect(s.seen.has(3)).toBe(false); // the first pass never saw it: it moved above the cursor…
    expect(b.state.highWater).toEqual(new Date('2026-10-10T00:00:00Z'));
    repo.add(node(4, '2026-10-12T00:00:00Z'));
    const c = await syncRepo(b.state, horizon, 10, deps);
    expect(s.seen.get(3)).toBe('2026-10-11T00:00:00Z'); // …and the head pass caught it
    expect(s.seen.has(4)).toBe(true);
    expect(c.state.highWater).toEqual(new Date('2026-10-12T00:00:00Z'));
  });

  it('stops at the mark on the first page when nothing changed', async () => {
    const repo = fakeRepo([node(1, '2026-10-10T00:00:00Z'), node(2, '2026-10-09T00:00:00Z'), node(3, '2026-10-08T00:00:00Z')]);
    const s = sink();
    const done: SyncState = { backfillCursor: null, backfillTop: null, backfillDone: true, highWater: new Date('2026-10-10T00:00:00Z') };
    const r = await syncRepo(done, new Date(0), 10, { fetchPage: a => repo.fetchPage(a), write: s.write, shouldPause: () => false });
    expect(r).toMatchObject({ pages: 1, written: 0 });
    expect(r.state.highWater).toEqual(new Date('2026-10-10T00:00:00Z'));
  });

  it('pauses on the rate limit even when the pass is one page long', async () => {
    const repo = fakeRepo([node(2, '2026-10-11T00:00:00Z'), node(1, '2026-10-10T00:00:00Z')], 2, 100);
    const s = sink();
    const done: SyncState = { backfillCursor: null, backfillTop: null, backfillDone: true, highWater: new Date('2026-10-10T00:00:00Z') };
    const r = await syncRepo(done, new Date(0), 10, { fetchPage: a => repo.fetchPage(a), write: s.write, shouldPause: pauseBelow(0.6) });
    expect(r).toMatchObject({ pages: 1, paused: true });
    expect(r.state.highWater).toEqual(new Date('2026-10-11T00:00:00Z')); // the pass did reach its mark
  });

  it('does not advance the mark when the budget cuts the pass short', async () => {
    const repo = fakeRepo([node(5, '2026-10-15T00:00:00Z'), node(4, '2026-10-14T00:00:00Z'), node(3, '2026-10-13T00:00:00Z'), node(2, '2026-10-01T00:00:00Z')]);
    const s = sink();
    const done: SyncState = { backfillCursor: null, backfillTop: null, backfillDone: true, highWater: new Date('2026-10-02T00:00:00Z') };
    const r = await syncRepo(done, new Date(0), 1, { fetchPage: a => repo.fetchPage(a), write: s.write, shouldPause: () => false });
    expect(r.state.highWater).toEqual(new Date('2026-10-02T00:00:00Z'));
    expect([...s.seen.keys()]).toEqual([5, 4]);
  });
});

const hit = (n: number, repo: string, visibility = 'INTERNAL'): SearchNode => ({ ...node(n, '2026-10-21T13:00:00Z'), repository: { nameWithOwner: repo, visibility } });

/** A fake search: hits served in pages by an index cursor. */
function fakeSearch(hits: SearchNode[], pageSize = 2, remaining = 5000, issueCount = hits.length) {
  const calls: Array<string | null> = [];
  return {
    calls,
    async fetchPage(after: string | null): Promise<SearchPage> {
      calls.push(after);
      const i = after === null ? 0 : Number(after);
      return { issueCount, nodes: hits.slice(i, i + pageSize), hasNextPage: i + pageSize < hits.length, endCursor: String(i + pageSize), rateLimit: { remaining, limit: 5000, resetAt: '' } };
    },
  };
}

function repoSink() {
  const seen: Array<[string, number, string]> = [];
  return { seen, write: async (repo: string, nodes: SearchNode[], visibility: string) => { for (const n of nodes) seen.push([repo, n.number, visibility]); } };
}

describe('searchSync', () => {
  const covered = new Set(['example-org/webapp', 'example-org/js-ai-sdk']);
  const include = (r: string) => covered.has(r);

  it('reads every page and writes only the covered repos, grouped by repo', async () => {
    const search = fakeSearch([hit(1, 'example-org/Webapp'), hit(2, 'example-org/other'), hit(3, 'example-org/js-ai-sdk', 'PUBLIC'), hit(4, 'example-org/webapp')]);
    const s = repoSink();
    const r = await searchSync(10, { fetchPage: a => search.fetchPage(a), write: s.write, include, shouldPause: () => false });
    expect(r).toEqual({ pages: 2, written: 3, paused: false, complete: true, overCap: false, cursor: null });
    expect(s.seen).toEqual([['example-org/webapp', 1, 'internal'], ['example-org/js-ai-sdk', 3, 'public'], ['example-org/webapp', 4, 'internal']]);
  });

  it('is not complete when the page budget runs out, and resumes from its cursor', async () => {
    const search = fakeSearch([hit(1, 'example-org/webapp'), hit(2, 'example-org/webapp'), hit(3, 'example-org/webapp'), hit(4, 'example-org/webapp'), hit(5, 'example-org/webapp')]);
    const s = repoSink();
    const deps = { fetchPage: (a: string | null) => search.fetchPage(a), write: s.write, include, shouldPause: () => false };
    const first = await searchSync(1, deps);
    expect(first).toMatchObject({ pages: 1, complete: false, overCap: false, cursor: '2' });
    const second = await searchSync(1, deps, first.cursor);
    expect(second).toMatchObject({ complete: false, cursor: '4' });
    const third = await searchSync(1, deps, second.cursor);
    expect(third).toMatchObject({ complete: true, cursor: null });
    expect(search.calls).toEqual([null, '2', '4']);
    expect(s.seen.map(x => x[1])).toEqual([1, 2, 3, 4, 5]);
  });

  it('stops on the rate limit, and still counts a last page as complete', async () => {
    const two = fakeSearch([hit(1, 'example-org/webapp'), hit(2, 'example-org/webapp'), hit(3, 'example-org/webapp')], 2, 100);
    expect(await searchSync(10, { fetchPage: a => two.fetchPage(a), write: repoSink().write, include, shouldPause: pauseBelow(0.6) }))
      .toMatchObject({ pages: 1, paused: true, complete: false, cursor: '2' });
    const one = fakeSearch([hit(1, 'example-org/webapp')], 2, 100);
    expect(await searchSync(10, { fetchPage: a => one.fetchPage(a), write: repoSink().write, include, shouldPause: pauseBelow(0.6) }))
      .toMatchObject({ pages: 1, paused: true, complete: true });
  });

  it('gives up after one page, writing nothing, when there are more hits than search returns', async () => {
    const search = fakeSearch([hit(1, 'example-org/webapp')], 2, 5000, SEARCH_CAP + 1);
    const s = repoSink();
    const r = await searchSync(10, { fetchPage: a => search.fetchPage(a), write: s.write, include, shouldPause: () => false });
    expect(r).toEqual({ pages: 1, written: 0, paused: false, complete: false, overCap: true, cursor: null });
    expect(s.seen).toEqual([]);
  });
});

describe('pauseBelowCurrent', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const low = (resetAt: string) => ({ remaining: 10, limit: 5000, resetAt });
  const high = { remaining: 4900, limit: 5000, resetAt: '2026-12-02T12:30:00Z' };

  it("heeds an earlier request's low rate while its window is open", () => {
    expect(pauseBelowCurrent(0.6, () => low('2026-12-02T12:10:00Z'), () => now)(null)).toBe(true);
  });

  it('reads after the reset, though the last rate seen was low', () => {
    // A tick after a rate-limit pause: the module still holds the low numbers from before the reset.
    expect(pauseBelowCurrent(0.6, () => low('2026-12-02T11:59:00Z'), () => now)(null)).toBe(false);
    expect(pauseBelowCurrent(0.6, () => null, () => now)(null)).toBe(false);
  });

  it('goes by its own requests once it has made one', () => {
    expect(pauseBelowCurrent(0.6, () => low('2026-12-02T12:10:00Z'), () => now)(high)).toBe(false);
    expect(pauseBelowCurrent(0.6, () => null, () => now)(low('2026-12-02T12:10:00Z'))).toBe(true);
  });
});

describe('prCommitShas', () => {
  it('lowercases the head and merge commits, and stores null where there is none', () => {
    expect(prCommitShas({ headRefOid: 'ABC123', mergeCommit: { oid: 'DEF456' } })).toEqual({ headSha: 'abc123', mergeSha: 'def456' });
    expect(prCommitShas({ headRefOid: 'abc123', mergeCommit: null })).toEqual({ headSha: 'abc123', mergeSha: null });
    expect(prCommitShas({})).toEqual({ headSha: null, mergeSha: null });
  });
});
