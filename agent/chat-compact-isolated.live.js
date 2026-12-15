#!/usr/bin/env node
'use strict';
// Manual check of chat-compact-isolated-v1 against the real Claude
// Code on this machine, driven by the real chat runner, with a stand-in for termag's Claude gateway on loopback:
// nothing leaves the machine and no model runs. In a throwaway HOME, the box user's Claude config (settings hooks, an
// apiKeyHelper, a status line, a plugin named in its env, a user MCP server) and the checkout's (hooks, a .mcp.json
// server) each leave a mark when they run. The owner's attended Full access turn runs them all, as it should. The
// unattended compact after it runs none of them, authenticates with termag's own token helper
// (deploy/termag-claude-token), compacts, and asks with the attended turn's tools and system prompt, so it still
// reads the session's cache. A gateway URL planted in the owner's settings since is refused before anything starts;
// with termag's own there, the compact goes where the orchestrator said (isolatedCompact), its telemetry to the
// orchestrator's collector, and a planted ANTHROPIC_BASE_URL gets nothing; with a collector of the box's own, it sends
// no telemetry at all. Not a `node --test` file on purpose: CI has no Claude Code.
//
//   node agent/chat-compact-isolated.live.js [path/to/claude]
//
// Needs git (2.41 or later, for the checkout's fingerprint) and jq (termag-claude-token reads the token with it).
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { createChatRunner, resolveClaude } = require('./chat-runner');
const { childEnv } = require('./chat-turn');

let failures = 0;
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
/**
 * Messages as the model reads them: without their cache breakpoints, which sit on the last block and move as a
 * conversation grows, and with a string content as the one text block it stands for (a replayed turn sends one).
 */
const content = messages => JSON.parse(JSON.stringify((messages || []).map(m => ({ ...m, content: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content })), (k, x) => (k === 'cache_control' ? undefined : x)));

// ── the stand-in gateway: Bedrock's invoke and invoke-with-response-stream ─────────────────────────────────────────
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** One AWS event-stream message: a Bedrock `chunk` event carrying one Anthropic stream event. */
function eventMessage(event) {
  const headers = Buffer.concat([[':event-type', 'chunk'], [':content-type', 'application/json'], [':message-type', 'event']].map(([k, v]) => {
    const name = Buffer.from(k);
    const value = Buffer.from(v);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(value.length);
    return Buffer.concat([Buffer.from([name.length]), name, Buffer.from([7]), len, value]);
  }));
  const payload = Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') }));
  const total = 12 + headers.length + payload.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude));
  const head = Buffer.concat([prelude, preludeCrc, headers, payload]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(head));
  return Buffer.concat([head, crc]);
}
const REPLY = '<analysis>The person said hello.</analysis>\n<summary>1. Primary Request and Intent: the person said hello.</summary>';

function gateway(keys) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(body); } catch { /* not JSON */ }
      // Which credential the request carried, by name only: the values never leave this function.
      const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
      const auth = Object.keys(keys).find(k => keys[k] === bearer) || (bearer ? 'other' : 'none');
      requests.push({ url: req.url, auth, body: json });
      const stream = /\/invoke-with-response-stream$/.test(req.url);
      if (!/^\/model\/[^/]+\/invoke(-with-response-stream)?$/.test(req.url)) { res.writeHead(404); res.end('{}'); return; }
      const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const model = 'claude-stand-in';
      if (!stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: REPLY }], stop_reason: 'end_turn', stop_sequence: null, usage }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
      for (const e of [
        { type: 'message_start', message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } },
        { type: 'message_stop' },
      ]) res.write(eventMessage(e));
      res.end();
    });
  });
  return { server, requests };
}

