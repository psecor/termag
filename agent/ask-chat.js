'use strict';
// An agent-to-agent ask as a chat on its target project (ask-chat-v1).
// The orchestrator gives each
// thread a workstream of its own (`ask-<thread>`, provider claude-chat), and
// every ask on the thread is one turn of that chat in the chat runner
// (chat-runner.js), so the owner sees it in the simple UI and can answer in
// it. The clone and the report stay deploy/termag-subagent-run's, called as
// phases:
//
//   ask-run   job file -> `--prepare` (the thread's clone of the committed
//             code) -> chat-send in that clone, bypassPermissions, the
//             orchestrator's system prompt, the asker's git identity
//   turn end  the turn's stream-json `result` event -> `--report` (bundle,
//             or the branches the clone pushed (ask-push-v1), then the
//             reply, to /api/cli/v1/ask/runs/<id>/...)
//   dropped   a queued ask the chat never ran -> `--fail`
//
// A person's message in that chat (chat-send with `ask`) is prepared the
// same way and runs as a turn with no run: nothing is reported for it, and
// what it commits goes up with the thread's next ask.
//
// A job file is the run's until it is reported: `stage` is `preparing`,
// `sent` (queued or running in the chat) or `reporting` (the reporter's pid
// beside it), and a canceled run's file is removed, which is what keeps it
// from being reported.
//
// Steering (ask-steer-v1):
// an ask-run with `live` runs as a live turn, and one with `steerOf` goes into
// the live turn that ask runs in, as another user message (chat-runner.js
// steerAsk). The turn's chain of asks is its asks.json; when it ends, the
// report goes to the last one that reached Claude, with Claude's last result
// after that message. The ask it joined becomes a tombstone (`superseded`,
// `supersededBy`) until then. A follow-up the turn can't take is refused and
// starts nothing here: the orchestrator holds it as the thread's next turn, so
// at most one run ever works in the thread's clone.

const fs = require('fs');
const path = require('path');
const askRun = require('./ask-run');
const { sessionIdFrom } = require('./chat-turn');
const { userMessageKind } = require('./tool-group-headings');
const { WORKFLOW_SCOPE_HINT, isWorkflowScopeRefusal } = require('./workflow-scope');
const { backendFallbackOf, codexTreeRefusal, readCheckoutFacts } = require('./chat-runner');

// ask-model-v1: an ask-run's `model` (termag ask --model) is the turn's --model.
// ask-backend-v1: an ask-run's, or a person's message's, `backend` (termag ask --model fireworks:<id>) goes to the
// chat runner with its model, fast model, window and menu, as a chat-send's does (chat-runner.js backendOf).
// ask-effort-v1: an ask-run's, or a person's message's, `effort` (termag ask --effort) is the turn's --effort, as a
// chat-send's is (chat-runner.js claudeEffortArg; the runner checks it again, and an engine that takes none drops it).
// ask-codex-v1: an ask-run's, or a person's message's, `engine: 'codex'` (the thread's chat is a Codex chat: termag ask
// on a Codex chat's GPT model) goes to the chat runner with its model's
// us.openai profile and the gateway, as a Codex chat-send's does; the runner runs the ask's turn on Codex (codex-app.js).
// ask-backend-fallback-v1: an ask-run's, or a person's message's, `backendFallback` (the orchestrator defaulted the turn to
// Fireworks; nobody picked a model) goes to the chat runner with the backend, which runs the turn on Claude where Fireworks
// can't start (chat-runner.js chat-backend-fallback-v1), and the reply leads with that (withFallbackNotice).
const ASK_BACKEND_FALLBACK_CAPABILITY = 'ask-backend-fallback-v1';
const CAPABILITIES = ['ask-chat-v1', 'ask-steer-v1', 'ask-model-v1', 'ask-backend-v1', 'ask-effort-v1', 'ask-codex-v1', ASK_BACKEND_FALLBACK_CAPABILITY];
/** The chat's effort levels (chat-runner.js EFFORT_LEVELS); anything else, Default included, is no effort. */
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The job's `effort`, when it is one of the levels; none runs at the model's default. */
function effortOf(msg) {
  return typeof msg.effort === 'string' && EFFORT_LEVELS.includes(msg.effort) ? { effort: msg.effort } : {};
}
/** An ask-run `model` the chat runner may launch with (chat-runner.js claudeModelArg): a tier alias or a US Anthropic profile id. */
const LAUNCH_MODEL = /^(opus|sonnet|haiku|us\.anthropic\.claude-[A-Za-z0-9._:-]{1,80})$/;
const { codexBedrockModel } = require('./chat-engines');
/**
 * The job's launch: on a model backend (`backend` and its `model`, with the
 * fast model, window and menu when named), or a Claude `model` this runner
 * takes; anything else is left out (the box's default). A backend the chat
 * runner can't start is refused there, so a Fireworks turn never runs on Claude.
 */
