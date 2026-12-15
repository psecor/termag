'use strict';
/**
 * Token-usage scanner for the termag per-user agent (`usage-scan` RPC).
 *
 * Reads the local agent CLIs' own logs and returns daily token totals:
 *   claude  ~/.claude/projects/<encoded cwd>/*.jsonl   (one dir per session-origin cwd)
 *   codex   ~/.codex/sessions/YYYY/MM/DD/*.jsonl
 *           ~/.termag/chats/{,automations/}codex/<chat>/home/sessions/YYYY/MM/DD/*.jsonl
 *             (a chat's own CODEX_HOME, chat-runner.js codexChatHome; only on `codexChats: true`)
 *   vibe    ~/.vibe/logs/session/session_YYYYMMDD_<id>/meta.json   (reported as provider `mistral`)
 *   pi      ~/.pi/agent/sessions/<encoded cwd>/*.jsonl   (reported as provider `pi`)
 *
 * Response schema 2 (see scan()):
 *   { schema: 2, scannedAt, host, days, providers, sources }
 * `days` / `providers` keep the schema-1 shape so an older backend keeps working;
 * `sources.<provider>.buckets[]` adds the raw per-directory totals plus the best
 * path hint we have (and `models[]`, the same totals split by { model, backend } —
 * the backend pi's provider, Claude's resolved box default (claudeDefaultBackend)
 * or `fireworks` when the model id is one of Fireworks' — so the spend tab can
 * split Claude's tokens by inference backend), so the BACKEND can attribute tokens to a project/workstream
 * (the agent knows nothing about projects). Path hints are un-remapped through
 * the inverse of `path_remap` so they compare against the backend's
 * /home/<user>/… layout even on macOS.
 *
 * Subagents (usage-scan-v2): a Claude
 * session is `<dir>/<id>.jsonl` plus, when the request says `subagents: true`,
 * every `<dir>/<id>/subagents/*.jsonl`. The session's files are parsed as one
 * unit with ONE dedupe set, so a response written to both the main file and a
 * subagent log counts once, and they are cached together, keyed on every
 * member's size and mtime. Subagent entries carry the parent's `sessionId`
 * (plus an `agentId`), so they go into the parent directory's bucket.
 * Without the field a scan reads the top-level files only, as before.
 *
 * Codex chats (usage-scan-codex-chats, implementation plan T15): every Codex
 * chat turn, an ask's included, runs under a CODEX_HOME of the chat's own
 * (chat-runner.js codexChatHome), not ~/.codex, so its rollouts are only
 * there. On `codexChats: true` (sent under usage-ledger-writes-enabled) those
 * homes are scanned as ~/.codex/sessions is, and their rollouts fold into the
 * same cwd-keyed Codex buckets. A rollout's backend is the provider its own
 * session_meta records; a home's config.toml is only the fallback for one that
 * names none (a chat that switched backend rewrote it for every earlier
 * thread, so it is never trusted over the rollout). One
 * session id counts once across every home (the longest file of it wins): a
 * rollout copied between homes is the same thread. Codex buckets report
 * `fileSets` too (names relative to the sessions dir, a chat's prefixed
 * `chats/<chat>/` or `automations/<chat>/`); the guard has no file-set rule for
 * Codex, so they only say which files a day read. A bucket whose rollouts are
 * in one automation's home also reports that home's `chatKey`
 * (`<projectId>--<workstreamId>`, T15c): an automation's thread runs in
 * `<home>/workspace`, under no project, so the backend resolves it by the key.
 *
 * Cache writes carry their TTL split: `cacheCreate1h` is the part of
 * `cacheCreate` written with the 1-hour TTL (`usage.cache_creation.
 * ephemeral_1h_input_tokens`), a subset of it; absent, the whole write is
 * 5-minute. Additive inside schema 2: a backend that doesn't know it ignores it.
 *
 * Hour rows (implementation plan T12): each model of a Claude, Codex or pi
 * bucket also carries `hours`, the same totals per UTC hour (`YYYY-MM-DDTHH`,
 * the hour a response's line is timestamped in) for the last HOUR_WINDOW_HOURS
 * hours before the scan, so the backend can sum "today" in the viewer's time
 * zone (token_usage_hours). `hoursSince` on the response is the first hour the
 * scan reports, and says the agent reports hours at all (no capability: the
 * orchestrator asks nothing different). vibe has no per-call timestamps and reports none. Additive
 * inside schema 2: a backend that doesn't know it ignores it.
 *
 * `fileSets` (Claude buckets only): per UTC day, `{ hash, count }` of the
 * session files read that hold at least one line timestamped that day, decided
 * before any counting rule. The backend lets a newer SCANNER_VERSION lower a
 * stored day only while that hash is unchanged (tech spec fix 4).
 *
 * Two things this fixes over the original inline scanner:
 *  - Dedupe. Claude Code writes one JSONL line per content block of an assistant
 *    message and repeats the identical `message.usage` on each (measured ×2.36
 *    overcount). Lines are deduped per file on (requestId, message.id).
 *  - Cost. Every file's parsed totals are cached by (size, mtime); a rescan only
 *    re-parses files that changed. JSONL is append-only, so an unchanged file
 *    can't have new tokens.
 */
const path = require('path');
const crypto = require('crypto');
const { readdir, readFile, stat } = require('fs/promises');

