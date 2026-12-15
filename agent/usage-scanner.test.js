'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createScanner, encodeClaudeDir, makeUnremap, parseClaudeFile, parseCodexFile, dedupeKey, _internals: { claudeDefaultBackend, codexDefaultBackend, codexProviderBackend } } = require('./usage-scanner');

const T = (iso) => iso;
function usageLine({ req = 'r1', mid = 'm1', ts = '2026-09-18T10:00:00Z', cwd = '/home/u/termag/projects/p', branch = 'main', input = 10, output = 5, cr = 100, cc = 20, uuid, model } = {}) {
  const e = { type: 'assistant', timestamp: T(ts), cwd, gitBranch: branch, message: { id: mid, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cr, cache_creation_input_tokens: cc } } };
  if (model) e.message.model = model;
  if (req !== null) e.requestId = req;
  if (uuid) e.uuid = uuid;
  return JSON.stringify(e);
}

function mkHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'termag-usage-'));
  return home;
}
function writeClaude(home, cwd, file, lines) {
  const dir = path.join(home, '.claude', 'projects', encodeClaudeDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const full = path.join(dir, file);
  fs.writeFileSync(full, lines.join('\n') + '\n');
  return full;
}
const tokens = (d) => d.input + d.output + d.cacheRead + d.cacheCreate;

test('dedupe: lines sharing (requestId, message.id) count once; different requestId counts twice', () => {
  const same = [usageLine(), usageLine(), usageLine()].join('\n');
  const r = parseClaudeFile(same);
  assert.equal(r.days['2026-09-18'].calls, 1);
  assert.equal(tokens(r.days['2026-09-18']), 135);
  const diff = [usageLine({ req: 'r1' }), usageLine({ req: 'r2' })].join('\n');
  assert.equal(parseClaudeFile(diff).days['2026-09-18'].calls, 2);
});

test('dedupe key falls back to message.id, then uuid, then null', () => {
  assert.equal(dedupeKey({ requestId: 'r', message: { id: 'm' } }), 'r|m');
  assert.equal(dedupeKey({ message: { id: 'm' } }), 'msg|m');
  assert.equal(dedupeKey({ uuid: 'u', message: {} }), 'uuid|u');
  assert.equal(dedupeKey({ message: {} }), null);
  const r = parseClaudeFile([usageLine({ req: null }), usageLine({ req: null })].join('\n'));
  assert.equal(r.days['2026-09-18'].calls, 1, 'missing requestId dedupes on message.id');
});

test('dedupe: a repeat that crosses UTC midnight bills once, on the first-seen day', () => {
  // A streaming partial is logged at 23:59:59Z on day 1 and its final at 00:00:01Z on day 2. The
  // larger counts must not move the response to day 2: on a later rescan the backend's never-lower
  // guard (SCANNER_VERSION unchanged) would keep day 1 and add day 2, billing the response twice.
  const r = parseClaudeFile([
    usageLine({ ts: '2026-09-18T23:59:59Z', input: 10, output: 5, cr: 100, cc: 20 }),
    usageLine({ ts: '2026-09-19T00:00:01Z', input: 20, output: 7, cr: 200, cc: 40 }),
  ].join('\n'));
  assert.equal(r.days['2026-09-18'].calls, 1);
  assert.equal(tokens(r.days['2026-09-18']), 267, 'the final\'s larger counts, on the first-seen day');
  assert.equal(r.days['2026-09-19'], undefined, 'the repeat does not also bill the next day');
});

test('partial trailing line is skipped, then counted once the file is completed', async () => {
  const home = mkHome();
  const full = writeClaude(home, '/home/u/termag/projects/p', 'a.jsonl', [usageLine({ mid: 'm1' })]);
  fs.appendFileSync(full, usageLine({ mid: 'm2' }).slice(0, 40)); // truncated
  const s = createScanner({ home });
  let r = await s.scan();
  assert.equal(r.providers.claude['2026-09-18'].calls, 1);
  fs.appendFileSync(full, usageLine({ mid: 'm2' }).slice(40) + '\n');
  r = await s.scan();
  assert.equal(r.providers.claude['2026-09-18'].calls, 2);
});

test('cache: hit when size+mtime unchanged, reparse on growth, evict on delete', async () => {
  const home = mkHome();
  const full = writeClaude(home, '/home/u/termag/projects/p', 'a.jsonl', [usageLine()]);
  const s = createScanner({ home });
  let r = await s.scan();
  assert.deepEqual([r.sources.claude.stats.files, r.sources.claude.stats.reparsed, r.sources.claude.stats.cached], [1, 1, 0]);
  r = await s.scan();
  assert.deepEqual([r.sources.claude.stats.reparsed, r.sources.claude.stats.cached], [0, 1]);
  fs.appendFileSync(full, usageLine({ mid: 'm2' }) + '\n');
  r = await s.scan();
  assert.equal(r.sources.claude.stats.reparsed, 1);
  assert.equal(r.providers.claude['2026-09-18'].calls, 2);
  fs.unlinkSync(full);
  r = await s.scan();
  assert.equal(s._cache.size, 0);
  assert.deepEqual(r.providers.claude, {});
});

test('cwdHint prefers the cwd that encodes to the dir, even when a drifted cwd is more common', async () => {
  const home = mkHome();
  const origin = '/home/u/termag/projects/p';
  writeClaude(home, origin, 'a.jsonl', [
    usageLine({ mid: 'm1', cwd: `${origin}/backend` }), usageLine({ mid: 'm2', cwd: `${origin}/backend` }),
    usageLine({ mid: 'm3', cwd: origin }),
  ]);
  const r = await createScanner({ home }).scan();
  const [b] = r.sources.claude.buckets;
  assert.equal(b.cwdHint, origin);
  assert.equal(b.dir, encodeClaudeDir(origin));
  assert.equal(b.gitBranch, 'main');
  assert.equal(b.files, 1);
});

test('worktree dirs keep their --worktrees- suffix and hint', async () => {
  const home = mkHome();
  const wt = '/home/u/termag/projects/p/.worktrees/feature';
  writeClaude(home, wt, 'a.jsonl', [usageLine({ cwd: wt })]);
  const r = await createScanner({ home }).scan();
  assert.equal(r.sources.claude.buckets[0].dir, '-home-u-termag-projects-p--worktrees-feature');
  assert.equal(r.sources.claude.buckets[0].cwdHint, wt);
});

test('path_remap inverse: hints come back in backend (/home) form', async () => {
  const { unremapPath, unremapEncodedDir } = makeUnremap({ '/home/u': '/Users/u' });
  assert.equal(unremapPath('/Users/u/termag/projects/x'), '/home/u/termag/projects/x');
  assert.equal(unremapPath('/opt/other'), '/opt/other');
  assert.equal(unremapEncodedDir('-Users-u-termag-projects-x'), '-home-u-termag-projects-x');
  assert.equal(unremapEncodedDir('-Users-u'), '-home-u');
  assert.equal(unremapEncodedDir('-opt-other'), '-opt-other');
  const home = mkHome();
  const local = '/Users/u/termag/projects/x';
  writeClaude(home, local, 'a.jsonl', [usageLine({ cwd: local })]);
  const r = await createScanner({ home, pathRemap: { '/home/u': '/Users/u' } }).scan();
  assert.equal(r.sources.claude.buckets[0].cwdHint, '/home/u/termag/projects/x');
  assert.equal(r.sources.claude.buckets[0].dir, '-home-u-termag-projects-x');
});

test('reconciliation: days == Σ providers == Σ buckets; since prunes the response only', async () => {
  const home = mkHome();
  writeClaude(home, '/home/u/termag/projects/a', 'a.jsonl', [usageLine({ mid: 'a1', ts: '2026-09-17T23:59:59Z' }), usageLine({ mid: 'a2', ts: '2026-09-18T00:00:01Z' })]);
  writeClaude(home, '/home/u/termag/projects/b', 'b.jsonl', [usageLine({ mid: 'b1', ts: '2026-09-18T12:00:00Z', input: 1000 })]);
  const s = createScanner({ home });
  let r = await s.scan();
  assert.equal(r.schema, 2);
  assert.deepEqual(Object.keys(r.days).sort(), ['2026-09-17', '2026-09-18']);
  const sumBuckets = {};
  for (const b of r.sources.claude.buckets) for (const [d, v] of Object.entries(b.days)) sumBuckets[d] = (sumBuckets[d] || 0) + tokens(v);
  for (const [d, v] of Object.entries(r.providers.claude)) assert.equal(tokens(v), sumBuckets[d]);
  for (const [d, v] of Object.entries(r.days)) assert.equal(tokens(v), tokens(r.providers.claude[d]));
  r = await s.scan({ since: '2026-09-18' });
  assert.deepEqual(Object.keys(r.days), ['2026-09-18']);
  assert.equal(r.days['2026-09-18'].calls, 2);
  r = await s.scan();
  assert.equal(r.days['2026-09-17'].calls, 1, 'since did not prune the cache');
});

test('no ~/.claude at all → empty, no errors', async () => {
  const r = await createScanner({ home: mkHome() }).scan();
  assert.deepEqual(r.days, {});
  assert.deepEqual(r.sources.claude.errors, []);
  assert.equal(r.sources.claude.buckets.length, 0);
});

// ── pi (pi) ─────────────────────────────────────────
const { parsePiFile } = require('./usage-scanner');

function piSessionHeader(cwd, ts = '2026-10-04T06:04:46.038Z') {
  return JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: ts, cwd });
}
function piMessage({ id = 'm1', ts = '2026-10-04T06:05:13.189Z', role = 'assistant', usage, provider, model } = {}) {
  const u = usage === undefined ? { input: 100, output: 10, cacheRead: 50, cacheWrite: 5, reasoning: 3, totalTokens: 168, cost: { total: 0 } } : usage;
  const msg = { role, content: [] };
  if (provider) msg.provider = provider;
  if (model) msg.model = model;
  if (u) msg.usage = u;
  return JSON.stringify({ type: 'message', id, parentId: null, timestamp: ts, message: msg });
}
function piUsageEntry({ id = 'u1', ts = '2026-10-04T06:08:00.000Z', input = 0, output = 0, cacheRead = 500, cacheWrite = 0, reasoning = 0 } = {}) {
  return JSON.stringify({ type: 'usage', id, parentId: null, timestamp: ts, kind: 'cache_warm', usage: { input, output, cacheRead, cacheWrite, reasoning, totalTokens: input + output + cacheRead + cacheWrite, cost: { total: 0 } } });
}
function writePi(home, cwd, file, lines) {
  const dir = path.join(home, '.pi', 'agent', 'sessions', encodeClaudeDir(cwd)); // dir name is opaque to the scanner
  fs.mkdirSync(dir, { recursive: true });
  const full = path.join(dir, file);
  fs.writeFileSync(full, lines.join('\n') + '\n');
  return full;
}

