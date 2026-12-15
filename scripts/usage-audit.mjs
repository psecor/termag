#!/usr/bin/env node
// usage-audit (task T0): one box's real LLM spend from its own logs, parsed
// independently of agent/usage-scanner.js, plus the ledger's unattributed-share query.
//
// Read-only. Opens log files under --home and writes only to --out.
// Self-contained (Node >= 18, no dependencies). Run:
//   node scripts/usage-audit.mjs --out ./out [--home ~] [--now 2026-12-03T13:15:00Z] [--self-thread <ask thread id>] [--host-key <instance id>]
//   node scripts/usage-audit.mjs --unattributed rows.json [--home ~]     (the unattributed-share query; see below)
//   node scripts/usage-audit.mjs --help
// Test: node --test scripts/usage-audit.test.mjs (fixture and expected dollars in scripts/usage-audit/, docs in its README).
//
// What it reads:
//   ~/.claude/projects/<dir>/*.jsonl              top-level transcripts: the files termag's scanner reads
//   ~/.claude/projects/<dir>/<session>/subagents/*.jsonl, and any other nested .jsonl: what the scanner skips
//                                                  (agent/usage-scanner.js scanClaude reads only <dir>/*.jsonl)
//   ~/.codex/sessions/YYYY/MM/DD/*.jsonl          Codex rollouts (scanner semantics: token_count.last_token_usage),
//   ~/.termag/chats/{,automations/}codex/<key>/home/sessions/...   and each Codex chat's and automation's own home's,
//                                                  a session id counted once (the copy with the most token counts)
//   ~/.pi/agent/sessions/**/*.jsonl               pi sessions
//   ~/.termag/chats/*.turns.jsonl                 the chat runner's turn ledger (costUsd), as a cross-check
//
// Semantics copied from agent/usage-scanner.js @ termag 8ca3be647: a usage-bearing entry is
// counted once per file by requestId|message.id, else msg|id, else uuid (first wins), its day is
// the UTC date of its timestamp, a model under accounts/fireworks/ is the Fireworks backend.
// Extended: cache writes split by TTL from usage.cache_creation.ephemeral_{5m,1h}_input_tokens.
//
// Two rate cards, both copied from termag main @ f27a973c8:
//   A "truth"  backend/src/services/modelPricing.ts  (5-min write 1.25x input, 1-hour write 2x input;
//              Fireworks at the standard rows, write = input)
//   B "ledger" backend/src/services/admin/spend/config.ts PRICES_BY_VERSION 1+2+3 defaults, priced the way
//              admin/spend/model.ts computeSpend does (exact model, then bareModel, then the claude
//              modelMix blend 0.8 opus-5-5 + 0.2 fable-5-1; a Fireworks model with no row is unpriced),
//              every cache write at the one cacheWrite rate. Assumes no admin edited the table.
//
// Decomposition, per day (exact: the parts sum to truth):
//   ledger      = B over top-level transcripts                         ~ what Admin > Spend prices for this box
//   + rateCard  = A(all writes at 5-min) - B, on top-level transcripts  (Fireworks US 1.5x, Fable 5.2 has no row, ...)
//   + oneHour   = A - A(all writes at 5-min), on top-level transcripts
//   + subagents = A over subagent / nested transcripts
//   = truth     = A over everything, 1-hour writes at 2x

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ---------- args ----------
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const HOME = args.home || os.homedir();

if (args.help) {
  process.stdout.write(`usage-audit: a box's LLM spend from its own logs (docs/user-spend, T0)

  node scripts/usage-audit.mjs --out <dir> [--home <dir>] [--now <iso>] [--self-thread <id>] [--host-key <id>]
      Audit the logs under --home (default: your home). Writes per-day.csv (rolled up to
      hostKey, day, provider, backend, model, as /api/admin/spend/reconcile groups the ledger),
      per-day-detail.csv (every project, workstream and kind), per-day.md and summary.json to
      --out (default ./out) and prints per-day.md.
      --now          end of the windows; later entries are excluded and reported apart
      --self-thread  ask thread to exclude (default $TERMAG_ASK_THREAD)
      --host-key     the box's hostKey in the ledger (its instance id, or legacy) for per-day.csv

  node scripts/usage-audit.mjs --unattributed <rows.json|-> [--home <dir>]
      Unattributed share = priced dollars of non-estimated box-scan rows with projectId
      null, over priced dollars of all non-estimated box-scan rows. Rows are a JSON array of
      { "provider": "claude", "estimated": false, "projectId": null, "dir": "/path", "usd": 1.5 }
      (dir = the row's cwdHint or decoded sourceKey; "-" reads stdin). Excluded by name and
      reported on their own: provider claude-cloud, estimated rows, and dir equal to --home or
      under /tmp. Prints JSON; exits 1 when the share is 5% or more, 2 when no
      eligible priced rows exist (share null: not measured).
`);
  process.exit(0);
}

