import { Router, type Request, type Response } from 'express';
import {
  bindDirectRequest, directPeer, loadBindingBox, lookupFailedFor, peerCouldBeABox, viaBoxAlb,
  type BindingResult, type DirectRequest, type SourceReason,
} from '../services/boxSourceBinding';
import { fetchActionsLog, sendActionsLog, verifyLogTicket } from '../services/githubActionsLogs';
import { asyncHandler } from '../middleware/errors';

const ANSWER_TIMEOUT_MS = 60_000;

const UNCHECKED = 'termag could not check where this request came from, so it cannot serve this Actions log link. Try again in a minute.';
const SOURCE_REFUSALS: Record<SourceReason, string> = {
  'mismatch': 'This termag Actions log link works only from the box it was made for.',
  'not-via-box-alb': "This termag Actions log link works only on termag's internal path from its box, and this request came by the public address.",
  'no-source': UNCHECKED,
  'no-recorded-ip': UNCHECKED,
  'lookup-failed': UNCHECKED,
};

export interface ActionsLogDeps {
  /** The secrets tickets are accepted under (SESSION_SECRET, current first, then a rotation's previous one); empty or null serves nothing, since a fallback secret would let anyone forge a ticket. */
  secret: () => readonly string[] | string | null;
  /** The owner's GitHub token (credentialStore's githubTokenSource), null once they disconnect. */
  ownerToken: (userId: string) => Promise<string | null>;
  /** Whether the box may still use a ticket (services/githubActionsLogs.ts boxServesLogs): the owner's managed box, and ready. */
  boxIsOwners: (instanceId: string, userId: string) => Promise<boolean>;
  /** Whether the request came from the box the ticket names (bindLogTicketSource). */
  bindSource: (req: DirectRequest, instanceId: string, userId: string) => Promise<BindingResult>;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  now?: () => number;
  /** How long a download may make no progress before it ends (STREAM_IDLE_MS). */
  streamIdleMs?: number;
}

/**
 * The orchestrator end of an Actions log download through the GitHub broker
 * (services/githubActionsLogs.ts): the box's gh follows the broker's 302 here.
 * The ticket in the path is the whole credential, since gh sends no
 * Authorization header across hosts. The ticket is checked, then the box,
 * then the request's source address (the ticket's box only, as for a box
 * token), then the owner's GitHub connection. Then GitHub's answer is
 * streamed back. Logs one line per download: who, which box and path, the
 * status and the size; never the ticket.
 */
export function githubActionsLogsRouter(deps: ActionsLogDeps): Router {
  const router = Router();
  router.get('/:ticket', asyncHandler(async (req: Request, res: Response) => {
    const now = deps.now ?? Date.now;
    const head = req.method === 'HEAD';
    // The ticket is in this URL: whatever opens it (a browser, say) must not send it on as a Referer.
    res.set('referrer-policy', 'no-referrer');
    const refuse = (status: number, message: string, audit: string) => {
      console.log(`[GH-LOGS] ${req.method} -> ${status} ${audit}`);
      res.status(status).set('cache-control', 'no-store').json({ message });
    };
    const secret = deps.secret();
    if (!secret || secret.length === 0) {
      refuse(404, 'Not a termag Actions log link', 'no SESSION_SECRET: tickets are not served');
      return;
    }
    const check = verifyLogTicket(String(req.params.ticket ?? ''), secret, now());
    if (!check.ok) {
      if (check.reason === 'expired') {
        refuse(410, 'This termag Actions log link has expired; ask for the log again (gh run view --log, or gh api .../logs).', 'ticket expired');
      } else {
        refuse(403, 'Not a termag Actions log link', `ticket ${check.reason}`);
      }
      return;
    }
    const { userId, instanceId, path } = check.ticket;
    const who = `user=${userId} instance=${instanceId} ${path}`;
    try {
      if (!await deps.boxIsOwners(instanceId, userId)) {
        refuse(403, 'The box this log link was made for is no longer a running termag-managed box of its owner', `${who} box not ready or not the owner's`);
        return;
      }
      const bound = await deps.bindSource(req, instanceId, userId);
      if (!bound.ok) {
        refuse(bound.status, SOURCE_REFUSALS[bound.reason], `${who} ${bound.audit}`);
        return;
      }
      const token = await deps.ownerToken(userId);
      if (!token) {
        refuse(403, 'Connect GitHub on the termag Credentials page first', `${who} owner has no GitHub credential`);
        return;
      }
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableFinished) abort.abort(); });
      // GitHub has a minute to answer (redirects included); after that, sendActionsLog ends a
      // download that makes no progress for STREAM_IDLE_MS, however long the log.
      const answer = setTimeout(() => abort.abort(new Error(`GitHub did not answer in ${ANSWER_TIMEOUT_MS / 1000} s`)), ANSWER_TIMEOUT_MS);
      const upstream = await fetchActionsLog(path, token, {
        fetchImpl: deps.fetchImpl, apiBase: deps.apiBase, signal: abort.signal, method: head ? 'HEAD' : 'GET',
      }).finally(() => clearTimeout(answer));
      const bytes = await sendActionsLog(upstream, res, head, deps.streamIdleMs);
      console.log(`[GH-LOGS] ${who} -> ${upstream.status} ${bytes} bytes`);
    } catch (err) {
      const message = (err as Error).message;
      if (res.headersSent) {
        console.warn(`[GH-LOGS] ${who} stream ended early: ${message}`);
        res.destroy();
        return;
      }
      refuse(502, 'termag could not fetch this log from GitHub; try again, or open the run on github.com', `${who} error ${message}`);
    }
  }));
  return router;
}

/**
 * A ticket works only from the box it names, under the same flag and rules as
 * that box's token (services/boxSourceBinding.ts): through the boxes' internal
 * ALB, the source must be the box's own address; by the public address, the
 * request is logged under log-only and refused under enforce. A request from
 * this host itself says nothing about its box and passes.
 */
export async function bindLogTicketSource(req: DirectRequest, instanceId: string, userId: string): Promise<BindingResult> {
  if (!(viaBoxAlb(req) || peerCouldBeABox(directPeer(req)))) return { ok: true };
  let box: Awaited<ReturnType<typeof loadBindingBox>>;
  try {
    box = await loadBindingBox(instanceId);
  } catch (err) {
    return lookupFailedFor('GH-LOGS', instanceId, userId, err);
  }
  return bindDirectRequest('GH-LOGS', req, box, box?.user);
}
