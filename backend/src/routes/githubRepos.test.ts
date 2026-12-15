import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { RepoCache } from '../services/githubRepoCache';
import type { RepoList } from '../services/githubRepos';

const USER = 'cmalice0000000001';
const ARN = 'arn:aws:kms:us-east-2:111122223333:key/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ userId: string; refresh: boolean }>,
  body: { status: 'ok', groups: [] } as RepoList,
}));

vi.mock('../middleware/auth', () => ({
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as unknown as { user: { id: string } }).user = { id: USER };
    next();
  },
}));

vi.mock('../services/userProjects', () => ({ userProjectsEnabled: async () => true }));

const { githubReposRouter } = await import('./githubRepos');

const lookup = vi.hoisted(() => ({
  enabled: true,
  access: { token: 'ghp_test' } as { token: string } | null,
  answer: { kind: 'not-found' } as import('../services/githubRepoLookup').RepoLookup,
  asked: [] as Array<[string, string, string]>,
}));

const cache: RepoCache = {
  getRepos: async (userId, opts) => {
    state.calls.push({ userId, refresh: opts.refresh });
    return state.body;
  },
  forget: () => undefined,
};

let server: Server;
let base: string;
let previousKey: string | undefined;

beforeAll(async () => {
  const app = express();
  app.use('/api/github', githubReposRouter(cache, {
    enabled: async () => lookup.enabled,
    loadAccess: async () => lookup.access,
    lookup: async (owner, name, token) => { lookup.asked.push([owner, name, token]); return lookup.answer; },
  }));
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/github/repos`;
});
afterAll(() => { server.close(); });

beforeEach(() => {
  previousKey = process.env.CREDENTIAL_STORE_KMS_KEY_ID;
  process.env.CREDENTIAL_STORE_KMS_KEY_ID = ARN;
  state.calls = [];
  lookup.enabled = true;
  lookup.access = { token: 'ghp_test' };
  lookup.answer = { kind: 'not-found' };
  lookup.asked = [];
  state.body = {
    status: 'ok',
    groups: [{ owner: 'octocat', kind: 'user', status: 'ok', repos: [] }],
  };
});
afterEach(() => {
  if (previousKey === undefined) delete process.env.CREDENTIAL_STORE_KMS_KEY_ID;
  else process.env.CREDENTIAL_STORE_KMS_KEY_ID = previousKey;
});

describe('GET /api/github/repos', () => {
  it('answers 503 when the store is not configured', async () => {
    delete process.env.CREDENTIAL_STORE_KMS_KEY_ID;
    const res = await fetch(base);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'The credential store is not configured on this orchestrator.' });
    expect(state.calls).toEqual([]);
  });

  it('returns the cached list and does not let the browser store it', async () => {
    const res = await fetch(base);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(state.body);
    expect(state.calls).toEqual([{ userId: USER, refresh: false }]);
  });

  it('passes refresh=1 through', async () => {
    const res = await fetch(`${base}?refresh=1`);
    expect(res.status).toBe(200);
    expect(state.calls).toEqual([{ userId: USER, refresh: true }]);
  });
});

describe('GET /api/github/repos/:owner/:name', () => {
  const one = (path: string) => fetch(`${base}/${path}`);
  const found = { fullName: 'example-org/termag', owner: 'example-org', name: 'termag', defaultBranch: 'main', private: true, url: 'https://github.com/example-org/termag.git' };

  it('answers the repository GitHub found, unstored', async () => {
    lookup.answer = { kind: 'found', repo: found };
    const res = await one('example-org/termag');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(found);
    expect(lookup.asked).toEqual([['example-org', 'termag', 'ghp_test']]);
  });

  it('answers 404 user_projects_disabled with the flag off, asking nothing', async () => {
    lookup.enabled = false;
    const res = await one('example-org/termag');
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('user_projects_disabled');
    expect(lookup.asked).toEqual([]);
  });

  it('refuses a name GitHub could not have, asking nothing', async () => {
    const res = await one('example%20org/termag');
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('github_repo_invalid');
    expect(lookup.asked).toEqual([]);
  });

  it('answers 503 when the store is not configured', async () => {
    delete process.env.CREDENTIAL_STORE_KMS_KEY_ID;
    const res = await one('example-org/termag');
    expect(res.status).toBe(503);
    expect(lookup.asked).toEqual([]);
  });

  it('answers 409 github_not_connected without a GitHub connection', async () => {
    lookup.access = null;
    const res = await one('example-org/termag');
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('github_not_connected');
  });

  it.each([
    [{ kind: 'not-found' } as const, 404, 'github_repo_not_found'],
    [{ kind: 'sso-required', ssoUrl: 'https://github.com/orgs/acme/sso?authorization_request=x' } as const, 403, 'github_repo_sso_required'],
    [{ kind: 'app-policy' } as const, 403, 'github_repo_app_policy'],
    [{ kind: 'reconnect' } as const, 409, 'github_reconnect'],
    [{ kind: 'rate-limited', retryAfter: null } as const, 429, 'github_rate_limited'],
    [{ kind: 'error' } as const, 502, 'github_unavailable'],
  ])('answers %o as %i %s', async (answer, status, code) => {
    lookup.answer = answer;
    const res = await one('acme/payments');
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(typeof body.error).toBe('string');
    if (answer.kind === 'sso-required') expect(body.ssoUrl).toBe(answer.ssoUrl);
  });
});
