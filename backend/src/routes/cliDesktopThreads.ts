/**
 * A person's Macs copying their Mac-only desktop threads to termag,
 * under /api/cli/v1:
 *
 *   PUT    /desktop/devices/:key                     the Mac, by its own key ({ name }): registered, renamed, seen
 *   DELETE /desktop/devices/:key                     sync off: the Mac and every copy and reply of it are deleted
 *   PUT    /desktop/devices/:key/threads/:threadId   a thread's copy, replaced whole ({ title, status, projectName?, entries, truncated?, threadUpdatedAt })
 *   DELETE /desktop/devices/:key/threads/:threadId   the thread is gone from the Mac: its copy is deleted
 *   POST   /desktop/devices/:key/replies/pull        the replies termag web queued for the Mac's threads, taken for it
 *   POST   /desktop/devices/:key/replies/:id         one started as its thread's turn ({}), or why not ({ error })
 *
 * A device sign-in's only, and only its person's own Macs: a box's own token
 * gets 403 (anything on a box could write them). Behind
 * desktop-mac-threads-enabled (off: 404), except the delete of a Mac, which
 * always works: turning the sync off must remove the copies whatever the flag.
 * The Mac only ever asks; termag never reaches it.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { CliUser } from '../services/cliStore';
import type { CliAuth } from './cliApi';
import type { RouteResult } from './routeResult';

export interface CliDesktopThreads {
  /** desktop-mac-threads-enabled for this person. */
  enabled(user: CliUser): Promise<boolean>;
  register(user: CliUser, key: string, body: unknown): Promise<RouteResult>;
  forget(user: CliUser, key: string): Promise<RouteResult>;
  saveThread(user: CliUser, key: string, threadId: string, body: unknown): Promise<RouteResult>;
  forgetThread(user: CliUser, key: string, threadId: string): Promise<RouteResult>;
  pull(user: CliUser, key: string): Promise<RouteResult>;
  finish(user: CliUser, key: string, replyId: string, body: unknown): Promise<RouteResult>;
}

const NOT_FOUND = { error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' };
const DEVICE_ONLY = { error: "A box's own credentials can't reach a Mac's threads; sign in with the desktop app", code: 'forbidden' };

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

export function mountCliDesktopThreadRoutes(router: Router, deps: CliDesktopThreads, bearer: RequestHandler): void {
  const gate: RequestHandler = (_req, res, next) => {
    if (cliAuth(res).credential.kind !== 'device') { res.status(403).json(DEVICE_ONLY); return; }
    next();
  };
  const flag: RequestHandler = asyncHandler(async (_req, res, next) => {
    if (!(await deps.enabled(cliAuth(res).user))) { res.status(404).json(NOT_FOUND); return; }
    next();
  });
  const send = (res: Response, out: RouteResult) => { res.status(out.status).json(out.body); };
  const base = '/desktop/devices/:key';

  router.put(base, bearer, gate, flag, asyncHandler(async (req, res) => send(res, await deps.register(cliAuth(res).user, req.params.key, req.body))));
  router.delete(base, bearer, gate, asyncHandler(async (req, res) => send(res, await deps.forget(cliAuth(res).user, req.params.key))));
  router.put(`${base}/threads/:threadId`, bearer, gate, flag, asyncHandler(async (req, res) =>
    send(res, await deps.saveThread(cliAuth(res).user, req.params.key, req.params.threadId, req.body))));
  router.delete(`${base}/threads/:threadId`, bearer, gate, flag, asyncHandler(async (req, res) =>
    send(res, await deps.forgetThread(cliAuth(res).user, req.params.key, req.params.threadId))));
  router.post(`${base}/replies/pull`, bearer, gate, flag, asyncHandler(async (req, res) => send(res, await deps.pull(cliAuth(res).user, req.params.key))));
  router.post(`${base}/replies/:id`, bearer, gate, flag, asyncHandler(async (req, res) =>
    send(res, await deps.finish(cliAuth(res).user, req.params.key, req.params.id, req.body))));
}
