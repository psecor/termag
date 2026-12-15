// A review session's checkout brought to its pull request's head:
// `POST /api/prs/:owner/:repo/:number/review-checkout` with `{ projectId, workstream }`. A review of someone else's PR
// runs read-only (no shell), so its reviewer can't fetch a head the author pushed after round 1, and before this
// nothing moved the checkout: round 2 read round 1's head, and the head gate held Approve. The browser calls this when
// a review session opens and before Check the fixes; the box's git-worktree-pr-catch-up (agent/git-worktree-pr.js)
// moves only a worktree on a branch marked pr or fork, with hooks off, and never writes the mark.
import { GithubApiError } from './githubCredential';
import type { PrHead, PrRef } from './prReview';
import { parsePrRef, PrInputError } from './prReview';
import type { RouteResult } from '../routes/routeResult';

/** The agent capability git-worktree-pr-catch-up needs (agent/git-worktree-pr.js). */
export const WORKTREE_PR_CATCH_UP_CAPABILITY = 'worktree-pr-catch-up-v1';
/** The box's fetch and its move get 90 s each (agent/git-worktree-pr.js), and the ref steps a few seconds. */
export const CATCH_UP_TIMEOUT_MS = 240_000;

const WORKSTREAM = /^[A-Za-z0-9_-]{1,80}$/;
const OID = /^[0-9a-f]{40}$/;

/** What the box answered: HEAD after (`at`), whether it moved, and why not (`kept`). */
export interface ReviewCheckoutResult {
  head: string;
  at: string;
  moved: boolean;
  kept?: 'ahead' | 'changes' | 'diverged';
}

/** The review's project, as far as this needs it. */
export interface ReviewCheckoutProject {
  /** The project's directory on its box (services/tmux.ts projectDirFor). */
  dir: string;
  host: { userId: string; instanceId: string | null };
  /** A multi-repo project (services/projectRepos.ts isWorkspace): its review's checkout is a repository under it. */
  workspace: boolean;
  /** Why its box can't take a call now (services/boxPowerPolicy.ts powerStateError), or null. */
  parked: string | null;
}

export interface ReviewCheckoutDeps {
  tokenFor: (userId: string) => Promise<string | null>;
  head: (token: string, ref: PrRef) => Promise<PrHead>;
  /** The user's PR links to their live workstreams (services/workstreamPrs.ts list). */
  links: (userId: string) => Promise<Array<{ repo: string; number: number; workstream: { projectId: string; workstream: string } }>>;
  /** One of the user's own live projects, or null. */
  project: (userId: string, projectId: string) => Promise<ReviewCheckoutProject | null>;
  connected: (host: ReviewCheckoutProject['host']) => boolean;
  capabilities: (host: ReviewCheckoutProject['host']) => string[];
  send: (host: ReviewCheckoutProject['host'], type: string, payload: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  /** A GitHub failure as the browser should see it (routes/prs.ts githubFailure). */
  githubFailure: (err: GithubApiError) => { status: number; error: string };
}

const refused = (status: number, code: string, error: string): RouteResult => ({ status, body: { error, code } });

/**
 * Brings the review's checkout to the PR's head as GitHub has it now. Only a workstream the user linked to this PR
 * (a review session), in one of their own projects; the box then moves it only where its branch is a pull
 * request's. Answers 200 with what the box did, or a refusal with a `code` the browser can say: `box-parked` and
 * `box-offline` (never woken for this), `agent-old` (no worktree-pr-catch-up-v1 yet), `multi-repo`, `closed`, `box`.
 */
export async function catchUpReviewCheckout(
  userId: string, params: { owner?: string; repo?: string; number?: string }, body: unknown, deps: ReviewCheckoutDeps,
): Promise<RouteResult> {
  let ref: PrRef;
  try { ref = parsePrRef(params.owner, params.repo, params.number); } catch (err) {
    if (err instanceof PrInputError) return { status: 400, body: { error: err.message } };
    throw err;
  }
  const { projectId, workstream } = (body ?? {}) as { projectId?: unknown; workstream?: unknown };
  if (typeof projectId !== 'string' || !projectId || typeof workstream !== 'string' || !WORKSTREAM.test(workstream) || workstream === 'main') {
    return { status: 400, body: { error: 'projectId and a review session\'s workstream required' } };
  }
  const repo = `${ref.owner}/${ref.name}`.toLowerCase();
  const linked = (await deps.links(userId)).some(l => l.repo.toLowerCase() === repo && l.number === ref.number
    && l.workstream.projectId === projectId && l.workstream.workstream === workstream);
  if (!linked) return { status: 404, body: { error: 'That session is not a review of this pull request' } };
  const project = await deps.project(userId, projectId);
  if (!project) return { status: 404, body: { error: 'No such project of yours' } };
  if (project.workspace) return refused(409, 'multi-repo', "A review in a project with several repositories can't be moved to the new head yet.");
  if (project.parked) return refused(409, 'box-parked', project.parked);
  if (!deps.connected(project.host)) return refused(503, 'box-offline', 'Box agent is not connected');
  if (!deps.capabilities(project.host).includes(WORKTREE_PR_CATCH_UP_CAPABILITY)) {
    return refused(409, 'agent-old', "This box's agent can't move a review's checkout to a new head yet: termag's box update brings it.");
  }
  const token = await deps.tokenFor(userId);
  if (!token) return { status: 409, body: { error: 'Connect GitHub in Settings first.' } };
  let head: PrHead;
  try { head = await deps.head(token, ref); } catch (err) {
    if (!(err instanceof GithubApiError)) throw err;
    const failure = deps.githubFailure(err);
    return { status: failure.status, body: { error: failure.error } };
  }
  if (head.state !== 'OPEN') return refused(409, 'closed', `The pull request is ${head.state.toLowerCase()}.`);
  let got: unknown;
  try {
    got = await deps.send(project.host, 'git-worktree-pr-catch-up', {
      projectDir: project.dir, worktreeName: workstream, number: ref.number, headOid: head.headOid,
    }, CATCH_UP_TIMEOUT_MS);
  } catch (err) {
    return refused(409, 'box', `Couldn't move the checkout: ${err instanceof Error ? err.message : String(err)}`);
  }
  const answer = resultOf(got, head.headOid);
  if (!answer) return refused(502, 'box', "Couldn't move the checkout: the box's answer wasn't one termag reads");
  return { status: 200, body: answer };
}

/** The box's answer, read strictly: for the head asked about, a commit for `at`, and only the known reasons. */
function resultOf(got: unknown, headOid: string): ReviewCheckoutResult | null {
  if (!got || typeof got !== 'object') return null;
  const g = got as Record<string, unknown>;
  if (g.ok !== true || g.head !== headOid || typeof g.at !== 'string' || !OID.test(g.at) || typeof g.moved !== 'boolean') return null;
  const kept = g.kept === 'ahead' || g.kept === 'changes' || g.kept === 'diverged' ? g.kept : undefined;
  return { head: headOid, at: g.at, moved: g.moved, ...(kept && !g.moved ? { kept } : {}) };
}
