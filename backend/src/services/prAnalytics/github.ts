/**
 * GitHub GraphQL reads for PR analytics, made with the
 * nominated admin's stored gh token. The token goes in the Authorization
 * header only; errors carry the HTTP status, never the request.
 */
import { GithubApiError, githubGet } from '../githubCredential';
import { BLAME_FILES, type BlameRange } from '../runLedger/blame';
import { headers } from '../prPipelineGithub';
import type { Page, PrNode, RateLimit, SearchNode, SearchPage } from './sync';
import type { RepoInfo } from './groups';
import { COMMENT_PAGE, REVIEW_PAGE } from './reviews';
import type { OutcomeNode } from '../runLedger/outcomes';

type Fetch = typeof fetch;
const GRAPHQL = 'https://api.github.com/graphql';
/** PRs per page, at most; with 10 commits × 3 authors each, a page costs about 4 points. */
export const PR_PAGE = 50;
/**
 * Page sizes to fall back through when GitHub times out: a full page of busy
 * PRs, each with its reviews, comments and events, can take GitHub past its
 * limit (an HTML 504 from `api.github.com`, seen on termag 2026-10-23). Cursors are
 * positions, so a smaller page continues where the last one ended.
 */
const PAGE_SIZES = [PR_PAGE, 25, 10];

const RATE = 'rateLimit { remaining limit resetAt }';

// title and files serve path-scoped groups; reviews, comments and the ready
// events (ready, review requested) serve the review metrics; headRefOid and
// mergeCommit join a PR to the commits deployed, at no extra points. A page of 50 costs 8 points (6 without the last three).
const PR_FIELDS = `id number title state isDraft createdAt updatedAt mergedAt closedAt baseRefName headRefOid mergeCommit { oid } additions deletions changedFiles body
        author { login __typename }
        files(first: 100) { nodes { path } }
        commits(last: 10) { nodes { commit { messageBody authors(first: 3) { nodes { user { login } } } } } }
        reviews(first: ${REVIEW_PAGE}) { totalCount nodes { id author { login __typename } state submittedAt body comments { totalCount } } }
        comments(last: ${COMMENT_PAGE}) { totalCount nodes { author { login __typename } } }
        timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT, REVIEW_REQUESTED_EVENT], last: 30) { nodes { __typename
          ... on ReadyForReviewEvent { createdAt }
          ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Team { slug } } } } }`;

const PR_PAGE_QUERY = `query PrPage($owner: String!, $name: String!, $after: String, $first: Int!) {
  ${RATE}
  repository(owner: $owner, name: $name) {
    visibility
    pullRequests(first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${PR_FIELDS}
      }
    }
  }
}`;

const PR_SEARCH_QUERY = `query PrSearch($q: String!, $after: String, $first: Int!) {
  ${RATE}
  search(type: ISSUE, query: $q, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      ${PR_FIELDS}
      repository { nameWithOwner visibility }
    } }
  }
}`;

const ORG_REPOS_QUERY = `query OrgRepos($org: String!, $after: String) {
  ${RATE}
  organization(login: $org) {
    repositories(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { nameWithOwner visibility isArchived }
    }
  }
}`;

const TOPIC_QUERY = `query TopicRepos($q: String!, $after: String) {
  ${RATE}
  search(type: REPOSITORY, query: $q, first: 100, after: $after) {
    repositoryCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on Repository { nameWithOwner visibility isArchived } }
  }
}`;

async function graphql<T>(token: string, query: string, variables: Record<string, unknown>, fetchImpl: Fetch): Promise<T & { rateLimit: RateLimit }> {
  return (await graphqlWithErrors<T>(token, query, variables, fetchImpl)).data;
}

