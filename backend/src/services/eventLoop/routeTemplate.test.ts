import { readFileSync } from 'fs';
import { join } from 'path';
import type { Router } from 'express';
import { describe, expect, it } from 'vitest';
import { spaceSlackRouter } from '../../routes/spaceSlack';
import { spacesRouter } from '../../routes/spaces';
import { MOUNTS, RouteTemplates, SPACES_ROUTES } from './routeTemplate';

const t = new RouteTemplates('/termag');

describe('RouteTemplates.ofPath', () => {
  it('templates the spaces CLI routes: the space is always :space', () => {
    expect(t.ofPath('/termag/api/cli/v1/spaces/acme-shared/tree')).toBe('/termag/api/cli/v1/spaces/:space/tree');
    expect(t.ofPath('/termag/api/cli/v1/spaces/acme-shared/files/upload')).toBe('/termag/api/cli/v1/spaces/:space/files/upload');
    expect(t.ofPath('/termag/api/cli/v1/spaces/acme-shared/files/uploaded')).toBe('/termag/api/cli/v1/spaces/:space/files/uploaded');
    expect(t.ofPath('/termag/api/cli/v1/spaces/acme-shared/files/download?path=a/b')).toBe('/termag/api/cli/v1/spaces/:space/files/download');
    expect(t.ofPath('/termag/api/cli/v1/spaces/acme-shared/uploads/abc/parts')).toBe('/termag/api/cli/v1/spaces/:space/uploads/:uploadId/parts');
    expect(t.ofPath('/termag/api/cli/v1/spaces/acme-shared')).toBe('/termag/api/cli/v1/spaces/:space');
    expect(t.ofPath('/termag/api/cli/v1/spaces')).toBe('/termag/api/cli/v1/spaces');
    expect(t.ofPath('/termag/api/cli/v1/spaces/slack/channels')).toBe('/termag/api/cli/v1/spaces/slack/channels');
    // A path under the mount that is no route of it: the mount and `*`, not the words.
    expect(t.ofPath('/termag/api/cli/v1/spaces/acme-shared/secret/plans')).toBe('/termag/api/cli/v1/spaces/*');
    expect(t.ofPath('/termag/api/spaces/acme-shared/slack')).toBe('/termag/api/spaces/:space/slack');
    expect(t.ofPath('/termag/api/spaces/acme-shared')).toBe('/termag/api/spaces/*');
  });

  it('templates the GitHub broker check: owner and repo are :owner/:repo, GitHub\'s own resource words stay', () => {
    const gh = '/termag/internal/github-authz';
    expect(t.ofPath(`${gh}/api/v3/repos/acme/widgets/commits`)).toBe(`${gh}/api/v3/repos/:owner/:repo/commits/*`);
    expect(t.ofPath(`${gh}/api/v3/repos/acme/widgets/pulls/12/comments/34/replies`)).toBe(`${gh}/api/v3/repos/:owner/:repo/pulls/*`);
    expect(t.ofPath(`${gh}/api/v3/repos/acme/widgets`)).toBe(`${gh}/api/v3/repos/:owner/:repo`);
    expect(t.ofPath(`${gh}/api/v3/repos/acme/widgets/some-branch-name`)).toBe(`${gh}/api/v3/repos/:owner/:repo/*`);
    expect(t.ofPath(`${gh}/repos/acme/widgets/actions/jobs/1/logs`)).toBe(`${gh}/repos/:owner/:repo/actions/*`);
    expect(t.ofPath(`${gh}/api/graphql`)).toBe(`${gh}/api/graphql`);
    expect(t.ofPath(`${gh}/acme/widgets.git/info/refs`)).toBe(`${gh}/:owner/:repo/info/refs`);
    expect(t.ofPath(`${gh}/api/v3/orgs/acme/members`)).toBe(`${gh}/*`);
  });

  it('cuts the other gateway checks to their mount, or their few fixed templates', () => {
    expect(t.ofPath('/termag/internal/claude-authz/model/us.anthropic.claude-x/invoke')).toBe('/termag/internal/claude-authz/model/:model/*');
    expect(t.ofPath('/termag/internal/claude-authz/openai/v1/responses')).toBe('/termag/internal/claude-authz/openai/v1/responses');
    expect(t.ofPath('/termag/internal/fireworks-authz/inference/v1/chat/completions')).toBe('/termag/internal/fireworks-authz/*');
    expect(t.ofPath('/termag/internal/mcp-authz/c/github/tools/list')).toBe('/termag/internal/mcp-authz/c/:connector/*');
  });

  it('cuts an incoming webhook\'s URL to its mount: its trigger and secret are never in a label', () => {
    expect(t.ofPath('/termag/api/hooks/cmtrig123456/whin_SecretSecretSecret')).toBe('/termag/api/hooks/*');
  });

  it('keeps demo voice approval IDs out of route labels', () => {
    expect(t.ofPath('/termag/auth/demo-voice/approval-id')).toBe('/termag/auth/demo-voice/:id');
    expect(t.ofPath('/termag/api/me/demo-voice/temperature')).toBe('/termag/api/me/demo-voice/temperature');
    expect(t.ofPath('/termag/api/me/demo-voice/preview')).toBe('/termag/api/me/demo-voice/preview');
    expect(t.ofPath('/termag/api/me/demo-voice/preview/jobs/random-id')).toBe('/termag/api/me/demo-voice/preview/jobs/:id');
    expect(t.ofPath('/termag/api/cli/v1/demo-voice/collect')).toBe('/termag/api/cli/v1/demo-voice/collect');
  });

  it('gives a path under no mount a bounded template', () => {
    expect(t.ofPath('/termag/assets/index-B4x9.js')).toBe('/termag/*');
    expect(t.ofPath('/termag/some/unknown/path')).toBe('/termag/*');
    expect(t.ofPath('/wp-admin/setup.php')).toBe('/*');
    expect(t.ofPath('/')).toBe('/*');
    expect(t.ofPath('/termag/api/never-mounted/acme')).toBe('/termag/api/*');
    expect(t.ofPath('/termag/health/serving')).toBe('/termag/health/serving');
    expect(t.ofPath('/public/status')).toBe('/public/status');
  });

  it('works with no BASE_PATH', () => {
    const bare = new RouteTemplates('');
    expect(bare.ofPath('/api/cli/v1/spaces/acme/tree')).toBe('/api/cli/v1/spaces/:space/tree');
    expect(bare.ofPath('/nothing/here')).toBe('/*');
  });
});