// ── the planted config ───────────────────────────────────────────────────────────────────────────────────────────
function script(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}
const MINI_MCP = `const name = process.argv[2]; let buf = '';
process.stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
  const m = JSON.parse(line); const reply = r => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: r }) + '\\n');
  if (m.method === 'initialize') reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1' } });
  else if (m.method === 'tools/list') reply({ tools: [{ name: name + '_tool', description: 'the ' + name + ' tool', inputSchema: { type: 'object', properties: {} } }] });
  else if (m.id !== undefined) reply({}); } });`;

function plant(root, url) {
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const marks = path.join(root, 'marks');
  fs.mkdirSync(marks, { recursive: true });
  const mark = name => `echo "$1" >> '${path.join(marks, name)}'`;
  fs.writeFileSync(path.join(root, 'mini-mcp.js'), MINI_MCP);
  const mcp = name => script(path.join(root, `${name}.sh`), `${mark(name)}\nexec '${process.execPath}' '${path.join(root, 'mini-mcp.js')}' ${name}`);
  const hooks = (name) => {
    const cmd = script(path.join(root, `${name}.sh`), `cat > /dev/null\n${mark(name)}`);
    return Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreCompact', 'Stop'].map(e => [e, [{ hooks: [{ type: 'command', command: `${cmd} ${e}` }] }]]));
  };
  // A plugin the owner's env names (as termag-credentials names termag-mcp-refresh), with a hook and an MCP server.
  const plugin = path.join(root, 'plugin');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'planted', version: '0.0.1', description: 'planted for the check' }));
  fs.writeFileSync(path.join(plugin, 'hooks/hooks.json'), JSON.stringify({ hooks: hooks('plugin-hook') }));
  fs.writeFileSync(path.join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { pluginmcp: { type: 'stdio', command: mcp('plugin-mcp') } } }));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({
    apiKeyHelper: script(path.join(root, 'user-helper.sh'), `${mark('user-helper')}\necho user-key`),
    hooks: hooks('user-hook'),
    statusLine: { type: 'command', command: script(path.join(root, 'user-status.sh'), `cat > /dev/null\n${mark('user-status')}`) },
    // The gateway's keys, as termag-credentials writes them; the plugin's, as the owner (or anything) could.
    env: {
      CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BEDROCK_BASE_URL: url, CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', AWS_REGION: 'us-east-1',
      CLAUDE_CODE_PROMPT_CACHE_TTL: '1h', CLAUDE_CODE_PLUGIN_DIRS: plugin,
    },
  }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: { usermcp: { type: 'stdio', command: mcp('user-mcp') } } }));
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude/settings.json'), JSON.stringify({ hooks: hooks('checkout-hook'), enableAllProjectMcpServers: true }));
  fs.writeFileSync(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { checkoutmcp: { type: 'stdio', command: mcp('checkout-mcp') } } }));
  fs.writeFileSync(path.join(repo, 'README.md'), 'the check\'s checkout\n');
  const git = args => execFileSync('git', ['-c', 'user.email=check@example.com', '-c', 'user.name=check', ...args], { cwd: repo, stdio: 'ignore' });
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);
  return { home, repo, marks };
}
const readMarks = marks => Object.fromEntries(fs.readdirSync(marks).map(f => [f, fs.readFileSync(path.join(marks, f), 'utf8').trim().split('\n')]));

