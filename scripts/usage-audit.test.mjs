// node --test scripts/usage-audit.test.mjs (.github/workflows/usage-audit.yml)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'usage-audit.mjs');
const run = (...a) => spawnSync(process.execPath, [script, ...a], { encoding: 'utf8' });

test('the fixture reconciles to the expected dollars', () => {
  const out = mkdtempSync(join(tmpdir(), 'usage-audit-'));
  try {
    const r = run('--home', join(here, 'usage-audit/fixture/home'), '--out', out, '--now', '2026-12-03T00:00:00Z', '--self-thread', 'none');
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
    const want = JSON.parse(readFileSync(join(here, 'usage-audit/expected.json'), 'utf8'));
    const day = summary.windows.last30.days.find((d) => d.day === want.day);
    for (const k of ['calls', 'truth', 'ledger', 'rateCard', 'oneHour', 'subagents', 'askClone']) assert.ok(Math.abs(day[k] - want[k]) < 0.005, `${k}: ${day[k]} vs ${want[k]}`);
    assert.equal(summary.inventory.dupSkipped, want.dupSkipped);
    assert.equal(summary.inventory.crossFileDupKeys, 1); // the response repeated in the session's subagent log
    // the no-cwd ask clone is found from its encoded directory name ("--" is "/."), and pi's reasoning tokens count as output
    const csv = readFileSync(join(out, 'per-day-detail.csv'), 'utf8');
    assert.match(csv, /\(ask clone\),ask-T2,/);
    assert.match(csv, /kimi-k3,main,[^\n]*,3\n/);
    // Codex's cached tokens are carved out of its input, not added to it
    assert.match(csv, /gpt-6\.1-terra,main,[^\n]*,1,200000,0,800000,/);
    // pi on Self-hosted and a Fireworks router keep their tokens and price at $0 (no list price, never a fallback rate)
    assert.match(csv, /selfhost-glm,main,[^\n]*,1,0,100000,0,50000,0,50000,0,0,0\n/);
    assert.match(csv, /routers\/kimi-k3-fast,main,[^\n]*,1,0,1000000,0,0,0,0,0,0,0\n/);
    // another account's Fireworks model prices at its list rate on card A (1M GLM Flash output = $0.50), unlike a router
    assert.match(csv, /accounts\/acme\/models\/glm-5p3-flash,main,[^\n]*,1,0,1000000,0,0,0,0,0\.500000,0\.500000,/);
    // ...but card B, the ledger baseline, has no row for it and leaves it unpriced, as Admin Spend does (usdB is the last column)
    assert.match(csv, /accounts\/acme\/models\/glm-5p3-flash,main,[^\n]*,0\.500000,0\.500000,0\n/);
    // legacy turn records hold a running total: $10 then $12 is $12 (+ a current $0.50 turn)
    assert.ok(Math.abs(summary.turnLedgerByDay[want.day] - want.turnLedger) < 1e-9);
    // the plan's first output: shares in tokens
    const t = summary.windows.last30.total;
    assert.ok(Math.abs(t.subagentShareOutput - 100000 / 3401000) < 1e-9);
    assert.equal(t.subagentShareCacheWrite, 0);
    assert.equal(t.oneHourShareCacheWrite, 0.6); // the pi Self-hosted line's 50000 unknown-lifetime write is in neither bucket
    // the parts add up to the truth
    assert.ok(Math.abs(day.ledger + day.rateCard + day.oneHour + day.subagents - day.truth) < 1e-9);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

function share(rows, home = '/home/u') {
  const d = mkdtempSync(join(tmpdir(), 'usage-audit-rows-'));
  try {
    const f = join(d, 'rows.json');
    writeFileSync(f, JSON.stringify(rows));
    const r = run('--unattributed', f, '--home', home);
    return { status: r.status, out: JSON.parse(r.stdout) };
  } finally { rmSync(d, { recursive: true, force: true }); }
}

test('unattributed share: the denominator and the named exclusions', () => {
  const { status, out } = share([
    { provider: 'claude', estimated: false, projectId: 'p1', dir: '/home/u/termag/projects/a', usd: 90 },
    { provider: 'claude', estimated: false, projectId: null, dir: '/home/u/elsewhere', usd: 4 },
    { provider: 'claude-cloud', estimated: false, projectId: null, dir: '', usd: 50 },
    { provider: 'claude', estimated: true, projectId: null, dir: '/x', usd: 7 },
    { provider: 'claude', estimated: false, projectId: null, dir: '/home/u', usd: 3 },
    { provider: 'claude', estimated: false, projectId: null, dir: '/tmp/scratch', usd: 2 },
    { provider: 'claude', estimated: false, projectId: null, dir: '/tmpfoo', usd: 1 },
  ]);
  assert.equal(out.denominatorUsd, 95);
  assert.equal(out.numeratorUsd, 5);
  assert.ok(Math.abs(out.share - 5 / 95) < 1e-12);
  assert.deepEqual(out.excluded, { 'claude-cloud': 50, estimated: 7, 'home-or-tmp': 5 });
  assert.equal(status, 1); // 5.26% is over the 5% bar
});

test('unattributed share under 5% exits 0', () => {
  const { status, out } = share([
    { provider: 'claude', estimated: false, projectId: 'p', dir: '/a', usd: 99 },
    { provider: 'claude', estimated: false, projectId: null, dir: '/b', usd: 1 },
  ]);
  assert.equal(out.share, 0.01);
  assert.equal(status, 0);
});

test('unattributed share with no eligible priced rows is not measured (null, exit 2)', () => {
  const { status, out } = share([{ provider: 'claude-cloud', estimated: false, projectId: null, dir: '', usd: 5 }]);
  assert.equal(out.share, null);
  assert.equal(status, 2);
});

test('the one-hour share leaves writes with no recorded lifetime out of both buckets', () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-audit-home-'));
  const out = mkdtempSync(join(tmpdir(), 'usage-audit-out-'));
  try {
    mkdirSync(join(home, '.pi/agent/sessions'), { recursive: true });
    writeFileSync(join(home, '.pi/agent/sessions/x.jsonl'), '{"type":"session","cwd":"/home/u/termag/projects/p"}\n{"id":"a","timestamp":"2026-12-02T10:00:00Z","message":{"model":"accounts/fireworks/models/kimi-k3","usage":{"input":0,"output":1,"cacheWrite":1000}}}\n');
    const r = run('--home', home, '--out', out, '--now', '2026-12-03T00:00:00Z', '--self-thread', 'none');
    assert.equal(r.status, 0, r.stderr);
    const t = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).windows.last30.total;
    assert.equal(t.oneHourShareCacheWrite, null); // unmeasured, not 0%
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test('per-day.csv rolls up to the reconcile endpoint\'s key, (hostKey, day, provider, backend, model), in the ledger\'s spelling', () => {
  const out = mkdtempSync(join(tmpdir(), 'usage-audit-'));
  try {
    const r = run('--home', join(here, 'usage-audit/fixture/home'), '--out', out, '--now', '2026-12-03T00:00:00Z', '--self-thread', 'T2', '--host-key', 'box-1');
    assert.equal(r.status, 0, r.stderr);
    const [header, ...lines] = readFileSync(join(out, 'per-day.csv'), 'utf8').trim().split('\n');
    assert.equal(header, 'hostKey,day,provider,backend,model,calls,input,output,cacheRead,cacheCreate,cacheCreate1h,tokens,subagentTokens,usdA,usdB');
    const rows = lines.map(l => Object.fromEntries(header.split(',').map((c, i) => [c, l.split(',')[i]])));
    const keys = rows.map(x => [x.hostKey, x.day, x.provider, x.backend, x.model].join('|'));
    assert.equal(new Set(keys).size, keys.length, 'one row per key');
    assert.ok(rows.every(x => x.hostKey === 'box-1' && x.day === '2026-12-02'));
    const row = (provider, model) => rows.find(x => x.provider === provider && x.model === model);
    // A Fireworks model in Claude Code is the claude harness on the fireworks backend; the two ask clones' GLM calls
    // are one row, less the excluded self thread T2's.
    const glm = row('claude', 'accounts/fireworks/models/glm-5p3-flash');
    assert.equal(glm.backend, 'fireworks');
    assert.equal(glm.calls, '1');
    assert.ok(!rows.some(x => x.provider === 'fireworks'), 'fireworks is a backend, never a provider');
    // Codex's input is gross of its cached input, as the ledger stores it; tokens is rowTokens' total either way.
    assert.deepEqual([row('codex', 'us.openai.gpt-6.1-terra').input, row('codex', 'us.openai.gpt-6.1-terra').cacheRead, row('codex', 'us.openai.gpt-6.1-terra').tokens], ['1000000', '800000', '1000000']);
    // cacheCreate includes the 1-hour writes; subagent tokens are named, and card B (top-level only) leaves them out.
    const opus = row('claude', 'claude-opus-5-5');
    assert.deepEqual([opus.cacheCreate, opus.cacheCreate1h, opus.subagentTokens], ['1000000', '600000', '0']);
    const fable = row('claude', 'claude-fable-5-2');
    assert.deepEqual([fable.subagentTokens, fable.tokens, fable.usdB], ['100000', '100000', '0']);
    // pi is the provider pi, as the scanner reports it, on the backend its session names (Bugbot on #2581).
    assert.ok(!rows.some(x => x.provider === 'pi'));
    assert.equal(row('pi', 'accounts/fireworks/models/kimi-k3').backend, 'fireworks'); // termag-fireworks
    assert.equal(row('pi', 'selfhost-glm').backend, 'selfhost');
    // The detail keeps every project, workstream and kind.
    assert.match(readFileSync(join(out, 'per-day-detail.csv'), 'utf8'), /\(ask clone\),ask-T1,T1,0,0,/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('reads every Codex home the scanner does, a session once, and files Claude Code\'s auto under fireworks, unpriced (Devin on #2581)', () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-audit-home-'));
  const out = mkdtempSync(join(tmpdir(), 'usage-audit-out-'));
  try {
    const rollout = (id, model, inputs) => [
      { type: 'session_meta', payload: { id, cwd: '/home/u/termag/projects/p' } },
      { type: 'turn_context', payload: { model } },
      ...inputs.map((n, i) => ({ type: 'event_msg', timestamp: `2026-12-02T10:0${i}:00Z`, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: n, cached_input_tokens: 0, output_tokens: 0 } } } })),
    ].map(e => JSON.stringify(e)).join('\n') + '\n';
    const put = (dir, name, body) => { mkdirSync(join(home, dir), { recursive: true }); writeFileSync(join(home, dir, name), body); };
    const M = 'us.openai.gpt-6.1-terra';
    put('.codex/sessions/2026/12/02', 'a.jsonl', rollout('s-pane', M, [1000]));
    put('.termag/chats/codex/chat1/home/sessions/2026/12/02', 'b.jsonl', rollout('s-chat', M, [20000, 30000]));
    put('.termag/chats/automations/codex/p1--w1/home/sessions/2026/12/02', 'c.jsonl', rollout('s-auto', M, [400000]));
    // A copy of the chat's thread in another home, a prefix of it: counted once, the longer copy.
    put('.termag/chats/codex/chat2/home/sessions/2026/12/02', 'd.jsonl', rollout('s-chat', M, [20000]));
    put('.claude/projects/-home-u-termag-projects-p', 's.jsonl', JSON.stringify({ timestamp: '2026-12-02T11:00:00Z', cwd: '/home/u/termag/projects/p', requestId: 'r1', message: { id: 'm1', model: 'auto', usage: { input_tokens: 0, output_tokens: 1000000 } } }) + '\n');
    const r = run('--home', home, '--out', out, '--now', '2026-12-03T00:00:00Z', '--self-thread', 'none', '--host-key', 'box-1');
    assert.equal(r.status, 0, r.stderr);
    const [header, ...lines] = readFileSync(join(out, 'per-day.csv'), 'utf8').trim().split('\n');
    const rows = lines.map(l => Object.fromEntries(header.split(',').map((c, i) => [c, l.split(',')[i]])));
    const codex = rows.find(x => x.provider === 'codex');
    assert.deepEqual([codex.calls, codex.input], ['4', String(1000 + 20000 + 30000 + 400000)]);
    const auto = rows.find(x => x.model === 'auto');
    assert.deepEqual([auto.provider, auto.backend, auto.usdA, auto.usdB, auto.tokens], ['claude', 'fireworks', '0', '0', '1000000']);
    assert.equal(rows.filter(x => x.backend === 'bedrock' && x.provider === 'claude').length, 0);
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test('a Codex rollout\'s cache writes are cacheCreate, out of its input, at Ergo\'s rate; a Codex self thread is left out (Devin, Bugbot on #2581)', () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-audit-home-'));
  const out = mkdtempSync(join(tmpdir(), 'usage-audit-out-'));
  try {
    const rollout = (id, cwd, model, u) => [
      { type: 'session_meta', payload: { id, cwd, model_provider: 'amazon-bedrock-runtime' } }, { type: 'turn_context', payload: { model } },
      { type: 'event_msg', timestamp: '2026-12-02T10:00:00Z', payload: { type: 'token_count', info: { last_token_usage: u } } },
    ].map(e => JSON.stringify(e)).join('\n') + '\n';
    const put = (dir, name, body) => { mkdirSync(join(home, dir), { recursive: true }); writeFileSync(join(home, dir, name), body); };
    // 1M gross input: 300k reads, 200k writes, 500k fresh.
    put('.termag/chats/codex/chat1/home/sessions/2026/12/02', 'e.jsonl', rollout('s-ergo', '/home/u/termag/projects/p', 'us.amazon.ergo-1.0', { input_tokens: 1000000, cached_input_tokens: 300000, cache_write_input_tokens: 200000, output_tokens: 100000 }));
    put('.codex/sessions/2026/12/02', 'f.jsonl', rollout('s-self', '/home/u/.termag/subagent/threads/ME/repo', 'us.openai.gpt-6.1-terra', { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 0 }));
    const r = run('--home', home, '--out', out, '--now', '2026-12-03T00:00:00Z', '--self-thread', 'ME', '--host-key', 'box-1');
    assert.equal(r.status, 0, r.stderr);
    const [header, ...lines] = readFileSync(join(out, 'per-day.csv'), 'utf8').trim().split('\n');
    const rows = lines.map(l => Object.fromEntries(header.split(',').map((c, i) => [c, l.split(',')[i]])));
    assert.deepEqual(rows.map(x => x.model), ['us.amazon.ergo-1.0']); // the self thread's Codex row is left out
    const [e] = rows;
    assert.deepEqual([e.input, e.cacheRead, e.cacheCreate, e.cacheCreate1h, e.tokens], ['1000000', '300000', '200000', '0', '1100000']);
    // 500k fresh x $1.10 + 100k out x $3.30 + 300k read x $0.033 + 200k write x $1.375 = $1.1649
    assert.ok(Math.abs(Number(e.usdA) - 1.1649) < 1e-6, e.usdA);
    // The hours leave the self thread out too: only the Ergo call's dollars are in 10:00's Codex hour (Devin on #2581).
    const hours = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).hourlyUsdA;
    assert.deepEqual(Object.keys(hours), ['2026-12-02T10|codex']);
    assert.ok(Math.abs(hours['2026-12-02T10|codex'] - 1.1649) < 1e-6, String(hours['2026-12-02T10|codex']));
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test('each Codex rollout is on its own backend, as the scanner reads it, and openai prices at OpenAI\'s API list (the golden fixture\'s rows)', () => {
  const golden = join(here, '../agent/fixtures/user-spend-golden/home');
  const want = JSON.parse(readFileSync(join(here, '../agent/fixtures/user-spend-golden/expected.json'), 'utf8')).breakdown.model.rows
    .filter(m => m.provider === 'codex').map(m => [m.model, m.backend, m.usd]).sort();
  const home = mkdtempSync(join(tmpdir(), 'usage-audit-home-'));
  const out = mkdtempSync(join(tmpdir(), 'usage-audit-out-'));
  const rowsOf = (h) => {
    const r = run('--home', h, '--out', out, '--now', '2026-12-03T00:00:00Z', '--self-thread', 'none', '--host-key', 'box-1');
    assert.equal(r.status, 0, r.stderr);
    const [header, ...lines] = readFileSync(join(out, 'per-day.csv'), 'utf8').trim().split('\n');
    return lines.map(l => Object.fromEntries(header.split(',').map((c, i) => [c, l.split(',')[i]]))).filter(x => x.provider === 'codex');
  };
  try {
    // The golden fixture: a Bedrock rollout, a Vercel one (openai/gpt-6.2: its session_meta names vercel), and a pane's
    // rollout naming no provider in a ~/.codex with no config (openai; a Bedrock id, so no OpenAI list rate). As the ledger.
    const got = rowsOf(golden).map(x => [x.model, x.backend, Number(x.usdA)]).sort();
    assert.deepEqual(got.map(([m, b]) => [m, b]), want.map(([m, b]) => [m, b]));
    for (const [i, [, , usd]] of want.entries()) assert.ok(Math.abs(got[i][2] - usd) < 1e-6, `${want[i][0]}: ${got[i][2]} vs ${usd}`);
    const gpt62 = rowsOf(golden).find(x => x.model === 'openai/gpt-6.2');
    assert.deepEqual([gpt62.backend, gpt62.tokens, gpt62.usdA], ['vercel', '55000', '0']);
    // A pane on the owner's own OpenAI login (the bare slug) prices at OpenAI's list; a home's config names the backend
    // of a rollout that names none, a model_provider under a [table] doesn't count.
    const rollout = (id, provider, model, u) => [
      { type: 'session_meta', payload: { id, cwd: '/home/u/termag/projects/p', ...(provider ? { model_provider: provider } : {}) } },
      { type: 'turn_context', payload: { model } },
      { type: 'event_msg', timestamp: '2026-12-02T10:00:00Z', payload: { type: 'token_count', info: { last_token_usage: u } } },
    ].map(e => JSON.stringify(e)).join('\n') + '\n';
    const put = (dir, name, body) => { mkdirSync(join(home, dir), { recursive: true }); writeFileSync(join(home, dir, name), body); };
    put('.codex', 'config.toml', 'model = "gpt-6.2-sol"\n[profiles.work]\nmodel_provider = "amazon-bedrock-runtime"\n');
    put('.codex/sessions/2026/12/02', 'a.jsonl', rollout('s-pane', null, 'gpt-6.2-sol', { input_tokens: 1000000, cached_input_tokens: 400000, output_tokens: 100000 }));
    put('.termag/chats/codex/c1/home', 'config.toml', 'model_provider = "vercel"\n');
    put('.termag/chats/codex/c1/home/sessions/2026/12/02', 'b.jsonl', rollout('s-chat', null, 'gpt-6.2-sol', { input_tokens: 1000, output_tokens: 0 }));
    const rows = rowsOf(home);
    const pane = rows.find(x => x.backend === 'openai');
    // 600k fresh x $2 + 400k cached x $0.10 + 100k out x $10 = $2.24
    assert.ok(pane && Math.abs(Number(pane.usdA) - 2.24) < 1e-6, JSON.stringify(rows));
    assert.deepEqual(rows.map(x => x.backend).sort(), ['openai', 'vercel']);
    assert.equal(rows.find(x => x.backend === 'vercel').usdA, '0');
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});
