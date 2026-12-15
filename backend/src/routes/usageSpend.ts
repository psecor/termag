/**
 * The signed-in person's own spend (Routes),
 * from the ledger's token rows priced through the one adapter; no analytics source
 * call, one indexed query per answer. Behind usage-spend-enabled, read for the
 * caller: off, 404 usage_spend_disabled.
 *
 * - GET /api/usage/spend?tz= (T4, T12): month to date (UTC) and today in the
 *   viewer's zone (`tz`, recorded as User.timeZone as worktime records it;
 *   else the recorded one; else UTC), by provider, with its coverage
 *   (services/usageSpendSummary.ts). A `tz` that is no IANA zone is 400 bad_tz.
 *   With cursor-spend-estimate-enabled on for the caller, it adds
 *   `cursorEstimate`: Cursor at Cursor's rates, an estimate kept out of every total.
 * - GET /api/usage/spend/breakdown?by=model|backend|project&days= (T5): rows
 *   by model, backend, or project → workstream → asks, per day, adding up to
 *   the summary (services/usageSpendBreakdown.ts). `by` defaults to project;
 *   without `days` the window is the month to date, else the last `days` UTC
 *   days (1 to MAX_BREAKDOWN_DAYS).
 * - GET /api/usage/spend/sessions?ids=a,b (T6): `{ [workstreamId]: usd }`, the
 *   chat's lifetime (from its creation day) with asks folded in, for up to MAX_SESSION_IDS workstreams
 *   (services/usageSpendSessions.ts). Behind its own flag,
 *   session-spend-enabled: off, 404 session_spend_disabled. With `split=1`,
 *   `{ [workstreamId]: { usd, ownUsd, asksUsd, since, unpricedTokens } }`: the chat's own share and
 *   its asks'; any other `split` is 400 bad_split.
 * - `?compare=1` on /breakdown and /sessions: the same
 *   figures also on each model the caller's chat picker offers
 *   (services/spendCompare.ts), an estimate; /sessions answers the split, each
 *   with `compare`. Any other `compare` is 400 bad_compare. Read only, on the
 *   same flags: no flag of its own.
 */
import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import { boolVariation } from '../services/featureFlags';
import { spendSummary } from '../services/usageSpendSummary';
import { noteUserTimeZone, validTimeZone } from '../services/userTimeZone';
import { BREAKDOWN_BY, MAX_BREAKDOWN_DAYS, spendBreakdown, type BreakdownBy } from '../services/usageSpendBreakdown';
import { MAX_SESSION_IDS, sessionSpend, sessionSpendSplit } from '../services/usageSpendSessions';
import { comparisonTargetsFor } from '../services/spendCompare';

export const USAGE_SPEND_FLAG = 'usage-spend-enabled';
export const SESSION_SPEND_FLAG = 'session-spend-enabled';
/** The summary's Cursor estimate at Cursor's rates (services/cursorSpendEstimate.ts), server-only: off, the answer has no `cursorEstimate`. */
export const CURSOR_SPEND_ESTIMATE_FLAG = 'cursor-spend-estimate-enabled';

export interface UsageSpendDeps {
  summary?: typeof spendSummary;
  breakdown?: typeof spendBreakdown;
  sessions?: typeof sessionSpend;
  sessionsSplit?: typeof sessionSpendSplit;
  compareTargets?: typeof comparisonTargetsFor;
}

/** Whether usage-spend-enabled is on for the caller; off, it has answered 404. */
async function spendOn(req: Request, res: Response): Promise<boolean> {
  if (await boolVariation(USAGE_SPEND_FLAG, req.user!, false)) return true;
  res.status(404).json({ error: 'Usage spend is off', code: 'usage_spend_disabled' });
  return false;
}

/**
 * `?tz=`: the zone today is read in. A valid one is recorded for the person
 * (noteUserTimeZone); absent, their recorded zone, else UTC. Undefined: a
 * `tz` that is not a zone (or not one string).
 */
export function spendTimeZone(user: Parameters<typeof noteUserTimeZone>[0], raw: unknown): string | undefined {
  if (raw !== undefined && raw !== '' && !validTimeZone(raw)) return undefined;
  return validTimeZone(noteUserTimeZone(user, raw === '' ? undefined : raw)) ?? 'UTC';
}

/** `?ids=a,b`: the distinct non-empty ids, or undefined for a repeated parameter or more than MAX_SESSION_IDS. */
export function parseIds(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (typeof raw !== 'string') return undefined;
  const ids = [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))];
  return ids.length <= MAX_SESSION_IDS ? ids : undefined;
}