const SCHEMA = 2;
// Bumped only by a PR that REMOVES an over-count, and that PR says so here: the
// backend lets a higher version lower a stored day (when the day's files are
// unchanged), and never a lower or equal one. Adding counts (subagents, the
// 1-hour split) does not bump it. 1: the first versioned scanner (T1).
const SCANNER_VERSION = 1;
// usage-scan-v2: this agent folds subagent logs in when asked (`subagents: true`)
// and reports cacheCreate1h, scannerVersion and fileSets, all within schema 2.
// usage-scan-codex-chats: on `codexChats: true` it also reads each Codex chat's
// own CODEX_HOME (T15).
const CAPABILITIES = Object.freeze(['usage-scan-v2', 'usage-scan-codex-chats']);
const MAX_KEYS_PER_FILE = 200_000;   // dedupe set bound; observed max ~1.7k. Overflow → over-count, reported.
const MAX_CACHED_FILES = 10_000;
// How far back a scan reports hour rows: "today" in any zone (UTC−12 to UTC+14) lies inside the last 38 hours,
// and T6's creation-hour cut wants the last three days.
const HOUR_WINDOW_HOURS = 72;

// `reasoning` stays tagged separately from `output` all the way into
// token_usage_days; the backend folds it into output for reporting. Claude's
// output_tokens already includes thinking, so only pi reports it.
// `cacheCreate1h` is the 1-hour-TTL part of `cacheCreate` (only Claude says).
function emptyDay() { return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, calls: 0 }; }
function ensureDay(days, date) { if (!days[date]) days[date] = emptyDay(); return days[date]; }
function addInto(t, d) { t.input += d.input; t.output += d.output; t.cacheRead += d.cacheRead; t.cacheCreate += d.cacheCreate; t.cacheCreate1h += d.cacheCreate1h || 0; t.reasoning += d.reasoning || 0; t.calls += d.calls; }
/** A parse's calls over all its days (the Codex per-session dedupe's measure). */
function callsOf(parsed) { return Object.values(parsed.days || {}).reduce((a, d) => a + d.calls, 0); }
function mergeDays(into, from) { for (const [date, d] of Object.entries(from)) addInto(ensureDay(into, date), d); }
function cloneDays(days, since) {
  const out = {};
  for (const [date, d] of Object.entries(days)) if (!since || date >= since) out[date] = { ...d };
  return out;
}
// Per-model split of the same tokens: `${backend}\n${model}` → { model, backend, days }.
// `model` and `backend` are '' when the log doesn't say (backend: pi's provider).
function addModelDay(models, model, backend, date) {
  const key = `${backend}\n${model}`;
  if (!models[key]) models[key] = { model, backend, days: {} };
  return ensureDay(models[key].days, date);
}
/**
 * The same per-model split by UTC hour (`YYYY-MM-DDTHH`), into `hours` beside
 * `days`. An hour before `hourSince` is not kept: no scan from now on reports
 * it (a parse is cached, and a later scan's window only starts later).
 */
function addModelHour(models, model, backend, hour, hourSince = '') {
  const key = `${backend}\n${model}`;
  if (!models[key]) models[key] = { model, backend, days: {} };
  if (!hour || hour < hourSince) return emptyDay(); // counted nowhere
  return ensureDay((models[key].hours ||= {}), hour);
}
function mergeModels(into, from) {
  for (const [key, m] of Object.entries(from || {})) {
    if (!into[key]) into[key] = { model: m.model, backend: m.backend, days: {} };
    mergeDays(into[key].days, m.days);
    if (m.hours) mergeDays((into[key].hours ||= {}), m.hours);
  }
}
/** A bucket's models for the response: days from `since`, hours from `hourSince` (none for a model without any). */
function modelList(models, since, hourSince) {
  return Object.values(models || {})
    .map(m => {
      const out = { model: m.model, backend: m.backend, days: cloneDays(m.days, since) };
      const hours = m.hours ? cloneDays(m.hours, hourSince) : {};
      if (Object.keys(hours).length) out.hours = hours;
      return out;
    })
    .filter(m => Object.keys(m.days).length || m.hours);
}
const str = (v) => (typeof v === 'string' ? v : '');
// pi's provider as a backend. termag launches pi on Fireworks through its own
// provider, `termag-fireworks`, which is the backend `fireworks`.
const piBackend = (v) => { const p = str(v); return p === 'termag-fireworks' ? 'fireworks' : p; };
// A Fireworks model id names the backend itself; anything else is the box's default.
// The ids are `accounts/<account>/{models,routers}/<name>` —
// any account, since the gateway's catalog accepts more than termag's.
const FIREWORKS_MODEL_RE = /^accounts\/[^/]+\/(models|routers)\//;
// The backend a Claude entry's model is on, when the model id doesn't say:
// what Claude Code will read, the settings' `env` over the shell's — the same
// order the box script's inference_resource resolves for the launch telemetry:
// Bedrock (the termag
// gateway sets CLAUDE_CODE_USE_BEDROCK), then Vertex, then an ANTHROPIC_BASE_URL
// of the owner's (custom), else Claude Code's own login or key (anthropic).
function claudeDefaultBackend({ home = process.env.HOME || '/home', env = process.env, readFileSync, settingsPath } = {}) {
  let settings = {};
  try {
    const read = readFileSync || require('fs').readFileSync;
    settings = JSON.parse(read(settingsPath || path.join(home, '.claude', 'settings.json'), 'utf8'));
  } catch { /* no settings: the shell's alone */ }
  const se = settings && typeof settings === 'object' && settings.env && typeof settings.env === 'object' ? settings.env : {};
  // The settings' env outranks the shell's even when it is empty (inference_resource).
  const val = (k) => (Object.prototype.hasOwnProperty.call(se, k) ? String(se[k] ?? '') : String(env?.[k] ?? ''));
  const on = (k) => /^(1|true)$/i.test(val(k));
  if (on('CLAUDE_CODE_USE_BEDROCK')) return 'bedrock';
  if (on('CLAUDE_CODE_USE_VERTEX')) return 'vertex';
  if (val('ANTHROPIC_BASE_URL') !== '') return 'custom';
  return 'anthropic';
}