// ---------- Unattributed share over a defined denominator ----------
function unattributedShare(rows, home) {
  const out = { numeratorUsd: 0, denominatorUsd: 0, share: 0, excluded: { 'claude-cloud': 0, estimated: 0, 'home-or-tmp': 0 }, unattributedByDir: {} };
  const under = (dir, root) => !!root && (dir === root || dir.startsWith(root.replace(/\/+$/, '') + '/'));
  for (const r of rows) {
    const usd = Number(r.usd) || 0, dir = typeof r.dir === 'string' ? r.dir : '';
    if (r.provider === 'claude-cloud') { out.excluded['claude-cloud'] += usd; continue; }
    if (r.estimated) { out.excluded.estimated += usd; continue; }
    if (dir === home || under(dir, '/tmp')) { out.excluded['home-or-tmp'] += usd; continue; }
    out.denominatorUsd += usd;
    if (r.projectId == null) { out.numeratorUsd += usd; out.unattributedByDir[dir] = (out.unattributedByDir[dir] || 0) + usd; }
  }
  // No eligible priced spend means the share was not measured: null, never a passing 0.
  out.share = out.denominatorUsd > 0 ? out.numeratorUsd / out.denominatorUsd : null;
  return out;
}
if (args.unattributed) {
  const text = args.unattributed === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(args.unattributed, 'utf8');
  const res = unattributedShare(JSON.parse(text), HOME);
  process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  process.exit(res.share === null ? 2 : res.share >= 0.05 ? 1 : 0);
}
const OUT = args.out || './out';
const NOW = new Date(args.now || Date.now());
const SELF_THREAD = args['self-thread'] || process.env.TERMAG_ASK_THREAD || '';
const TODAY = NOW.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const MONTH_START = TODAY.slice(0, 8) + '01';
const LAST30_START = addDays(TODAY, -29); // 30 calendar days including today
fs.mkdirSync(OUT, { recursive: true });

