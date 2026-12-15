/**
 * One GitHub repository looked up with the person's own connection: New project's check of a
 * pasted URL or owner/name before it can be added ("Pasting a
 * repository"), so a typo or a repository termag can't reach says so in the dialog, not as a failed
 * clone in the first session. GitHub answers 404 for a private repository the token can't read as
 * well as for one that doesn't exist, so the two read the same here.
 */

import { githubGet, GITHUB_API, type GithubHttpResponse } from './githubCredential';
import { retryAfterIso, ssoUrlFrom } from './githubRepos';

/** An owner's or a repository's name as GitHub allows it (never only dots): what the route takes before asking. */
export const GITHUB_NAME_PART = /^(?!\.+$)[A-Za-z0-9_.-]{1,100}$/;

export interface FoundRepo {
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string | null;
  readonly private: boolean;
  /** The https clone URL, as New session's repository list spells a picked one. */
  readonly url: string;
}

export type RepoLookup =
  | { readonly kind: 'found'; readonly repo: FoundRepo }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'sso-required'; readonly ssoUrl: string | null }
  | { readonly kind: 'app-policy' }
  | { readonly kind: 'reconnect' }
  | { readonly kind: 'rate-limited'; readonly retryAfter: string | null }
  | { readonly kind: 'error' };

const header = (headers: Readonly<Record<string, string>>, name: string): string | null => headers[name.toLowerCase()] ?? null;

/** What GitHub's answer to GET /repos/:owner/:name means for the person. Pure. */
export function classifyRepoLookup(res: Pick<GithubHttpResponse, 'status' | 'headers' | 'body'>, now: number): RepoLookup {
  const { status, headers } = res;
  if (status === 200) {
    const body = res.body as { full_name?: unknown; name?: unknown; owner?: { login?: unknown }; default_branch?: unknown; private?: unknown } | null;
    const fullName = typeof body?.full_name === 'string' ? body.full_name : null;
    if (!fullName || !fullName.includes('/')) return { kind: 'error' };
    const [owner, name] = fullName.split('/');
    return {
      kind: 'found',
      repo: {
        fullName,
        owner: typeof body?.owner?.login === 'string' ? body.owner.login : owner,
        name: typeof body?.name === 'string' ? body.name : name,
        defaultBranch: typeof body?.default_branch === 'string' && body.default_branch ? body.default_branch : null,
        private: body?.private === true,
        url: `https://github.com/${fullName}.git`,
      },
    };
  }
  if (status === 401) return { kind: 'reconnect' };
  const remaining = header(headers, 'x-ratelimit-remaining')?.trim();
  const retry = header(headers, 'retry-after');
  if (status === 429 || (status === 403 && (remaining === '0' || (retry != null && retry.trim() !== '')))) {
    return { kind: 'rate-limited', retryAfter: retryAfterIso(headers, now) };
  }
  const sso = header(headers, 'x-github-sso');
  if ((status === 403 || status === 404) && sso != null && sso.trim().startsWith('required')) {
    return { kind: 'sso-required', ssoUrl: ssoUrlFrom(sso) };
  }
  if (status === 404) return { kind: 'not-found' };
  // A 403 that isn't a rate limit or SSO: an org that restricts which apps may read it.
  if (status === 403) return { kind: 'app-policy' };
  return { kind: 'error' };
}

/** Looks one repository up with `token`. A network failure or timeout is 'error'. */
export async function lookupGithubRepo(
  owner: string,
  name: string,
  token: string,
  opts: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<RepoLookup> {
  const now = opts.now ?? Date.now;
  try {
    const res = await githubGet(`${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, token, { fetchImpl: opts.fetchImpl });
    return classifyRepoLookup(res, now());
  } catch {
    return { kind: 'error' };
  }
}
