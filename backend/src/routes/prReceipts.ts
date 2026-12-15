/**
 * PR receipts: what the agent runs behind a PR cost, beside how it went
 * (services/prReceipts.ts). Behind pr-receipts-enabled, read for the caller: off, 404 pr_receipts_disabled. A receipt is
 * the PR author's alone (receiptVisible): anyone else is answered as for a PR termag hasn't read, so neither route says
 * anything of a PR, private or not, beyond what its author can open on GitHub.
 *
 * - GET /api/prs/receipts?prs=owner/name#n,… : `{ [owner/name#n]: { agent, usd, outcome } }` for up to MAX_RECEIPT_PRS
 *   PRs (`#` sent as %23), for the PR list's merged lanes and the session card's PR chip. A PR termag hasn't read, or
 *   that isn't the caller's, is left out.
 * - GET /api/prs/:owner/:name/:n/receipt : the whole receipt, for the PR page; 404 not_found when termag hasn't read it
 *   or it isn't the caller's.
 *
 * Its middleware is per route, not router.use: it's mounted on /api/prs beside routes/prs.ts, whose other paths pass
 * through it.
 */
import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import { boolVariation } from '../services/featureFlags';
import { MAX_RECEIPT_PRS, parseReceiptKeys, prReceipt, prReceiptSummaries, receiptKey } from '../services/prReceipts';

export const PR_RECEIPTS_FLAG = 'pr-receipts-enabled';

export interface PrReceiptsDeps { receipt?: typeof prReceipt; summaries?: typeof prReceiptSummaries }

async function receiptsOn(req: Request, res: Response): Promise<boolean> {
  if (await boolVariation(PR_RECEIPTS_FLAG, req.user!, false)) return true;
  res.status(404).json({ error: 'PR receipts are off', code: 'pr_receipts_disabled' });
  return false;
}

export function prReceiptsRouter({ receipt = prReceipt, summaries = prReceiptSummaries }: PrReceiptsDeps = {}): Router {
  const router = Router();
  const guard = [requireAuth, rateLimit({ capacity: 20, perMinute: 60 })];
  router.get('/receipts', ...guard, asyncHandler(async (req, res) => {
    if (!(await receiptsOn(req, res))) return;
    const keys = parseReceiptKeys(req.query.prs);
    if (!keys) {
      res.status(400).json({ error: `prs must be one comma-separated list of at most ${MAX_RECEIPT_PRS} owner/name#number`, code: 'bad_prs' });
      return;
    }
    res.json(await summaries(keys, req.user!.id));
  }));
  router.get('/:owner/:name/:n/receipt', ...guard, asyncHandler(async (req, res) => {
    if (!(await receiptsOn(req, res))) return;
    const key = receiptKey(String(req.params.owner), String(req.params.name), String(req.params.n));
    if (!key) { res.status(400).json({ error: 'Not a pull request', code: 'bad_pr' }); return; }
    const r = await receipt(key, req.user!.id);
    if (!r) { res.status(404).json({ error: 'No receipt for this pull request', code: 'not_found' }); return; }
    res.json(r);
  }));
  return router;
}
