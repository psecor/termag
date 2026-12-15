/**
 * Feedback a person sends from their browser session, into
 * the same store, with the same checks, redaction and hourly limit as
 * `termag feedback` (routes/cliFeedback.ts):
 *
 *   POST /api/feedback   { body, projectId?, workstream? }: from the chat
 *                        composer's Send feedback, with the chat it was sent
 *                        from as context, kept only when the project is the
 *                        person's own; 201 { id, redacted }; 400
 *                        invalid_request; 429 rate_limited
 *
 * Try early's Send feedback (routes/tryEarly.ts) answers through
 * answerWebFeedback too. The row is `credential` `web`; a chat composer's has
 * no `feature`, a Try early row's has its flag, which is how /admin/feedback
 * tells them apart.
 */
import { Router, type Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import {
  FEEDBACK_PER_HOUR, RATE_WINDOW_MS, chatFeedbackReporter, parseChatFeedback, underRateLimit,
  type FeedbackRecord, type FeedbackReporter, type FeedbackStore,
} from '../services/feedback';
import { prismaFeedback } from '../services/feedbackPrisma';

/**
 * Hold the reporter to the hourly limit (per box when the feedback has one, per
 * person with their sign-ins with no box otherwise), then store it: 201 { id,
 * redacted }, or 429 rate_limited.
 */
export async function answerWebFeedback(res: Response, store: FeedbackStore, now: () => Date, record: FeedbackRecord, reporter: FeedbackReporter): Promise<void> {
  const recent = await store.countRecent({ boxId: reporter.boxId, userId: reporter.reporterUserId }, new Date(now().getTime() - RATE_WINDOW_MS));
  if (!underRateLimit(recent)) {
    res.status(429).set('Retry-After', '600').json({ error: `At most ${FEEDBACK_PER_HOUR} pieces of feedback an hour; try again later`, code: 'rate_limited' });
    return;
  }
  const row = await store.create(record, reporter);
  res.status(201).json({ id: row.id, redacted: row.redacted });
}

export function webFeedbackRouter(store: FeedbackStore = prismaFeedback, now: () => Date = () => new Date()): Router {
  const router = Router();

  // The chat composer's Send feedback: the text only, never sent to the agent.
  router.post('/', requireAuth, asyncHandler(async (req, res) => {
    const parsed = parseChatFeedback(req.body);
    if ('error' in parsed) { res.status(400).json({ error: parsed.error, code: 'invalid_request' }); return; }
    const { projectId, workstream } = parsed.ok;
    const reporter = await chatFeedbackReporter(store.resolveReporter, req.user!.id, { projectId, workstream });
    await answerWebFeedback(res, store, now, parsed.ok, reporter);
  }));

  return router;
}