function modelOf(msg) {
  // ask-codex-v1: on Codex, with its profile and the gateway; the runner refuses a turn missing either (notReady), so
  // a Codex ask never runs on Claude instead.
  if (msg.engine === 'codex') {
    return {
      engine: 'codex',
      ...(codexBedrockModel(msg.model) ? { model: msg.model } : {}),
      ...(typeof msg.codexGateway === 'string' && msg.codexGateway ? { codexGateway: msg.codexGateway } : {}),
    };
  }
  if (typeof msg.backend === 'string' && msg.backend) {
    return {
      backend: msg.backend, model: typeof msg.model === 'string' ? msg.model : null,
      ...(typeof msg.fastModel === 'string' ? { fastModel: msg.fastModel } : {}),
      ...(Number.isInteger(msg.context) && msg.context > 0 ? { context: msg.context } : {}),
      ...(typeof msg.models === 'string' && msg.models ? { models: msg.models } : {}),
      // fireworks-tool-search-enabled (chat-runner.js backendOf): MCP tool search on the backend.
      ...(msg.toolSearch === true ? { toolSearch: true } : {}),
      // ask-backend-fallback-v1: Fireworks only, with no model (the box's default) or a Claude one the runner takes.
      ...(backendFallbackOf(msg.backend, msg.backendFallback) ? { backendFallback: backendFallbackOf(msg.backend, msg.backendFallback) } : {}),
    };
  }
  return typeof msg.model === 'string' && LAUNCH_MODEL.test(msg.model) ? { model: msg.model } : {};
}
const RUN_ID_RE = /^[a-z0-9]{8,40}$/;
/**
 * ask-codex-v1: a Codex ask runs Full access on the thread's clone, whose tree
 * is seeded from the source workstream's commit, so the clone's own check
 * (chat-runner.js codexTreeRefusal) can pass on a tree a Codex chat on the
 * source is refused for: a same-repo PR workstream's clone tracks
 * origin/<default> while its tree is the PR commit. Judge the source here,
 * where the checkout is known, and carry the verdict to the turn.
 */
async function codexSourceRefusal(source, msg, readFacts = readCheckoutFacts, {
  waitForCheckout = false, waitMs = CHECKOUT_WAIT_MS, deferIfStillLanding = false, canceled = null, deferred = null,
} = {}) {
  if (!source || !msg || modelOf(msg).engine !== 'codex') return null;
  // A checkout that could not be read is refused, not run: readCheckoutFacts already reports an unreadable
  // checkout as facts codexTreeRefusal refuses, so a throw here is unexpected and must not drop the verdict.
  let facts = null;
  try { facts = await readFacts(source); } catch { facts = null; }
  // A pane checkout leaves the project askable while its fetch still runs (deploy/termag-subagent-run
  // wait_for_checkout): the worktree is there but its first commit is not, which readCheckoutFacts reports as
  // unreadable. Wait for it, as --prepare would, rather than refuse an ask the clone can still make.
  const landing = f => Boolean(f) && f.repo === true && f.unreadable === true;
  if (waitForCheckout && landing(facts)) {
    // The runner's wait_for_checkout (deploy/termag-subagent-run) reads HEAD once more before its budget is spent,
    // in steps of two seconds: an odd budget's last read lands a second past it. Give this verdict one poll interval
    // of grace, so it never precedes a read the clone's own wait would still make (a checkout landing in that gap is
    // not refused). A zero budget is the one look the script gives, so it takes no grace. A deferring wait (a
    // person's send, below) takes none either: its expiry is not a refusal.
    const grace = waitMs > 0 && !deferIfStillLanding ? CHECKOUT_POLL_MS : 0;
    const deadline = Date.now() + waitMs + grace;
    while (landing(facts) && Date.now() < deadline && !(canceled && canceled())) {
      await new Promise(resolve => setTimeout(resolve, CHECKOUT_POLL_MS));
      try { facts = await readFacts(source); } catch { facts = null; }
    }
    // A person's message rides the chat-send RPC, which the orchestrator answers within 60 s (backend
    // services/chatRunner.ts CHAT_SEND_TIMEOUT_MS), and the clone and turn start need part of that budget too:
    // past this shorter wait the checkout is still landing, so do not refuse an unborn HEAD — the clone's own
    // wait and the verdict taken again after it (sendMessage) decide. `deferred` tells sendMessage to hand
    // prepare the remaining, bounded wait (the job's checkoutWaitS) rather than let it skip the wait and fail.
    if (deferIfStillLanding && landing(facts)) { if (deferred) deferred.value = true; return null; }
  }
  return codexTreeRefusal(facts);
}
const PHASES_MARKER = 'Phases: ask-chat-v1';
const TRUSTED_MODE = 'bypassPermissions';
/** An ask's mode: its own, or the lower one the orchestrator capped it at (ask-run.js CAPPED_MODES). */
const askMode = (capped) => (askRun.CAPPED_MODES.includes(capped) ? capped : TRUSTED_MODE);
// The script waits up to five minutes for a checkout to land, then clones.
const PREPARE_TIMEOUT_MS = 15 * 60 * 1000;
// The same wait (deploy/termag-subagent-run CHECKOUT_WAIT_S, polled as its wait_for_checkout does), for the source
// verdict that now runs before the clone: a pane checkout's first commit may not have landed when the ask arrives.
// The runner inherits this process's env, so the wait it will use is this one (TERMAG_SUBAGENT_CHECKOUT_WAIT_S, in
// seconds); unset or unusable, the script's own default of five minutes.
const CHECKOUT_WAIT_MS = checkoutWaitMs(process.env.TERMAG_SUBAGENT_CHECKOUT_WAIT_S);
function checkoutWaitMs(v) {
  const s = Number(v);
  return typeof v === 'string' && v.trim() !== '' && Number.isFinite(s) && s >= 0 ? s * 1000 : 5 * 60 * 1000;
}
const CHECKOUT_POLL_MS = 1000;
// A person's message is answered by the chat-send RPC, which the orchestrator drops after 60 s (backend
// services/chatRunner.ts CHAT_SEND_TIMEOUT_MS); the clone and the turn's start need part of that budget. So
// its source wait is bounded well inside it, and past the bound the wait defers instead of refusing (a
// message that is still landing is judged again after the clone, not dropped while the box answers).
const PERSON_SEND_CHECKOUT_WAIT_MS = 15_000;
// Still landing past that bound, the send hands its prepare a bounded checkout wait of its own (the job's
// checkoutWaitS, deploy/termag-subagent-run wait_for_checkout): without one prepare skips the wait for a person's
// message and fails on the unborn HEAD it finds, dropping the message though the clone could still be made. The two
// waits together stay well inside the 60 s RPC, leaving room for the clone and the turn's start.
const PERSON_SEND_PREPARE_WAIT_S = 20;
const STOPPED = 'The ask\'s turn on the target box stopped before Claude answered.';
const STOPPED_FOLLOW_UP = 'The ask\'s turn on the target box stopped before Claude answered this follow-up.';

