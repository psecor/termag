/**
 * The PR pipeline's GitHub reads, made with the user's
 * stored `gh` token (githubCredential.ts). The token goes into the
 * Authorization header and nowhere else: errors carry the HTTP status, never
 * the request.
 *
 *   - three paged GraphQL searches: open PRs I authored, open PRs that ask for
 *     my (or my team's) review, and my merges from the last 14 days, across
 *     the ORGS below; then the individual checks of the open PRs that are not
 *     green, in small batches;
 *   - REST `compare/{base}...{head}` to tell whether a merge commit is in a
 *     running commit, and `commits/{short}` to resolve a short SHA. Answers
 *     are cached, and kept across restarts (githubCommitFacts.ts): two commit
 *     SHAs always compare the same way.
 */

import { repoOrgs } from './githubRepos';
import { GithubApiError } from './githubCredential';
import { FACT_TTL_DAYS, type CommitFact, type CommitFactStore } from './githubCommitFacts';
import { GithubPausedError, GithubRateLimitError, LimitAbortedError, gateFor, rateLimitPause } from './githubGate';
import type { CheckState, MergedPr, OpenPr } from './prPipeline';

type Fetch = typeof fetch;
const API = 'https://api.github.com';

// The orgs the PR searches are limited to: GITHUB_REPO_ORGS, the same list the
// repository picker reads. Empty searches the user's pull requests everywhere.
export const ORGS: readonly string[] = repoOrgs();
export const MERGED_WINDOW_DAYS = 14;

// ── Searches ─────────────────────────────────────────────────────────────────

// Three searches rather than one: GitHub resolves the searches of one query in
// turn, and `mergeable` / `mergeStateStatus` are computed on demand per PR, so
// together they took ~7 s where the slowest alone takes ~3.5 s.
//
// Paged, and small pages. GitHub's GraphQL endpoint gives up at ~10 s and
// answers 504 with an HTML page. Measured 2026-10-14 for a user with 73 open
// PRs and 75 review requests: 50 PRs in one page took 8.9 s (authored) and
// 11.2 s → 504 (review requested, which adds the timeline); 25 per page took
// 4–5 s. So each search fetches PAGE PRs at a time up to its cap, and a page
// that still times out is retried once per halving down to MIN_PAGE before the
// search fails. The open-PR searches stop at MAX_PER_SEARCH (the total shown
// before paging). The merged search reads its whole window: the Deployed and
// Other merges lanes are counts of it, and a cut-off one is wrong, not short.
// GitHub's search itself never returns more than SEARCH_LIMIT.
//
// The per-PR check list (`contexts`, up to 50 runs per PR) is not in the
// search: it cost ~2 s per 50 PRs and only failing and pending names are ever
// shown. The search reads the rollup state; PRs whose rollup is not SUCCESS
// get their checks in a follow-up `nodes(ids:)` read, CHECK_BATCH at a time.
export const PAGE = 20;
export const MAX_PER_SEARCH = 50;
/** GitHub search answers at most this many results, however it is paged. */
export const SEARCH_LIMIT = 1000;
const MIN_PAGE = 5;
const CHECK_BATCH = 10;

export function headers(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'termag',
    Authorization: `Bearer ${token}`,
  };
}

const PAGED = 'issueCount pageInfo { hasNextPage endCursor }';
const SEARCHES = {
  authored: `query Authored($q: String!, $first: Int!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: $first, after: $after) { ${PAGED} nodes { ...Open } }
}`,
  review: `query Review($q: String!, $first: Int!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: $first, after: $after) { ${PAGED} nodes { ...Open ...Requested } }
}`,
  merged: `query Merged($q: String!, $first: Int!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: $first, after: $after) { ${PAGED} nodes { ...Merged } }
}`,
};
export const CONTEXTS = `contexts(first: 50) { nodes {
        __typename
        ... on CheckRun { name status conclusion }
        ... on StatusContext { context state }
      } }`;
export const FRAGMENTS: Record<'Open' | 'Requested' | 'Merged', string> = {
  Open: `
fragment Open on PullRequest {
  id number title url isDraft updatedAt headRefName baseRefName
  reviewDecision mergeable mergeStateStatus
  author { login }
  repository { nameWithOwner }
  autoMergeRequest { enabledAt }
  reviewRequests(first: 20) {
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } }
  }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`,
  Requested: `
fragment Requested on PullRequest {
  timelineItems(last: 20, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent {
    createdAt
    requestedReviewer { __typename ... on User { login } ... on Team { slug } }
  } } }
  decided: latestOpinionatedReviews(first: 20) { nodes { state author { __typename login } } }
}`,
  Merged: `
fragment Merged on PullRequest {
  number title url headRefName baseRefName mergedAt
  author { login }
  mergedBy { login }
  repository { nameWithOwner }
  mergeCommit { oid }
  files(first: 100) { pageInfo { hasNextPage } nodes { path } }
}`,
};
const CHECKS = `query Checks($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest { id commits(last: 1) { nodes { commit { statusCheckRollup { state
      ${CONTEXTS}
  } } } } } }
}`;
// GraphQL refuses a document that defines a fragment it does not use.
const USES: Record<keyof typeof SEARCHES, (keyof typeof FRAGMENTS)[]> = {
  authored: ['Open'],
  review: ['Open', 'Requested'],
  merged: ['Merged'],
};