// ---------- rate card A: modelPricing.ts ----------
const pA = (input, output, cacheRead) => ({ input, output, cacheRead, cw5m: input * 1.25, cw1h: input * 2 });
const fwA = (input, cacheRead, output) => ({ input, output, cacheRead, cw5m: input, cw1h: input });
const FW = 'accounts/fireworks/models/';
// The scanner's predicate: a model or a router of any Fireworks account is the Fireworks backend.
const FIREWORKS_RE = /^accounts\/[^/]+\/(models|routers)\//;
const isFireworks = (m) => FIREWORKS_RE.test(m);
// Claude Code's Fireworks Auto: the bare id `auto` is a Fireworks router too (the scanner files it under fireworks, #2500;
// modelPricing.ts FIREWORKS_AUTO_IDS gives it no list price).
const isFireworksClaude = (m) => isFireworks(m) || m === 'auto';
// The list-rate name of a Fireworks model of any account (null for a router): 'accounts/<any>/models/<name>' -> '<name>'.
const fwModelName = (m) => (/^accounts\/[^/]+\/models\//.exec(m) ? m.replace(/^accounts\/[^/]+\/models\//, '') : null);
const FIREWORKS_A = {
  'deepseek-v4p1-flash': fwA(0.30, 0.006, 1.20), 'deepseek-v4p1-flash-1017': fwA(0.30, 0.006, 1.20),
  'ember-1': fwA(3.00, 0.30, 15.00), 'glm-5p3': fwA(1.40, 0.26, 4.40), 'glm-5p3-flash': fwA(0.15, 0.03, 0.50),
  'gpt-oss-120b': fwA(0.15, 0.015, 0.60), 'inkling': fwA(1.00, 0.17, 4.05), 'kimi-k3': fwA(3.00, 0.30, 15.00),
  'minimax-m3': fwA(0.30, 0.06, 1.20), 'minimax-m3p1-flash': fwA(0.15, 0.015, 0.60), 'muse-spark-open': fwA(1.25, 0.15, 4.25),
  'nemotron-3-ultra-nvfp4': fwA(0.60, 0.12, 2.40), 'nemotron-lightning-3p5-30b-a3b': fwA(0.05, 0.01, 0.20),
  'qwen3p8-max': fwA(2.00, 0.25, 6.00), 'rune': fwA(0.042, 0.0084, 0),
};
const CLAUDE_A = [
  [/claude-fable-5-2/, pA(8, 40, 0.2)], [/claude-fable-5/, pA(10, 50, 1)], [/claude-opus-5-5/, pA(4, 20, 0.2)], [/claude-opus-(5|4-[5-8])/, pA(5, 25, 0.5)],
  [/claude-sonnet-5/, pA(2, 10, 0.2)], [/claude-sonnet-4/, pA(3, 15, 0.3)], [/claude-haiku-5-5/, pA(0.1, 0.5, 0.01)],
  [/claude-haiku-4-5/, pA(1, 5, 0.1)],
];
const FALLBACK_A = pA(5, 25, 0.5);
// Ergo (modelPricing.ts ERGO_PRICE): one US CRIS rate, its 30-minute write 1.25x input, as card A's 5-minute write.
const CODEX_BEDROCK_A = { 'us.amazon.ergo-1.0': pA(1.10, 3.30, 0.033), 'us.openai.gpt-6.2-sol': pA(2.2, 11, 0.11), 'us.openai.gpt-6.2-astra': pA(8.8, 44, 0.44), 'us.openai.gpt-6.1-terra': pA(1.1, 5.5, 0.055), 'us.openai.gpt-6-luna': pA(0.11, 0.55, 0.011) };
// Codex on its owner's own OpenAI login (backend openai, the bare slug), at OpenAI's API list rate (modelPricing.ts
// CODEX_OPENAI_API, Standard tier): input, output, cached input; the 30-minute write is 1.25x input on every row, card A's
// 5-minute write. Codex on any other backend (Vercel, custom) has no card: tokens only, $0.
const CODEX_OPENAI_A = { 'gpt-6.2-astra': pA(8, 40, 0.4), 'gpt-6.2-sol': pA(2, 10, 0.1), 'gpt-6.1-sol': pA(2, 10, 0.1), 'gpt-6.1-terra': pA(1, 5, 0.05), 'gpt-6-astra': pA(10, 50, 1), 'gpt-6-sol': pA(2, 10, 0.2), 'gpt-6-luna': pA(0.1, 0.5, 0.01) };
function priceA(engine, model, backend = '') {
  if (!model || model === '<synthetic>') return { p: null, how: 'no-model' };
  if (engine === 'codex') {
    const card = backend === 'bedrock' ? CODEX_BEDROCK_A : backend === 'openai' ? CODEX_OPENAI_A : null;
    return card && card[model] ? { p: card[model], how: `codex-${backend}` } : { p: null, how: 'codex-unpriced' };
  }
  // A Fireworks router has no list price, and pi on any other backend (Self-hosted, ...) has none: tokens only, $0.
  if (isFireworksClaude(model) && fwModelName(model) === null) return { p: null, how: 'fireworks-router-unpriced' };
  if (engine === 'pi' && !isFireworks(model)) return { p: null, how: 'pi-unpriced' };
  if (isFireworks(model)) { const p = FIREWORKS_A[fwModelName(model)]; return p ? { p, how: 'fireworks-us' } : { p: FALLBACK_A, how: 'fireworks-fallback' }; }
  const hit = CLAUDE_A.find(([re]) => re.test(model));
  return hit ? { p: hit[1], how: 'list' } : { p: FALLBACK_A, how: 'fallback' };
}

// ---------- rate card B: admin/spend/config.ts defaults, model.ts lookup ----------
const B_ROWS = {
  'claude/claude-opus-5-5': [4, 20, 0.2, 5], 'claude/claude-fable-5-1': [10, 50, 0.25, 12.5], 'claude/claude-fable-5-2': [8, 40, 0.2, 10], 'claude/claude-sonnet-5-5': [2, 10, 0.2, 2.5],
  'claude/claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125], 'claude/claude-opus-4-8': [5, 25, 0.5, 6.25],
  [`fireworks/${FW}glm-5p3-flash`]: [0.15, 0.5, 0.03, 0.15], [`fireworks/${FW}glm-5p3`]: [1.4, 4.4, 0.26, 1.4],
  [`fireworks/${FW}kimi-k3`]: [3, 15, 0.3, 3], [`fireworks/${FW}deepseek-v4p1-flash`]: [0.3, 1.2, 0.006, 0.3],
  [`fireworks/${FW}minimax-m3`]: [0.3, 1.2, 0.06, 0.3],
};
const bareModel = (m) => m.replace(/^[a-z]{2,6}\.anthropic\./i, '');
function priceB(engine, model) {
  if (!model || model === '<synthetic>') return { p: null, how: 'no-model' };
  const prov = isFireworksClaude(model) ? 'fireworks' : engine === 'claude' ? 'claude' : engine;
  // As Admin Spend (model.ts priceFor): the full id, then its Bedrock-stripped form. Another account's Fireworks id has no row: unpriced.
  const row = B_ROWS[`${prov}/${model}`] || B_ROWS[`${prov}/${bareModel(model)}`];
  if (row) return { p: { input: row[0], output: row[1], cacheRead: row[2], cw: row[3] }, how: 'row' };
  if (prov === 'claude') {
    const o = B_ROWS['claude/claude-opus-5-5'], f = B_ROWS['claude/claude-fable-5-1'];
    const mix = (i) => 0.8 * o[i] + 0.2 * f[i];
    return { p: { input: mix(0), output: mix(1), cacheRead: mix(2), cw: mix(3) }, how: 'blend' };
  }
  return { p: null, how: 'unpriced' };
}

const usdA = (p, t, oneHourAt5m = false) => !p ? 0 : (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cw5m * p.cw5m + t.cw1h * (oneHourAt5m ? p.cw5m : p.cw1h)) / 1e6;
const usdB = (p, t) => !p ? 0 : (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + (t.cw5m + t.cw1h) * p.cw) / 1e6;

// ---------- where a log belongs ----------
function locate(cwd) {
  const c = cwd || '';
  let m;
  if ((m = c.match(/\/\.termag\/subagent\/threads\/([^/]+)\/repo/))) return { location: 'ask-clone', project: '(ask clone)', workstream: `ask-${m[1]}`, askThread: m[1] };
  if ((m = c.match(/\/termag\/projects\/([^/]+)(?:\/\.worktrees\/([^/]+))?/))) return { location: 'project', project: m[1], workstream: m[2] || 'main', askThread: '' };
  if (c.includes('/.termag/briefing')) return { location: 'briefing', project: '(briefing)', workstream: '', askThread: '' };
  if (c.startsWith('/tmp/')) return { location: 'tmp', project: '(tmp)', workstream: '', askThread: '' };
  if (c.includes('/.cache/')) return { location: 'cache', project: '~/.cache/' + c.split('/.cache/')[1].split('/')[0], workstream: '', askThread: '' };
  return { location: 'other', project: c.replace(HOME, '~') || '(unknown)', workstream: '', askThread: '' };
}
// Claude Code's dir encoding: every non-alphanumeric becomes '-'. Used only when an entry has no cwd.
// Claude Code writes both '/' and '.' as '-', so '/.' is '--' (a real '-' in a name stays ambiguous: a guess).
const decodeDirGuess = (dir) => dir.replace(/^-/, '/').replace(/--/g, '/.').replace(/-/g, '/');

// ---------- aggregation ----------
const rows = new Map(); // key -> row
const hours = new Map(); // `${isoHour}|${engine}` -> usdA
const inventory = { claudeTopFiles: 0, claudeSubagentFiles: 0, claudeOtherNestedFiles: 0, codexFiles: 0, piFiles: 0, turnLedgerFiles: 0, usageEntries: 0, countedCalls: 0, dupSkipped: 0, firstDay: null, lastDay: null, oldestFileMtime: null, unpricedModels: {}, crossFileDupKeys: 0 };
const blank = () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cw5m: 0, cw1h: 0, cwUnsplit: 0, usdA: 0, usdA5m: 0, usdB: 0 });

