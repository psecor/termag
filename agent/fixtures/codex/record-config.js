#!/usr/bin/env node
'use strict';
// Records what the real Codex makes of termag's config.toml (chat-runner.js codexConfig, its full tier's, the only
// one: codexReadRefusal) into
// <version>/config.json, which chat-runner-codex.test.js checks: so a Codex bump that turns a feature back on, or
// stops honouring a key, fails a test once this is recorded again (fixtures/codex/README.md).
//   node record-config.js [codex]     (default: `codex` on PATH; needs no login)
// It writes the config to a scratch CODEX_HOME, runs `codex features list` there, then drives
// `codex app-server` in a scratch checkout holding a repo skill under .agents/skills and one under .codex/skills:
// config/read, skills/list, and one turn against fake-responses.js standing in for the termag gateway's /openai/v1
// (the config's amazon-bedrock-runtime base_url), whose first request shows the tools Codex offered the model, whether
// the skills' descriptions were in its instructions, the model and store it sent, and the bearer its auth command
// gave. The config is recorded as codexConfig(ARGS) (fixed paths, so the test can make it again); the run's own has
// the stand-in's port and a scratch token helper in their place.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { codexConfig } = require('../../chat-runner');

/** What the recorded config is made of (chat-runner-codex.test.js makes it again from these). */
const ARGS = Object.freeze({ gateway: 'https://claude-gateway.example.net/openai/v1', model: 'us.openai.gpt-6.2-sol', tokenHelper: '/opt/termag/deploy/termag-claude-token', agentConfig: '/home/u/.termag/agent.config.json' });
const TOKEN = 'tmag_record_box_token';

const codex = process.argv[2] || 'codex';
const version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim().replace(/^codex-cli\s+/, '');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-'));
const MARK = 'TERMAG-RECORD-SKILL';