/**
 * A Codex `model_provider` id as a ledger backend: none, or `openai`, is
 * `openai`; the providers a termag Codex chat runs Bedrock on (chat-runner.js
 * codexConfig: `amazon-bedrock-runtime`, and Ergo's `termag-bedrock-ergo`) are
 * `bedrock`, the backend the analytics source prices Codex's Bedrock card for; Vercel AI
 * Gateway's is `vercel` and Fireworks' is `fireworks`, as those chats name
 * their backends; any genuinely unknown provider is `custom`.
 */
const CODEX_BEDROCK_PROVIDERS = new Set(['amazon-bedrock-runtime', 'termag-bedrock-ergo']);
function codexProviderBackend(provider) {
  if (provider === '' || provider === 'openai') return 'openai';
  if (CODEX_BEDROCK_PROVIDERS.has(provider)) return 'bedrock';
  return provider === 'vercel' || provider === 'fireworks' ? provider : 'custom';
}

/**
 * Codex's default backend from what it reads ($CODEX_HOME/config.toml, docs/
 * agent-telemetry.md), mapped by codexProviderBackend. Only the file's top
 * level counts — a `model_provider` under a `[profiles.…]` table is not the
 * default — and a config that can't be read is the default provider. This is
 * only the fallback for a rollout whose session_meta names no provider
 * (parseCodexFile): a config is the home's CURRENT one, and a chat that
 * switched backend (a new thread, chat-runner.js startTurn) has rewritten it
 * for every earlier rollout too.
 */
function codexDefaultBackend({ home = process.env.HOME || '/home', env = process.env, readFileSync, configPath } = {}) {
  const read = readFileSync || require('fs').readFileSync;
  const codexHome = (env && env.CODEX_HOME) || path.join(home, '.codex');
  let text = '';
  try { text = String(read(configPath || path.join(codexHome, 'config.toml'), 'utf8')); } catch { return 'openai'; }
  let section = '';
  for (const line of text.split('\n')) {
    const header = /^\s*\[([^\]]*)\]/.exec(line);
    if (header) { section = header[1]; continue; }
    const kv = /^\s*model_provider\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (kv && section === '') {
      return codexProviderBackend(kv[1] ?? kv[2] ?? '');
    }
  }
  return 'openai';
}
function inc(map, key) { map.set(key, (map.get(key) || 0) + 1); }
function argmax(map, pred) {
  let best = null, n = -1;
  for (const [k, v] of map) if ((!pred || pred(k)) && v > n) { best = k; n = v; }
  return best;
}

/** Claude encodes a cwd into a project-log dir name by replacing '/' and '.' with '-'. */
const encodeClaudeDir = (p) => p.replace(/[/.]/g, '-');

function utcDate(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}
/** The UTC hour `ts` falls in, `YYYY-MM-DDTHH`; null for no time. */
function utcHour(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 13);
}
/** The first hour a scan at `nowMs` reports: HOUR_WINDOW_HOURS hours back, the current hour included. */
function hourWindowStart(nowMs) {
  return new Date(nowMs - (HOUR_WINDOW_HOURS - 1) * 3_600_000).toISOString().slice(0, 13);
}

/**
 * Inverse of agent.js remapPath(): path_remap maps backend paths (`from`) to
 * local paths (`to`); hints we emit must be in backend form again.
 */
function makeUnremap(pathRemap) {
  const pairs = Object.entries(pathRemap || {});
  return {
    unremapPath(p) {
      if (!p || typeof p !== 'string') return p;
      for (const [from, to] of pairs) if (p === to || p.startsWith(to + '/')) return from + p.slice(to.length);
      return p;
    },
    unremapEncodedDir(dir) {
      if (!dir) return dir;
      for (const [from, to] of pairs) {
        const et = encodeClaudeDir(to);
        if (dir === et || dir.startsWith(et + '-')) return encodeClaudeDir(from) + dir.slice(et.length);
      }
      return dir;
    },
  };
}

/** Stable identity of one API response in Claude's JSONL; null → can't dedupe, count it. */
function dedupeKey(entry) {
  const mid = entry.message && entry.message.id;
  if (entry.requestId && mid) return `${entry.requestId}|${mid}`;
  if (mid) return `msg|${mid}`;
  if (entry.uuid) return `uuid|${entry.uuid}`;
  return null;
}

/** The 1-hour-TTL part of a Claude response's cache write, never more than the write itself. */
function cacheCreate1hOf(u, cacheCreate) {
  const cc = u.cache_creation;
  const h = cc && typeof cc === 'object' && typeof cc.ephemeral_1h_input_tokens === 'number' && Number.isFinite(cc.ephemeral_1h_input_tokens) ? cc.ephemeral_1h_input_tokens : 0;
  return Math.max(0, Math.min(h, cacheCreate));
}

/**
 * Parse one Claude session, its files in order (the main file first, then its
 * subagent logs), into deduped day totals + path/branch hints. Pure. One
 * dedupe map spans every file, so a response logged in two of them counts
 * once — as its largest-token record, so a partial with smaller counts than
 * its final can never be the one counted. `fileDates` maps each file's name to
 * the UTC days it has a timestamped line on, whether or not the line counts
 * (the backend's fileSets).
 * `defaultBackend` is the box's resolved Claude backend (claudeDefaultBackend):
 * each entry's model names the backend itself when it is a Fireworks id (or the
 * turn was asked of Auto, whose transcript names the bare serving model), else
 * the entry is on the default. `hourSince` (a UTC hour, hourWindowStart) is
 * where the per-model hours start; '' keeps every hour.
 */
