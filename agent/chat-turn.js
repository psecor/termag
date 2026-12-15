#!/usr/bin/env node
'use strict';
// One simple-UI chat turn, run as the only process of its own tmux session
// (`<user>-chat-<turn>-r`, started by chat-runner.js) so it outlives a box
// agent restart. The agent prepares the turn directory and tails it; this
// wrapper runs `claude -p` with the prompt on stdin and its stream-json going
// straight to events.jsonl, framed by a turn-start line and, when Claude is
// done, a runner-error (if it failed without a result) and a turn-end. Then
// it records the session id for the next turn's --resume and writes `exit`,
// which tells the agent the turn is over even if it was down for all of it.
//
// A live turn (meta.live) keeps Claude's stdin open in stream-json mode: the
// agent drops messages the user sends meanwhile into inbox/, and they go in
// as they arrive, so the chat answers while a background task (a `termag ask`,
// a subagent) runs. claude -p stays up for those tasks anyway; stdin closes,
// and Claude exits, only once it has answered the last message and has no
// background task left. What the inbox still holds then, the agent sends as
// the next turn. stdin cannot be reopened, so it is closed late rather than
// early: a background task that finishes after Claude's answer sends Claude a
// task notification, and Claude starts a turn of its own to read it (an init,
// then more work, maybe more background tasks). The tracker counts that turn
// as work until its result, and holds off a little after Claude looks done in
// case one is coming. Once stdin is closed the wrapper writes `stdin-ended`,
// and the agent stops putting messages in the inbox.
//
// A turn whose message carries images (agent/chat-images.js) reads stream-json
// too: prompt.jsonl holds the message as one input line, its images as
// content blocks, and is stdin (or a live turn's first line).
//
// A live turn asked for Claude's context breakdown (meta.contextBreakdown,
// chat-context-breakdown-enabled) sends a get_context_usage control
// request once Claude has answered, the Agent SDK's getContextUsage(): Claude
// Code counts it from its own state, with no model call, no tokens and no
// transcript line (measured on 2.1.330: about 0.2 s). stdin closes when the
// answer is in the log, or after CONTEXT_WAIT_MS; a message that arrives first
// goes in as usual, and the next answer asks again. The runner slims the
// answer for the context ring (chat-runner.js contextBreakdownEvent).
//
// A live turn that loads the box's MCP servers (meta.mcpVersionFile) picks up
// a connector linked or unlinked while it runs: when termag-credentials bumps that file, a reload_plugins
// control request goes in on stdin, which connects added servers and drops
// removed ones without a line in the transcript. Any other turn is its own
// `claude -p` process and reads ~/.claude.json when it starts.
//
//   <turn dir>/meta.json     { chatKey, bin, args, cwd, path, text, resumed, stateFile, live, images, engine }
//   <turn dir>/prompt.txt    the message (stdin, or the first input line of a live turn)
//   <turn dir>/prompt.jsonl  the message as a stream-json line, when it carries images
//   <turn dir>/inbox/        a live turn's later messages, <n>.json { text, line? }; <n>.sent once delivered;
//                            interrupt-<n>.json asks Claude to stop the current turn (its
//                            stream-json interrupt: background commands keep running)
//   <turn dir>/events.jsonl  one event per line: the turn's whole log
//   <turn dir>/stderr.log    Claude's stderr
//   <turn dir>/claude.pid    for chat-interrupt (the agent's pid, whichever engine)
//   <turn dir>/turn.pid      this wrapper's pid: a stop is not over until it is gone
//   <turn dir>/pi-events.jsonl  a pi turn's own stream, as pi wrote it (for diagnosis)
//   <turn dir>/stdin-ended   a live turn takes no more messages (Claude may still be running)
//   <turn dir>/exit          { code, signal } once the turn is over
//
// A turn on the pi engine (meta.engine 'pi', chat-runner.js piTurnArgs) runs
// `termag-pi-headless --headless … -p --mode json` with the prompt on
// stdin too: a prompt in argv with stdin left open hangs pi. Its stdout goes
// through pi-events.js, so events.jsonl holds the same Claude-shaped events
// as any other turn, and pi's own lines go to pi-events.jsonl. pi is the
// leader of its own process group, and every stop is SIGTERM to that group:
// pi runs each bash tool in a session of its own, kills it on SIGTERM and
// records the result, while SIGINT leaves the tool running. Signalling the
// group also reaches pi through the launcher's shell, whether it execs or not.
// No live input, images or MCP reload for pi.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { goalCommand } = require('./chat-goals');
const { createPiNormalizer } = require('./pi-events');
const { refBlocks } = require('./chat-images');
const chatGuest = require('./chat-guest');
const { codexClaudeModel } = require('./codex-claude');
const { engineSpec, engineTag, codexVercelModel, codexBedrockModel, CODEX_ERGO_PROFILE, codexFireworksModel } = require('./chat-engines');
const { traceparentOf } = require('./trace-context');
const { claudeRequestFields, claudeResponseLine, createApprovals, denialMessage } = require('./chat-approvals');

