/**
 * The prebuilt Go termag for a laptop (the laptop spec, artifacts/cli-go-laptop/spec.md in the
 * termag space; the box side is cliGoDelivery.ts). A laptop has no gh and no GitHub login, so the
 * orchestrator finds the CI artifact for the laptop's checkout with the person's own stored GitHub
 * token (the one the GitHub broker spends for their boxes), checks its provenance as a box's
 * installer does (deploy/termag-cli-go-install), and hands back GitHub's own short-lived signed
 * download URL with the artifact's digest. No byte of the binary passes through here, so nothing is
 * cached: the laptop downloads from GitHub's storage, and checks the zip against the digest,
 * SHA256SUMS, VERSION and the binary's --version (cli/src/cliGoLaptop.ts).
 *
 * The artifact is the checkout key's own when CI built one. When it didn't (CI still building, a
 * commit CI had no reason to build), a laptop that asks for it (fallback=1) gets main's newest build
 * when its key is on main's history, even a newer one, and none on a branch (fallbackArtifact).
 */
import { CLI_GO_LAPTOP_FLAG } from './cliGo';
import { GITHUB_API } from './githubCredential';

export { CLI_GO_LAPTOP_FLAG };

export const CLI_GO_REPO = 'example-org/termag';
export const CLI_GO_WORKFLOW = '.github/workflows/cli-go-ci.yml';
export const CLI_GO_LAPTOP_OSES = ['darwin', 'linux'] as const;
export type LaptopOs = typeof CLI_GO_LAPTOP_OSES[number];

export const CLI_GO_LAPTOP_OFF_REASON =
  'the Go CLI is not enabled for you on laptops (flag laptop-cli-go-enabled), so termag runs the Node CLI';
export const NO_GITHUB_REASON =
  "termag has no GitHub credential of yours to find the Go CLI with; connect GitHub in termag's settings, then run `termag update`";

/** The artifact a laptop of `os` takes for `key`: the macOS binaries, or the box ones on Linux. */
export function artifactName(os: LaptopOs, key: string): string {
  return os === 'darwin' ? `termag-cli-go-darwin-${key}` : `termag-cli-go-${key}`;
}

export interface LaptopArtifact {
  name: string;
  id: number;
  /** GitHub's sha256 of the zip, recorded at upload: `sha256:<64 hex>`. */
  digest: string;
  size: number;
  /** GitHub's signed blob URL for the zip, good for about a minute; it needs no credential. */
  url: string;
  /** The commit it was built from (its key): the checkout's own, or with fallback main's newest build. */
  key: string;
  /** How many commits below the checkout's key that commit is: 0 for the key's own, or a newer one. */
  behind: number;
  /** How many commits above the checkout's key that commit is (a checkout behind main): else 0. */
  ahead: number;
}

export type LaptopAnswer =
  | { enabled: false; reason: string }
  | { enabled: true; artifact: LaptopArtifact }
  | { enabled: true; artifact: null; reason: string };

export interface LaptopDeps {
  /** The flag for the person: null when the flag source can't say (not ready, an evaluation error). */
  enabled(): Promise<boolean | null>;
  /** The person's stored GitHub token, or null. */
  githubToken(): Promise<string | null>;
  fetch: typeof fetch;
}

const KEY_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TIMEOUT_MS = 10_000;

function headers(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'termag',
    Authorization: `Bearer ${token}`,
  };
}

class GithubStepError extends Error {}