test('pi: cwdHint from the session header; usage summed with cacheWrite→cacheCreate and reasoning tagged', () => {
  const r = parsePiFile([
    piSessionHeader('/home/u/termag/projects/p'),
    piMessage({ id: 'm1' }),
    piMessage({ id: 'm2', ts: '2026-10-05T01:00:00Z' }),
  ].join('\n'));
  assert.equal(r.cwdHint, '/home/u/termag/projects/p');
  assert.deepEqual(r.days['2026-10-04'], { input: 100, output: 10, cacheRead: 50, cacheCreate: 5, cacheCreate1h: 0, reasoning: 3, calls: 1 });
  assert.equal(r.days['2026-10-05'].calls, 1);
});

test('pi: dedupe by entry id; usage entries (cache_warm) count; messages without usage do not', () => {
  const r = parsePiFile([
    piSessionHeader('/home/u/p'),
    piMessage({ id: 'm1' }),
    piMessage({ id: 'm1' }),               // duplicate id → counted once
    piMessage({ id: 'm2', usage: null }),  // no usage → not a call
    piUsageEntry({ id: 'w1' }),
  ].join('\n'));
  const d = r.days['2026-10-04'];
  assert.equal(d.calls, 2);
  assert.equal(d.cacheRead, 50 + 500);
});

test('pi: scan reports provider pi, buckets keyed by session cwd (not the dir name)', async () => {
  const home = mkHome();
  writePi(home, '/home/u/termag/projects/p', 's1.jsonl', [piSessionHeader('/home/u/termag/projects/p'), piMessage({ id: 'm1' })]);
  writePi(home, '/home/u/termag/projects/q', 's2.jsonl', [piSessionHeader('/home/u/termag/projects/q'), piMessage({ id: 'm9' })]);
  const r = await createScanner({ home }).scan();
  const cwds = r.sources.pi.buckets.map(b => b.cwdHint).sort();
  assert.deepEqual(cwds, ['/home/u/termag/projects/p', '/home/u/termag/projects/q']);
  assert.equal(r.providers.pi['2026-10-04'].calls, 2);
  assert.equal(r.providers.pi['2026-10-04'].reasoning, 6);
  assert.equal(r.providers.pi['2026-10-04'].output, 20);
  assert.deepEqual(r.sources.pi.errors, []);
});

// ── per-model split ──────────────────────────────────────────
const { _internals: { modelList } } = require('./usage-scanner');
const byModel = (models) => Object.fromEntries(Object.values(models).map(m => [`${m.backend}|${m.model}`, m.days]));

