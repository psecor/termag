'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { startFireworksResponses } = require('./codex-fireworks');
const { chatRequest, responseEvents } = require('./codex-fireworks-wire');
const { createCodexNormalizer } = require('./codex-events');
const { codexChatPrepare, codexConfig, codexTurnArgs } = require('./chat-runner');

const model = 'accounts/fixture/routers/coding';
const endpoint = '/fireworks/inference/v1';
const authorization = 'Bearer synthetic-box-token';
const proxyAuth = { tokenHelper: '/bin/cat', agentConfig: path.join(__dirname, 'fixtures/codex/fireworks-box-token.txt') };
const binary = process.env.TERMAG_TEST_CODEX_BIN;
const usage = { prompt_tokens: 1200, completion_tokens: 60, total_tokens: 1260, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 12 } };

async function gateway(handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, auth: req.headers.authorization, headers: req.headers, body: JSON.parse(body) });
    if (req.method !== 'POST' || req.url !== `${endpoint}/chat/completions`) return res.writeHead(404).end();
    if (req.headers.authorization !== authorization) return res.writeHead(401).end();
    return handler(calls.at(-1).body, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    calls, base: `http://127.0.0.1:${server.address().port}${endpoint}`,
    close() { server.close(); server.closeAllConnections(); },
  };
}

const frame = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\r\n\r\n`;
const choice = (delta = {}, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });

test('Fireworks Codex config requires the managed Fireworks gateway and pins the explicit resource', () => {
  const args = { gateway: `https://gateway.example${endpoint}`, model, tokenHelper: '/bin/token', agentConfig: '/agent.json' };
  assert.match(codexConfig(args), /model_provider = "fireworks"/);
  assert.match(codexConfig({ ...args, context: 64_000 }), /model_context_window = 64000/);
  assert.ok(codexConfig(args).includes(`model = "${model}"`));
  assert.throws(() => codexConfig({ ...args, gateway: 'https://gateway.example/openai/v1' }), /matching gateway/);
  assert.throws(() => codexConfig({ ...args, model: 'us.openai.gpt-6.2-sol' }), /matching gateway/);
});

test('Fireworks routes only pinned, supported requests to the unchanged gateway and preserves HTTP quota errors', async () => {
  const upstream = await gateway((_body, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' });
    res.end('{"error":{"message":"synthetic rate limit"}}');
  });
  const adapter = await startFireworksResponses({ gateway: upstream.base, model, effort: 'low', ...proxyAuth });
  try {
    const input = [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'fixture' }] }];
    const tools = [{ type: 'namespace', name: 'fixture', tools: [{ type: 'function', name: 'local_tool' }] }];
    const send = (body, suffix = '/responses', auth = `Bearer ${adapter.key}`) => fetch(`${adapter.url}${suffix}`, {
      method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify({ model, input, ...body }),
    });
    const unsupported = [
      { model: 'accounts/fixture/models/another' }, { previous_response_id: 'older' },
      { tools: [{ type: 'namespace', name: 'fixture', tools: [{ type: 'mcp' }] }] },
    ];
    for (const body of unsupported) assert.equal((await send(body)).status, 400);
    assert.equal((await send({}, '/responses/compact')).status, 404);
    assert.equal((await send({}, '/responses', authorization)).status, 401);
    assert.equal(upstream.calls.length, 0);
    const response = await send({ store: true, include: ['reasoning.encrypted_content'], client_metadata: {}, tools });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '2');
    assert.match(await response.text(), /synthetic rate limit/);
    const [call] = upstream.calls;
    assert.equal(call.path, `${endpoint}/chat/completions`);
    assert.equal(call.auth, authorization);
    assert.deepEqual(call.body, {
      model, messages: [{ role: 'system', content: 'fixture' }], stream: true, stream_options: { include_usage: true },
      tools: [{ type: 'function', function: { name: call.body.tools[0].function.name } }], reasoning_effort: 'low',
    });
  } finally {
    adapter.close();
    upstream.close();
  }
});

