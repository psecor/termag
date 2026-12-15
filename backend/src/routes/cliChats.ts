/**
 * The simple UI's sessions under /api/cli/v1, for the desktop app's sidebar:
 *
 *
 *   GET /chats                         the sessions termag web's sidebar lists, as rows
 *   GET /chats?archived=1              its Archived section instead (`all`: both, each with `archived`)
 *   POST /projects/:id/chat/archive    archive ({ workstream, archived: true }) or reopen (false) a chat; never powers its box
 *   POST /projects/:id/chat/title      rename a chat's session ({ workstream, title }), as a person's title
 *   GET /projects/:id/chat?workstream= one session's history, as GET /api/projects/:id/chat answers it
 *   POST /projects/:id/chat/claim      the desktop's thread takes the session ({ workstream, threadId })
 *   POST /projects/:id/chat/threads    a thread in the project's own checkout gets a session of its own ({ threadId, provider? })
 *   POST /projects/:id/chat/messages   a turn on the chat's runner, as web's send ({ workstream, text, images?, model?, backend?, effort?, mode? })
 *                                      mode: steer (into a running turn) or queue (after it); absent, the sender's chat-steer setting
 *   POST /projects/:id/chat/interrupt  stop the runner's turn, as web's ({ workstream, scope? })
 *   POST /projects/:id/chat/approvals  the owner's Allow or Deny for what a review chat's turn asked, as web's
 *                                      ({ workstream, turnId, id, allow })
 *   GET /chat/asks?threads=&claudeSession= the asks a desktop thread sent, as web's …/chat/asks answers them
 *
 * Both read the orchestrator, not a box: a session on a parked or stopped box
 * is listed, and its history comes from the stored transcript when the box
 * can't answer (`stored: true`). Nothing here starts a box but a send, which
 * does what web's does (a stopped box is started and the message held); a claim
 * needs it up. The rows are
 * services/chatSessionRows.ts's, so the two sidebars list the same sessions
 * under the same names; a status frame on the CLI status socket means a row
 * may have changed.
 *
 * Each is a device sign-in's (a box's own token gets 403: anything on the box
 * could read every session). A thread's session is behind
 * `desktop-thread-sessions-enabled` (off: 404), and the project owner's only
 * (routes/threadChats.ts). Send and interrupt are behind `desktop-live-chat-enabled`
 * (off: 404), and are web's own send and stop, under web's rule of who may: the
 * chat's owner or a person it is shared with (routes/chat.ts chatTarget). So is an
 * approval's answer, which is web's own too and so the owner's only, behind
 * review-chat-approvals-enabled (routes/chat.ts chatApprovalFor), and never
 * from a sign-in made on a box, which the agent asking could read. The
 * desktop's thread then drives the chat through the runner web uses, whose
 * per-chat queue orders the two apps' turns, so neither takes the session from
 * the other. A claim stays the owner's.
 */
