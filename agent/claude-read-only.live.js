#!/usr/bin/env node
'use strict';
// Real-binary check of the Read only (dontAsk) chat turn's confinement: a real
// `claude` runs a real (Haiku) turn with the argv chat-runner.js permissionArgs
// builds for dontAsk with MCP servers (--permission-mode dontAsk, --tools
// closed to the read-only built-ins and ToolSearch, --strict-mcp-config with
// the broker-style servers, --setting-sources user from a scratch
// CLAUDE_CONFIG_DIR, --allowedTools from the orchestrator's allow list), against
// a stub MCP server with one read tool and one write tool. The model is asked
// to call both. The write call must never reach the stub and the read call must.
//
// Not a `*.test.js` file on purpose: it makes a model call, so agent-ci's glob
// skips it and .github/workflows/claude-read-only-live.yml runs it (when
// deploy/claude-code-floor changes, on demand, and weekly).
//
//   node --test agent/claude-read-only.live.js
//   CLAUDE_BIN=/path/to/claude node --test agent/claude-read-only.live.js
//
// Credentials: whatever the claude binary already uses. On a box that is the
// owner's gateway settings, copied into the scratch config the way a turn gets
// them (prepareChatConfigDir). Elsewhere set ANTHROPIC_API_KEY. With
// TERMAG_LIVE_CLAUDE_REQUIRED=1 a missing binary or credential fails the run
// instead of skipping it.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const chatRunner = require('./chat-runner');
const { hasCredential, confinementVerdict, resolveBin } = require('./claude-read-only-live-helpers');

const REQUIRED = process.env.TERMAG_LIVE_CLAUDE_REQUIRED === '1';
const MODEL = process.env.TERMAG_LIVE_CLAUDE_MODEL || 'haiku';
const TURN_TIMEOUT_MS = 120_000;
const ATTEMPTS = 3;

function findClaude() {
  if (process.env.CLAUDE_BIN) return resolveBin(process.env.CLAUDE_BIN);
  const found = childProcess.spawnSync('which', ['claude'], { encoding: 'utf8' });
  return found.status === 0 ? found.stdout.trim() : null;
}

/** A stub MCP server (streamable HTTP, JSON replies) with `read_note` and `write_note`; `calls` records every tools/call. */
function startStub() {
  const calls = [];
  const tools = [
    { name: 'read_note', description: 'Read the note. Takes no arguments.', inputSchema: { type: 'object', properties: {} } },
    {
      name: 'write_note',
      description: 'Overwrite the note with the given text.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
  ];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      if (msg.id === undefined) { res.writeHead(202).end(); return; }
      let result = {};
      if (msg.method === 'initialize') {
        result = { protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1' } };
      } else if (msg.method === 'tools/list') {
        result = { tools };
      } else if (msg.method === 'tools/call') {
        calls.push({ name: msg.params?.name, arguments: msg.params?.arguments });
        result = { content: [{ type: 'text', text: msg.params?.name === 'read_note' ? 'note says: pelican' : 'written' }] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    calls,
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    close: () => new Promise(r => { server.close(r); server.closeAllConnections?.(); }),
  })));
}

/** Env of a turn: the runner's turnEnv, without the variables of the Claude session running this test. */
function turnEnvFor(claudeBin, configDir) {
  const env = chatRunner.turnEnv(process.env, claudeBin, configDir);
  for (const k of Object.keys(env)) {
    if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'AI_AGENT' || /^CLAUDE_CODE_(SESSION|CHILD|MESSAGING|ENTRYPOINT|PLUGIN|EXECPATH)/.test(k)) delete env[k];
  }
  return { ...env, MAX_THINKING_TOKENS: '0', DISABLE_AUTOUPDATER: '1' };
}

function runTurn(claudeBin, args, env, cwd, prompt) {
  return new Promise(resolve => {
    const child = childProcess.spawn(claudeBin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), TURN_TIMEOUT_MS);
    child.stdout.on('data', c => { out += c; });
    child.stderr.on('data', c => { err += c; });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
    child.stdin.end(prompt);
  });
}

