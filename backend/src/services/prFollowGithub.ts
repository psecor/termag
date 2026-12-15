/**
 * Session follow's GitHub reads, with
 * the user's stored `gh` token, which goes in the Authorization header and
 * nowhere else.
 *
 *   - lightRead: every PR a user follows, LIGHT_BATCH to a query as aliased
 *     lookups, with only what says whether a PR changed, plus the token's
 *     rateLimit. About one point of the 5000 an hour, whatever the batch size.
 *   - detailRead: one PR's checks on its head, reviews, comments and review
 *     threads' comments, made only when its light read changed; then, for
 *     each organization member or collaborator who commented, whether they
 *     can write to the repository (canWrite: one REST call per person and
 *     repository an hour).
 */

import { GithubApiError } from './githubCredential';
import { headers } from './prPipelineGithub';
import { isFailedConclusion, type PrCheck, type PrDetail, type PrItem, type PrLight } from './prFollow';

type Fetch = typeof fetch;
type Raw = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const API = 'https://api.github.com';

/** The most PRs one light query looks up. */
export const LIGHT_BATCH = 20;

export interface PrIdent { repo: string; number: number }
export interface RateLimit { remaining: number; limit: number; resetAt: string | null; cost: number }

const REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

async function post(token: string, query: string, variables: Record<string, unknown>, fetchImpl: Fetch): Promise<{ data: Raw; errors: string }> {
  const res = await fetchImpl(`${API}/graphql`, {
    method: 'POST',
    headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    // A 403 or 429 with a rate-limit message is GitHub's secondary limit: the caller backs off.
    let why = '';
    try { why = String(((await res.json()) as { message?: unknown })?.message ?? ''); } catch { /* an HTML page */ }
    throw new GithubApiError(`GitHub read failed (HTTP ${res.status})${/rate limit/i.test(why) ? ': rate limit' : ''}`, res.status);
  }
  const body = await res.json() as { data?: Raw; errors?: { type?: string; message?: string }[] };
  const errors = body.errors?.map(e => (e.type === 'RATE_LIMITED' ? 'RATE_LIMITED' : e.message)).filter(Boolean).join('; ') ?? '';
  if (/RATE_LIMITED/.test(errors)) throw new GithubApiError(`GitHub read failed: rate limit`, 403);
  if (!body.data) throw new GithubApiError(`GitHub read failed: ${errors || 'no data'}`, 502);
  return { data: body.data, errors };
}

function rateOf(data: Raw): RateLimit | null {
  const r = data?.rateLimit;
  return r && typeof r.remaining === 'number' && typeof r.limit === 'number'
    ? { remaining: r.remaining, limit: r.limit, resetAt: typeof r.resetAt === 'string' ? r.resetAt : null, cost: typeof r.cost === 'number' ? r.cost : 1 }
    : null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export function parseLight(pr: Raw): PrLight | null {
  if (!pr || typeof pr.state !== 'string') return null;
  const state = pr.state === 'MERGED' || pr.state === 'CLOSED' ? pr.state : 'OPEN';
  return {
    state,
    updatedAt: str(pr.updatedAt),
    head: str(pr.headRefOid),
    mergeable: str(pr.mergeable),
    reviewDecision: str(pr.reviewDecision),
    rollup: str(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
    counts: countsOf(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts),
  };
}

/** The head's checks counted by state, the states with any: a signature that moves as each check finishes. */
export function countsOf(contexts: Raw): string | null {
  if (!contexts) return null;
  const part = (list: Raw) => ((Array.isArray(list) ? list : []) as Raw[])
    .filter(c => typeof c?.state === 'string' && typeof c?.count === 'number' && c.count > 0)
    .map(c => `${c.state}:${c.count}`).sort().join(',');
  return `${part(contexts.checkRunCountsByState)}|${part(contexts.statusContextCountsByState)}`;
}

const LIGHT_FIELDS = `state updatedAt headRefOid mergeable reviewDecision commits(last: 1) { nodes { commit { statusCheckRollup { state
      contexts(first: 1) { checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } }`;

/** The light query for a batch: one aliased lookup per PR, variables named by index. */
export function lightQuery(prs: PrIdent[]): { query: string; variables: Record<string, unknown> } {
  const vars: string[] = [];
  const parts: string[] = [];
  const variables: Record<string, unknown> = {};
  prs.forEach((p, i) => {
    const m = REPO.exec(p.repo);
    if (!m) return;
    vars.push(`$o${i}: String!, $n${i}: String!, $p${i}: Int!`);
    variables[`o${i}`] = m[1];
    variables[`n${i}`] = m[2];
    variables[`p${i}`] = p.number;
    parts.push(`  r${i}: repository(owner: $o${i}, name: $n${i}) { pullRequest(number: $p${i}) { ${LIGHT_FIELDS} } }`);
  });
  return {
    query: `query FollowLight(${vars.join(', ')}) {\n  rateLimit { remaining limit resetAt cost }\n${parts.join('\n')}\n}`,
    variables,
  };
}

/**
 * The light read of up to LIGHT_BATCH PRs. A PR GitHub doesn't return (gone,
 * or the token can't see it: GraphQL answers its part with an error and null)
 * is null, and the rest are still read.
 */
export async function lightRead(token: string, prs: PrIdent[], fetchImpl: Fetch = fetch): Promise<{ prs: (PrLight | null)[]; rate: RateLimit | null }> {
  if (prs.length > LIGHT_BATCH) throw new Error(`lightRead takes at most ${LIGHT_BATCH} PRs`);
  const { query, variables } = lightQuery(prs);
  const { data } = await post(token, query, variables, fetchImpl);
  return { prs: prs.map((_, i) => parseLight(data?.[`r${i}`]?.pullRequest)), rate: rateOf(data) };
}

const COMMENTS = 30;
const REVIEWS = 30;
const THREADS = 100;
const THREAD_COMMENTS = 20;

export const DETAIL_QUERY = `query FollowDetail($owner: String!, $name: String!, $number: Int!) {
  rateLimit { remaining limit resetAt cost }
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    ${LIGHT_FIELDS}
    head: commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name status conclusion detailsUrl isRequired(pullRequestNumber: $number) }
      ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: $number) }
    } } } } } }
    comments(last: ${COMMENTS}) { nodes { id body createdAt url authorAssociation author { login __typename } } }
    reviews(last: ${REVIEWS}) { nodes { id state body submittedAt url authorAssociation author { login __typename } } }
    reviewThreads(last: ${THREADS}) { nodes { path line comments(last: ${THREAD_COMMENTS}) { nodes { id body createdAt url authorAssociation author { login __typename } } } } }
  } }
}`;

function check(n: Raw): PrCheck | null {
  if (n?.__typename === 'CheckRun' && typeof n.name === 'string') {
    // A run still going has no conclusion yet: not failed.
    return { name: n.name, failed: n.status === 'COMPLETED' && isFailedConclusion(n.conclusion), required: n.isRequired === true, url: str(n.detailsUrl) };
  }
  if (n?.__typename === 'StatusContext' && typeof n.context === 'string') {
    return { name: n.context, failed: n.state === 'FAILURE' || n.state === 'ERROR', required: n.isRequired === true, url: str(n.targetUrl) };
  }
  return null;
}

/**
 * Who may be quoted, as GitHub says on a comment (CommentAuthorAssociation): the repository's owner, a member of its
 * organization, a collaborator on it. Only the owner is sure to write; a member or a collaborator is quoted only once
 * GitHub's permission API says they can write (canWrite, in detailRead), since membership grants no write by itself
 * and a collaborator may have read only (review, #2035).
 */
const WRITERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const ASKED = new Set(['MEMBER', 'COLLABORATOR']);

/**
 * The GitHub Apps whose text is quoted: the review apps this repository's admins installed to review its PRs, Bugbot
 * (cursor) and Devin, whose findings are their own. Any other app is named, never quoted: GitHub Actions or an app
 * that echoes other people's words (a pull_request_target job, a bot repeating a comment) would carry an outsider's
 * text into the quoted part (review, #2035).
 */
const QUOTED_APPS = /^(cursor|devin-ai-integration)(\[bot\])?$/i;

function item(kind: PrItem['kind'], n: Raw, extra: { path?: unknown; line?: unknown } = {}): PrItem | null {
  const at = str(kind === 'review' ? n?.submittedAt : n?.createdAt);
  if (!n || typeof n.id !== 'string' || !at || typeof n.body !== 'string') return null;
  return {
    kind, id: n.id, at, body: n.body,
    author: str(n.author?.login), bot: n.author?.__typename === 'Bot',
    state: kind === 'review' ? str(n.state) : null,
    url: str(n.url),
    path: str(extra.path),
    line: Number.isInteger(extra.line) ? extra.line as number : null,
    // An allow-listed review app; or a person who may write, checked further in detailRead.
    trusted: n.author?.__typename === 'Bot' ? QUOTED_APPS.test(str(n.author?.login) ?? '') : WRITERS.has(n.authorAssociation),
    ...(n.author?.__typename !== 'Bot' && WRITERS.has(n.authorAssociation) ? { association: n.authorAssociation as PrItem['association'] } : {}),
  };
}

export function parseDetail(data: Raw): PrDetail | null {
  const pr = data?.repository?.pullRequest;
  const light = parseLight(pr);
  if (!light) return null;
  const contexts = (pr.head?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []) as Raw[];
  const capped: string[] = [];
  // A list answered full may have had more: its oldest item's time says how far back the read reached.
  const list = (nodes: Raw, max: number, make: (n: Raw) => PrItem | null): PrItem[] => {
    const all = ((Array.isArray(nodes) ? nodes : []) as Raw[]).map(make).filter((i): i is PrItem => i !== null);
    if (Array.isArray(nodes) && nodes.length >= max && all.length) capped.push(all.reduce((m, i) => (i.at < m ? i.at : m), all[0].at));
    return all;
  };
  const threads = (pr.reviewThreads?.nodes ?? []) as Raw[];
  const threadItems = threads.map(t => list(t?.comments?.nodes, THREAD_COMMENTS, n => item('thread', n, { path: t.path, line: t.line })));
  if (threads.length >= THREADS) {
    const firsts = threadItems.map(t => t[0]?.at).filter((a): a is string => !!a);
    if (firsts.length) capped.push(firsts.reduce((m, a) => (a < m ? a : m)));
  }
  const items: PrItem[] = [
    ...list(pr.comments?.nodes, COMMENTS, n => item('comment', n)),
    // A pending review is the viewer's own draft; GitHub lists it only to them.
    ...list(pr.reviews?.nodes, REVIEWS, n => (n?.state === 'PENDING' ? null : item('review', n))),
    ...threadItems.flat(),
  ];
  return {
    ...light,
    viewer: str(data?.viewer?.login) ?? '',
    checks: contexts.map(check).filter((c): c is PrCheck => c !== null),
    items,
    capped,
  };
}

/** One PR in detail; null when GitHub has no such PR for this token. Its members' and collaborators' write, checked. */
export async function detailRead(token: string, pr: PrIdent, fetchImpl: Fetch = fetch): Promise<{ pr: PrDetail | null; rate: RateLimit | null }> {
  const m = REPO.exec(pr.repo);
  if (!m) return { pr: null, rate: null };
  const { data } = await post(token, DETAIL_QUERY, { owner: m[1], name: m[2], number: pr.number }, fetchImpl);
  const detail = parseDetail(data);
  return { pr: detail ? await withWriters(token, pr.repo, detail, fetchImpl) : null, rate: rateOf(data) };
}

/** The repository roles that can write, as the permission API's `permission` says them (prReview.ts checkReviewBypass). */
const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);
/** How long a person's answer is kept: an hour, a yes or a no. */
export const PERMISSION_TTL_MS = 60 * 60_000;
const PERMISSIONS_MAX = 5000;
const permissions = new Map<string, { write: boolean; at: number }>();

/** For tests: forget every kept answer. */
export function forgetPermissions(): void {
  permissions.clear();
}

/**
 * Whether GitHub says this person can write to the repository (GET …/collaborators/{user}/permission: admin, maintain
 * or write), kept an hour per repository and person. Null when GitHub doesn't answer (a 5xx, a 403, the network): not
 * kept, and not a no, so the caller can read again rather than drop a writer's text for good (Devin and Bugbot, #2035).
 */
export async function canWrite(token: string, repo: string, login: string, fetchImpl: Fetch = fetch, now = Date.now()): Promise<boolean | null> {
  const m = REPO.exec(repo);
  if (!m || !/^[A-Za-z0-9-]{1,39}$/.test(login)) return false;
  const key = `${repo.toLowerCase()}\n${login.toLowerCase()}`;
  const kept = permissions.get(key);
  if (kept && now - kept.at < PERMISSION_TTL_MS) return kept.write;
  let write: boolean;
  try {
    const res = await fetchImpl(`${API}/repos/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}/collaborators/${encodeURIComponent(login)}/permission`, { headers: headers(token) });
    // Not a collaborator at all (404) is an answer; anything else isn't.
    if (res.status === 404) write = false;
    else if (!res.ok) return null;
    else {
      const body = await res.json() as { permission?: unknown };
      write = typeof body?.permission === 'string' && WRITE_ROLES.has(body.permission.toLowerCase());
    }
  } catch {
    return null;
  }
  if (permissions.size >= PERMISSIONS_MAX) permissions.clear();
  permissions.set(key, { write, at: now });
  return write;
}

/**
 * A detail read with each member's and collaborator's text kept only if GitHub says they can write. One GitHub doesn't
 * answer about fails the whole read, as any read error does (the watcher backs off and reads it again, its snapshot
 * unmoved), so a writer's comment is never taken as an outsider's and lost to a blip (Devin and Bugbot, #2035).
 */
export async function withWriters(token: string, repo: string, d: PrDetail, fetchImpl: Fetch = fetch, now = Date.now()): Promise<PrDetail> {
  const asked = (i: PrItem) => i.trusted === true && !i.bot && !!i.association && ASKED.has(i.association);
  const logins = [...new Set(d.items.filter(asked).map(i => i.author).filter((a): a is string => !!a))];
  if (!logins.length) return d;
  const answers = await Promise.all(logins.map(async l => [l, await canWrite(token, repo, l, fetchImpl, now)] as const));
  const unknown = answers.filter(([, a]) => a === null).map(([l]) => l);
  if (unknown.length) throw new GithubApiError(`GitHub couldn't say whether ${unknown.join(', ')} can write to ${repo}; read again later`, 503);
  const yes = new Set(answers.filter(([, a]) => a === true).map(([l]) => l));
  return { ...d, items: d.items.map(i => (asked(i) && !(i.author && yes.has(i.author)) ? { ...i, trusted: false } : i)) };
}
