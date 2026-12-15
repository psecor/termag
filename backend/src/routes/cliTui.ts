/**
 * The TUI's routes under /api/cli/v1 (`termag tui`): the lobby's project
 * list, the session list and capture, so a laptop's TUI uses the CLI's
 * credential and ALB bypass rather than bearer auth on the cookie routes.
 *
 * No typing through HTTP on purpose: a CLI credential can watch a session but
 * send-keys stays off this API; the TUI points at attaching instead. A
 * handoff (POST /projects/:id/handoff) is not send-keys: the server types only
 * its own fixed lines, into the owner's own agent pane, behind
 * agent-handoff-enabled. Attaching streams through the CLI's terminal
 * socket (routes/cliWs.ts), and while keys flow there the TUI posts the
 * heartbeat below, the one write here, for human-activity attribution.
 *
 * GET /prs is the PR pipeline (GET /api/prs) for the lobby's PR pills, and
 * only for a device sign-in (`termag login`): never for a box credential.
 *
 * Each route is a thin shell over a CliTui, whose Prisma implementation
 * (routes/cliTuiPrisma.ts) calls the same functions as GET /api/projects,
 * GET /api/sessions and the capture route, rate limits included. Successful bodies are those routes' shapes (tui/src/types.ts
 * mirrors them); failures carry the CLI's `code` as well.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { CliUser } from '../services/cliStore';
import type { CliAuth } from './cliApi';
import type { RouteResult } from './routeResult';

export interface CliTui {
  lobby(user: CliUser): Promise<unknown[]>;
  /**
   * `boxId` is the box a box credential belongs to, which marks that box's
   * rows: null for a per-user agent token (the host's), undefined for a device
   * sign-in, which like a browser session runs on no host.
   */
  sessions(user: CliUser, boxId: string | null | undefined): Promise<unknown[]>;
  capture(user: CliUser, projectId: string, role: string, query: Record<string, unknown>): Promise<RouteResult>;
  /** POST /api/status/heartbeat's body: { project: <name>, instanceId? }. */
  heartbeat(user: CliUser, body: unknown): RouteResult | Promise<RouteResult>;
  /** GET /api/prs's answer (routes/prs.ts prsLister): the lobby's PR pills. */
  prs(user: CliUser): Promise<RouteResult>;
  /**
   * Hand one workstream's agent off (routes/handoffs.ts cliHandoffFor).
   * `boxId` is the box a box credential belongs to,
   * which may hand off only its own box's projects (null: a per-user token,
   * the host's); undefined for a device sign-in, which reaches all of them.
   */
  handoff(user: CliUser, projectId: string, body: unknown, boxId: string | null | undefined): Promise<RouteResult>;
  /** One handoff's state, for `termag handoff --wait` and the TUI. */
  handoffState(user: CliUser, id: string): Promise<RouteResult>;
}

const CODE_FOR_STATUS: Record<number, string> = {
  400: 'invalid_request',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'refused',
  429: 'rate_limited',
  502: 'upstream_failed',
  503: 'unavailable',
  504: 'upstream_timeout',
};

/** A box credential's answer on the PR routes (here and routes/cliPrs.ts). */
export const PRS_DEVICE_ONLY = { error: 'Pull requests need a device sign-in: run `termag login` here.', code: 'device_sign_in_required' };

/** A shared handler's answer with a CLI `code` on failures. */
export function tuiResult(result: RouteResult): RouteResult {
  if (result.status < 400) return result;
  const body = (result.body ?? {}) as { error?: unknown };
  return {
    status: result.status,
    body: {
      error: typeof body.error === 'string' ? body.error : 'Request failed',
      code: CODE_FOR_STATUS[result.status] ?? 'failed',
    },
  };
}

/** The refusal's own `code`, when it set one, over tuiResult's status-derived one. */
function pickCode(body: unknown): { code?: string } {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
}