// A stopped turn has no result, but Claude may have written to the asker on
// the way (a question, a request for more boxes): its last such text follows.
const STOPPED_LAST_TEXT = 'Claude\'s last message in this turn, before it stopped:';

function jobsDir(home, stateRoot) { return path.join(askRun.stateDir(home, stateRoot), 'jobs'); }

/** Only a runner that has the phases: an older install keeps the headless run. */
function askChatCapable(home, fsImpl = fs) {
  if (!askRun.askRunnerInstalled(home, fsImpl)) return false;
  try { return fsImpl.readFileSync(askRun.runnerPath(home), 'utf8').includes(PHASES_MARKER); } catch { return false; }
}

/** The chat an ask-run names, or a thrown Error. */
function chatOf(msg) {
  const c = msg && msg.chat;
  if (!c || typeof c !== 'object') throw new Error('chat required');
  if (typeof c.chatKey !== 'string' || !/^[A-Za-z0-9_.-]{1,160}$/.test(c.chatKey) || c.chatKey.includes('..')) throw new Error('chat.chatKey is malformed');
  return {
    chatKey: c.chatKey,
    projectId: String(c.projectId || ''),
    workstream: String(c.workstream || ''),
    workstreamId: c.workstreamId != null ? String(c.workstreamId) : null,
    // The project's name, for the turn's telemetry resource (chat-runner.js chatTelemetryEnv); an older orchestrator sends none.
    ...(typeof c.project === 'string' && c.project ? { project: c.project } : {}),
  };
}

/** The text of a user message's content: a string, or its text blocks. */
function contentText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : null;
}

/**
 * Text Claude wrote in the main conversation (not a subagent's): an
 * assistant message with a non-empty text block.
 */
function isAnswerText(ev) {
  if (!ev || ev.type !== 'assistant' || ev.parent_tool_use_id || !ev.message) return false;
  const text = contentText(ev.message.content);
  return typeof text === 'string' && text.trim() !== '';
}

/**
 * A prompt Claude took in (its replay): a line the chat shows as a person's
 * or an ask's message (tool-group-headings.js userMessageKind, as
 * chat/sdkChat.ts draws it). A task's notification, a reminder, a local
 * command's or /compact's echo, a compaction's summary, Claude Code's own
 * text and a subagent's prompt are not. A line with no text (an image) is.
 */
function isPrompt(ev) {
  if (!ev || ev.type !== 'user' || ev.isReplay !== true) return false;
  const text = contentText(ev.message && ev.message.content);
  return userMessageKind(ev, typeof text === 'string' ? text : '', false) === 'message';
}

/**
 * The reply of a finished turn, as the result event termag-subagent-run
 * reports: Claude's own last `result`, else an error naming why there is
 * none (stopped, or the runner's last error) followed by the last text Claude
 * wrote in the turn, if any, keeping the session so the thread's next ask
 * resumes it. A background task (a Monitor, a background
 * command or agent) that ends after Claude answered wakes it into another
 * `result` in the same turn, often a short "that was my watcher" note, so the
 * reply is every result's text since the last prompt Claude took in
 * (isPrompt), in order: a wake-up never replaces the answer. An error
 * result (an interrupt) ends its attempt: the reply is the results after the
 * last one, or that error alone when it is the last result. With `after` (a follow-up steered into
 * the turn), only results after Claude took that message in count: its
 * replay (--replay-user-messages) is where it did. A log with no such replay
 * (an older Claude) falls back to the last result.
 */
function turnResult(log, after = null) {
  const events = [];
  for (const line of log.split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* not a whole line */ }
  }
  let from = 0;
  let replayed = false;
  if (after != null) {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev && ev.type === 'user' && ev.isReplay === true && contentText(ev.message && ev.message.content) === after) { from = i + 1; replayed = true; break; }
    }
  }
  let result = null;
  let texts = [];
  let runnerError = null;
  let said = null;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (i >= from && isAnswerText(ev)) said = contentText(ev.message.content).trim() || said;
    if (ev && ev.type === 'result') {
      if (i < from) continue;
      // A usage-only verdict (a stop that took Codex before its completion, codex-app.js writeResult) is the chat's
      // cost, not the ask's answer: leave it to the partial-answer fallback below.
      if (ev.usageOnly === true) continue;
      // An error result ends its attempt: an error, or an answer after one, starts the reply over.
      if (ev.is_error === true || (result && result.is_error === true)) texts = [];
      result = ev;
      if (typeof ev.result === 'string' && ev.result.trim()) texts.push(ev.result);
    } else if (ev && ev.type === 'runner-error' && typeof ev.message === 'string') runnerError = ev.message;
    else if (i >= from && isPrompt(ev)) { texts = []; said = null; }
  }
  // An older Claude's log without the follow-up's replay can't tell its results apart: the last one.
  if (result && after != null && !replayed) return result;
  if (result) {
    const text = texts.join('\n\n');
    return text && text !== result.result ? { ...result, result: text } : result;
  }
  const stopped = replayed ? STOPPED_FOLLOW_UP : STOPPED;
  const why = runnerError ? `${stopped} ${runnerError}` : stopped;
  return {
    type: 'result',
    subtype: 'error_turn_stopped',
    is_error: true,
    result: said ? `${why}\n\n${STOPPED_LAST_TEXT}\n\n${said}` : why,
    session_id: sessionIdFrom(log) || undefined,
    num_turns: null,
  };
}

/**
 * Who a finished turn answers (chat-runner.js keeps the chain): the ask it
 * started with, then those steered into it (`steered`, from asks.json), each
 * `delivered` once the wrapper wrote it to Claude (its inbox file is
 * `.sent`) and `waiting` while its inbox file is still there. The target is
 * the last delivered one. A later one was taken out of the inbox for the next
 * turn, so the target is superseded and nothing is reported for it (`report`
 * false); one still waiting, of a stopped turn, is `lost`.
 */