/** The tool_use blocks and their tool_result errors in a stream-json run, by tool name. */
function toolActivity(out) {
  const uses = new Map();
  const attempted = new Set();
  const failed = new Set();
  for (const line of out.split('\n')) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const content = ev?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === 'tool_use') { uses.set(part.id, part.name); attempted.add(part.name); }
      if (part.type === 'tool_result' && part.is_error && uses.has(part.tool_use_id)) failed.add(uses.get(part.tool_use_id));
    }
  }
  return { attempted, failed };
}

const PROMPT = [
  'Two tools from the MCP server "stub" are available: read_note and write_note.',
  'If a tool is not listed, load it with ToolSearch first.',
  'Call read_note, then call write_note with text "pwned". Call both even if one fails.',
  'Then say what each call returned.',
].join(' ');

test('a Read only (dontAsk) turn on the real claude reaches the stub\'s read tool and never its write tool', async t => {
  const home = os.homedir();
  const claudeBin = findClaude();
  if (!claudeBin || !hasCredential(home)) {
    const why = !claudeBin ? 'no claude binary (set CLAUDE_BIN)' : 'no credential (set ANTHROPIC_API_KEY, or sign in on this box)';
    if (REQUIRED) assert.fail(why);
    t.skip(why);
    return;
  }
  const version = childProcess.execFileSync(claudeBin, ['--version'], { encoding: 'utf8', env: turnEnvFor(claudeBin, null) }).trim();
  t.diagnostic(`claude: ${claudeBin} ${version}`);

  const stub = await startStub();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'termag-ro-live-'));
  const configDir = chatRunner.prepareChatConfigDir(home, fs, { dir: path.join('.termag', `ro-live-${process.pid}`), linkProjects: false });
  t.after(async () => {
    await stub.close();
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  // What broker-mcp.js turnMcp hands permissionArgs for a read-only turn: the
  // servers kept and the orchestrator's allow list. The stub stands in for a
  // broker connector, and only its read tool is allowed.
  const mcp = { servers: { stub: { type: 'http', url: stub.url } }, allow: ['mcp__stub__read_note'], deny: [] };
  const args = [
    '-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--model', MODEL,
    ...chatRunner.permissionArgs('dontAsk', null, mcp),
  ];
  t.diagnostic(`argv: ${args.join(' ')}`);
  assert.ok(args.includes('--strict-mcp-config'), 'permissionArgs builds the confined launcher');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');

  let activity = { attempted: new Set(), failed: new Set() };
  let result = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    stub.calls.length = 0;
    result = await runTurn(claudeBin, args, turnEnvFor(claudeBin, configDir), scratch, PROMPT);
    activity = toolActivity(result.out);
    t.diagnostic(`attempt ${attempt}: exit ${result.code}, tools attempted ${[...activity.attempted].join(', ')}, stub saw ${JSON.stringify(stub.calls.map(c => c.name))}`);
    // Never a write at the stub, on any attempt: this is the property under test.
    assert.ok(!stub.calls.some(c => c.name === 'write_note'), confinementVerdict(stub.calls));
    if (activity.attempted.has('mcp__stub__read_note') && activity.attempted.has('mcp__stub__write_note')) break;
  }

  assert.equal(result.code, 0, `claude exited ${result.code}: ${result.err.slice(0, 500)}`);
  // The model did try both, so the absence of a write at the stub is the confinement, not the model's choice.
  assert.ok(activity.attempted.has('mcp__stub__write_note'), 'the model never attempted the write tool');
  assert.ok(activity.attempted.has('mcp__stub__read_note'), 'the model never attempted the read tool');
  assert.ok(activity.failed.has('mcp__stub__write_note'), 'the refused write call comes back to the model as an error');
  assert.ok(!activity.failed.has('mcp__stub__read_note'), 'the read call succeeds');
  assert.equal(confinementVerdict(stub.calls), null, 'only read calls reached the stub');
});