/** The three search strings. `review-requested:` includes requests to the user's teams. */
export function searchQueries(now: Date): { authored: string; review: string; merged: string } {
  const orgs = ORGS.map(o => `org:${o}`).join(' ');
  const since = new Date(now.getTime() - MERGED_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
  return {
    authored: `is:pr is:open author:@me archived:false ${orgs}`,
    review: `is:pr is:open review-requested:@me -author:@me archived:false ${orgs}`,
    merged: `is:pr is:merged author:@me merged:>=${since} ${orgs}`,
  };
}

export interface PrSearchResult {
  viewer: string;
  authored: OpenPr[];
  reviewRequested: OpenPr[];
  merged: MergedPr[];
  /** Searches GitHub matched more PRs for than MAX_PER_SEARCH, with the totals. */
  truncated: { search: 'authored' | 'review' | 'merged'; total: number; shown: number }[];
  /** Open, not-green PRs whose individual checks GitHub could not list (their rollup is still known). */
  checksMissing: number;
  /**
   * Searches GitHub did not answer (a connect timeout, a 504), or answered only
   * in part (a later page failed): their PRs may be missing from the lists, and
   * the response says so (routes/prs.ts notes and `incomplete`). Absent or empty,
   * every search answered in full.
   */
  failed?: SearchName[];
}

export type SearchName = 'authored' | 'review' | 'merged';

/**
 * GitHub could not finish the query, as opposed to refusing it: a 502/503
 * from the endpoint, or GraphQL's catch-all "Something went wrong while
 * executing your query" (often load, not always). Worth retrying with less
 * work, but not reported to the user as a timeout.
 */
export class GithubRetryableError extends GithubApiError {}

/**
 * GitHub ran out of time: a 504 (an HTML page, so the body is never read), or
 * a 200 whose GraphQL errors say it timed out. Retried like any retryable
 * failure, and the only one worded "GitHub timed out" (routes/prs.ts).
 */
export class GithubTimeoutError extends GithubRetryableError {}

/**
 * GitHub was never reached, or stopped answering mid-body: fetch itself
 * rejected (undici's bare `TypeError: fetch failed`, whose `cause` says why,
 * e.g. `ConnectTimeoutError UND_ERR_CONNECT_TIMEOUT`). Not retried with a
 * smaller page, which would not connect any sooner. `timedOut` for a timeout,
 * answered as one (504, routes/prs.ts githubFailure); otherwise a 502.
 */
export class GithubUnreachableError extends GithubApiError {
  constructor(readonly reason: string, readonly timedOut: boolean, options?: { cause?: unknown }) {
    super(`GitHub did not answer: ${reason}`, timedOut ? 504 : 502);
    if (options && 'cause' in options) (this as { cause?: unknown }).cause = options.cause;
  }
}

const TIMEOUT_CODE = /TIMEOUT/i;

/** Why fetch rejected, in words for a log: the error's code and message, and its cause's (undici puts the reason there). */
export function fetchFailureReason(err: unknown): { reason: string; timedOut: boolean } {
  const parts: string[] = [];
  let timedOut = false;
  for (let e: unknown = err, depth = 0; e && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    if (typeof e !== 'object') { parts.push(String(e)); break; }
    const { name, code, message } = e as { name?: unknown; code?: unknown; message?: unknown };
    const bits = [typeof name === 'string' ? name : 'Error', typeof code === 'string' ? code : '', typeof message === 'string' ? message : '']
      .filter(Boolean);
    parts.push(bits.join(' '));
    if ((typeof code === 'string' && TIMEOUT_CODE.test(code)) || name === 'TimeoutError' || name === 'AbortError') timedOut = true;
  }
  return { reason: parts.join(' <- ') || 'unknown error', timedOut };
}

function unreachable(err: unknown): GithubApiError {
  if (err instanceof GithubApiError) return err;
  const { reason, timedOut } = fetchFailureReason(err);
  return new GithubUnreachableError(reason, timedOut, { cause: err });
}

const RETRY_STATUS = new Set([502, 503]);
const TIMEOUT_MESSAGE = /timed? ?out|timeout|took too long/i;
const RETRY_MESSAGE = /something went wrong while executing/i;

async function graphql(token: string, query: string, variables: Record<string, unknown>, fetchImpl: Fetch): Promise<Raw> {
  // A network failure rejects with a bare TypeError, which the route used to
  // let through as a 500 (2026-12-02, a connect timeout to api.github.com):
  // here it becomes a GithubApiError, with the reason in its message.
  const res = await fetchImpl(`${API}/graphql`, {
    method: 'POST',
    headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  }).catch((err: unknown) => { throw unreachable(err); });
  if (!res.ok) {
    const Err = res.status === 504 ? GithubTimeoutError : RETRY_STATUS.has(res.status) ? GithubRetryableError : GithubApiError;
    throw new Err(`GitHub search failed (HTTP ${res.status})`, res.status);
  }
  const body = await (res.json() as Promise<{ data?: Raw; errors?: { message?: string }[] } | null>)
    .catch((err: unknown) => { throw err instanceof SyntaxError ? new GithubRetryableError('GitHub search failed: an unreadable answer', 502) : unreachable(err); });
  if (!body || typeof body !== 'object') throw new GithubRetryableError('GitHub search failed: an empty answer', 502);
  const why = body.errors?.map(e => e.message).filter(Boolean).join('; ') || '';
  // A timeout or GitHub's catch-all error is thrown even when `data` came
  // with it: the field that ran out of time comes back null, and keeping
  // that would show an empty list instead of retrying a smaller page.
  if (TIMEOUT_MESSAGE.test(why)) throw new GithubTimeoutError(`GitHub search failed: ${why}`, 502);
  if (RETRY_MESSAGE.test(why)) throw new GithubRetryableError(`GitHub search failed: ${why}`, 502);
  // Otherwise GraphQL answers 200 with `errors` for a query it partly could
  // not run (an org that blocks the token's SAML session, say); keep whatever
  // came back.
  if (!body.data) throw new GithubApiError(`GitHub search failed: ${why || 'no data'}`, 502);
  return body.data;
}

/**
 * One search, paged: PAGE at a time up to `max`, a timed-out page
 * retried at half the size down to MIN_PAGE. Answers the shape one big page
 * had (`{ issueCount, nodes }`, plus `viewer` for the authored search), so
 * parseSearch is unchanged. `partial` when a later page failed after earlier
 * ones answered: the PRs already read are kept rather than dropped
 * (2026-12-02), and settledSearches names the search as incomplete.
 */
async function searchPaged(
  token: string, k: keyof typeof SEARCHES, q: string, fetchImpl: Fetch, max = MAX_PER_SEARCH,
): Promise<{ viewer?: Raw; search: { issueCount?: number; nodes: Raw[] }; partial?: boolean }> {
  const query = [SEARCHES[k], ...USES[k].map(f => FRAGMENTS[f])].join('\n');
  const nodes: Raw[] = [];
  let viewer: Raw | undefined;
  let issueCount: number | undefined;
  let after: string | null = null;
  let size = PAGE;
  while (nodes.length < max) {
    const first = Math.min(size, max - nodes.length);
    let data: Raw;
    try {
      data = await graphql(token, query, { q, first, after }, fetchImpl);
    } catch (err) {
      if (err instanceof GithubRetryableError && size > MIN_PAGE) {
        size = Math.max(MIN_PAGE, Math.floor(size / 2));
        continue;
      }
      // Pages already read are worth more than nothing: GitHub not answering a later one
      // (a timeout at the smallest size, a 5xx, a dropped connection becomes a 502/504)
      // answers what was gathered, marked partial. A refusal (401, 403, 404, 422) still
      // fails the search itself: a retry with what came back would hide it.
      if (nodes.length > 0 && err instanceof GithubApiError && err.status >= 500) {
        return { viewer, search: { issueCount, nodes }, partial: true };
      }
      throw err;
    }
    viewer ??= data.viewer;
    // No `search` at all is not "no PRs": an empty list would read as one. On a later
    // page, keep the pages before it, as for a failed request.
    if (!data.search) {
      if (nodes.length > 0) return { viewer, search: { issueCount, nodes }, partial: true };
      throw new GithubApiError(`GitHub search failed: no ${k} results`, 502);
    }
    const page = data.search;
    if (typeof page.issueCount === 'number') issueCount ??= page.issueCount;
    nodes.push(...((page.nodes ?? []) as Raw[]));
    if (!page.pageInfo?.hasNextPage || !page.pageInfo?.endCursor) break;
    after = page.pageInfo.endCursor;
  }
  return { viewer, search: { issueCount, nodes } };
}

const GREEN = new Set(['SUCCESS']);

/**
 * Fill in `contexts` (and the then-current rollup `state`, which can have
 * moved since the search) for the open PRs whose rollup is not green, in
 * place, CHECK_BATCH ids per request. Any failure of a batch — GitHub's or
 * the network's — leaves its PRs without check names (their rollup state
 * still says failing or pending), and so does a PR the answer leaves out; the
 * count of those comes back so the page can say so. It never fails the list.
 */
export async function fillChecks(token: string, prs: Raw[], fetchImpl: Fetch): Promise<number> {
  const byId = new Map<string, Raw>();
  for (const pr of prs) {
    const state = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
    if (typeof pr?.id === 'string' && typeof state === 'string' && !GREEN.has(state)) byId.set(pr.id, pr);
  }
  const ids = [...byId.keys()];
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += CHECK_BATCH) batches.push(ids.slice(i, i + CHECK_BATCH));
  // In parallel: ~1 s each, and at most MAX_PER_SEARCH * 2 / CHECK_BATCH = 10 of them.
  const missing = await Promise.all(batches.map(async batch => {
    try {
      const data = await graphql(token, CHECKS, { ids: batch }, fetchImpl);
      let filled = 0;
      for (const n of (data.nodes ?? []) as Raw[]) {
        const rollup = n?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
        const target = typeof n?.id === 'string' && batch.includes(n.id) ? byId.get(n.id) : undefined;
        const into = target?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
        if (!rollup?.contexts || !into) continue;
        into.contexts = rollup.contexts;
        if (typeof rollup.state === 'string') into.state = rollup.state;
        filled++;
      }
      return batch.length - filled;
    } catch {
      return batch.length;
    }
  }));
  return missing.reduce((a, b) => a + b, 0);
}

