'use strict';

const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const http = require('node:http');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { chatRequest, responseEvents } = require('./codex-fireworks-wire');

const execFileAsync = promisify(execFile);
const FIREWORKS_LOOPBACK_KEY = 'TERMAG_FIREWORKS_CODEX_LOOPBACK_KEY';
const FIREWORKS_PATH = '/fireworks/inference/v1';
const MAX_BODY_BYTES = 32 * 1024 * 1024;

function fireworksGateway(url) {
  if (typeof url !== 'string') return null;
  const base = url.replace(/\/$/, '');
  return /^(https:\/\/[A-Za-z0-9.-]+(:\d+)?|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)\/fireworks\/inference\/v1$/.test(base) ? base : null;
}

function refuse(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
}

/** A value Fireworks can pin a session's replicas with: printable ASCII, bounded. Anything else is dropped. */
function affinityKey(value) {
  return typeof value === 'string' && /^[!-~]{1,256}$/.test(value) ? value : null;
}

/**
 * Serve Codex Responses over the existing authenticated Fireworks Chat Completions route.
 *
 * `session` is the Codex thread id a resumed turn reuses. Fireworks keeps a session's prompt cache on the
 * replica that answered it, so send it as `x-session-affinity` and the turn's requests keep landing there
 * (`prompt_cache_key`, which Codex sets to the same thread, wins when present). A brand-new thread has
 * neither and sends no affinity: it has no cache to keep yet.
 */
async function startFireworksResponses({ gateway, model, effort, tokenHelper, agentConfig, session = null }) {
  const upstreamUrl = fireworksGateway(gateway);
  if (!upstreamUrl) throw new Error('Invalid Fireworks gateway');
  const route = `/${randomUUID()}`;
  const key = randomUUID();
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== `${route}/responses`) return refuse(res, 404, 'Unknown Responses path');
    if (req.headers.authorization !== `Bearer ${key}`) return refuse(res, 401, 'Unknown Fireworks turn');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          res.setHeader('Connection', 'close');
          return refuse(res, 413, 'Fireworks Responses input is too large');
        }
        chunks.push(chunk);
      }
      let request;
      try {
        request = chatRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')), model, effort);
      } catch (error) {
        return refuse(res, 400, error instanceof SyntaxError ? 'Invalid Fireworks request JSON' : error.message);
      }
      // The local caller can choose neither the upstream credential nor the route. Read the same
      // box token Claude Code uses, each time, so rotation and Envoy's owner-key policy still apply.
      let token;
      try {
        const { stdout } = await execFileAsync(tokenHelper, [agentConfig], { timeout: 5000, maxBuffer: 8192, signal: abort.signal });
        token = stdout.trim();
      } catch { /* The helper may be missing or the box token unavailable. */ }
      if (abort.signal.aborted) return;
      if (!/^\S+$/.test(token ?? '')) return refuse(res, 503, 'Termag could not read this box’s agent token');
      const affinity = affinityKey(request.payload.prompt_cache_key) ?? affinityKey(session);
      const upstream = await fetch(`${upstreamUrl}/chat/completions`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60_000)]),
        headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream',
          ...(affinity && { 'x-session-affinity': affinity }),
        },
        body: JSON.stringify(request.payload),
      });
      const isStream = upstream.headers.get('content-type')?.includes('text/event-stream');
      if (upstream.ok && (!isStream || !upstream.body)) {
        await upstream.body?.cancel();
        return refuse(res, 502, 'Fireworks gateway returned no completion stream');
      }
      for (const header of ['content-type', 'retry-after', 'request-id', 'x-request-id']) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      res.writeHead(upstream.status, { 'cache-control': 'no-store' });
      res.flushHeaders();
      if (!upstream.body) res.end();
      else await pipeline(upstream.ok ? Readable.from(responseEvents(upstream.body, request.names)) : Readable.fromWeb(upstream.body), res);
    } catch {
      if (abort.signal.aborted) return;
      if (res.headersSent) res.destroy();
      else refuse(res, 502, 'Termag could not reach the Fireworks gateway');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}${route}`, key, close: () => { server.close(); server.closeAllConnections(); } };
}

module.exports = { FIREWORKS_LOOPBACK_KEY, FIREWORKS_PATH, fireworksGateway, startFireworksResponses };