/**
 * `termag tui` was removed on 2026-12-01 (#2455), but builds already installed
 * keep running. Those built before #2414 (`termag-tui/0.1.28` and earlier)
 * poll capture every 1.5 s on a fixed interval whatever the answer, so a
 * selected session whose box is offline drew a 503 every poll, around the
 * clock (90k in the first week of December 2026, nearly all the
 * orchestrator's 5xx). No answer makes those builds slow down or stop, so the
 * route answers every TUI build a 410 before auth, a database read or a box
 * round trip, and the TUI shows its `error` in the peek pane, which tells
 * the person to quit. The lobby and session list still answer, so the
 * message is readable in place.
 */
export const TUI_REMOVED = {
  // The instructions come first: the shipped client's peek pane prefixes this
  // with "capture failed: " and truncates it to one line (46 columns at an
  // 80-column terminal, 44 inside the border, so 28 characters of the message
  // show), and anything after that is never read.
  error: 'q to quit; use the web app. termag tui was removed on 2026-12-01 and no longer shows sessions.',
  code: 'client_removed',
};

export function isRemovedTui(userAgent: string | undefined): boolean {
  return /^termag-tui\//.test((userAgent ?? '').trim());
}

const refuseRemovedTui: RequestHandler = (req, res, next) => {
  if (isRemovedTui(req.get('user-agent'))) {
    res.status(410).json(TUI_REMOVED);
    return;
  }
  next();
};

/**
 * Retry-After (seconds) on capture's retryable failures, for a client that
 * honours it: 429 is the 1/s-per-caller-and-session limit, 503 an owner's
 * agent that is offline or a capture that failed on the box, which a poll a
 * second later will not change.
 */
const CAPTURE_RETRY_AFTER_S: Record<number, number> = { 429: 1, 503: 5 };

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

function send(res: Response, result: RouteResult): void {
  const shaped = tuiResult(result);
  res.status(shaped.status).json(shaped.body);
}

export function mountCliTuiRoutes(router: Router, tui: CliTui, bearer: RequestHandler): void {
  router.get('/lobby', bearer, asyncHandler(async (_req, res) => {
    res.json({ projects: await tui.lobby(cliAuth(res).user) });
  }));

  router.get('/sessions', bearer, asyncHandler(async (_req, res) => {
    const { user, credential } = cliAuth(res);
    res.json({ sessions: await tui.sessions(user, credential.kind === 'box' ? credential.boxId : undefined) });
  }));

  router.get('/projects/:id/sessions/:role/capture', refuseRemovedTui, bearer, asyncHandler(async (req, res) => {
    const result = await tui.capture(cliAuth(res).user, req.params.id, req.params.role, req.query as Record<string, unknown>);
    const retryAfter = CAPTURE_RETRY_AFTER_S[result.status];
    if (retryAfter !== undefined) res.set('Retry-After', String(retryAfter));
    send(res, result);
  }));

  // A handoff answers with its own codes and fields (handoff_open carries the
  // open handoff's id, …), which the CLI names to the user: keep them. A box
  // credential reaches only its own box's projects: its token is readable by
  // anything on the box (an ask's run among them), and a handoff
  // resets a pane and puts a note in the next agent's first prompt.
  router.post('/projects/:id/handoff', bearer, asyncHandler(async (req, res) => {
    const { user, credential } = cliAuth(res);
    const result = await tui.handoff(user, req.params.id, req.body, credential.kind === 'box' ? credential.boxId : undefined);
    const shaped = tuiResult(result);
    res.status(shaped.status).json(result.status >= 400 ? { ...(result.body as object), ...(shaped.body as object), ...pickCode(result.body) } : shaped.body);
  }));

  router.get('/handoffs/:id', bearer, asyncHandler(async (req, res) => {
    send(res, await tui.handoffState(cliAuth(res).user, req.params.id));
  }));

  router.post('/heartbeat', bearer, asyncHandler(async (req, res) => {
    send(res, await tui.heartbeat(cliAuth(res).user, req.body));
  }));

  // The user's pull requests, read from GitHub as them: a device sign-in only.
  // A box's agent token is readable by anything running on the box, and the
  // PR list spans every repository the user's GitHub token reaches.
  router.get('/prs', bearer, asyncHandler(async (_req, res) => {
    const { user, credential } = cliAuth(res);
    if (credential.kind !== 'device') {
      res.status(403).json(PRS_DEVICE_ONLY);
      return;
    }
    send(res, await tui.prs(user));
  }));
}
