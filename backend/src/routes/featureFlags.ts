import { Router, RequestHandler } from 'express';
import { requireAuth } from '../middleware/auth';
import { flagsForBrowser } from '../services/featureFlags';

// GET /api/flags: the flag values configured by TERMAG_FLAGS, with the
// person's Try early opt-ins applied, for the frontend's useFlag (flags.ts).
// An empty object means every flag uses its fallback.
export function featureFlagsRouter(): Router {
  const router = Router();
  const get: RequestHandler = (req, res) => {
    res.json({ flags: flagsForBrowser(req.user) });
  };
  router.get('/', requireAuth, get);
  return router;
}