describe('RouteTemplates.ofRoute', () => {
  it('uses the mount\'s template for its matched path', () => {
    expect(t.ofRoute('/termag/api/cli/v1/boxes/mybox/forward', '/:port')).toBe('/termag/api/cli/v1/boxes/:id/forward/:port');
    expect(t.ofRoute('/termag/api', '/projects/:id/chat')).toBe('/termag/api/projects/:id/chat');
    expect(t.ofRoute('', '/termag/health')).toBe('/termag/health');
    expect(t.ofRoute('/termag/api/cli/v1/spaces', '/')).toBe('/termag/api/cli/v1/spaces');
  });

  it('never keeps an unknown mount\'s words', () => {
    expect(t.ofRoute('/termag/api/unknown-thing/acme', '/:x')).toBe('/termag/api/*/:x');
  });
});

/** Every route path a router registers (Express 4 keeps them on its stack). */
function routePaths(router: Router): string[] {
  const stack = (router as unknown as { stack: Array<{ route?: { path: unknown } }> }).stack;
  return stack.flatMap(l => (typeof l.route?.path === 'string' ? [l.route.path] : []));
}

describe('the tables stay in step with the code', () => {
  it('has every mount index.ts makes under BASE_PATH', () => {
    const src = readFileSync(join(__dirname, '../../index.ts'), 'utf8');
    const mounted = [...src.matchAll(/app\.(?:use|get|post|all|put|delete)\(`\$\{BASE_PATH\}([^`$]+)`/g)].map(m => m[1]).filter(p => p !== '/');
    expect(mounted.length).toBeGreaterThan(40);
    const known = new Set(MOUNTS.map(m => m.prefix));
    expect(mounted.filter(p => !known.has(p))).toEqual([]);
  });

  it('has every route of the spaces CLI mount', () => {
    const deps = {} as never;
    const routes = new Set([...routePaths(spacesRouter(deps)), ...routePaths(spaceSlackRouter({ services: {} as never, caller: () => null, via: 'cli' } as never))]);
    expect([...routes].filter(r => !SPACES_ROUTES.includes(r))).toEqual([]);
  });
});
