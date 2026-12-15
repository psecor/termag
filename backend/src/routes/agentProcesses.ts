/**
 * Agent processes' API ("Processes, versions and
 * instances"), the same routes twice over one service
 * (services/agentProcesses/processes.ts):
 *
 *   the browser   /api/agent-processes          (requireAuth, where index.ts mounts it)
 *   the CLI       /api/cli/v1/agent-processes   (bearer, `termag process`)
 *
 *   GET    /status                          { enabled }: what the UI and CLI ask first
 *   GET    /needs-you                       what's waiting on me, across my projects (Q13; userTasks.ts)
 *   POST   /tasks/:taskId/answer     {choice, note?}       answer a question (a user task)
 *   POST   /incidents/:id/answer     {choice?, text?, note?}  answer an agent step's needs-person
 *   POST   /tasks|incidents/:id/delegate {to | null}    hand it to one member, or give it back
 *   POST   /tasks|incidents/:id/forward  {to, note?}    point a member at it
 *   GET    /dashboard-data?space=&path=     a dashboard file's data, filled at view time (browser only; dashboard/data.ts)
 *   GET    /?space=<space>                  the processes in my spaces, or in one
 *   POST   /                    {space, slug}  create a process in a project's files space
 *   GET    /:ref                            the process and its versions
 *   POST   /:ref/versions       {path, summary}  propose a hand-written BPMN from the space
 *   POST   /:ref/versions/:n/approve {confirm}  preview; with confirm: true, approve and deploy
 *   POST   /:ref/instances      {businessKey, variables}  start an instance by hand
 *   GET    /:ref/instances                  running instances, each with its version
 *   GET    /:ref/incidents?instance=        open incidents, newest first (Q6)
 *   POST   /:ref/suspend        {reason}    suspend the definition and its instances
 *   POST   /:ref/resume                     resume them
 *
 * The browser alone also has the pages' reads (services/agentProcesses/pages.ts,
 * plan-v2 Q15), which go by the process's project membership:
 *
 *   GET    /:ref/overview                   the process page: versions, newest instances, role, canAct
 *   GET    /:ref/instances/:pid/view        the instance page: diagram, steps, variables, records, attempts
 *   POST   /layout              {xml}       a BPMN file with BPMNDI added when it has none (Q3's layout)
 *
 * `:ref` is a process id or `<space>:<slug>`. Flag off for the caller, or no
 * engine: 404 `agent_processes_disabled`. No role, or no such process: 404
 * `not_found`. Viewers read; editors and owners act, and only as a person: a
 * box's own credential or a CLI sign-in made on a box is refused with 403
 * `not_a_person` (model.ts).
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import type { AgentProcessPages } from '../services/agentProcesses/pages';
import type { DashboardData } from '../services/agentProcesses/dashboard/data';
import type { AgentProcesses } from '../services/agentProcesses/processes';
import type { NeedsYou } from '../services/agentProcesses/userTasks';
import type { ProcessCaller } from '../services/agentProcesses/model';
import type { CliAuth } from './cliApi';
import { PROVENANCE_SINCE } from './cliChats';
import { allowedWsOrigins } from '../auth/wsOrigin';
import { isSameOriginPost } from '../services/cliAuth';
import type { RouteResult } from './routeResult';

/** A process id (cuid) or `<space>:<slug>`. */
export const REF_RE = /^[A-Za-z0-9_-]{1,80}(?::[a-z0-9][a-z0-9-]{0,39})?$/;
const ENGINE_ID = /^[A-Za-z0-9_:.-]{1,64}$/;

/** Per person (the CLI's after its bearer, which a box shares with its NAT otherwise); every CLI command also asks /status. */
const LIMIT = { capacity: 60, perMinute: 120 };

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
}

function send(res: Response, r: RouteResult): void {
  res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
}

/**
 * The caller from a CLI bearer: a device sign-in made off a box is a person; one made on a box, the box's own token,
 * and one too old to say where it was made aren't.
 */
export function cliCaller(auth: CliAuth): ProcessCaller {
  const c = auth.credential;
  if (c.kind === 'box') return { userId: auth.user.id, via: 'box', instanceId: c.boxId };
  const knownOrigin = !!c.issuedAt && c.issuedAt >= PROVENANCE_SINCE;
  return { userId: auth.user.id, via: c.issuedOnBoxId || !knownOrigin ? 'box-device' : 'device' };
}

/** A browser's change comes from this app's own page: the session cookie is SameSite=Lax, so a form on a sibling origin carries it. */
const sameOriginOnly: RequestHandler = (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') { next(); return; }
  const ok = isSameOriginPost({ secFetchSite: req.get('sec-fetch-site'), origin: req.get('origin') }, [...allowedWsOrigins()]);
  if (!ok) { res.status(403).json({ error: 'Forbidden', code: 'cross_origin' }); return; }
  next();
};