test('Fireworks pins a resumed thread to one replica and drops a value it cannot send', async () => {
  const upstream = await gateway((_body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame(choice({ content: 'ok' }, 'stop')) + frame('[DONE]'));
  });
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture' }] }];
  const send = async (adapter, body) => {
    const response = await fetch(`${adapter.url}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${adapter.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input, ...body }),
    });
    await response.text();
    return upstream.calls.at(-1).headers['x-session-affinity'];
  };
  const thread = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const resumed = await startFireworksResponses({ gateway: upstream.base, model, session: thread, ...proxyAuth });
  try {
    assert.equal(await send(resumed, {}), thread);
    // Codex's own prompt_cache_key names the same thread, so it wins when Codex sends one.
    assert.equal(await send(resumed, { prompt_cache_key: 'codex-thread' }), 'codex-thread');
    // A value that cannot be a header is dropped, and the thread id stands in for it.
    assert.equal(await send(resumed, { prompt_cache_key: 'bad\r\nvalue' }), thread);
  } finally {
    resumed.close();
  }
  // A brand-new thread has no prompt cache to keep yet, so it sends no affinity at all.
  const fresh = await startFireworksResponses({ gateway: upstream.base, model, ...proxyAuth });
  try {
    assert.equal(await send(fresh, {}), undefined);
  } finally {
    fresh.close();
    upstream.close();
  }
});

test('Fireworks reassembles fragmented SSE and reverses namespaced parallel tools with their original call IDs', async () => {
  const namespaced = [{ type: 'namespace', name: 'mcp__fixture', tools: [{ type: 'function', name: 'lookup' }] }];
  const { names, payload } = chatRequest({ model, input: [], tools: namespaced }, model);
  const name = payload.tools[0].function.name;
  const output = [
    { ...choice({ reasoning_content: '思考' }), model: 'glm-5p3-flash' }, choice({ tool_calls: [{ index: 0, id: 'one', function: { name, arguments: '{"a":' } }, { index: 1, id: 'two', function: { name, arguments: '{"b":' } }] }),
    choice({ tool_calls: [{ index: 1, function: { arguments: '2}' } }, { index: 0, function: { arguments: '1}' } }] }),
    choice({}, 'tool_calls'), { choices: [], usage }, '[DONE]',
  ];
  const bytes = Buffer.from(output.map(frame).join(''));
  async function* fragmented() { for (const byte of bytes) yield Uint8Array.of(byte); }
  const events = [];
  for await (const event of responseEvents(fragmented(), names)) events.push(JSON.parse(event.split('\n')[1].slice(6)));
  assert.deepEqual(events.filter(event => event.type === 'response.function_call_arguments.delta').map(event => event.delta), ['{"a":', '{"b":', '2}', '1}']);
  assert.deepEqual(events.filter(event => event.type === 'response.output_item.done' && event.item.type === 'function_call').map(({ item }) => [item.namespace, item.name, item.call_id, item.arguments]), [
    ['mcp__fixture', 'lookup', 'one', '{"a":1}'], ['mcp__fixture', 'lookup', 'two', '{"b":2}'],
  ]);
  assert.equal(events.find(event => event.type === 'response.reasoning_summary_text.delta').delta, '思考');
  assert.deepEqual(events.at(-1).response.usage, {
    input_tokens: 1200, output_tokens: 60, total_tokens: 1260, input_tokens_details: { cached_tokens: 800 }, output_tokens_details: { reasoning_tokens: 12 },
  });
  // The Responses API's completed response names the serving model. Codex through
  // 0.175 ignores this field (it reads the `openai-model` response header) and does
  // not export it on its span, so it informs clients but does not price Auto today.
  assert.equal(events.at(-1).response.model, 'glm-5p3-flash');
});

test('a Fireworks tool call with no arguments still commits, as `{}`, once its name is final', async () => {
  // A no-argument call arrives with no argument delta at all (or one empty string), not `{}`; waiting for a delta
  // to commit the item failed the whole turn as an incomplete call (review on #2366). It commits at end of stream,
  // so a name that passes through a shorter known tool (`read` -> `read_file`) is not mistaken for the shorter one
  // (Bugbot on #2366).
  const cases = [
    [[{ index: 0, id: 'call0', function: { name: 'lookup' } }], new Map([['lookup', { name: 'lookup' }]])],
    [[{ index: 0, id: 'call0', function: { name: 'lookup', arguments: '' } }], new Map([['lookup', { name: 'lookup' }]])],
    [
      [{ index: 0, id: 'call0', function: { name: 'read' } }, { index: 0, function: { name: '_file' } }],
      new Map([['read', { name: 'read' }], ['read_file', { name: 'read_file' }]]),
    ],
  ];
  for (const [parts, names] of cases) {
    const output = [...parts.map(part => choice({ tool_calls: [part] })), choice({}, 'tool_calls'), '[DONE]'];
    const events = [];
    for await (const event of responseEvents([Buffer.from(output.map(frame).join(''))], names)) {
      events.push(JSON.parse(event.split('\n')[1].slice(6)));
    }
    const added = events.filter(event => event.type === 'response.output_item.added' && event.item.type === 'function_call');
    const done = events.filter(event => event.type === 'response.output_item.done' && event.item.type === 'function_call');
    const name = parts.reduce((all, part) => all + part.function.name, '');
    assert.deepEqual(added.map(({ item }) => [item.call_id, item.name, item.arguments]), [['call0', name, '']]);
    assert.deepEqual(done.map(({ item }) => [item.call_id, item.name, item.arguments]), [['call0', name, '{}']]);
    assert.ok(events.indexOf(added.at(-1)) < events.indexOf(done.at(-1)), 'added before done');
    assert.equal(events.some(event => event.type === 'response.function_call_arguments.delta'), false);
    assert.equal(events.at(-1).type, 'response.completed');
  }
});

test('Fireworks items are announced and closed in output_index order when a no-argument call waits for the stream', async () => {
  // A call with arguments is announced the moment its first argument arrives; a no-argument call waits for the end.
  // Its output_index is assigned when it is announced, so a later item never publishes a lower index (Bugbot on #2366).
  const names = new Map([['lookup', { name: 'lookup' }]]);
  const output = [
    choice({ content: 'here' }),
    choice({ tool_calls: [
      { index: 0, id: 'none', function: { name: 'lookup' } },
      { index: 1, id: 'args', function: { name: 'lookup', arguments: '{"q":' } },
    ] }),
    choice({ tool_calls: [{ index: 1, function: { arguments: '1}' } }] }),
    choice({}, 'tool_calls'), '[DONE]',
  ];
  const events = [];
  for await (const event of responseEvents([Buffer.from(output.map(frame).join(''))], names)) events.push(JSON.parse(event.split('\n')[1].slice(6)));
  // The Responses stream's sequence numbers increase in the order events are sent, even when closes are reordered.
  const sequence = events.map(event => event.sequence_number);
  assert.deepEqual(sequence, [...sequence].sort((a, b) => a - b));
  assert.equal(new Set(sequence).size, sequence.length);
  const indexes = type => events.filter(event => event.type === type).map(event => event.output_index ?? event.item?.index).filter(index => index != null);
  for (const type of ['response.output_item.added', 'response.output_item.done', 'response.function_call_arguments.done']) {
    const seen = indexes(type);
    assert.deepEqual(seen, [...seen].sort((a, b) => a - b), type);
  }
  const done = events.filter(event => event.type === 'response.output_item.done' && event.item.type === 'function_call');
  assert.deepEqual(done.map(({ item }) => [item.call_id, item.arguments]), [['args', '{"q":1}'], ['none', '{}']]);
});

test('a truncated Fireworks stream never commits a pending tool call', async () => {
  const names = new Map([['run', { name: 'run' }]]);
  const tool = frame(choice({ tool_calls: [{ index: 0, id: 'pending', function: { name: 'run', arguments: '{}' } }] }));
  for (const [suffix, terminal] of [['', 'response.failed'], [frame(choice({}, 'length')) + frame('[DONE]'), 'response.incomplete']]) {
    const events = [];
    for await (const event of responseEvents([Buffer.from(tool + suffix)], names)) events.push(JSON.parse(event.split('\n')[1].slice(6)));
    assert.ok(events.some(event => event.type === 'response.function_call_arguments.delta'));
    assert.equal(events.some(event => event.type === 'response.output_item.done'), false);
    assert.equal(events.at(-1).type, terminal);
  }
});

test('Fireworks accepts a complete final DONE line without a trailing blank line', async () => {
  const complete = frame(choice({ content: 'Answer' }, 'stop'));
  for (const suffix of ['data: [DONE]', 'data: [DONE]\r\n', 'data: [DON']) {
    const events = [];
    for await (const event of responseEvents([Buffer.from(complete + suffix)], new Map())) {
      events.push(JSON.parse(event.split('\n')[1].slice(6)));
    }
    assert.equal(events.at(-1).type, suffix.includes('[DONE]') ? 'response.completed' : 'response.failed');
  }
});

test('closing a Fireworks adapter aborts two in-flight gateway requests', async () => {
  const detached = [];
  const upstream = await gateway((_body, res) => {
    detached.push(once(res, 'close'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
  });
  const adapter = await startFireworksResponses({ gateway: upstream.base, model, ...proxyAuth });
  try {
    await Promise.all([1, 2].map(() => fetch(`${adapter.url}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${adapter.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, input: [] }),
    })));
    assert.equal(detached.length, 2);
    adapter.close();
    await Promise.all(detached);
  } finally {
    adapter.close();
    upstream.close();
  }
});