function add(meta, t, ts) {
  const day = ts.slice(0, 10);
  const key = [day, meta.engine, meta.backend, meta.model, meta.kind, meta.location, meta.project, meta.workstream, meta.askThread, meta.self ? 1 : 0, meta.afterCutoff ? 1 : 0].join('|');
  let r = rows.get(key);
  if (!r) { r = { day, ...meta, ...blank() }; rows.set(key, r); }
  const a = priceA(meta.engine, meta.model, meta.backend), b = priceB(meta.engine, meta.model);
  if (!a.p || a.how.includes('fallback') || a.how.includes('unpriced')) inventory.unpricedModels[`A:${meta.engine}:${meta.model}:${a.how}`] = (inventory.unpricedModels[`A:${meta.engine}:${meta.model}:${a.how}`] || 0) + 1;
  if (!b.p || b.how !== 'row') inventory.unpricedModels[`B:${meta.engine}:${meta.model}:${b.how}`] = (inventory.unpricedModels[`B:${meta.engine}:${meta.model}:${b.how}`] || 0) + 1;
  const ua = usdA(a.p, t), ua5 = usdA(a.p, t, true), ub = usdB(b.p, t);
  r.calls += 1; r.input += t.input; r.output += t.output; r.cacheRead += t.cacheRead; r.cw5m += t.cw5m; r.cw1h += t.cw1h; r.cwUnsplit += t.unsplit ? t.cw5m : 0;
  r.usdA += ua; r.usdA5m += ua5; r.usdB += ub;
  // The hours, like every window, leave out the audit's own thread and anything after --now.
  if (!meta.self && !meta.afterCutoff) { const hk = `${ts.slice(0, 13)}|${meta.engine}`; hours.set(hk, (hours.get(hk) || 0) + ua); }
  inventory.countedCalls++;
  if (!inventory.firstDay || day < inventory.firstDay) inventory.firstDay = day;
  if (!inventory.lastDay || day > inventory.lastDay) inventory.lastDay = day;
}

