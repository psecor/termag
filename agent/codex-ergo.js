'use strict';

const { execFile, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { CODEX_ERGO_PROFILE, CODEX_ERGO_PROVIDER } = require('./chat-engines');
const { sseData } = require('./responses-sse');

const readHelper = promisify(execFile);
const LOOPBACK_KEY = 'TERMAG_ERGO_CODEX_LOOPBACK_KEY';
const REQUEST_LIMIT = 24_000_000;

function ergoGateway(value) {
  // A trailing slash is the same URL, as codexGatewayArg, fireworksGateway and
  // claudeProxyOrigin already treat it (Cursor Bugbot, #2708).
  const base = typeof value === 'string' ? value.replace(/\/+$/, '') : '';
  return /^(?:https:\/\/[A-Za-z0-9.-]+(?::\d+)?|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)\/openai\/v1$/.test(base) ? base : null;
}

function flatName(name, namespace) {
  const stem = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 39);
  const hash = createHash('sha256').update(JSON.stringify([namespace, name])).digest('hex').slice(0, 24);
  return `${stem}_${hash}`;
}

const TOOL_SEARCH = 'tool_search';

function searchArguments(text) {
  try {
    const args = JSON.parse(text);
    return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  } catch { return {}; }
}

// Bedrock ignores namespaces for Ergo. Give it ordinary Responses functions, and give
// Codex back the original identities so its native MCP client dispatches the calls.
// Codex's client-side tool_search is a function here too, and the tools a search loaded
// (only in its tool_search_output) are sent as functions, so connectors stay deferred.
function ergoRequest(body) {
  if (body?.model !== CODEX_ERGO_PROFILE || body.store !== false || body.stream !== true || !Array.isArray(body.input)) {
    throw new Error('Ergo needs a streamed request for the selected profile with storage disabled');
  }
  const names = new Map();
  const toolNames = new Set();
  let search = false;
  function namespaced(tool, loaded) {
    if (typeof tool.name !== 'string' || !Array.isArray(tool.tools)) throw new Error('Invalid Ergo tool namespace');
    return tool.tools.flatMap(child => {
      if (child.type !== 'function' || typeof child.name !== 'string') throw new Error('Ergo namespaces require function tools');
      const name = flatName(child.name, tool.name);
      if (names.has(name)) {
        if (loaded) return [];
        throw new Error('Duplicate Ergo function name');
      }
      names.set(name, { name: child.name, namespace: tool.name });
      const { defer_loading: _deferred, ...rest } = child;
      const description = [tool.name, child.description].filter(Boolean).join('\n');
      return [{ ...rest, name, description }];
    });
  }
  const tools = (body.tools ?? []).flatMap(tool => {
    if (tool.type === 'tool_search') {
      if (toolNames.has(TOOL_SEARCH)) throw new Error('Duplicate Ergo function name');
      search = true;
      toolNames.add(TOOL_SEARCH);
      return [{ type: 'function', name: TOOL_SEARCH, description: tool.description, parameters: tool.parameters, strict: false }];
    }
    if (tool.type !== 'namespace') {
      if (tool.type === 'function') {
        if (tool.name === TOOL_SEARCH && toolNames.has(TOOL_SEARCH)) throw new Error('Duplicate Ergo function name');
        toolNames.add(tool.name);
      }
      return [tool];
    }
    return namespaced(tool, false);
  });
  // Only a request that offers tool_search can call what a search loaded: a tool-free
  // compaction or a chat whose connector was removed gets no earlier-loaded schemas.
  for (const item of search ? body.input : []) {
    if (item.type !== 'tool_search_output' || !Array.isArray(item.tools)) continue;
    for (const tool of item.tools) {
      if (tool.type === 'namespace') tools.push(...namespaced(tool, true));
      else if (tool.type === 'function' && typeof tool.name === 'string' && !toolNames.has(tool.name)) {
        toolNames.add(tool.name);
        const { defer_loading: _deferred, ...rest } = tool;
        tools.push(rest);
      }
    }
  }
  if ([...names.keys()].some(name => toolNames.has(name))) throw new Error('Duplicate Ergo function name');

  function flattenCall({ namespace, ...call }) {
    return { ...call, name: flatName(call.name, namespace) };
  }
  const offered = new Set(tools.map(tool => tool.name));
  function loadedNames(item) {
    return (item.tools ?? []).flatMap(tool => tool.type === 'namespace' && Array.isArray(tool.tools)
      ? tool.tools.map(child => flatName(child.name, tool.name))
      : [tool.name]).filter(name => typeof name === 'string' && offered.has(name));
  }
  // The identity is stable even if a connector from earlier history is now unlinked.
  const input = body.input.map(item => {
    if (item.type === 'function_call' && item.namespace) return flattenCall(item);
    if (item.type === 'tool_search_call') {
      return { type: 'function_call', call_id: item.call_id, name: TOOL_SEARCH, arguments: JSON.stringify(item.arguments ?? {}) };
    }
    if (item.type === 'tool_search_output') {
      const loaded = loadedNames(item);
      const output = loaded.length ? `Loaded tools, now callable: ${loaded.join(', ')}` : 'No matching tools.';
      return { type: 'function_call_output', call_id: item.call_id, output };
    }
    return item;
  });
  const choice = body.tool_choice;
  const toolChoice = choice?.type === 'function' && choice.namespace ? flattenCall(choice) : choice;
  return { payload: { ...body, input, tools, tool_choice: toolChoice }, names, search };
}

