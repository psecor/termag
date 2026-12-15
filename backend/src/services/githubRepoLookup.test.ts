import { describe, it, expect } from 'vitest';
import { classifyRepoLookup, GITHUB_NAME_PART, lookupGithubRepo } from './githubRepoLookup';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const res = (status: number, body: unknown = null, headers: Record<string, string> = {}) => ({ status, body, headers });

describe('classifyRepoLookup', () => {
  it('reads a found repository, with its https clone URL', () => {
    expect(classifyRepoLookup(res(200, { full_name: 'example-org/termag', name: 'termag', owner: { login: 'example-org' }, default_branch: 'main', private: true }), NOW)).toEqual({
      kind: 'found',
      repo: { fullName: 'example-org/termag', owner: 'example-org', name: 'termag', defaultBranch: 'main', private: true, url: 'https://github.com/example-org/termag.git' },
    });
  });

  it('spells the repository as GitHub does, whatever was typed', () => {
    const r = classifyRepoLookup(res(200, { full_name: 'Example-Org/Termag', default_branch: '' }), NOW);
    expect(r).toMatchObject({ kind: 'found', repo: { fullName: 'Example-Org/Termag', owner: 'Example-Org', name: 'Termag', defaultBranch: null, private: false } });
  });

  it('treats a 200 without a full name as an error', () => {
    expect(classifyRepoLookup(res(200, {}), NOW)).toEqual({ kind: 'error' });
  });

  it('reads 404 as not found (GitHub hides private repositories the token cannot read)', () => {
    expect(classifyRepoLookup(res(404), NOW)).toEqual({ kind: 'not-found' });
  });

  it('reads an SSO challenge on 403 or 404, keeping only a github.com URL', () => {
    expect(classifyRepoLookup(res(403, null, { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso?authorization_request=abc' }), NOW))
      .toEqual({ kind: 'sso-required', ssoUrl: 'https://github.com/orgs/acme/sso?authorization_request=abc' });
    expect(classifyRepoLookup(res(404, null, { 'x-github-sso': 'required; url=https://evil.example/sso' }), NOW))
      .toEqual({ kind: 'sso-required', ssoUrl: null });
  });

  it('reads rate limits on 429 and on 403 with none remaining', () => {
    expect(classifyRepoLookup(res(429, null, { 'retry-after': '30' }), NOW)).toEqual({ kind: 'rate-limited', retryAfter: '2026-11-17T12:00:30.000Z' });
    expect(classifyRepoLookup(res(403, null, { 'x-ratelimit-remaining': '0' }), NOW)).toMatchObject({ kind: 'rate-limited' });
  });

  it('reads any other 403 as an org policy, 401 as reconnect and a 5xx as an error', () => {
    expect(classifyRepoLookup(res(403), NOW)).toEqual({ kind: 'app-policy' });
    expect(classifyRepoLookup(res(401), NOW)).toEqual({ kind: 'reconnect' });
    expect(classifyRepoLookup(res(502), NOW)).toEqual({ kind: 'error' });
  });
});

describe('GITHUB_NAME_PART', () => {
  it.each(['termag', 'ld-relay', 'js.core', 'a_b', 'X'])('takes %s', n => { expect(GITHUB_NAME_PART.test(n)).toBe(true); });
  it.each(['', 'a/b', 'a b', '..%2f', '.', '..', 'a'.repeat(101)])('refuses %s', n => { expect(GITHUB_NAME_PART.test(n)).toBe(false); });
});

describe('lookupGithubRepo', () => {
  it('asks GitHub for that one repository with the token', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get('authorization') });
      return new Response(JSON.stringify({ full_name: 'example-org/termag', default_branch: 'main', private: false }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await lookupGithubRepo('example-org', 'termag', 'ghp_x', { fetchImpl, now: () => NOW });
    expect(r.kind).toBe('found');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://api.github.com/repos/example-org/termag');
    expect(seen[0].auth).toMatch(/ghp_x/);
  });

  it('reads a network failure as an error', async () => {
    const fetchImpl = (async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
    expect(await lookupGithubRepo('a', 'b', 't', { fetchImpl })).toEqual({ kind: 'error' });
  });
});
