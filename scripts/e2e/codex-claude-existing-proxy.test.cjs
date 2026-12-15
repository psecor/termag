// Loopback only. Run `cd backend && npm run build` before using real Codex 0.170.0.
'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { EventStreamCodec } = require('../../agent/node_modules/@smithy/core/event-streams');
const { startClaudeResponses } = require('../../agent/claude-responses/adapter');
const { decideClaudeRequest } = require('../../backend/dist/services/claudeAuthz');
const { codexChatPrepare, codexTurnArgs } = require('../../agent/chat-runner');
const { codexChatLabel } = require('../../agent/codex-chat-label');
const { TITLE_SYSTEM_PROMPT } = require('../../agent/session-title');
const { HEADING_SYSTEM_PROMPT } = require('../../agent/tool-group-headings');

const profile = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const nativePath = `/model/${encodeURIComponent(profile)}/invoke-with-response-stream`;
const token = 'synthetic-box-token';
const codec = new EventStreamCodec(bytes => Buffer.from(bytes).toString('utf8'), text => Buffer.from(text));

async function listen(t, listener) {
  const server = http.createServer(listener).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function chunk(event) {
  return codec.encode({ headers: Object.fromEntries(Object.entries({
    ':message-type': 'event', ':event-type': 'chunk', ':content-type': 'application/json',
  }).map(([name, value]) => [name, { type: 'string', value }])),
  body: Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') })),
  });
}

async function turn({ work, dirs, codex, text, thread, instructionsFile, liveDir }) {
  const argv = codexTurnArgs(thread, 'bypassPermissions', { codex, checkout: work, model: profile, ...dirs, instructionsFile });
  if (liveDir) argv.push('--live-dir', liveDir);
  const child = spawn(process.execPath, argv, { cwd: work, detached: true, env: { PATH: process.env.PATH, HOME: work } });
  const timeout = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 30_000);
  const stdout = [];
  const stderr = [];
  try {
    child.stdout.on('data', part => stdout.push(part));
    child.stderr.on('data', part => stderr.push(part));
    child.stdin.end(text);
    const [status] = await once(child, 'close');
    const events = Buffer.concat(stdout).toString().trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(status, 0, `${Buffer.concat(stderr)}\n${JSON.stringify(events.filter(event => event.termag === 'result'))}`);
    return events;
  } finally { clearTimeout(timeout); }
}

