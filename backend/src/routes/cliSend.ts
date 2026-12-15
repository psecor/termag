/**
 * `termag send` under /api/cli/v1:
 *
 *   POST /send           put a message into one of the caller's own chat sessions, as their own
 *                        prompt framed as a <termag-message> element; 202 with the message id and
 *                        what the chat did with it (sent, queued, live, held), or the chat's refusal
 *   GET  /send/address   the address (`ws:<id>`) of the session the CLI runs in, from the same
 *                        `sender` a send carries (`?projectId=&workstream=` or `?session=`)
 *   GET  /send/targets   every chat session of the caller's own, on their own boxes, for `--find`
 *
 * Any CLI credential: a box's own token reaches the owner's sessions on every box of theirs, not
 * only its own (the scope is the owner). Behind `session-messages-enabled` for the caller; off,
 * every route is the 404 of an endpoint this orchestrator doesn't have.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { parseAskSender, type AskSender } from '../services/agentMessages';
import type { CliUser } from '../services/cliStore';
import { parseSendBody, type SendRequest } from '../services/sessionMessages';
import type { CliAuth } from './cliApi';
import type { RouteResult } from './routeResult';

/** Which credential sent it: a box's own (and its box), or a `termag login` sign-in. */
export interface SendCredential {
  kind: 'box' | 'device';
  boxId: string | null;
}

export interface CliSend {
  /** session-messages-enabled for this person. */
  enabled(user: CliUser): Promise<boolean>;
  send(user: CliUser, credential: SendCredential, req: SendRequest): Promise<RouteResult>;
  address(user: CliUser, credential: SendCredential, sender: AskSender | null): Promise<RouteResult>;
  targets(user: CliUser): Promise<RouteResult>;
}

const NOT_FOUND = { error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' };

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

function credentialOf(res: Response): SendCredential {
  const { credential } = cliAuth(res);
  return credential.kind === 'box' ? { kind: 'box', boxId: credential.boxId } : { kind: 'device', boxId: null };
}

function reply(res: Response, out: RouteResult): void {
  res.status(out.status).json(out.body);
}

export function mountCliSendRoutes(router: Router, deps: CliSend, bearer: RequestHandler): void {
  const gate: RequestHandler = asyncHandler(async (_req, res, next) => {
    if (!(await deps.enabled(cliAuth(res).user))) { res.status(404).json(NOT_FOUND); return; }
    next();
  });

  router.post('/send', bearer, gate, asyncHandler(async (req, res) => {
    const parsed = parseSendBody(req.body);
    if ('error' in parsed) { res.status(400).json({ error: parsed.error, code: 'bad_request' }); return; }
    reply(res, await deps.send(cliAuth(res).user, credentialOf(res), parsed));
  }));

  router.get('/send/address', bearer, gate, asyncHandler(async (req, res) => {
    reply(res, await deps.address(cliAuth(res).user, credentialOf(res), parseAskSender(req.query)));
  }));

  router.get('/send/targets', bearer, gate, asyncHandler(async (_req, res) => {
    reply(res, await deps.targets(cliAuth(res).user));
  }));
}
