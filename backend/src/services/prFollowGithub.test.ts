import { describe, expect, it, vi } from 'vitest';
import { GithubApiError } from './githubCredential';
import { LIGHT_BATCH, PERMISSION_TTL_MS, canWrite, detailRead, forgetPermissions, lightQuery, lightRead, parseDetail, withWriters } from './prFollowGithub';
import type { PrDetail, PrItem } from './prFollow';

const pr = (o: Record<string, unknown> = {}) => ({
  state: 'OPEN', updatedAt: '2026-11-18T10:00:00Z', headRefOid: 'aaa', mergeable: 'MERGEABLE', reviewDecision: null,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING', contexts: {
    checkRunCountsByState: [{ state: 'SUCCESS', count: 11 }, { state: 'FAILURE', count: 0 }, { state: 'IN_PROGRESS', count: 8 }],
    statusContextCountsByState: [{ state: 'PENDING', count: 1 }],
  } } } }] }, ...o,
});
const answer = (data: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(data), { status }));
const rateLimit = { remaining: 4900, limit: 5000, resetAt: '2026-11-18T11:00:00Z', cost: 1 };

describe('lightQuery', () => {
  it('looks every PR up by alias, with the rate limit', () => {
    const q = lightQuery([{ repo: 'example-org/termag', number: 12 }, { repo: 'o/r', number: 3 }]);
    expect(q.query).toContain('rateLimit { remaining limit resetAt cost }');
    expect(q.query).toContain('r1: repository(owner: $o1, name: $n1) { pullRequest(number: $p1)');
    expect(q.variables).toEqual({ o0: 'example-org', n0: 'termag', p0: 12, o1: 'o', n1: 'r', p1: 3 });
  });
});

describe('lightRead', () => {
  it('reads each PR, a missing one as null, and sends the token only in the header', async () => {
    const fetchImpl = answer({ data: { rateLimit, r0: { pullRequest: pr() }, r1: null } });
    const r = await lightRead('tok', [{ repo: 'o/a', number: 1 }, { repo: 'o/b', number: 2 }], fetchImpl as unknown as typeof fetch);
    expect(r.prs[0]).toEqual({ state: 'OPEN', updatedAt: '2026-11-18T10:00:00Z', head: 'aaa', mergeable: 'MERGEABLE', reviewDecision: null, rollup: 'PENDING', counts: 'IN_PROGRESS:8,SUCCESS:11|PENDING:1' });
    expect(r.prs[1]).toBeNull();
    expect(r.rate?.remaining).toBe(4900);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(String(init.body)).not.toContain('tok');
  });

  it('refuses more than a batch, and reports GitHub\'s rate limit as one', async () => {
    await expect(lightRead('t', Array.from({ length: LIGHT_BATCH + 1 }, (_, i) => ({ repo: 'o/r', number: i + 1 })))).rejects.toThrow(/at most/);
    const limited = answer({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] });
    await expect(lightRead('t', [{ repo: 'o/r', number: 1 }], limited as unknown as typeof fetch)).rejects.toThrow(/rate limit/);
    const secondary = answer({ message: 'You have exceeded a secondary rate limit' }, 403);
    const err = await lightRead('t', [{ repo: 'o/r', number: 1 }], secondary as unknown as typeof fetch).catch(e => e);
    expect(err).toBeInstanceOf(GithubApiError);
    expect(err.message).toMatch(/rate limit/);
  });
});