test('claude: usage is split by message.model after dedupe; a line without one is model ""', () => {
  const r = parseClaudeFile([
    usageLine({ req: 'r1', mid: 'a', model: 'claude-opus-5-5' }),
    usageLine({ req: 'r1', mid: 'a', model: 'claude-opus-5-5' }), // same response, second content block
    usageLine({ req: 'r2', mid: 'b', model: 'us.anthropic.claude-sonnet-5-5', input: 7 }),
    usageLine({ req: 'r3', mid: 'c' }),
  ].join('\n'));
  const m = byModel(r.models);
  assert.deepEqual(Object.keys(m).sort(), ['|', '|claude-opus-5-5', '|us.anthropic.claude-sonnet-5-5']);
  assert.equal(m['|claude-opus-5-5']['2026-09-18'].calls, 1);
  assert.equal(m['|us.anthropic.claude-sonnet-5-5']['2026-09-18'].input, 7);
  const sum = Object.values(m).reduce((a, d) => a + tokens(d['2026-09-18']), 0);
  assert.equal(sum, tokens(r.days['2026-09-18']));
});

test('codex: token_count events go to the model of the latest turn_context', () => {
  const tc = (model) => JSON.stringify({ type: 'turn_context', timestamp: '2026-09-18T10:00:00Z', payload: { model } });
  const tok = (input) => JSON.stringify({ type: 'event_msg', timestamp: '2026-09-18T10:00:01Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 1, cached_input_tokens: 10 } } } });
  const r = parseCodexFile([
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/home/u/p' } }),
    tok(1), tc('gpt-5.5'), tok(2), tok(3), tc('gpt-5.5-mini'), tok(4),
  ].join('\n'));
  const m = byModel(r.models);
  assert.equal(m['|']['2026-09-18'].input, 1);
  assert.equal(m['|gpt-5.5']['2026-09-18'].input, 5);
  assert.equal(m['|gpt-5.5-mini']['2026-09-18'].calls, 1);
});

test('codex: cache writes (cache_write_input_tokens) are kept as cacheCreate, input left gross as Codex reports it', () => {
  // The two measured Ergo requests (fixtures/codex/ergo-default-usage.json), as rollout token_count events.
  const tok = (u) => JSON.stringify({ type: 'event_msg', timestamp: '2026-12-02T10:00:01Z', payload: { type: 'token_count', info: { last_token_usage: u } } });
  const r = parseCodexFile([
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/home/u/p', model_provider: 'amazon-bedrock-runtime' } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-02T10:00:00Z', payload: { model: 'us.amazon.ergo-1.0' } }),
    tok({ input_tokens: 10095, cached_input_tokens: 0, cache_write_input_tokens: 10091, output_tokens: 171, reasoning_output_tokens: 73 }),
    tok({ input_tokens: 10319, cached_input_tokens: 10091, cache_write_input_tokens: 224, output_tokens: 13, reasoning_output_tokens: 11 }),
    tok({ input_tokens: 5, output_tokens: 1 }), // a backend that reports no writes
  ].join('\n'));
  const d = byModel(r.models)['bedrock|us.amazon.ergo-1.0']['2026-12-02'];
  assert.deepEqual({ input: d.input, cacheRead: d.cacheRead, cacheCreate: d.cacheCreate, output: d.output }, { input: 20419, cacheRead: 10091, cacheCreate: 10315, output: 185 });
});

// ── the Claude entry's backend ─────────────────────────────────
test('claude: a Fireworks model id is backend fireworks; other models take the resolved default', () => {
  const lines = [
    usageLine({ req: 'r1', mid: 'a', model: 'accounts/fireworks/models/glm-5p3-flash' }),
    usageLine({ req: 'r2', mid: 'b', model: 'claude-opus-5-5' }),
    usageLine({ req: 'r3', mid: 'c' }),
  ].join('\n');
  const m = byModel(parseClaudeFile(lines, 'bedrock').models);
  assert.deepEqual(Object.keys(m).sort(), ['bedrock|', 'bedrock|claude-opus-5-5', 'fireworks|accounts/fireworks/models/glm-5p3-flash']);
  // Any account's Fireworks id is a Fireworks model (models/ or routers/).
  const other = parseClaudeFile(usageLine({ req: 'r4', mid: 'd', model: 'accounts/someone-else/routers/big-model' }), 'bedrock').models;
  assert.deepEqual(Object.keys(byModel(other)), ['fireworks|accounts/someone-else/routers/big-model']);
  // Nexus Auto's documented id is a Fireworks model too.
  const auto = parseClaudeFile(usageLine({ req: 'r5', mid: 'e', model: 'auto' }), 'bedrock').models;
  assert.deepEqual(Object.keys(byModel(auto)), ['fireworks|auto']);
});

test('codex: the backend is the config.toml default; a custom provider is custom', () => {
  const toml = (s) => (p) => { if (p.endsWith('config.toml')) return s; throw new Error('no'); };
  assert.equal(codexDefaultBackend({ readFileSync: toml('model = "gpt-5.5"\n') }), 'openai');
  assert.equal(codexDefaultBackend({ readFileSync: toml('model_provider = "openai"\n') }), 'openai');
  assert.equal(codexDefaultBackend({ readFileSync: toml('model_provider = "my-gateway"\n') }), 'custom');
  assert.equal(codexDefaultBackend({ readFileSync: toml("model_provider = 'my-gateway'\n") }), 'custom');
  // A termag chat's Bedrock providers (chat-runner.js codexConfig) are bedrock; Vercel's is vercel.
  assert.equal(codexDefaultBackend({ readFileSync: toml('model_provider = "amazon-bedrock-runtime"\n') }), 'bedrock');
  assert.equal(codexDefaultBackend({ readFileSync: toml('model_provider = "termag-bedrock-ergo"\n') }), 'bedrock');
  assert.equal(codexDefaultBackend({ readFileSync: toml('model_provider = "vercel"\n') }), 'vercel');
  // Either quote style may contain the other.
  assert.equal(codexDefaultBackend({ readFileSync: toml("model_provider = \"openai's gateway\"\n") }), 'custom');
  assert.equal(codexDefaultBackend({ readFileSync: toml("model_provider = 'say \"openai\" twice'\n") }), 'custom');
  assert.equal(codexDefaultBackend({ readFileSync: toml('  model_provider = "my-gateway"\n') }), 'custom');
  assert.equal(codexDefaultBackend({ readFileSync: toml('  model_provider = \'my-gateway\'\n') }), 'custom');
  // A provider named inside a profile table is not the top-level default.
  assert.equal(codexDefaultBackend({ readFileSync: toml('[profiles.work]\nmodel_provider = "my-gateway"\n') }), 'openai');
  // No config at all: the default provider.
  assert.equal(codexDefaultBackend({ readFileSync: () => { throw new Error('no'); } }), 'openai');
  const lines = [
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/home/u/p' } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-09-18T10:00:00Z', payload: { model: 'gpt-5.5' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-09-18T10:00:01Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } } } }),
  ].join('\n');
  assert.deepEqual(Object.keys(byModel(parseCodexFile(lines, 'openai').models)), ['openai|gpt-5.5']);
});

