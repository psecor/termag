/**
 * The person's own spend under /api/cli/v1, for the termag desktop app
 * (Routes, T7; the desktop reaches only
 * /api/cli/v1/*):
 *
 *   GET /usage/spend?tz=Zone    month to date (UTC) and today in `tz` (T12), by provider, with coverage
 *   GET /usage/spend/breakdown   ?by=model|backend|project&days=, rows per day
 *   GET /usage/spend/sessions    ?ids=a,b, `{ [workstreamId]: usd }` for each chat's lifetime (from its creation day);
 *                                &split=1, `{ [workstreamId]: { usd, ownUsd, asksUsd, since, unpricedTokens } }`
 *
 * Each body, query and 400 is its GET /api/usage/spend[...] twin's
 * (routes/usageSpend.ts), from the same read (services/usageSpendSummary.ts,
 * usageSpendBreakdown.ts, usageSpendSessions.ts). The first two are behind
 * usage-spend-enabled, /sessions behind session-spend-enabled, read for the
 * caller: off, 404 usage_spend_disabled (session_spend_disabled), as the web
 * routes answer. Each is a device sign-in's only (a box's own token gets 403: anything on the box can
 * read it), as routes/cliWorktime.ts, and rate-limited as the web routes are:
 * one bucket for the three, per person.
 */
import type { Request, RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import type { CliUser } from '../services/cliStore';
import type { BreakdownBy, SpendBreakdown } from '../services/usageSpendBreakdown';
import { validTimeZone } from '../services/userTimeZone';
import type { SpendSummary } from '../services/usageSpendSummary';
import type { CliAuth } from './cliApi';
import { BAD_IDS, BAD_SPLIT, breakdownQuery, parseIds, parseSplit, SESSION_SPEND_DISABLED } from './usageSpend';
import type { SessionSplit } from '../services/usageSpendSessions';

export interface CliSpend {
  /** usage-spend-enabled for the person (routes/usageSpend.ts USAGE_SPEND_FLAG). */
  enabled(user: CliUser): Promise<boolean>;
  /** `timeZone`: a valid IANA zone the desktop sent, or undefined for the person's recorded one (else UTC). */
  summary(user: CliUser, now: Date, timeZone?: string): Promise<SpendSummary>;
  /** GET /api/usage/spend/breakdown's read (services/usageSpendBreakdown.ts spendBreakdown). */
  breakdown(user: CliUser, now: Date, by: BreakdownBy, days: number | null): Promise<SpendBreakdown>;
  /** session-spend-enabled for the person (routes/usageSpend.ts SESSION_SPEND_FLAG). */
  sessionsEnabled(user: CliUser): Promise<boolean>;
  /** GET /api/usage/spend/sessions's read (services/usageSpendSessions.ts sessionSpend). */
  sessions(user: CliUser, ids: readonly string[], now: Date): Promise<Record<string, number>>;
  /** Its `split=1` read (services/usageSpendSessions.ts sessionSpendSplit). */
  sessionsSplit(user: CliUser, ids: readonly string[], now: Date): Promise<Record<string, SessionSplit>>;
}

const DEVICE_ONLY = {
  error: "A box's own credentials can't read spend; sign in with `termag login`",
  code: 'forbidden',
};
const DISABLED = { error: 'Usage spend is off', code: 'usage_spend_disabled' };
const BAD_TZ = { error: 'tz must be an IANA time zone, such as Europe/Berlin', code: 'bad_tz' };

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

export function mountCliSpendRoutes(router: Router, deps: CliSpend, bearer: RequestHandler, now: () => Date = () => new Date()): void {
  const byUser = (req: Request) => (req.res?.locals.cliAuth as CliAuth | undefined)?.user.id ?? req.ip ?? 'anon';
  // GET /api/usage/spend[...]'s limit, one bucket for all three as there, per person rather than per address.
  const limit = rateLimit({ capacity: 20, perMinute: 30, keyOf: byUser });
  // Before the limit, so a box's own token, refused here, can't spend the person's quota and 429 their desktop.
  const deviceOnly: RequestHandler = (_req, res, next) => {
    if (cliAuth(res).credential.kind !== 'device') { res.status(403).json(DEVICE_ONLY); return; }
    next();
  };
  router.get('/usage/spend', bearer, deviceOnly, limit, asyncHandler(async (req, res) => {
    const { user } = cliAuth(res);
    if (!(await deps.enabled(user))) { res.status(404).json(DISABLED); return; }
    const tz = req.query.tz;
    if (tz !== undefined && tz !== '' && !validTimeZone(tz)) { res.status(400).json(BAD_TZ); return; }
    res.json(await deps.summary(user, now(), typeof tz === 'string' && tz ? tz : undefined));
  }));
  router.get('/usage/spend/breakdown', bearer, deviceOnly, limit, asyncHandler(async (req, res) => {
    const { user } = cliAuth(res);
    if (!(await deps.enabled(user))) { res.status(404).json(DISABLED); return; }
    const q = breakdownQuery(req.query);
    if ('code' in q) { res.status(400).json(q); return; }
    res.json(await deps.breakdown(user, now(), q.by, q.days));
  }));
  router.get('/usage/spend/sessions', bearer, deviceOnly, limit, asyncHandler(async (req, res) => {
    const { user } = cliAuth(res);
    if (!(await deps.sessionsEnabled(user))) { res.status(404).json(SESSION_SPEND_DISABLED); return; }
    const ids = parseIds(req.query.ids);
    if (!ids) { res.status(400).json(BAD_IDS); return; }
    const split = parseSplit(req.query.split);
    if (split === undefined) { res.status(400).json(BAD_SPLIT); return; }
    res.json(split ? await deps.sessionsSplit(user, ids, now()) : await deps.sessions(user, ids, now()));
  }));
}