describe('parseDetail', () => {
  it('reads checks, comments, reviews and thread comments', () => {
    const d = parseDetail({
      viewer: { login: 'me' },
      repository: { pullRequest: pr({
        head: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
          { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'u', isRequired: true },
          { __typename: 'CheckRun', name: 'slow', status: 'IN_PROGRESS', conclusion: null, isRequired: true },
          { __typename: 'StatusContext', context: 'ci/legacy', state: 'ERROR', targetUrl: null, isRequired: false },
        ] } } } }] },
        comments: { nodes: [{ id: 'c1', body: 'hi', createdAt: '2026-11-18T10:01:00Z', url: 'cu', author: { login: 'ada', __typename: 'User' } }] },
        reviews: { nodes: [
          { id: 'r1', state: 'APPROVED', body: '', submittedAt: '2026-11-18T10:02:00Z', url: 'ru', author: { login: 'ada', __typename: 'User' } },
          { id: 'r2', state: 'PENDING', body: 'draft', submittedAt: null, author: { login: 'me', __typename: 'User' } },
        ] },
        reviewThreads: { nodes: [{ path: 'a.ts', line: 7, comments: { nodes: [{ id: 't1', body: 'bug', createdAt: '2026-11-18T10:03:00Z', url: 'tu', author: { login: 'cursor', __typename: 'Bot' } }] } }] },
      }) },
    });
    expect(d?.viewer).toBe('me');
    expect(d?.checks).toEqual([
      { name: 'test', failed: true, required: true, url: 'u' },
      { name: 'slow', failed: false, required: true, url: null },
      { name: 'ci/legacy', failed: true, required: false, url: null },
    ]);
    expect(d?.items.map(i => `${i.kind}:${i.id}`)).toEqual(['comment:c1', 'review:r1', 'thread:t1']);
    expect(d?.items[2]).toMatchObject({ bot: true, path: 'a.ts', line: 7 });
    expect(d?.capped).toEqual([]);
    // No association said: not a writer. A GitHub App is.
    expect(d?.items.map(i => i.trusted)).toEqual([false, false, true]);
  });

  it('may quote the repository\'s owner, members and collaborators, and only the review apps (Hal\'s review, #2035)', () => {
    const n = (association: string, type = 'User', login = 'a') => ({ id: `${association}-${login}`, body: 'x', createdAt: '2026-11-18T10:00:00Z', authorAssociation: association, author: { login, __typename: type } });
    const people = ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE'].map(a => n(a));
    const apps = [n('NONE', 'Bot', 'cursor'), n('NONE', 'Bot', 'devin-ai-integration'), n('NONE', 'Bot', 'github-actions'), n('NONE', 'Bot', 'some-echo-bot')];
    const d = parseDetail({ repository: { pullRequest: pr({ comments: { nodes: [...people, ...apps] } }) } });
    // A member's and a collaborator's write is checked after (withWriters); an app other than the review apps is never quoted.
    expect(d?.items.map(i => i.trusted)).toEqual([true, true, true, false, false, false, true, true, false, false]);
    // What the association was, for the label: only the three people who may be quoted, never an app's.
    expect(d?.items.map(i => i.association ?? null)).toEqual(['OWNER', 'MEMBER', 'COLLABORATOR', null, null, null, null, null, null, null]);
  });

  it('says how far back a list answered full reached', () => {
    const comments = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, body: 'x', createdAt: `2026-11-18T10:${String(10 + i).padStart(2, '0')}:00Z`, author: { login: 'a' } }));
    const d = parseDetail({ repository: { pullRequest: pr({ comments: { nodes: comments } }) } });
    expect(d?.capped).toEqual(['2026-11-18T10:10:00Z']);
  });

  it('is null without a PR', async () => {
    expect(parseDetail({ repository: { pullRequest: null } })).toBeNull();
    const r = await detailRead('t', { repo: 'not a repo', number: 1 });
    expect(r.pr).toBeNull();
  });
});