function* walk(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) yield* walk(p); else if (e.isFile()) yield p; }
}
function lines(file) { try { return fs.readFileSync(file, 'utf8').split('\n'); } catch { return []; } }
const utc = (ts) => { const d = new Date(ts); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
const cutoff = args.now ? NOW.toISOString() : null;
function noteMtime(f) { try { const m = fs.statSync(f).mtime.toISOString(); if (!inventory.oldestFileMtime || m < inventory.oldestFileMtime) inventory.oldestFileMtime = m; } catch { } }

// Claude Code
const claudeRoot = path.join(HOME, '.claude', 'projects');
// Top-level transcripts first: a session's subagent logs are deduped against its main transcript below.
const claudeFiles = [...walk(claudeRoot)].sort((a, b) => (a.split(path.sep).length - b.split(path.sep).length) || a.localeCompare(b));
const sessionSeen = new Map(); // `${dir}/${session}` -> key -> first file, for the keys counted for that session (main transcript and its subagent logs)
for (const file of claudeFiles) {
  if (!file.endsWith('.jsonl')) continue;
  const rel = path.relative(claudeRoot, file).split(path.sep);
  const kind = rel.length === 2 ? 'main' : rel.includes('subagents') ? 'subagent' : 'nested-other';
  inventory[kind === 'main' ? 'claudeTopFiles' : kind === 'subagent' ? 'claudeSubagentFiles' : 'claudeOtherNestedFiles']++;
  noteMtime(file);
  const session = `${rel[0]}/${rel.length === 2 ? rel[1].replace(/\.jsonl$/, '') : rel[1]}`;
  if (!sessionSeen.has(session)) sessionSeen.set(session, new Map());
  const seen = sessionSeen.get(session);
  for (const line of lines(file)) {
    if (!line) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const msg = e.message;
    if (!msg || typeof msg !== 'object' || !msg.usage) continue;
    inventory.usageEntries++;
    const ts = e.timestamp ? utc(e.timestamp) : null;
    if (!ts) continue;
    const k = e.requestId && msg.id ? `${e.requestId}|${msg.id}` : msg.id ? `msg|${msg.id}` : e.uuid ? `uuid|${e.uuid}` : null;
    if (k !== null) {
      const first = seen.get(k);
      if (first !== undefined) { inventory.dupSkipped++; if (first !== file) inventory.crossFileDupKeys++; continue; }
      seen.set(k, file);
    }
    const u = msg.usage;
    const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
    const total = u.cache_creation_input_tokens || 0;
    let cw1h = 0, cw5m = total, unsplit = !cc;
    if (cc) { cw1h = Math.min(total, cc.ephemeral_1h_input_tokens || 0); cw5m = total - cw1h; }
    const model = typeof msg.model === 'string' ? msg.model : '';
    const cwd = typeof e.cwd === 'string' && e.cwd ? e.cwd : decodeDirGuess(rel[0]);
    const loc = locate(cwd);
    add({
      engine: isFireworksClaude(model) ? 'fireworks' : 'claude', backend: isFireworksClaude(model) ? 'fireworks' : 'bedrock',
      model, kind, ...loc, self: !!SELF_THREAD && loc.askThread === SELF_THREAD, afterCutoff: !!cutoff && ts > cutoff,
    }, { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cw5m, cw1h, unsplit }, ts);
  }
}

// Codex: ~/.codex, and every Codex chat's and automation's own CODEX_HOME (T15; as usage-scanner.js codexHomes reads
// them, ~/.termag/chats/{,automations/}codex/<key>/home/sessions). A session id counts once: the copy with the most
// token counts (a copied thread is a prefix of it), the first in reading order on a tie.
// A rollout's backend is its session_meta's model_provider, else its home's config.toml default (a top-level
// model_provider, never one under a [table]), else openai; a provider id maps as the scanner documents
// (usage-scanner.js codexProviderBackend): none or openai is openai, the Bedrock providers a termag chat runs are
// bedrock, Vercel's is vercel, any other is custom.
const CODEX_BEDROCK_PROVIDERS = new Set(['amazon-bedrock-runtime', 'termag-bedrock-ergo']);
const codexBackendOf = (id) => (id === '' || id === 'openai' ? 'openai' : CODEX_BEDROCK_PROVIDERS.has(id) ? 'bedrock' : id === 'vercel' ? 'vercel' : 'custom');
function codexConfigBackend(codexHome) {
  let text; try { text = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'); } catch { return 'openai'; }
  let table = '';
  for (const line of text.split('\n')) {
    const h = /^\s*\[([^\]]*)\]/.exec(line); if (h) { table = h[1]; continue; }
    const kv = /^\s*model_provider\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (kv && table === '') return codexBackendOf(kv[1] ?? kv[2] ?? '');
  }
  return 'openai';
}
function codexSessionDirs() {
  const homes = [path.join(HOME, '.codex')];
  for (const base of [path.join(HOME, '.termag', 'chats', 'codex'), path.join(HOME, '.termag', 'chats', 'automations', 'codex')]) {
    let keys = []; try { keys = fs.readdirSync(base).sort(); } catch { continue; }
    for (const k of keys) homes.push(path.join(base, k, 'home'));
  }
  return homes.map(h => ({ dir: path.join(h, 'sessions'), backend: codexConfigBackend(h) }));
}
const codexRollouts = [];
for (const { dir, backend: homeBackend } of codexSessionDirs()) {
  for (const file of [...walk(dir)].sort()) {
    if (!file.endsWith('.jsonl')) continue;
    inventory.codexFiles++; noteMtime(file);
    let model = '', cwd = '', id = '', backend = homeBackend, first = true; const entries = [];
    for (const line of lines(file)) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'session_meta' && e.payload) {
        if (first && typeof e.payload.cwd === 'string') cwd = e.payload.cwd;
        if (first && typeof e.payload.model_provider === 'string' && e.payload.model_provider) backend = codexBackendOf(e.payload.model_provider);
        if (!id && typeof e.payload.id === 'string') id = e.payload.id;
      }
      first = false;
      if (e.type === 'turn_context' && e.payload && typeof e.payload.model === 'string') { model = e.payload.model; continue; }
      if (e.type !== 'event_msg' || !e.payload || e.payload.type !== 'token_count') continue;
      const u = e.payload.info && e.payload.info.last_token_usage; if (!u) continue;
      const ts = e.timestamp ? utc(e.timestamp) : null; if (!ts) continue;
      inventory.usageEntries++;
      entries.push({ model, ts, u });
    }
    codexRollouts.push({ id, cwd, backend, entries });
  }
}
const codexWinner = new Map();
for (const r of codexRollouts) if (r.id && (!codexWinner.has(r.id) || r.entries.length > codexWinner.get(r.id).entries.length)) codexWinner.set(r.id, r);
for (const r of codexRollouts) {
  if (r.id && codexWinner.get(r.id) !== r) { inventory.dupSkipped += r.entries.length; continue; }
  const loc = locate(r.cwd);
  for (const { model, ts, u } of r.entries) {
    // Codex's input_tokens holds both cache classes, its reads (cached_input_tokens) and, where the backend reports
    // one (Bedrock's Ergo), its writes (cache_write_input_tokens): the classes are made disjoint here. A write's
    // lifetime is neither 5 minutes nor an hour (Ergo's is 30), so it is in neither one-hour-share bucket.
    const cr = u.cached_input_tokens || 0, cw = u.cache_write_input_tokens || 0;
    add({ engine: 'codex', backend: r.backend, model, kind: 'main', ...loc, self: !!SELF_THREAD && loc.askThread === SELF_THREAD, afterCutoff: !!cutoff && ts > cutoff },
      { input: Math.max(0, (u.input_tokens || 0) - cr - cw), output: u.output_tokens || 0, cacheRead: cr, cw5m: cw, cw1h: 0, unsplit: true }, ts);
  }
}