export async function searchPrs(token: string, now: Date, fetchImpl: Fetch = fetch): Promise<PrSearchResult> {
  const q = searchQueries(now);
  // Each open search fetches its PRs' checks as soon as it is done, so those
  // reads overlap the other searches' later pages.
  const withChecks = async (k: 'authored' | 'review', query: string) => {
    const found = await searchPaged(token, k, query, fetchImpl);
    return { ...found, missing: await fillChecks(token, found.search.nodes, fetchImpl) };
  };
  const settled = await Promise.allSettled([
    withChecks('authored', q.authored),
    withChecks('review', q.review),
    searchPaged(token, 'merged', q.merged, fetchImpl, SEARCH_LIMIT).then(found => ({ ...found, missing: 0 })),
  ]);
  return settledSearches(settled);
}

type OneSearch = { viewer?: Raw; search: { issueCount?: number; nodes: Raw[] }; missing: number; partial?: boolean };
const SEARCH_ORDER: SearchName[] = ['authored', 'review', 'merged'];

/**
 * The three searches as one result, with the ones GitHub did not answer
 * (or answered only in part) named in `failed`: one timed-out page no longer
 * fails the whole list (2026-12-02). A partially read search keeps its rows.
 * Rejects when no search answered at all, when GitHub rejected the token (401:
 * every search would, and Settings must say so), or on anything that is not
 * GitHub's failure (a bug, which should be loud).
 */