const SESSION_ID_RE = /^[A-Za-z0-9-]{8,80}$/;
const INBOX_POLL_MS = 250;
const INBOX_RE = /^(\d+)\.json$/;
const INTERRUPT_RE = /^interrupt-(\d+)\.json$/;
// Claude Code re-reads ~/.claude.json about once a second, and a reload uses
// what it last read: the version must hold still this long before one.
const MCP_SETTLE_MS = 3000;
const MCP_RELOAD_ID = 'termag-mcp-reload-';
const CONTEXT_ID = 'termag-context-';
// How long stdin stays open for the breakdown's answer once Claude has answered.
const CONTEXT_WAIT_MS = 3000;
// How long a live turn must look done before stdin closes: a background task's
// last background_tasks_changed comes just before its task_notification.
const IDLE_GRACE_MS = 1500;
// How long a task notification after Claude's answer holds stdin open for the
// turn it wakes. A killed task's notification wakes none; this bounds the wait.
const WAKE_MS = 30000;

/** The session id Claude announced in its init event, or null. */
function sessionIdFrom(jsonl) {
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"init"')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'system' && ev.subtype === 'init' && SESSION_ID_RE.test(ev.session_id || '')) return ev.session_id;
    } catch { /* not a whole line */ }
  }
  return null;
}

/** Whether the log holds Claude's result event. */
function sawResult(jsonl) {
  return jsonl.split('\n').some(line => line.includes('"result"') && (() => {
    try { return JSON.parse(line).type === 'result'; } catch { return false; }
  })());
}

/** What a turn's messages call its agent (chat-engines.js). */
function agentLabel(engine) {
  return engineSpec(engine).label;
}

/**
 * How a turn's exit is reported. A stopped pi turn ends on the SIGTERM it was
 * stopped with (143, or the SIGKILL after it), but a stop reads as SIGINT
 * everywhere downstream (the chat's `stopped`, an automation's `interrupted`),
 * as closeTurn writes it.
 */
function reportedExit({ code, signal, interrupted, engine }) {
  // pi's own exit 0 (it had finished before the stop) is kept.
  if (interrupted && engineSpec(engine).stopReadsAsInterrupt && code !== 0) return { code: null, signal: 'SIGINT' };
  return { code, signal: signal || null };
}

/** The lines a turn ends with: why it failed, if it did without a result, then turn-end. A deliberate stop (the runner's `interrupted` marker) is not a failure. */
function closingEvents({ code, signal, result, stderrTail, interrupted, engine }) {
  const out = [];
  if (!result && code !== 0 && !interrupted) {
    const last = (stderrTail || '').trim().split('\n').pop() || '';
    out.push({ type: 'runner-error', message: `${agentLabel(engine)} exited ${signal || code}${last ? `: ${last.slice(0, 300)}` : ''}` });
  }
  const exit = reportedExit({ code, signal, interrupted, engine });
  out.push({ type: 'turn-end', exitCode: exit.code, signal: exit.signal });
  return out;
}

/**
 * The environment of the Claude child: no tmux variables (the box's status
 * hooks key on the pane), the agent's PATH, the scratch config dir when the
 * runner set one, and the turn's own variables (an ask's git identity and
 * where it writes PR descriptions; which session the turn is, for `termag ask`;
 * its kind, TERMAG_SESSION_KIND, the same as its telemetry resource's; its
 * Project files and My files, TERMAG_SPACE and TERMAG_MY_FILES, for `termag space`).
 */
function childEnv(env, pathValue, configDir, extra, agentEnv, { engine, traceparent, profile } = {}) {
  // A guest turn (chat-guest.js): no TERMAG_* token, no GitHub token, and none of the ids below either.
  // No auto memory either, in the process's own environment as well as its settings' (chat-guest.js NO_AUTO_MEMORY).
  if (profile === chatGuest.GUEST) return childEnv({ ...chatGuest.guestEnv(env), [chatGuest.NO_AUTO_MEMORY.env]: '1' }, pathValue, configDir, null);
  const next = { ...env };
  delete next.TMUX;
  delete next.TMUX_PANE;
  delete next.TRACEPARENT;
  delete next.TRACESTATE;
  delete next.TERMAG_TRACEPARENT;
  // Only the turn's own (chat-runner.js turnSessionEnv): a default-model turn must not pass on a value the agent's environment had.
  delete next.TERMAG_MODEL;
  delete next.TERMAG_EFFORT;
  delete next.TERMAG_DEMO_VOICE_CONTEXT;
  const parent = traceparentOf(traceparent);
  if (parent && engineSpec(engine).claudeCode) next.TRACEPARENT = parent;
  else if (parent && engine === 'pi') next.TERMAG_TRACEPARENT = parent;
  if (pathValue) next.PATH = pathValue;
  if (configDir) next.CLAUDE_CONFIG_DIR = configDir;
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) if (/^(GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)|TERMAG_ASK_PR_(BODY_FILE|DIR)|TERMAG_ASK_THREAD|TERMAG_AUTOMATION_ID|TERMAG_DEMO_VOICE_CONTEXT|TERMAG_EFFORT|TERMAG_MODEL|TERMAG_MY_FILES|TERMAG_PROJECT|TERMAG_PROJECT_ID|TERMAG_SESSION_KIND|TERMAG_SPACE|TERMAG_WORKSTREAM)$/.test(k) && typeof v === 'string') next[k] = v;
  }
  // An engine's own folders (chat-runner.js headless env, meta.agentEnv): Cursor's config folder, and a confined
  // Cursor turn's HOME, which holds none of the box user's hooks. Absolute paths only.
  if (agentEnv && typeof agentEnv === 'object') {
    for (const [k, v] of Object.entries(agentEnv)) if (/^(HOME|CURSOR_CONFIG_DIR|TERMAG_PI_SELFHOST_CONFIG)$/.test(k) && typeof v === 'string' && path.isAbsolute(v)) next[k] = v;
    if (next.TERMAG_PI_SELFHOST_CONFIG && engine === 'pi') {
      next.PI_SELF_UPDATE_COMMAND = 'termag-pi-update --self-update {version}';
      next.PI_SKIP_VERSION_CHECK = '1';
    }
  }
  return next;
}