async function getJson(deps: LaptopDeps, path: string, token: string): Promise<unknown> {
  const res = await deps.fetch(`${GITHUB_API}${path}`, { headers: headers(token), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new GithubStepError(`GitHub answered ${res.status} to ${path.split('?')[0]}`);
  }
  return res.json();
}

interface ArtifactRow { id?: unknown; expired?: unknown; created_at?: unknown; digest?: unknown; size_in_bytes?: unknown; name?: unknown; workflow_run?: { id?: unknown } | null }
interface RunRow { event?: unknown; head_branch?: unknown; head_sha?: unknown; path?: unknown; conclusion?: unknown; status?: unknown; created_at?: unknown }

/** The run a box would accept (deploy/termag-cli-go-install fetch): a push to main of the key's commit, from cli-go-ci.yml, not failed. */
export function runIsProvenance(run: RunRow, key: string): boolean {
  return run.event === 'push' && run.head_branch === 'main' && run.head_sha === key && run.path === CLI_GO_WORKFLOW
    && (run.conclusion === null || run.conclusion === undefined || run.conclusion === 'success');
}

/**
 * GitHub Actions' artifact storage (upload-artifact v4): the productionresultssa<n> accounts on Azure
 * Blob. Not any *.blob.core.windows.net (anyone can register an account) or *.githubusercontent.com
 * (user content). The laptop (cli/src/cliGoLaptop.ts) checks the same, and refuses redirects.
 */
const GITHUB_ARTIFACT_HOST = /^productionresultssa\d{1,3}\.blob\.core\.windows\.net$/;

/** Only GitHub's own storage hosts a signed artifact URL; anything else is refused, never handed on. */
export function isGithubBlobUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === 'https:' && GITHUB_ARTIFACT_HOST.test(url.hostname);
}

/** How far down from main's tip the fallback looks: commits (pages of 100), and main's runs. */
export const FALLBACK_COMMIT_PAGES = 2;
const FALLBACK_RUNS = 50;
/**
 * Main commits whose listed artifact is tried, at most (one whose run uploaded no laptop zip is
 * skipped); and lookups in all. A run of a push that changed only the installer or the workflow
 * uploads under an older key's name, so nothing is listed under its own
 * commit: that lookup costs no try (Bugbot, #2162), only one of the lookups.
 */
const FALLBACK_TRIES = 3;
const FALLBACK_LOOKUPS = 12;

/**
 * The artifact `name` (of `sha`'s own commit, as a box takes it): the newest unexpired one whose run
 * passes runIsProvenance and that has GitHub's digest, with GitHub's signed URL for it, fetched
 * without following the redirect. Null when there is none; throws GithubStepError on GitHub's errors.
 */