/** The routes on `router`, each first finding its caller (null: 401). */
function mount(router: Router, prefix: string, service: AgentProcesses, needsYou: NeedsYou | undefined, callerOf: (req: Request, res: Response) => ProcessCaller | null, guard: RequestHandler[], dashboards?: DashboardData): void {
  const route = (handler: (caller: ProcessCaller, req: Request) => Promise<RouteResult>) =>
    [...guard, asyncHandler(async (req, res) => {
      const caller = callerOf(req, res);
      if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return; }
      if (req.params.ref !== undefined && !REF_RE.test(req.params.ref)) {
        send(res, { status: 404, body: { error: 'No such agent process', code: 'not_found' } });
        return;
      }
      if (req.params.itemId !== undefined && !ENGINE_ID.test(req.params.itemId)) {
        send(res, { status: 404, body: { error: 'Nothing like that is waiting on you', code: 'not_found' } });
        return;
      }
      send(res, await handler(caller, req));
    })];

  router.get(`${prefix}/status`, ...route((c) => service.status(c)));
  if (needsYou) {
    // Before /:ref, which `needs-you` would otherwise match.
    router.get(`${prefix}/needs-you`, ...route((c) => needsYou.list(c)));
    for (const [segment, kind] of [['tasks', 'task'], ['incidents', 'incident']] as const) {
      router.post(`${prefix}/${segment}/:itemId/answer`, ...route((c, req) => needsYou.answer(c, kind, req.params.itemId, bodyOf(req))));
      router.post(`${prefix}/${segment}/:itemId/delegate`, ...route((c, req) => needsYou.delegate(c, kind, req.params.itemId, bodyOf(req))));
      router.post(`${prefix}/${segment}/:itemId/forward`, ...route((c, req) => needsYou.forward(c, kind, req.params.itemId, bodyOf(req))));
    }
  }
  // Before /:ref, which would take "dashboard-data" for a process.
  if (dashboards) {
    const q = (v: unknown) => (typeof v === 'string' && v.length <= 1024 ? v : undefined);
    router.get(`${prefix}/dashboard-data`, ...route((c, req) => dashboards.data(c, { space: q(req.query.space), path: q(req.query.path) })));
  }
  router.get(prefix || '/', ...route((c, req) => service.list(c, { space: typeof req.query.space === 'string' ? req.query.space : undefined })));
  router.post(prefix || '/', ...route((c, req) => service.create(c, bodyOf(req))));
  router.get(`${prefix}/:ref`, ...route((c, req) => service.show(c, req.params.ref)));
  router.post(`${prefix}/:ref/versions`, ...route((c, req) => service.propose(c, req.params.ref, bodyOf(req))));
  router.post(`${prefix}/:ref/versions/:version/approve`, ...route((c, req) => service.approve(c, req.params.ref, req.params.version, bodyOf(req))));
  router.post(`${prefix}/:ref/instances`, ...route((c, req) => service.start(c, req.params.ref, bodyOf(req))));
  router.get(`${prefix}/:ref/instances`, ...route((c, req) => service.instances(c, req.params.ref)));
  router.get(`${prefix}/:ref/incidents`, ...route(async (c, req) => {
    const instance = typeof req.query.instance === 'string' ? req.query.instance : undefined;
    if (instance !== undefined && !ENGINE_ID.test(instance)) return { status: 400, body: { error: 'Bad instance id', code: 'bad_instance' } };
    return service.incidents(c, req.params.ref, { instance });
  }));
  router.post(`${prefix}/:ref/suspend`, ...route((c, req) => service.suspend(c, req.params.ref, bodyOf(req))));
  router.post(`${prefix}/:ref/resume`, ...route((c, req) => service.resume(c, req.params.ref)));
}

/** The browser's router; `requireAuth` is applied where it is mounted (index.ts). */
export function agentProcessesRouter(service: AgentProcesses, needsYou?: NeedsYou, dashboards?: DashboardData, pages?: AgentProcessPages): Router {
  const router = Router();
  router.use(sameOriginOnly, rateLimit(LIMIT));
  const browser = (req: Request): ProcessCaller | null => (req.user ? { userId: req.user.id, via: 'browser' } : null);
  if (pages) mountPages(router, pages, browser);
  mount(router, '', service, needsYou, browser, [], dashboards);
  return router;
}

/** The pages' reads, ahead of the shared routes (`/layout` isn't a `:ref`). */
function mountPages(router: Router, pages: AgentProcessPages, callerOf: (req: Request) => ProcessCaller | null): void {
  const route = (handler: (caller: ProcessCaller, req: Request) => Promise<RouteResult>) => asyncHandler(async (req, res) => {
    const caller = callerOf(req);
    if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return; }
    if (req.params.ref !== undefined && !REF_RE.test(req.params.ref)) {
      send(res, { status: 404, body: { error: 'No such agent process', code: 'not_found' } });
      return;
    }
    if (req.params.pid !== undefined && !ENGINE_ID.test(req.params.pid)) {
      send(res, { status: 404, body: { error: 'No such instance of this process', code: 'instance_not_found' } });
      return;
    }
    send(res, await handler(caller, req));
  });
  router.post('/layout', route((c, req) => pages.layout(c, bodyOf(req))));
  router.get('/:ref/overview', route((c, req) => pages.overview(c, req.params.ref)));
  router.get('/:ref/instances/:pid/view', route((c, req) => pages.instance(c, req.params.ref, req.params.pid)));
}

/** The CLI's routes, under /api/cli/v1/agent-processes (routes/cliApi.ts). */
export function mountCliAgentProcessRoutes(router: Router, service: AgentProcesses, bearer: RequestHandler, needsYou?: NeedsYou): void {
  // Each route listed on the CLI router itself, as cliApi.ts requires (no sub-router).
  mount(router, '/agent-processes', service, needsYou, (_req, res) => cliCaller(res.locals.cliAuth as CliAuth), [bearer, rateLimit({ ...LIMIT, keyOf: (req) => (req.res?.locals.cliAuth as CliAuth | undefined)?.user.id ?? req.ip ?? 'anon' })]);
}
