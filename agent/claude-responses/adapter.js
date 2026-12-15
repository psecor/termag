'use strict';

const { execFile } = require('node:child_process');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const { promisify } = require('node:util');
const { EventStreamCodec } = require('@smithy/core/event-streams');
const { claudeProxyOrigin, isClaudeCodexProfile } = require('../codex-claude');
const { RequestError, toBedrockMessages } = require('./request');
const { responsesEvents } = require('./stream');

const readHelper = promisify(execFile);
const eventStream = 'application/vnd.amazon.eventstream';
// Keep the complete request within Bedrock's 25 MB InvokeModel limit, including image data URLs.
const requestLimit = 24_000_000;
const frameLimit = 16 * 1024 * 1024 + 128 * 1024 + 16;
const codec = new EventStreamCodec(bytes => Buffer.from(bytes).toString('utf8'), text => Buffer.from(text));

/** Bound each AWS frame before allocation. Smithy handles headers, both CRCs and payload extraction. */
async function* bedrockEvents(source) {
  const length = Buffer.alloc(4);
  let frame;
  let filled = 0;
  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!frame) {
        const copy = Math.min(length.length - filled, chunk.length - offset);
        length.set(chunk.subarray(offset, offset + copy), filled);
        filled += copy;
        offset += copy;
        if (filled !== length.length) continue;
        const size = length.readUInt32BE();
        if (size < 16 || size > frameLimit) throw new Error('Invalid Bedrock EventStream length');
        frame = Buffer.allocUnsafe(size);
        length.copy(frame);
      }
      const copy = Math.min(frame.length - filled, chunk.length - offset);
      frame.set(chunk.subarray(offset, offset + copy), filled);
      filled += copy;
      offset += copy;
      if (filled !== frame.length) continue;
      const { headers, body } = codec.decode(frame);
      frame = undefined;
      filled = 0;
      const type = headers[':event-type']?.value;
      if (headers[':message-type']?.value !== 'event' || type !== 'chunk') {
        const code = headers[':exception-type']?.value || headers[':error-code']?.value;
        if (/throttl|too.?many.?requests|service.?quota/i.test(String(code))) {
          throw new RequestError('Bedrock limited the Claude request rate', 429, 'rate_limit_exceeded');
        }
        throw new Error('Bedrock returned an EventStream exception');
      }
      const chunkBody = JSON.parse(Buffer.from(body).toString('utf8'));
      if (typeof chunkBody.bytes !== 'string') throw new Error('Bedrock event is missing bytes');
      yield JSON.parse(Buffer.from(chunkBody.bytes, 'base64').toString('utf8'));
    }
  }
  if (filled) throw new Error('Truncated Bedrock EventStream frame');
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') || req.headers['content-encoding']) {
    throw new RequestError('Expected an uncompressed JSON request');
  }
  const parts = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > requestLimit) throw new RequestError('Claude request is too large', 413);
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts, length)); }
  catch { throw new RequestError('Expected a JSON request'); }
}

async function authorize(header, tokenHelper, agentConfig, signal) {
  const bearer = /^Bearer ([^\s]{1,4096})$/i.exec(header ?? '')?.[1];
  if (!bearer) throw new RequestError('The local Claude adapter needs box authentication', 401, 'invalid_box_token');
  let expected;
  try {
    const { stdout } = await readHelper(tokenHelper, [agentConfig], { signal, timeout: 5000, maxBuffer: 8192 });
    expected = Buffer.from(stdout.trim());
  } catch {
    throw new RequestError('The box token helper could not authenticate the Claude request', 401, 'invalid_box_token');
  }
  const received = Buffer.from(bearer);
  if (!expected.length || received.length !== expected.length || !timingSafeEqual(expected, received)) {
    throw new RequestError('The local Claude adapter rejected box authentication', 401, 'invalid_box_token');
  }
  return `Bearer ${bearer}`;
}

function upstreamError(status, type = '') {
  if (status === 429 || /throttl|service.?quota/i.test(type)) {
    return new RequestError('Bedrock limited the Claude request rate', 429, 'rate_limit_exceeded');
  }
  if (status === 401) return new RequestError('The Claude gateway refused the box credential', 401, 'invalid_box_token');
  if (status === 403) return new RequestError('The Claude gateway refused the box or model', 403, 'gateway_refused');
  if (status === 400 || status === 413) return new RequestError('The Claude gateway rejected the request', status);
  return new RequestError('The Claude gateway could not complete the request', 502, 'bedrock_error');
}

/** One listener per Codex app-server. The only upstream is the existing native Claude gateway route. */
async function startClaudeResponses({ gateway, model, tokenHelper, agentConfig, pdfConfig }) {
  const origin = claudeProxyOrigin(gateway);
  if (!origin || !isClaudeCodexProfile(model)) throw new Error('Invalid Claude gateway or profile');
  const invoke = `${origin}/model/${encodeURIComponent(model)}/invoke-with-response-stream`;
  const route = `/${randomBytes(24).toString('hex')}`;
  const active = new Set();
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    active.add(controller);
    res.once('close', () => controller.abort());
    try {
      if (req.method !== 'POST' || req.url !== `${route}/responses`) {
        throw new RequestError('Only streamed Responses are supported', 404, 'unsupported_endpoint');
      }
      const { signal } = controller;
      const authorization = await authorize(req.headers.authorization, tokenHelper, agentConfig, signal);
      const { messagesRequest, identities } = toBedrockMessages(await readJson(req), model, pdfConfig);
      const body = JSON.stringify(messagesRequest);
      if (Buffer.byteLength(body) > requestLimit) throw new RequestError('Claude request is too large', 413);
      const upstream = await fetch(invoke, {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization, 'content-type': 'application/json', accept: eventStream, 'x-amzn-bedrock-accept': 'application/json' },
        body,
      });
      if (!upstream.ok) {
        const problem = upstreamError(upstream.status, upstream.headers.get('x-amzn-errortype') ?? '');
        const retry = upstream.headers.get('retry-after');
        if (problem.status === 429 && /^[0-9]{1,8}$/.test(retry ?? '')) res.setHeader('retry-after', retry);
        await upstream.body?.cancel();
        throw problem;
      }
      if (!upstream.body || !upstream.headers.get('content-type')?.startsWith(eventStream)) {
        await upstream.body?.cancel();
        throw upstreamError(502);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      for await (const event of responsesEvents(model, bedrockEvents(upstream.body), identities)) {
        if (signal.aborted) return;
        if (!res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) await once(res, 'drain', { signal });
      }
      res.end();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (res.headersSent) { res.destroy(); return; }
      const problem = error instanceof RequestError ? error : upstreamError(502);
      const types = { 401: 'authentication_error', 403: 'permission_error', 429: 'rate_limit_error', 502: 'server_error' };
      res.writeHead(problem.status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: { type: types[problem.status] || 'invalid_request_error', code: problem.code, message: problem.message } }));
    } finally {
      controller.abort();
      active.delete(controller);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let closing = false;
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}${route}`,
    close() {
      if (closing) return;
      closing = true;
      server.close();
      for (const controller of active) controller.abort();
      server.closeAllConnections();
    },
  };
}

module.exports = { bedrockEvents, startClaudeResponses };
