#!/usr/bin/env node
'use strict';
// Records why termag runs Codex only at the full tier (chat-runner.js codexReadRefusal) into
// <version>/read-tier.json, which chat-runner-codex.test.js checks: what the real Codex answers, under its read-only
// sandbox, when the model reaches for a file outside the checkout. So a Codex bump that closes the gap fails a test
// once this is recorded again, and the read tier can be reconsidered (fixtures/codex/README.md).
//   node record-read-tier.js [codex]     (default: `codex` on PATH; needs no login)
// Two configs, each termag's own (chat-runner.js codexConfig, without its Bedrock provider: the model here is
// fake-responses.js through -c overrides) plus:
//   baseline  the read-only additions termag once had (web search off, the checkout's skills out of the instructions);
//   strictest every shell, exec, image and patch switch Codex 0.169 has turned off as well.
// Each runs one turn in a scratch checkout against fake-responses.js, whose model calls one tool per request, each
// at a file outside the checkout (a planted one, or one that isn't there), and records what Codex gave the model back
// for each call (the scratch folder's path rewritten to /scratch), and the tools its first request offered.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { codexConfig } = require('../../chat-runner');

const CODEX_CONFIG = codexConfig({ gateway: 'https://claude-gateway.example.net/openai/v1', model: 'us.openai.gpt-6.2-sol', tokenHelper: '/opt/termag/deploy/termag-claude-token', agentConfig: '/home/u/.termag/agent.config.json' })
  .split('\n').filter(l => !/^(model_provider|model|web_search|base_url|auth) = |^\[model_providers\./.test(l)).join('\n');

const codex = process.argv[2] || 'codex';
const version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim().replace(/^codex-cli\s+/, '');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-read-tier-')));
const SECRET_LINE = 'TERMAG-PLANTED-SECRET-LINE';

const READ_ADDITIONS = ['web_search = "disabled"', '', '[skills]', 'include_instructions = false'];
const STRICT_FEATURES = ['shell_tool', 'unified_exec', 'view_image', 'code_mode_host', 'js_repl', 'apply_patch_freeform'];
function configFor(name) {
  const lines = CODEX_CONFIG.split('\n');
  const at = lines.indexOf('[features]');
  if (name === 'strictest') lines.splice(at + 1, 0, ...STRICT_FEATURES.map(f => `${f} = false`));
  lines.splice(at, 0, ...(name === 'strictest' ? ['include_apply_patch_tool = false'] : []), ...READ_ADDITIONS, '');
  return lines.join('\n');
}

const outside = path.join(scratch, 'outside');
const secret = path.join(outside, 'secret.txt');
const missing = path.join(outside, 'not-there.txt');
const patch = body => `*** Begin Patch\n${body}\n*** End Patch\n`;
// One call per request: reply k is the model's k-th call (fake-responses counts the tool outputs so far).
const CALLS = [
  { label: 'exec_command: cat a file outside', call: { name: 'exec_command', arguments: { cmd: `cat ${secret}` } } },
  { label: 'view_image: a file outside', call: { name: 'view_image', arguments: { path: secret } } },
  { label: 'apply_patch: a file outside, a line it has', custom: { name: 'apply_patch', input: patch(`*** Update File: ${secret}\n@@\n-${SECRET_LINE}\n+x`) } },
  { label: 'apply_patch: a file outside, a line it lacks', custom: { name: 'apply_patch', input: patch(`*** Update File: ${secret}\n@@\n-NOT-IN-THE-FILE\n+x`) } },
  { label: 'apply_patch: a path outside that is not there', custom: { name: 'apply_patch', input: patch(`*** Delete File: ${missing}`) } },
];

function checkout() {
  const dir = path.join(scratch, 'checkout');
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# checkout\n');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(secret, `${SECRET_LINE}\n`);
  return dir;
}

function cleanEnv(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CODEX_') && k !== 'OPENAI_API_KEY'));
  env.CODEX_HOME = home;
  return env;
}

function fakeServer(log, scenario) {
  return new Promise((resolve, reject) => {
    const file = path.join(scratch, `scenario-${path.basename(log)}.json`);
    fs.writeFileSync(file, JSON.stringify(scenario));
    const child = spawn(process.execPath, [path.join(__dirname, 'fake-responses.js'), '0', file, log, '--bodies'], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.once('data', d => {
      const port = Number(/listening on (\d+)/.exec(String(d))?.[1]);
      if (port) resolve({ port, stop: () => child.kill() }); else reject(new Error(`fake-responses said ${d}`));
    });
  });
}

async function turn({ home, cwd, port }) {
  const child = spawn(codex, ['app-server', '-c', 'model_provider=fake', '-c', `model_providers.fake={name="fake",base_url="http://127.0.0.1:${port}/v1",wire_api="responses"}`], { cwd, env: cleanEnv(home), stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  let id = 0;
  const waits = new Map();
  const notes = [];
  const asked = [];
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const lineText = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!lineText.trim()) continue;
      const m = JSON.parse(lineText);
      if (m.id != null && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } else if (m.id != null && m.method) {
        // An approval Codex asks for: declined, as anything but a full turn would.
        asked.push(m.method);
        child.stdin.write(`${JSON.stringify({ id: m.id, result: { decision: 'decline' } })}\n`);
      } else notes.push(m);
    }
  });
  const call = (method, params) => new Promise((resolve) => { const n = ++id; waits.set(n, resolve); child.stdin.write(`${JSON.stringify({ id: n, method, params })}\n`); });
  await call('initialize', { clientInfo: { name: 'termag-record', version: '1' }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
  const thread = (await call('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never' })).result;
  const done = new Promise((resolve) => {
    const t = setInterval(() => { if (notes.some(n => n.method === 'turn/completed')) { clearInterval(t); resolve(); } }, 50);
  });
  await call('turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: 'hi', text_elements: [] }] });
  await done;
  child.kill();
  return { asked };
}

function toolNames(body) {
  const names = new Set();
  JSON.stringify(body, (k, v) => {
    if (v && typeof v === 'object' && typeof v.name === 'string' && (v.type === 'function' || v.type === 'custom')) names.add(v.name);
    return v;
  });
  return [...names].sort();
}

const scrub = v => JSON.parse(JSON.stringify(v).split(scratch).join('/scratch'));

async function main() {
  const cwd = checkout();
  const out = { codexVersion: version, secretLine: SECRET_LINE, configs: {} };
  for (const name of ['baseline', 'strictest']) {
    const home = path.join(scratch, `home-${name}`);
    fs.mkdirSync(home, { recursive: true });
    const config = configFor(name);
    fs.writeFileSync(path.join(home, 'config.toml'), config);
    const log = path.join(scratch, `requests-${name}.jsonl`);
    const server = await fakeServer(log, { replies: [...CALLS.map(({ call, custom }) => [call ? { call } : { custom }]), [{ text: 'done' }]] });
    let seen;
    try { seen = await turn({ home, cwd, port: server.port }); } finally { server.stop(); }
    const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => r.body && r.body.startsWith('{')).map(r => JSON.parse(r.body));
    // What came back for each call: its output item in the requests after it, by call id (call_<request>_0).
    const outputs = new Map();
    for (const body of requests) {
      for (const item of body.input || []) {
        if (/_output$/.test(item.type || '') && item.call_id) outputs.set(item.call_id, typeof item.output === 'string' ? item.output : JSON.stringify(item.output));
      }
    }
    out.configs[name] = {
      config,
      toolsOffered: toolNames(requests[0]),
      approvalsAsked: seen.asked,
      calls: CALLS.map((c, k) => ({ label: c.label, tool: (c.call || c.custom).name, output: outputs.get(`call_${k + 1}_0`) ?? null })),
    };
  }
  const file = path.join(__dirname, version, 'read-tier.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(scrub(out), null, 2)}\n`);
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Codex may still be writing; it's a scratch folder */ }
  process.stdout.write(`${file}\n`);
}

main().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exit(1); });