import type { Request, RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { ChatSessionRow } from '../services/chatSessionRows';
import type { CliUser } from '../services/cliStore';
import type { CliAuth } from './cliApi';
import type { RouteResult } from './routeResult';

export interface CliChatRow extends Omit<ChatSessionRow, 'checkout'> {
  archived: boolean;
  /** When it was archived, on an archived row. */
  archivedAt: string | null;
  /** Where the session's turns run on its box (an ask's: the asked checkout); null on a shared row, whose box is someone else's. */
  directory: string | null;
  /** Claude's session id: the stored transcript's current one, else the box's last word on a hand-over, else null. */
  sessionId: string | null;
  /** The viewer's own box, with its state; null on a shared row or a project without one. */
  box: { id: string; name: string; status: string } | null;
  /** The session whose agent spawned this one (GET /api/spawns/parents), which termag web nests it under. */
  spawnParent: { projectId: string; workstream: string } | null;
}

export interface CliChats {
  list(user: CliUser, opts: { archived: boolean | 'all' }): Promise<CliChatRow[]>;
  /** routes/chats.ts archive or reopen, for this person, without powering the box; `body` unchecked. */
  archive(user: CliUser, projectId: string, body: unknown): Promise<RouteResult>;
  /** A person's rename of the chat's session (services/chatRunner.ts renameSessionFor); `body` unchecked. */
  title(user: CliUser, projectId: string, body: unknown): Promise<RouteResult>;
  /** GET /api/projects/:id/chat's answer for this person; `workstream` is the query's, unchecked. */
  history(user: CliUser, projectId: string, workstream: unknown): Promise<RouteResult>;
  /** The box's answer to the desktop's claim (routes/chat.ts claimChatFor); `body` unchecked. */
  claim(user: CliUser, projectId: string, body: unknown): Promise<RouteResult>;
  /** routes/threadChats.ts threadChatFor: a thread's own session in the project's checkout, held for it; `body` unchecked. */
  thread(user: CliUser, projectId: string, body: unknown): Promise<RouteResult>;
  /** desktop-thread-sessions-enabled for this person. */
  threadSessionsEnabled(user: CliUser): Promise<boolean>;
  /** routes/chatAsks.ts desktopChatAsksFor for this person; `query` unchecked. */
  asks(user: CliUser, query: Request['query']): Promise<RouteResult>;
  /** desktop-live-chat-enabled for this person. */
  liveChatEnabled(user: CliUser): Promise<boolean>;
  /** routes/chat.ts chatSendFor, as web's send: its owner or a person it is shared with; steered or queued by `mode`; `body` unchecked. */
  send(user: CliUser, projectId: string, body: unknown): Promise<RouteResult>;
  /** routes/chat.ts chatInterruptFor, as web's stop: its owner or a person it is shared with; `body` unchecked. */
  interrupt(user: CliUser, projectId: string, body: unknown): Promise<RouteResult>;
  /** routes/chat.ts chatApprovalFor, as web's Allow or Deny: the chat's owner only; `body` unchecked. */
  approval(user: CliUser, projectId: string, body: unknown): Promise<RouteResult>;
}

const NOT_FOUND = { error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' };
const DEVICE_ONLY = {
  error: "A box's own credentials can't read sessions; sign in with `termag login`",
  code: 'forbidden',
};

/**
 * From when a device sign-in records the box it was made on (#1107, merged 2026-11-06; a few days' margin for its
 * deploy). A sign-in lasts 30 days at most, so by mid-December none is older and this no longer refuses anyone.
 */
export const PROVENANCE_SINCE = new Date('2026-11-10T00:00:00Z');
const UNKNOWN_ORIGIN = {
  error: "This sign-in is older than termag's record of where sign-ins are made, so it can't answer what an agent asks; run `termag login` again, or answer it in termag web",
  code: 'box_credential',
};
const FROM_BOX = {
  error: "A sign-in made on a box can't answer what an agent asks; answer it on your laptop or in termag web",
  code: 'box_credential',
};

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

export function mountCliChatRoutes(router: Router, deps: CliChats, bearer: RequestHandler): void {
  const gate: RequestHandler = asyncHandler(async (_req, res, next) => {
    const { user, credential } = cliAuth(res);
    if (credential.kind !== 'device') { res.status(403).json(DEVICE_ONLY); return; }
    next();
  });
  const liveChat: RequestHandler = asyncHandler(async (_req, res, next) => {
    if (!(await deps.liveChatEnabled(cliAuth(res).user))) { res.status(404).json(NOT_FOUND); return; }
    next();
  });
  const threadSessions: RequestHandler = asyncHandler(async (_req, res, next) => {
    if (!(await deps.threadSessionsEnabled(cliAuth(res).user))) { res.status(404).json(NOT_FOUND); return; }
    next();
  });

  router.get('/chats', bearer, gate, asyncHandler(async (req, res) => {
    const archived = req.query.archived === 'all' ? 'all' as const : req.query.archived === '1' || req.query.archived === 'true';
    res.json({ chats: await deps.list(cliAuth(res).user, { archived }) });
  }));

  router.get('/projects/:id/chat', bearer, gate, asyncHandler(async (req, res) => {
    const out = await deps.history(cliAuth(res).user, req.params.id, req.query.workstream);
    res.status(out.status).json(out.body);
  }));

  router.post('/projects/:id/chat/claim', bearer, gate, asyncHandler(async (req, res) => {
    const out = await deps.claim(cliAuth(res).user, req.params.id, req.body);
    res.status(out.status).json(out.body);
  }));

  router.post('/projects/:id/chat/threads', bearer, gate, threadSessions, asyncHandler(async (req, res) => {
    const out = await deps.thread(cliAuth(res).user, req.params.id, req.body);
    res.status(out.status).json(out.body);
  }));

  router.post('/projects/:id/chat/messages', bearer, gate, liveChat, asyncHandler(async (req, res) => {
    const out = await deps.send(cliAuth(res).user, req.params.id, req.body);
    res.status(out.status).json(out.body);
  }));

  router.post('/projects/:id/chat/interrupt', bearer, gate, liveChat, asyncHandler(async (req, res) => {
    const out = await deps.interrupt(cliAuth(res).user, req.params.id, req.body);
    res.status(out.status).json(out.body);
  }));

  // A bearer, not a cookie, so no form POST can carry it: web's same-origin check (chatApprovalPostRefusal) has nothing to stop here.
  router.post('/projects/:id/chat/approvals', bearer, gate, liveChat, asyncHandler(async (req, res) => {
    const { user, credential } = cliAuth(res);
    // A sign-in made on a box is readable by every process there, the agent asking included: it could allow its own request.
    if (credential.kind === 'device' && credential.issuedOnBoxId) { res.status(403).json(FROM_BOX); return; }
    // One older than that record can't say where it was made, so it fails closed (Cursor's security review on #2433).
    if (credential.kind === 'device' && !(credential.issuedAt && credential.issuedAt >= PROVENANCE_SINCE)) {
      res.status(403).json(UNKNOWN_ORIGIN);
      return;
    }
    const out = await deps.approval(user, req.params.id, req.body);
    res.status(out.status).json(out.body);
  }));

  router.post('/projects/:id/chat/archive', bearer, gate, asyncHandler(async (req, res) => {
    const out = await deps.archive(cliAuth(res).user, req.params.id, req.body);
    res.status(out.status).json(out.body);
  }));

  router.post('/projects/:id/chat/title', bearer, gate, asyncHandler(async (req, res) => {
    const out = await deps.title(cliAuth(res).user, req.params.id, req.body);
    res.status(out.status).json(out.body);
  }));

  router.get('/chat/asks', bearer, gate, asyncHandler(async (req, res) => {
    const out = await deps.asks(cliAuth(res).user, req.query);
    res.status(out.status).json(out.body);
  }));
}