function parseClaudeSession(files, defaultBackend = '', hourSince = '') {
  // Per response (dedupeKey) the record that counts: the one with the largest token total, not
  // the first seen. Today's streaming repeats carry identical counts, so this changes nothing;
  // it keeps a future partial-with-smaller-counts from undercounting the final. The total is
  // input + cacheRead + cacheCreate + output — every billed token — so a record that is smaller
  // in any billed category can never win on a larger one alone. The counted record keeps the
  // FIRST-seen day/hour: a repeat crossing UTC midnight must stay on the day it was first billed,
  // or a rescan moves it and the backend's never-lower guard (same SCANNER_VERSION) keeps the old
  // day too, billing the response twice.
  const kept = new Map();
  const days = {};
  const models = {};
  const cwdCounts = new Map();
  const branchCounts = new Map();
  const fileDates = {};
  let overflow = false;
  const totalOf = (d) => d.input + d.cacheRead + d.cacheCreate + d.output;
  const incHints = (entry) => {
    if (typeof entry.cwd === 'string' && entry.cwd) inc(cwdCounts, entry.cwd);
    if (typeof entry.gitBranch === 'string' && entry.gitBranch) inc(branchCounts, entry.gitBranch);
  };
  const addEntry = (r) => {
    addInto(ensureDay(days, r.date), r.delta);
    addInto(addModelDay(models, r.model, r.backend, r.date), r.delta);
    addInto(addModelHour(models, r.model, r.backend, r.hour, hourSince), r.delta);
  };
  for (const { name, content } of files) {
    const dates = new Set();
    for (const line of content.split('\n')) {
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; } // partial/truncated last line: picked up next scan
      if (!entry || typeof entry !== 'object') continue;
      const date = entry.timestamp ? utcDate(entry.timestamp) : null;
      if (date) dates.add(date);
      const msg = entry.message;
      if (!msg || typeof msg !== 'object' || !msg.usage) continue;
      if (!date) continue;
      const u = msg.usage;
      const delta = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheCreate: u.cache_creation_input_tokens || 0, reasoning: 0, calls: 1 };
      delta.cacheCreate1h = cacheCreate1hOf(u, delta.cacheCreate);
      const model = str(msg.model);
      // An Auto turn's transcript names the model that served it, bare (`message.model`
      // `glm-5p3-flash`, entry `requestedModel` `auto`) — Fireworks, like the full ids and
      // `auto` itself. Without the entry's request name (an older Claude Code), a bare id
      // falls to the box's default backend, as before.
      const backend = FIREWORKS_MODEL_RE.test(model) || model === 'auto' || str(entry.requestedModel) === 'auto' ? 'fireworks' : defaultBackend;
      const rec = { delta, date, model, backend, hour: utcHour(entry.timestamp) };
      const k = dedupeKey(entry);
      // No key: nothing to compare it with, so it counts as it always did — hints included.
      if (k === null) { addEntry(rec); incHints(entry); continue; }
      const had = kept.get(k);
      if (had) {
        // A tie keeps the first-seen record, so identical repeats count as before. A larger
        // repeat replaces the counts but keeps the first-seen date/hour, so a partial logged
        // before UTC midnight and its final after stay on the day the response was first billed.
        if (totalOf(delta) > totalOf(had.delta)) kept.set(k, { ...rec, date: had.date, hour: had.hour });
        continue;
      }
      // The path/branch hints count once per response, as before — the kept record's and an
      // over-the-bound record's alike (a response past the dedupe bound still names its project).
      incHints(entry);
      if (kept.size < MAX_KEYS_PER_FILE) kept.set(k, rec);
      else { overflow = true; addEntry(rec); } // past the bound: over-count, reported, as before
    }
    fileDates[name] = [...dates].sort();
  }
  for (const r of kept.values()) addEntry(r);
  return { days, models, cwdCounts, branchCounts, fileDates, overflow };
}

/** Parse one Claude JSONL file on its own (a session with no subagent logs). Pure. */
function parseClaudeFile(content, defaultBackend = '') {
  return parseClaudeSession([{ name: '', content }], defaultBackend);
}

/**
 * Pure: a bucket's per-day file sets from its sessions' fileDates (name →
 * days): `{ [date]: { hash, count } }`, the hash a sha256 over the sorted
 * names. The names are relative to the bucket's directory.
 */
function fileSetsOf(namesByDate) {
  const out = {};
  for (const [date, names] of Object.entries(namesByDate)) {
    const sorted = [...new Set(names)].sort();
    out[date] = { hash: crypto.createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 32), count: sorted.length };
  }
  return out;
}

/**
 * Parse one Codex rollout file (schema-1 arithmetic; cwd, id and provider from
 * the session_meta header if present). The backend is the rollout's own: Codex
 * records the session's `model_provider` in session_meta (checked on 0.173.0),
 * and a thread never changes provider (a chat that switches between Bedrock and
 * Vercel starts a new one). `defaultBackend`, the home's config.toml default
 * (codexDefaultBackend), is only for a rollout that names none (an older
 * Codex); `backendFromConfig` says the parse used it.
 */
