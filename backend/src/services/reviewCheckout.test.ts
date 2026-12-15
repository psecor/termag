import { describe, expect, it, vi } from 'vitest';
import { GithubApiError } from './githubCredential';
import { catchUpReviewCheckout, CATCH_UP_TIMEOUT_MS, WORKTREE_PR_CATCH_UP_CAPABILITY, type ReviewCheckoutDeps } from './reviewCheckout';

const OLD = '509593b3'.padEnd(40, '0');
const NEW = '54c4d1d0'.padEnd(40, '1');
const params = { owner: 'example-org', repo: 'webapp', number: '80246' };
// A real setup's names: project webapp-synthetic (not the repository's name), its review's workstream cut short.
const body = { projectId: 'p1', workstream: 'webapp-pr80246-dev-stack-prune-stale-pull-orph' };

function deps(over: Partial<ReviewCheckoutDeps> = {}): ReviewCheckoutDeps & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => ({ ok: true, head: NEW, at: NEW, moved: true, from: OLD }));
  return {
    tokenFor: async () => 'tok',
    head: async () => ({ state: 'OPEN', branch: 'dev-stack-prune-stale-pull-orphans', sameRepo: true, headOid: NEW }),
    links: async () => [{ repo: 'example-org/webapp', number: 80246, workstream: { projectId: 'p1', workstream: 'webapp-pr80246-dev-stack-prune-stale-pull-orph' } }],
    project: async () => ({ dir: '/home/ada/termag/projects/webapp-synthetic', host: { userId: 'u1', instanceId: 'i1' }, workspace: false, parked: null }),
    connected: () => true,
    capabilities: () => ['worktree-pr-v1', WORKTREE_PR_CATCH_UP_CAPABILITY],
    githubFailure: err => ({ status: 502, error: err.message }),
    ...over,
    send: (over.send as ReturnType<typeof vi.fn>) ?? send,
  } as ReviewCheckoutDeps & { send: ReturnType<typeof vi.fn> };
}

describe('catchUpReviewCheckout', () => {
  it("asks the box to bring the review's checkout to the PR's head as GitHub has it now (round 2)", async () => {
    const d = deps();
    const got = await catchUpReviewCheckout('u1', params, body, d);
    expect(got).toEqual({ status: 200, body: { head: NEW, at: NEW, moved: true } });
    expect(d.send).toHaveBeenCalledWith({ userId: 'u1', instanceId: 'i1' }, 'git-worktree-pr-catch-up', {
      projectDir: '/home/ada/termag/projects/webapp-synthetic', worktreeName: 'webapp-pr80246-dev-stack-prune-stale-pull-orph', number: 80246, headOid: NEW,
    }, CATCH_UP_TIMEOUT_MS);
  });

  it('says why the box left the checkout where it is, and reads only the reasons it knows', async () => {
    const kept = deps({ send: vi.fn(async () => ({ ok: true, head: NEW, at: OLD, moved: false, kept: 'changes' })) });
    expect((await catchUpReviewCheckout('u1', params, body, kept)).body).toEqual({ head: NEW, at: OLD, moved: false, kept: 'changes' });
    const odd = deps({ send: vi.fn(async () => ({ ok: true, head: NEW, at: OLD, moved: false, kept: 'something else' })) });
    expect((await catchUpReviewCheckout('u1', params, body, odd)).body).toEqual({ head: NEW, at: OLD, moved: false });
  });

  it('refuses an answer for another head, or one that is not an answer', async () => {
    for (const answer of [{ ok: true, head: OLD, at: OLD, moved: false }, { ok: true, head: NEW, at: 'HEAD', moved: true }, null, 'ok']) {
      const got = await catchUpReviewCheckout('u1', params, body, deps({ send: vi.fn(async () => answer) }));
      expect(got.status).toBe(502);
    }
  });

  it('moves only a workstream the user linked to this PR, never main', async () => {
    const d = deps();
    expect((await catchUpReviewCheckout('u1', params, { ...body, workstream: 'their-own' }, d)).status).toBe(404);
    expect((await catchUpReviewCheckout('u1', { ...params, number: '80247' }, body, d)).status).toBe(404);
    expect((await catchUpReviewCheckout('u1', params, { ...body, projectId: 'p2' }, d)).status).toBe(404);
    for (const bad of [{ ...body, workstream: 'main' }, { ...body, workstream: '../x' }, { projectId: 'p1' }, null]) {
      expect((await catchUpReviewCheckout('u1', params, bad, d)).status).toBe(400);
    }
    expect((await catchUpReviewCheckout('u1', { ...params, number: 'x' }, body, d)).status).toBe(400);
    expect((await catchUpReviewCheckout('u1', params, body, deps({ project: async () => null }))).status).toBe(404);
    expect(d.send).not.toHaveBeenCalled();
  });

  it("never wakes a box, and says what an old agent, a multi-repo project or a closed PR can't do", async () => {
    const codeOf = async (over: Partial<ReviewCheckoutDeps>) => {
      const d = deps(over);
      const got = await catchUpReviewCheckout('u1', params, body, d);
      expect(d.send).not.toHaveBeenCalled();
      return [got.status, (got.body as { code?: string }).code];
    };
    const parked = { dir: '/p', host: { userId: 'u1', instanceId: 'i1' }, workspace: false, parked: 'This box is stopped.' };
    expect(await codeOf({ project: async () => parked })).toEqual([409, 'box-parked']);
    expect(await codeOf({ connected: () => false })).toEqual([503, 'box-offline']);
    expect(await codeOf({ capabilities: () => ['worktree-pr-v1'] })).toEqual([409, 'agent-old']);
    expect(await codeOf({ project: async () => ({ ...parked, parked: null, workspace: true }) })).toEqual([409, 'multi-repo']);
    expect(await codeOf({ head: async () => ({ state: 'MERGED', branch: 'b', sameRepo: true, headOid: NEW }) })).toEqual([409, 'closed']);
    expect(await codeOf({ tokenFor: async () => null })).toEqual([409, undefined]);
    expect(await codeOf({ head: async () => { throw new GithubApiError('Not Found', 404); } })).toEqual([502, undefined]);
  });

  it("passes on the box's refusal (a branch that isn't a pull request's, a fetch that failed)", async () => {
    const d = deps({ send: vi.fn(async () => { throw new Error("feat/x is not a pull request's checkout"); }) });
    expect(await catchUpReviewCheckout('u1', params, body, d)).toEqual({
      status: 409, body: { code: 'box', error: "Couldn't move the checkout: feat/x is not a pull request's checkout" },
    });
  });
});
