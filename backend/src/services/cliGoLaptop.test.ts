import { describe, it, expect } from 'vitest';
import {
  artifactName, CLI_GO_LAPTOP_OFF_REASON, FALLBACK_COMMIT_PAGES, FlagUnknownError, isGithubBlobUrl, laptopCliGo, NO_GITHUB_REASON, runIsProvenance,
  type LaptopDeps,
} from './cliGoLaptop';

const KEY = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const DIGEST = `sha256:${'c'.repeat(64)}`;
const BLOB = 'https://productionresultssa12.blob.core.windows.net/actions-results/x/y.zip?sig=s';
const WORKFLOW = '.github/workflows/cli-go-ci.yml';

interface Fake {
  artifacts?: unknown[];
  runs?: Record<number, unknown>;
  zip?: Record<number, { status: number; location?: string }>;
  listStatus?: number;
  /** cli-go-ci.yml's runs on main (the fallback's list). */
  workflowRuns?: unknown[];
  /** Main's commit list from its tip, newest first, or a status for it. */
  commits?: string[] | number;
  /** compare/main...<key>: its status and behind_by, or an HTTP status for it. */
  mainCompare?: { status: string; behind_by?: number } | number;
  /** compare/<key>...<build's commit>, by "<key>...<sha>": its answer; unlisted, a 404. */
  pairCompare?: Record<string, { status: string; ahead_by?: number; behind_by?: number }>;
  /** The runs list fails, a moment after it is asked (a timeout, a 5xx). */
  runsReject?: boolean;
}