function parseCodexFile(content, defaultBackend = '', hourSince = '') {
  const days = {};
  const models = {};
  const fileDates = new Set(); // every day a line is timestamped, counted or not (fileSets)
  let model = ''; // from the latest turn_context, which precedes its turn's token_count events
  let cwdHint = null;
  let sessionId = null;
  let backend = defaultBackend;
  let backendFromConfig = true;
  let first = true;
  for (const line of content.split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (first) {
      first = false;
      const p = entry.payload;
      if (entry.type === 'session_meta' && p && typeof p.cwd === 'string') cwdHint = p.cwd;
      if (entry.type === 'session_meta' && p && typeof p.id === 'string' && p.id) sessionId = p.id;
      if (entry.type === 'session_meta' && p && typeof p.model_provider === 'string' && p.model_provider) {
        backend = codexProviderBackend(p.model_provider);
        backendFromConfig = false;
      }
    }
    if (entry.timestamp) { const d = utcDate(entry.timestamp); if (d) fileDates.add(d); }
    if (entry.type === 'turn_context' && entry.payload && typeof entry.payload.model === 'string') { model = entry.payload.model; continue; }
    if (entry.type !== 'event_msg') continue;
    const payload = entry.payload;
    if (!payload || payload.type !== 'token_count') continue;
    const u = payload.info && payload.info.last_token_usage;
    if (!u) continue;
    const date = entry.timestamp ? utcDate(entry.timestamp) : null;
    if (!date) continue;
    // Codex's input_tokens holds both cache classes: cached_input_tokens (reads) and, where the backend reports
    // one (Bedrock's Ergo), cache_write_input_tokens (the field name in codex 0.173.0's binary). Both are kept
    // as Codex reports them; the ledger's price adapter takes them out of input (backend usageSpend.ts priceRow).
    const delta = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cached_input_tokens || 0, cacheCreate: u.cache_write_input_tokens || 0, reasoning: 0, calls: 1 };
    addInto(ensureDay(days, date), delta);
    addInto(addModelDay(models, model, backend, date), delta);
    addInto(addModelHour(models, model, backend, utcHour(entry.timestamp), hourSince), delta);
  }
  return { days, models, cwdHint, sessionId, backendFromConfig, fileDates: [...fileDates].sort() };
}

/**
 * Parse one pi session file (one session per file; entries are append-only
 * with unique ids). cwd comes from the `session` header — a real path, not an
 * encoded dir name. Counts any message entry carrying usage (assistant always
 * does; tool results do when a tool ran nested model work) plus `usage`
 * entries (e.g. cache_warm), matching pi's own session totals — so `calls`
 * counts usage-bearing entries here, not strictly model calls; a cache_warm
 * bumps it. pi's `cost`
 * fields are ignored: pi cost will be imputed from infrastructure
 * spend, not from the session file. Dedupe is per-file by entry id — a forked
 * session that copies its parent chain into a new file double-counts it, same
 * known edge as Claude.
 */
function parsePiFile(content, hourSince = '') {
  const seen = new Set();
  const days = {};
  const models = {};
  // A usage entry (cache_warm) names no model: it goes to the session's current one,
  // from the last model_change or assistant message.
  let model = '', backend = '';
  let cwdHint = null;
  let first = true;
  let overflow = false;
  for (const line of content.split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (first) {
      first = false;
      if (entry.type === 'session' && typeof entry.cwd === 'string') cwdHint = entry.cwd;
    }
    if (entry.type === 'model_change') { model = str(entry.modelId); backend = piBackend(entry.provider); continue; }
    let u = null;
    if (entry.type === 'message' && entry.message && typeof entry.message === 'object' && entry.message.usage) u = entry.message.usage;
    else if (entry.type === 'usage' && entry.usage) u = entry.usage;
    if (!u) continue;
    const date = entry.timestamp ? utcDate(entry.timestamp) : null;
    if (!date) continue;
    if (entry.id) {
      if (seen.has(entry.id)) continue;
      if (seen.size < MAX_KEYS_PER_FILE) seen.add(entry.id); else overflow = true;
    }
    if (entry.type === 'message' && entry.message.model) { model = str(entry.message.model); backend = piBackend(entry.message.provider); }
    const delta = { input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0, cacheCreate: u.cacheWrite || 0, reasoning: u.reasoning || 0, calls: 1 };
    addInto(ensureDay(days, date), delta);
    addInto(addModelDay(models, model, backend, date), delta);
    addInto(addModelHour(models, model, backend, utcHour(entry.timestamp), hourSince), delta);
  }
  return { days, models, cwdHint, overflow };
}

function errInfo(err) { return (err && (err.code || err.message)) || String(err); }

/**
 * A scanner owns the per-file cache. One instance lives for the agent's lifetime.
 *   createScanner({ home, pathRemap }).scan({ since }) → schema-2 response
 * `now` (ms) is the clock the hour window is read from (tests set it).
 */
