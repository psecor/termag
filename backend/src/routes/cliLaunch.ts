/**
 * `termag launch` under /api/cli/v1 (services/sessionLaunch.ts):
 *
 *   POST /launch   start a new session of the caller's own from the session the CLI runs in:
 *                  `{ title, text, sender }`; 201 with its address (`ws:<id>`), project and
 *                  workstream, at once (the box's wake and the clone go on in the background)
 *
 * Any CLI credential, as `termag send`: a box's own token is checked against the sending box
 * (cliSendPrisma.ts checkedSender). Behind `chat-agents-panel-enabled` for the caller; off, it is
 * 404 `agents-panel-off`, which the CLI names.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { CliUser } from '../services/cliStore';
import { parseLaunchBody, type LaunchRequest } from '../services/sessionLaunch';
import type { CliAuth } from './cliApi';
import type { SendCredential } from './cliSend';
import type { RouteResult } from './routeResult';

export interface CliLaunch {
  /** chat-agents-panel-enabled for this person. */
  enabled(user: CliUser): Promise<boolean>;
  launch(user: CliUser, credential: SendCredential, req: LaunchRequest): Promise<RouteResult>;
}

export const AGENTS_PANEL_OFF = { error: 'termag launch is not on for you (chat-agents-panel-enabled)', code: 'agents-panel-off' } as const;

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

function credentialOf(res: Response): SendCredential {
  const { credential } = cliAuth(res);
  return credential.kind === 'box' ? { kind: 'box', boxId: credential.boxId } : { kind: 'device', boxId: null };
}

export function mountCliLaunchRoutes(router: Router, deps: CliLaunch, bearer: RequestHandler): void {
  router.post('/launch', bearer, asyncHandler(async (req, res) => {
    const user = cliAuth(res).user;
    if (!(await deps.enabled(user))) { res.status(404).json(AGENTS_PANEL_OFF); return; }
    const parsed = parseLaunchBody(req.body);
    if ('error' in parsed) { res.status(400).json({ error: parsed.error, code: 'bad_request' }); return; }
    const out = await deps.launch(user, credentialOf(res), parsed);
    res.status(out.status).json(out.body);
  }));
}