test('claudeDefaultBackend: the settings env outranks the shell, even empty; the known order', () => {
  const read = (json) => (p) => { if (p.endsWith('settings.json')) return json; throw new Error('no'); };
  const bedrock = { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BEDROCK_BASE_URL: 'https://gateway' };
  assert.equal(claudeDefaultBackend({ env: {}, readFileSync: read(JSON.stringify({ env: bedrock })) }), 'bedrock');
  // The settings' env outranks the shell only where it names the key; a
  // settings file without it reads the shell's, as Claude Code does.
  assert.equal(claudeDefaultBackend({ env: bedrock, readFileSync: read(JSON.stringify({ env: {} })) }), 'bedrock');
  assert.equal(claudeDefaultBackend({ env: {}, readFileSync: read(JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '' } })) }), 'anthropic');
  assert.equal(claudeDefaultBackend({ env: {}, readFileSync: read(JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: 'true' } })) }), 'vertex');
  assert.equal(claudeDefaultBackend({ env: { ANTHROPIC_BASE_URL: 'https://proxy.corp' }, readFileSync: read('{}') }), 'custom');
  assert.equal(claudeDefaultBackend({ env: {}, readFileSync: read('not json') }), 'anthropic');
  // No settings file at all: the shell's alone.
  assert.equal(claudeDefaultBackend({ env: { CLAUDE_CODE_USE_BEDROCK: '1' }, readFileSync: () => { throw new Error('no'); } }), 'bedrock');
});

test('pi: backend is the message provider; cache_warm goes to the current model; model_change switches it', () => {
  const r = parsePiFile([
    piSessionHeader('/home/u/p'),
    JSON.stringify({ type: 'model_change', id: 'c1', timestamp: '2026-10-04T06:04:47Z', provider: 'fireworks', modelId: 'accounts/fireworks/models/kimi-k3' }),
    piUsageEntry({ id: 'w1', cacheRead: 500 }),
    piMessage({ id: 'm1', provider: 'broker', model: 'df-1' }),
    piUsageEntry({ id: 'w2', cacheRead: 7 }),
  ].join('\n'));
  const m = byModel(r.models);
  assert.equal(m['fireworks|accounts/fireworks/models/kimi-k3']['2026-10-04'].cacheRead, 500);
  assert.equal(m['broker|df-1']['2026-10-04'].cacheRead, 50 + 7);
  assert.equal(m['broker|df-1']['2026-10-04'].calls, 2);
});

test("pi: termag's own Fireworks provider (termag-fireworks) is backend fireworks", () => {
  const r = parsePiFile([
    piSessionHeader('/home/u/p'),
    JSON.stringify({ type: 'model_change', id: 'c1', timestamp: '2026-10-04T06:04:47Z', provider: 'termag-fireworks', modelId: 'accounts/fireworks/models/kimi-k3' }),
    piUsageEntry({ id: 'w1', cacheRead: 500 }),
    piMessage({ id: 'm1', provider: 'termag-fireworks', model: 'accounts/fireworks/models/glm-5p3' }),
  ].join('\n'));
  assert.deepEqual(Object.keys(byModel(r.models)).sort(), ['fireworks|accounts/fireworks/models/glm-5p3', 'fireworks|accounts/fireworks/models/kimi-k3']);
});

test('scan: every bucket carries models[] that sum to its days, pruned by since like days', async () => {
  const home = mkHome();
  writeClaude(home, '/home/u/termag/projects/a', 'a.jsonl', [
    usageLine({ req: 'r1', mid: 'a1', ts: '2026-09-17T10:00:00Z', model: 'claude-opus-5-5' }),
    usageLine({ req: 'r2', mid: 'a2', ts: '2026-09-18T10:00:00Z', model: 'claude-haiku-5-5' }),
  ]);
  writePi(home, '/home/u/termag/projects/q', 's.jsonl', [piSessionHeader('/home/u/termag/projects/q'), piMessage({ id: 'm1', provider: 'fireworks', model: 'accounts/fireworks/models/glm-5p3' })]);
  const s = createScanner({ home });
  let r = await s.scan();
  for (const src of Object.values(r.sources)) for (const b of src.buckets) {
    assert.ok(Array.isArray(b.models));
    for (const [date, d] of Object.entries(b.days)) {
      assert.equal(b.models.reduce((a, m) => a + (m.days[date] ? tokens(m.days[date]) : 0), 0), tokens(d));
    }
  }
  assert.deepEqual(r.sources.pi.buckets[0].models.map(m => [m.backend, m.model]), [['fireworks', 'accounts/fireworks/models/glm-5p3']]);
  r = await s.scan({ since: '2026-09-18' });
  assert.deepEqual(r.sources.claude.buckets[0].models.map(m => m.model), ['claude-haiku-5-5']);
  assert.deepEqual(modelList({}), []);
});

// ── T1: subagent logs, the 1-hour split, fileSets ──

const { SCANNER_VERSION, CAPABILITIES, parseClaudeSession } = require('./usage-scanner');
const GOLDEN = path.join(__dirname, 'fixtures', 'user-spend-golden');
const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, 'expected.json'), 'utf8'));
const pick = (d) => ({ input: d.input, output: d.output, cacheRead: d.cacheRead, cacheCreate: d.cacheCreate, cacheCreate1h: d.cacheCreate1h, calls: d.calls });
function goldenModels(r, dir) {
  const b = r.sources.claude.buckets.find(x => x.dir === dir);
  return b && { files: b.files, cwdHint: b.cwdHint, models: Object.fromEntries(b.models.map(m => [m.model, { backend: m.backend, ...pick(m.days[golden.date]) }])) };
}
const expectedModels = (ms) => Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, pick(v)]));

test('golden fixture: without subagents, the top-level files only, deduped, with the 1-hour split', async () => {
  const r = await createScanner({ home: path.join(GOLDEN, 'home') }).scan();
  assert.equal(r.subagents, false);
  for (const [dir, want] of Object.entries(golden.buckets)) {
    const got = goldenModels(r, dir);
    const w = want.mainOnly ?? want.withSubagents; // the ask clone has no subagents
    assert.equal(got.files, w.files, dir);
    assert.equal(got.cwdHint, want.cwdHint, dir);
    assert.deepEqual(Object.fromEntries(Object.entries(got.models).map(([k, v]) => [k, pick(v)])), expectedModels(w.models), dir);
  }
  assert.deepEqual(r.sources.claude.errors, []);
});