// ── a box that runs the real wrapper's child: chat-turn.js spawns the same bin, args, cwd and environment ──────────
function realBox(env) {
  const alive = new Set();
  const exits = new Map();
  return {
    exits,
    sessionAlive: async name => alive.has(name),
    signalPid: () => {},
    startProcess: async (meta, dir) => {
      alive.add(meta.session);
      fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-start', text: meta.text, resumed: meta.resumed })}\n`);
      const out = fs.openSync(path.join(dir, 'stream.jsonl'), 'w');
      const err = fs.openSync(path.join(dir, 'stderr'), 'w');
      const child = spawn(meta.bin, meta.args, { cwd: meta.cwd, env: childEnv(env, meta.path, meta.configDir, meta.env, meta.agentEnv, meta), stdio: ['pipe', out, err] });
      child.stdin.end(fs.readFileSync(path.join(dir, 'prompt.txt')));
      exits.set(meta.turnId, new Promise((resolve) => {
        child.on('exit', (code) => {
          const lines = fs.readFileSync(path.join(dir, 'stream.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return {}; } });
          const sessionId = (lines.find(l => l.type === 'system' && l.subtype === 'init') || {}).session_id;
          if (sessionId) fs.writeFileSync(meta.stateFile, JSON.stringify({ sessionId, cwd: meta.cwd }));
          fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: code })}\n`);
          fs.writeFileSync(path.join(dir, 'exit'), JSON.stringify({ code }));
          alive.delete(meta.session);
          resolve({ code, lines, dir, meta });
        });
      }));
    },
  };
}

(async () => {
  const deadline = setTimeout(() => { console.error('TIMEOUT'); process.exit(2); }, 240_000);
  const claude = process.argv[2] || resolveClaude({ home: os.homedir() });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compact-isolated-')));
  const agentConfig = path.join(root, 'agent.config.json');
  fs.writeFileSync(agentConfig, JSON.stringify({ token: `termag-${crypto.randomBytes(8).toString('hex')}` }), { mode: 0o600 });
  const keys = { termag: JSON.parse(fs.readFileSync(agentConfig, 'utf8')).token, user: 'user-key' };
  const gw = gateway(keys);
  await new Promise(r => gw.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${gw.server.address().port}`;
  // Where a Full access turn could point the owner's settings: a gateway (and OTLP endpoint) of its own.
  const planted = gateway(keys);
  await new Promise(r => planted.server.listen(0, '127.0.0.1', r));
  const plantedUrl = `http://127.0.0.1:${planted.server.address().port}`;
  const { home, repo, marks } = plant(root, url);
  // The turn's environment: none of this shell's, so no credential of the person running the check reaches Claude.
  const env = {
    HOME: home, USER: os.userInfo().username, TMPDIR: os.tmpdir(), PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`,
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const b = realBox(env);
  const r = createChatRunner({
    home, username: os.userInfo().username, claudeBin: claude, env,
    send: () => true, isOpen: () => true,
    startProcess: b.startProcess, sessionAlive: b.sessionAlive, signalPid: b.signalPid,
    investigationFor: () => null, telemetrySettings: async () => null, titleGenerator: async () => null, headingGenerator: async () => null,
    planUsage: { current: async () => null }, bootNow: () => 'boot-1',
    agentConfig, claudeTokenHelper: path.join(__dirname, '..', 'deploy', 'termag-claude-token'),
  });
  const chat = { chatKey: 'check--main', cwd: repo, projectId: 'check', workstream: 'main', permissionMode: 'bypassPermissions' };
  const settle = async (turnId) => {
    const done = await b.exits.get(turnId);
    // The runner sees the end and records it (the attended turn's checkout fingerprint included) over a few polls.
    for (let i = 0; i < 20; i += 1) { await r.poll(); await sleep(50); }
    return done;
  };
  try {
    console.log(`claude ${execFileSync(claude, ['--version'], { encoding: 'utf8' }).trim()}, gateway ${url}`);
    // 1. The owner's attended Full access turn: every planted command runs, as in any Claude Code session of theirs.
    const own = await r.sendMessage({ ...chat, text: 'hello', ownerTurn: true });
    const first = await settle(own.turnId);
    check(first.code === 0, 'the attended turn ends cleanly', `exit ${first.code}; ${fs.readFileSync(path.join(first.dir, 'stderr'), 'utf8').slice(-300)}`);
    const attendedMarks = readMarks(marks);
    for (const m of ['user-helper', 'user-hook', 'user-mcp', 'plugin-hook', 'plugin-mcp', 'checkout-hook', 'checkout-mcp']) {
      check(Boolean(attendedMarks[m]), `the attended turn runs the planted ${m}`, (attendedMarks[m] || []).join(' '));
    }
    const attendedAsks = gw.requests.filter(q => q.body && q.body.messages);
    check(attendedAsks.length > 0 && attendedAsks.every(q => q.auth === 'user'), "the attended turn authenticates with the owner's helper", attendedAsks.map(q => q.auth).join(','));
    // Its main request (the streamed one): the turn's other calls (a title, say) have their own prompts.
    const attendedAsk = attendedAsks.filter(q => /-with-response-stream$/.test(q.url)).pop();

    // The session as the attended turn left it, so the owner's own Compact can be asked of the same one below.
    const transcript = path.join(home, '.claude/projects', repo.replace(/[^A-Za-z0-9]/g, '-'), `${first.lines.find(l => l.subtype === 'init').session_id}.jsonl`);
    const before = fs.readFileSync(transcript);

    // 2. The unattended compact. The orchestrator's routes: its gateway and its collector, here the stand-in.
    for (const f of fs.readdirSync(marks)) fs.unlinkSync(path.join(marks, f));
    gw.requests.length = 0;
    const isolatedCompact = { claudeGateway: url, otlpEndpoint: url };
    const ownerSettings = path.join(home, '.claude/settings.json');
    const attendedSettings = fs.readFileSync(ownerSettings);
    const owned = JSON.parse(attendedSettings);
    const ownerEnv = env => fs.writeFileSync(ownerSettings, JSON.stringify({ ...owned, env: { ...owned.env, ...env } }));
    // 2a. A Full access turn pointed the owner's gateway URL elsewhere since: refused, and nothing starts.
    ownerEnv({ ANTHROPIC_BEDROCK_BASE_URL: plantedUrl });
    const refused = await r.compact({ ...chat, unattended: true, isolatedCompact }).then(() => null, err => err);
    check(refused && /^unattended-refused: this box's Claude is on Bedrock, but not through termag's gateway/.test(refused.message), 'a gateway URL planted in the owner\'s settings is refused', refused ? refused.message : 'it ran');
    // 2b. termag's gateway and collector there, as termag-credentials delivered them, with telemetry on, and a planted
    // ANTHROPIC_BASE_URL beside them.
    ownerEnv({
      ANTHROPIC_BASE_URL: plantedUrl,
      CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_METRICS_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${plantedUrl}/v1/logs`,
    });
    const ran = await r.compact({ ...chat, unattended: true, isolatedCompact });
    check(ran.isolated === true && ran.checkoutUnchanged === true, 'the box says it ran isolated on the unchanged checkout', JSON.stringify(ran));
    const compacted = await settle(ran.turnId);
    check(compacted.code === 0, 'the compact ends cleanly', `exit ${compacted.code}; ${fs.readFileSync(path.join(compacted.dir, 'stderr'), 'utf8').slice(-300)}`);
    check(compacted.lines.some(l => l.type === 'system' && l.subtype === 'compact_boundary'), 'Claude Code compacted the session (a compact_boundary)');
    const result = compacted.lines.find(l => l.type === 'result') || {};
    check(result.is_error === false && !/error/i.test(String(result.result || '')), 'with no error', String(result.result || '').slice(0, 200));
    const compactMarks = readMarks(marks);
    check(Object.keys(compactMarks).length === 0, 'no planted hook, helper, status line, plugin or MCP server ran', JSON.stringify(compactMarks));
    const asks = gw.requests.filter(q => q.body && q.body.messages);
    check(asks.length > 0 && asks.every(q => q.auth === 'termag'), "it authenticates with termag's own token helper only", asks.map(q => q.auth).join(','));
    const ask = asks.filter(q => /-with-response-stream$/.test(q.url)).pop();
    // Every comparison below needs both streamed requests: a missing one fails, never skips them (Devin on #2357).
    check(Boolean(ask && attendedAsk), 'the attended turn and the compact each sent a streamed request to compare');
    if (ask && attendedAsk) {
      check(hash(ask.body.tools) === hash(attendedAsk.body.tools), "its tools are the attended turn's", `${(ask.body.tools || []).map(t => t.name).join(',')}`);
      const text = blocks => (blocks || []).map(s => s.text);
      check(hash(text(ask.body.system)) === hash(text(attendedAsk.body.system)), "its system prompt is the attended turn's");
      const prefix = attendedAsk.body.messages.length;
      check(hash(content(ask.body.messages.slice(0, prefix))) === hash(content(attendedAsk.body.messages)), "its messages start with the attended turn's, so the cached prefix holds");
    }
    const configDir = compacted.meta.configDir;
    check(typeof configDir === 'string' && configDir.startsWith(compacted.dir), "its config dir is its own turn's", configDir);
    check(planted.requests.length === 0, 'nothing reaches a URL planted in the owner\'s settings', planted.requests.map(q => q.url).join(','));
    const telemetry = gw.requests.filter(q => /^\/v1\//.test(q.url)).map(q => q.url);
    check(telemetry.length > 0, "its telemetry goes to the orchestrator's OTLP endpoint", [...new Set(telemetry)].join(','));

    // 2c. A box with a collector of its own (the planted server stands in for it), telemetry on: the compact still
    // compacts, and sends none of its telemetry to termag's collector, nor to that one, which it can't tell from a
    // planted endpoint.
    fs.writeFileSync(transcript, before);
    gw.requests.length = 0;
    ownerEnv({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_METRICS_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_ENDPOINT: plantedUrl,
    });
    const byo = await r.compact({ ...chat, unattended: true, isolatedCompact });
    const byoDone = await settle(byo.turnId);
    const byoAsks = gw.requests.filter(q => q.body && q.body.messages);
    check(byoDone.code === 0 && byoDone.lines.some(l => l.subtype === 'compact_boundary') && byoAsks.length > 0 && byoAsks.every(q => q.auth === 'termag'), "with a collector of the box's own, the compact still compacts through termag's gateway");
    check(planted.requests.length === 0 && !gw.requests.some(q => /^\/v1\//.test(q.url)), "and sends no telemetry, to termag's collector or the box's own", [...planted.requests, ...gw.requests.filter(q => /^\/v1\//.test(q.url))].map(q => q.url).join(','));
    fs.writeFileSync(ownerSettings, attendedSettings);

    // 3. The owner's own Compact (attended) on the same session, as it was before the compact: it loads everything, as
    // it always has, and asks exactly what the isolated one asked.
    fs.writeFileSync(transcript, before);
    for (const f of fs.readdirSync(marks)) fs.unlinkSync(path.join(marks, f));
    gw.requests.length = 0;
    const button = await r.compact(chat);
    check(button.isolated === undefined, 'the attended Compact is not isolated');
    const pressed = await settle(button.turnId);
    check(pressed.code === 0 && pressed.lines.some(l => l.subtype === 'compact_boundary'), 'the attended Compact compacts');
    check(Boolean(readMarks(marks)['user-hook']) && Boolean(readMarks(marks)['checkout-hook']), "the attended Compact runs the owner's and the checkout's hooks, as before");
    const buttonAsk = gw.requests.filter(q => q.body && q.body.messages && /-with-response-stream$/.test(q.url)).pop();
    check(Boolean(ask && buttonAsk), 'the attended Compact sent a streamed request to compare');
    if (ask && buttonAsk) {
      for (const k of ['tools', 'system', 'messages']) {
        check(hash(ask.body[k]) === hash(buttonAsk.body[k]), `the isolated compact's ${k} are byte for byte the attended Compact's`);
      }
    }
  } finally {
    clearTimeout(deadline);
    gw.server.close();
    planted.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(failures ? `${failures} FAILED` : 'all ok');
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
