import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router, json, type Request, type Response } from 'express';
import { bindStrictBoxRequest, directPeer, normalizeIp } from '../services/boxSourceBinding';
import { vercelBoxAccess, vercelKey, vercelLocalPreview } from '../services/vercelGateway';
import { VERCEL_CODEX_MODELS, VERCEL_CODEX_RESPONSES, vercelCodexCatalog, vercelCodexModels, vercelCodexToolCatalog } from '../services/vercelCodex';
import { VERCEL_MODELS_PATH, VERCEL_ORIGIN, vercelCatalog, vercelModel, type VercelModel } from '../services/vercelModels';
import { boxForTokenAt } from './gatewayCheck';

const POST_PATHS = new Set(['/claude-code/v1/messages', '/claude-code/v1/messages/count_tokens']);
const PRIVACY = { gateway: { disallowPromptTraining: true, zeroDataRetention: true } };
const RESPONSES_FIELDS = [
  'input', 'instructions', 'stream', 'tools', 'tool_choice', 'parallel_tool_calls', 'include', 'reasoning',
  'text', 'max_output_tokens', 'truncation', 'prompt_cache_key',
] as const;

/** Re-serialize the checked model and set routing policy server-side. */
function vercelRequestBody(value: unknown, catalog: readonly VercelModel[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { model: requested, providerOptions: _options, provider_options: _legacyOptions, ...fields } = value as Record<string, unknown>;
  const model = vercelModel(requested);
  return model && catalog.some(entry => entry.id === model && !entry.vercel?.unavailableReason)
    ? { ...fields, model, providerOptions: PRIVACY }
    : null;
}

function codexRequestBody(value: unknown, models: ReadonlySet<string>): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as Record<string, unknown>;
  if (typeof request.model !== 'string' || !models.has(request.model) || request.previous_response_id != null) return null;
  const fields = Object.fromEntries(RESPONSES_FIELDS.filter(field => Object.prototype.hasOwnProperty.call(request, field)).map(field => [field, request[field]]));
  return { ...fields, model: request.model, store: false, providerOptions: PRIVACY };
}

function refusal(res: Response, status: number, message: string) {
  const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error'
    : status < 500 ? 'invalid_request_error' : 'api_error';
  res.status(status).json({ type: 'error', error: { type, message } });
}

/** Only box-authenticated inference requests reach the fixed Vercel host. */
export function vercelGatewayRouter(fetchImpl = fetch, catalogFor = vercelCatalog, codexCatalogFor = vercelCodexCatalog): Router {
  const router = Router();
  const identify = boxForTokenAt('vercelGateway');
  // Allow Claude chat's four inline images plus the harness's conversation history.
  const readBody = json({ limit: '32mb', inflate: false });
  router.use(async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const codexPost = req.method === 'POST' && req.url === VERCEL_CODEX_RESPONSES;
    // Codex adds its client_version query parameter when refreshing its model catalog.
    const codexGet = req.method === 'GET' && req.path === VERCEL_CODEX_MODELS;
    const codex = codexPost || codexGet;
    const claudePost = req.method === 'POST' && POST_PATHS.has(req.path) && (req.url === req.path || req.url === `${req.path}?beta=true`);
    const bodyPath = codexPost || claudePost;
    if (!bodyPath && !codexGet && !(req.method === 'GET' && req.path === VERCEL_MODELS_PATH)) {
      refusal(res, 404, 'Unknown Vercel inference route.');
      return;
    }
    const token = /^Bearer ([^\s]+)$/i.exec(req.header('authorization') ?? '')?.[1] ?? req.header('x-api-key');
    if (!token) { refusal(res, 401, 'A Termag box token is required.'); return; }
    const start = Date.now();
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const identity = await identify(token);
      if (!identity) { refusal(res, 401, 'Unknown or revoked Termag box token.'); return; }
      const access = await vercelBoxAccess(identity.userId, identity.instanceId, codex);
      if (!access.ok) { refusal(res, 403, access.error); return; }
      if (access.box.kind === 'external' && vercelLocalPreview()) {
        if (!['127.0.0.1', '127.0.0.2', '::1'].includes(normalizeIp(directPeer(req)) ?? '')) {
          refusal(res, 403, 'Preview inference is available from the local preview box.'); return;
        }
      } else {
        const binding = await bindStrictBoxRequest('VERCEL-GATEWAY', req, access.box);
        if (!binding.ok) { refusal(res, binding.status, binding.message); return; }
      }
      if (bodyPath) await new Promise<void>((done, reject) => readBody(req, res, error => error ? reject(error) : done()));
      const [catalog, codexCatalog] = await Promise.all([catalogFor(), codex ? codexCatalogFor() : []]);
      const offered = new Set(codex ? vercelCodexModels(catalog, codexCatalog).map(model => model.id) : []);
      const body = codexPost ? codexRequestBody(req.body, offered) : claudePost ? vercelRequestBody(req.body, catalog) : null;
      const payload = body && JSON.stringify(body);
      if (abort.signal.aborted) return;
      if (bodyPath && !body) {
        refusal(res, 400, codex ? 'Choose an offered Codex model and send full Responses input.' : 'Choose an offered Vercel AI Gateway model.');
        return;
      }
      const key = await vercelKey(identity.userId);
      if (abort.signal.aborted) return;
      if (!key) { refusal(res, 403, 'Connect a Vercel AI Gateway API key in Settings → Credentials.'); return; }
      if (!body) {
        if (codexGet) {
          // Codex launches one model per turn. Its catalog has large model-specific instructions.
          const model = req.query.model;
          if (model !== undefined && (typeof model !== 'string' || !offered.has(model))) {
            refusal(res, 400, 'Choose an offered Codex model.');
            return;
          }
          res.json({ models: vercelCodexToolCatalog(codexCatalog, model ? new Set([model]) : offered) });
          return;
        }
        res.json({ object: 'list', data: catalog.filter(model => !model.vercel?.unavailableReason).map(model => ({
          id: model.claudeCodeId, object: 'model', display_name: model.label,
          ...(model.context ? { context_window: model.context, max_input_tokens: model.context } : {}),
        })) });
        return;
      }
      // The ordinary Responses route documents per-request privacy options. Codex's catalog has its own shape.
      const upstream = await fetchImpl(VERCEL_ORIGIN + (codex ? '/v1/responses' : req.url), {
        method: 'POST', body: payload, redirect: 'error',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60_000)]),
        headers: {
          Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'x-title': 'Termag',
          ...(!codex && {
            'anthropic-version': req.header('anthropic-version') ?? '2023-06-01',
            ...(req.header('anthropic-beta') ? { 'anthropic-beta': req.header('anthropic-beta')! } : {}),
          }),
        },
      });
      res.status(upstream.status);
      for (const name of ['content-type', 'retry-after', 'request-id', 'x-request-id']) {
        const value = upstream.headers.get(name);
        if (value) res.set(name, value);
      }
      console.info(`[VERCEL-GATEWAY] box=${identity.instanceId} model=${body.model} status=${upstream.status} headersMs=${Date.now() - start}`);
      if (upstream.headers.get('content-type')?.includes('text/event-stream')) res.flushHeaders();
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch (error) {
      if (abort.signal.aborted) return;
      if (res.headersSent) { res.destroy(); return; }
      const status = (error as { status?: number }).status;
      if (status === 413 || status === 415 || status === 400) refusal(res, status, 'Invalid Vercel inference request body.');
      else refusal(res, 502, 'Termag could not reach Vercel AI Gateway.');
    }
  });
  return router;
}