// pi
for (const file of walk(path.join(HOME, '.pi', 'agent', 'sessions'))) {
  if (!file.endsWith('.jsonl')) continue;
  inventory.piFiles++; noteMtime(file);
  // The backend is the session's provider, as the scanner records it (usage-scanner.js piBackend): termag's
  // Fireworks provider is fireworks, any other is its own id, none is ''.
  let cwd = '', curModel = '', curBackend = ''; const seen = new Set(); let i = 0;
  const piBackend = (v) => (typeof v !== 'string' ? '' : v === 'termag-fireworks' ? 'fireworks' : v);
  for (const line of lines(file)) {
    if (!line) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (i++ === 0 && e.type === 'session' && typeof e.cwd === 'string') cwd = e.cwd;
    if (e.type === 'model_change') { const m = e.modelId || e.model; if (typeof m === 'string') curModel = m; curBackend = piBackend(e.provider); continue; }
    const u = (e.message && e.message.usage) || e.usage; if (!u || typeof u !== 'object') continue;
    if (e.id) { if (seen.has(e.id)) continue; seen.add(e.id); }
    const ts = e.timestamp ? utc(e.timestamp) : null; if (!ts) continue;
    inventory.usageEntries++;
    const model = (e.message && e.message.model) || u.model || curModel;
    if (model) curModel = model;
    if (e.message && e.message.model) curBackend = piBackend(e.message.provider);
    const loc = locate(cwd);
    const n = (x) => (typeof x === 'number' ? x : 0);
    add({ engine: 'pi', backend: curBackend, model, kind: 'main', ...loc, self: false, afterCutoff: !!cutoff && ts > cutoff },
      { input: n(u.input), output: n(u.output) + n(u.reasoning), /* reasoning bills as output */ cacheRead: n(u.cacheRead), cw5m: n(u.cacheWrite), cw1h: 0, unsplit: true }, ts);
  }
}

// chat turn ledger (cross-check only; not summed into truth)
const turns = {};
for (const file of walk(path.join(HOME, '.termag', 'chats'))) {
  if (!file.endsWith('.turns.jsonl')) continue;
  inventory.turnLedgerFiles++;
  // As chat-runner.js parseTurnRecords: a record without sessionCostUsd holds its session's running total in costUsd,
  // so its turn is the step from the session's previous total (the whole of it when it fell or is the first).
  const totals = new Map();
  for (const line of lines(file)) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e.turnId !== 'string') continue;
    const sid = typeof e.sessionId === 'string' && e.sessionId ? e.sessionId : null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const total = 'sessionCostUsd' in e ? num(e.sessionCostUsd) : num(e.costUsd);
    const prev = sid ? totals.get(sid) ?? null : null;
    if (sid && total != null) totals.set(sid, total);
    if (total == null || !e.at) continue;
    const cost = prev == null || total < prev ? total : Math.round((total - prev) * 1e10) / 1e10;
    const d = e.at.slice(0, 10); turns[d] = (turns[d] || 0) + cost;
  }
}