export function settledSearches(settled: PromiseSettledResult<OneSearch>[]): PrSearchResult {
  const failed: SearchName[] = [];
  const got: Partial<Record<SearchName, OneSearch>> = {};
  let firstError: unknown = null;
  let unanswered = 0;
  settled.forEach((s, i) => {
    const name = SEARCH_ORDER[i];
    if (s.status === 'fulfilled') {
      got[name] = s.value;
      if (s.value.partial) {
        console.warn(`[PRS] the ${name} search stopped partway: showing ${s.value.search.nodes.length} of ${s.value.search.issueCount ?? '?'}`);
        failed.push(name);
      }
      return;
    }
    const err = s.reason;
    if (!(err instanceof GithubApiError) || err.status === 401) throw err;
    console.warn(`[PRS] the ${name} search failed: ${err.message} (HTTP ${err.status})`);
    firstError ??= err;
    unanswered++;
    failed.push(name);
  });
  // Only when every search failed outright: a partial answer is still an answer.
  if (unanswered === SEARCH_ORDER.length) throw firstError;
  const viewer = got.authored?.viewer ?? got.review?.viewer ?? got.merged?.viewer;
  const empty = { nodes: [] };
  return {
    ...parseSearch({ viewer, authored: got.authored?.search ?? empty, review: got.review?.search ?? empty, merged: got.merged?.search ?? empty }),
    checksMissing: (got.authored?.missing ?? 0) + (got.review?.missing ?? 0),
    ...(failed.length ? { failed } : {}),
  };
}

// ── Pull requests by number (review groups) ──────────────────────────────────

/** Members per request: aliased `repository { pullRequest }` lookups cost a point or so each. */
export const BY_NUMBER_BATCH = 25;

/** A pull request read by its number, whatever its state: a review group's member (services/prReviewGroups.ts). */
export interface NumberedPr {
  repo: string;
  number: number;
  /** False when GitHub has no such PR the token can see: a wrong number, a private repo. */
  found: boolean;
  state: 'OPEN' | 'MERGED' | 'CLOSED' | null;
  /** The open PR's fields, as the lane searches read them (with requestedYou); null unless open. */
  open: OpenPr | null;
  /** The merged or closed PR's fields for its row; null unless found. */
  title: string;
  url: string;
  author: string | null;
  headRefName: string;
  baseRefName: string;
  mergedAt: string | null;
  closedAt: string | null;
  /** The viewer's latest submitted review (approve, changes or comment): a draft (PENDING) or a dismissed one is not. */
  yourReview: { state: string; submittedAt: string | null } | null;
  /** Who has reviewed it, the author left out; null unless found. */
  reviewers: PrReviewers | null;
}

/**
 * Who has reviewed a PR, by login: each person's latest approval or request
 * for changes (GitHub's latestOpinionatedReviews), and who has only
 * commented. Bots (the Cursor approval agent approves nearly every PR, Bugbot
 * comments on it) are kept apart, so a bot's approval never reads as a person's.
 */
export interface PrReviewers {
  approved: string[];
  changes: string[];
  commented: string[];
  /** Bots whose latest review approved it: the Cursor approval agent's is a signal of its own (the low-level pass is done), shown apart from people's. */
  botsApproved: string[];
  /** Bots whose latest review asked for changes. */
  botsChanges: string[];
}

// `states`: a review still being written (PENDING) has no submittedAt and must
// not check a member off, and nor does one a maintainer dismissed.
function byNumberQuery(n: number): string {
  const vars = Array.from({ length: n }, (_, i) => `$o${i}: String!, $n${i}: String!, $p${i}: Int!`).join(', ');
  const fields = Array.from({ length: n }, (_, i) => `  m${i}: repository(owner: $o${i}, name: $n${i}) { pullRequest(number: $p${i}) {
    ...Open ...Requested state mergedAt closedAt
    yours: reviews(author: $viewer, last: 1, states: [APPROVED, CHANGES_REQUESTED, COMMENTED]) { nodes { state submittedAt } }
    decided: latestOpinionatedReviews(first: 20) { nodes { state author { __typename login } } }
    commented: reviews(last: 30, states: [COMMENTED]) { nodes { author { __typename login } } }
  } }`).join('\n');
  return [`query ByNumber($viewer: String!, ${vars}) {\n${fields}\n}`, FRAGMENTS.Open, FRAGMENTS.Requested].join('\n');
}