async function* ergoEvents(body, names, search = false) {
  const searchIds = new Set();
  function restore(item) {
    if (item?.type !== 'function_call') return item;
    if (search && item.name === TOOL_SEARCH) {
      if (item.id) searchIds.add(item.id);
      return {
        type: 'tool_search_call', id: item.id, call_id: item.call_id, execution: 'client',
        status: item.status ?? 'completed', arguments: searchArguments(item.arguments),
      };
    }
    const original = names.get(item.name);
    return original ? { ...item, ...original } : item;
  }
  for await (const data of sseData(body, 'Ergo')) {
    if (data === '[DONE]') {
      yield 'data: [DONE]\n\n';
      continue;
    }
    const event = JSON.parse(data);
    if (event.item) event.item = restore(event.item);
    // A tool_search_call carries its arguments whole; Codex has no deltas for one.
    if (/^response\.function_call_arguments\./.test(event.type) && searchIds.has(event.item_id)) continue;
    if (Array.isArray(event.response?.output)) event.response.output = event.response.output.map(restore);
    yield `data: ${JSON.stringify(event)}\n\n`;
  }
}

function refuse(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
}

async function startErgoResponses({ gateway, tokenHelper, agentConfig }) {
  const upstreamUrl = ergoGateway(gateway);
  if (!upstreamUrl || !path.isAbsolute(tokenHelper ?? '') || !path.isAbsolute(agentConfig ?? '')) {
    throw new Error('Ergo needs its managed Bedrock gateway and box token helper');
  }
  const route = `/${randomUUID()}`;
  const key = randomUUID();
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== `${route}/responses`) return refuse(res, 404, 'Unknown Ergo Responses path');
    if (req.headers.authorization !== `Bearer ${key}`) return refuse(res, 401, 'Unknown Ergo session');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > REQUEST_LIMIT) return refuse(res, 413, 'Ergo request is too large');
        chunks.push(chunk);
      }
      let request;
      try {
        request = ergoRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        return refuse(res, 400, error instanceof SyntaxError ? 'Invalid Ergo request JSON' : error.message);
      }
      const payload = JSON.stringify(request.payload);
      if (Buffer.byteLength(payload) > REQUEST_LIMIT) return refuse(res, 413, 'Ergo request is too large');
      let token;
      try {
        const { stdout } = await readHelper(tokenHelper, [agentConfig], { signal: abort.signal, timeout: 5000, maxBuffer: 8192 });
        token = stdout.trim();
      } catch { /* No current box credential. */ }
      if (abort.signal.aborted) return;
      if (!/^\S+$/.test(token ?? '')) return refuse(res, 503, 'Termag could not read this box’s agent token');
      const upstream = await fetch(`${upstreamUrl}/responses`, {
        method: 'POST', redirect: 'error', signal: abort.signal, body: payload,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      });
      if (upstream.ok && (!upstream.headers.get('content-type')?.includes('text/event-stream') || !upstream.body)) {
        await upstream.body?.cancel();
        return refuse(res, 502, 'Ergo gateway returned no response stream');
      }
      for (const header of ['content-type', 'retry-after', 'request-id', 'x-request-id', 'x-amzn-requestid']) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      res.writeHead(upstream.status, { 'cache-control': 'no-store' });
      res.flushHeaders();
      if (!upstream.body) res.end();
      else if (!upstream.ok || (!request.names.size && !request.search)) await pipeline(Readable.fromWeb(upstream.body), res);
      else await pipeline(Readable.from(ergoEvents(upstream.body, request.names, request.search)), res);
    } catch {
      if (abort.signal.aborted) return;
      if (res.headersSent) res.destroy();
      else refuse(res, 502, 'Termag could not reach the Ergo gateway');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}${route}`;
  return {
    override: `model_providers.${CODEX_ERGO_PROVIDER}={ name = "Amazon Ergo via Termag", wire_api = "responses", base_url = ${JSON.stringify(url)}, env_key = "${LOOPBACK_KEY}", capabilities = { remote_compaction = "unsupported" } }`,
    env: { [LOOPBACK_KEY]: key },
    close() { server.close(); server.closeAllConnections(); },
  };
}

// Forward the terminal's stop signals to the Codex child. SIGINT is the one a
// tmux pane's foreground group gets from Ctrl-C: without a handler Node's default
// action would exit this adapter at once, leaving Codex running and the shell
// prompt back. The handlers stay installed (`on`, not `once`): Node restores a
// signal's default action as soon as its listener count drops to zero, so a
// second Ctrl-C would kill the adapter (Cursor Bugbot, #2708).
function forwardStopSignals(proc, child) {
  const stop = () => child.kill('SIGTERM');
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) proc.on(signal, stop);
  return stop;
}

// Lab resumes the native UI in the terminal, where the app-server driver isn't running.
async function resumeInLab([gateway, tokenHelper, agentConfig, command, ...args]) {
  if (!path.isAbsolute(command ?? '')) throw new Error('Ergo resume needs a Codex command');
  const adapter = await startErgoResponses({ gateway, tokenHelper, agentConfig });
  try {
    const child = spawn(command, [...args, '-c', adapter.override], {
      stdio: 'inherit', env: { ...process.env, ...adapter.env },
    });
    forwardStopSignals(process, child);
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
  } finally { adapter.close(); }
}

module.exports = { startErgoResponses, ergoGateway, ergoRequest, ergoEvents, forwardStopSignals };

if (require.main === module) resumeInLab(process.argv.slice(2)).catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
