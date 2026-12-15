/**
 * Route templates for the event-loop stall record (services/eventLoop/
 * inflight.ts): which route a request was on, as a template that never holds
 * a name, an id or a query, with a bounded number of values.
 *
 * A request Express has matched to a route has its template there
 * (`req.route.path`), under a mount whose `baseUrl` is the matched path, not
 * its template. A request that hasn't reached its route yet (still in an auth
 * middleware, a body parser, a router-level `use`) or that never has one (the
 * gateway checks are a single `router.use`) has only its path. Both are
 * resolved against MOUNTS: the app's mount prefixes (index.ts; a test fails
 * when one is missing), with the route templates under the mounts whose
 * paths carry names (a space, a GitHub owner and repo). A path under a mount
 * but matching none of its templates is `<mount>/*`; a path under no mount is
 * `<base>/*` or `/*`. Never the raw path.
 */

/**
 * A mount: its prefix under BASE_PATH (Express syntax: `:param` matches one
 * segment), and optionally the route templates under it, relative to it.
 * In a template, `*` as the last segment matches whatever follows (nothing
 * included).
 */
export interface RouteMount {
  prefix: string;
  routes?: readonly string[];
}

/** The spaces API, under /api/cli/v1/spaces (routes/spaces.ts and routes/spaceSlack.ts; a test compares them). */
export const SPACES_ROUTES: readonly string[] = [
  '/', '/slack/channels',
  '/:space', '/:space/boxes', '/:space/boxes/:instanceId', '/:space/events', '/:space/files', '/:space/files/copy-to',
  '/:space/files/download', '/:space/files/head', '/:space/files/link', '/:space/files/move', '/:space/files/move-to',
  '/:space/files/share', '/:space/files/upload', '/:space/files/uploaded', '/:space/invites/:inviteId',
  '/:space/members', '/:space/members/:userId', '/:space/memory', '/:space/memory/log', '/:space/sessions/move-to',
  '/:space/slack', '/:space/slack/channels', '/:space/slack/channels/:channelId', '/:space/slack/channels/preview',
  '/:space/slack/pause', '/:space/slack/resume', '/:space/slack/runner',
  '/:space/tree', '/:space/uploads/:uploadId', '/:space/uploads/:uploadId/complete', '/:space/uploads/:uploadId/parts',
];

/** The browser's spaces routes under /api/spaces (routes/spaceSlack.ts, via web). */
const WEB_SPACES_ROUTES: readonly string[] = SPACES_ROUTES.filter(r => r === '/slack/channels' || r.startsWith('/:space/slack'));

/** GitHub REST resources under a repo, kept by name; anything else under the repo is `*`. Fixed words, GitHub's. */
const GITHUB_REPO_RESOURCES = [
  'actions', 'branches', 'check-runs', 'check-suites', 'commits', 'compare', 'contents', 'deployments', 'git', 'hooks',
  'issues', 'labels', 'merges', 'pulls', 'releases', 'statuses', 'tags',
];

/** The GitHub broker's check (routes/githubAuthz.ts): Envoy appends the box's own GitHub path, API or git. */
const GITHUB_ROUTES: readonly string[] = [
  '/api/graphql', '/api/v3/graphql', '/graphql', '/api/v3/user', '/api/v3/user/*',
  ...['/api/v3/repos/:owner/:repo', '/repos/:owner/:repo'].flatMap(repo => [
    repo, ...GITHUB_REPO_RESOURCES.map(r => `${repo}/${r}/*`), `${repo}/*`,
  ]),
  '/api/v3/repositories/:id/*',
  '/:owner/:repo/info/refs', '/:owner/:repo/git-upload-pack', '/:owner/:repo/git-receive-pack',
];

/** routes/agentProcesses.ts, the browser's and (under /api/cli/v1/agent-processes) the CLI's. */
const AGENT_PROCESS_ROUTES: readonly string[] = [
  '/status', '/layout', '/needs-you',
  '/tasks/:id/answer', '/tasks/:id/delegate', '/tasks/:id/forward', '/incidents/:id/answer', '/incidents/:id/delegate', '/incidents/:id/forward',
  '/:ref', '/:ref/overview', '/:ref/versions', '/:ref/versions/:version/approve', '/:ref/instances', '/:ref/instances/:pid/view', '/:ref/incidents', '/:ref/suspend', '/:ref/resume',
  '/:ref/records', // routes/agentProcessRecords.ts
];