/** `?days=`: absent is null (the month to date); otherwise a whole number of days in range, or undefined when it is not one. */
export function parseDays(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= MAX_BREAKDOWN_DAYS ? n : undefined;
}

export interface QueryError { error: string; code: string }

export const SESSION_SPEND_DISABLED: QueryError = { error: 'Session spend is off', code: 'session_spend_disabled' };
/**
 * `?split=`: left out for the plain map, `1` for the split; anything else, an empty `?split=` included, is undefined,
 * a 400 (Devin on #2552).
 */
export function parseSplit(raw: unknown): boolean | undefined {
  if (raw === undefined) return false;
  return raw === '1' ? true : undefined;
}

export const BAD_SPLIT: QueryError = { error: 'split must be 1, or left out', code: 'bad_split' };

/** `?compare=`: as `?split=`, left out or `1`; anything else is undefined, a 400. */
export const parseCompare = parseSplit;
export const BAD_COMPARE: QueryError = { error: 'compare must be 1, or left out', code: 'bad_compare' };

export const BAD_IDS: QueryError = { error: `ids must be one comma-separated list of at most ${MAX_SESSION_IDS} workstream ids`, code: 'bad_ids' };

/** /breakdown's `?by=&days=`, shared with its CLI mirror (routes/cliSpend.ts): the parsed pair, or the 400 body. */
export function breakdownQuery(query: { by?: unknown; days?: unknown }): { by: BreakdownBy; days: number | null } | QueryError {
  const by = query.by ?? 'project';
  if (typeof by !== 'string' || !(BREAKDOWN_BY as readonly string[]).includes(by)) {
    return { error: `by must be one of ${BREAKDOWN_BY.join(', ')}`, code: 'bad_by' };
  }
  const days = parseDays(query.days);
  if (days === undefined) return { error: `days must be a whole number from 1 to ${MAX_BREAKDOWN_DAYS}`, code: 'bad_days' };
  return { by: by as BreakdownBy, days };
}

export function usageSpendRouter({
  summary = spendSummary, breakdown = spendBreakdown, sessions = sessionSpend, sessionsSplit = sessionSpendSplit, compareTargets = comparisonTargetsFor,
}: UsageSpendDeps = {}): Router {
  const router = Router();
  router.use(requireAuth, rateLimit({ capacity: 20, perMinute: 30 }));
  router.get('/', asyncHandler(async (req, res) => {
    if (!(await spendOn(req, res))) return;
    const timeZone = spendTimeZone(req.user!, req.query.tz);
    if (!timeZone) {
      res.status(400).json({ error: 'tz must be an IANA time zone, such as Europe/Berlin', code: 'bad_tz' });
      return;
    }
    const withCursor = await boolVariation(CURSOR_SPEND_ESTIMATE_FLAG, req.user!, false);
    res.json(await summary(req.user!, new Date(), { timeZone, cursorEstimate: withCursor }));
  }));
  router.get('/breakdown', asyncHandler(async (req, res) => {
    if (!(await spendOn(req, res))) return;
    const q = breakdownQuery(req.query);
    if ('code' in q) { res.status(400).json(q); return; }
    const compare = parseCompare(req.query.compare);
    if (compare === undefined) { res.status(400).json(BAD_COMPARE); return; }
    if (!compare) { res.json(await breakdown(req.user!, new Date(), q.by, q.days)); return; }
    res.json(await breakdown(req.user!, new Date(), q.by, q.days, undefined, undefined, await compareTargets(req.user!)));
  }));
  router.get('/sessions', asyncHandler(async (req, res) => {
    if (!(await boolVariation(SESSION_SPEND_FLAG, req.user!, false))) { res.status(404).json(SESSION_SPEND_DISABLED); return; }
    const ids = parseIds(req.query.ids);
    if (!ids) { res.status(400).json(BAD_IDS); return; }
    const split = parseSplit(req.query.split);
    if (split === undefined) { res.status(400).json(BAD_SPLIT); return; }
    const compare = parseCompare(req.query.compare);
    if (compare === undefined) { res.status(400).json(BAD_COMPARE); return; }
    if (compare) { res.json(await sessionsSplit(req.user!.id, ids, new Date(), await compareTargets(req.user!))); return; }
    res.json(split ? await sessionsSplit(req.user!.id, ids, new Date()) : await sessions(req.user!.id, ids, new Date()));
  }));
  return router;
}