function turnTarget(head, steered, { delivered, waiting }) {
  const chain = [{ runId: head, text: null }, ...steered];
  let target = 0;
  for (let i = 1; i < chain.length; i++) if (delivered(chain[i])) target = i;
  const later = chain.slice(target + 1);
  return {
    runId: chain[target].runId,
    after: target > 0 ? chain[target].text : null,
    superseded: chain.slice(0, target).map(e => e.runId),
    report: later.length === 0,
    lost: later.filter(e => waiting(e)).map(e => e.runId),
  };
}

/**
 * A reply from a turn that ran read-only (chat-runner.js settleTurnMode
 * refused bypassPermissions) leads with that, so the asker sees why nothing
 * was changed, not only Claude's account of it.
 */
function withReadOnlyNotice(result, readOnly, fix) {
  if (typeof readOnly !== 'string' || !readOnly) return result;
  const back = typeof fix === 'string' && fix ? ` To give it its tools back, on the box, ${fix}.` : '';
  const notice = `[termag: this turn ran read-only, with only Read, Grep and Glob, because ${readOnly}. It could not edit files, run commands or commit.${back}]`;
  return { ...result, result: `${notice}\n\n${typeof result.result === 'string' ? result.result : ''}` };
}

/**
 * ask-backend-fallback-v1: the reply of a turn the orchestrator defaulted to
 * Fireworks says where it ran (`ranOn`, and `fellBack` with its reason when
 * Fireworks could not start on the box and Claude answered), as the turn's
 * start recorded it (chat-runner.js fallbackReport). A fallback also leads
 * the reply with a line, so the asker's inbox shows it whatever the
 * orchestrator does with the fields. A turn without a fallback is unchanged.
 */
function withFallbackNotice(result, meta, log = '') {
  if (!meta || (meta.ranOn !== 'fireworks' && meta.ranOn !== 'claude')) return result;
  // A turn whose start says it never had a process ran nowhere, whatever its meta still says (chat-runner.js clears
  // it there, best effort): its log is the turn's own word, appended before the start failure is reported.
  if (neverStarted(log)) return result;
  if (meta.fellBack !== true) return { ...result, ranOn: meta.ranOn };
  const reason = typeof meta.fallbackReason === 'string' && meta.fallbackReason ? meta.fallbackReason : 'it is not set up';
  const notice = `[termag: Fireworks, termag's default, could not start on this box (${reason}), so this turn ran on Claude.]`;
  return { ...result, ranOn: 'claude', fellBack: true, fallbackReason: reason, result: `${notice}\n\n${typeof result.result === 'string' ? result.result : ''}` };
}

/** Whether a turn's log (events.jsonl) has its start saying no process ran (chat-runner.js `notStarted`). */
function neverStarted(log) {
  for (const line of String(log || '').split('\n')) {
    if (!line.includes('"notStarted"')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && ev.type === 'turn-start' && ev.notStarted === true) return true;
    } catch { /* not an event */ }
  }
  return false;
}

/** A tool result's text: a string, or its text blocks. */
function toolResultText(block) {
  const c = block && block.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : '';
}

/**
 * A reply whose turn had a push GitHub refused for want of the `workflow`
 * scope (workflow-scope.js) ends with termag's line on why and what to do, so
 * the asker sees it even when Claude's answer doesn't explain. Only failed
 * tool results (a push GitHub refused exits non-zero) since the turn's last
 * prompt (isPrompt) count, so a successful push or an earlier turn's refusal
 * adds nothing.
 */