/** Every mount in index.ts, under BASE_PATH. Keep in step with it (routeTemplate.test.ts reads index.ts). */
export const MOUNTS: readonly RouteMount[] = [
  { prefix: '/api' },
  { prefix: '/api/admin' },
  { prefix: '/api/admin/prs/teams/import' },
  { prefix: '/api/agent-processes', routes: AGENT_PROCESS_ROUTES },
  { prefix: '/api/agent-processes/layout' },
  { prefix: '/api/agent-tokens' },
  { prefix: '/api/automations' },
  { prefix: '/api/box-update' },
  { prefix: '/api/boxes' },
  { prefix: '/api/briefings' },
  { prefix: '/api/briefings/:id/result' },
  { prefix: '/api/browser' },
  { prefix: '/api/chats' },
  { prefix: '/api/claude-runner' },
  { prefix: '/api/claude-sessions' },
  { prefix: '/api/cli-devices' },
  { prefix: '/api/cli/v1' },
  { prefix: '/api/cli/v1/boxes/:id/forward' },
  { prefix: '/api/cli/v1/boxes/:id/t3/relay' },
  { prefix: '/api/me/demo-voice/styles', routes: ['/', '/:style'] },
  { prefix: '/api/cli/v1/demo-voice', routes: ['/requests', '/collect'] },
  { prefix: '/api/cli/v1/desktop/devices/:key/threads/:threadId' },
  { prefix: '/api/cli/v1/github-broker/actions-logs' },
  { prefix: '/api/cli/v1/inference/selfhost', routes: ['/v1/chat/completions', '/v1/turn/end'] },
  { prefix: '/api/cli/v1/inference/vercel', routes: ['/claude-code/v1/models', '/claude-code/v1/messages', '/claude-code/v1/messages/count_tokens'] },
  { prefix: '/api/cli/v1/launch' },
  { prefix: '/api/cli/v1/projects/:id/chat/messages' },
  { prefix: '/api/cli/v1/send' },
  { prefix: '/api/cli/v1/spaces', routes: SPACES_ROUTES },
  { prefix: '/api/client/hello' },
  { prefix: '/api/composer-tips' },
  { prefix: '/api/context' },
  { prefix: '/api/credentials' },
  { prefix: '/api/desktop-threads' },
  { prefix: '/api/desktop-threads/:id/replies' },
  { prefix: '/api/environments' },
  { prefix: '/api/feedback' },
  { prefix: '/api/flags' },
  { prefix: '/api/follows' },
  { prefix: '/api/github' },
  { prefix: '/api/hooks' },
  { prefix: '/api/instances' },
  { prefix: '/api/mcp-connectors' },
  { prefix: '/api/me/demo-voice', routes: ['/', '/temperature', '/preview', '/preview/jobs', '/preview/jobs/:id'] },
  // The comment inbox (routes/notifications.ts).
  { prefix: '/api/notifications', routes: ['/', '/read', '/:id/read', '/settings'] },
  { prefix: '/api/projects' },
  { prefix: '/api/projects/:id/chat/messages' },
  { prefix: '/api/projects/:id/chat/reclaim' },
  { prefix: '/api/providers' },
  // PR receipts (routes/prReceipts.ts); the pipeline's own /api/prs routes are mounted on /api.
  { prefix: '/api/prs', routes: ['/receipts', '/:owner/:name/:n/receipt'] },
  { prefix: '/api/push' },
  { prefix: '/api/session-pins' },
  { prefix: '/api/shared-files' },
  // SPACES_STORAGE=local's signed URLs: the token is a path segment, so no templates; a path here is always `/api/space-storage/*`.
  { prefix: '/api/space-storage' },
  { prefix: '/api/spaces', routes: WEB_SPACES_ROUTES },
  { prefix: '/api/ssh-keys' },
  { prefix: '/api/status' },
  { prefix: '/api/tool-update' },
  { prefix: '/api/try-early' },
  { prefix: '/api/usage' },
  { prefix: '/api/usage/pace' },
  { prefix: '/api/usage/spend' },
  { prefix: '/api/user-projects' },
  { prefix: '/api/users' },
  { prefix: '/api/visits' },
  { prefix: '/api/warm-pool' },
  { prefix: '/api/warp' },
  { prefix: '/api/worktime' },
  { prefix: '/auth' },
  { prefix: '/auth/chat-read' },
  { prefix: '/auth/cli' },
  { prefix: '/auth/demo-voice', routes: ['/:id'] },
  { prefix: '/files', routes: ['/view'] },
  { prefix: '/health', routes: ['/', '/serving'] },
  { prefix: '/health/serving' },
  { prefix: '/internal/claude-authz', routes: ['/model/:model/*', '/openai/v1/responses'] },
  { prefix: '/internal/claude-runner' },
  { prefix: '/internal/fireworks-authz' },
  { prefix: '/internal/github-authz', routes: GITHUB_ROUTES },
  { prefix: '/internal/mcp-authz', routes: ['/c/:connector/*'] },
  { prefix: '/mcp/admin' },
  { prefix: '/oauth/client-metadata.json' },
  { prefix: '/p' },
  { prefix: '/previews' },
  { prefix: '/previews/confirm' },
  { prefix: '/sound-garden' },
];