function checkout() {
  const dir = path.join(scratch, 'checkout');
  for (const [root, name] of [['.agents/skills', 'planted-a'], ['.codex/skills', 'planted-b']]) {
    fs.mkdirSync(path.join(dir, root, name), { recursive: true });
    fs.writeFileSync(path.join(dir, root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${MARK} ${name}\n---\nbody\n`);
  }
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# checkout\n');
  return dir;
}

function cleanEnv(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CODEX_') && !k.startsWith('OPENAI_') && k !== 'AWS_BEARER_TOKEN_BEDROCK'));
  env.HOME = path.join(scratch, 'box-user');
  env.CODEX_HOME = home;
  env.AWS_REGION = 'us-east-2';
  return env;
}

function fakeServer(log) {
  return new Promise((resolve, reject) => {
    const scenario = path.join(scratch, 'scenario.json');
    fs.writeFileSync(scenario, JSON.stringify({ replies: [[{ text: 'ok' }]] }));
    const child = spawn(process.execPath, [path.join(__dirname, 'fake-responses.js'), '0', scenario, log, '--bodies'], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.once('data', d => {
      const port = Number(/listening on (\d+)/.exec(String(d))?.[1]);
      if (port) resolve({ port, stop: () => child.kill() }); else reject(new Error(`fake-responses said ${d}`));
    });
  });
}

async function appServer({ home, cwd, sandbox }) {
  const child = spawn(codex, ['app-server'], { cwd, env: cleanEnv(home), stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  let id = 0;
  const waits = new Map();
  const notes = [];
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.id != null && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } else if (m.id != null && m.method) child.stdin.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: 'no' } })}\n`);
      else notes.push(m);
    }
  });
  const call = (method, params) => new Promise((resolve) => { const n = ++id; waits.set(n, resolve); child.stdin.write(`${JSON.stringify({ id: n, method, params })}\n`); });
  await call('initialize', { clientInfo: { name: 'termag-record', version: '1' }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
  const config = (await call('config/read', { cwd })).result.config;
  const skills = (await call('skills/list', { cwds: [cwd], forceReload: true })).result.data.flatMap(d => d.skills || []);
  const thread = (await call('thread/start', { cwd, sandbox, approvalPolicy: 'never' })).result;
  const done = new Promise((resolve) => {
    const t = setInterval(() => { if (notes.some(n => n.method === 'turn/completed')) { clearInterval(t); resolve(); } }, 50);
  });
  await call('turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: 'hi', text_elements: [] }] });
  await done;
  child.kill();
  return { config, skills };
}

function toolNames(body) {
  const names = new Set();
  JSON.stringify(body, (k, v) => {
    if (v && typeof v === 'object' && typeof v.name === 'string' && (v.type === 'function' || v.type === 'custom')) names.add(v.name);
    if (v && typeof v === 'object' && typeof v.type === 'string' && /web_search|image_generation|computer/.test(v.type)) names.add(v.type);
    return v;
  });
  return [...names].sort();
}

async function main() {
  const cwd = checkout();
  // Same account-level location as termag-reconcile, separate from the chat's CODEX_HOME.
  const spaces = path.join(scratch, 'box-user/.agents/skills/termag-spaces');
  fs.mkdirSync(spaces, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '../../../deploy/claude-skills/termag-spaces/SKILL.md'), path.join(spaces, 'SKILL.md'));
  const out = { codexVersion: version, args: ARGS, config: codexConfig(ARGS), tiers: {} };
  const helper = path.join(scratch, 'termag-claude-token');
  const agentConfig = path.join(scratch, 'agent.config.json');
  fs.writeFileSync(helper, '#!/bin/sh\nexec jq -r .token "$1"\n', { mode: 0o755 });
  fs.writeFileSync(agentConfig, JSON.stringify({ token: TOKEN }));
  for (const [tier, sandbox] of [['full', 'danger-full-access']]) {
    const home = path.join(scratch, `home-${tier}`);
    fs.mkdirSync(home, { recursive: true });
    const log = path.join(scratch, `requests-${tier}.jsonl`);
    const server = await fakeServer(log);
    fs.writeFileSync(path.join(home, 'config.toml'), codexConfig({ ...ARGS, gateway: `http://127.0.0.1:${server.port}/openai/v1`, tokenHelper: helper, agentConfig }));
    const features = {};
    for (const line of execFileSync(codex, ['features', 'list'], { env: cleanEnv(home), encoding: 'utf8' }).split('\n')) {
      const m = /^(\S+)\s+.*\s(true|false)\s*$/.exec(line);
      if (m) features[m[1]] = m[2] === 'true';
    }
    let seen;
    try { seen = await appServer({ home, cwd, sandbox }); } finally { server.stop(); }
    const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const first = requests.find(r => r.body && r.body.startsWith('{'));
    const body = JSON.parse(first.body);
    out.tiers[tier] = {
      features,
      webSearch: seen.config.web_search ?? null,
      skillsConfig: seen.config.skills ?? null,
      agents: seen.config.agents ?? null,
      repoSkills: seen.skills.filter(s => s.scope === 'repo').map(s => s.name).sort(),
      otherSkills: seen.skills.filter(s => s.scope !== 'repo').map(s => `${s.scope}:${s.name}`).sort(),
      skillsInInstructions: first.body.includes(MARK),
      spacesInInstructions: first.body.includes('/termag-spaces/SKILL.md'),
      tools: toolNames(body),
      // Where it went and what it sent: the gateway's one route, the pinned profile, store false, the box token.
      requests: requests.map(r => `${r.method} ${r.url}`),
      model: body.model,
      store: body.store,
      toolsArray: Array.isArray(body.tools) ? body.tools.length : null,
      additionalTools: JSON.stringify(body.input || []).includes('additional_tools'),
      bearer: first.authSha256 === require('crypto').createHash('sha256').update(`Bearer ${TOKEN}`).digest('hex') ? 'the auth command\'s' : (first.authSha256 ? 'another' : 'none'),
    };
  }
  const file = path.join(__dirname, version, 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Codex may still be writing; it's a scratch folder */ }
  process.stdout.write(`${file}\n`);
}

main().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exit(1); });
