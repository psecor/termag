/**
 * POST /api/hooks/:triggerId[/:secret]: an automation's incoming webhook
 * (services/automations/incomingWebhook.ts). Public: no session, no CORS;
 * the secret in the path, a secret header or a signature is the credential.
 * Mounted before express.json() with its own raw parser, because a
 * signature covers the exact bytes. The body is never logged.
 */
import express, { Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { MAX_BODY_BYTES, receiveCall, type Headers } from '../services/automations/incomingWebhook';
import { scheduleWebhookDispatch } from '../services/automations/scheduler';

const SECRET_RE = /^whin_[A-Za-z0-9_-]{20,100}$/;

export function hooksRouter(): Router {
  const router = Router();
  const raw = express.raw({ type: () => true, limit: MAX_BODY_BYTES });
  const handle = asyncHandler(async (req, res) => {
    const pathSecret = req.params.secret;
    if (pathSecret !== undefined && !SECRET_RE.test(pathSecret)) {
      res.status(401).json({ error: 'wrong secret' });
      return;
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await receiveCall({ triggerId: req.params.triggerId, pathSecret, headers: req.headers as Headers, body }, scheduleWebhookDispatch);
    res.status(result.status).json(result.body);
  });
  router.post('/:triggerId', raw, handle);
  router.post('/:triggerId/:secret', raw, handle);
  // Any other method ends here: the page router must never serve a URL that carries a secret (analytics and
  // session replay record the page's location).
  router.all(['/:triggerId', '/:triggerId/:secret'], (_req, res) => { res.status(405).set('Allow', 'POST').json({ error: 'POST to this URL' }); });
  // Every other path under /api/hooks (a secret plus more segments, or none) ends here too, and never calls next().
  router.all('*', (_req, res) => { res.status(404).json({ error: 'not a webhook URL' }); });
  // A too-large body (express.raw's 413) answers in the same shape.
  router.use(((err, _req, res, next) => {
    const status = (err as { status?: number }).status;
    if (status === 413) { res.status(413).json({ error: `the body is larger than ${MAX_BODY_BYTES / 1024} KiB` }); return; }
    // The shared error handler logs the request URL, whose path holds the secret: log the failure alone.
    // The body parser's refusals (415 for an encoding, 400 for a malformed body) keep their status; anything else is a 500.
    const e = err as { status?: number; statusCode?: number; message?: string };
    const code = e.status ?? e.statusCode;
    if (typeof code === 'number' && code >= 400 && code < 500) { res.status(code).json({ error: e.message ?? 'bad request' }); return; }
    console.error(`[HOOKS] a call failed: ${err instanceof Error ? err.message : String(err)}`);
    res.status(500).json({ error: 'could not take the call' });
    void next;
  }) as express.ErrorRequestHandler);
  return router;
}