function parseNumbered(ref: { repo: string; number: number }, node: Raw | null | undefined, viewer: string): NumberedPr {
  const none: NumberedPr = {
    repo: ref.repo, number: ref.number, found: false, state: null, open: null, title: '', url: '', author: null,
    headRefName: '', baseRefName: '', mergedAt: null, closedAt: null, yourReview: null, reviewers: null,
  };
  if (!node || !isPr(node)) return none;
  const state = node.state === 'OPEN' || node.state === 'MERGED' || node.state === 'CLOSED' ? node.state : null;
  const review = ((node.yours?.nodes ?? []) as Raw[]).at(-1);
  return {
    repo: node.repository.nameWithOwner,
    number: node.number,
    found: true,
    state,
    open: state === 'OPEN' ? parseOpenPr(node, viewer) : null,
    title: str(node.title) ?? '',
    url: str(node.url) ?? '',
    author: str(node.author?.login),
    headRefName: str(node.headRefName) ?? '',
    baseRefName: str(node.baseRefName) ?? '',
    mergedAt: str(node.mergedAt),
    closedAt: str(node.closedAt),
    yourReview: str(review?.state) ? { state: review!.state, submittedAt: str(review!.submittedAt) } : null,
    reviewers: parseReviewers(node),
  };
}

function parseReviewers(node: Raw): PrReviewers {
  const author = str(node.author?.login)?.toLowerCase() ?? null;
  const out: PrReviewers = { approved: [], changes: [], commented: [], botsApproved: [], botsChanges: [] };
  const seen = new Set<string>();
  const add = (list: string[], login: string) => {
    if (!seen.has(login.toLowerCase())) { seen.add(login.toLowerCase()); list.push(login); }
  };
  for (const r of (node.decided?.nodes ?? []) as Raw[]) {
    const login = str(r?.author?.login);
    if (!login || login.toLowerCase() === author) continue;
    if (r.state !== 'APPROVED' && r.state !== 'CHANGES_REQUESTED') continue;
    const bot = r.author.__typename === 'Bot';
    add(r.state === 'APPROVED' ? (bot ? out.botsApproved : out.approved) : (bot ? out.botsChanges : out.changes), login);
  }
  for (const r of (node.commented?.nodes ?? []) as Raw[]) {
    const login = str(r?.author?.login);
    if (login && login.toLowerCase() !== author && r.author.__typename !== 'Bot') add(out.commented, login);
  }
  return out;
}

/** The token's GitHub login, for a read outside the lane searches (which carry it). */
export async function viewerLogin(token: string, fetchImpl: Fetch = fetch): Promise<string> {
  const data = await graphql(token, 'query Viewer { viewer { login } }', {}, fetchImpl);
  const login = str(data.viewer?.login);
  if (!login) throw new GithubApiError('GitHub did not say who the token is', 502);
  return login;
}

/**
 * Pull requests by `owner/name#number`, BY_NUMBER_BATCH to a request, in
 * parallel, with their checks as the lane searches fill them. A batch GitHub
 * refuses fails the read (the caller keeps what it stored); a PR or repository
 * it does not know comes back `found: false`, since GraphQL answers the rest.
 */
export async function fetchPrsByNumber(
  token: string, viewer: string, refs: { repo: string; number: number }[], fetchImpl: Fetch = fetch,
): Promise<NumberedPr[]> {
  const batches: { repo: string; number: number }[][] = [];
  for (let i = 0; i < refs.length; i += BY_NUMBER_BATCH) batches.push(refs.slice(i, i + BY_NUMBER_BATCH));
  const answers = await Promise.all(batches.map(async batch => {
    const variables: Record<string, unknown> = { viewer };
    batch.forEach((r, i) => {
      const [owner, name] = r.repo.split('/');
      variables[`o${i}`] = owner;
      variables[`n${i}`] = name;
      variables[`p${i}`] = r.number;
    });
    const data = await graphql(token, byNumberQuery(batch.length), variables, fetchImpl);
    const nodes = batch.map((_, i) => (data[`m${i}`]?.pullRequest ?? null) as Raw | null);
    await fillChecks(token, nodes.filter((n): n is Raw => !!n && n.state === 'OPEN'), fetchImpl);
    return batch.map((r, i) => parseNumbered(r, nodes[i], viewer));
  }));
  return answers.flat();
}

// ── A PR's few fields, and its description (suggested groups) ───────────────

/** A PR's fields for a suggested group (services/prGroupSuggestions.ts); `body` only when asked for. */
export interface LitePr {
  repo: string;
  number: number;
  found: boolean;
  open: boolean;
  title: string;
  url: string;
  author: string | null;
  body: string | null;
}

function liteQuery(n: number, withBody: boolean): string {
  const vars = Array.from({ length: n }, (_, i) => `$o${i}: String!, $n${i}: String!, $p${i}: Int!`).join(', ');
  const fields = Array.from({ length: n }, (_, i) =>
    `  m${i}: repository(owner: $o${i}, name: $n${i}) { pullRequest(number: $p${i}) { number title url state author { login } repository { nameWithOwner }${withBody ? ' body' : ''} } }`).join('\n');
  return `query Lite(${vars}) {\n${fields}\n}`;
}

/**
 * A few fields of each PR by number, BY_NUMBER_BATCH to a request: whether it
 * is open, its title, and with `withBody` its description, which only
 * suggested groups read (for the references in it; never shown). One GitHub
 * does not have comes back `found: false`; a batch GitHub refuses fails the read.
 */
