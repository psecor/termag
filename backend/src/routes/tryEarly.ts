/**
 * Try early, behind try-early-enabled, the signed-in
 * person's own opt-ins only:
 *
 *   GET /api/try-early         { rows: TryEarlyRow[], earlyAccess, earlyAccessOff }
 *   PUT /api/try-early/:flag   { on: boolean }: switch an opt-in flag on or off for
 *                              themselves, with what it requires (on) or what needs
 *                              it (off); 200 as GET; 400 try_early_unknown_flag or
 *                              try_early_invalid; 409 try_early_unavailable, naming
 *                              the flag the switch wouldn't move (paused, a team rule
 *                              ahead of the opt-in, no rules yet), or try_early_busy
 *
 *   POST /api/try-early/:flag/feedback   { body, kind? }: feedback about that feature,
 *                              into the feedback store tagged with
 *                              the flag, from the person's browser session; 201 { id };
 *                              400 try_early_unknown_flag or invalid_request; 429
 *                              rate_limited (FEEDBACK_PER_HOUR a person, with their
 *                              sign-ins with no box)
 *
 * Each row's state comes from two evaluations of its flag, without and with the
 * person's opt-ins (services/tryEarly.ts), read with allFlagsState, so showing
 * the tab sends no evaluation events. A PUT reads the stored lists afresh,
 * evaluates the lists it would write, and writes them only if they do what was
 * asked (services/tryEarly.ts unmetSwitch), and only if the row still holds what
 * it read, so two switches at once can't undo each other (each retries on the
 * other's lists). It records try_early.toggled; the person's next request, and
 * their browser once it identifies with the new lists, get the new values. Off,
 * every route answers 404 try_early_disabled.
 */
import { Router, type RequestHandler } from 'express';
import { prisma } from '../db';
import { isOptInFlag, OPT_IN_FLAGS, type OptInFlagKey } from '../flags';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { boolFlagStates, boolVariation } from '../services/featureFlags';
import { buildFlagContext, tryEarlyPayload, type FlagUser } from '../services/featureFlags';
import { parseWebFeedback, webReporter, type FeedbackStore } from '../services/feedback';
import { prismaFeedback } from '../services/feedbackPrisma';
import { recordProductEvent } from '../services/productEvents';
import { answerWebFeedback } from './webFeedback';
import { applyToggle, tryEarlyRows, unmetSwitch, type Served, type TryEarlyLists, type TryEarlyRow } from '../services/tryEarly';

export const TRY_EARLY_DISABLED = 'try_early_disabled';

const gate: RequestHandler = asyncHandler(async (req, res, next) => {
  if (!await boolVariation('try-early-enabled', req.user!, false)) {
    res.status(404).json({ error: 'Try early is not on for you', code: TRY_EARLY_DISABLED });
    return;
  }
  next();
});

/** Each opt-in flag as the flag source serves the person with these lists (an empty map when it can't answer). */
async function served(user: FlagUser, lists: TryEarlyLists): Promise<ReadonlyMap<string, Served>> {
  return (await boolFlagStates(buildFlagContext({ ...user, ...lists }), OPT_IN_FLAGS)) ?? new Map();
}

const NO_OPT_INS: TryEarlyLists = { earlyAccess: [], earlyAccessOff: [] };

/** The person's rows for these lists: each opt-in flag served without their opt-ins (team) and with them. */
async function rowsFor(user: FlagUser, lists: TryEarlyLists): Promise<TryEarlyRow[]> {
  const [team, mine] = await Promise.all([served(user, NO_OPT_INS), served(user, lists)]);
  return tryEarlyRows(lists, team, mine);
}

// How many times a switch reads the row again when another write got there first.
const TRIES = 3;

export function tryEarlyRouter(feedback: FeedbackStore = prismaFeedback, now: () => Date = () => new Date()): Router {
  const router = Router();

  router.get('/', requireAuth, gate, asyncHandler(async (req, res) => {
    const lists = tryEarlyPayload(req.user!);
    res.json({ rows: await rowsFor(req.user!, lists), ...lists });
  }));

  router.put('/:flag', requireAuth, gate, asyncHandler(async (req, res) => {
    const flag = String(req.params.flag);
    if (!isOptInFlag(flag)) { res.status(400).json({ error: 'Not a flag you can try early', code: 'try_early_unknown_flag' }); return; }
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== 'boolean') { res.status(400).json({ error: 'Send { on: true } or { on: false }', code: 'try_early_invalid' }); return; }

    const user = req.user!;
    // What the team's rollout gives them doesn't depend on their lists.
    const team = await served(user, NO_OPT_INS);
    for (let attempt = 0; attempt < TRIES; attempt++) {
      // The stored lists now, not this request's copy: another switch may have written since.
      const stored = await prisma.user.findUnique({ where: { id: user.id }, select: { earlyAccess: true, earlyAccessOff: true } });
      if (!stored) { res.status(404).json({ error: 'No such user', code: 'try_early_invalid' }); return; }
      const before = tryEarlyPayload(stored);
      const after = applyToggle(flag, on, before, (key: OptInFlagKey) => team.get(key)?.value === true);
      const mine = await served(user, after);
      const unmet = unmetSwitch(flag, on, mine);
      if (unmet) {
        res.status(409).json({
          // On walks what it needs; off, what needs it.
          error: `${unmet === flag ? 'It' : on ? 'Something it needs' : 'Something that needs it'} can't be switched ${on ? 'on' : 'off'} for you right now`,
          code: 'try_early_unavailable', flag: unmet,
        });
        return;
      }
      const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k, i) => k === b[i]);
      const changed = !same(after.earlyAccess, stored.earlyAccess) || !same(after.earlyAccessOff, stored.earlyAccessOff);
      if (changed) {
        // Only over the lists just read: if another write got there first, read again.
        const { count } = await prisma.user.updateMany({
          where: { id: user.id, earlyAccess: { equals: stored.earlyAccess }, earlyAccessOff: { equals: stored.earlyAccessOff } },
          data: { earlyAccess: after.earlyAccess, earlyAccessOff: after.earlyAccessOff },
        });
        if (count === 0) continue;
      }
      user.earlyAccess = after.earlyAccess;
      user.earlyAccessOff = after.earlyAccessOff;
      recordProductEvent('try_early.toggled', { user: user.id }, { flag, on, changed });
      res.json({ rows: tryEarlyRows(after, team, mine), ...after });
      return;
    }
    res.status(409).json({ error: 'Your choices changed while this was saving; try again', code: 'try_early_busy' });
  }));

  // Send feedback from a row: the same store, checks, redaction and hourly
  // limit as `termag feedback` (routes/cliFeedback.ts), as the person with no box
  // (routes/webFeedback.ts answerWebFeedback, shared with the chat composer's).
  router.post('/:flag/feedback', requireAuth, gate, asyncHandler(async (req, res) => {
    const flag = String(req.params.flag);
    if (!isOptInFlag(flag)) { res.status(400).json({ error: 'Not a flag you can try early', code: 'try_early_unknown_flag' }); return; }
    const parsed = parseWebFeedback(req.body);
    if ('error' in parsed) { res.status(400).json({ error: parsed.error, code: 'invalid_request' }); return; }
    await answerWebFeedback(res, feedback, now, { ...parsed.ok, feature: flag }, webReporter(req.user!.id));
  }));

  return router;
}