/** graphql, and whether GitHub said anything went wrong beside the data it did return (a partial response). */
async function graphqlWithErrors<T>(token: string, query: string, variables: Record<string, unknown>, fetchImpl: Fetch): Promise<{ data: T & { rateLimit: RateLimit }; partial: boolean; why: string }> {
  const res = await fetchImpl(GRAPHQL, {
    method: 'POST',
    headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new GithubApiError(`GitHub GraphQL failed (HTTP ${res.status})`, res.status);
  const body = await res.json() as { data?: T & { rateLimit: RateLimit }; errors?: Array<{ message?: string; type?: string }> };
  if (!body.data) {
    const why = body.errors?.map(e => e.type ?? e.message).filter(Boolean).join('; ') || 'no data';
    throw new GithubApiError(`GitHub GraphQL failed: ${why}`, 502);
  }
  // NOT_FOUND names a node that is gone (a deleted PR): the rest of the answer is whole.
  const failed = (body.errors ?? []).filter(e => e.type !== 'NOT_FOUND');
  return { data: body.data, partial: failed.length > 0, why: failed.map(e => e.type ?? e.message).filter(Boolean).join('; ') };
}

/**
 * A timeout, ours or GitHub's, is worth a smaller page: an HTTP 502/504, our
 * own 30 s abort, or a GraphQL error that says it timed out. Other GraphQL
 * errors (NOT_FOUND, FORBIDDEN, a bad query) fail the same at any size.
 */
const tooBig = (err: unknown) => {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return true;
  if (!(err instanceof GithubApiError) || isRateLimited(err)) return false;
  return /\(HTTP 50[24]\)/.test(err.message) || (err.status === 502 && /timeout|timed out/i.test(err.message));
};

async function shrinking<T>(run: (first: number) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await run(PAGE_SIZES[i]); } catch (err) { if (!tooBig(err) || i === PAGE_SIZES.length - 1) throw err; }
  }
}

export async function fetchPrPage(token: string, repo: string, after: string | null, fetchImpl: Fetch = fetch): Promise<Page> {
  const [owner, name] = repo.split('/');
  const d = await shrinking(first => graphql<{ repository: { visibility: string; pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: PrNode[] } } | null }>(
    token, PR_PAGE_QUERY, { owner, name, after, first }, fetchImpl));
  if (!d.repository) throw new GithubApiError(`repository ${repo} not found or not readable with this token`, 404);
  const prs = d.repository.pullRequests;
  return { visibility: d.repository.visibility.toLowerCase(), nodes: prs.nodes, hasNextPage: prs.pageInfo.hasNextPage, endCursor: prs.pageInfo.endCursor, rateLimit: d.rateLimit };
}

/** One page of an owner's PRs updated since `since` (searchSync). */
export async function searchPrPage(token: string, owner: string, since: Date, after: string | null, fetchImpl: Fetch = fetch): Promise<SearchPage> {
  // Newest-updated first: a PR updated while a search is paged moves above
  // what was read, and is after the search's start, so the next pass has it.
  const q = `org:${owner} is:pr updated:>=${since.toISOString().replace(/\.\d{3}Z$/, 'Z')} sort:updated-desc`;
  const d = await shrinking(first => graphql<{ search: { issueCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<SearchNode | Record<string, never>> } }>(
    token, PR_SEARCH_QUERY, { q, after, first }, fetchImpl));
  const nodes = d.search.nodes.filter((n): n is SearchNode => typeof (n as SearchNode).id === 'string');
  return { issueCount: d.search.issueCount, nodes, hasNextPage: d.search.pageInfo.hasNextPage, endCursor: d.search.pageInfo.endCursor, rateLimit: d.rateLimit };
}

// The run ledger's outcome read (services/runLedger/outcomes.ts OutcomeNode), for PRs that merged or closed: its
// title and body (for a PR the ingester read before the ledger was on, at no extra points), who
// reviewed which head, who started each review thread, and each commit's GitHub Actions suites (app 15368) with every
// attempt of their runs. Its cost is the commits' and suites' connections: about 2 points a PR at these sizes.
export const OUTCOME_BATCH = 20;
const OUTCOME_QUERY = `query PrOutcomes($ids: [ID!]!) {
  ${RATE}
  nodes(ids: $ids) { ... on PullRequest { id number title body createdAt mergedAt repository { nameWithOwner }
    reviews(first: 60) { nodes { author { login __typename } state commit { oid } } }
    reviewThreads(first: 60) { nodes { comments(first: 1) { nodes { author { login __typename } } } } }
    commits(first: 30) { totalCount nodes { commit { oid message
      checkSuites(first: 5, filterBy: { appId: 15368 }) { totalCount nodes { status conclusion
        checkRuns(first: 30, filterBy: { checkType: ALL }) { nodes { name } } } } } } }
  } }
}`;

/**
 * The outcome read of up to OUTCOME_BATCH PRs by node id; a PR GitHub no longer has is left out. `complete` is false
 * when GitHub also returned errors, so a PR left out may only have failed to load.
 */