test('golden fixture: with subagents, folded into the parent bucket, a response in both files counted once', async () => {
  const r = await createScanner({ home: path.join(GOLDEN, 'home') }).scan({ subagents: true });
  assert.equal(r.subagents, true);
  assert.equal(r.scannerVersion, SCANNER_VERSION);
  for (const [dir, want] of Object.entries(golden.buckets)) {
    const got = goldenModels(r, dir);
    assert.equal(got.files, want.withSubagents.files, dir);
    assert.deepEqual(Object.fromEntries(Object.entries(got.models).map(([k, v]) => [k, pick(v)])), expectedModels(want.withSubagents.models), dir);
  }
  const fw = goldenModels(r, '-home-u--termag-subagent-threads-T1-repo').models['accounts/fireworks/models/glm-5p3-flash'];
  assert.equal(fw.backend, 'fireworks');
  // The settings.json in the fixture pins the default backend, whatever this shell says.
  assert.equal(goldenModels(r, '-home-u-termag-projects-p').models['claude-opus-5-5'].backend, 'anthropic');
  // The day total is the models' sum, the 1-hour writes included.
  const total = r.providers.claude[golden.date];
  assert.equal(total.cacheCreate1h, 700_000);
  assert.equal(total.calls, 7);
});

test('SCANNER_VERSION starts at 1 and the capabilities are usage-scan-v2 and usage-scan-codex-chats, in the hello', () => {
  assert.equal(SCANNER_VERSION, 1);
  assert.deepEqual([...CAPABILITIES], ['usage-scan-v2', 'usage-scan-codex-chats']);
  const { helloCapabilities } = require('./hello-capabilities');
  assert.ok(helloCapabilities({}).includes('usage-scan-v2'));
  assert.ok(helloCapabilities({}).includes('usage-scan-codex-chats'));
});

// ── Codex chats: each chat's own CODEX_HOME (T15) ───────────────
function goldenCodex(r) {
  return Object.fromEntries(r.sources.codex.buckets.map(b => [b.cwdHint, {
    ...(b.chatKey !== undefined ? { chatKey: b.chatKey } : {}),
    filesCount: b.fileSets[golden.date].count,
    models: Object.fromEntries(b.models.map(m => [m.model, { backend: m.backend, ...pick(m.days[golden.date]) }])),
  }]));
}
// A bucket only the chat homes hold (an automation's, T15c) is null without them; an automation's names its chat key.
const expectedCodex = (mode) => Object.fromEntries(Object.entries(golden.codex.buckets).filter(([, b]) => b[mode] !== null).map(([cwd, b]) => [cwd, {
  ...(b.chatKey !== undefined ? { chatKey: b.chatKey } : {}),
  filesCount: b[mode].filesCount,
  models: Object.fromEntries(Object.entries(b[mode].models).map(([k, v]) => [k, { backend: v.backend, ...pick(v) }])),
}]));

test('golden fixture: without codexChats, ~/.codex only (the box\'s copy of the chat thread, its first turn)', async () => {
  const r = await createScanner({ home: path.join(GOLDEN, 'home') }).scan({ subagents: true });
  assert.equal(r.codexChats, false);
  assert.deepEqual(goldenCodex(r), expectedCodex('withoutChats'));
  assert.deepEqual(r.sources.codex.errors, []);
});

test('golden fixture: with codexChats, the chat home folds into the cwd bucket, one session counted once, its own backend', async () => {
  const r = await createScanner({ home: path.join(GOLDEN, 'home') }).scan({ subagents: true, codexChats: true });
  assert.equal(r.codexChats, true);
  assert.deepEqual(goldenCodex(r), expectedCodex('withChats'));
  // Claude is untouched by the Codex fold.
  const claude = await createScanner({ home: path.join(GOLDEN, 'home') }).scan({ subagents: true });
  assert.deepEqual(r.sources.claude.buckets, claude.sources.claude.buckets);
  assert.deepEqual(r.sources.codex.errors, []);
});

function writeRollout(dir, name, lines) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
}
const codexMeta = (id, cwd) => ({ type: 'session_meta', timestamp: '2026-09-18T10:00:00Z', payload: { id, cwd } });
const codexTok = (input, ts = '2026-09-18T10:00:01Z') => ({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 1, cached_input_tokens: 0 } } } });

test('codex chats: automations\' homes count too; each home\'s config sets its backend; off again, they leave the cache', async () => {
  const home = mkHome();
  const day = ['sessions', '2026', '09', '18'];
  const chat = path.join(home, '.termag', 'chats', 'codex', 'c1', 'home');
  const auto = path.join(home, '.termag', 'chats', 'automations', 'codex', 'a1', 'home');
  fs.mkdirSync(chat, { recursive: true });
  fs.writeFileSync(path.join(chat, 'config.toml'), 'model_provider = "amazon-bedrock-runtime"\n');
  writeRollout(path.join(chat, ...day), 'rollout-x-aaaa.jsonl', [codexMeta('aaaa', '/home/u/p'), codexTok(5)]);
  writeRollout(path.join(auto, ...day), 'rollout-x-bbbb.jsonl', [codexMeta('bbbb', '/home/u/p'), codexTok(7)]);
  const s = createScanner({ home });
  const r = await s.scan({ codexChats: true });
  assert.equal(r.providers.codex['2026-09-18'].input, 12);
  const [b] = r.sources.codex.buckets;
  assert.deepEqual(b.models.map(m => [m.backend, m.days['2026-09-18'].input]).sort(), [['bedrock', 5], ['openai', 7]]);
  assert.equal(b.fileSets['2026-09-18'].count, 2);
  // Shared with a regular chat's rollout, the bucket names no automation: the chat's tokens are not a1's (T15c).
  assert.equal(b.chatKey, undefined);
  // A rescan reads nothing again; without the field the chat homes leave the cache.
  const again = await s.scan({ codexChats: true });
  assert.equal(again.sources.codex.stats.cached, 2);
  const off = await s.scan({});
  assert.deepEqual(off.providers.codex, {});
  assert.equal([...s._cache.keys()].filter(k => k.includes('.termag')).length, 0);
});

test('codex chats: a bucket names its automation\'s chat key only when all its rollouts are in that one home (T15c)', async () => {
  const home = mkHome();
  const day = ['sessions', '2026', '09', '18'];
  const homeOf = (key) => path.join(home, '.termag', 'chats', 'automations', 'codex', key, 'home');
  const ws = (key) => path.join(homeOf(key), 'workspace');
  writeRollout(path.join(homeOf('pa--wa'), ...day), 'rollout-x-a1.jsonl', [codexMeta('a1', ws('pa--wa')), codexTok(3)]);
  writeRollout(path.join(homeOf('pa--wa'), ...day), 'rollout-x-a2.jsonl', [codexMeta('a2', ws('pa--wa')), codexTok(4)]);
  // Two automations whose rollouts share a cwd: neither key.
  writeRollout(path.join(homeOf('pb--wb'), ...day), 'rollout-x-b1.jsonl', [codexMeta('b1', '/home/u/shared'), codexTok(1)]);
  writeRollout(path.join(homeOf('pc--wc'), ...day), 'rollout-x-c1.jsonl', [codexMeta('c1', '/home/u/shared'), codexTok(1)]);
  // A pane rollout in ~/.codex: no key.
  writeRollout(path.join(home, '.codex', ...day), 'rollout-x-p1.jsonl', [codexMeta('p1', '/home/u/p'), codexTok(2)]);
  const r = await createScanner({ home }).scan({ codexChats: true });
  const keys = Object.fromEntries(r.sources.codex.buckets.map(b => [b.cwdHint, b.chatKey]));
  assert.deepEqual(keys, { [ws('pa--wa')]: 'pa--wa', '/home/u/shared': undefined, '/home/u/p': undefined });
  // Off, automation homes are not read at all.
  const off = await createScanner({ home }).scan({});
  assert.deepEqual(off.sources.codex.buckets.map(b => [b.cwdHint, b.chatKey]), [['/home/u/p', undefined]]);
});

