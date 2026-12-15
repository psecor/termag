/**
 * Spend under /api/admin/spend. Mounted inside
 * adminRouter, so requireAdmin and the rate limit already ran. Reads work with
 * an admin token; replacing the model needs a signed-in session, like the
 * other admin writes.
 */
import { Router } from 'express';
import { asyncHandler } from '../../middleware/errors';
import { requireAdminSession } from '../../middleware/admin';
import { calendarDay, MAX_RANGE_DAYS, parseChartTimeZone, parseRange } from '../../services/admin/range';
import { addDaysToKey } from '../../services/timeZone';
import { parseConfig, parsePools, parsePrices } from '../../services/admin/spend/config';
import { boxCostReport } from '../../services/boxCost/report';
import { getSpendConfig, saveSpendConfig, spendReport, spendTrendReport, TREND_MAX_WEEKS } from '../../services/admin/spend/queries';
import { reconcileSpend } from '../../services/admin/spend/reconcile';

export function spendRouter(): Router {
  const router = Router();

  router.get('/spend/report', asyncHandler(async (req, res) => {
    const range = parseRange(req.query as Record<string, unknown>);
    if ('error' in range) { res.status(400).json({ error: range.error }); return; }
    const active = req.query.active === '1' || req.query.active === 'true';
    res.json(await spendReport(range, active));
  }));

  router.get('/spend/trend', asyncHandler(async (req, res) => {
    const raw = req.query.weeks;
    const weeks = raw === undefined || raw === '' ? 12 : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!(weeks >= 1 && weeks <= TREND_MAX_WEEKS)) { res.status(400).json({ error: `weeks must be 1 to ${TREND_MAX_WEEKS}` }); return; }
    res.json(await spendTrendReport(weeks));
  }));

  // The ledger against its cross-checks (T13), read-only:
  // tokens between sources, dollars only through the one adapter. `insights=1` also asks
  // Observability, which can take a minute, so it is opt-in.
  router.get('/spend/reconcile', asyncHandler(async (req, res) => {
    const now = new Date();
    const q = req.query;
    const days = q.days === undefined || q.days === '' ? 7 : typeof q.days === 'string' && /^\d+$/.test(q.days) ? Number(q.days) : NaN;
    if (!(days >= 1 && days <= MAX_RANGE_DAYS)) { res.status(400).json({ error: `days must be 1 to ${MAX_RANGE_DAYS}` }); return; }
    const insights = q.insights === '1' || q.insights === 'true';
    res.json(await reconcileSpend(now, days, { insights }));
  }));

  // What the AWS boxes cost, from the box meter's hours.
  router.get('/spend/boxes', asyncHandler(async (req, res) => {
    const now = new Date();
    const q = req.query;
    const days = typeof q.days === 'string' && /^\d+$/.test(q.days) ? Number(q.days) : NaN;
    if (q.days !== undefined && !(days >= 1 && days <= MAX_RANGE_DAYS)) {
      res.status(400).json({ error: `days must be 1 to ${MAX_RANGE_DAYS}` }); return;
    }
    const to = calendarDay(now, parseChartTimeZone(q.tz));
    const range = parseRange(q.days === undefined ? q : { from: addDaysToKey(to, 1 - days), to, tz: q.tz }, now);
    if ('error' in range) { res.status(400).json({ error: range.error }); return; }
    res.json(await boxCostReport(range));
  }));

  router.get('/spend/config', asyncHandler(async (_req, res) => { res.json(await getSpendConfig()); }));

  // Replace the whole model: settings, the price table and the pools.
  router.put('/spend/config', requireAdminSession, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const config = parseConfig(body.config);
    if ('error' in config) { res.status(400).json({ error: config.error }); return; }
    const prices = parsePrices(body.prices);
    if ('error' in prices) { res.status(400).json({ error: prices.error }); return; }
    const pools = parsePools(body.pools);
    if ('error' in pools) { res.status(400).json({ error: pools.error }); return; }
    res.json(await saveSpendConfig({ config, prices, pools }));
  }));

  return router;
}
