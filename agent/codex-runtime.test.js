'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createInboxSigner } = require('./codex-inbox-auth');
const codex = process.env.TERMAG_TEST_CODEX_BIN;

async function readUntil(read, predicate) {
  for (let i = 0; i < 200; i++) {
    const lines = read();
    if (predicate(lines)) return lines;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for the runtime event\n${JSON.stringify(read().slice(-5))}`);
}

function jsonLines(file) {
  const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return content.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
}

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
}

function initCheckout(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Initial checkout', '--allow-empty');
}

async function startWrapper(t, fixture, { checkout = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termag-codex-runtime-'));
  if (checkout) initCheckout(dir);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const scenario = path.join(dir, 'scenario.json');
  const requestsFile = path.join(dir, 'requests.jsonl');
  fs.writeFileSync(scenario, JSON.stringify(fixture));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CODEX_|OPENAI_|AWS_|TERMAG_|OTEL_)/.test(key)));
  const api = spawn(process.execPath, [path.join(__dirname, 'fixtures/codex/fake-responses.js'), '0', scenario, requestsFile, '--bodies'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let child;
  t.after(() => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    api.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const [address] = await once(api.stdout, 'data');
  const port = /listening on (\d+)/.exec(String(address))?.[1];
  assert.ok(port);
  fs.writeFileSync(path.join(home, 'config.toml'), `model = "gpt-5.4"
model_provider = "fake"
[model_providers.fake]
name = "fake"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
[features]
unified_exec = true
code_mode_host = false
`);
  const prompt = 'Start a background command and answer.';
  fs.writeFileSync(path.join(dir, 'prompt.txt'), prompt);
  const transcriptDir = path.join(dir, 'transcript');
  const signer = createInboxSigner();
  const turnId = 'fixture-1';
  const inboxAuth = signer.binding(turnId);
  const inbox = path.join(dir, 'inbox');
  const deliver = (name, job) => {
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, name), JSON.stringify(signer.seal(turnId, name, job)));
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    chatKey: 'test--main', bin: process.execPath, engine: 'codex', cwd: dir, path: process.env.PATH, text: prompt,
    args: [path.join(__dirname, 'codex-app.js'), '--codex', codex, '--cwd', dir, '--home', home, '--tier', 'full', '--control-dir', dir, '--background', 'on', '--inbox-auth', inboxAuth],
    stateFile: path.join(dir, 'state.json'), transcriptDir, live: true,
  }));
  child = spawn(process.execPath, [path.join(__dirname, 'chat-turn.js'), dir], { cwd: dir, env: { ...env, HOME: dir }, stdio: 'ignore' });
  const exited = once(child, 'exit');
  const events = () => jsonLines(path.join(dir, 'events.jsonl'));
  const native = () => jsonLines(path.join(dir, 'codex-events.jsonl'));
  return { child, dir, env, home, events, native, exited, transcriptDir, deliver, requests: () => jsonLines(requestsFile) };
}

test('installed Codex compacts the same thread through its native context operation', { skip: !codex, timeout: 20_000 }, async t => {
  const { dir, env, home, exited } = await startWrapper(t, { replies: [[{ text: 'Compact this fixture conversation.' }]] });
  assert.deepEqual(await exited, [0, null]);
  const { sessionId } = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const compact = spawn(process.execPath, [
    path.join(__dirname, 'codex-app.js'), '--codex', codex, '--cwd', dir, '--home', home,
    '--tier', 'full', '--session', sessionId, '--operation', 'compact',
  ], { cwd: dir, env: { ...env, HOME: dir } });
  t.after(() => { if (compact.exitCode === null && compact.signalCode === null) compact.kill('SIGTERM'); });
  let output = '';
  let stderr = '';
  compact.stdout.on('data', chunk => { output += chunk; });
  compact.stderr.on('data', chunk => { stderr += chunk; });
  compact.stdin.end();
  assert.deepEqual(await once(compact, 'close'), [0, null], stderr);
  const events = output.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(event => event.termag === 'ready' && event.sessionId === sessionId && event.loaded));
  assert.equal(events.filter(event => event.method === 'item/completed' && event.params.item.type === 'contextCompaction').length, 1);
});

test('installed Codex retains a command across an answer and a scoped stop, then wakes the original chat', { skip: !codex, timeout: 20_000 }, async t => {
  const fixture = {
    delayMs: 15,
    replies: [[{ call: { name: 'exec_command', arguments: { cmd: 'sleep 4; echo background-proof', yield_time_ms: 100 } } }], [{ text: 'First visible answer.' }]],
    prompts: [
      { prefix: 'While it runs', delayMs: 500, replies: [[{ text: 'Second answer should be interrupted.' }]] },
      { prefix: 'Termag is resuming this conversation', replies: [[{ text: 'Background completion received.' }]] },
    ],
  };
  const { dir, events, native, exited, transcriptDir, deliver, requests } = await startWrapper(t, fixture);
  await readUntil(events, lines => lines.some(e => e.type === 'result' && e.result === 'First visible answer.'));
  assert.ok(events().some(e => e.subtype === 'background_tasks_changed' && e.tasks.length === 1));
  assert.ok(!events().some(e => e.type === 'turn-end'));
  // Dependency installation adds ignored package copies outside the chat's startup configuration.
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  const pkg = path.join(dir, 'packages', 'app', 'node_modules', 'fixture');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'AGENTS.md'), 'Instructions for the package checkout.\n');
  const idle = path.join(dir, 'interrupt-idle');
  fs.writeFileSync(path.join(dir, 'interrupt-current'), 'idle-request');
  await readUntil(() => fs.existsSync(idle) ? [fs.readFileSync(idle, 'utf8')] : [], lines => lines.includes('idle-request'));
  deliver('000001.json', { text: 'While it runs, give me an update.' });
  await readUntil(native, lines => lines.filter(e => e.method === 'turn/started').length === 2);
  fs.writeFileSync(path.join(dir, 'interrupt-current'), '');
  await readUntil(events, lines => lines.some(e => e.type === 'result' && e.result === 'Interrupted'));
  assert.ok(!events().some(e => e.type === 'turn-end'));
  assert.deepEqual(await exited, [0, null]);
  const allEvents = events();
  assert.equal(native().filter(e => e.method === 'turn/started').length, 3);
  assert.equal(allEvents.filter(e => e.type === 'result').length, 3);
  assert.ok(allEvents.some(e => e.type === 'user-stop' && e.scope === 'turn'));
  assert.equal(allEvents.filter(e => e.subtype === 'task_notification').length, 1);
  assert.equal(allEvents.findLast(e => e.type === 'result').result, 'Background completion received.');
  const results = allEvents.filter(e => e.type === 'user').flatMap(e => Array.isArray(e.message?.content) ? e.message.content : []);
  assert.ok(results.some(result => result.type === 'tool_result' && !result.is_error && /background-proof/.test(result.content)));
  const wakeInputs = requests().flatMap(request => JSON.parse(request.body).input)
    .filter(item => item.role === 'user')
    .flatMap(item => item.content)
    .filter(part => part.text?.startsWith('Termag is resuming this conversation'));
  assert.ok(wakeInputs.length);
  assert.ok(wakeInputs.every(part => !part.text.includes('background-proof')));
  const { sessionId } = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const transcript = jsonLines(path.join(transcriptDir, `${sessionId}.jsonl`));
  const prompts = transcript.filter(e => e.type === 'user' && typeof e.message?.content === 'string');
  assert.equal(prompts.length, 2, 'only the two human prompts are in the normalized transcript');
});


for (const [name, change, checkout] of [
  ['Git config changes', dir => git(dir, 'config', '--local', 'branch.main.termagCheckout', 'own')],
  ['the checked-out commit changes', dir => git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'New commit', '--allow-empty')],
  ['an ignored startup file appears', dir => {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'AGENTS.override.md\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.override.md'), 'Local fixture instructions.\n');
  }],
  ['the branch changes at the same commit', dir => git(dir, 'switch', '-qc', 'another-branch')],
  ['there was no initial checkout identity', initCheckout, false],
]) {
  test(`installed Codex denies automatic wake when ${name}`, { skip: !codex, timeout: 20_000 }, async t => {
    const fixture = {
      replies: [[{ call: { name: 'exec_command', arguments: { cmd: 'sleep 3; echo finished', yield_time_ms: 100 } } }], [{ text: 'First visible answer.' }]],
      prompts: [{ prefix: 'Termag is resuming this conversation', replies: [[{ text: 'Unexpected wake.' }]] }],
    };
    const { dir, events, native, exited, requests } = await startWrapper(t, fixture, { checkout });
    await readUntil(events, lines => lines.some(e => e.type === 'result' && e.result === 'First visible answer.'));
    assert.ok(events().some(e => e.subtype === 'background_tasks_changed' && e.tasks.length === 1));
    change(dir);
    const inbox = path.join(dir, 'inbox');
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, '000001.json'), JSON.stringify({ text: 'A file alone is not a user send.' }));
    await exited;
    assert.equal(native().filter(e => e.method === 'turn/started').length, 1);
    assert.ok(events().some(e => e.subtype === 'background_tasks_changed' && e.tasks.length === 0));
    assert.ok(events().some(e => e.type === 'user' && Array.isArray(e.message?.content) && e.message.content.some(item => item.type === 'tool_result' && String(item.content).includes('finished'))));
    assert.ok(events().some(e => JSON.stringify(e).includes('could not verify the original checkout')));
    assert.ok(requests().every(request => !request.body.includes('Termag is resuming this conversation')
      && !request.body.includes('A file alone is not a user send.')));
  });
}

test('an authenticated user delivery can continue while background work waits on a changed checkout', { skip: !codex, timeout: 20_000 }, async t => {
  const { dir, events, native, deliver, exited } = await startWrapper(t, {
    replies: [[{ call: { name: 'exec_command', arguments: { cmd: 'sleep 3; echo finished', yield_time_ms: 100 } } }], [{ text: 'First visible answer.' }]],
    prompts: [{ prefix: 'Please continue', replies: [[{ text: 'Authenticated follow-up received.' }]] }],
  });
  await readUntil(events, lines => lines.some(e => e.type === 'result' && e.result === 'First visible answer.'));
  fs.writeFileSync(path.join(dir, 'AGENTS.override.md'), 'Updated project instructions.\n');
  deliver('000001.json', { text: 'Please continue' });
  await readUntil(events, lines => lines.some(e => e.type === 'result' && e.result === 'Authenticated follow-up received.'));
  await exited;
  assert.equal(native().filter(e => e.method === 'turn/started').length, 2);
});

test('Stop all closes the installed Codex wrapper while a command is retained', { skip: !codex, timeout: 20_000 }, async t => {
  const marker = 'command-should-not-finish';
  const { child, dir, events, native, exited } = await startWrapper(t, { delayMs: 10, replies: [
    [{ call: { name: 'exec_command', arguments: { cmd: `sleep 3; touch ${marker}`, yield_time_ms: 100 } } }],
    [{ text: 'Work is running.' }],
  ] });
  await readUntil(events, lines => lines.some(e => e.type === 'result' && e.result === 'Work is running.'));
  assert.ok(events().some(e => e.subtype === 'background_tasks_changed' && e.tasks.length === 1));
  fs.writeFileSync(path.join(dir, 'interrupted'), '');
  child.kill('SIGTERM');
  await exited;
  assert.deepEqual(events().at(-1), { type: 'turn-end', exitCode: null, signal: 'SIGINT' });
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(!fs.existsSync(path.join(dir, marker)));
  assert.equal(native().filter(e => e.method === 'turn/started').length, 1);
});
