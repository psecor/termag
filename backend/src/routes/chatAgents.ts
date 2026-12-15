/**
 * A session's agents:
 *
 *   GET /api/projects/:id/chat/agents?workstream=<ws>&cursor=<c>&limit=<n>
 *
 * The asks this chat (project and workstream) sent and the sessions it
 * spawned, the caller's own only, newest first, with each one's dollars and
 * counts over all of them (services/chatAgents.ts).
 *
 *   POST /api/projects/:id/chat/agents/keep  { workstream, kept }
 *
 * Keeps one of the caller's agents (its chat: :id and workstream) as a session
 * of its own, or folds it back (services/chatAgents.ts keepAgentAsSession).
 * Both are behind chat-agents-panel-enabled (404 `agents-panel-off`).
 */
import { Router, type Request } from 'express';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { boolVariation } from '../services/featureFlags';
import type { FlagUser } from '../services/featureFlags';
import { CHAT_AGENTS_PANEL_FLAG, DEFAULT_AGENTS_PAGE, MAX_AGENTS_PAGE, chatAgentsOf, keepAgentAsSession, parseCursor } from '../services/chatAgents';

interface Result { status: number; body: unknown }

const MAX_WORKSTREAM_CHARS = 200;

const PANEL_OFF: Result = { status: 404, body: { error: 'Not found', code: 'agents-panel-off' } };
const panelOn = async (ldUser?: FlagUser) => Boolean(ldUser) && await boolVariation(CHAT_AGENTS_PANEL_FLAG, ldUser!, false);

export async function chatAgentsFor(userId: string, projectId: string, query: Request['query'], ldUser?: FlagUser): Promise<Result> {
  if (!await panelOn(ldUser)) return PANEL_OFF;
  const workstream = typeof query.workstream === 'string' && query.workstream ? query.workstream : 'main';
  if (workstream.length > MAX_WORKSTREAM_CHARS) return { status: 400, body: { error: 'workstream is too long' } };
  const cursor = parseCursor(query.cursor);
  if (cursor === 'bad') return { status: 400, body: { error: 'cursor is not one this route gave' } };
  const rawLimit = query.limit;
  let limit = DEFAULT_AGENTS_PAGE;
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = typeof rawLimit === 'string' && /^\d{1,4}$/.test(rawLimit) ? Number(rawLimit) : NaN;
    if (!(n >= 1 && n <= MAX_AGENTS_PAGE)) return { status: 400, body: { error: `limit must be 1 to ${MAX_AGENTS_PAGE}` } };
    limit = n;
  }
  return { status: 200, body: await chatAgentsOf(userId, projectId, workstream, cursor, limit) };
}

export async function keepAgentFor(userId: string, projectId: string, body: unknown, ldUser?: FlagUser): Promise<Result> {
  if (!await panelOn(ldUser)) return PANEL_OFF;
  const { workstream, kept } = (body ?? {}) as { workstream?: unknown; kept?: unknown };
  if (typeof workstream !== 'string' || !workstream || workstream.length > MAX_WORKSTREAM_CHARS) return { status: 400, body: { error: 'workstream is required' } };
  if (typeof kept !== 'boolean') return { status: 400, body: { error: 'kept must be true or false' } };
  const r = await keepAgentAsSession(userId, projectId, workstream, kept);
  return r.ok ? { status: 200, body: { workstream, keptAsSessionAt: r.keptAsSessionAt } } : { status: r.status, body: { error: r.error } };
}

export function chatAgentsRouter(): Router {
  const router = Router();
  router.get('/:id/chat/agents', requireAuth, asyncHandler(async (req, res) => {
    const r = await chatAgentsFor(req.user!.id, req.params.id, req.query, req.user!);
    res.status(r.status).json(r.body);
  }));
  router.post('/:id/chat/agents/keep', requireAuth, asyncHandler(async (req, res) => {
    const r = await keepAgentFor(req.user!.id, req.params.id, req.body, req.user!);
    res.status(r.status).json(r.body);
  }));
  return router;
}