// ---------- outputs ----------
// per-day.csv: the ledger's granularity, the key /api/admin/spend/reconcile groups its ledger rows to (reconcile.ts
// loadLedgerRows: hostKey, date, provider, model, backend), so the two diff row for row. Project, workstream,
// kind and ask thread are summed away; subagentTokens says how much of a row the scanner skips by default.
// Columns are spelled as the ledger stores them: provider is the harness (a Fireworks model run in Claude Code
// is provider claude, backend fireworks), Codex's input includes its cache reads and writes, cacheCreate includes the
// 1-hour writes, and reasoning is in output (rowTokens adds them, so tokens compares either way). The audit's
// own thread and entries after --now are left out, as in every window. pi is the provider pi, on the
// backend its session names. per-day-detail.csv keeps every key.
const HOST_KEY = args['host-key'] && args['host-key'] !== 'true' ? args['host-key'] : '';
const ROLLUP_COLS = ['hostKey', 'day', 'provider', 'backend', 'model', 'calls', 'input', 'output', 'cacheRead', 'cacheCreate', 'cacheCreate1h', 'tokens', 'subagentTokens', 'usdA', 'usdB'];
function rollup(list, hostKey) {
  const by = new Map();
  for (const r of list) {
    if (r.self || r.afterCutoff) continue;
    // The scanner reports every pi session as the provider pi (usage-scanner.js scan's sources).
    const provider = r.engine === 'fireworks' ? 'claude' : r.engine === 'pi' ? 'pi' : r.engine;
    const k = [r.day, provider, r.backend, r.model].join('|');
    let o = by.get(k);
    if (!o) { o = { hostKey, day: r.day, provider, backend: r.backend, model: r.model, calls: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, tokens: 0, subagentTokens: 0, usdA: 0, usdB: 0 }; by.set(k, o); }
    const tok = r.input + r.output + r.cacheRead + r.cw5m + r.cw1h;
    o.calls += r.calls; o.input += provider === 'codex' ? r.input + r.cacheRead + r.cw5m + r.cw1h : r.input; o.output += r.output; o.cacheRead += r.cacheRead;
    o.cacheCreate += r.cw5m + r.cw1h; o.cacheCreate1h += r.cw1h; o.tokens += tok; o.usdA += r.usdA;
    if (r.kind === 'main') o.usdB += r.usdB; else o.subagentTokens += tok;
  }
  return [...by.values()].sort((a, b) => (a.day + '|' + a.provider + '|' + a.backend + '|' + a.model).localeCompare(b.day + '|' + b.provider + '|' + b.backend + '|' + b.model));
}
const all = [...rows.values()].sort((a, b) => (a.day + a.engine + a.model + a.kind + a.project).localeCompare(b.day + b.engine + b.model + b.kind + b.project));
const cols = ['day', 'engine', 'backend', 'model', 'kind', 'location', 'project', 'workstream', 'askThread', 'self', 'afterCutoff', 'calls', 'input', 'output', 'cacheRead', 'cw5m', 'cw1h', 'cwUnsplit', 'usdA', 'usdA5m', 'usdB'];
const csvCell = (v) => { const s = typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(6) : String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const writeCsv = (name, header, list) => fs.writeFileSync(path.join(OUT, name), [header.join(','), ...list.map(r => header.map(c => csvCell(typeof r[c] === 'boolean' ? (r[c] ? 1 : 0) : r[c])).join(','))].join('\n') + '\n');
writeCsv('per-day-detail.csv', cols, all);
writeCsv('per-day.csv', ROLLUP_COLS, rollup(all, HOST_KEY));

// per-day gap decomposition
function decompose(filter) {
  const by = {};
  for (const r of all) {
    if (!filter(r)) continue;
    const d = by[r.day] ||= { day: r.day, ledger: 0, rateCard: 0, oneHour: 0, subagents: 0, truth: 0, claude: 0, fireworks: 0, codex: 0, pi: 0, askClone: 0, askCloneSub: 0, oneHourTok: 0, cw5mTok: 0, subTok: 0, topTok: 0, subOutTok: 0, topOutTok: 0, subCwTok: 0, topCwTok: 0, unsplitTok: 0, calls: 0 };
    const tok = r.input + r.output + r.cacheRead + r.cw5m + r.cw1h;
    d.truth += r.usdA; d[r.engine] += r.usdA; d.calls += r.calls;
    if (r.kind === 'main') { d.ledger += r.usdB; d.rateCard += r.usdA5m - r.usdB; d.oneHour += r.usdA - r.usdA5m; d.topTok += tok; d.topOutTok += r.output; d.topCwTok += r.cw5m + r.cw1h; }
    else { d.subagents += r.usdA; d.subTok += tok; d.subOutTok += r.output; d.subCwTok += r.cw5m + r.cw1h; }
    if (r.location === 'ask-clone') { if (r.kind === 'main') d.askClone += r.usdA; else d.askCloneSub += r.usdA; }
    d.oneHourTok += r.cw1h; d.cw5mTok += r.cw5m; d.unsplitTok += r.cwUnsplit;
  }
  return Object.values(by).sort((a, b) => a.day.localeCompare(b.day));
}
const sum = (list, k) => list.reduce((s, x) => s + x[k], 0);
const inWin = (from, to) => (r) => r.day >= from && r.day <= to;
const excludeSelf = (r) => !r.self && !r.afterCutoff;
const windows = {
  decMtd: [MONTH_START, TODAY], last30: [LAST30_START, TODAY], last7: [addDays(TODAY, -6), TODAY], isoWeek: [(() => { const dow = (new Date(TODAY + 'T00:00:00Z').getUTCDay() + 6) % 7; return addDays(TODAY, -dow); })(), TODAY],
};
const summary = { generatedAt: new Date().toISOString(), now: NOW.toISOString(), home: HOME.replace(os.homedir(), '~'), selfThread: SELF_THREAD, inventory, windows: {}, turnLedgerByDay: turns };
for (const [name, [from, to]] of Object.entries(windows)) {
  const days = decompose((r) => inWin(from, to)(r) && excludeSelf(r));
  const tot = {}; for (const k of ['ledger', 'rateCard', 'oneHour', 'subagents', 'truth', 'claude', 'fireworks', 'codex', 'pi', 'askClone', 'askCloneSub', 'oneHourTok', 'cw5mTok', 'subTok', 'topTok', 'subOutTok', 'topOutTok', 'subCwTok', 'topCwTok', 'unsplitTok', 'calls']) tot[k] = sum(days, k);
  // The plan's first output: subagents' share of output and of cache-write tokens, and the 1-hour share of cache writes.
  const ratio = (a, b) => (b > 0 ? a / b : null);
  tot.subagentShareOutput = ratio(tot.subOutTok, tot.subOutTok + tot.topOutTok);
  tot.subagentShareCacheWrite = ratio(tot.subCwTok, tot.subCwTok + tot.topCwTok);
  // Writes with no recorded lifetime (pi, a Claude entry without cache_creation) are in neither bucket: null when only those exist.
  tot.oneHourShareCacheWrite = ratio(tot.oneHourTok, tot.oneHourTok + tot.cw5mTok - tot.unsplitTok);
  summary.windows[name] = { from, to, days, total: tot };
}
// the audit's own thread and anything after --now, reported apart
summary.excluded = decompose((r) => !excludeSelf(r));
// by model and by project/workstream for Dec MTD and last 30
for (const name of ['decMtd', 'last30', 'last7']) {
  const [from, to] = windows[name];
  const byModel = {}, byProj = {};
  for (const r of all) {
    if (!inWin(from, to)(r) || !excludeSelf(r)) continue;
    const m = byModel[`${r.engine}|${r.model}`] ||= { engine: r.engine, model: r.model, usdA: 0, usdB: 0, sub: 0, tokens: 0, cw1h: 0 };
    m.usdA += r.usdA; m.usdB += r.kind === 'main' ? r.usdB : 0; m.sub += r.kind !== 'main' ? r.usdA : 0; m.tokens += r.input + r.output + r.cacheRead + r.cw5m + r.cw1h; m.cw1h += r.cw1h;
    const p = byProj[`${r.project}|${r.workstream}`] ||= { project: r.project, workstream: r.workstream, location: r.location, usdA: 0, sub: 0, claude: 0, fireworks: 0 };
    p.usdA += r.usdA; p.sub += r.kind !== 'main' ? r.usdA : 0; p[r.engine] = (p[r.engine] || 0) + r.usdA;
  }
  summary.windows[name].byModel = Object.values(byModel).sort((a, b) => b.usdA - a.usdA);
  summary.windows[name].byProject = Object.values(byProj).sort((a, b) => b.usdA - a.usdA);
}
// hourly, for the time-zone boundary question
summary.hourlyUsdA = Object.fromEntries([...hours.entries()].sort());
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));