describe('canWrite and withWriters: a member or collaborator is quoted only on GitHub\'s yes (Hal\'s review, #2035)', () => {
  const perm = (byLogin: Record<string, number | string>) => vi.fn(async (url: string) => {
    const login = decodeURIComponent(/collaborators\/([^/]+)\/permission/.exec(url)?.[1] ?? '');
    const v = byLogin[login];
    if (typeof v === 'number') return new Response('{}', { status: v });
    return new Response(JSON.stringify({ permission: v ?? 'none' }), { status: 200 });
  });
  const item = (author: string, association: PrItem['association'], o: Partial<PrItem> = {}): PrItem => ({
    kind: 'comment', id: `${author}-${association}`, author, bot: false, state: null, body: 'x', url: null, at: '2026-11-18T10:00:00Z', path: null, line: null, trusted: true, association, ...o,
  });
  const detail = (items: PrItem[]): PrDetail => ({ state: 'OPEN', head: 'h', mergeable: 'MERGEABLE', reviewDecision: null, viewer: 'me', checks: [], items, capped: [] } as unknown as PrDetail);

  it('keeps the text of those GitHub says can write, and no one else\'s', async () => {
    forgetPermissions();
    const f = perm({ writer: 'write', admin: 'admin', reader: 'read', triager: 'triage', outsider: 404 });
    const d = await withWriters('t', 'o/r', detail([
      item('owner', 'OWNER'), item('writer', 'MEMBER'), item('admin', 'COLLABORATOR'), item('reader', 'MEMBER'),
      item('triager', 'COLLABORATOR'), item('outsider', 'MEMBER'),
      item('cursor', undefined, { bot: true }),
    ]), f as unknown as typeof fetch, 1000);
    expect(d.items.map(i => [i.author, i.trusted])).toEqual([
      ['owner', true], ['writer', true], ['admin', true], ['reader', false], ['triager', false], ['outsider', false], ['cursor', true],
    ]);
    // The owner and the app aren't asked about; everyone else once.
    expect(f.mock.calls.map(c => decodeURIComponent(/collaborators\/([^/]+)\//.exec(c[0] as string)?.[1] ?? '')).sort()).toEqual(['admin', 'outsider', 'reader', 'triager', 'writer']);
  });

  it("fails the read when GitHub doesn't answer about someone, so their comment is read again rather than taken as an outsider's (Devin and Bugbot, #2035)", async () => {
    forgetPermissions();
    for (const flaky of [502, 403]) {
      const f = perm({ writer: 'write', flaky });
      await expect(withWriters('t', 'o/r', detail([item('writer', 'MEMBER'), item('flaky', 'MEMBER')]), f as unknown as typeof fetch, 1000)).rejects.toThrow(/couldn't say whether flaky can write/);
    }
    const down = vi.fn(async () => { throw new Error('network'); });
    await expect(withWriters('t', 'o/r', detail([item('someone', 'COLLABORATOR')]), down as unknown as typeof fetch, 1000)).rejects.toThrow(/couldn't say whether someone/);
  });

  it('keeps an answer an hour per repository and person, and asks again after; an unanswered one is never kept', async () => {
    forgetPermissions();
    const f = perm({ writer: 'write', flaky: 502 });
    expect(await canWrite('t', 'o/r', 'writer', f as unknown as typeof fetch, 1000)).toBe(true);
    expect(await canWrite('t', 'o/r', 'writer', f as unknown as typeof fetch, 1000 + PERMISSION_TTL_MS - 1)).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    expect(await canWrite('t', 'o/r', 'writer', f as unknown as typeof fetch, 1000 + PERMISSION_TTL_MS)).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
    // Another repository is another question.
    expect(await canWrite('t', 'o/other', 'writer', f as unknown as typeof fetch, 1000)).toBe(true);
    expect(f).toHaveBeenCalledTimes(3);
    expect(await canWrite('t', 'o/r', 'flaky', f as unknown as typeof fetch, 1000)).toBeNull();
    expect(await canWrite('t', 'o/r', 'flaky', f as unknown as typeof fetch, 1001)).toBeNull();
    expect(f).toHaveBeenCalledTimes(5);
    // A login that isn't one is never asked about.
    expect(await canWrite('t', 'o/r', 'a/../b', f as unknown as typeof fetch, 1000)).toBe(false);
    expect(f).toHaveBeenCalledTimes(5);
  });
});
