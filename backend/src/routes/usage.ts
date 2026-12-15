import { Router, RequestHandler } from 'express';
import { prisma } from '../db';
import { requireAuth } from '../middleware/auth';
import { getConnectedAgents } from '../services/agentRegistry';
import {
  buildUsageResponse, hostStatuses, pollerEstimates, runUserScan, lastSuccessfulRun, newestScanAt,
  RESCAN_THROTTLE_MS, UsageRowAgg,
} from '../services/tokenUsageSampler';
import { tokenSourceSql } from '../services/admin/tokenSource';
import { isPriced, listPriceRows, priceRow } from '../services/usageSpend';
import { asyncHandler } from '../middleware/errors';

// GET /api/usage — token usage from token_usage_days (written by the sampler),
// plus live poller estimates. Never 503s once rows exist: an offline agent
// yields the last-known data with `staleSince` set. Schema-1 (old) agents show
// up as unattributed rows and `hosts[].schema === 1`.
// POST /api/usage/rescan — run the sampler for this user now (joins an in-flight
// run; throttled), then return the fresh payload.

const HISTORY_DAYS = 400;

async function payloadFor(userId: string, unixUsername: string) {
  const since = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);
  const raw = await prisma.$queryRaw<Array<{
    projectId: string | null; workstream: string | null; provider: string; date: string; estimated: boolean;
    input: number; output: number; cacheRead: number; cacheCreate: number; reasoning: number; calls: number;
  }>>`
    SELECT "projectId", "workstream", "provider", "date", "estimated",
           SUM("input")::float8 AS "input", SUM("output")::float8 AS "output",
           SUM("cacheRead")::float8 AS "cacheRead", SUM("cacheCreate")::float8 AS "cacheCreate",
           SUM("reasoning")::float8 AS "reasoning",
           SUM("calls")::int AS "calls"
    FROM ${tokenSourceSql(since, '9999-12-31', userId)} t
    GROUP BY "projectId", "workstream", "provider", "date", "estimated"
  `;
  const rows: UsageRowAgg[] = raw.map(r => ({
    projectId: r.projectId, workstream: r.workstream, provider: r.provider, date: r.date, estimated: r.estimated,
    // Reasoning tokens (pi; Claude folds thinking into output
    // already) are reported inside `output` but kept tagged in `reasoning` so
    // they can be broken out later.
    day: {
      input: Number(r.input), output: Number(r.output) + Number(r.reasoning),
      cacheRead: Number(r.cacheRead), cacheCreate: Number(r.cacheCreate),
      reasoning: Number(r.reasoning), calls: Number(r.calls),
    },
  }));
  const [projects, instances, newest] = await Promise.all([
    prisma.project.findMany({ where: { userId }, select: { id: true, name: true, color: true, kind: true } }),
    prisma.instance.findMany({ where: { userId }, select: { id: true, name: true } }),
    prisma.tokenUsageDay.aggregate({ where: { userId, estimated: false }, _max: { scannedAt: true } }),
  ]);
  return buildUsageResponse(
    rows,
    projects.map(p => ({ id: p.id, name: p.name, color: p.color ?? null, kind: p.kind })),
    pollerEstimates(unixUsername),
    hostStatuses(userId, new Map(instances.map(i => [i.id, i.name]))),
    newestScanAt(lastSuccessfulRun(userId), newest._max.scannedAt ?? null),
    Date.now(),
  );
}

export function usageRouter(): Router {
  const router = Router();

  const getUsage: RequestHandler = async (req, res) => {
    try {
      res.json(await payloadFor(req.user!.id, req.user!.unixUsername));
    } catch (err) {
      console.error('[USAGE] failed:', (err as Error).message);
      res.status(500).json({ error: 'Failed to load usage' });
    }
  };

  const rescan: RequestHandler = async (req, res) => {
    const userId = req.user!.id;
    const connected = getConnectedAgents().some(a => a.userId === userId);
    try {
      const last = lastSuccessfulRun(userId);
      const throttled = last !== null && Date.now() - last < RESCAN_THROTTLE_MS;
      // Offline, the scan scans nothing but still runs the database-only ask backfill (tokenUsageSampler).
      if (!throttled) await runUserScan(userId);
      const payload = await payloadFor(userId, req.user!.unixUsername);
      if (!connected && Object.keys(payload.days).length === 0) {
        res.status(503).json({ error: 'No agent connected and no usage recorded yet' });
        return;
      }
      res.json({ ...payload, throttled: throttled || undefined, agentConnected: connected });
    } catch (err) {
      console.error('[USAGE] rescan failed:', (err as Error).message);
      res.status(500).json({ error: 'Failed to rescan usage' });
    }
  };

  // GET /api/usage/prices — the model → rate rows the backend prices with ($ per million tokens:
  // input, cached, cache write, output), and whether a model is priced at all. One source of
  // truth: the Fireworks rows enumerate the same table `priceRow` reads, and `?model=` answers
  // through the very lookup (`priceRow`), so whatever replaces the table (PR #2194) keeps serving
  // this unchanged. Chat's UI prices a turn the engine reported no cost for (a Fireworks Auto
  // turn) with it — client-side, labeled estimated.
  const getPrices: RequestHandler = (req, res) => {
    const asked = typeof req.query.model === 'string' ? req.query.model.slice(0, 200) : null;
    const row = asked ? priceRow({ model: asked, provider: 'claude', input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 }, '') : null;
    res.json({
      unit: 'usd-per-million',
      // A cache write bills as input here (the Fireworks rule `priceRow` applies), so the row
      // carries what a client needs without re-deriving it.
      rows: listPriceRows(),
      ...(asked && {
        model: {
          model: asked,
          priced: isPriced(asked, 'claude'),
          // The input rate alone (`priceRow` on a million input tokens, everything else zero).
          inputUsd: row,
        },
      }),
    });
  };

  router.get('/', requireAuth, asyncHandler(getUsage));
  router.get('/prices', requireAuth, getPrices);
  router.post('/rescan', requireAuth, asyncHandler(rescan));
  return router;
}
