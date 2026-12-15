/**
 * Composer tips: what the signed-in person has seen, snoozed and dismissed of the chat's
 * tips, behind chat-composer-tips-enabled:
 *
 *   GET    /api/composer-tips               { tips: TipStateView[] }, by tip id
 *   PUT    /api/composer-tips/:tipId/shown  it showed them: { tip }; the first time is kept
 *   PUT    /api/composer-tips/:tipId        { snooze: 'day'|'week'|'month' } | { snoozeUntil: ISO } | { dismiss: true }: { tip }
 *   DELETE /api/composer-tips/:tipId        undo the answer: { tip: null }
 *
 * Each is idempotent, and none is a POST: a form on a sibling *.example.com origin carries the SameSite=Lax session
 * cookie but can send only GET and POST, and a cross-origin PUT or DELETE needs a CORS preflight termag refuses
 * (Devin, #2655). Off, every route answers 403 `chat_composer_tips_disabled`. The server keeps ids and times
 * only: whether a tip applies is the browser's registry's call.
 */
import { Router, type RequestHandler } from 'express';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import {
  COMPOSER_TIPS_DISABLED, answerOf, answerTip, clearTipAnswer, composerTipsEnabled, isTipId, listTipStates, markTipShown,
} from '../services/composerTips';

const gate: RequestHandler = asyncHandler(async (req, res, next) => {
  if (!await composerTipsEnabled(req.user!)) { res.status(403).json({ error: 'Composer tips are not on for you', code: COMPOSER_TIPS_DISABLED }); return; }
  next();
});

const validId: RequestHandler = (req, res, next) => {
  if (!isTipId(req.params.tipId)) { res.status(400).json({ error: 'Not a tip id', code: 'composer_tip_invalid' }); return; }
  next();
};

export function composerTipsRouter(): Router {
  const router = Router();

  router.get('/', requireAuth, gate, asyncHandler(async (req, res) => {
    res.json({ tips: await listTipStates(req.user!.id) });
  }));

  router.put('/:tipId/shown', requireAuth, gate, validId, asyncHandler(async (req, res) => {
    res.json({ tip: await markTipShown(req.user!.id, String(req.params.tipId), new Date()) });
  }));

  router.put('/:tipId', requireAuth, gate, validId, asyncHandler(async (req, res) => {
    const now = new Date();
    const out = answerOf(req.body, now);
    if (!out.ok) { res.status(400).json({ error: out.error, code: 'composer_tip_answer_invalid' }); return; }
    res.json({ tip: await answerTip(req.user!.id, String(req.params.tipId), out.answer) });
  }));

  router.delete('/:tipId', requireAuth, gate, validId, asyncHandler(async (req, res) => {
    await clearTipAnswer(req.user!.id, String(req.params.tipId));
    res.json({ tip: null });
  }));

  return router;
}
