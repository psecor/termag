import { Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { requireAuth } from '../middleware/auth';
import { getCredentialStoreConfig, readGithubAccess } from '../services/credentialStore';
import { repoCache, type RepoCache } from '../services/githubRepoCache';
import { GITHUB_NAME_PART, lookupGithubRepo, type RepoLookup } from '../services/githubRepoLookup';
import { userProjectsEnabled } from '../services/userProjects';
import type { FlagUser } from '../services/featureFlags';

const STORE_OFF = 'The credential store is not configured on this orchestrator.';

/** What GET /repos/:owner/:name needs besides the request: swapped in tests. */
export interface RepoLookupDeps {
  enabled(user: FlagUser): Promise<boolean>;
  loadAccess(userId: string): Promise<{ token: string } | null>;
  lookup(owner: string, name: string, token: string): Promise<RepoLookup>;
}

const defaultLookupDeps: RepoLookupDeps = {
  enabled: userProjectsEnabled,
  loadAccess: readGithubAccess,
  lookup: (owner, name, token) => lookupGithubRepo(owner, name, token),
};

export function githubReposRouter(cache: RepoCache = repoCache, lookupDeps: RepoLookupDeps = defaultLookupDeps): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/repos', asyncHandler(async (req, res) => {
    if (!getCredentialStoreConfig()) {
      res.status(503).json({ error: STORE_OFF });
      return;
    }
    const body = await cache.getRepos(req.user!.id, { refresh: req.query.refresh === '1' });
    res.set('Cache-Control', 'no-store');
    res.json(body);
  }));
  // One repository, looked up with the caller's own GitHub connection: New project's check of a pasted
  // URL or owner/name, under user-projects-enabled.
  router.get('/repos/:owner/:name', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!await lookupDeps.enabled(req.user!)) {
      res.status(404).json({ error: 'Projects are not on for you', code: 'user_projects_disabled' });
      return;
    }
    const { owner, name } = req.params;
    if (!GITHUB_NAME_PART.test(owner) || !GITHUB_NAME_PART.test(name)) {
      res.status(400).json({ error: 'That isn\'t a GitHub repository name', code: 'github_repo_invalid' });
      return;
    }
    if (!getCredentialStoreConfig()) {
      res.status(503).json({ error: STORE_OFF, code: 'github_store_off' });
      return;
    }
    const access = await lookupDeps.loadAccess(req.user!.id);
    if (!access) {
      res.status(409).json({ error: 'Connect GitHub in Settings to add a repository', code: 'github_not_connected' });
      return;
    }
    const full = `${owner}/${name}`;
    const found = await lookupDeps.lookup(owner, name, access.token);
    switch (found.kind) {
      case 'found':
        res.json(found.repo);
        return;
      case 'not-found':
        res.status(404).json({ error: `termag can't see ${full}: it doesn't exist, or your GitHub connection can't read it`, code: 'github_repo_not_found' });
        return;
      case 'sso-required':
        res.status(403).json({ error: `${owner} needs you to authorize your GitHub connection with its single sign-on`, code: 'github_repo_sso_required', ssoUrl: found.ssoUrl });
        return;
      case 'app-policy':
        res.status(403).json({ error: `${owner} doesn't let termag's GitHub connection read its repositories`, code: 'github_repo_app_policy' });
        return;
      case 'reconnect':
        res.status(409).json({ error: 'Reconnect GitHub in Settings', code: 'github_reconnect' });
        return;
      case 'rate-limited':
        res.status(429).json({ error: 'GitHub is limiting requests; try again shortly', code: 'github_rate_limited', retryAfter: found.retryAfter });
        return;
      default:
        res.status(502).json({ error: 'GitHub didn\'t answer; try again', code: 'github_unavailable' });
    }
  }));
  return router;
}