export async function fetchPrOutcomes(token: string, ids: string[], fetchImpl: Fetch = fetch): Promise<{ nodes: OutcomeNode[]; rateLimit: RateLimit; complete: boolean }> {
  const { data: d, partial } = await graphqlWithErrors<{ nodes: Array<OutcomeNode | null> }>(token, OUTCOME_QUERY, { ids: ids.slice(0, OUTCOME_BATCH) }, fetchImpl);
  // A node with any connection missing (a nested timeout) is left out like a failed one, never read as zero findings.
  const whole = (n: OutcomeNode | null): n is OutcomeNode => !!n && typeof n.id === 'string' && !!n.commits?.nodes && !!n.reviews?.nodes && !!n.reviewThreads?.nodes
    && n.reviews.nodes.every(r => !!r)
    && n.reviewThreads.nodes.every(t => !!t?.comments?.nodes)
    && n.commits.nodes.every(c => !!c?.commit?.checkSuites?.nodes && c.commit.checkSuites.nodes.every(s => !!s?.checkRuns?.nodes && s.checkRuns.nodes.every(r => !!r)));
  const nodes = d.nodes.filter(whole);
  return { nodes, rateLimit: d.rateLimit, complete: !partial && nodes.length === d.nodes.filter(n => n !== null).length };
}