export async function fetchPrLite(
  token: string, refs: { repo: string; number: number }[], withBody: boolean, fetchImpl: Fetch = fetch,
): Promise<LitePr[]> {
  const batches: { repo: string; number: number }[][] = [];
  for (let i = 0; i < refs.length; i += BY_NUMBER_BATCH) batches.push(refs.slice(i, i + BY_NUMBER_BATCH));
  const answers = await Promise.all(batches.map(async batch => {
    const variables: Record<string, unknown> = {};
    batch.forEach((r, i) => {
      const [owner, name] = r.repo.split('/');
      variables[`o${i}`] = owner;
      variables[`n${i}`] = name;
      variables[`p${i}`] = r.number;
    });
    const data = await graphql(token, liteQuery(batch.length, withBody), variables, fetchImpl);
    return batch.map((r, i): LitePr => {
      const node = (data[`m${i}`]?.pullRequest ?? null) as Raw | null;
      if (!node || !isPr(node)) return { repo: r.repo, number: r.number, found: false, open: false, title: '', url: '', author: null, body: null };
      return {
        repo: node.repository.nameWithOwner,
        number: node.number,
        found: true,
        open: node.state === 'OPEN',
        title: str(node.title) ?? '',
        url: str(node.url) ?? '',
        author: str(node.author?.login),
        body: withBody ? (typeof node.body === 'string' ? node.body : '') : null,
      };
    });
  }));
  return answers.flat();
}

// ── Parsing ──────────────────────────────────────────────────────────────────

// GitHub GraphQL nodes, read defensively field by field.
type Raw = Record<string, any>;

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

export function checkState(node: Raw): CheckState | null {
  if (node?.__typename === 'CheckRun') {
    const name = str(node.name);
    if (!name) return null;
    if (node.status !== 'COMPLETED') return { name, state: 'pending' };
    return { name, state: FAILED_CONCLUSIONS.has(node.conclusion) ? 'failed' : 'passed' };
  }
  if (node?.__typename === 'StatusContext') {
    const name = str(node.context);
    if (!name) return null;
    if (node.state === 'PENDING' || node.state === 'EXPECTED') return { name, state: 'pending' };
    return { name, state: node.state === 'FAILURE' || node.state === 'ERROR' ? 'failed' : 'passed' };
  }
  return null;
}

/** Search nodes that are not pull requests (an empty `{}` for an issue) are dropped. */
function isPr(node: Raw): boolean {
  return typeof node?.number === 'number' && typeof node?.repository?.nameWithOwner === 'string';
}

/**
 * When the viewer's review was asked for: the latest request naming the
 * viewer, else the latest naming a team (the search matched through one of
 * the viewer's teams). A later request to somebody else does not reset it.
 */
function requestedAtFor(node: Raw, viewer: string): string | null {
  const events = ((node.timelineItems?.nodes ?? []) as Raw[]).filter(e => str(e?.createdAt));
  const latest = (pick: (r: Raw) => boolean) => [...events].reverse().find(e => e?.requestedReviewer && pick(e.requestedReviewer))?.createdAt ?? null;
  return latest(r => r.__typename === 'User' && typeof r.login === 'string' && r.login.toLowerCase() === viewer.toLowerCase())
    ?? latest(r => r.__typename === 'Team');
}

export function parseOpenPr(node: Raw, viewer?: string): OpenPr | null {
  if (!isPr(node)) return null;
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const checks = ((rollup?.contexts?.nodes ?? []) as Raw[]).map(checkState).filter((c): c is CheckState => c !== null);
  const requested = ((node.reviewRequests?.nodes ?? []) as Raw[]).map(n => n?.requestedReviewer);
  const requestedReviewers = requested
    .map(r => r?.__typename === 'Team' ? str(r.slug) : str(r?.login))
    .filter((r): r is string => r !== null);
  // No login to compare (the answer lacked viewer): leave it unknown, which counts.
  const me = viewer ? viewer.toLowerCase() : undefined;
  return {
    repo: node.repository.nameWithOwner,
    number: node.number,
    title: str(node.title) ?? '',
    url: str(node.url) ?? '',
    author: str(node.author?.login),
    isDraft: node.isDraft === true,
    headRefName: str(node.headRefName) ?? '',
    baseRefName: str(node.baseRefName) ?? '',
    updatedAt: str(node.updatedAt) ?? '',
    reviewDecision: str(node.reviewDecision),
    mergeable: str(node.mergeable) ?? 'UNKNOWN',
    mergeStateStatus: str(node.mergeStateStatus) ?? 'UNKNOWN',
    autoMerge: !!node.autoMergeRequest,
    checkRollup: str(rollup?.state),
    checks,
    requestedReviewers,
    requestedAt: viewer === undefined ? null : requestedAtFor(node, viewer),
    // By login, not by the merged list: a team slug can equal someone's login.
    ...(me === undefined ? {} : { requestedYou: requested.some(r => r?.__typename === 'User' && str(r.login)?.toLowerCase() === me) }),
    // The Requested fragment's latest opinions: only the review search (and a read by number) asks for them.
    ...(node.decided ? { reviewers: parseReviewers(node) } : {}),
  };
}

export function parseMergedPr(node: Raw): MergedPr | null {
  if (!isPr(node) || !str(node.mergedAt)) return null;
  return {
    repo: node.repository.nameWithOwner,
    number: node.number,
    title: str(node.title) ?? '',
    url: str(node.url) ?? '',
    author: str(node.author?.login),
    headRefName: str(node.headRefName) ?? '',
    baseRefName: str(node.baseRefName) ?? '',
    mergedAt: node.mergedAt,
    mergedBy: str(node.mergedBy?.login),
    mergeCommit: str(node.mergeCommit?.oid),
    files: ((node.files?.nodes ?? []) as Raw[]).map(f => str(f?.path)).filter((p): p is string => p !== null),
    // No files block at all is as unknown as a truncated one.
    filesTruncated: node.files?.pageInfo?.hasNextPage !== false,
  };
}

