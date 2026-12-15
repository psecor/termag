/**
 * Preview adoption under /api/admin/previews. Mounted
 * inside adminRouter, so requireAdmin and the rate limit already ran.
 * Read-only: aggregates of preview shares and preview links for the range.
 */
import { Router } from 'express';
import { asyncHandler } from '../../middleware/errors';
import { parseRange } from '../../services/admin/range';
import { previewAdoptionReport } from '../../services/admin/previewAdoption';

export function previewsRouter(): Router {
  const router = Router();
  router.get('/previews/report', asyncHandler(async (req, res) => {
    const range = parseRange(req.query as Record<string, unknown>);
    if ('error' in range) { res.status(400).json({ error: range.error }); return; }
    res.json(await previewAdoptionReport(range));
  }));
  return router;
}
