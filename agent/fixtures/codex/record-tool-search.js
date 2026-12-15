#!/usr/bin/env node
'use strict';
// Records what the real Codex sends of a big MCP connector, with and without the catalog codexToolSearch writes
// (chat-runner.js), into <version>/tool-search.json, which chat-runner-codex.test.js checks.
//   node record-tool-search.js [codex]     (default: `codex` on PATH; needs no login)
// A scratch CODEX_HOME gets codexConfig with one MCP server, fake-mcp.js serving TOOLS tools, and the model at
// fake-responses.js standing in for the termag gateway. Run twice: `eager` with the config as it is, `deferred` after
// codexToolSearch (so its own `codex debug models` call and catalog are what's recorded). For each, the first
// request's tools: the namespaces and how many tools each sends, whether `tool_search` is offered, and the bytes.
// The deferred run's scripted model then calls tool_search, then the tool it found, and the recording keeps what the
// search loaded, the MCP server's tools/call and the item Codex reported, so a deferred tool is shown to still run.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { codexConfig, codexToolSearch } = require('../../chat-runner');

const TOOLS = 200;
const MODEL = 'us.openai.gpt-6.2-astra';
const codex = process.argv[2] || 'codex';
const version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim().replace(/^codex-cli\s+/, '');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tool-search-'));

function child(script, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(__dirname, script), ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    c.stdout.once('data', (d) => {
      const port = Number(/listening on (\d+)/.exec(String(d))?.[1]);
      if (port) resolve({ port, stop: () => c.kill() }); else reject(new Error(`${script} said ${d}`));
    });
  });
}

async function turn({ home, cwd }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CODEX_') && !k.startsWith('OPENAI_') && k !== 'AWS_BEARER_TOKEN_BEDROCK'));
  Object.assign(env, { HOME: path.join(scratch, 'box-user'), CODEX_HOME: home, AWS_REGION: 'us-east-2' });
  const c = spawn(codex, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  let id = 0;
  const waits = new Map();
  const notes = [];
  c.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.id != null && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } else if (m.id != null && m.method) c.stdin.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: 'no' } })}\n`);
      else notes.push(m);
    }
  });
  const call = (method, params) => new Promise((resolve) => { const n = ++id; waits.set(n, resolve); c.stdin.write(`${JSON.stringify({ id: n, method, params })}\n`); });
  await call('initialize', { clientInfo: { name: 'termag-record', version: '1' }, capabilities: { experimentalApi: true } });
  c.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
  const thread = (await call('thread/start', { cwd, sandbox: 'danger-full-access', approvalPolicy: 'never' })).result;
  const done = new Promise((resolve, reject) => {
    const timers = [setInterval(() => {
      if (!notes.some(n => n.method === 'turn/completed')) return;
      timers.forEach(clearTimeout);
      resolve();
    }, 50), setTimeout(() => { timers.forEach(clearTimeout); reject(new Error('turn/completed never came')); }, 120000)];
  });
  // Only awaited once turn/start answers; a turn that never starts would otherwise reject
  // unhandled and exit before the child is killed.
  done.catch(() => {});
  try {
    const start = await call('turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: 'How many ABC-123 widgets are there?', text_elements: [] }] });
    if (start.error) throw new Error(`turn/start: ${start.error.message}`);
    await done;
  } finally { c.kill(); }
  return notes;
}

function firstRequest(body) {
  const tools = body.tools || [];
  return {
    namespaces: tools.filter(t => t.type === 'namespace').map(t => `${t.name}[${(t.tools || []).length}]`),
    toolSearch: tools.some(t => t.type === 'tool_search'),
    toolsBytes: JSON.stringify(tools).length,
    bodyBytes: JSON.stringify(body).length,
  };
}

async function run(name, deferred) {
  const home = path.join(scratch, `home-${name}`);
  const cwd = path.join(scratch, 'checkout');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const requests = path.join(scratch, `requests-${name}.jsonl`);
  const mcpLog = path.join(scratch, `mcp-${name}.jsonl`);
  const scenario = path.join(scratch, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ delayMs: 1, replies: deferred
    ? [[{ search: { query: 'widget inventory', limit: 8 } }], [{ call: { name: 'lookup_widget_inventory', namespace: 'mcp__probe', arguments: { param_0: 'ABC-123' } } }], [{ text: '42' }]]
    : [[{ text: 'ok' }]] }));
  const model = await child('fake-responses.js', ['0', scenario, requests, '--bodies']);
  const mcp = await child('fake-mcp.js', ['0', String(TOOLS), mcpLog]);
  const helper = path.join(scratch, 'termag-claude-token');
  const headers = path.join(scratch, 'termag-mcp-headers');
  const agentConfig = path.join(scratch, 'agent.config.json');
  fs.writeFileSync(helper, '#!/bin/sh\necho tmag_record_box_token\n', { mode: 0o755 });
  fs.writeFileSync(headers, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
  fs.writeFileSync(agentConfig, '{}');
  const config = codexConfig({ gateway: `http://127.0.0.1:${model.port}/openai/v1`, model: MODEL, tokenHelper: helper, agentConfig,
    mcpServers: { probe: { url: `http://127.0.0.1:${mcp.port}/mcp`, headersHelper: headers } } });
  fs.writeFileSync(path.join(home, 'config.toml'), config);
  const catalog = deferred ? await codexToolSearch({ codex, home, model: MODEL, config }) : false;
  let notes;
  try { notes = await turn({ home, cwd }); } finally { model.stop(); mcp.stop(); }
  const bodies = fs.readFileSync(requests, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    .filter(r => r.url.endsWith('/responses') && r.body).map(r => JSON.parse(r.body));
  const out = { catalogWritten: catalog, first: firstRequest(bodies[0]) };
  if (deferred) {
    const outputs = bodies.flatMap(b => b.input || []).filter(i => i.type === 'tool_search_output');
    const loaded = [...new Set(outputs.flatMap(o => (o.tools || []).flatMap(t => (t.tools || [t]).map(x => x.name))))].sort();
    const mcpCalls = fs.readFileSync(mcpLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(m => m.method === 'tools/call').map(({ name: n, args }) => ({ name: n, args }));
    const item = notes.filter(n => n.method === 'item/completed' && n.params.item.type === 'mcpToolCall').map(n => `${n.params.item.type} ${n.params.item.status}`)[0] || null;
    out.call = { searched: outputs.length > 0, loaded, mcpCalls, item };
  }
  return out;
}

async function main() {
  const eager = await run('eager', false);
  const deferred = await run('deferred', true);
  if (!deferred.catalogWritten) throw new Error('codexToolSearch wrote no catalog: `codex debug models` gave none with the turn\'s model');
  const file = path.join(__dirname, version, 'tool-search.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ codexVersion: version, model: MODEL, tools: TOOLS, firstRequest: { eager: eager.first, deferred: deferred.first }, deferredCall: deferred.call }, null, 2)}\n`);
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Codex may still be writing; it's a scratch folder */ }
  process.stdout.write(`${file}\n`);
}

main().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exit(1); });