function visualPdf(text) {
  const content = `0 0 1 rg 10 10 30 20 re f\nBT /F1 12 Tf 10 60 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let bytes = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = bytes.length;
    bytes += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = bytes.length;
  return Buffer.from(`${bytes}xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

for (const withPdf of [false, true]) test(withPdf
  ? 'real Codex sends native visual PDFs on first send, steer and resume through the existing proxy'
  : 'real Codex tool execution and resume via the existing native Claude proxy contract', async t => {
  const originalPdf = visualPdf('first document');
  const steeredPdf = visualPdf('steered document');
  let firstRequest;
  const waitingForFirst = new Promise(resolve => { firstRequest = resolve; });
  const invocations = [];
  let enabled = true;
  let now = 0;
  let mode = 'stream';
  let upstreamClosed;
  const errors = [];
  const gateway = await listen(t, async (req, res) => {
    try {
      const decision = await decideClaudeRequest({ path: req.url, authorization: req.headers.authorization }, {
        configured: true, boxForToken: async value => value === token ? { userId: 'demo', instanceId: 'demo-box', managed: true } : null,
        gatewayEnabled: async () => enabled, codexEnabled: async () => false, codexAstraEnabled: async () => false, now: () => now,
      });
      if (!decision.allow) { res.writeHead(decision.status).end(JSON.stringify({ message: decision.message })); return; }
      assert.equal(req.url, nativePath);
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      assert.equal(req.headers['x-amzn-bedrock-accept'], 'application/json');
      assert.equal(req.headers.accept, 'application/vnd.amazon.eventstream');
      assert.ok(!Object.keys(req.headers).some(header => header.startsWith('x-termag-')));
      const parts = [];
      for await (const data of req) parts.push(data);
      const body = JSON.parse(Buffer.concat(parts));
      assert.equal(body.anthropic_version, 'bedrock-2023-05-31');
      assert.ok(body.max_tokens > 0);
      assert.ok(!('model' in body) && !('store' in body));
      invocations.push(body);
      if (mode === 'quota') { res.writeHead(429, { 'retry-after': '7' }).end(); return; }
      if (mode === 'redirect') { res.writeHead(307, { location: `${gateway}/unexpected` }).end(); return; }
      res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
      const send = event => {
        const data = chunk(event);
        res.write(data.subarray(0, 3));
        res.write(data.subarray(3));
      };
      send({ type: 'message_start', message: { role: 'assistant', usage: {
        input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 3, cache_creation_input_tokens: 2,
      } } });
      if (mode === 'hang') { res.once('close', () => upstreamClosed()); return; }
      if (mode === 'truncate') { res.end(Buffer.from([0, 0, 0])); return; }
      const n = invocations.length;
      if (n <= 3) assert.match(JSON.stringify(body.system), /ui-action/);
      if (withPdf && n <= 3) {
        const blocks = body.messages.flatMap(({ content }) => content);
        const documents = blocks.flatMap((block, index) => block.type === 'document' ? [[block.source.data, blocks[index + 1]?.text]] : []);
        assert.deepEqual(documents, [
          [originalPdf.toString('base64'), 'Run the synthetic tool.'],
          ...(n === 1 ? [] : [[steeredPdf.toString('base64'), 'Attach a second fixture.']]),
        ]);
        assert.doesNotMatch(JSON.stringify(body), /termag-pdf-v1/);
        if (n === 1) { firstRequest(); await new Promise(resolve => setTimeout(resolve, 600)); }
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Claude verified PDF history.' } });
      } else if (n === 1) {
        const tool = body.tools.find(({ name }) => ['exec_command', 'shell_command', 'shell'].includes(name));
        assert.ok(tool, 'Codex offered a real shell tool');
        const args = JSON.stringify(tool.name === 'exec_command'
          ? { cmd: 'printf claude-native-loopback' } : { command: 'printf claude-native-loopback' });
        send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_demo', name: tool.name, input: {} } });
        for (const partial_json of [args.slice(0, 19), args.slice(19)]) {
          send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } });
        }
      } else if (n <= 3) {
        assert.ok(body.messages.some(message => message.content.some(block => block.tool_use_id === 'toolu_demo' &&
          block.content.some(part => part.text?.includes('claude-native-loopback')))), 'actual tool result was replayed');
        if (n === 3) assert.ok(body.messages.at(-1).content.some(block => block.text?.includes('```ui-action')));
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        for (const text of ['Claude ', n === 2 ? 'saw the tool result.' : 'resumed the tool history.']) {
          send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
        }
      } else {
        assert.equal(body.tools, undefined);
        assert.equal(body.messages.length, 1);
        assert.equal(body.system[0].text, n === 4 ? TITLE_SYSTEM_PROMPT : HEADING_SYSTEM_PROMPT);
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: n === 4 ? 'Compare migration plans' : 'Inspect the migration plans' } });
      }
      send({ type: 'content_block_stop', index: 0 });
      send({ type: 'message_delta', delta: { stop_reason: n === 1 && !withPdf ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 4 } });
      send({ type: 'message_stop' });
      res.end();
    } catch (error) { errors.push(error); t.diagnostic(String(error)); res.destroy(); }
  });
  t.after(() => assert.deepEqual(errors, []));
  const work = await fs.mkdtemp(path.join(__dirname, '../../.git/codex-claude-test-'));
  t.after(() => fs.rm(work, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', work]);
  const agentConfig = path.join(work, 'agent.json');
  await fs.writeFile(agentConfig, JSON.stringify({ token }), { mode: 0o600 });
  const tokenHelper = path.resolve('deploy/termag-claude-token');
  const codex = execFileSync('which', [process.env.CODEX_BIN || 'codex'], { encoding: 'utf8' }).trim();
  const dirs = await codexChatPrepare({ root: work, chatKey: 'demo', codex, gateway, model: profile,
    tokenHelper, agentConfig, subagents: true, questions: false });
  const instructionsFile = path.join(work, 'genui.md');
  await fs.writeFile(instructionsFile, 'The person can respond with a structured ui-action.');
  assert.doesNotMatch(await fs.readFile(path.join(dirs.home, 'config.toml'), 'utf8'), /synthetic-box-token|auth = /);
  const directory = path.join(work, 'attachments');
  const liveDir = path.join(work, 'turn');
  const pdfConfigFile = path.join(work, 'pdf-config.json');
  const key = '1'.repeat(64);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  let steering;
  if (withPdf) {
    await fs.mkdir(directory);
    await fs.mkdir(path.join(liveDir, 'inbox'), { recursive: true });
    for (const bytes of [originalPdf, steeredPdf]) await fs.writeFile(path.join(directory, `${hash(bytes)}.pdf`), bytes);
    await fs.writeFile(pdfConfigFile, JSON.stringify({ directory, key, ids: [hash(originalPdf)] }));
    dirs.pdfConfigFile = pdfConfigFile;
    steering = waitingForFirst.then(() => fs.writeFile(path.join(liveDir, 'inbox', '000001.json'), JSON.stringify({ text: 'Attach a second fixture.', pdfIds: [hash(steeredPdf)] })));
  }
  const first = await turn({ work, dirs, codex, instructionsFile, text: 'Run the synthetic tool.', liveDir: withPdf && liveDir });
  if (withPdf) {
    await steering;
    assert.ok(first.some(event => event.termag === 'steered' && event.text === 'Attach a second fixture.'));
    assert.doesNotMatch(JSON.stringify(first), /termag-pdf-v1|JVBERi0/);
    await fs.writeFile(pdfConfigFile, JSON.stringify({ directory, key }));
  }
  const thread = first.find(event => event.termag === 'ready').sessionId;
  if (!withPdf) assert.match(JSON.stringify(first), /Claude saw the tool result\./);
  const second = await turn({ work, dirs, codex, instructionsFile, text: 'Now resume synthetic thread.\n```ui-action\n{"id":"fixture"}\n```', thread });
  assert.equal(second.find(event => event.termag === 'ready').sessionId, thread);
  if (withPdf) {
    assert.match(JSON.stringify(second), /Claude verified PDF history/);
    assert.equal(invocations.length, 3);
    const adapter = await startClaudeResponses({ gateway, model: profile, tokenHelper, agentConfig, pdfConfig: { directory, key } });
    t.after(() => adapter.close());
    const { pdfInput } = require('../../agent/codex-claude-pdf');
    const marked = pdfInput('Missing', [hash(originalPdf)], key);
    await fs.unlink(path.join(directory, `${hash(originalPdf)}.pdf`));
    const denied = await fetch(`${adapter.baseUrl}/responses`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: profile, stream: true, store: false, input: marked }),
    });
    assert.equal(denied.status, 400);
    assert.doesNotMatch(await denied.text(), /termag-pdf-v1|JVBERi0|attachments\//);
    assert.equal(invocations.length, 3);
    t.diagnostic('Verified original document bytes and order on first send, steer and same-thread resume; missing file refused locally.');
    return;
  }
  assert.match(JSON.stringify(second), /Claude resumed the tool history\./);
  assert.deepEqual(second.find(event => event.termag === 'result').usage, {
    totalTokens: 16, inputTokens: 12, cachedInputTokens: 3, cacheWriteInputTokens: 2, outputTokens: 4, reasoningOutputTokens: 0,
  });
  assert.equal(invocations.length, 3);

  const adapter = await startClaudeResponses({ gateway, model: profile, tokenHelper, agentConfig });
  t.after(() => adapter.close());
  const label = instructions => codexChatLabel({
    gateway: adapter.baseUrl, model: profile, input: 'Compare two migration plans.', instructions, token, timeoutMs: 5000,
  });
  assert.equal(await label(TITLE_SYSTEM_PROMPT), 'Compare migration plans');
  assert.equal(await label(HEADING_SYSTEM_PROMPT), 'Inspect the migration plans');
  const base = { model: profile, stream: true, store: false, input: 'synthetic' };
  const post = (body = base, authorization = `Bearer ${token}`, url = `${adapter.baseUrl}/responses`, signal) => fetch(url, {
    method: 'POST', headers: { authorization, 'content-type': 'application/json', 'x-termag-user': 'spoof' },
    body: JSON.stringify(body), signal,
  });
  for (const [body, auth, status, code, url] of [
    [base, 'Bearer wrong', 401, 'invalid_box_token'],
    [{ ...base, model: 'us.anthropic.claude-opus-5-5' }, undefined, 403, 'model_not_allowed'],
    [{ ...base, store: true }, undefined, 400, 'invalid_request'],
    [{ ...base, previous_response_id: 'resp_other' }, undefined, 400, 'invalid_request'],
    [base, undefined, 404, 'unsupported_endpoint', new URL('/another-responses', adapter.baseUrl)],
    [base, undefined, 404, 'unsupported_endpoint', `${adapter.baseUrl}/responses/compact`],
  ]) {
    const response = await post(body, auth, url);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
  enabled = false;
  now += 16_000; // The native gateway bounds revocation by its established cached-allow TTL.
  assert.equal((await (await post()).json()).error.code, 'gateway_refused');
  assert.equal(invocations.length, 5);
  enabled = true;
  mode = 'quota';
  const rate = await post();
  assert.equal(rate.status, 429);
  assert.equal(rate.headers.get('retry-after'), '7');
  assert.equal((await rate.json()).error.code, 'rate_limit_exceeded');
  mode = 'redirect';
  assert.equal((await post()).status, 502);
  mode = 'truncate';
  assert.match(await (await post()).text(), /response\.failed/);
  mode = 'hang';
  const requestAborted = new Promise(resolve => { upstreamClosed = resolve; });
  const client = new AbortController();
  await post(undefined, undefined, undefined, client.signal);
  client.abort();
  await requestAborted;
  const closed = new Promise(resolve => { upstreamClosed = resolve; });
  await post();
  adapter.close();
  await closed;
  await assert.rejects(post(), /fetch failed/);
  assert.equal(invocations.length, 10);
  t.diagnostic('Real Codex ran printf, returned its result, and replayed tool history after an app-server restart.');
  t.diagnostic(`Five native authorized calls for the main turn and labels to POST ${nativePath}, using the unchanged box bearer and AWS EventStream shape.`);
  t.diagnostic('Resumed usage was 12 input tokens (3 cache read, 2 cache write) and 4 output. No storage or separate Responses route.');
  t.diagnostic('Local route ownership, bearer and model checks, existing gateway credential denial, quota, redirect refusal, truncation, cancellation and shutdown passed.');
});