/** A merge commit's parent and changed files with their patches (REST, the core budget): what the blame pass blames. */
export async function fetchCommitFiles(token: string, repo: string, sha: string, fetchImpl: Fetch = fetch): Promise<{ parent: string | null; files: Array<{ filename: string; status: string; patch?: string | null; previous_filename?: string | null }>; rateLimit: RateLimit | null }> {
  const res = await githubGet(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(sha)}`, token, { fetchImpl });
  const remaining = Number(res.headers['x-ratelimit-remaining']);
  const reset = Number(res.headers['x-ratelimit-reset']);
  // REST's own budget (5,000 an hour), for the caller's reserve; GitHub doesn't send the limit in every response.
  const rateLimit: RateLimit | null = Number.isFinite(remaining) ? { remaining, limit: 5000, resetAt: new Date((Number.isFinite(reset) ? reset : Date.now() / 1000 + 3600) * 1000).toISOString() } : null;
  // Every 429, and a 403 with no requests left, a Retry-After or a body that says so (the secondary limit), is REST's
  // rate limit (isRateLimited reads "rate limit"); any other 403 is a refusal.
  const message = res.body && typeof res.body === 'object' ? String((res.body as { message?: unknown }).message ?? '') : '';
  if (res.status === 429 || (res.status === 403 && (remaining === 0 || res.headers['retry-after'] != null || /rate limit/i.test(message)))) {
    throw new GithubApiError(`${REST_RATE_LIMIT} reading a commit (HTTP ${res.status})`, res.status);
  }
  if (res.status !== 200 || !res.body || typeof res.body !== 'object') throw new GithubApiError(`GitHub commit read failed (HTTP ${res.status})`, res.status);
  const b = res.body as { parents?: Array<{ sha?: string }>; files?: Array<{ filename: string; status: string; patch?: string; previous_filename?: string }> };
  return { parent: b.parents?.[0]?.sha ?? null, files: Array.isArray(b.files) ? b.files : [], rateLimit };
}

/**
 * GitHub's blame of up to BLAME_FILES files at one commit, in one query (each file an alias). A file GitHub can't
 * blame (gone at that commit, binary) comes back empty; any other error beside the data throws, so nothing is marked
 * blamed on a partial answer.
 */
export async function fetchBlame(token: string, repo: string, rev: string, paths: string[], fetchImpl: Fetch = fetch): Promise<{ blame: Map<string, BlameRange[]>; rateLimit: RateLimit }> {
  const [owner, name] = repo.split('/');
  const list = paths.slice(0, BLAME_FILES);
  const vars = list.map((_, i) => `$p${i}: String!`).join(', ');
  const fields = list.map((_, i) => `f${i}: blame(path: $p${i}) { ranges { startingLine endingLine commit { oid } } }`).join('\n        ');
  const query = `query Blame($owner: String!, $name: String!, $rev: String!${vars ? `, ${vars}` : ''}) {
  ${RATE}
  repository(owner: $owner, name: $name) { object(expression: $rev) { ... on Commit {
        ${fields}
  } } }
}`;
  const variables: Record<string, unknown> = { owner, name, rev };
  list.forEach((p, i) => { variables[`p${i}`] = p; });
  const { data: d, partial, why } = await graphqlWithErrors<{ repository: { object: Record<string, { ranges: BlameRange[] } | null> | null } | null }>(token, query, variables, fetchImpl);
  // A file whose blame failed (a timeout, an error beside the data) isn't one with nothing to blame: the fix is tried
  // again (outcomeStore.ts blamePass), never marked blamed on part of an answer. A RATE_LIMITED type stops the pass.
  if (partial) throw new BlameIncompleteError(`GitHub GraphQL blame incomplete: ${why || 'errors beside the data'}`, d.rateLimit ?? null);
  const obj = d.repository?.object ?? {};
  return { blame: new Map(list.map((p, i) => [p, obj[`f${i}`]?.ranges ?? []])), rateLimit: d.rateLimit };
}

/** A blame answer with errors beside its data, and the rate limit it still reported, for the pass's reserve. */
export class BlameIncompleteError extends GithubApiError {
  constructor(message: string, readonly rateLimit: RateLimit | null) { super(message, 502); }
}

/**
 * What the ingester makes of a blame pass that threw: REST's own limit ends only this pass (the ingester's other passes
 * are GraphQL, which may have room left); a GraphQL limit pauses the ingester, by the reset a partial blame reported
 * (BlameIncompleteError) when it carried one; anything else is logged by the caller and changes nothing.
 */
export function blamePassFailure(err: unknown): { blamed: 0; rate: RateLimit | null; paused: boolean } {
  if (!isRateLimited(err) || isRestRateLimited(err)) return { blamed: 0, rate: null, paused: false };
  return { blamed: 0, rate: (err as { rateLimit?: RateLimit | null }).rateLimit ?? null, paused: true };
}

/** The message of a REST rate-limit error (isRestRateLimited), which pauses only the pass that met it. */
const REST_RATE_LIMIT = 'GitHub REST rate limit reached';

/** A rate limit on REST's own budget: GraphQL's, which the ingester's other passes use, may have room left. */
export function isRestRateLimited(err: unknown): boolean {
  return err instanceof GithubApiError && err.message.startsWith(REST_RATE_LIMIT);
}

/** The commit read's definite answer that there is nothing to blame: GitHub has no such commit (404, 422). */
export function isGoneCommit(err: unknown): boolean {
  return err instanceof GithubApiError && (err.status === 404 || err.status === 422) && err.message.startsWith('GitHub commit read failed');
}

/** GitHub refused for the rate limit: wait for the reset rather than retry each repo. */
export function isRateLimited(err: unknown): boolean {
  if (!(err instanceof GithubApiError)) return false;
  return /RATE_LIMIT/.test(err.message) || err.status === 429 || (err.status === 403 && /rate limit/i.test(err.message));
}

const repoInfo = (n: { nameWithOwner: string; visibility: string; isArchived: boolean }): RepoInfo =>
  ({ repo: n.nameWithOwner.toLowerCase(), visibility: n.visibility.toLowerCase(), archived: n.isArchived });

export async function listOrgRepos(token: string, org: string, fetchImpl: Fetch = fetch): Promise<{ repos: RepoInfo[]; rateLimit: RateLimit | null }> {
  const repos: RepoInfo[] = []; let after: string | null = null; let rateLimit: RateLimit | null = null;
  for (let i = 0; i < 100; i++) {
    const d: { rateLimit: RateLimit; organization: { repositories: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ nameWithOwner: string; visibility: string; isArchived: boolean }> } } | null }
      = await graphql(token, ORG_REPOS_QUERY, { org, after }, fetchImpl);
    rateLimit = d.rateLimit;
    if (!d.organization) break;
    repos.push(...d.organization.repositories.nodes.map(repoInfo));
    if (!d.organization.repositories.pageInfo.hasNextPage) break;
    after = d.organization.repositories.pageInfo.endCursor;
  }
  return { repos, rateLimit };
}

export async function listTopicRepos(token: string, org: string, topic: string, fetchImpl: Fetch = fetch): Promise<{ repos: RepoInfo[]; rateLimit: RateLimit | null }> {
  const repos: RepoInfo[] = []; let after: string | null = null; let rateLimit: RateLimit | null = null;
  for (let i = 0; i < 10; i++) {
    const d: { rateLimit: RateLimit; search: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ nameWithOwner: string; visibility: string; isArchived: boolean }> } }
      = await graphql(token, TOPIC_QUERY, { q: `org:${org} topic:${topic} archived:false`, after }, fetchImpl);
    rateLimit = d.rateLimit;
    repos.push(...d.search.nodes.filter(n => n?.nameWithOwner).map(repoInfo));
    if (!d.search.pageInfo.hasNextPage) break;
    after = d.search.pageInfo.endCursor;
  }
  return { repos, rateLimit };
}