/** Mounted at the root, not under BASE_PATH (index.ts). */
export const ROOT_MOUNTS: readonly RouteMount[] = [{ prefix: '/public/status' }, { prefix: '/lts' }];

const split = (path: string): string[] => path.split('/').filter(Boolean);

interface CompiledMount { segments: string[]; prefix: string; routes: Array<{ template: string; segments: string[]; literals: number }> }

function compile(mounts: readonly RouteMount[], base: string): CompiledMount[] {
  return mounts.map(m => {
    const prefix = `${base}${m.prefix}`;
    const routes = (m.routes ?? []).map(template => {
      const segments = split(template);
      return { template, segments, literals: segments.filter(s => s !== '*' && !s.startsWith(':')).length };
    })
      // The most specific first: more literal segments, then a fixed length before a `*`.
      .sort((a, b) => b.literals - a.literals || Number(a.segments.at(-1) === '*') - Number(b.segments.at(-1) === '*'));
    return { segments: split(prefix), prefix, routes };
  })
    // The longest prefix first, so `/api/cli/v1/spaces` wins over `/api/cli/v1` and `/api`.
    .sort((a, b) => b.segments.length - a.segments.length);
}

/** Whether `pattern` (`:param` for any one segment, a final `*` for the rest) matches all of `segments`. */
function matches(pattern: string[], segments: string[]): boolean {
  const rest = pattern.at(-1) === '*';
  const fixed = rest ? pattern.length - 1 : pattern.length;
  if (rest ? segments.length < fixed : segments.length !== fixed) return false;
  for (let i = 0; i < fixed; i++) {
    if (!pattern[i].startsWith(':') && pattern[i] !== segments[i]) return false;
  }
  return true;
}

/** Whether `prefix` matches the start of `segments`. */
const startsWith = (prefix: string[], segments: string[]) => segments.length >= prefix.length && matches([...prefix, '*'], segments);

const joinPath = (a: string, b: string) => (b === '/' ? a || '/' : `${a}${b}`);

export class RouteTemplates {
  private readonly mounts: CompiledMount[];

  constructor(private readonly base: string = process.env.BASE_PATH ?? '', mounts: readonly RouteMount[] = MOUNTS, rootMounts: readonly RouteMount[] = ROOT_MOUNTS) {
    this.base = base.replace(/\/+$/, '');
    this.mounts = [...compile(mounts, this.base), ...compile(rootMounts, '')].sort((a, b) => b.segments.length - a.segments.length);
  }

  /** The template of a request path (no query): the mount's route template, else `<mount>/*`, else `<base>/*` or `/*`. Pure. */
  ofPath(path: string): string {
    const segments = split(path.split('?')[0].split('#')[0]);
    for (const m of this.mounts) {
      if (!startsWith(m.segments, segments)) continue;
      const rest = segments.slice(m.segments.length);
      for (const r of m.routes) if (matches(r.segments, rest)) return joinPath(m.prefix, r.template);
      return rest.length ? `${m.prefix}/*` : m.prefix || '/';
    }
    if (this.base && startsWith(split(this.base), segments)) return `${this.base}/*`;
    return '/*';
  }

  /** The template of an Express mount's matched path (`baseUrl`): the mount whose prefix matches it whole, else bounded. Pure. */
  ofMount(baseUrl: string): string {
    const segments = split(baseUrl);
    if (!segments.length) return '';
    for (const m of this.mounts) if (matches(m.segments, segments)) return m.prefix;
    const t = this.ofPath(baseUrl);
    return t.endsWith('/*') ? t : `${t}/*`;
  }

  /** A matched route: the mount's template and the route's own (Express's, a template already). */
  ofRoute(baseUrl: string, leaf: string): string {
    return joinPath(this.ofMount(baseUrl), leaf) || '/';
  }
}
