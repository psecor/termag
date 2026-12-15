/**
 * Admin user suspension: suspend one or more users, lift a suspension, purge a
 * suspended user. Mounted inside adminRouter, so
 * requireAdmin and the audit row already apply. Every route is session-only
 * (requireAdminSession): an admin bearer token is a read credential a model or
 * script holds, and these act on other people's access and data.
 */
import { Router } from 'express';
import { asyncHandler } from '../../middleware/errors';
import { requireAdminSession } from '../../middleware/admin';
import { liftAnswer, parseSuspendBody, purgeAnswer, suspendUsersAnswer } from '../../services/userSuspensionAdmin';
import { sendResult } from '../routeResult';

export function userSuspensionRouter(): Router {
  const router = Router();

  router.post('/users/suspend', requireAdminSession, asyncHandler(async (req, res) => {
    const parsed = parseSuspendBody(req.body);
    if ('error' in parsed) { res.status(400).json({ error: parsed.error }); return; }
    sendResult(res, await suspendUsersAnswer(parsed.userIds, parsed.reason, req.user!));
  }));

  router.post('/users/:id/lift', requireAdminSession, asyncHandler(async (req, res) => {
    sendResult(res, await liftAnswer(req.params.id, req.user!));
  }));

  router.post('/users/:id/purge', requireAdminSession, asyncHandler(async (req, res) => {
    sendResult(res, await purgeAnswer(req.params.id, (req.body as { confirmEmail?: unknown } | undefined)?.confirmEmail, req.user!));
  }));

  return router;
}