function createScanner({ home = process.env.HOME || '/home', pathRemap = {}, platform = process.platform, now = Date.now } = {}) {
  const cache = new Map(); // absPath → { size, mtimeMs, ...parsed }
  const { unremapPath, unremapEncodedDir } = makeUnremap(pathRemap);

  async function cachedParse(full, parse, stats, onError, key = full) {
    let st;
    try { st = await stat(full); } catch (err) { onError(errInfo(err)); return null; }
    stats.files++;
    const c = cache.get(key);
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) { stats.cached++; return c; }
    let content;
    try { content = await readFile(full, 'utf8'); } catch (err) { onError(errInfo(err)); return null; }
    const parsed = { ...parse(content), size: st.size, mtimeMs: st.mtimeMs };
    cache.set(key, parsed);
    stats.reparsed++;
    return parsed;
  }

  function evict(live) {
    for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
    if (cache.size > MAX_CACHED_FILES) {
      const byAge = [...cache.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
      for (const [key] of byAge.slice(0, cache.size - MAX_CACHED_FILES)) cache.delete(key);
    }
  }

  /**
   * One Claude session's parse, cached under `key` and valid while every
   * member file keeps its size and mtime. `members` are { name, full }, the
   * main file first. A member that can't be read is left out (and reported).
   */
  async function cachedSession(key, members, parse, stats, onError) {
    const present = [];
    for (const m of members) {
      try { const st = await stat(m.full); present.push({ ...m, size: st.size, mtimeMs: st.mtimeMs }); } catch (err) { onError(m.name, errInfo(err)); }
    }
    if (present.length === 0) return null;
    stats.files += present.length;
    const sig = present.map(m => `${m.name}\0${m.size}\0${m.mtimeMs}`).join('\n');
    const c = cache.get(key);
    if (c && c.sig === sig) { stats.cached += present.length; return c; }
    const files = [];
    let failed = false;
    for (const m of present) {
      try { files.push({ name: m.name, content: await readFile(m.full, 'utf8') }); } catch (err) { failed = true; onError(m.name, errInfo(err)); }
    }
    // mtimeMs is the newest member's, for evict()'s age order.
    const parsed = { ...parse(files), sig, mtimeMs: Math.max(...present.map(m => m.mtimeMs)) };
    // A partial read is never cached: the next scan retries it and reports the
    // error again, so the backend keeps skipping the bucket (skippedDirs).
    if (failed) cache.delete(key); else cache.set(key, parsed);
    stats.reparsed += present.length;
    return parsed;
  }

  /**
   * A project directory's sessions: `<id>.jsonl` and, with `subagents`, the
   * `<id>/subagents/*.jsonl` beside it (a session dir whose main file is gone
   * still counts its subagents). Names are relative to the directory.
   */
  async function claudeSessions(dirPath, entries, subagents) {
    const sessions = new Map(); // id → [{ name, full }]
    const add = (id, name) => { if (!sessions.has(id)) sessions.set(id, []); sessions.get(id).push({ name, full: path.join(dirPath, name) }); };
    for (const name of entries) if (name.endsWith('.jsonl')) add(name.slice(0, -'.jsonl'.length), name);
    if (subagents) {
      for (const name of entries) {
        if (name.endsWith('.jsonl')) continue;
        let subs;
        try { subs = await readdir(path.join(dirPath, name, 'subagents')); } catch { continue; } // not a session dir, or no subagents
        for (const f of subs.filter(f => f.endsWith('.jsonl')).sort()) add(name, path.join(name, 'subagents', f));
      }
    }
    return sessions;
  }

  async function scanClaude(live, { subagents = false, hourSince = '' } = {}) {
    const t0 = Date.now();
    const stats = { files: 0, reparsed: 0, cached: 0, durationMs: 0 };
    const errors = [];
    const perDir = new Map();
    const claudeDir = path.join(home, '.claude', 'projects');
    // Resolved once per scan. Cached files (unchanged size+mtime) keep the
    // backend they were parsed with: a settings change re-backends a log only
    // when the log itself changed — an estimate for relative comparison, not
    // a launch-time fact.
    const defaultBackend = claudeDefaultBackend({ home });
    let dirs = [];
    try { dirs = await readdir(claudeDir); } catch { /* no Claude on this host */ }
    for (const dir of dirs) {
      const dirPath = path.join(claudeDir, dir);
      let entries;
      try {
        const s = await stat(dirPath);
        if (!s.isDirectory()) continue;
        entries = await readdir(dirPath);
      } catch (err) { errors.push({ dir, file: null, error: errInfo(err) }); continue; }
      const sessions = await claudeSessions(dirPath, entries, subagents);
      for (const [id, members] of sessions) {
        // The mode is in the key: a scan without subagents must not reuse a parse that had them.
        const key = `${path.join(dirPath, id)}\0${subagents ? 'sub' : 'main'}`;
        live.add(key);
        const parsed = await cachedSession(key, members, (files) => parseClaudeSession(files, defaultBackend, hourSince), stats, (file, error) => errors.push({ dir, file, error }));
        if (!parsed) continue;
        if (parsed.overflow) errors.push({ dir, file: members[0].name, error: 'dedupe-overflow' });
        let agg = perDir.get(dir);
        if (!agg) { agg = { files: 0, days: {}, models: {}, cwdCounts: new Map(), branchCounts: new Map(), namesByDate: {} }; perDir.set(dir, agg); }
        agg.files += Object.keys(parsed.fileDates).length;
        mergeDays(agg.days, parsed.days);
        mergeModels(agg.models, parsed.models);
        for (const [k, v] of parsed.cwdCounts) agg.cwdCounts.set(k, (agg.cwdCounts.get(k) || 0) + v);
        for (const [k, v] of parsed.branchCounts) agg.branchCounts.set(k, (agg.branchCounts.get(k) || 0) + v);
        for (const [name, dates] of Object.entries(parsed.fileDates)) for (const d of dates) (agg.namesByDate[d] ||= []).push(name);
      }
    }
    const buckets = [];
    for (const [dir, agg] of perDir) {
      // Prefer the inline cwd that actually encodes to this dir (the session's
      // origin); a pane that `cd`s writes other cwds that would mis-attribute.
      const cwd = argmax(agg.cwdCounts, (c) => encodeClaudeDir(c) === dir) ?? argmax(agg.cwdCounts);
      const bucket = {
        dir: unremapEncodedDir(dir),
        cwdHint: cwd ? unremapPath(cwd) : null,
        files: agg.files,
        days: agg.days,
        models: agg.models,
        fileSets: fileSetsOf(agg.namesByDate),
      };
      const branch = argmax(agg.branchCounts);
      if (branch) bucket.gitBranch = branch;
      buckets.push(bucket);
    }
    stats.durationMs = Date.now() - t0;
    return { buckets, errors, stats };
  }

  /**
   * The Codex homes a scan reads: ~/.codex (its sessions and its own
   * config.toml, whatever $CODEX_HOME the agent runs under) and, with `chats`, every chat's own CODEX_HOME under
   * ~/.termag/chats. `backend` is the home's config.toml default, the fallback
   * for a rollout whose session_meta names no provider. `prefix` keeps
   * fileSets names apart across homes.
   */
  async function codexHomes(chats) {
    // ~/.codex's own config, never the agent's $CODEX_HOME: the sessions read here are ~/.codex's, so a CODEX_HOME
    // the agent happens to run under (another Codex home's config) must not label their rollouts.
    const homes = [{ sessionsDir: path.join(home, '.codex', 'sessions'), backend: codexDefaultBackend({ home, env: {} }), prefix: '' }];
    if (!chats) return homes;
    const chatsRoot = path.join(home, '.termag', 'chats');
    for (const [base, label] of [[path.join(chatsRoot, 'codex'), 'chats'], [path.join(chatsRoot, 'automations', 'codex'), 'automations']]) {
      let keys = [];
      try { keys = (await readdir(base)).sort(); } catch { continue; } // no Codex chats here
      for (const key of keys) {
        const codexHome = path.join(base, key, 'home');
        // An automation's home is keyed by its chat key (`<projectId>--<workstreamId>`, chat-runner.js codexChatPrepare):
        // its thread runs in `<home>/workspace`, under no project, so the bucket carries the key for the backend.
        homes.push({ sessionsDir: path.join(codexHome, 'sessions'), backend: codexDefaultBackend({ env: {}, configPath: path.join(codexHome, 'config.toml') }), prefix: `${label}/${key}/`, chatKey: label === 'automations' ? key : null });
      }
    }
    return homes;
  }

  async function scanCodex(live, { chats = false, hourSince = '' } = {}) {
    const t0 = Date.now();
    // backendFromConfig: rollouts whose session_meta named no provider, so their backend is the config's.
    const stats = { files: 0, reparsed: 0, cached: 0, backendFromConfig: 0, durationMs: 0 };
    const errors = [];
    const sessions = []; // { name, parsed } of every rollout, before the per-session dedupe
    for (const h of await codexHomes(chats)) {
      const sessionsDir = h.sessionsDir;
      let years = [];
      try { years = (await readdir(sessionsDir)).sort(); } catch { continue; } // no codex
      for (const year of years) {
        let months = [];
        try { months = (await readdir(path.join(sessionsDir, year))).sort(); } catch { continue; }
        for (const month of months) {
          let dayDirs = [];
          try { dayDirs = (await readdir(path.join(sessionsDir, year, month))).sort(); } catch { continue; }
          for (const dayDir of dayDirs) {
            const dayPath = path.join(sessionsDir, year, month, dayDir);
            let files;
            try {
              const s = await stat(dayPath);
              if (!s.isDirectory()) continue;
              files = (await readdir(dayPath)).sort();
            } catch { continue; }
            for (const file of files) {
              if (!file.endsWith('.jsonl')) continue;
              const full = path.join(dayPath, file);
              // The backend is in the key: a home whose config changes provider reparses.
              const key = `${full}\0${h.backend}`;
              live.add(key);
              const name = h.prefix + path.join(year, month, dayDir, file);
              const parsed = await cachedParse(full, (content) => parseCodexFile(content, h.backend, hourSince), stats, (error) => errors.push({ file: name, error }), key);
              if (!parsed) continue;
              if (parsed.backendFromConfig) stats.backendFromConfig++;
              sessions.push({ name, parsed, chatKey: h.chatKey || null });
            }
          }
        }
      }
    }
    // One session id counts once: the file with the most calls (a copy is a
    // prefix of its thread), the first in scan order on a tie.
    const winner = new Map();
    for (const s of sessions) {
      const id = s.parsed.sessionId;
      if (!id) continue;
      const w = winner.get(id);
      if (!w || callsOf(s.parsed) > callsOf(w.parsed)) winner.set(id, s);
    }
    const byCwd = new Map(); // cwdHint|'' → { days, models, namesByDate, chatKeys }
    for (const s of sessions) {
      const key = s.parsed.cwdHint ? unremapPath(s.parsed.cwdHint) : '';
      if (!byCwd.has(key)) byCwd.set(key, { days: {}, models: {}, namesByDate: {}, chatKeys: new Set() });
      const b = byCwd.get(key);
      b.chatKeys.add(s.chatKey); // null for a rollout outside any automation's home
      // Every file on disk is in the day's set, a duplicate one too; its tokens only once.
      for (const d of s.parsed.fileDates || []) (b.namesByDate[d] ||= []).push(s.name);
      if (s.parsed.sessionId && winner.get(s.parsed.sessionId) !== s) continue;
      mergeDays(b.days, s.parsed.days);
      mergeModels(b.models, s.parsed.models);
    }
    // `chatKey` only when every rollout in the bucket is in one automation's home: a bucket shared with a chat, a
    // pane or a second automation would hand their tokens to that automation's workstream.
    const buckets = [...byCwd.entries()].map(([cwd, b]) => {
      const [only] = b.chatKeys;
      return { cwdHint: cwd || null, days: b.days, models: b.models, fileSets: fileSetsOf(b.namesByDate), ...(b.chatKeys.size === 1 && only ? { chatKey: only } : {}) };
    });
    stats.durationMs = Date.now() - t0;
    return { buckets, errors, stats };
  }

  async function scanVibe() {
    const t0 = Date.now();
    const stats = { files: 0, durationMs: 0 };
    const errors = [];
    const days = {};
    const sessionDir = path.join(home, '.vibe', 'logs', 'session');
    let dirs = [];
    try { dirs = await readdir(sessionDir); } catch { /* no vibe */ }
    for (const dir of dirs) {
      // Directory name format: session_YYYYMMDD_HHMMSS_<id>. NOTE: this is the
      // local wall clock at session START, unlike the UTC per-call dates above.
      const m = dir.match(/^session_(\d{4})(\d{2})(\d{2})_/);
      if (!m) continue;
      const date = `${m[1]}-${m[2]}-${m[3]}`;
      try {
        const meta = JSON.parse(await readFile(path.join(sessionDir, dir, 'meta.json'), 'utf8'));
        stats.files++;
        const s = meta.stats;
        if (!s) continue;
        const d = ensureDay(days, date);
        d.input += s.session_prompt_tokens || 0;
        d.output += s.session_completion_tokens || 0;
        d.calls += s.steps || 1;
      } catch (err) { errors.push({ file: `${dir}/meta.json`, error: errInfo(err) }); }
    }
    stats.durationMs = Date.now() - t0;
    return { buckets: [{ cwdHint: null, days }], errors, stats };
  }

  /** pi sessions (pi). Buckets keyed by the session header's cwd, like codex. */
  async function scanPi(live, { hourSince = '' } = {}) {
    const t0 = Date.now();
    const stats = { files: 0, reparsed: 0, cached: 0, durationMs: 0 };
    const errors = [];
    const byCwd = new Map(); // cwdHint|'' → { days, models }
    const sessionsDir = path.join(home, '.pi', 'agent', 'sessions');
    let dirs = [];
    try { dirs = await readdir(sessionsDir); } catch { /* no pi on this host */ }
    for (const dir of dirs) {
      const dirPath = path.join(sessionsDir, dir);
      let files;
      try {
        const s = await stat(dirPath);
        if (!s.isDirectory()) continue;
        files = await readdir(dirPath);
      } catch (err) { errors.push({ dir, file: null, error: errInfo(err) }); continue; }
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue;
        const full = path.join(dirPath, file);
        live.add(full);
        const rel = `${dir}/${file}`;
        const parsed = await cachedParse(full, (content) => parsePiFile(content, hourSince), stats, (error) => errors.push({ dir, file: rel, error }));
        if (!parsed) continue;
        if (parsed.overflow) errors.push({ dir, file: rel, error: 'dedupe-overflow' });
        const key = parsed.cwdHint ? unremapPath(parsed.cwdHint) : '';
        if (!byCwd.has(key)) byCwd.set(key, { days: {}, models: {} });
        mergeDays(byCwd.get(key).days, parsed.days);
        mergeModels(byCwd.get(key).models, parsed.models);
      }
    }
    const buckets = [...byCwd.entries()].map(([cwd, b]) => ({ cwdHint: cwd || null, days: b.days, models: b.models }));
    stats.durationMs = Date.now() - t0;
    return { buckets, errors, stats };
  }

  /**
   * `subagents: true` folds `<session>/subagents/*.jsonl` into each Claude
   * session (the orchestrator sends it only under usage-ledger-writes-enabled).
   */
  async function scan({ since, subagents = false, codexChats = false } = {}) {
    const live = new Set();
    // A cached parse keeps the hours from its own (earlier) window start, a superset of this one: modelList trims them.
    const hourSince = hourWindowStart(now());
    const [claude, codex, mistral, pi] = await Promise.all([
      scanClaude(live, { subagents: subagents === true, hourSince }), scanCodex(live, { chats: codexChats === true, hourSince }), scanVibe(), scanPi(live, { hourSince }),
    ]);
    evict(live);

    // Every pi session is reported as the provider `pi` here, pi on
    // Fireworks (termag-pi-fireworks) included; models[] carries the split,
    // backend `fireworks` for those (piBackend).
    const sources = { claude, codex, mistral, pi };
    const providers = {};
    const days = {};
    for (const [pid, src] of Object.entries(sources)) {
      const total = {};
      for (const b of src.buckets) mergeDays(total, b.days);
      providers[pid] = cloneDays(total, since);
      mergeDays(days, providers[pid]);
      src.buckets = src.buckets.map(b => ({
        ...b, days: cloneDays(b.days, since), models: modelList(b.models, since, hourSince),
        ...(b.fileSets ? { fileSets: cloneDays(b.fileSets, since) } : {}),
      }));
    }
    return {
      schema: SCHEMA,
      scannerVersion: SCANNER_VERSION,
      subagents: subagents === true,
      codexChats: codexChats === true,
      hoursSince: hourSince,
      scannedAt: new Date(now()).toISOString(),
      host: { home, platform, pathRemap },
      days,
      providers,
      sources,
    };
  }

  return { scan, _cache: cache };
}

module.exports = {
  SCHEMA, SCANNER_VERSION, CAPABILITIES, HOUR_WINDOW_HOURS, createScanner, encodeClaudeDir, makeUnremap, dedupeKey, parseClaudeFile, parseClaudeSession, parseCodexFile, parsePiFile,
  _internals: { fileSetsOf, ensureDay, mergeDays, cloneDays, modelList, utcDate, utcHour, hourWindowStart, claudeDefaultBackend, codexDefaultBackend, codexProviderBackend, MAX_KEYS_PER_FILE, MAX_CACHED_FILES },
};