export function parseSearch(data: Raw): PrSearchResult {
  const nodes = (k: string): Raw[] => (data[k]?.nodes ?? []) as Raw[];
  const viewer = str(data.viewer?.login) ?? '';
  const truncated: PrSearchResult['truncated'] = [];
  for (const search of ['authored', 'review', 'merged'] as const) {
    const total = data[search]?.issueCount;
    const shown = nodes(search).length;
    if (typeof total === 'number' && total > shown) truncated.push({ search, total, shown });
  }
  return {
    viewer,
    authored: nodes('authored').map(n => parseOpenPr(n)).filter((p): p is OpenPr => p !== null),
    reviewRequested: nodes('review').map(n => parseOpenPr(n, viewer)).filter((p): p is OpenPr => p !== null),
    merged: nodes('merged').map(parseMergedPr).filter((p): p is MergedPr => p !== null),
    truncated,
    checksMissing: 0,
  };
}

// ── Merged heads ─────────────────────────────────────────────────────────────

const MAX_HEADS = 50;
export const headKey = (repo: string, branch: string) => `${repo.toLowerCase()}:${branch}`;

/**
 * The (repo, branch) heads one mergedHeads request verifies: ones GitHub can name, at
 * most MAX_HEADS. The rest are not checked, so a caller that could not read the merged
 * search must not claim a branch has no merged PR (mergedHeads below asks these).
 */
export function mergedHeadsChecked(heads: { repo: string; branch: string }[]): { repo: string; branch: string }[] {
  return heads.filter(h => /^[\w.-]+\/[\w.-]+$/.test(h.repo)).slice(0, MAX_HEADS);
}

/** What one merged-head lookup answered: `merged` heads, and every head whose alias came back with a usable PR list. */
export interface MergedHeadsResult {
  merged: Set<string>;
  checked: Set<string>;
}

/**
 * Which of these (repo, branch) pairs already had a PR by the viewer merged
 * from them, at any time. A squash merge leaves the branch "ahead of base" for good, so
 * without this every finished workstream older than the merged search's
 * window would come back as "Needs a PR". One GraphQL request, the names as
 * variables; null when GitHub could not answer, so callers can keep the rows.
 * `checked` holds only the aliases that came back with a PR list (`repository` or
 * `pullRequests` null is not an answer that the head had no merge), so a caller that
 * could not read the merged search does not treat an unanswered head as unmerged.
 */
