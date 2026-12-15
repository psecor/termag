/**
 * termag web's side of Mac-only desktop threads:
 *
 *   GET    /api/desktop-threads                       the person's Mac-only threads, newest first, each with its Mac
 *   GET    /api/desktop-threads/:id                   one: its transcript, opened, and its replies not yet started
 *   POST   /api/desktop-threads/:id/replies           a reply ({ text }) for the Mac to pull and start as the thread's turn
 *   DELETE /api/desktop-threads/:id/replies/:replyId  take back a reply the Mac hasn't pulled
 *
 * The owner's only: every read and write names the signed-in person, and
 * anyone else's thread is 404, as none is. No share reaches these (they
 * belong to no termag project). Behind desktop-mac-threads-enabled (off: 404).
 * A reply never reaches the Mac from here: it waits until the Mac pulls it
 * (routes/cliDesktopThreads.ts). Its POST takes the chat's same-origin JSON
 * gate (services/chatTrustPost.ts), so a form posted from another site can't
 * queue a turn for the Mac to run.
 */
import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { getTranscriptStoreConfig } from '../services/chatTranscriptStore';
import { desktopThreadReplyPostRefusal } from '../services/chatTrustPost';
import { DesktopThreadInputError, listThreadsFor, queueReply, readThreadFor, takeBackReply } from '../services/desktopThreads';
import { desktopMacThreadsEnabled } from '../services/desktopThreadsFlag';

const NOT_FOUND = { error: 'Not found' };

export function desktopThreadsRouter(): Router {
  const router = Router();
  const flag = asyncHandler(async (req, res, next) => {
    if (!(await desktopMacThreadsEnabled(req.user!))) { res.status(404).json(NOT_FOUND); return; }
    next();
  });

  router.get('/', requireAuth, flag, asyncHandler(async (req, res) => {
    res.json({ threads: await listThreadsFor(req.user!.id) });
  }));

  router.get('/:id', requireAuth, flag, asyncHandler(async (req, res) => {
    const cfg = getTranscriptStoreConfig();
    if (!cfg) { res.status(404).json(NOT_FOUND); return; }
    const read = await readThreadFor(cfg, req.user!.id, req.params.id);
    if (!read) { res.status(404).json(NOT_FOUND); return; }
    res.json(read);
  }));

  router.post('/:id/replies', requireAuth, flag, asyncHandler(async (req, res) => {
    const refusal = desktopThreadReplyPostRefusal({
      secFetchSite: req.get('sec-fetch-site'), origin: req.get('origin'), contentType: req.get('content-type'), body: req.body,
    });
    if (refusal) { res.status(refusal.status).json({ error: refusal.error }); return; }
    try {
      const reply = await queueReply(req.user!.id, req.params.id, (req.body as { text?: unknown }).text);
      if (!reply) { res.status(404).json(NOT_FOUND); return; }
      res.status(202).json({ reply });
    } catch (err) {
      if (err instanceof DesktopThreadInputError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }));

  router.delete('/:id/replies/:replyId', requireAuth, flag, asyncHandler(async (req, res) => {
    if (!(await takeBackReply(req.user!.id, req.params.id, req.params.replyId))) {
      res.status(409).json({ error: 'The Mac already has it, or it is gone', code: 'taken' }); return;
    }
    res.json({ ok: true });
  }));

  return router;
}