test('real Codex streams a tool loop, usage, upstream errors and Fireworks history on the existing gateway', { skip: !binary, timeout: 45_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'termag-fireworks-codex-'));
  const checkout = path.join(root, 'checkout');
  const tokenHelper = path.join(root, 'token-helper');
  const agentConfig = path.join(root, 'agent.json');
  const upstream = await gateway((body, res) => {
    const lastUser = body.messages.findLastIndex(message => message.role === 'user');
    const latest = JSON.stringify(body.messages[lastUser]);
    const afterTool = body.messages.slice(lastUser + 1).some(message => message.role === 'tool');
    let deltas;
    if (!body.tools?.length) deltas = [choice({ content: 'Firefly conversation summary.' }), choice({}, 'stop')];
    else if (latest.includes('Trigger synthetic stream failure')) deltas = [{ error: { code: 'invalid_request_error', message: 'Synthetic Fireworks stream failure' } }];
    else if (afterTool) deltas = [choice({ content: 'Fireworks ' }), choice({ content: 'fixture completed.' }), choice({}, 'stop')];
    else {
      const args = JSON.stringify({ cmd: 'printf fireworks-tool-sentinel', workdir: checkout });
      deltas = [choice({ reasoning_content: 'Find the sentinel.' }),
        choice({ tool_calls: [{ index: 0, id: `call_${lastUser}`, type: 'function', function: { name: 'exec_command', arguments: args.slice(0, 15) } }] }),
        choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(15) } }] }), choice({}, 'tool_calls')];
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const timer = setInterval(() => {
      if (deltas.length) res.write(frame(deltas.shift()));
      else { clearInterval(timer); res.end(frame({ choices: [], usage }) + frame('[DONE]')); }
    }, 5);
    res.once('close', () => clearInterval(timer));
  });
  try {
    await fs.mkdir(checkout);
    await fs.writeFile(tokenHelper, '#!/bin/sh\nprintf "%s\\n" synthetic-box-token\n', { mode: 0o700 });
    await fs.writeFile(agentConfig, '{}');
    const dirs = await codexChatPrepare({ root, chatKey: 'chat', codex: binary, gateway: upstream.base, model, tokenHelper, agentConfig, subagents: false, questions: false });

    async function turn(text, sessionId = null, { expectError = false, compact = false } = {}) {
      const args = codexTurnArgs(sessionId, 'bypassPermissions', { codex: binary, ...dirs, checkout, model });
      if (compact) args.push('--operation', 'compact');
      const child = spawn(process.execPath, args, { cwd: checkout, env: { PATH: process.env.PATH, HOME: root }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 18_000 });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', part => { stdout += part; });
      child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
      child.stdin.end(text);
      const [exit] = await once(child, 'close');
      assert.ok(stdout.trim(), stderr);
      const events = stdout.trim().split('\n').map(line => JSON.parse(line));
      if (expectError) {
        assert.notEqual(exit, 0, stderr + stdout);
        assert.match(events.find(event => event.termag === 'result').error, /Synthetic Fireworks stream failure/);
      } else if (compact) {
        assert.equal(exit, 0, stderr + stdout);
        assert.ok(events.some(event => event.method === 'item/completed' && event.params.item.type === 'contextCompaction'), stdout);
      } else {
        assert.equal(exit, 0, stderr + stdout);
        assert.ok(events.some(event => event.method === 'item/agentMessage/delta' && event.params.delta.includes('Fireworks')), stdout);
        const normalizer = createCodexNormalizer();
        const billed = events.flatMap(event => normalizer.push(JSON.stringify(event))).find(event => event.type === 'result');
        assert.equal(billed.backend, 'fireworks');
        assert.equal(billed.model, model);
        assert.equal(billed.usage.output_tokens, 120);
        assert.equal(billed.usage.cache_read_input_tokens, 1600);
      }
      return events.find(event => event.termag === 'ready');
    }

    const first = await turn('Remember the firefly.');
    assert.equal(first.loaded, false);
    assert.equal(first.model, model);
    const second = await turn('What did I ask you to remember?', first.sessionId);
    assert.equal(second.loaded, true);
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(upstream.calls.length, 4);
    for (const call of upstream.calls) {
      assert.equal(call.path, `${endpoint}/chat/completions`);
      assert.equal(call.auth, authorization);
      assert.equal(call.body.model, model);
      assert.deepEqual(call.body.stream_options, { include_usage: true });
      for (const key of ['input', 'store', 'previous_response_id', 'include', 'client_metadata', 'reasoning_effort']) assert.equal(call.body[key], undefined);
    }
    const [, afterTool, resumed] = upstream.calls.map(call => call.body);
    const tool = afterTool.messages.find(message => message.role === 'tool');
    assert.match(tool.content, /fireworks-tool-sentinel/);
    const assistant = afterTool.messages.find(message => message.tool_calls?.some(call => call.id === tool.tool_call_id));
    assert.equal(assistant.reasoning_content, 'Find the sentinel.');
    assert.match(JSON.stringify(resumed.messages), /Remember the firefly/);
    assert.match(JSON.stringify(resumed.messages), /Fireworks fixture completed/);
    await turn('Trigger synthetic stream failure', second.sessionId, { expectError: true });
    const beforeCompact = upstream.calls.length;
    await turn('', second.sessionId, { compact: true });
    assert.equal(upstream.calls.length, beforeCompact + 1);
    assert.equal(upstream.calls.at(-1).body.tools, undefined);
    assert.equal(upstream.calls.at(-1).path, `${endpoint}/chat/completions`);
    await turn('After compaction', second.sessionId);
    assert.match(JSON.stringify(upstream.calls.at(-1).body.messages), /Firefly conversation summary/);
  } finally {
    upstream.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