test('codex chats: one session id in two homes counts once, the longer file; a file without an id is never deduped', async () => {
  const home = mkHome();
  const day = ['sessions', '2026', '09', '18'];
  writeRollout(path.join(home, '.codex', ...day), 'rollout-x-dup.jsonl', [codexMeta('dup', '/home/u/p'), codexTok(1)]);
  writeRollout(path.join(home, '.termag', 'chats', 'codex', 'c1', 'home', ...day), 'rollout-x-dup.jsonl', [codexMeta('dup', '/home/u/p'), codexTok(1), codexTok(2)]);
  writeRollout(path.join(home, '.codex', ...day), 'rollout-x-none1.jsonl', [{ type: 'session_meta', payload: { cwd: '/home/u/p' } }, codexTok(10)]);
  writeRollout(path.join(home, '.codex', ...day), 'rollout-x-none2.jsonl', [{ type: 'session_meta', payload: { cwd: '/home/u/p' } }, codexTok(10)]);
  const r = await createScanner({ home }).scan({ codexChats: true });
  assert.equal(r.providers.codex['2026-09-18'].input, 1 + 2 + 10 + 10);
  assert.equal(r.providers.codex['2026-09-18'].calls, 4);
  // Every file on disk is in the day's set, the duplicate too.
  assert.equal(r.sources.codex.buckets[0].fileSets['2026-09-18'].count, 4);
});

test('codex: a file\'s set dates are every timestamped line\'s, counted or not', () => {
  const r = parseCodexFile([
    JSON.stringify({ type: 'session_meta', timestamp: '2026-09-17T23:59:00Z', payload: { id: 's', cwd: '/p' } }),
    JSON.stringify(codexTok(1, '2026-09-18T00:00:01Z')),
  ].join('\n'));
  assert.equal(r.sessionId, 's');
  assert.deepEqual(r.fileDates, ['2026-09-17', '2026-09-18']);
  assert.deepEqual(Object.keys(r.days), ['2026-09-18']);
});

test('1-hour split: read from cache_creation, never more than the write, absent means all 5-minute', () => {
  const line = (cc, split, mid) => JSON.stringify({ timestamp: '2026-12-02T10:00:00Z', requestId: 'r', message: { id: mid, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: cc, ...(split === undefined ? {} : { cache_creation: split }) } } });
  const r = parseClaudeFile([
    line(100, { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 }, 'a'),
    line(100, undefined, 'b'),
    line(10, { ephemeral_1h_input_tokens: 999 }, 'c'),
    line(10, { ephemeral_1h_input_tokens: 'x' }, 'd'),
  ].join('\n'));
  assert.equal(r.days['2026-12-02'].cacheCreate, 220);
  assert.equal(r.days['2026-12-02'].cacheCreate1h, 70);
});

