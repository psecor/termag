/**
 * An agent step's tools, for the run
 * on the box: `termag process show|set|link|result|ask --attempt <id> --lease <token>`.
 *
 *   GET  /api/cli/v1/agent-processes/attempts/:id            the instance's variables, current steps and records
 *   POST /api/cli/v1/agent-processes/attempts/:id/set        {name, value}   a variable, applied when the step completes
 *   POST /api/cli/v1/agent-processes/attempts/:id/link       {url, summary?} an output record
 *   POST /api/cli/v1/agent-processes/attempts/:id/result     {outcome, why?} complete the step with a declared outcome and its reason
 *   POST /api/cli/v1/agent-processes/attempts/:id/ask        {question, evidence, recommendation, choices?}  ask a person
 *
 * Each needs the CLI bearer of the box the attempt's run is on (its own
 * credential, or a sign-in made on it) as the process's creator, and the
 * attempt's lease in `X-Termag-Lease`; the flag on for them; the process not
 * suspended. Wrong lease → 403; an attempt that is over (its lock lost, its
 * step completed or asked) → 409. Mounted before routes/agentProcesses.ts's
 * `/:ref` routes, which `attempts` would otherwise match.
 */
import type { Request, RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import type { AgentSteps, ToolCaller } from '../services/agentProcesses/attempts';
import type { CliAuth } from './cliApi';
import type { RouteResult } from './routeResult';

const ATTEMPT_ID = /^[a-z0-9]{10,40}$/;
export const LEASE_HEADER = 'x-termag-lease';
const LIMIT = { capacity: 60, perMinute: 120 };

export function toolCaller(auth: CliAuth): ToolCaller {
  const c = auth.credential;
  return { userId: auth.user.id, boxId: c.kind === 'box' ? c.boxId : c.issuedOnBoxId ?? null };
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
}

function send(res: Response, r: RouteResult): void {
  res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
}

/** `steps` is read per request: null (no engine) answers 404, as the flag being off does. */
export function mountCliAgentStepRoutes(router: Router, steps: () => AgentSteps | null, bearer: RequestHandler): void {
  const guard = [bearer, rateLimit({ ...LIMIT, keyOf: (req) => (req.res?.locals.cliAuth as CliAuth | undefined)?.user.id ?? req.ip ?? 'anon' })];
  const route = (handler: (s: AgentSteps, caller: ToolCaller, id: string, lease: string | undefined, req: Request) => Promise<RouteResult>) =>
    [...guard, asyncHandler(async (req, res) => {
      const auth = res.locals.cliAuth as CliAuth | undefined;
      if (!auth) { res.status(401).json({ error: 'Unauthorized' }); return; }
      const s = steps();
      if (!s) { send(res, { status: 404, body: { error: 'Agent processes are not on for you', code: 'agent_processes_disabled' } }); return; }
      if (!ATTEMPT_ID.test(req.params.id)) { send(res, { status: 404, body: { error: 'No such attempt', code: 'not_found' } }); return; }
      const lease = req.get(LEASE_HEADER) ?? undefined;
      send(res, await handler(s, toolCaller(auth), req.params.id, lease, req));
    })];
  const base = '/agent-processes/attempts/:id';
  router.get(base, ...route((s, c, id, lease) => s.show(c, id, lease)));
  router.post(`${base}/set`, ...route((s, c, id, lease, req) => s.set(c, id, lease, bodyOf(req))));
  router.post(`${base}/link`, ...route((s, c, id, lease, req) => s.link(c, id, lease, bodyOf(req))));
  router.post(`${base}/result`, ...route((s, c, id, lease, req) => s.result(c, id, lease, bodyOf(req))));
  router.post(`${base}/ask`, ...route((s, c, id, lease, req) => s.ask(c, id, lease, bodyOf(req))));
}
