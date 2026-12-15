import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router, json, type Response } from 'express';
import { bindStrictBoxRequest, viaBoxAlb } from '../services/boxSourceBinding';
import { SELFHOST_MODEL, selfhostAssertion, selfhostConfig, selfhostCredentials } from '../services/selfhost';
import { selfhostAllowed, findSelfhostTurnGrant, revokeSelfhostTurnGrant, slideSelfhostTurnGrant } from '../services/selfhostGrant';

function refuse(res: Response, status: number, message: string) {
  res.status(status).json({ error: { message, type: 'selfhost_gateway_error' } });
}

const requestFields = [
  'model', 'messages', 'stream', 'stream_options', 'tools', 'tool_choice',
  'parallel_tool_calls', 'max_tokens', 'temperature', 'top_p', 'stop',
  'frequency_penalty', 'presence_penalty', 'seed',
];

function completionRequest(value: unknown, authorizedModel: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (body.model !== authorizedModel || authorizedModel !== SELFHOST_MODEL || !Array.isArray(body.messages)) return null;
  for (const message of body.messages) {
    if (!message || typeof message !== 'object') return null;
    const content = message.content;
    if (content == null || typeof content === 'string') continue;
    if (!Array.isArray(content) || !content.every(part => part?.type === 'text' && typeof part.text === 'string')) return null;
  }
  const max = body.max_tokens;
  return {
    ...Object.fromEntries(requestFields.filter(field => Object.prototype.hasOwnProperty.call(body, field)).map(field => [field, body[field]])),
    max_tokens: typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? Math.min(max, 131_072) : 131_072,
  };
}

export function selfhostGatewayRouter({
  identify = findSelfhostTurnGrant, allowed = selfhostAllowed, revoke = revokeSelfhostTurnGrant, slide = slideSelfhostTurnGrant, source = bindStrictBoxRequest,
  internal = viaBoxAlb, credentials = selfhostCredentials(), config = selfhostConfig, fetchImpl = fetch,
} = {}) {
  const router = Router();
  const readBody = json({ limit: '32mb', inflate: false });
  router.use(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const ending = req.url === '/v1/turn/end';
    if (req.method !== 'POST' || (!ending && req.url !== '/v1/chat/completions')) return refuse(res, 404, 'Unknown Self-hosted route.');
    const token = /^Bearer ([^\s]+)$/i.exec(req.header('authorization') ?? '')?.[1];
    if (!token) return refuse(res, 401, 'A Self-hosted chat turn grant is required.');
    if (!internal(req)) return refuse(res, 403, 'Self-hosted requires the internal Termag box route.');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    // Kept out here so a failure while contacting the model can name the grant it was for (never its token).
    let grant: Awaited<ReturnType<typeof identify>> = null;
    try {
      grant = await identify(token);
      if (!grant) {
        // The lookup returns null too while the grant row still lives (the box not ready, the project
        // archived), and a bare 204 would leave that bearer working again once the box is. The token
        // itself authorizes revocation, so an end deletes the row whatever the lookup saw.
        if (ending) { await revoke(token); res.sendStatus(204); return; }
        return refuse(res, 401, 'The Self-hosted turn grant expired or was revoked. Send a new message from Termag.');
      }
      const bound = await source('SELFHOST-GATEWAY', req, grant.box);
      if (!bound.ok) return refuse(res, bound.status, bound.message);
      if (ending) {
        await revoke(token);
        res.sendStatus(204);
        return;
      }
      const upstream = config();
      if (!upstream) return refuse(res, 503, 'Termag Self-hosted is unavailable.');
      await new Promise<void>((resolve, reject) => readBody(req, res, error => error ? reject(error) : resolve()));
      const body = completionRequest(req.body, grant.model);
      if (!body) return refuse(res, 400, 'Self-hosted requires the authorized model and text messages.');
      if (!await allowed(grant.user)) return refuse(res, 403, 'Your Termag account does not have Self-hosted access.');
      // Reading the body or obtaining AWS credentials can take time. Recheck before contacting the model.
      const aws = await credentials(upstream, grant.user.id);
      if (abort.signal.aborted) return;
      if (!await identify(token)) return refuse(res, 401, 'The Self-hosted turn grant is no longer active.');
      // An authorized model call slides the grant's expiry forward (bounded by a hard cap from issue), so a
      // turn that waited in the queue or runs long does not age out mid-stream (#2271).
      const expiration = await slide(grant.id);
      if (!expiration) return refuse(res, 401, 'The Self-hosted turn grant is no longer active.');
      const remaining = expiration.getTime() - Date.now();
      if (remaining <= 0) return refuse(res, 401, 'The Self-hosted turn grant expired.');
      const response = await fetchImpl(`${upstream.upstream}/v1/chat/completions`, {
        method: 'POST', body: JSON.stringify(body), redirect: 'error',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(Math.min(remaining, 10 * 60_000))]),
        headers: { Authorization: `Bearer ${selfhostAssertion(aws, upstream)}`, 'Content-Type': 'application/json' },
      });
      console.info(`[SELFHOST-GATEWAY] user=${grant.user.id} box=${grant.box.id} project=${grant.projectId} grant=${grant.id} model=${grant.model} status=${response.status}`);
      res.status(response.status);
      for (const name of ['content-type', 'retry-after', 'x-request-id']) {
        const value = response.headers.get(name);
        if (value) res.set(name, value);
      }
      if (response.headers.get('content-type')?.includes('text/event-stream')) res.flushHeaders();
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch (error) {
      if (abort.signal.aborted) return;
      if (res.headersSent) { res.destroy(); return; }
      const status = (error as { status?: number }).status;
      if (status === 400 || status === 413 || status === 415) refuse(res, status, 'Invalid Self-hosted request body.');
      else {
        // An STS/IAM trust failure, DNS or a timeout during rollout would otherwise leave no trace in the
        // orchestrator logs. The error's class and message only: never the AWS credentials or the grant's token.
        // Node's fetch wraps its network failures ("fetch failed") with the reason on `error.cause`, so the
        // walk down the chain is what names a refused connection or a DNS miss on the GPU path.
        type Caused = Error & { cause?: unknown };
        const err = error as Caused | undefined;
        let detail = err?.message ?? String(error);
        for (let cause = err?.cause, depth = 0; cause && depth < 5; depth += 1) {
          const node = cause as Caused | undefined;
          detail += `: ${node instanceof Error ? `${node.constructor?.name}: ${node.message}` : String(cause)}`;
          cause = node?.cause;
        }
        console.error(`[SELFHOST-GATEWAY] user=${grant?.user.id ?? 'unknown'} box=${grant?.box.id ?? 'unknown'} grant=${grant?.id ?? 'unknown'} error=${err?.constructor?.name ?? typeof error}: ${detail}`);
        refuse(res, 502, 'Termag could not reach the Self-hosted model.');
      }
    }
  });
  return router;
}