// markdown tables
const $ = (n) => (Math.abs(n) < 0.005 ? '0.00' : n.toFixed(2));
const M = (n) => (n / 1e6).toFixed(2);
let md = `# W2 audit: per-day box-log spend (${HOME.replace(os.homedir(), '~')} on ${os.hostname()})\n\n`;
md += `Generated ${summary.generatedAt} by audit.mjs; now = ${summary.now}${cutoff ? ' (entries after it excluded)' : ''}; audit's own ask thread excluded: ${SELF_THREAD || 'none'}.\n`;
md += `Files: ${inventory.claudeTopFiles} top-level Claude Code transcripts, ${inventory.claudeSubagentFiles} subagent logs, ${inventory.claudeOtherNestedFiles} other nested, ${inventory.codexFiles} Codex, ${inventory.piFiles} pi. ${inventory.countedCalls} counted calls (${inventory.dupSkipped} duplicate entries skipped; ${inventory.crossFileDupKeys} duplicates found in a second file of a session). First log day ${inventory.firstDay}, last ${inventory.lastDay}.\n\n`;
md += `USD at list. truth = modelPricing.ts card, every log, 1-hour writes at 2x input. ledger = admin/spend/config.ts defaults on top-level logs only, every write at the 5-minute rate (what the scanner + Admin > Spend would price).\n\n`;
md += `| day | truth | Claude | Fireworks | Codex | pi | ledger | + rate card | + 1-hour writes | + subagents | ask clones (top / sub) | 1h-write Mtok | subagent Mtok | top-level Mtok | calls |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n`;
for (const d of summary.windows.last30.days) md += `| ${d.day} | ${$(d.truth)} | ${$(d.claude)} | ${$(d.fireworks)} | ${$(d.codex)} | ${$(d.pi)} | ${$(d.ledger)} | ${$(d.rateCard)} | ${$(d.oneHour)} | ${$(d.subagents)} | ${$(d.askClone)} / ${$(d.askCloneSub)} | ${M(d.oneHourTok)} | ${M(d.subTok)} | ${M(d.topTok)} | ${d.calls} |\n`;
const pct = (x) => (x === null ? 'n/a' : (x * 100).toFixed(1) + '%');
md += `\n| window | subagent share of output tokens | subagent share of cache-write tokens | 1-hour share of cache-write tokens |\n|---|---|---|---|\n`;
for (const [n, w] of Object.entries(summary.windows)) md += `| ${n} | ${pct(w.total.subagentShareOutput)} | ${pct(w.total.subagentShareCacheWrite)} | ${pct(w.total.oneHourShareCacheWrite)} |\n`;
md += `\n| window | from | to | truth | Claude | Fireworks | ledger | + rate card | + 1-hour | + subagents |\n|---|---|---|---|---|---|---|---|---|---|\n`;
for (const [n, w] of Object.entries(summary.windows)) md += `| ${n} | ${w.from} | ${w.to} | ${$(w.total.truth)} | ${$(w.total.claude)} | ${$(w.total.fireworks)} | ${$(w.total.ledger)} | ${$(w.total.rateCard)} | ${$(w.total.oneHour)} | ${$(w.total.subagents)} |\n`;
for (const n of ['decMtd', 'last30']) {
  md += `\n### By model, ${n}\n\n| engine | model | truth | of which subagents | ledger (top-level, card B) | Mtok | 1h-write Mtok |\n|---|---|---|---|---|---|---|\n`;
  for (const m of summary.windows[n].byModel) md += `| ${m.engine} | ${m.model || '(none)'} | ${$(m.usdA)} | ${$(m.sub)} | ${$(m.usdB)} | ${M(m.tokens)} | ${M(m.cw1h)} |\n`;
  md += `\n### By project / workstream, ${n}\n\n| project | workstream | location | truth | Claude | Fireworks | of which subagents |\n|---|---|---|---|---|---|---|\n`;
  for (const p of summary.windows[n].byProject) md += `| ${p.project} | ${p.workstream || ''} | ${p.location} | ${$(p.usdA)} | ${$(p.claude || 0)} | ${$(p.fireworks || 0)} | ${$(p.sub)} |\n`;
}
if (summary.excluded.length) {
  md += `\n### Excluded (the audit's own thread, or after now)\n\n| day | truth | calls |\n|---|---|---|\n`;
  for (const d of summary.excluded) md += `| ${d.day} | ${$(d.truth)} | ${d.calls} |\n`;
}
md += `\n### Chat turn ledger (costUsd, cross-check only)\n\n${Object.keys(turns).length ? Object.entries(turns).map(([d, v]) => `- ${d}: $${$(v)}`).join('\n') : '- none'}\n`;
md += `\n### Models priced by fallback or left unpriced (entries)\n\n${Object.entries(inventory.unpricedModels).map(([k, v]) => `- ${k}: ${v}`).join('\n') || '- none'}\n`;
fs.writeFileSync(path.join(OUT, 'per-day.md'), md);
process.stdout.write(md);
