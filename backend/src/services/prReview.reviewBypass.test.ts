// the rule for a review chat's No prompts: the PR's author has write access to its
// repository, and it isn't from a fork. Asked of GitHub as the person; anything GitHub can't answer refuses.
import { describe, expect, it } from 'vitest';
import { checkReviewBypass } from './prReview';

const ref = { owner: 'example-org', name: 'termag', number: 4242 };
type Answer = { status?: number; body: unknown };
function github(pr: unknown, perm: Answer | null) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(String(url));
    if (String(url).endsWith('/graphql')) return new Response(JSON.stringify({ data: { repository: { pullRequest: pr } } }), { status: 200 });
    if (!perm) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(perm.body), { status: perm.status ?? 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const samePr = { isCrossRepository: false, headRefName: 'feature/x', author: { login: 'teammate' }, headRepository: { nameWithOwner: 'example-org/termag' }, baseRepository: { nameWithOwner: 'Example-Org/termag' } };

describe('checkReviewBypass', () => {
  it('lets a teammate with write, maintain or admin through, asking their own permission on the base repository', async () => {
    for (const body of [{ permission: 'write' }, { permission: 'admin' }, { permission: 'maintain', role_name: 'maintain' }]) {
      const g = github(samePr, { body });
      // With the base repository, lowercased, which the box's checkout must be a clone of.
      expect(await checkReviewBypass('t', ref, g.fetchImpl)).toEqual({ ok: true, author: 'teammate', headRef: 'feature/x', repo: 'example-org/termag' });
      expect(g.calls[1]).toBe('https://api.github.com/repos/example-org/termag/collaborators/teammate/permission');
    }
  });

  it('never a fork: across repositories, a head repository that differs, or none named', async () => {
    for (const pr of [
      { ...samePr, isCrossRepository: true },
      { ...samePr, headRepository: { nameWithOwner: 'someone/termag' } },
      { ...samePr, headRepository: null },
      { ...samePr, isCrossRepository: undefined },
    ]) {
      const g = github(pr, { body: { permission: 'admin' } });
      expect(await checkReviewBypass('t', ref, g.fetchImpl)).toMatchObject({ ok: false, reason: 'fork' });
      expect(g.calls).toHaveLength(1);
    }
  });

  it("refuses an author who can only read, and anything GitHub can't say", async () => {
    expect(await checkReviewBypass('t', ref, github(samePr, { body: { permission: 'read', role_name: 'triage' } }).fetchImpl)).toMatchObject({ ok: false, reason: 'no-write', error: expect.stringMatching(/teammate can't write to example-org\/termag/) });
    // An org's custom role named like a write role, on a read base: `permission` decides, never `role_name` (review, #1925).
    for (const role_name of ['write', 'maintain', 'admin']) {
      expect(await checkReviewBypass('t', ref, github(samePr, { body: { permission: 'read', role_name } }).fetchImpl)).toMatchObject({ ok: false, reason: 'no-write' });
    }
    expect(await checkReviewBypass('t', ref, github(samePr, { body: { role_name: 'write' } }).fetchImpl)).toMatchObject({ ok: false, reason: 'no-write' });
    expect(await checkReviewBypass('t', ref, github(samePr, null).fetchImpl)).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await checkReviewBypass('t', ref, github({ ...samePr, author: null }, { body: { permission: 'admin' } }).fetchImpl)).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await checkReviewBypass('t', ref, github({ ...samePr, author: { login: '../x' } }, { body: { permission: 'admin' } }).fetchImpl)).toMatchObject({ ok: false, reason: 'unknown' });
    const down = (async () => new Response('', { status: 502 })) as unknown as typeof fetch;
    expect(await checkReviewBypass('t', ref, down)).toMatchObject({ ok: false, reason: 'unknown' });
  });
});
