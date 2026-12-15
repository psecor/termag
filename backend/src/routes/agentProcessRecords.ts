/**
 * Adding a record to an agent process by hand (services/agentProcesses/input.ts),
 * on the same prefixes as
 * routes/agentProcesses.ts:
 *
 *   POST /api/agent-processes/:ref/records          the browser
 *   POST /api/cli/v1/agent-processes/:ref/records   `termag process input`
 *
 *   {kind, keys: ["sha:ab12"], entities?, body?, summary?, dedupeKey?}
 *   → 201 {record, created: true, deliveries: [{messageName, result, processInstanceId}]},
 *     or 200 with created: false for a record seen before (same dedupe key).
 *
 * Project editors and owners only, and only as a person (input.ts).
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import type { RecordInputService } from '../services/agentProcesses/input';
import type { ProcessCaller } from '../services/agentProcesses/model';
import { cliCaller, REF_RE } from './agentProcesses';
import type { CliAuth } from './cliApi';

const LIMIT = { capacity: 30, perMinute: 60 };

function handler(service: RecordInputService, callerOf: (req: Request, res: Response) => ProcessCaller | null): RequestHandler {
  return asyncHandler(async (req, res) => {
    const caller = callerOf(req, res);
    if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return; }
    res.set('Cache-Control', 'no-store');
    if (!REF_RE.test(req.params.ref)) { res.status(404).json({ error: 'No such agent process', code: 'not_found' }); return; }
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    const r = await service.input(caller, req.params.ref, body);
    res.status(r.status).json(r.body);
  });
}

/** The browser's router, mounted on /api/agent-processes behind requireAuth (index.ts). */
export function agentProcessRecordsRouter(service: RecordInputService): Router {
  const router = Router();
  router.post('/:ref/records', rateLimit(LIMIT), handler(service, (req) => (req.user ? { userId: req.user.id, via: 'browser' } : null)));
  return router;
}

/** The CLI's route, under /api/cli/v1 (routes/cliApi.ts), before the process routes. */
export function mountCliAgentProcessRecordRoutes(router: Router, service: RecordInputService, bearer: RequestHandler): void {
  router.post('/agent-processes/:ref/records', bearer,
    rateLimit({ ...LIMIT, keyOf: (req) => (req.res?.locals.cliAuth as CliAuth | undefined)?.user.id ?? req.ip ?? 'anon' }),
    handler(service, (_req, res) => cliCaller(res.locals.cliAuth as CliAuth)));
}