async function artifactFor(deps: LaptopDeps, token: string, name: string, sha: string): Promise<{ artifact: LaptopArtifact | null; listed: boolean }> {
  const list = await getJson(deps, `/repos/${CLI_GO_REPO}/actions/artifacts?name=${name}&per_page=20`, token) as { artifacts?: ArtifactRow[] };
  // Newest first by the artifact's own created_at: a rerun of the same commit's run uploads a newer
  // one, and it is the one taken.
  const rows = (Array.isArray(list?.artifacts) ? list.artifacts : [])
    .filter(a => a.name === name && a.expired !== true && typeof a.id === 'number' && typeof a.workflow_run?.id === 'number')
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  for (const row of rows) {
    const run = await getJson(deps, `/repos/${CLI_GO_REPO}/actions/runs/${row.workflow_run!.id as number}`, token) as RunRow;
    if (!runIsProvenance(run, sha)) continue;
    if (typeof row.digest !== 'string' || !DIGEST_RE.test(row.digest)) continue;
    const res = await deps.fetch(`${GITHUB_API}/repos/${CLI_GO_REPO}/actions/artifacts/${row.id as number}/zip`, {
      headers: headers(token), redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get('location');
    if (res.status !== 302 || !location) throw new GithubStepError(`GitHub answered ${res.status} for the download of ${name}`);
    if (!isGithubBlobUrl(location)) throw new GithubStepError(`GitHub's download link for ${name} is not on GitHub's storage`);
    return {
      artifact: {
        name, id: row.id as number, digest: row.digest, size: typeof row.size_in_bytes === 'number' ? row.size_in_bytes : 0, url: location,
        key: sha, behind: 0, ahead: 0,
      },
      listed: true,
    };
  }
  return { artifact: null, listed: rows.length > 0 };
}

const short = (sha: string) => sha.slice(0, 8);

/**
 * No artifact of the key's own commit ("latest when behind main", 11-20). Where the key
 * stands against main decides, by GitHub's compare of main...key:
 *
 *   on main's history (behind main, or its tip): main's newest build, even one newer than the
 *     checkout (a prebuilt binary isn't held back by a stale clone, and the orchestrator it talks to
 *     is newer anyway). Newest by main's history, walked down from its tip (main is linear, it
 *     squash-merges): the first commit whose push has a run that passes runIsProvenance and an
 *     artifact for this OS; its own newest artifact, should it have several (a rerun), as
 *     artifactFor takes it. A rerun of an older commit never beats a newer commit's build. At main's
 *     tip with CI still building it, that is the build below it.
 *   a branch, ahead of main, or diverged: none. Node runs the person's own tree, so a contributor's
 *     changes to commands already ported are never shadowed by a main build.
 *   not on GitHub (unpushed): none, with a reason.
 *
 * The installer checks both again in git (main's history holds both commits) before it takes it.
 * `behind` / `ahead`: how many commits the build's commit is below / above the checkout's key.
 */
async function fallbackArtifact(deps: LaptopDeps, token: string, os: LaptopOs, key: string): Promise<LaptopAnswer> {
  const runsP = getJson(deps, `/repos/${CLI_GO_REPO}/actions/workflows/${CLI_GO_WORKFLOW.split('/').pop()}/runs?branch=main&event=push&per_page=${FALLBACK_RUNS}`, token);
  // Asked beside the compare and the commit list, which may throw first: its failure is then
  // nobody's (Bugbot, #2162).
  runsP.catch(() => undefined);
  let cmp: { status?: unknown; behind_by?: unknown };
  try {
    cmp = await getJson(deps, `/repos/${CLI_GO_REPO}/compare/main...${key}?per_page=1`, token) as typeof cmp;
  } catch (err) {
    if (err instanceof GithubStepError && /answered (404|422) /.test(err.message)) {
      return { enabled: true, artifact: null, reason: `your checkout's ${short(key)} is not on GitHub (a commit not pushed yet?), so Node runs your own tree` };
    }
    throw err;
  }
  if (cmp?.status !== 'behind' && cmp?.status !== 'identical') {
    return {
      enabled: true, artifact: null,
      reason: `your checkout's ${short(key)} is a branch, not on main's history (ahead of main, or diverged), and the Go CLI is built only from main, so Node runs your own tree`,
    };
  }
  const main: string[] = [];
  for (let page = 1; page <= FALLBACK_COMMIT_PAGES; page++) {
    const commits = await getJson(deps, `/repos/${CLI_GO_REPO}/commits?sha=main&per_page=100&page=${page}`, token);
    const shas = (Array.isArray(commits) ? commits : []).map(c => (c as { sha?: unknown })?.sha).filter((s): s is string => typeof s === 'string' && KEY_RE.test(s));
    main.push(...shas);
    if (shas.length < 100) break;
  }
  // Where the key stands in the list, for the answer's behind/ahead when GitHub's compare of the key
  // and the build doesn't say (distance): its place in the list, beside the build's in the same list;
  // past the list, compare's behind_by. Only for the answer: the installer counts in git itself.
  const behindBy = Number(cmp.behind_by);
  const keyIdx = main.indexOf(key);
  const keyAt = keyIdx >= 0 ? keyIdx : Number.isInteger(behindBy) && behindBy >= 0 ? behindBy : 0;
  const runs = ((await runsP) as { workflow_runs?: RunRow[] })?.workflow_runs ?? [];
  // Main's pushes whose run a box would take for its own commit.
  const built = runs.filter(r => typeof r.head_sha === 'string' && KEY_RE.test(r.head_sha) && runIsProvenance(r, r.head_sha));
  const builtShas = new Set(built.map(r => r.head_sha as string));
  let tries = 0, lookups = 0;
  for (let i = 0; i < main.length && tries < FALLBACK_TRIES && lookups < FALLBACK_LOOKUPS; i++) {
    const sha = main[i];
    if (sha === key || !builtShas.has(sha)) continue;
    lookups++;
    const { artifact, listed } = await artifactFor(deps, token, artifactName(os, sha), sha);
    if (artifact) return { enabled: true, artifact: { ...artifact, ...await distance(deps, token, key, sha, Math.max(i - keyAt, 0), Math.max(keyAt - i, 0)) } };
    if (listed) tries++;
  }
  const name = artifactName(os, key);
  if (built.some(r => r.head_sha === key && r.status !== 'completed')) {
    return { enabled: true, artifact: null, reason: `CI is still building ${name}, and no other Go build on main is in reach; Node runs until a later \`termag update\`` };
  }
  return {
    enabled: true, artifact: null,
    reason: `no Go build on main for ${short(key)}, nor in main's newest ${main.length} commits (CI still building, or more than 90 days old), so Node runs`,
  };
}

/**
 * How far the build's commit is below / above the key, by GitHub's compare of the two: exact, where
 * main's commit list is by date and can order a few commits differently from their history (Devin,
 * #2162). If the compare fails, the estimate from the list.
 */
async function distance(deps: LaptopDeps, token: string, key: string, sha: string, behind: number, ahead: number): Promise<{ behind: number; ahead: number }> {
  try {
    const c = await getJson(deps, `/repos/${CLI_GO_REPO}/compare/${key}...${sha}?per_page=1`, token) as { status?: unknown; ahead_by?: unknown; behind_by?: unknown };
    const n = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? v as number : null);
    if (c?.status === 'behind' && n(c.behind_by) !== null) return { behind: n(c.behind_by)!, ahead: 0 };
    if (c?.status === 'ahead' && n(c.ahead_by) !== null) return { behind: 0, ahead: n(c.ahead_by)! };
  } catch { /* the estimate */ }
  return { behind, ahead };
}

export interface LaptopOptions {
  /**
   * The laptop takes main's newest build when its key has none and is on main's history (its
   * installer checks that again in git, cli/src/cliGoLaptop.ts). A laptop from before this asks without it, and gets
   * only the key's own: its installer would refuse any other.
   */
  fallback?: boolean;
}

/**
 * What the laptop of this person, on `os`, with checkout key `key` (absent: the checkout has none,
 * so only the opt-in is asked), should run. Throws FlagUnknownError when the flag source can't say,
 * so the laptop keeps what it has. GitHub's failures are an answer with a reason, never a throw.
 */
export async function laptopCliGo(deps: LaptopDeps, os: LaptopOs, key: string | null, opts: LaptopOptions = {}): Promise<LaptopAnswer> {
  const enabled = await deps.enabled();
  if (enabled === null) throw new FlagUnknownError();
  if (!enabled) return { enabled: false, reason: CLI_GO_LAPTOP_OFF_REASON };
  if (key === null) return { enabled: true, artifact: null, reason: 'the checkout has no key (local edits under cli/ or cli-go/, or a shallow clone), so Node runs it' };
  if (!KEY_RE.test(key)) throw new RangeError('key must be 40 hex digits');
  let token: string | null;
  try {
    token = await deps.githubToken();
  } catch {
    return { enabled: true, artifact: null, reason: 'termag could not read your GitHub credential just now; Node runs until a later `termag update`' };
  }
  if (!token) return { enabled: true, artifact: null, reason: NO_GITHUB_REASON };
  const name = artifactName(os, key);
  try {
    const { artifact } = await artifactFor(deps, token, name, key);
    if (artifact) return { enabled: true, artifact };
    if (opts.fallback) return await fallbackArtifact(deps, token, os, key);
    return { enabled: true, artifact: null, reason: `no ${name} from a push to main (CI still building, a branch, or more than 90 days old), so Node runs` };
  } catch (err) {
    const why = err instanceof GithubStepError ? err.message : `GitHub could not be reached (${(err as Error).name})`;
    return { enabled: true, artifact: null, reason: `${why}; Node runs until a later \`termag update\`` };
  }
}

export class FlagUnknownError extends Error {
  constructor() { super('the flag source could not evaluate laptop-cli-go-enabled'); }
}