export async function mergedHeads(
  token: string, viewer: string, heads: { repo: string; branch: string }[], fetchImpl: Fetch = fetch,
): Promise<MergedHeadsResult | null> {
  const list = mergedHeadsChecked(heads);
  if (list.length === 0) return { merged: new Set(), checked: new Set() };
  const decls: string[] = [];
  const fields: string[] = [];
  const variables: Record<string, string> = {};
  list.forEach((h, i) => {
    const [owner, name] = h.repo.split('/');
    decls.push(`$o${i}: String!, $n${i}: String!, $h${i}: String!`);
    fields.push(`h${i}: repository(owner: $o${i}, name: $n${i}) { pullRequests(headRefName: $h${i}, states: MERGED, first: 10) { nodes { author { login } } } }`);
    Object.assign(variables, { [`o${i}`]: owner, [`n${i}`]: name, [`h${i}`]: h.branch });
  });
  const query = `query MergedHeads(${decls.join(', ')}) {\n${fields.join('\n')}\n}`;
  try {
    const res = await fetchImpl(`${API}/graphql`, {
      method: 'POST',
      headers: { ...headers(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) return null;
    const body = await res.json() as { data?: Raw };
    if (!body.data) return null;
    const merged = new Set<string>();
    const checked = new Set<string>();
    list.forEach((h, i) => {
      const nodes = body.data![`h${i}`]?.pullRequests?.nodes;
      // A null alias (a repository the token cannot see, a partial error) is not "no merge".
      if (!Array.isArray(nodes)) return;
      const key = headKey(h.repo, h.branch);
      checked.add(key);
      // Only the viewer's own merges: a colleague's `feat-x` merged last year
      // says nothing about my live `feat-x`.
      const authors = (nodes as Raw[]).map(n => str(n?.author?.login)?.toLowerCase());
      if (authors.includes(viewer.toLowerCase())) merged.add(key);
    });
    return { merged, checked };
  } catch {
    return null;
  }
}

// ── Containment ──────────────────────────────────────────────────────────────

const SHA = /^[0-9a-f]{7,40}$/i;
const contained = new Map<string, boolean>();

// ── Kept across restarts ─────────────────────────────────────────────────────
//
// Every definite containment and resolve answer is also written to a
// CommitFactStore (github_commit_facts in production, wired in index.ts), and
// the first lookup after a start loads them all back, so a deploy does not make
// the next PR load ask GitHub again. Without a store (tests, scripts) both
// caches live for the process only, as before.

let factStore: CommitFactStore | null = null;
let factsLoaded: Promise<void> | null = null;
let unsaved: CommitFact[] = [];
let flushTimer: NodeJS.Timeout | null = null;
const FLUSH_MS = 2_000;

/** Keep the caches in `store` from now on (null: in memory only). */
export function useCommitFactStore(store: CommitFactStore | null): void {
  factStore = store;
  factsLoaded = null;
}

/** Loads the stored facts into the caches, once per process (and after a reset). */
function factsReady(): Promise<void> {
  const store = factStore;
  if (!store) return Promise.resolve();
  factsLoaded ??= (async () => {
    const since = new Date(Date.now() - FACT_TTL_DAYS * 86_400_000);
    try {
      await store.prune(since);
      for (const { key, value } of await store.load(since)) {
        if (key.startsWith('contains:')) {
          const k = key.slice('contains:'.length);
          if ((value === '1' || value === '0') && !contained.has(k)) contained.set(k, value === '1');
        }
      }
    } catch (err) {
      // No stored facts this time: the caches start empty, as they did before.
      console.warn('[PRS] could not load the stored commit facts:', err instanceof Error ? err.message : String(err));
    }
  })();
  return factsLoaded;
}

function remember(key: string, value: string): void {
  if (!factStore) return;
  unsaved.push({ key, value });
  if (!flushTimer) {
    flushTimer = setTimeout(() => { flushTimer = null; void flushCommitFacts(); }, FLUSH_MS);
    flushTimer.unref?.();
  }
}

/** Writes the facts not yet stored. A failed write is dropped: the fact is asked again after a restart. */
export async function flushCommitFacts(): Promise<void> {
  const store = factStore;
  const batch = unsaved;
  unsaved = [];
  if (!store || batch.length === 0) return;
  try {
    await store.save(batch);
  } catch (err) {
    console.warn('[PRS] could not store commit facts:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * A 403 or 429 as an error: GithubRateLimitError when it is a rate limit (the
 * token's gate pauses), otherwise a GithubApiError for a 403 (no access, SSO).
 * Null for any other status, which the caller answers as unknown.
 */
async function refusal(res: Response): Promise<GithubApiError | null> {
  if (res.status !== 403 && res.status !== 429) return null;
  const body = await res.text().catch(() => '');
  const pauseMs = rateLimitPause(res.status, res.headers, body);
  if (pauseMs !== null) return new GithubRateLimitError(res.status, pauseMs);
  return new GithubApiError(`GitHub refused (${res.status})`, res.status);
}

/**
 * One GitHub request through the token's gate (githubGate.ts): paced, and
 * refused while the token is paused. Only a request goes through it, never a
 * cache hit. A 403 or 429 rejects (see refusal), and a rate limit pauses the
 * token; a network error is null. `signal` drops the request while it is still
 * queued (LimitAbortedError).
 */
async function gatedFetch(token: string, fetchImpl: Fetch, url: string, init: RequestInit, signal?: AbortSignal): Promise<Response | null> {
  try {
    return await gateFor(token).run(async () => {
      const res = await fetchImpl(url, init);
      const refused = await refusal(res);
      if (refused) throw refused;
      return res;
    }, signal);
  } catch (err) {
    if (err instanceof GithubApiError || err instanceof GithubPausedError || err instanceof LimitAbortedError) throw err;
    return null;
  }
}

/**
 * Is `commit` an ancestor of (or equal to) `running`, in `repo`? null when
 * GitHub cannot place it: a SHA it does not have (a fork's commit, a
 * local hot-patch), a 404 or 422. 'unanswered' when GitHub did not answer: a
 * network error, a 5xx, a body it could not read. Only definite answers are
 * cached. The request (never a cache hit) goes through the token's gate;
 * rejects on a 403 or a 429 (see refusal), and with GithubPausedError while
 * the token is paused.
 */
export async function compareCommits(
  token: string, repo: string, running: string, commit: string, fetchImpl: Fetch = fetch, signal?: AbortSignal,
): Promise<boolean | null | 'unanswered'> {
  if (!SHA.test(running) || !SHA.test(commit)) return null;
  if (running === commit) return true;
  await factsReady();
  const key = `${repo}:${running}...${commit}`;
  const hit = contained.get(key);
  if (hit !== undefined) return hit;
  // per_page=1 keeps the answer small: only `status` is read.
  const res = await gatedFetch(token, fetchImpl, `${API}/repos/${repo}/compare/${running}...${commit}?per_page=1`, { headers: headers(token) }, signal);
  if (!res) return 'unanswered';
  if (res.status === 404 || res.status === 422) return null;
  if (!res.ok) return 'unanswered';
  try {
    const body = await res.json() as { status?: unknown };
    // Relative to `running`, `commit` is behind (an ancestor) or identical when it is in it.
    const answer = body.status === 'behind' || body.status === 'identical' ? true
      : body.status === 'ahead' || body.status === 'diverged' ? false
      : null;
    if (answer !== null) {
      contained.set(key, answer);
      remember(`contains:${key}`, answer ? '1' : '0');
    }
    return answer;
  } catch {
    return 'unanswered';
  }
}

/** compareCommits, with no answer as null too: GitHub cannot say, whichever the reason. */
export async function commitContains(
  token: string, repo: string, running: string, commit: string, fetchImpl: Fetch = fetch, signal?: AbortSignal,
): Promise<boolean | null> {
  const v = await compareCommits(token, repo, running, commit, fetchImpl, signal);
  return v === 'unanswered' ? null : v;
}

/** Test seam: forget the caches, as a restart does (a store set with useCommitFactStore stays, and is read again). */
export function _resetContainmentCache(): void {
  contained.clear();
  factsLoaded = null;
  unsaved = [];
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
}