/** One message as a stream-json input line: its text, or a content array (images and text). */
function userLine(content) {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

/** The turn's first message as stdin takes it: prompt.jsonl when it carries images, else the prompt as a line. */
function firstLine(dir) {
  try { return fs.readFileSync(path.join(dir, 'prompt.jsonl'), 'utf8'); } catch { /* text only */ }
  return userLine(fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8'));
}

/**
 * What a live turn's log says about Claude, line by line: whether it has
 * answered (a `result` since the last delivery, and no turn of its own begun
 * since), and how many background tasks it still has. `idle()` is true once
 * that has held for `graceMs` and no task notification since the answer is
 * still waiting, up to `wakeMs`, for the turn it wakes. Called every tick.
 */
function createLiveTracker({ now = Date.now, graceMs = IDLE_GRACE_MS, wakeMs = WAKE_MS } = {}) {
  let carry = '';
  let answered = false;
  let tasks = 0;
  let notifiedAt = null;
  let quietSince = null;
  // The control requests Claude has answered (control_response), by id: the context breakdown's waits on its own.
  const replies = new Set();
  let results = 0;
  return {
    feed(chunk) {
      const lines = (carry + chunk).split('\n');
      carry = lines.pop();
      for (const line of lines) {
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'result') { answered = true; notifiedAt = null; results += 1; }
        // Claude at work after its answer: a task notification woke it into a turn of its own.
        else if (ev.type === 'assistant' || ev.type === 'stream_event' || (ev.type === 'system' && ev.subtype === 'init')) { answered = false; notifiedAt = null; }
        else if (ev.type === 'system' && ev.subtype === 'task_notification') notifiedAt = now();
        else if (ev.type === 'system' && ev.subtype === 'background_tasks_changed' && Array.isArray(ev.tasks)) tasks = ev.tasks.length;
        else if (ev.type === 'control_response' && typeof ev.response?.request_id === 'string') replies.add(ev.response.request_id);
      }
    },
    replied(id) { return replies.has(id); },
    /** How many answers (results) Claude has given: a breakdown follows the newest. */
    results() { return results; },
    delivered() { answered = false; },
    answered() { return answered; },
    idle() {
      const quiet = answered && tasks === 0 && (notifiedAt === null || now() - notifiedAt >= wakeMs);
      if (!quiet) { quietSince = null; return false; }
      if (quietSince === null) quietSince = now();
      return now() - quietSince >= graceMs;
    },
  };
}

/** The stream-json control request that stops Claude's current turn (what the Agent SDK's interrupt() sends). */
function interruptLine(n) {
  return `${JSON.stringify({ type: 'control_request', request_id: `termag-interrupt-${n}`, request: { subtype: 'interrupt' } })}\n`;
}

/** The stream-json control request that reconnects Claude's MCP servers to what ~/.claude.json now lists (the Agent SDK's reloadPlugins()). */
function mcpReloadLine(n) {
  return `${JSON.stringify({ type: 'control_request', request_id: `${MCP_RELOAD_ID}${n}`, request: { subtype: 'reload_plugins' } })}\n`;
}

/** The stream-json control request for Claude's context breakdown (the Agent SDK's getContextUsage()). */
function contextUsageLine(id) {
  return `${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'get_context_usage' } })}\n`;
}

/** Whether a log line is Claude's answer to a contextUsageLine: the runner slims it for the ring (chat-runner.js contextBreakdownEvent). */
function isContextReply(ev) {
  return ev?.type === 'control_response' && String(ev.response?.request_id || '').startsWith(CONTEXT_ID);
}

/** Whether a log line is Claude's answer to an mcpReloadLine: the runner keeps it out of the chat. */
function isMcpReloadReply(ev) {
  return ev?.type === 'control_response' && String(ev.response?.request_id || '').startsWith(MCP_RELOAD_ID);
}

/**
 * When a live turn reloads its MCP servers: `check()` is true once the
 * version file (`read()`, '' when missing) differs from the one the turn
 * started with or last reloaded on, and has held still for `settleMs`. One
 * save can bump it several times; that is one reload.
 */
function createMcpReloader(read, now, settleMs = MCP_SETTLE_MS) {
  let seen = read();
  let last = seen;
  let since = now();
  return {
    check() {
      const version = read();
      if (version !== last) {
        last = version;
        since = now();
        return false;
      }
      if (version === seen || now() - since < settleMs) return false;
      seen = version;
      return true;
    },
  };
}

function readVersion(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

/** The inbox's waiting interrupt requests, oldest first. */
function pendingInterrupts(inbox) {
  let names = [];
  try { names = fs.readdirSync(inbox); } catch { return []; }
  return names.filter(n => INTERRUPT_RE.test(n)).sort((a, b) => Number(INTERRUPT_RE.exec(a)[1]) - Number(INTERRUPT_RE.exec(b)[1]));
}

/** The inbox's waiting messages, oldest first. */
function pendingInbox(inbox) {
  let names = [];
  try { names = fs.readdirSync(inbox); } catch { return []; }
  return names.filter(n => INBOX_RE.test(n)).sort((a, b) => Number(INBOX_RE.exec(a)[1]) - Number(INBOX_RE.exec(b)[1]));
}

/**
 * Feed a live turn: the first message, then the inbox as it fills. Each
 * message is claimed by renaming it to .sent before it is written, so the
 * agent can tell what went in. stdin is ended when Claude is idle, after
 * `stdin-ended` is written; the inbox is read in the same tick first, so only
 * a message that lands in the moment before the agent sees that file is left
 * there, for the agent to send next turn. With `mcpVersionFile`, a change to
 * it reloads Claude's MCP servers.
 */
function runLive(dir, child, eventsFile, startOffset, { mcpVersionFile = null, approvals = null, contextBreakdown = false, contextWaitMs = CONTEXT_WAIT_MS, now = Date.now, graceMs, wakeMs } = {}) {
  const inbox = path.join(dir, 'inbox');
  const tracker = createLiveTracker({ now, graceMs, wakeMs });
  // Lines before Claude started are this wrapper's (turn-start), not Claude's.
  let offset = startOffset;
  let ended = false;
  // The breakdown asked for after Claude's newest answer: { id, at, results }, or null.
  let asked = null;
  let contexts = 0;
  child.stdin.on('error', () => { /* EPIPE once Claude is gone; its exit ends the turn */ });
  const write = (line) => {
    tracker.delivered();
    // A message: the answer to it is the one the breakdown should follow.
    asked = null;
    try { child.stdin.write(line); } catch { /* gone */ }
  };
  let interrupts = 0;
  const deliverInbox = () => {
    for (const name of pendingInbox(inbox)) {
      const file = path.join(inbox, name);
      let job;
      try { job = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      const command = job.goalCommand ? goalCommand(job.text) : null;
      try { fs.renameSync(file, file.replace(/\.json$/, command ? '.accepted' : '.sent')); } catch { continue; }
      // Claude queues local commands behind the current query in print mode. End the current
      // query before an explicit edit or clear so an unmet Stop check cannot keep it waiting.
      if (command && command.action !== 'get' && !tracker.answered()) {
        try { child.stdin.write(interruptLine(++interrupts)); } catch { /* gone */ }
      }
      // `line`: the runner built the message with its images (chat-images.js).
      if (typeof job?.line === 'string' && job.line) write(job.line.endsWith('\n') ? job.line : `${job.line}\n`);
      else if (typeof job?.text === 'string' && job.text) write(userLine(job.text));
    }
  };
  const deliverInterrupts = () => {
    for (const name of pendingInterrupts(inbox)) {
      const file = path.join(inbox, name);
      try { fs.renameSync(file, file.replace(/\.json$/, '.sent')); } catch { continue; }
      interrupts += 1;
      try { child.stdin.write(interruptLine(interrupts)); } catch { /* gone */ }
      // A stop answers what Claude is waiting on: the tool it asked about is not run.
      if (approvals) approvals.cancelAll('stopped');
    }
  };
  const readNew = () => {
    try {
      const size = fs.statSync(eventsFile).size;
      if (size <= offset) return;
      const fd = fs.openSync(eventsFile, 'r');
      try {
        const buf = Buffer.alloc(size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        offset = size;
        tracker.feed(buf.toString('utf8'));
      } finally { fs.closeSync(fd); }
    } catch { /* not written yet */ }
  };
  const mcp = mcpVersionFile ? createMcpReloader(() => readVersion(mcpVersionFile), now) : null;
  let reloads = 0;
  const tick = () => {
    if (ended) return;
    readNew();
    deliverInterrupts();
    // Not a message: no result answers it, so the tracker is not told.
    if (mcp?.check()) {
      reloads += 1;
      try { child.stdin.write(mcpReloadLine(reloads)); } catch { /* gone */ }
    }
    deliverInbox();
    if (!tracker.idle()) return;
    // Claude has answered: the breakdown is asked once, and stdin waits a little for its answer.
    if (contextBreakdown) {
      // A turn of Claude's own since (a task notification woke it) answered again: ask after that answer too.
      if (!asked || asked.results !== tracker.results()) {
        contexts += 1;
        asked = { id: `${CONTEXT_ID}${contexts}`, at: now(), results: tracker.results() };
        try { child.stdin.write(contextUsageLine(asked.id)); } catch { /* gone */ }
        return;
      }
      if (!tracker.replied(asked.id) && now() - asked.at < contextWaitMs) return;
    }
    ended = true;
    clearInterval(timer);
    try { fs.writeFileSync(path.join(dir, 'stdin-ended'), new Date(now()).toISOString()); } catch { /* the agent finds out at exit */ }
    try { child.stdin.end(); } catch { /* gone */ }
  };
  write(firstLine(dir));
  const timer = setInterval(tick, INBOX_POLL_MS);
  child.once('exit', () => { ended = true; clearInterval(timer); });
}

/**
 * A Claude turn's approvals (meta.approvals: claude -p --permission-prompt-tool stdio, chat-approvals.js): each
 * can_use_tool control request Claude writes opens one, and the answer goes back on stdin as its control_response. A
 * control_cancel_request withdraws one. Returns the handler for each whole line of Claude's stdout, which the wrapper
 * has already put in the log (claudeLinePipe): the request's event goes after it, never inside it.
 */
function createClaudeApprovals(child, approvals) {
  const open = new Map();
  const handle = (ev) => {
    if (ev.type === 'control_cancel_request' && typeof ev.request_id === 'string' && open.has(ev.request_id)) {
      approvals.cancel(open.get(ev.request_id), 'cancelled');
      return;
    }
    if (ev.type !== 'control_request' || typeof ev.request_id !== 'string' || !ev.request) return;
    // Anything else Claude asks of its client and would wait on: an error answer, so the turn never stalls on it.
    if (ev.request.subtype !== 'can_use_tool') {
      try { child.stdin.write(controlErrorLine(ev.request_id, `termag does not answer ${String(ev.request.subtype).slice(0, 80)} requests`)); } catch { /* gone */ }
      return;
    }
    if (open.has(ev.request_id)) return;
    const input = ev.request.input && typeof ev.request.input === 'object' ? ev.request.input : {};
    let opened;
    try {
      opened = approvals.open(claudeRequestFields(ev.request));
    } catch (e) {
      // The turn's folder is gone or full: nothing to put to the person, so it's denied, and the turn goes on.
      try { child.stdin.write(claudeResponseLine(ev.request_id, input, false, `termag couldn't put this to the person (${String(e && e.message).slice(0, 120)}), so it denied it.`)); } catch { /* gone */ }
      return;
    }
    const { id, answered } = opened;
    open.set(ev.request_id, id);
    answered.then(({ allow, by }) => {
      open.delete(ev.request_id);
      // Claude withdrew it: it waits for no answer.
      if (by === 'cancelled') return;
      try { child.stdin.write(claudeResponseLine(ev.request_id, input, allow, denialMessage(by))); } catch { /* gone */ }
    });
  };
  return (line) => {
    if (!line.includes('"control_')) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev && typeof ev === 'object') handle(ev);
  };
}

/** The stream-json error answer to a control request this wrapper doesn't take (the Agent SDK's shape). */
function controlErrorLine(requestId, error) {
  return `${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } })}\n`;
}

/**
 * Claude's stdout in a turn with approvals: the wrapper is then the log's only writer, so the events it adds (a
 * request, its answer) land between Claude's lines, never inside one Claude wrote in pieces. Each whole line goes to
 * the log as Claude wrote it, then to `onLine`; `close()` takes a last line with no newline.
 */
function claudeLinePipe(eventsFile, onLine) {
  let carry = '';
  const take = (line) => {
    if (!line) return;
    fs.appendFileSync(eventsFile, `${line}\n`);
    onLine(line);
  };
  return {
    write(chunk) {
      const lines = (carry + chunk).split('\n');
      carry = lines.pop();
      for (const line of lines) take(line);
    },
    close() {
      const last = carry;
      carry = '';
      take(last);
    },
  };
}

/** The line a turn's log starts with: the message, and the images it carries (references, never their bytes). */
function turnStartEvent(meta, now = new Date()) {
  const images = Array.isArray(meta.images) && meta.images.length ? meta.images : null;
  // compact: the turn is the chat runner's /compact (chat-context-v1), drawn as a divider, not a message.
  // sessionLost: the chat's recorded session had no transcript on this box, so this turn started a new one (chat-session-heal-v1).
  // newBoxNotice: the turn's message opens with the orchestrator's new-box notice; it is told when this turn's Claude starts (backend chatNewBox.ts).
  // readOnly: the turn asked for an open mode and runs read-only (dontAsk) instead, and why (chat-runner.js settleTurnMode);
  // readOnlyFix: what the person runs on the box to get the tools back, when there is such a thing (readOnlyFix).
  // memoryLoaded / memoryUnchecked: a space turn's loaded memory, and that it was demoted to a guest for it (chat-guest.js).
  // headings: the runner asks Haiku for this turn's tool-group headings (tool-group-headings.js), so the browser may wait for them.
  // compactWindow: the context size Claude Code auto-compacts this turn at (chat-runner.js autoCompactWindowOf), for the context ring.
  // modelWindow: a backend model's window as this turn's Claude Code runs it (chat-runner.js launchWindowOf), for the ring until a result.
  // engine: the agent this turn runs when it isn't Claude Code (engineTag), so the orchestrator books its working time to
  // that agent from the turn's first status on (backend services/chatRunner.ts chatStatusSource).
  // at: the box's clock as the turn starts, which is when its message was sent: the chat's stamp beside the person's
  // bubble (frontend pages/chat/ChatTimes.tsx userStamp), live as well as replayed.
  // ranOn / fellBack / fallbackReason: a turn the orchestrator defaulted to Fireworks (chat-backend-fallback-v1) says where
  // it ran, and, when Fireworks could not start on the box, that it ran on Claude instead and why (chat-runner.js fallbackReport).
  const ranOn = meta.ranOn === 'fireworks' || meta.ranOn === 'claude' ? meta.ranOn : null;
  return { type: 'turn-start', at: now.toISOString(), text: meta.text, resumed: Boolean(meta.resumed), live: meta.live === true, ...engineTag(meta.engine), ...(images && { images }), ...(Number.isSafeInteger(meta.compactWindow) && meta.compactWindow > 0 && { compactWindow: meta.compactWindow }), ...(Number.isSafeInteger(meta.modelWindow) && meta.modelWindow > 0 && { modelWindow: meta.modelWindow }), ...(meta.compact === true && { compact: true }), ...(meta.newBoxNotice === true && { newBoxNotice: true }), ...(meta.sessionLost === true && { sessionLost: true }), ...(meta.headings === true && !meta.ask && { headings: true }), ...(typeof meta.readOnly === 'string' && { readOnly: meta.readOnly }), ...(typeof meta.readOnly === 'string' && typeof meta.readOnlyFix === 'string' && { readOnlyFix: meta.readOnlyFix }), ...(meta.approvals === true && { approvals: true }), ...(meta.reviewBypass === true && { reviewBypass: true }), ...(meta.ownerTurn === true && { ownerTurn: true }), ...(typeof meta.reviewBypassRefused === 'string' && { reviewBypassRefused: meta.reviewBypassRefused }), ...(Array.isArray(meta.memoryLoaded) && { memoryLoaded: meta.memoryLoaded }), ...(meta.memoryUnchecked === true && { memoryUnchecked: true }), ...(typeof meta.sendId === 'string' && { sendId: meta.sendId }), ...(ranOn && { ranOn }), ...(ranOn && meta.fellBack === true && { fellBack: true, fallbackReason: typeof meta.fallbackReason === 'string' ? meta.fallbackReason : '' }) };
}

function appendLine(file, ev) {
  fs.appendFileSync(file, `${JSON.stringify(ev)}\n`);
}

function tail(file, bytes = 4000) {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(bytes, st.size));
    fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * An engine's stdout that isn't Claude's stream-json (chat-engines.js
 * createNormalizer), line by line: each line as the agent wrote it to
 * `rawFile`, and what its normaliser makes of it to `eventsFile`. `close()`
 * takes the last unfinished line and returns the normaliser, for its end().
 * pi's (pi-events.js) is the default.
 */
function createEnginePipe(eventsFile, rawFile, normalizer = createPiNormalizer(), onEvent = null) {
  let carry = '';
  const take = (line) => {
    if (!line.trim()) return;
    try { fs.appendFileSync(rawFile, `${line}\n`); } catch { /* diagnosis only */ }
    for (const ev of normalizer.push(line)) {
      appendLine(eventsFile, ev);
      if (onEvent) onEvent(ev);
    }
  };
  return {
    write(chunk) {
      const lines = (carry + chunk).split('\n');
      carry = lines.pop();
      for (const line of lines) take(line);
    },
    close() {
      if (carry) take(carry);
      carry = '';
      return normalizer;
    },
  };
}

/**
 * The session's transcript, for an engine whose own store can't be read
 * (chat-engines.js runnerTranscript: Cursor's is SQLite): Claude-shaped lines
 * in `<dir>/<session>.jsonl`, which the runner's history reads as it reads a
 * Claude transcript. Its file is known once the turn's init names the
 * session; then the turn's message (prompt.txt, as the agent got it) goes in
 * as the user line, and after it each normalised assistant and user
 * (tool_result) line, each with a uuid and a time. A line before the init
 * waits for it. A failed write loses that line, never the turn.
 */
function createTranscriptTee(dir, prompt, { now = () => new Date(), uuid = randomUUID, images = null, compactWindow } = {}) {
  // A message's images (Codex's, chat-codex-images-v1) go in as references to the box's copies, then its text.
  const pictures = refBlocks(images);
  const content = pictures.length ? [...pictures, ...(prompt && prompt.trim() ? [{ type: 'text', text: prompt }] : [])] : prompt;
  let file = null;
  const pending = [];
  const write = (line) => {
    try { fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 }); } catch { /* history misses it */ }
  };
  // A child's own transcript (agent-<id>.jsonl): its messages and its context
  // boundaries and readings, never the parent's conversation (chat-subagents-v1).
  const writeChild = (ev, line) => {
    if (!file || !/^[0-9a-f-]{36}$/i.test(ev.termag_agent_id || '')) return;
    const side = path.join(dir, path.basename(file, '.jsonl'), 'subagents');
    try {
      fs.mkdirSync(side, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(side, `agent-${ev.termag_agent_id}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch { /* a failed transcript write never stops the turn */ }
  };
  return {
    push(ev) {
      if (!ev || typeof ev !== 'object') return;
      if (!file && ev.type === 'system' && ev.subtype === 'init' && typeof ev.session_id === 'string' && SESSION_ID_RE.test(ev.session_id)) {
        try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* the write says so */ }
        file = path.join(dir, `${ev.session_id}.jsonl`);
        if (pictures.length || (prompt && prompt.trim())) write({ type: 'user', uuid: uuid(), timestamp: now().toISOString(), message: { role: 'user', content } });
        for (const line of pending.splice(0)) write(line);
        return;
      }
      if (file && ev.type === 'system' && (ev.subtype === 'compact_boundary' || ev.subtype === 'codex_context')) {
        // A child thread's boundary or reading is its own history, never the parent's.
        if (ev.parent_tool_use_id) writeChild(ev, ev);
        else write(ev.subtype === 'codex_context' ? { ...ev, compactWindow } : ev);
        return;
      }
      if (file && ev.type === 'chat-goal') { write(ev); return; }
      if ((ev.type !== 'assistant' && ev.type !== 'user') || !ev.message) return;
      const line = { type: ev.type, uuid: ev.midTurn && ev.uuid ? ev.uuid : uuid(), ...(ev.midTurn && { queued: true }), timestamp: typeof ev.timestamp === 'string' ? ev.timestamp : now().toISOString(), message: ev.message };
      if (ev.parent_tool_use_id) {
        // Child messages have their own history. Never append one to the parent's conversation.
        writeChild(ev, line);
        return;
      }
      if (file) write(line); else pending.push(line);
    },
    file: () => file,
  };
}

/**
 * How a turn signals its agent (chat-engines.js). Claude is the child itself.
 * pi leads its own process group (spawned detached) and every stop is SIGTERM
 * to that group: SIGINT would leave pi's tool processes running.
 */
function agentSignals(engine) {
  return { ...engineSpec(engine).signals };
}

/**
 * The PDF marker the session already carried, read from the state file this record is about to replace whole: a text
 * turn that resumes a native Claude-through-Bedrock PDF session keeps the desktop off it (chat-runner.js claimT3),
 * while a turn that names another session drops the marker with the session it described (Cursor on #2366).
 */
function carriedClaudePdf(sessionId, meta) {
  if (meta.claudePdf === true || typeof meta.stateFile !== 'string') return meta.claudePdf === true;
  try {
    const prev = JSON.parse(fs.readFileSync(meta.stateFile, 'utf8'));
    return prev.claudePdf === true && prev.sessionId === sessionId;
  } catch { return false; }
}

/** What the turn writes to the chat's state file once it is over: the session for the next turn, on the engine that made it. */
function stateRecord(sessionId, meta, at = new Date()) {
  // A space turn's author goes with the session it named (chat-guest.js mayResume): the two never describe different sessions.
  const codexVercel = meta.engine === 'codex' ? codexVercelModel(meta.model) : null;
  // The Bedrock model context the session was made on: an Ergo thread resumes only as Ergo (chat-runner.js startTurn).
  // Without it here, a turn that ends between polls would look like a model switch on the next send.
  const codexModel = meta.engine === 'codex' ? codexBedrockModel(meta.model) : null;
  const codexErgo = codexModel === CODEX_ERGO_PROFILE;
  const codexClaude = meta.engine === 'codex' ? codexClaudeModel(meta.model) : null;
  const codexFireworks = meta.engine === 'codex' ? codexFireworksModel(meta.model) : null;
  return { sessionId, cwd: meta.cwd, ...engineTag(meta.engine), ...(typeof meta.sessionAuthor === 'string' ? { author: meta.sessionAuthor } : {}), ...(codexVercel && { codexVercel }), ...(codexModel && { codexModel }), ...(codexErgo && { codexErgo: true }), ...(codexFireworks && { codexFireworks }), ...(codexClaude && { codexClaude }), ...(carriedClaudePdf(sessionId, meta) && { claudePdf: true }), updatedAt: at.toISOString() };
}

// How long a pi turn waits, after pi exited, for the rest of its stdout.
const PI_DRAIN_MS = 2000;

function main(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const events = path.join(dir, 'events.jsonl');
  const stderrFile = path.join(dir, 'stderr.log');
  const spec = engineSpec(meta.engine);
  const engine = spec.id;
  const label = agentLabel(engine);
  const signals = agentSignals(engine);
  fs.writeFileSync(path.join(dir, 'turn.pid'), String(process.pid));
  appendLine(events, turnStartEvent(meta));

  let finished = false;
  let pipe = null;
  // An engine whose own store can't be read as Claude's keeps its transcript here (createTranscriptTee):
  // Cursor/Devin/Codex's SQLite store, and pi's own session file for the orchestrator's stored copy.
  let tee = null;
  if ((spec.runnerTranscript || spec.storedTranscript) && typeof meta.transcriptDir === 'string' && path.isAbsolute(meta.transcriptDir)) {
    let prompt = '';
    try { prompt = fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8'); } catch { prompt = typeof meta.text === 'string' ? meta.text : ''; }
    tee = createTranscriptTee(meta.transcriptDir, meta.compact ? '' : prompt, {
      images: meta.compact ? null : meta.images,
      compactWindow: engine === 'codex' ? meta.compactWindow ?? null : undefined,
    });
  }
  // meta.approvals: what Claude asks before it runs something comes to the person (chat-approvals.js), on stdin's
  // control channel, so stdin stays open as a live turn's does. Only Claude takes them here; Devin's driver has its own.
  const approvals = meta.approvals === true && spec.approvals
    ? createApprovals({ dir, engine, emit: ev => appendLine(events, ev) })
    : null;
  // A turn with approvals reads Claude's stdout itself (claudeLinePipe): its last line is flushed however the turn ends.
  let lines = null;
  const finish = (code, signal) => {
    if (finished) return;
    finished = true;
    if (lines) lines.close();
    // Whatever still waits is answered, so the chat's card doesn't stay open after the turn.
    if (approvals) approvals.cancelAll('ended');
    const interrupted = fs.existsSync(path.join(dir, 'interrupted'));
    if (pipe) {
      for (const ev of pipe.close().end({ code, interrupted })) {
        appendLine(events, ev);
        if (tee) tee.push(ev);
      }
    }
    let log = '';
    try { log = fs.readFileSync(events, 'utf8'); } catch { /* nothing written */ }
    // A wrapper that never gets here (reboot, OOM) leaves the init line in
    // the log; chat-runner closeTurn reads it and records the same id.
    const sessionId = sessionIdFrom(log);
    if (sessionId && meta.stateFile) {
      // The chat-edit lease (chat-queue-edit-v1) lives here too and outlives the turn: an edit or a
      // delete confirmation still open holds the queue across this write, as it does across any idle
      // moment. Everything else is the session for the next turn, replaced whole as before.
      let prev = {};
      try { const parsed = JSON.parse(fs.readFileSync(meta.stateFile, 'utf8')); if (parsed && typeof parsed === 'object') prev = parsed; } catch { /* a chat with no state yet */ }
      const lease = Number.isFinite(prev.queueHoldUntil) ? { queueHoldUntil: prev.queueHoldUntil } : {};
      try { writeAtomic(meta.stateFile, JSON.stringify({ ...stateRecord(sessionId, meta), ...lease })); } catch { /* next turn starts fresh */ }
    }
    for (const ev of closingEvents({ code, signal, result: sawResult(log), stderrTail: tail(stderrFile), interrupted, engine })) appendLine(events, ev);
    writeAtomic(path.join(dir, 'exit'), JSON.stringify(reportedExit({ code, signal, interrupted, engine })));
    process.exit(0);
  };

  // An engine with a normaliser is piped through it; Claude's stream-json goes straight to the log, unless the turn
  // has approvals, whose events the wrapper writes there too (claudeLinePipe).
  const piped = typeof spec.createNormalizer === 'function';
  const out = piped || approvals ? 'pipe' : fs.openSync(events, 'a');
  const err = fs.openSync(stderrFile, 'a');
  const live = meta.live === true && spec.liveInput;
  const fed = ((live || meta.goalInput) && spec.claudeCode) || approvals != null;
  const input = fed ? 'pipe' : fs.openSync(path.join(dir, spec.images && fs.existsSync(path.join(dir, 'prompt.jsonl')) ? 'prompt.jsonl' : 'prompt.txt'), 'r');
  const startOffset = fs.statSync(events).size;
  let child;
  try {
    const args = [...meta.args];
    if (engine === 'codex' && meta.compact) args.push('--operation', 'compact');
    else if (engine === 'codex') {
      if (live) args.push('--live-dir', dir);
      if (meta.goalInput) args.push('--goals', dir);
    }
    child = spawn(meta.bin, args, {
      cwd: meta.cwd, env: childEnv(process.env, meta.path, meta.configDir, meta.env, meta.agentEnv, meta), stdio: [input, out, err],
      ...(signals.group ? { detached: true } : {}),
    });
    // A turn with approvals but no live input reads its message the same way; nothing puts more in its inbox.
    if (fed) runLive(dir, child, events, startOffset, { mcpVersionFile: live ? meta.mcpVersionFile || null : null, approvals, contextBreakdown: live && spec.claudeCode && meta.contextBreakdown === true });
  } catch (e) {
    appendLine(events, { type: 'runner-error', message: `could not start ${label}: ${e.message}` });
    finish(127, null);
    return;
  }
  let drained = !piped && !approvals;
  let exited = null;
  const done = () => { if (drained && exited) finish(exited.code, exited.signal); };
  if (approvals && child.stdout) {
    lines = claudeLinePipe(events, createClaudeApprovals(child, approvals));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => lines.write(chunk));
    child.stdout.on('end', () => { lines.close(); drained = true; done(); });
  }
  if (piped && child.stdout) {
    pipe = createEnginePipe(events, path.join(dir, spec.rawLog || `${engine}-events.jsonl`), spec.createNormalizer(), tee ? ev => tee.push(ev) : null);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => pipe.write(chunk));
    child.stdout.on('end', () => { drained = true; done(); });
  }
  child.on('error', e => {
    appendLine(events, { type: 'runner-error', message: `could not start ${label}: ${e.message}` });
    finish(127, null);
  });
  child.on('exit', (code, signal) => {
    exited = { code, signal };
    // A process pi left behind may hold its stdout open: stop waiting after a while.
    if (!drained) setTimeout(() => { drained = true; done(); }, PI_DRAIN_MS).unref?.();
    done();
  });
  const kill = (sig) => {
    try {
      if (signals.group) { process.kill(-child.pid, sig); return true; }
      return child.kill(sig);
    } catch { return false; }
  };
  // tmux kill-session delivers SIGHUP. Signaling the child and staying up
  // left the wrapper alive after the session was gone, so chat-clear could
  // not tell a stopped turn from a live one. Kill the child, escalate, exit.
  let stopping = false;
  const onHangup = () => {
    if (stopping) return;
    stopping = true;
    // pi already exited and its stdout is still draining: the turn ended on its
    // own, so it keeps pi's exit. Stopping the group ends whatever pi left
    // holding stdout, and the drain (at most PI_DRAIN_MS) finishes the turn.
    if (exited) { kill(signals.stop); return; }
    if (!kill(signals.stop) || child.exitCode != null || child.signalCode != null) { finish(null, 'SIGTERM'); return; }
    const timer = setTimeout(() => { kill('SIGKILL'); finish(null, 'SIGKILL'); }, 3000);
    timer.unref?.();
    child.once('exit', () => clearTimeout(timer));
  };
  for (const sig of ['SIGHUP', 'SIGTERM']) process.on(sig, onHangup);
  process.on('SIGINT', () => { kill(signals.interrupt); });
  // The pid file tells chat-interrupt and chat-clear the wrapper is ready to be signaled, so it is written
  // once the handlers above are installed: a hangup that arrives as it appears is handled, not fatal.
  if (child.pid) fs.writeFileSync(path.join(dir, 'claude.pid'), String(child.pid));
}

module.exports = {
  reportedExit, agentLabel, agentSignals, childEnv, closingEvents, claudeLinePipe, controlErrorLine, createClaudeApprovals, createEnginePipe, createPiPipe: createEnginePipe, createTranscriptTee, stateRecord, createLiveTracker, createMcpReloader, contextUsageLine, firstLine, interruptLine, isContextReply, isMcpReloadReply, mcpReloadLine, pendingInbox, pendingInterrupts, runLive, sawResult, sessionIdFrom, turnStartEvent, userLine };

if (require.main === module) main(process.argv[2]);