test('a session dir whose main file is gone still counts its subagents; a dir without subagents/ is not one', async () => {
  const home = mkHome();
  const cwd = '/home/u/termag/projects/p';
  const dir = path.join(home, '.claude', 'projects', encodeClaudeDir(cwd));
  fs.mkdirSync(path.join(dir, 'gone', 'subagents'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tool-results'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'gone', 'subagents', 'agent-x.jsonl'), usageLine({ mid: 'x1', cwd }) + '\n');
  fs.writeFileSync(path.join(dir, 'gone', 'subagents', 'notes.txt'), 'not a log');
  const r = await createScanner({ home }).scan({ subagents: true });
  assert.equal(r.sources.claude.buckets.length, 1);
  assert.equal(r.providers.claude['2026-09-18'].calls, 1);
  assert.deepEqual(r.sources.claude.errors, []);
});

test('session cache: a subagent file growing reparses its session; each mode has its own entry', async () => {
  const home = mkHome();
  const cwd = '/home/u/termag/projects/p';
  writeClaude(home, cwd, 's.jsonl', [usageLine({ mid: 'm1', cwd })]);
  const sub = path.join(home, '.claude', 'projects', encodeClaudeDir(cwd), 's', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), usageLine({ mid: 'm2', cwd }) + '\n');
  const s = createScanner({ home });
  let r = await s.scan({ subagents: true });
  assert.deepEqual([r.sources.claude.stats.files, r.sources.claude.stats.reparsed, r.sources.claude.stats.cached], [2, 2, 0]);
  assert.equal(r.providers.claude['2026-09-18'].calls, 2);
  r = await s.scan({ subagents: true });
  assert.deepEqual([r.sources.claude.stats.reparsed, r.sources.claude.stats.cached], [0, 2]);
  fs.appendFileSync(path.join(sub, 'agent-a.jsonl'), usageLine({ mid: 'm3', cwd }) + '\n');
  r = await s.scan({ subagents: true });
  assert.equal(r.sources.claude.stats.reparsed, 2);
  assert.equal(r.providers.claude['2026-09-18'].calls, 3);
  // Without the field the same box reads the main file only, from its own cache entry.
  r = await s.scan();
  assert.equal(r.providers.claude['2026-09-18'].calls, 1);
  assert.equal(s._cache.size, 1, 'the subagent-mode entry was not live in this scan and is evicted');
});

test('parseClaudeSession: one dedupe set across the files; fileDates holds every timestamped line, counted or not', () => {
  const r = parseClaudeSession([
    { name: 'a.jsonl', content: [usageLine({ mid: 'm1' }), JSON.stringify({ type: 'user', timestamp: '2026-09-17T08:00:00Z' })].join('\n') },
    { name: 'a/subagents/x.jsonl', content: [usageLine({ mid: 'm1' }), usageLine({ mid: 'm2', ts: '2026-09-19T00:00:00Z' })].join('\n') },
  ]);
  assert.equal(r.days['2026-09-18'].calls, 1);
  assert.equal(r.days['2026-09-19'].calls, 1);
  assert.equal(r.days['2026-09-17'], undefined);
  assert.deepEqual(r.fileDates, { 'a.jsonl': ['2026-09-17', '2026-09-18'], 'a/subagents/x.jsonl': ['2026-09-18', '2026-09-19'] });
});

test('fileSets: per day, the files with a line that day; a pruned file changes the hash, a recount does not', async () => {
  const home = mkHome();
  const cwd = '/home/u/termag/projects/p';
  writeClaude(home, cwd, 'a.jsonl', [usageLine({ mid: 'a1', cwd })]);
  const b = writeClaude(home, cwd, 'b.jsonl', [usageLine({ mid: 'b1', cwd }), usageLine({ mid: 'b2', cwd, ts: '2026-09-19T01:00:00Z' })]);
  const s = createScanner({ home });
  const first = (await s.scan()).sources.claude.buckets[0].fileSets;
  assert.equal(first['2026-09-18'].count, 2);
  assert.equal(first['2026-09-19'].count, 1);
  assert.match(first['2026-09-18'].hash, /^[0-9a-f]{32}$/);
  // The same files with different content (a line that no longer counts) keep the hash.
  fs.writeFileSync(b, [JSON.stringify({ type: 'user', timestamp: '2026-09-18T10:00:00Z' }), usageLine({ mid: 'b2', cwd, ts: '2026-09-19T01:00:00Z' })].join('\n') + '\n');
  const recount = (await s.scan()).sources.claude.buckets[0].fileSets;
  assert.deepEqual(recount['2026-09-18'], first['2026-09-18']);
  fs.unlinkSync(b);
  const pruned = (await s.scan()).sources.claude.buckets[0].fileSets;
  assert.equal(pruned['2026-09-18'].count, 1);
  assert.notEqual(pruned['2026-09-18'].hash, first['2026-09-18'].hash);
  assert.equal(pruned['2026-09-19'], undefined);
  // `since` trims fileSets with the days.
  const trimmed = (await s.scan({ since: '2026-09-19' })).sources.claude.buckets[0];
  assert.deepEqual(trimmed.fileSets, {});
});

test('session cache: a member that stats but cannot be read is not cached, so the next scan reports it again', { skip: process.getuid && process.getuid() === 0 }, async () => {
  const home = mkHome();
  const cwd = '/home/u/termag/projects/p';
  writeClaude(home, cwd, 's.jsonl', [usageLine({ mid: 'm1', cwd })]);
  const sub = path.join(home, '.claude', 'projects', encodeClaudeDir(cwd), 's', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const locked = path.join(sub, 'agent-a.jsonl');
  fs.writeFileSync(locked, usageLine({ mid: 'm2', cwd }) + '\n');
  fs.chmodSync(locked, 0o000);
  const s = createScanner({ home });
  for (let i = 0; i < 2; i++) {
    const r = await s.scan({ subagents: true });
    assert.equal(r.sources.claude.errors.length, 1, `scan ${i + 1} reports the unreadable file`);
    assert.equal(r.sources.claude.errors[0].dir, encodeClaudeDir(cwd));
  }
  fs.chmodSync(locked, 0o644);
  const r = await s.scan({ subagents: true });
  assert.deepEqual(r.sources.claude.errors, []);
  assert.equal(r.providers.claude['2026-09-18'].calls, 2);
});

// ── a backend switch never relabels a chat's history (Devin on #2517) ──
test('codex: a rollout\'s own session_meta model_provider is its backend; the config only when it names none', () => {
  for (const [provider, backend] of [['amazon-bedrock-runtime', 'bedrock'], ['termag-bedrock-ergo', 'bedrock'], ['vercel', 'vercel'], ['fireworks', 'fireworks'], ['openai', 'openai'], ['my-gateway', 'custom']]) {
    assert.equal(codexProviderBackend(provider), backend, provider);
    const r = parseCodexFile([JSON.stringify({ ...codexMeta('s', '/p'), payload: { id: 's', cwd: '/p', model_provider: provider } }), JSON.stringify(codexTok(1))].join('\n'), 'custom');
    assert.deepEqual(Object.keys(byModel(r.models)), [`${backend}|`], provider);
    assert.equal(r.backendFromConfig, false);
  }
  const none = parseCodexFile([JSON.stringify(codexMeta('s', '/p')), JSON.stringify(codexTok(1))].join('\n'), 'vercel');
  assert.deepEqual(Object.keys(byModel(none.models)), ['vercel|']);
  assert.equal(none.backendFromConfig, true);
});

test('codex chats: Bedrock-era rollouts stay on bedrock after the chat switched to Vercel and its config.toml says so', async () => {
  const home = mkHome();
  const chat = path.join(home, '.termag', 'chats', 'codex', 'p1--w1', 'home');
  const day = path.join(chat, 'sessions', '2026', '09', '18');
  const meta = (id, provider) => ({ type: 'session_meta', timestamp: '2026-09-18T10:00:00Z', payload: { id, cwd: '/home/u/p', model_provider: provider } });
  writeRollout(day, 'rollout-a-bed1.jsonl', [meta('bed1', 'amazon-bedrock-runtime'), codexTok(100)]);
  writeRollout(day, 'rollout-b-bed2.jsonl', [meta('bed2', 'amazon-bedrock-runtime'), codexTok(200)]);
  writeRollout(day, 'rollout-c-ver1.jsonl', [meta('ver1', 'vercel'), codexTok(7)]);
  // The switch rewrote the home's one config for every earlier rollout (chat-runner.js codexChatHome).
  fs.writeFileSync(path.join(chat, 'config.toml'), 'model_provider = "vercel"\n');
  const r = await createScanner({ home }).scan({ codexChats: true });
  const [b] = r.sources.codex.buckets;
  assert.deepEqual(b.models.map(m => [m.backend, m.days['2026-09-18'].input]).sort(), [['bedrock', 300], ['vercel', 7]]);
  assert.equal(r.sources.codex.stats.backendFromConfig, 0);
});

test("codex: ~/.codex's rollouts take ~/.codex's config, not the agent's $CODEX_HOME (row 3)", async () => {
  const home = mkHome();
  const other = path.join(home, 'elsewhere');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'config.toml'), 'model_provider = "vercel"\n');
  const day = path.join(home, '.codex', 'sessions', '2026', '09', '18');
  // No provider in session_meta, so the rollout's backend is the config's.
  writeRollout(day, 'rollout-a-x1.jsonl', [{ type: 'session_meta', timestamp: '2026-09-18T10:00:00Z', payload: { id: 'x1', cwd: '/home/u/p' } }, codexTok(5)]);
  const was = process.env.CODEX_HOME;
  process.env.CODEX_HOME = other;
  try {
    const noConfig = await createScanner({ home }).scan();
    assert.deepEqual(noConfig.sources.codex.buckets[0].models.map(m => m.backend), ['openai']);
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model_provider = "amazon-bedrock-runtime"\n');
    const withConfig = await createScanner({ home }).scan();
    assert.deepEqual(withConfig.sources.codex.buckets[0].models.map(m => m.backend), ['bedrock']);
  } finally {
    if (was === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = was;
  }
});

// ── T12: hour rows (the last 72 hours, per model) ───────────────
const { HOUR_WINDOW_HOURS, _internals: { utcHour, hourWindowStart } } = require('./usage-scanner');

test('hours: each model of a Claude, Codex and pi bucket splits its days by UTC hour, deduped like days', async () => {
  const home = mkHome();
  writeClaude(home, '/home/u/termag/projects/a', 'a.jsonl', [
    usageLine({ req: 'r1', mid: 'a1', ts: '2026-12-04T09:10:00Z', model: 'claude-opus-5-5' }),
    usageLine({ req: 'r1', mid: 'a1', ts: '2026-12-04T09:10:01Z', model: 'claude-opus-5-5' }), // the same response's second block
    usageLine({ req: 'r2', mid: 'a2', ts: '2026-12-04T09:59:59Z', model: 'claude-opus-5-5' }),
    usageLine({ req: 'r3', mid: 'a3', ts: '2026-12-04T10:00:00Z', model: 'claude-opus-5-5' }),
    usageLine({ req: 'r4', mid: 'a4', ts: '2026-12-04T10:30:00Z', model: 'claude-haiku-5-5' }),
  ]);
  writePi(home, '/home/u/termag/projects/q', 's.jsonl', [
    piSessionHeader('/home/u/termag/projects/q', '2026-12-04T08:00:00Z'),
    piMessage({ id: 'm1', ts: '2026-12-04T08:05:00Z', provider: 'fireworks', model: 'accounts/fireworks/models/glm-5p3' }),
  ]);
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '04');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'rollout-1.jsonl'), [
    JSON.stringify({ timestamp: '2026-12-04T07:00:00Z', type: 'session_meta', payload: { id: 'c1', cwd: '/home/u/termag/projects/c' } }),
    JSON.stringify({ timestamp: '2026-12-04T07:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.5' } }),
    JSON.stringify({ timestamp: '2026-12-04T07:20:00Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 40, output_tokens: 4 } } } }),
  ].join('\n') + '\n');
  const r = await createScanner({ home, now: () => Date.parse('2026-12-04T11:00:00Z') }).scan();
  assert.equal(r.hoursSince, '2026-12-01T12');
  const claude = Object.fromEntries(r.sources.claude.buckets[0].models.map(m => [m.model, m]));
  assert.deepEqual(Object.keys(claude['claude-opus-5-5'].hours).sort(), ['2026-12-04T09', '2026-12-04T10']);
  assert.equal(claude['claude-opus-5-5'].hours['2026-12-04T09'].calls, 2);
  assert.equal(tokens(claude['claude-opus-5-5'].hours['2026-12-04T09']), 2 * 135);
  assert.equal(claude['claude-opus-5-5'].hours['2026-12-04T10'].calls, 1);
  assert.deepEqual(Object.keys(claude['claude-haiku-5-5'].hours), ['2026-12-04T10']);
  // Per model, the hours add up to the day.
  for (const m of Object.values(claude)) assert.equal(Object.values(m.hours).reduce((a, d) => a + tokens(d), 0), tokens(m.days['2026-12-04']));
  assert.deepEqual(r.sources.pi.buckets[0].models[0].hours, { '2026-12-04T08': { input: 100, output: 10, cacheRead: 50, cacheCreate: 5, cacheCreate1h: 0, reasoning: 3, calls: 1 } });
  assert.equal(r.sources.codex.buckets[0].models[0].hours['2026-12-04T07'].input, 40);
  // vibe names no call times: no hours.
  assert.deepEqual(r.sources.mistral.buckets[0].models, []);
});

