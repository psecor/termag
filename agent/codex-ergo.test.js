'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { startErgoResponses, ergoGateway, ergoRequest, ergoEvents, forwardStopSignals } = require('./codex-ergo');
const { CODEX_ERGO_PROFILE } = require('./chat-engines');
const { sseData } = require('./responses-sse');

const functionTool = {
  type: 'function', name: 'lookup', description: 'Read a fixture entry',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
};
const request = {
  model: CODEX_ERGO_PROFILE, store: false, stream: true, input: [],
  tools: [{ type: 'namespace', name: 'mcp__acme', tools: [functionTool] }],
};

test('Ergo gives each namespace a distinct function and keeps historical aliases stable', () => {
  const second = { ...request.tools[0], name: 'mcp__other' };
  const firstCall = { type: 'function_call', name: 'lookup', namespace: 'mcp__acme', call_id: 'call_1', arguments: '{"id":"fixture"}' };
  const output = { type: 'function_call_output', call_id: 'call_1', output: 'found' };
  const { payload, names } = ergoRequest({
    ...request, input: [firstCall, output], tools: [...request.tools, second, { ...functionTool, name: 'exec_command' }],
    tool_choice: { type: 'function', name: 'lookup', namespace: 'mcp__acme' },
  });
  const [acme, other, shell] = payload.tools;
  assert.match(acme.name, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(acme.name, other.name);
  assert.deepEqual(names.get(acme.name), { name: 'lookup', namespace: 'mcp__acme' });
  assert.deepEqual(acme.parameters, functionTool.parameters);
  assert.equal(shell.name, 'exec_command');
  assert.deepEqual(payload.tool_choice, { type: 'function', name: acme.name });
  assert.deepEqual(payload.input[0], { type: 'function_call', name: acme.name, call_id: firstCall.call_id, arguments: firstCall.arguments });
  assert.deepEqual(payload.input[1], output);
  const unlinked = ergoRequest({ ...request, input: [firstCall, output], tools: [second] });
  assert.deepEqual(unlinked.payload.input, payload.input);
  assert.equal(unlinked.names.has(acme.name), false);
  assert.throws(() => ergoRequest({ ...request, tools: [...request.tools, { ...functionTool, name: acme.name }] }), /Duplicate Ergo function name/);
});

const toolSearch = {
  type: 'tool_search', execution: 'client', description: 'Search deferred tools',
  parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
};

test('Ergo sends tool_search as a function and only the connector tools a search loaded', () => {
  const searchCall = { type: 'tool_search_call', id: 'ts_1', call_id: 'ts_1', execution: 'client', status: 'completed', arguments: { query: 'fixture', limit: 8 } };
  const loaded = { type: 'namespace', name: 'mcp__acme', tools: [{ ...functionTool, defer_loading: true }] };
  const searchOutput = { type: 'tool_search_output', call_id: 'ts_1', execution: 'client', status: 'completed', tools: [loaded] };
  const before = ergoRequest({ ...request, tools: [toolSearch] });
  assert.equal(before.search, true);
  assert.deepEqual(before.payload.tools, [{ type: 'function', name: 'tool_search', description: toolSearch.description, parameters: toolSearch.parameters, strict: false }]);

  const { payload, names } = ergoRequest({ ...request, tools: [toolSearch], input: [searchCall, searchOutput, searchOutput] });
  assert.equal(payload.tools.length, 2, 'a tool loaded twice is sent once');
  const [, lookup] = payload.tools;
  assert.deepEqual(names.get(lookup.name), { name: 'lookup', namespace: 'mcp__acme' });
  assert.equal('defer_loading' in lookup, false);
  assert.deepEqual(payload.input[0], { type: 'function_call', call_id: 'ts_1', name: 'tool_search', arguments: '{"query":"fixture","limit":8}' });
  assert.deepEqual(payload.input[1], { type: 'function_call_output', call_id: 'ts_1', output: `Loaded tools, now callable: ${lookup.name}` });
  assert.ok(payload.input.every(item => !item.type.startsWith('tool_search')));
  // Without tool_search in the request (compaction, removed connectors), loaded tools are not offered.
  for (const tools of [[], [functionTool]]) {
    const bare = ergoRequest({ ...request, tools, input: [searchCall, searchOutput] });
    assert.equal(bare.payload.tools.length, tools.length);
    assert.equal(bare.names.size, 0);
    // The translated result must not call tools callable that the request no longer sends.
    assert.equal(bare.payload.input[1].output, 'No matching tools.');
  }
  // The same tool sent eagerly and loaded by a search is one function.
  const both = ergoRequest({ ...request, tools: [toolSearch, loaded], input: [searchCall, searchOutput] });
  assert.equal(both.payload.tools.length, 2);
  assert.throws(() => ergoRequest({ ...request, tools: [{ ...functionTool, name: 'tool_search' }, toolSearch] }), /Duplicate Ergo function name/);
  assert.throws(() => ergoRequest({ ...request, tools: [toolSearch, { ...functionTool, name: 'tool_search' }] }), /Duplicate Ergo function name/);
});

test('Ergo returns a tool_search function call to Codex as its client tool_search_call', async () => {
  const call = { type: 'function_call', id: 'fc_9', call_id: 'call_9', name: 'tool_search', arguments: '{"query":"fixture"}' };
  const events = [
    { type: 'response.output_item.added', item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_9', delta: call.arguments },
    { type: 'response.function_call_arguments.done', item_id: 'fc_9', arguments: call.arguments },
    { type: 'response.output_item.done', item: call },
    { type: 'response.completed', response: { output: [call] } },
  ];
  const body = Readable.from(events.map(e => Buffer.from(`data: ${JSON.stringify(e)}\n\n`)));
  const frames = [];
  for await (const frame of ergoEvents(body, new Map(), true)) frames.push(JSON.parse(frame.slice(6)));
  const expected = { type: 'tool_search_call', id: 'fc_9', call_id: 'call_9', execution: 'client', status: 'completed', arguments: { query: 'fixture' } };
  assert.deepEqual(frames.map(f => f.type), ['response.output_item.added', 'response.output_item.done', 'response.completed']);
  assert.deepEqual(frames[0].item, { ...expected, arguments: {} });
  assert.deepEqual(frames[1].item, expected);
  assert.deepEqual(frames[2].response.output, [expected]);
  // Without tool search on the request, a function of that name is left as it is.
  const plain = [];
  for await (const frame of ergoEvents(Readable.from([Buffer.from(`data: ${JSON.stringify(events[3])}\n\n`)]), new Map())) plain.push(JSON.parse(frame.slice(6)));
  assert.deepEqual(plain[0].item, call);
});

test('Ergo forwards authenticated Responses, restores MCP calls in the stream and preserves usage', async t => {
  const calls = [];
  const usage = { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 } };
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    calls.push({ url: req.url, authorization: req.headers.authorization, data });
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: data.tools[0].name, arguments: '{"id":"demo"}' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.output_item.added', item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', delta: item.arguments, item_id: item.id },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { usage, output: [item] } },
    ]) {
      const line = `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`;
      res.write(line.slice(0, 21));
      res.write(line.slice(21));
    }
    res.end('data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  await once(upstream, 'listening');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ergo-responses-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenHelper = path.join(dir, 'helper');
  fs.writeFileSync(tokenHelper, '#!/bin/sh\nprintf "fixture-box-credential\\n"\n', { mode: 0o700 });
  const gateway = `http://127.0.0.1:${upstream.address().port}/openai/v1`;
  const adapter = await startErgoResponses({ gateway, tokenHelper, agentConfig: path.join(dir, 'agent.json') });
  t.after(() => adapter.close());
  const url = `${adapter.override.match(/base_url = "([^"]+)"/)[1]}/responses`;
  const [key] = Object.values(adapter.env);
  const send = (data, bearer = key) => fetch(url, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify(data),
  });
  for (const [body, bearer, status] of [
    [request, 'wrong', 401],
    [{ ...request, store: true }, key, 400],
    [{ ...request, model: 'another-profile' }, key, 400],
  ]) {
    const response = await send(body, bearer);
    assert.equal(response.status, status);
    await response.body.cancel();
  }
  assert.equal(calls.length, 0);
  const res = await send(request);
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, '/openai/v1/responses');
  assert.equal(calls[0].authorization, 'Bearer fixture-box-credential');
  assert.equal(calls[0].data.store, false);
  assert.notEqual(calls[0].data.tools[0].name, 'lookup');
  const frames = [];
  for await (const frame of sseData(res.body, 'fixture')) frames.push(frame === '[DONE]' ? frame : JSON.parse(frame));
  assert.equal(frames[0].item.namespace, 'mcp__acme');
  assert.equal(frames[1].delta, '{"id":"demo"}');
  assert.equal(frames[2].item.name, 'lookup');
  assert.deepEqual(frames[3].response.usage, usage);
  assert.deepEqual(frames[3].response.output, [frames[2].item]);
  assert.equal(frames[4], '[DONE]');
});

