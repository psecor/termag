/**
 * The run ledger's report under /api/admin/run-ledger, and its PRs, one row per
 * agent PR (/api/admin/run-ledger/prs, "The PRs export"). Mounted inside adminRouter, so requireAdmin and the rate
 * limit already ran, and each request writes its own admin_audit_log row with its query (people=1 included). Read-only.
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../middleware/errors';
import { ledgerReport } from '../../services/runLedger/report';
import { LEDGER_DAYS, ledgerPrs } from '../../services/runLedger/prsExport';

export { LEDGER_DAYS };

/** The window asked for: 90 days by default, else one of LEDGER_DAYS; null (and a 400 sent) for anything else. */
function daysOf(req: Request, res: Response): number | null {
  const raw = req.query.days;
  const days = raw === undefined || raw === '' ? 90 : Number(raw);
  if (!(LEDGER_DAYS as readonly number[]).includes(days)) { res.status(400).json({ error: `days must be one of ${LEDGER_DAYS.join(', ')}` }); return null; }
  return days;
}

export function runLedgerRouter(deps: { prs?: typeof ledgerPrs } = {}): Router {
  const prs = deps.prs ?? ledgerPrs;
  const router = Router();
  router.get('/run-ledger', asyncHandler(async (req, res) => {
    const days = daysOf(req, res);
    if (days === null) return;
    res.json(await ledgerReport(days));
  }));
  // ?format=ndjson: one row per line, as a download (Hex, a notebook); ?people=1: names beside the pseudonyms.
  router.get('/run-ledger/prs', asyncHandler(async (req, res) => {
    const days = daysOf(req, res);
    if (days === null) return;
    const format = req.query.format ?? 'json';
    if (format !== 'json' && format !== 'ndjson') { res.status(400).json({ error: 'format must be json or ndjson' }); return; }
    const people = req.query.people === '1';
    const out = await prs(days, { people });
    if (format === 'json') { res.json(out); return; }
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="run-ledger-prs-${days}d.ndjson"`);
    res.send(out.rows.map(r => JSON.stringify(r)).join('\n') + (out.rows.length ? '\n' : ''));
  }));
  return router;
}