test('hours: only the last 72 hours, the current one included; a model with only older hours has none; days are untouched', async () => {
  const home = mkHome();
  writeClaude(home, '/home/u/termag/projects/a', 'a.jsonl', [
    usageLine({ req: 'r1', mid: 'a1', ts: '2026-12-01T11:59:59Z', model: 'claude-fable-5-2' }), // 72 h + 1 s before the hour's start
    usageLine({ req: 'r2', mid: 'a2', ts: '2026-12-01T12:00:00Z', model: 'claude-opus-5-5' }), // the window's first hour
    usageLine({ req: 'r3', mid: 'a3', ts: '2026-12-04T11:30:00Z', model: 'claude-opus-5-5' }), // the current hour
  ]);
  let clock = Date.parse('2026-12-04T11:45:00Z');
  const s = createScanner({ home, now: () => clock });
  let r = await s.scan();
  assert.equal(HOUR_WINDOW_HOURS, 72);
  const models = (res) => Object.fromEntries(res.sources.claude.buckets[0].models.map(m => [m.model, m]));
  assert.deepEqual(Object.keys(models(r)['claude-opus-5-5'].hours), ['2026-12-01T12', '2026-12-04T11']);
  assert.equal(models(r)['claude-fable-5-2'].hours, undefined);
  assert.equal(models(r)['claude-fable-5-2'].days['2026-12-01'].calls, 1);
  // An hour later the same cached parse reports one hour fewer.
  clock += 3_600_000;
  r = await s.scan();
  assert.equal(r.sources.claude.stats.cached, 1);
  assert.deepEqual(Object.keys(models(r)['claude-opus-5-5'].hours), ['2026-12-04T11']);
  assert.equal(models(r)['claude-opus-5-5'].days['2026-12-01'].calls, 1);
});

test('hours: subagent logs fold in with the session, one dedupe set; utcHour and hourWindowStart', async () => {
  const home = mkHome();
  writeClaude(home, '/home/u/termag/projects/a', 's1.jsonl', [usageLine({ req: 'r1', mid: 'a1', ts: '2026-12-04T09:00:00Z', model: 'claude-opus-5-5' })]);
  const sub = path.join(home, '.claude', 'projects', encodeClaudeDir('/home/u/termag/projects/a'), 's1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-x.jsonl'), [
    usageLine({ req: 'r1', mid: 'a1', ts: '2026-12-04T09:00:00Z', model: 'claude-opus-5-5' }), // also in the main file
    usageLine({ req: 'r9', mid: 'a9', ts: '2026-12-04T10:15:00Z', model: 'claude-opus-5-5' }),
  ].join('\n') + '\n');
  const s = createScanner({ home, now: () => Date.parse('2026-12-04T12:00:00Z') });
  const hours = async (opts) => (await s.scan(opts)).sources.claude.buckets[0].models[0].hours;
  assert.deepEqual(Object.fromEntries(Object.entries(await hours({})).map(([h, d]) => [h, d.calls])), { '2026-12-04T09': 1 });
  assert.deepEqual(Object.fromEntries(Object.entries(await hours({ subagents: true })).map(([h, d]) => [h, d.calls])), { '2026-12-04T09': 1, '2026-12-04T10': 1 });
  assert.equal(utcHour('2026-12-04T23:59:59.999-08:00'), '2026-12-05T07');
  assert.equal(utcHour('not a time'), null);
  assert.equal(hourWindowStart(Date.parse('2026-12-04T00:00:00Z')), '2026-12-01T01');
});