function fakeFetch(f: Fake, calls: Array<{ url: string; init?: RequestInit }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const path = new URL(url).pathname;
    let m: RegExpMatchArray | null;
    if (path.endsWith('/actions/artifacts')) {
      return new Response(JSON.stringify({ artifacts: f.artifacts ?? [] }), { status: f.listStatus ?? 200 });
    }
    if (path.endsWith('/actions/workflows/cli-go-ci.yml/runs') && f.runsReject) {
      await new Promise(r => setTimeout(r, 20));
      throw new TypeError('fetch failed');
    }
    if (path.endsWith('/actions/workflows/cli-go-ci.yml/runs')) {
      return new Response(JSON.stringify({ workflow_runs: f.workflowRuns ?? [] }), { status: 200 });
    }
    if (path.endsWith('/commits')) {
      if (typeof f.commits === 'number') return new Response('{}', { status: f.commits });
      const page = Number(new URL(url).searchParams.get('page') ?? 1);
      const all = f.commits ?? [];
      return new Response(JSON.stringify(all.slice((page - 1) * 100, page * 100).map(sha => ({ sha }))), { status: 200 });
    }
    if (/\/compare\/main\.\.\.[0-9a-f]{40}$/.test(path)) {
      const c = f.mainCompare ?? 404;
      return typeof c === 'number' ? new Response('{}', { status: c }) : new Response(JSON.stringify(c), { status: 200 });
    }
    if ((m = path.match(/\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/))) {
      const c = f.pairCompare?.[`${m[1]}...${m[2]}`];
      return c ? new Response(JSON.stringify(c), { status: 200 }) : new Response('{}', { status: 404 });
    }
    if ((m = path.match(/\/actions\/runs\/(\d+)$/))) {
      const run = f.runs?.[Number(m[1])];
      return run ? new Response(JSON.stringify(run), { status: 200 }) : new Response('{}', { status: 404 });
    }
    if ((m = path.match(/\/actions\/artifacts\/(\d+)\/zip$/))) {
      const z = f.zip?.[Number(m[1])] ?? { status: 404 };
      return new Response(null, { status: z.status, headers: z.location ? { location: z.location } : {} });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

function deps(f: Fake, opts: { enabled?: boolean | null; token?: string | null | Error } = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const d: LaptopDeps = {
    enabled: async () => (opts.enabled === undefined ? true : opts.enabled),
    githubToken: async () => {
      if (opts.token instanceof Error) throw opts.token;
      return opts.token === undefined ? 'gho_token' : opts.token;
    },
    fetch: fakeFetch(f, calls),
  };
  return { d, calls };
}

const goodRun = { event: 'push', head_branch: 'main', head_sha: KEY, path: WORKFLOW, conclusion: 'success' };
const row = (id: number, run: number, extra: Record<string, unknown> = {}) => ({
  id, name: artifactName('darwin', KEY), expired: false, created_at: `2026-11-16T10:00:0${id % 10}Z`, digest: DIGEST,
  size_in_bytes: 7_000_000, workflow_run: { id: run }, ...extra,
});

describe('laptopCliGo', () => {
  it('off: says so, and asks GitHub nothing', async () => {
    const { d, calls } = deps({}, { enabled: false });
    expect(await laptopCliGo(d, 'darwin', KEY)).toEqual({ enabled: false, reason: CLI_GO_LAPTOP_OFF_REASON });
    expect(calls).toEqual([]);
  });

  it('Flag unknown: throws FlagUnknownError, so the route answers 503 and the laptop keeps its state', async () => {
    const { d } = deps({}, { enabled: null });
    await expect(laptopCliGo(d, 'darwin', KEY)).rejects.toBeInstanceOf(FlagUnknownError);
  });

  it('on with no key: no artifact, a reason, and no GitHub call', async () => {
    const { d, calls } = deps({});
    const a = await laptopCliGo(d, 'darwin', null);
    expect(a).toMatchObject({ enabled: true, artifact: null });
    expect(calls).toEqual([]);
  });

  it('on without a stored GitHub credential: no artifact, and says to connect GitHub', async () => {
    const { d } = deps({}, { token: null });
    expect(await laptopCliGo(d, 'darwin', KEY)).toEqual({ enabled: true, artifact: null, reason: NO_GITHUB_REASON });
  });

  it('a credential that cannot be read is a reason, not a 500', async () => {
    const { d } = deps({}, { token: new Error('kms down') });
    expect(await laptopCliGo(d, 'darwin', KEY)).toMatchObject({ enabled: true, artifact: null });
  });

  it('on: the newest artifact whose run passes, with its digest and GitHub\'s signed URL, asked without following the redirect', async () => {
    const { d, calls } = deps({
      artifacts: [row(1, 11), row(2, 12)],
      runs: { 11: goodRun, 12: goodRun },
      zip: { 2: { status: 302, location: BLOB } },
    });
    const a = await laptopCliGo(d, 'darwin', KEY);
    expect(a).toEqual({ enabled: true, artifact: { name: `termag-cli-go-darwin-${KEY}`, id: 2, digest: DIGEST, size: 7_000_000, url: BLOB, key: KEY, behind: 0, ahead: 0 } });
    const zipCall = calls.find(c => c.url.endsWith('/zip'))!;
    expect(zipCall.init?.redirect).toBe('manual');
    expect((zipCall.init?.headers as Record<string, string>).Authorization).toBe('Bearer gho_token');
    expect(calls[0].url).toContain(`name=termag-cli-go-darwin-${KEY}`);
  });

  it('linux laptops take the box artifact', async () => {
    const { d, calls } = deps({ artifacts: [] });
    await laptopCliGo(d, 'linux', KEY);
    expect(calls[0].url).toContain(`name=termag-cli-go-${KEY}&`);
  });

  it.each([
    ['a pull request run', { ...goodRun, event: 'pull_request' }],
    ['a branch run', { ...goodRun, head_branch: 'feature' }],
    ['a later main run (another commit)', { ...goodRun, head_sha: OTHER }],
    ['another workflow', { ...goodRun, path: '.github/workflows/other.yml' }],
    ['a failed run', { ...goodRun, conclusion: 'failure' }],
  ])('refuses %s', async (_what, run) => {
    const { d, calls } = deps({ artifacts: [row(1, 11)], runs: { 11: run }, zip: { 1: { status: 302, location: BLOB } } });
    expect(await laptopCliGo(d, 'darwin', KEY)).toMatchObject({ enabled: true, artifact: null });
    expect(calls.some(c => c.url.endsWith('/zip'))).toBe(false);
  });

  it('a run still finishing (no conclusion yet) passes', () => {
    expect(runIsProvenance({ ...goodRun, conclusion: null }, KEY)).toBe(true);
  });

  it('skips an artifact with no digest, an expired one, and one of another name', async () => {
    const { d, calls } = deps({
      artifacts: [row(1, 11, { digest: null }), row(2, 11, { expired: true }), row(3, 11, { name: `termag-cli-go-${KEY}` })],
      runs: { 11: goodRun }, zip: { 1: { status: 302, location: BLOB }, 2: { status: 302, location: BLOB }, 3: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY)).toMatchObject({ enabled: true, artifact: null });
    expect(calls.some(c => c.url.endsWith('/zip'))).toBe(false);
  });

  it('refuses a download link that is not on GitHub\'s storage', async () => {
    const { d } = deps({ artifacts: [row(1, 11)], runs: { 11: goodRun }, zip: { 1: { status: 302, location: 'https://evil.example.com/a.zip' } } });
    expect(await laptopCliGo(d, 'darwin', KEY)).toMatchObject({ enabled: true, artifact: null });
  });

  it('a GitHub error is a reason, never a throw', async () => {
    const { d } = deps({ listStatus: 403 });
    const a = await laptopCliGo(d, 'darwin', KEY);
    expect(a).toMatchObject({ enabled: true, artifact: null });
    expect((a as { reason: string }).reason).toContain('403');
  });

  it('refuses a key that is not 40 hex digits', async () => {
    const { d } = deps({});
    await expect(laptopCliGo(d, 'darwin', 'x; rm -rf /')).rejects.toBeInstanceOf(RangeError);
  });
});

// The fallback (fallback=1), "latest when behind main": the key's own artifact is missing, so a
// key on main's history takes main's newest build, newer or older than it; a branch takes none.
const sha = (c: string) => c.repeat(40);
const [A1, A2, A3, N1, N2] = [sha('1'), sha('2'), sha('3'), sha('8'), sha('9')];
const mainRun = (id: number, head: string, created: string, extra: Record<string, unknown> = {}) => ({
  id, event: 'push', head_branch: 'main', head_sha: head, path: WORKFLOW, conclusion: 'success', status: 'completed', created_at: created, ...extra,
});
const art = (id: number, run: number, head: string, created: string, os: 'darwin' | 'linux' = 'darwin', extra: Record<string, unknown> = {}) => ({
  id, name: artifactName(os, head), expired: false, created_at: created, digest: DIGEST, size_in_bytes: 7_000_000, workflow_run: { id: run }, ...extra,
});
const runsById = (runs: Array<ReturnType<typeof mainRun>>) => Object.fromEntries(runs.map(r => [r.id, r]));
// Main, newest first: N2 N1 KEY A1 A2 A3. The checkout's KEY is 2 commits behind main's tip.
const MAIN = [N2, N1, KEY, A1, A2, A3];
const BEHIND = { status: 'behind', behind_by: 2 };

describe('laptopCliGo with fallback', () => {
  it('without fallback (a laptop from before it) asks for nothing but the key\'s own', async () => {
    const { d, calls } = deps({ artifacts: [], commits: MAIN, mainCompare: BEHIND });
    const a = await laptopCliGo(d, 'darwin', KEY);
    expect(a).toMatchObject({ enabled: true, artifact: null });
    expect(calls.some(c => /\/commits|\/workflows\/|\/compare\//.test(c.url))).toBe(false);
  });

  it('the key\'s own artifact wins when it is there, with no fallback call', async () => {
    const { d, calls } = deps({ artifacts: [row(1, 11)], runs: { 11: goodRun }, zip: { 1: { status: 302, location: BLOB } } });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: KEY, behind: 0, ahead: 0 } });
    expect(calls.some(c => /\/commits|\/workflows\/|\/compare\//.test(c.url))).toBe(false);
  });

  it('behind main: main\'s newest build, newer than the checkout, with every check (redirect: manual)', async () => {
    const runs = [mainRun(29, N2, '2026-11-20T13:00:00Z'), mainRun(21, A1, '2026-11-20T11:00:00Z')];
    const { d, calls } = deps({
      commits: MAIN, mainCompare: BEHIND, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(9, 29, N2, '2026-11-20T13:05:00Z'), art(1, 21, A1, '2026-11-20T11:05:00Z')],
      zip: { 9: { status: 302, location: BLOB }, 1: { status: 302, location: BLOB } },
    });
    const a = await laptopCliGo(d, 'darwin', KEY, { fallback: true });
    expect(a).toEqual({ enabled: true, artifact: { name: artifactName('darwin', N2), id: 9, digest: DIGEST, size: 7_000_000, url: BLOB, key: N2, behind: 0, ahead: 2 } });
    expect(calls.find(c => c.url.endsWith('/zip'))!.init?.redirect).toBe('manual');
    expect(calls.some(c => c.url.includes(`/compare/main...${KEY}`))).toBe(true);
  });

  it('newest is by main\'s history, not by run date: a rerun of an older commit does not beat a newer commit\'s build', async () => {
    // A1's run was rerun after N1's: N1 is still main's newest build.
    const runs = [mainRun(21, A1, '2026-11-20T14:00:00Z'), mainRun(28, N1, '2026-11-20T12:00:00Z')];
    const { d } = deps({
      commits: MAIN, mainCompare: BEHIND, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(1, 21, A1, '2026-11-20T14:05:00Z'), art(8, 28, N1, '2026-11-20T12:05:00Z')],
      zip: { 1: { status: 302, location: BLOB }, 8: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: N1, behind: 0, ahead: 1 } });
  });

  it('of one commit\'s several artifacts (a rerun), the newest artifact', async () => {
    const runs = [mainRun(29, N2, '2026-11-20T13:00:00Z')];
    const { d } = deps({
      commits: MAIN, mainCompare: BEHIND, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(4, 29, N2, '2026-11-20T13:05:00Z'), art(5, 29, N2, '2026-11-20T14:30:00Z')],
      zip: { 4: { status: 302, location: BLOB }, 5: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { id: 5, key: N2, ahead: 2 } });
  });

  it('nothing newer built: main\'s newest build may be older than the checkout', async () => {
    const runs = [mainRun(22, A2, '2026-11-20T10:00:00Z')];
    const { d } = deps({
      commits: MAIN, mainCompare: BEHIND, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(2, 22, A2, '2026-11-20T10:05:00Z')], zip: { 2: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: A2, behind: 2, ahead: 0 } });
  });

  it('skips a commit whose run uploaded no zip for this OS, and one whose run a box would refuse', async () => {
    const runs = [mainRun(29, N2, '2026-11-20T13:00:00Z'), mainRun(28, N1, '2026-11-20T12:00:00Z'), mainRun(21, A1, '2026-11-20T11:00:00Z')];
    const prRun = { ...mainRun(28, N1, '2026-11-20T12:00:00Z'), event: 'pull_request' };
    const { d } = deps({
      commits: MAIN, mainCompare: BEHIND, workflowRuns: runs,
      runs: { ...runsById(runs), 28: prRun },
      // N2: only the box zip; N1: its artifact's run is a PR's.
      artifacts: [art(9, 29, N2, '2026-11-20T13:05:00Z', 'linux'), art(8, 28, N1, '2026-11-20T12:05:00Z'), art(1, 21, A1, '2026-11-20T11:05:00Z')],
      zip: { 9: { status: 302, location: BLOB }, 8: { status: 302, location: BLOB }, 1: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { id: 1, key: A1, behind: 1 } });
  });

  it('linux laptops take the box artifact of main\'s newest build', async () => {
    const runs = [mainRun(29, N2, '2026-11-20T13:00:00Z')];
    const { d } = deps({
      commits: MAIN, mainCompare: BEHIND, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(9, 29, N2, '2026-11-20T13:05:00Z', 'darwin'), art(6, 29, N2, '2026-11-20T13:06:00Z', 'linux')],
      zip: { 9: { status: 302, location: BLOB }, 6: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'linux', KEY, { fallback: true })).toMatchObject({ artifact: { id: 6, name: `termag-cli-go-${N2}`, key: N2 } });
  });

  it.each(['ahead', 'diverged'])('a key %s of main (a pushed branch with its own cli/ changes) gets no main build: Node runs its own tree', async status => {
    // The branch-shadowing regression: main has a build (and the branch point, A1, too), but a
    // branch's own commands must not be shadowed by it.
    const runs = [mainRun(29, N2, '2026-11-20T13:00:00Z'), mainRun(21, A1, '2026-11-20T11:00:00Z')];
    const { d, calls } = deps({
      commits: MAIN, mainCompare: { status, behind_by: 2 }, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(9, 29, N2, '2026-11-20T13:05:00Z'), art(1, 21, A1, '2026-11-20T11:05:00Z')],
      zip: { 9: { status: 302, location: BLOB }, 1: { status: 302, location: BLOB } },
    });
    const a = await laptopCliGo(d, 'darwin', KEY, { fallback: true });
    expect(a).toMatchObject({ enabled: true, artifact: null });
    expect((a as { reason: string }).reason).toContain('is a branch, not on main\'s history');
    expect((a as { reason: string }).reason).toContain('Node runs your own tree');
    expect(calls.some(c => c.url.endsWith('/zip') || c.url.includes('/commits'))).toBe(false);
  });

  it('a key GitHub does not have (an unpushed commit) is a reason', async () => {
    const { d } = deps({ commits: MAIN, mainCompare: 404, workflowRuns: [] });
    const a = await laptopCliGo(d, 'darwin', KEY, { fallback: true });
    expect(a).toMatchObject({ enabled: true, artifact: null });
    expect((a as { reason: string }).reason).toContain('not on GitHub');
  });

  it('a compare GitHub fails (a 5xx) is a reason, not an error', async () => {
    const { d } = deps({ commits: MAIN, mainCompare: 502, workflowRuns: [] });
    const a = await laptopCliGo(d, 'darwin', KEY, { fallback: true });
    expect(a).toMatchObject({ enabled: true, artifact: null });
    expect((a as { reason: string }).reason).toContain('GitHub answered 502');
  });

  it('at main\'s tip with CI still building it: the build below it', async () => {
    const runs = [mainRun(20, KEY, '2026-11-20T13:00:00Z', { status: 'in_progress', conclusion: null }), mainRun(21, A1, '2026-11-20T11:00:00Z')];
    const { d } = deps({
      commits: [KEY, A1], mainCompare: { status: 'identical', behind_by: 0 }, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(1, 21, A1, '2026-11-20T11:05:00Z')], zip: { 1: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: A1, behind: 1, ahead: 0 } });
  });

  it('at main\'s tip with CI still building it, and nothing else built: says so', async () => {
    const runs = [mainRun(20, KEY, '2026-11-20T13:00:00Z', { status: 'in_progress', conclusion: null })];
    const { d } = deps({ commits: [KEY, A1], mainCompare: { status: 'identical', behind_by: 0 }, workflowRuns: runs, runs: runsById(runs), artifacts: [] });
    expect((await laptopCliGo(d, 'darwin', KEY, { fallback: true }) as { reason: string }).reason).toContain('still building');
  });

  it('runs that built no artifact under their own commit (installer- or workflow-only pushes) spend no try', async () => {
    // D1..D4: main pushes CI ran for whose artifacts are named after an older key, so none is listed
    // under their own commit; A5's is the newest real one.
    const [D1, D2, D3, D4, A5] = [sha('d'), sha('e'), sha('f'), sha('4'), sha('5')];
    const runs = [D1, D2, D3, D4, A5].map((h, i) => mainRun(30 + i, h, `2026-11-20T1${5 - i}:00:00Z`));
    const { d } = deps({
      commits: [D1, D2, D3, D4, KEY, A5], mainCompare: { status: 'behind', behind_by: 4 }, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(5, 34, A5, '2026-11-20T11:05:00Z')], zip: { 5: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: A5, behind: 1 } });
  });

  it('a failing compare leaves no unhandled rejection from the runs list asked beside it', async () => {
    const unhandled: unknown[] = [];
    const on = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', on);
    try {
      const { d } = deps({ mainCompare: 500, runsReject: true });
      expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ enabled: true, artifact: null });
      await new Promise(r => setTimeout(r, 60));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', on);
    }
  });

  it('a key further behind than the window: main\'s newest build, ahead by compare\'s behind_by', async () => {
    const filler = Array.from({ length: 140 }, (_, i) => i.toString(16).padStart(40, 'e'));
    const runs = [mainRun(29, N2, '2026-11-20T13:00:00Z')];
    const { d } = deps({
      commits: [N2, ...filler], mainCompare: { status: 'behind', behind_by: 500 }, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(9, 29, N2, '2026-11-20T13:05:00Z')], zip: { 9: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: N2, ahead: 500, behind: 0 } });
  });

  // Devin, #2162: main's list is by date, and can order commits differently from their history.
  it('behind/ahead come from GitHub\'s compare of the key and the build, not from a list by date', async () => {
    const [T, B] = ['7'.repeat(40), '8'.repeat(40)];
    const runs = [mainRun(21, A1, '2026-11-18T11:00:00Z')];
    const f = {
      commits: [T, A1, B, KEY], mainCompare: { status: 'behind', behind_by: 1 }, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(1, 21, A1, '2026-11-18T11:05:00Z')], zip: { 1: { status: 302, location: BLOB } },
      pairCompare: { [`${KEY}...${A1}`]: { status: 'behind', behind_by: 1, ahead_by: 0 } },
    };
    expect(await laptopCliGo(deps(f).d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: A1, behind: 1, ahead: 0 } });
    // That compare failing: the list's own order for both, never the list against behind_by.
    const g = { ...f, commits: [T, B, KEY, A1], pairCompare: {} };
    expect(await laptopCliGo(deps(g).d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: A1, behind: 1, ahead: 0 } });
  });

  it('looks past the first page of main\'s commits, up to FALLBACK_COMMIT_PAGES of them', async () => {
    const filler = Array.from({ length: 140 }, (_, i) => i.toString(16).padStart(40, 'e'));
    const runs = [mainRun(21, A1, '2026-11-18T11:00:00Z')];
    const { d } = deps({
      commits: [...filler, KEY, A1], mainCompare: { status: 'behind', behind_by: 140 }, workflowRuns: runs, runs: runsById(runs),
      artifacts: [art(1, 21, A1, '2026-11-18T11:05:00Z')], zip: { 1: { status: 302, location: BLOB } },
    });
    expect(await laptopCliGo(d, 'darwin', KEY, { fallback: true })).toMatchObject({ artifact: { key: A1, behind: 1 } });
    expect(FALLBACK_COMMIT_PAGES).toBe(2);
  });
});

describe('isGithubBlobUrl', () => {
  it.each([
    [BLOB, true],
    ['https://productionresultssa0.blob.core.windows.net/x', true],
    ['https://evil.blob.core.windows.net/x', false],
    ['https://productionresultssa12evil.blob.core.windows.net/x', false],
    ['https://pipelines.actions.githubusercontent.com/x', false],
    ['https://objects.githubusercontent.com/x', false],
    ['http://productionresultssa12.blob.core.windows.net/x', false],
    ['https://blob.core.windows.net.evil.example/x', false],
    ['https://evil.example/?u=.blob.core.windows.net', false],
    ['not a url', false],
  ])('%s → %s', (url, ok) => {
    expect(isGithubBlobUrl(url)).toBe(ok);
  });
});