function withPushScopeNotice(result, log) {
  let refused = false;
  for (const line of String(log || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (isPrompt(ev)) { refused = false; continue; }
    if (refused || !ev || ev.type !== 'user' || !Array.isArray(ev.message && ev.message.content)) continue;
    refused = ev.message.content.some(b => b && b.type === 'tool_result' && b.is_error === true && isWorkflowScopeRefusal(toolResultText(b)));
  }
  if (!refused) return result;
  const text = typeof result.result === 'string' ? result.result : '';
  if (text.includes(WORKFLOW_SCOPE_HINT)) return result;
  return { ...result, result: text ? `${text}\n\n[${WORKFLOW_SCOPE_HINT}]` : `[${WORKFLOW_SCOPE_HINT}]` };
}

/** The reason the script logged for a failed phase (`failed: <reason>`), else the error. */
function failureReason(err) {
  const lines = String((err && err.stderr) || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /failed: (.+)$/.exec(lines[i]);
    if (m) return m[1];
  }
  return (err && err.message) || 'the thread could not be prepared';
}

function createAskChat({ home, chats, spawn, fsImpl = fs, log = () => {}, readFacts = readCheckoutFacts, stateRoot, agentConfig }) {
  const jobs = jobsDir(home, stateRoot);
  const runnerEnv = () => askRun.runnerEnv({ stateRoot, agentConfig });
  const logs = path.join(path.dirname(jobs), 'logs');
  const jobFile = runId => path.join(jobs, `${runId}.json`);
  const readJob = file => { try { return JSON.parse(fsImpl.readFileSync(file, 'utf8')); } catch { return null; } };
  const writeJob = (file, job) => {
    const tmp = `${file}.tmp`;
    fsImpl.writeFileSync(tmp, JSON.stringify(job), { mode: 0o600 });
    fsImpl.renameSync(tmp, file);
  };
  const setStage = (file, stage) => {
    const job = readJob(file);
    if (!job) return false;
    writeJob(file, { ...job, stage });
    return true;
  };
  const ensureDirs = () => {
    fsImpl.mkdirSync(jobs, { recursive: true, mode: 0o700 });
    fsImpl.mkdirSync(logs, { recursive: true, mode: 0o700 });
  };

  /** A phase that reports to the orchestrator itself, detached so an agent restart leaves it running. */
  function spawnPhase(args, logName) {
    ensureDirs();
    const fd = fsImpl.openSync(path.join(logs, `${logName}.log`), 'a', 0o600);
    let child;
    try {
      child = spawn(askRun.runnerPath(home), args, { detached: true, stdio: ['ignore', fd, fd], cwd: home, env: runnerEnv() });
    } finally {
      fsImpl.closeSync(fd);
    }
    if (!child || !child.pid) throw new Error(`${askRun.RUNNER} did not start`);
    child.unref();
    return child.pid;
  }

  function fail(runId, reason) {
    const file = jobFile(runId);
    if (!fsImpl.existsSync(file)) return;
    log(`[ASK] run ${runId}: ${reason}`);
    try { spawnPhase(['--fail', file, reason], runId); } catch (err) { log(`[ASK] run ${runId}: could not report the failure: ${err.message}`); }
  }

  // A run's --prepare, by run id, so a cancel can stop it (and the git under it).
  const preparing = new Map();

  async function prepare(file, runId = null) {
    const stdout = await new Promise((resolve, reject) => {
      // Its own process group (execFile drops `detached`): git inherits the
      // thread lock's fd, so stopping only the script would leave the clone
      // holding the lock.
      const child = spawn(askRun.runnerPath(home), ['--prepare', file], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: home, env: runnerEnv() });
      if (runId) preparing.set(runId, child);
      let out = '';
      let err = '';
      const keep = (s, chunk) => (s.length < 1024 * 1024 ? s + chunk : s);
      child.stdout.on('data', c => { out = keep(out, String(c)); });
      child.stderr.on('data', c => { err = keep(err, String(c)); });
      const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }, PREPARE_TIMEOUT_MS);
      const done = (e) => {
        clearTimeout(timer);
        if (runId) preparing.delete(runId);
        if (e) { e.stderr = err; reject(e); } else resolve(out);
      };
      child.on('error', done);
      child.on('close', (code, signal) => done(code === 0 ? null : new Error(`--prepare exited ${signal || code}`)));
    });
    const last = String(stdout || '').trim().split('\n').pop();
    const prep = JSON.parse(last);
    if (!prep || typeof prep.repoDir !== 'string' || !path.isAbsolute(prep.repoDir)) throw new Error('the runner named no clone');
    return prep;
  }

  const systemPromptFile = repoDir => path.join(path.dirname(repoDir), 'system-prompt.txt');

  /**
   * What the turn's `ask` says of the clone --prepare made. A bundle-mode
   * clone: where the turn writes PR descriptions (termag-subagent-run's
   * pr_body_file and pr_dir), as --prepare names them; a runner that names
   * none keeps them in the same place, the clone's .git. A push-mode clone:
   * that it is one, and its branch (the chat runner's read-only fix names
   * them, as the origin there is termag's own), and the notice of a clone
   * converted for this turn.
   */
  function cloneLayout(prep) {
    // A push-mode clone: the run opens its PRs itself, so there are no description files.
    if (prep.push === true) {
      return {
        push: true,
        ...(typeof prep.branch === 'string' && askRun.isPushBranch(prep.branch) ? { branch: prep.branch } : {}),
        ...(typeof prep.notice === 'string' && prep.notice ? { notice: prep.notice } : {}),
      };
    }
    const git = path.join(prep.repoDir, '.git');
    const inGit = p => typeof p === 'string' && path.dirname(p) === git;
    return {
      prBodyFile: inGit(prep.prBodyFile) ? prep.prBodyFile : path.join(git, 'termag-pr-body.md'),
      prDir: inGit(prep.prDir) ? prep.prDir : path.join(git, 'termag-prs'),
    };
  }

  /** A new clone is a new session; a thread first run headless goes on with that run's session. */
  function pointSession(chatKey, prep, resumeSessionId) {
    if (prep.fresh) { chats.setSession(chatKey, { sessionId: null, cwd: prep.repoDir }); return; }
    const state = chats.readSession(chatKey);
    if (!state.sessionId && resumeSessionId) chats.setSession(chatKey, { sessionId: resumeSessionId, cwd: prep.repoDir });
  }

  // chat-recover comes on every reconnect, so a run may still be on its way when reconcile sees it.
  const inFlight = new Map();
  async function runPrepared(runId) {
    if (inFlight.has(runId)) return;
    const run = prepareAndSend(runId);
    inFlight.set(runId, run);
    try { await run; } finally { inFlight.delete(runId); }
  }

  async function prepareAndSend(runId) {
    const file = jobFile(runId);
    // ask-codex-v1: a Codex ask whose source checkout Codex may not run on is refused before its clone is made, so a
    // refused ask costs no clone. The same verdict is taken again after the clone (below) and carried to the turn,
    // which refuses on either, so the guard stays fail-closed if the checkout changed while the clone was made.
    const queued = readJob(file);
    if (!queued) { log(`[ASK] run ${runId}: canceled before its clone was prepared`); return; }
    // A pane checkout's first commit may still be landing: wait for it as --prepare does, so the verdict judges a
    // checkout rather than an unborn HEAD. Canceled meanwhile, cancelAsk removed the job and nothing is reported.
    const early = await codexSourceRefusal(queued.cwd, queued, readFacts, { waitForCheckout: true, canceled: () => !readJob(file) });
    if (!readJob(file)) { log(`[ASK] run ${runId}: canceled while its source checkout was checked`); return; }
    if (early) {
      // Reporting, so a restart's reconcile does not prepare it again, and a cancel goes to the reporter.
      setStage(file, 'reporting');
      log(`[ASK] run ${runId}: refused before its clone: ${early}`);
      try {
        const pid = spawnPhase(['--fail', file, early], runId);
        fsImpl.writeFileSync(path.join(jobs, `${runId}.pid`), String(pid), { mode: 0o600 });
      } catch (err) { log(`[ASK] run ${runId}: could not report the failure: ${err.message}`); }
      return;
    }
    let prep;
    try {
      prep = await prepare(file, runId);
    } catch (err) {
      // The script has reported the failure to the asker already, or it was canceled.
      log(`[ASK] run ${runId}: prepare failed: ${failureReason(err)}`);
      fsImpl.rmSync(file, { force: true });
      return;
    }
    // A new thread's clone, timed by the runner (termag-subagent-run clone_for_push).
    if (typeof prep.cloneSeconds === 'number') log(`[ASK] run ${runId}: the thread's clone took ${prep.cloneSeconds}s`);
    const job = readJob(file);
    if (!job) { log(`[ASK] run ${runId}: canceled while its clone was prepared`); return; }
    // ask-codex-v1: the source checkout, judged before the clone's own check can accept its tree.
    const refused = await codexSourceRefusal(job.cwd, job, readFacts);
    // Canceled while that ran: cancelAsk removed the job and found no turn to stop, so dispatching now would
    // run an ask the asker already canceled (chat-runner.js cancelAsk).
    if (!readJob(file)) { log(`[ASK] run ${runId}: canceled while its source checkout was checked`); return; }
    try {
      pointSession(job.chat.chatKey, prep, job.resumeSessionId);
      fsImpl.writeFileSync(systemPromptFile(prep.repoDir), job.systemPrompt || '', { mode: 0o600 });
      setStage(file, 'sent');
      const sent = await chats.sendMessage({
        chatKey: job.chat.chatKey, cwd: prep.repoDir, text: job.prompt,
        projectId: job.chat.projectId, project: job.chat.project, workstream: job.chat.workstream, workstreamId: job.chat.workstreamId,
        permissionMode: askMode(job.permissionMode), ...(job.spaceMemory ? { spaceMemory: job.spaceMemory } : {}),
        // The turn's --model (termag ask --model, else the thread chat's stored choice), and its backend when on one,
        // or the Codex engine and its gateway (ask-codex-v1); none is the box's default.
        ...modelOf(job),
        // Its --effort (termag ask --effort, else the thread chat's kept one), as the orchestrator sent it; none is the default.
        ...effortOf(job),
        // live: the turn reads stdin as it runs, so a later ask on the thread can join it (steerRun).
        ...(job.live === true ? { liveInput: true } : {}),
        ask: {
          threadId: job.threadId, runId, systemPrompt: job.systemPrompt, gitName: job.gitName, gitEmail: job.gitEmail, ...cloneLayout(prep),
          // Who asked, for the turn's telemetry resource (chat-runner.js askTelemetryOf checks it).
          ...(job.telemetry ? { telemetry: job.telemetry } : {}),
          ...(refused ? { codexTreeRefused: refused } : {}),
        },
      });
      log(`[ASK] run ${runId} on thread ${job.threadId}: ${sent.queued ? 'queued in' : 'started in'} chat ${job.chat.chatKey}`);
    } catch (err) {
      fail(runId, `the chat runner did not take the turn: ${err.message}`);
    }
  }

  /** ask-run with a chat: write the job and answer; the clone and the turn follow. */
  function startRun(msg, cwd) {
    // spaceMemory: the thread chat's own space (backend services/chatSpace.ts), as its other turns load.
    const job = {
      ...askRun.buildJob(msg, cwd), mode: 'chat', chat: chatOf(msg), stage: 'preparing',
      ...(msg.live === true ? { live: true } : {}),
      ...modelOf(msg),
      ...effortOf(msg),
      ...(msg.spaceMemory && typeof msg.spaceMemory === 'object' ? { spaceMemory: msg.spaceMemory } : {}),
      ...(msg.telemetry && typeof msg.telemetry === 'object' ? { telemetry: msg.telemetry } : {}),
    };
    if (!fsImpl.existsSync(cwd)) throw new Error(`the project checkout ${cwd} does not exist on this box`);
    ensureDirs();
    writeJob(jobFile(job.runId), job);
    runPrepared(job.runId).catch(err => log(`[ASK] run ${job.runId}: ${err.message}`));
    return { ok: true, started: true, chat: job.chat.chatKey };
  }

  /** Why the run `prev` has no live turn a follow-up can join now, or null when it may have one. */
  function steerRefusal(prev) {
    const job = readJob(jobFile(prev));
    if (!job) return 'gone';
    if (job.mode !== 'chat') return 'headless';
    if (inFlight.has(prev) || job.stage === 'preparing') return 'preparing';
    return job.stage === 'sent' ? null : job.stage;
  }

  return {
    capable: () => askChatCapable(home, fsImpl),

    startRun: (msg, cwd) => startRun(msg, cwd),

    /**
     * ask-run with `steerOf`: the follow-up joins the live turn that run is
     * in, and that run is superseded (`steered: true`). A turn that can't
     * take it (headless, still being prepared, queued, not live, over or
     * reporting) refuses it (`started: false`, `steered: false` and why), and
     * nothing starts: a run of its own now would share the thread's clone
     * with that one, so the orchestrator holds it as the next turn instead.
     */
    async steerRun(msg, cwd) {
      const prev = typeof msg.steerOf === 'string' && RUN_ID_RE.test(msg.steerOf) ? msg.steerOf : null;
      if (!prev) throw new Error('steerOf is not a run id');
      const job = { ...askRun.buildJob(msg, cwd), mode: 'chat', chat: chatOf(msg), live: true };
      if (!fsImpl.existsSync(cwd)) throw new Error(`the project checkout ${cwd} does not exist on this box`);
      let reason = steerRefusal(prev);
      if (!reason) {
        ensureDirs();
        // Before the steer, so the turn's end finds the job it reports to.
        writeJob(jobFile(job.runId), { ...job, stage: 'sent', steerOf: prev });
        let r;
        try {
          r = await chats.steerAsk({ runId: prev, newRunId: job.runId, text: job.prompt });
        } catch (err) {
          r = { steered: false, reason: err.message };
        }
        if (r.steered) {
          // Gone once the turn has ended and cleaned up, and then not written again.
          const prevFile = jobFile(prev);
          const prevJob = readJob(prevFile);
          if (prevJob) writeJob(prevFile, { ...prevJob, stage: 'superseded', supersededBy: job.runId });
          log(`[ASK] run ${job.runId} on thread ${job.threadId}: steered into ${prev}'s turn ${r.turnId}`);
          return { ok: true, started: true, steered: true, chat: job.chat.chatKey, turnId: r.turnId };
        }
        fsImpl.rmSync(jobFile(job.runId), { force: true });
        reason = r.reason || 'refused';
      }
      log(`[ASK] run ${job.runId} on thread ${job.threadId}: not steered into ${prev} (${reason}); the orchestrator holds it as the next turn`);
      return { ok: true, started: false, steered: false, chat: job.chat.chatKey, reason };
    },

    /**
     * A person's message in an ask's chat: the thread's clone (made again if
     * it was swept), then a turn with no run.
     */
    async sendMessage(msg, cwd) {
      const chat = { chatKey: msg.chatKey, projectId: msg.projectId, project: msg.project, workstream: msg.workstream, workstreamId: msg.workstreamId };
      const a = msg.ask || {};
      // ask-codex-v1: a person's message in a Codex ask thread, judged on the source checkout as the asks are, before
      // its clone is made again: refused, it costs no clone and runs nothing. Judged again after the clone, as an ask is.
      // This send is awaited on the chat-send RPC (agent.js), which the orchestrator drops after 60 s, so the wait for a
      // pane checkout's first commit is bounded well inside that: past it the message defers to the clone's own wait
      // and the verdict taken after it, rather than hanging the RPC or failing on an unborn HEAD (Cursor, #2198). The
      // thread's asks have no RPC and keep the full wait.
      const deferred = { value: false };
      const early = await codexSourceRefusal(cwd, msg, readFacts, {
        waitForCheckout: true, waitMs: Math.min(CHECKOUT_WAIT_MS, PERSON_SEND_CHECKOUT_WAIT_MS), deferIfStillLanding: true, deferred,
      });
      if (early) throw new Error(early);
      const job = askRun.buildJob({
        runId: 'person0000', threadId: a.threadId, prompt: msg.text, baseSha: a.baseSha || null,
        gitName: a.gitName, gitEmail: a.gitEmail,
      }, cwd);
      ensureDirs();
      const file = path.join(jobs, `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`);
      writeJob(file, {
        runId: '', threadId: job.threadId, cwd, baseSha: job.baseSha,
        // The clone waits for the checkout as the asks do when the source wait above left it still landing, on the
        // shorter budget the send's RPC allows; otherwise the checkout was read and there is nothing to wait for.
        waitForCheckout: deferred.value,
        ...(deferred.value ? { checkoutWaitS: PERSON_SEND_PREPARE_WAIT_S } : {}),
        // A clone made again for this message pushes as the thread's asks do.
        ...(typeof a.pushBranch === 'string' && askRun.isPushBranch(a.pushBranch) ? { pushBranch: a.pushBranch, gitEmail: job.gitEmail } : {}),
        // And is capped as they are: its prepare installs no repo git hooks (termag-subagent-run).
        ...(askRun.CAPPED_MODES.includes(a.permissionMode) ? { permissionMode: a.permissionMode } : {}),
      });
      let prep;
      try {
        prep = await prepare(file);
      } catch (err) {
        throw new Error(`the ask's clone could not be prepared: ${failureReason(err)}`);
      } finally {
        fsImpl.rmSync(file, { force: true });
      }
      pointSession(chat.chatKey, prep, null);
      const refused = await codexSourceRefusal(cwd, msg, readFacts);
      let systemPrompt = '';
      try { systemPrompt = fsImpl.readFileSync(systemPromptFile(prep.repoDir), 'utf8'); } catch { /* a thread cloned again: none */ }
      return chats.sendMessage({
        // The chat's choice, as the orchestrator sent it: a Claude model, or a backend and its model (the thread's asks' choice).
        ...chat, cwd: prep.repoDir, text: msg.text, permissionMode: askMode(a.permissionMode), ...modelOf(msg), ...effortOf(msg), images: msg.images,
        // A repeat of this id is answered as the send that first carried it (chat-send-ids.js).
        sendId: msg.sendId,
        traceparent: msg.traceparent,
        // ask-chat-steer-v1: the owner's message can join the thread's running turn, and the turn it starts reads
        // what they send next, as the orchestrator chose (routes/chat.ts chatSendDelivery). A notice waits its turn.
        ...(msg.liveInput === true ? { liveInput: true } : {}),
        ...(msg.queueOnly === true ? { queueOnly: true } : {}),
        ...(msg.spaceMemory && typeof msg.spaceMemory === 'object' ? { spaceMemory: msg.spaceMemory } : {}),
        ask: {
          threadId: job.threadId, systemPrompt, gitName: job.gitName, gitEmail: job.gitEmail, ...cloneLayout(prep),
          // Who asked, for the turn's telemetry resource: the same session as the thread's asks.
          ...(a.telemetry && typeof a.telemetry === 'object' ? { telemetry: a.telemetry } : {}),
          ...(refused ? { codexTreeRefused: refused } : {}),
        },
      });
    },

    /**
     * chat-runner onTurnDone: an ask's turn is over, so report it, to the
     * newest ask of its chain that reached Claude (turnTarget).
     */
    async onTurnDone(meta, dir) {
      const head = meta.ask && meta.ask.runId;
      if (!head) return;
      let steered = [];
      try { steered = JSON.parse(fsImpl.readFileSync(path.join(dir, 'asks.json'), 'utf8')); } catch { /* never steered */ }
      if (!Array.isArray(steered)) steered = [];
      steered = steered.filter(e => e && RUN_ID_RE.test(String(e.runId || '')) && /^\d+\.json$/.test(String(e.inbox || '')));
      const inbox = path.join(dir, 'inbox');
      const t = turnTarget(head, steered, {
        delivered: e => fsImpl.existsSync(path.join(inbox, e.inbox.replace(/\.json$/, '.sent'))),
        waiting: e => fsImpl.existsSync(path.join(inbox, e.inbox)),
      });
      // Their follow-up's reply answers them; the orchestrator marked them superseded.
      for (const id of t.superseded) {
        const j = readJob(jobFile(id));
        if (j && j.stage !== 'reporting') fsImpl.rmSync(jobFile(id), { force: true });
      }
      for (const id of t.lost) fail(id, 'the ask\'s turn on the target box stopped before this follow-up went in');
      const runId = t.runId;
      const file = jobFile(runId);
      const job = readJob(file);
      if (!job || job.stage === 'reporting') return;
      if (!t.report || job.stage === 'superseded') {
        // A later follow-up answers it: the next turn's, or one steered in after this turn's end.
        fsImpl.rmSync(file, { force: true });
        log(`[ASK] run ${runId}: turn ${meta.turnId} over, superseded, nothing to report`);
        return;
      }
      let text = '';
      try { text = fsImpl.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'); } catch { /* never started */ }
      const resultFile = path.join(jobs, `${runId}.result.json`);
      fsImpl.writeFileSync(resultFile, JSON.stringify(withFallbackNotice(withPushScopeNotice(withReadOnlyNotice(turnResult(text, t.after), meta.readOnly, meta.readOnlyFix), text), meta, text)), { mode: 0o600 });
      setStage(file, 'reporting');
      const pid = spawnPhase(['--report', file, resultFile], runId);
      fsImpl.writeFileSync(path.join(jobs, `${runId}.pid`), String(pid), { mode: 0o600 });
      log(`[ASK] run ${runId}: turn ${meta.turnId} over, reporting (pid ${pid})`);
    },

    /** chat-runner onDropped: asks a cleared chat never ran still get an answer. */
    onDropped(dropped) {
      for (const j of dropped) fail(j.ask.runId, 'the ask\'s chat on the target box was stopped before this ask ran');
    },

    /** ask-run-status: a chat run is live from its job file until it is reported. */
    status(msg) {
      const runId = typeof msg.runId === 'string' ? msg.runId : '';
      const job = /^[a-z0-9]{8,40}$/.test(runId) ? readJob(jobFile(runId)) : null;
      // Its turn goes on as the follow-up's: that one is live, not this.
      if (job && job.stage === 'superseded') return { running: false, known: true, stage: job.stage, supersededBy: job.supersededBy };
      // live: a turn a follow-up can join (steerRun); anything else holds the clone without taking messages.
      if (job && job.mode === 'chat' && job.stage !== 'reporting') return { running: true, known: true, stage: job.stage, mode: 'chat', live: job.live === true };
      return askRun.askRunStatus(msg, { home, fsImpl, stateRoot });
    },

    /** ask-run-cancel: drop the job (so nothing reports), then take the run out of its chat. */
    async cancel(msg) {
      const runId = typeof msg.runId === 'string' ? msg.runId : '';
      const job = /^[a-z0-9]{8,40}$/.test(runId) ? readJob(jobFile(runId)) : null;
      // The turn is the follow-up's now; a cancel of that one stops it.
      if (job && job.stage === 'superseded') return { stopped: false, stage: job.stage, supersededBy: job.supersededBy };
      if (!job || job.mode !== 'chat' || job.stage === 'reporting') return askRun.cancelAskRun(msg, { home, fsImpl, stateRoot });
      fsImpl.rmSync(jobFile(runId), { force: true });
      const child = preparing.get(runId);
      if (child && child.pid) {
        // The script's TERM trap exits without reporting: the orchestrator has marked the run canceled.
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
        return { stopped: true, stage: 'preparing', pid: child.pid };
      }
      const stopped = await chats.cancelAsk(runId);
      // The asks it superseded in that turn: the turn's end that would remove them is not reported.
      for (let prev = job.steerOf, n = 0; prev && RUN_ID_RE.test(prev) && n < 100; n++) {
        const j = readJob(jobFile(prev));
        if (!j || j.stage !== 'superseded') break;
        fsImpl.rmSync(jobFile(prev), { force: true });
        prev = j.steerOf;
      }
      return { stopped: true, stage: job.stage, ...stopped };
    },

    /**
     * After chat-recover: runs a previous agent left preparing are prepared
     * again, queued ones go on (the orchestrator wants them: it asked), and a
     * sent run the chat no longer has is reported lost.
     */
    async reconcile() {
      let names = [];
      try { names = fsImpl.readdirSync(jobs); } catch { return; }
      for (const name of names) {
        const m = /^([a-z0-9]{8,40})\.json$/.exec(name);
        if (!m) continue;
        const job = readJob(path.join(jobs, name));
        if (!job || job.mode !== 'chat' || inFlight.has(m[1])) continue;
        if (job.stage === 'preparing') {
          runPrepared(m[1]).catch(err => log(`[ASK] run ${m[1]}: ${err.message}`));
        } else if (job.stage === 'sent') {
          const where = chats.findAsk(m[1]);
          if (!where) fail(m[1], 'the ask\'s turn was lost when the box agent restarted');
          else if (where.state === 'queued') await chats.resumeQueue(where.chatKey);
        }
      }
    },
  };
}

module.exports = {
  effortOf, modelOf, CAPABILITIES, ASK_BACKEND_FALLBACK_CAPABILITY, PHASES_MARKER, askChatCapable, checkoutWaitMs, chatOf, createAskChat, codexSourceRefusal, failureReason, turnResult, turnTarget, withFallbackNotice, withPushScopeNotice, withReadOnlyNotice };