test('Ergo accepts a trailing-slash gateway as the same URL, and still refuses another path', () => {
  assert.equal(ergoGateway('https://ergo.example.test/openai/v1'), 'https://ergo.example.test/openai/v1');
  assert.equal(ergoGateway('https://ergo.example.test/openai/v1/'), 'https://ergo.example.test/openai/v1');
  assert.equal(ergoGateway('http://127.0.0.1:4100/openai/v1//'), 'http://127.0.0.1:4100/openai/v1');
  assert.equal(ergoGateway('https://ergo.example.test/openai/v1/chat'), null);
  assert.equal(ergoGateway('https://ergo.example.test/'), null);
  assert.equal(ergoGateway(undefined), null);
});

test('pane stop signals (SIGINT included) keep forwarding, never restoring default termination', () => {
  const proc = new EventEmitter();
  const killed = [];
  const child = { kill: signal => killed.push(signal) };
  forwardStopSignals(proc, child);
  proc.emit('SIGINT');
  assert.deepEqual(killed, ['SIGTERM'], 'SIGINT must not take Node\'s default exit action');
  // A second Ctrl-C must still be forwarded: with `once`, the listener count would
  // reach zero and Node would restore SIGINT's default (kill the adapter).
  proc.emit('SIGINT');
  assert.deepEqual(killed, ['SIGTERM', 'SIGTERM']);
  proc.emit('SIGTERM');
  proc.emit('SIGHUP');
  assert.equal(killed.length, 4);
  assert.equal(proc.listenerCount('SIGINT'), 1, 'the handler stays installed');
});
