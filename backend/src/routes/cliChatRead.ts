import type { RequestHandler, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { CHAT_GRANT_TTL_MS, chatProjectId, type CliChatGrants } from '../services/cliChatGrants';
import { cliChatReadEnabled } from '../services/cliChatReadFlag';
import { chatTextPage } from '../services/cliChatText';
import type { CliUser } from '../services/cliStore';
import { WORKSTREAM_NAME_REGEX } from '../services/workstreamRename';
import type { CliAuth } from './cliApi';
import type { RouteResult } from './routeResult';

export interface CliChatRead {
  grants: CliChatGrants;
  approvalBase: string;
  history(user: CliUser, projectId: string, workstream: string, page: { before?: string; cursor?: string }, workstreamId?: string): Promise<RouteResult>;
}

const unavailable = { error: 'Chat read approval expired or is unavailable. Run `termag chat read` again.', code: 'chat_grant_unavailable' };
const invalid = { error: 'Invalid chat read request', code: 'invalid_request' };
// cli-chat-read-enabled off (the fallback, and while the flag source cannot answer):
// every route answers as if the feature were not there, so it can be turned off
// without a bake.
const disabled = { error: 'Chat reading is not enabled', code: 'chat_read_disabled' };

function boxCaller({ user, credential }: CliAuth) {
  return credential.kind === 'box' && credential.boxId
    ? { userId: user.id, boxId: credential.boxId, tokenId: credential.tokenId }
    : null;
}

function target(projectId: unknown, workstream: unknown) {
  return typeof projectId === 'string' && chatProjectId.test(projectId)
    && typeof workstream === 'string' && WORKSTREAM_NAME_REGEX.test(workstream)
    ? { projectId, workstream } : null;
}

function paging(before: unknown, cursor: unknown) {
  if (before === undefined && cursor === undefined) return {};
  if (typeof before !== 'string' || typeof cursor !== 'string' && cursor !== undefined) return null;
  return { before, cursor };
}

/**
 * A history failure as the CLI may see it: only its error and code. The web
 * body can carry chat state (held prompts in `continuation`), which no chat
 * read approval covers; the CLI needs only enough to name the failure.
 */
function chatReadRefusal(body: unknown): { error?: string; code?: string } {
  const value = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  return { ...(typeof value.error === 'string' && { error: value.error }), ...(typeof value.code === 'string' && { code: value.code }) };
}

async function read(deps: CliChatRead, user: CliUser, selected: NonNullable<ReturnType<typeof target>>, page: NonNullable<ReturnType<typeof paging>>, workstreamId?: string) {
  const result = await deps.history(user, selected.projectId, selected.workstream, page, workstreamId);
  if (result.status !== 200) return { status: result.status, body: chatReadRefusal(result.body) };
  return { status: 200, body: chatTextPage(result.body, page.before !== undefined) };
}

export function mountCliChatRead(router: Router, deps: CliChatRead, bearer: RequestHandler): void {
  router.get('/projects/:id/chat/transcript', bearer, asyncHandler(async (req, res) => {
    const { user, credential } = res.locals.cliAuth as CliAuth;
    if (!await cliChatReadEnabled({ ...user, defaultAgentProvider: '' })) { res.status(403).json(disabled); return; }
    if (credential.kind !== 'device' || credential.issuedOnBoxId) {
      res.status(403).json({ error: 'On a box, read a chat with browser approval through `termag chat read`', code: 'forbidden' });
      return;
    }
    const selected = target(req.params.id, req.query.workstream ?? 'main');
    const page = paging(req.query.before, req.query.cursor);
    if (!selected || !page) { res.status(400).json(invalid); return; }
    const result = await read(deps, user, selected, page);
    res.status(result.status).json(result.body);
  }));

  router.post('/chat/read-grants', bearer, asyncHandler(async (req, res) => {
    const auth = res.locals.cliAuth as CliAuth;
    if (!await cliChatReadEnabled({ ...auth.user, defaultAgentProvider: '' })) { res.status(403).json(disabled); return; }
    const caller = boxCaller(auth);
    if (!caller) { res.status(403).json({ error: 'Chat read approval requests require a registered box', code: 'forbidden' }); return; }
    const selected = target(req.body?.projectId, req.body?.workstream);
    if (!selected) { res.status(400).json(invalid); return; }
    const id = deps.grants.start({ ...caller, ...selected });
    if (!id) {
      res.set('Retry-After', String(CHAT_GRANT_TTL_MS / 1000)).status(429).json({ error: 'Too many chat read approvals. Wait for pending approvals to expire.', code: 'rate_limited' });
      return;
    }
    res.status(201).json({ id, approvalUrl: `${deps.approvalBase}/auth/chat-read/${id}` });
  }));

  router.post('/chat/read-grants/:id/read', bearer, asyncHandler(async (req, res) => {
    const auth = res.locals.cliAuth as CliAuth;
    if (!await cliChatReadEnabled({ ...auth.user, defaultAgentProvider: '' })) { res.status(403).json(disabled); return; }
    const caller = boxCaller(auth);
    const grant = caller && deps.grants.forBox(req.params.id, caller);
    const selected = target(req.body?.projectId, req.body?.workstream);
    if (!grant || !selected || grant.projectId !== selected.projectId || grant.workstream !== selected.workstream) {
      res.status(404).json(unavailable);
      return;
    }
    if (!grant.workstreamId) { res.status(202).json({ pending: true }); return; }
    const page = paging(req.body?.before, req.body?.cursor);
    if (!page) { res.status(400).json(invalid); return; }
    const result = await read(deps, auth.user, grant, page, grant.workstreamId);
    res.status(result.status).json(result.body);
  }));
}
