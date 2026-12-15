'use strict';
// A chat turn's approvals: what its agent asks before it runs something (a command, an edit, a gh write), put to the
// person in the chat as Allow or Deny, and the turn waiting on the answer (review-chat-approvals-enabled).
// Named approvals, never asks: an "ask" in termag is a `termag ask` thread (ask-chat.js).
//
// The turn's process opens one (chat-turn.js for Claude's can_use_tool control requests, devin-acp.js for Devin's
// session/request_permission) and writes a `permission-request` event to the turn's log, which the chat draws as a
// card. The person's answer comes through the runner (chat-runner.js answerApproval, the chat-permission-answer RPC)
// as a file beside the request; the turn's process polls for it, answers its agent, and writes `permission-answer`.
// No answer within APPROVAL_WAIT_MS is a deny, and so is a turn that stops or ends while one waits.
//
//   <turn dir>/approvals/<id>.json         the request, as the event drew it (the runner checks an answer names one)
//   <turn dir>/approvals/<id>.answer.json  { allow, at, by? }: the answer, written once (O_EXCL): the person's, or the
//                                         turn's own when it settled it first (a timeout, a stop), so a later one is refused
//
// Events (one line each in events.jsonl):
//   { type: 'permission-request', id, engine, tool, title, command?, path?, input?, at, expiresAt, oversize?, refused? }
//   { type: 'permission-answer', id, allow, by, waiting, answeredBy? }   by: person | timeout | stopped | ended | cancelled | oversize
//   answeredBy: { userId, name, role: owner | member }, on a person's answer the orchestrator said who gave
//                                                   | unseen | always-only;
//                                                   waiting: how many of the turn's requests still wait after it
//
// What the person allows is exactly what runs: an Allow sends the agent the input it asked with, so the request
// carries all of it (`input`, the tool's whole input as JSON text: a Write's content, an Edit's strings), nothing
// clipped and no field left out, and the card shows it. A request too big to show (INPUT_MAX) is never put to the
// person: it is denied at once (`oversize`), and its event carries no command, path or input. So is one its caller
// refuses (`refuse`, the event's `refused`): Devin's runner does for a request with nothing to show (`unseen`: no
// command, file or input) and for one it could allow only for good, never once (`always-only`).
const fs = require('fs');
const path = require('path');
const { answeredByOf } = require('./chat-sender');

const APPROVALS_DIR = 'approvals';
const APPROVAL_ID_RE = /^p[0-9]{1,6}$/;
/** How long a turn waits for the person before it takes the request as denied. */
const APPROVAL_WAIT_MS = 15 * 60 * 1000;
const APPROVAL_POLL_MS = 250;
/** The most a request's command, path or input may be: the card shows all of it; anything bigger is denied unseen. */
const INPUT_MAX = 64 * 1024;
/** The agent's own words for the request (never what runs): cut for the card. */
const TITLE_MAX = 300;
const ANSWERED_BY = new Set(['person', 'timeout', 'stopped', 'ended', 'cancelled', 'oversize', 'unseen', 'always-only']);
/** Why a caller may have a request denied at once, never put to the person (`fields.refuse`). */
const REFUSALS = new Set(['unseen', 'always-only']);

function isApprovalId(id) { return typeof id === 'string' && APPROVAL_ID_RE.test(id); }
function requestFile(dir, id) { return path.join(dir, APPROVALS_DIR, `${id}.json`); }
function answerFile(dir, id) { return path.join(dir, APPROVALS_DIR, `${id}.answer.json`); }

function clip(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A tool's whole input as JSON text (never clipped), or null when it has none. */
function inputText(input) {
  if (input == null) return null;
  let s;
  try { s = JSON.stringify(input); } catch { return null; }
  return s && s !== '{}' ? s : null;
}

/** A string the request carries as it is: what runs is what the card shows. */
function whole(v) { return typeof v === 'string' && v.trim() ? v : null; }

/** Whether a request is too big to show the person: then it is denied unseen. */
function oversize(fields) {
  return [fields.command, fields.path, fields.input].some(v => typeof v === 'string' && Buffer.byteLength(v) > INPUT_MAX);
}

/**
 * The event a request is drawn from. `tool` is the agent's tool name (Bash, Write, execute, …); `command` a shell
 * command it would run and `path` a file it would write, which the card leads with; `input` the tool's whole input.
 */
function requestEvent({ id, engine, tool, title, command = null, path: file = null, input = null, at, expiresAt }) {
  return {
    type: 'permission-request', id, engine,
    tool: clip(tool, 80) || 'tool',
    title: clip(title, TITLE_MAX) || clip(command, TITLE_MAX) || clip(tool, 80) || 'a tool call',
    ...(whole(command) && { command }),
    ...(whole(file) && { path: file }),
    ...(whole(input) && { input }),
    at, expiresAt,
  };
}

function answerEvent(id, allow, by, waiting = 0, answeredBy = null) {
  const person = !ANSWERED_BY.has(by) || by === 'person';
  return { type: 'permission-answer', id, allow: allow === true, by: ANSWERED_BY.has(by) ? by : 'person', waiting, ...(person && answeredBy ? { answeredBy } : {}) };
}

/** What a Claude can_use_tool control request asks (claude -p --permission-prompt-tool stdio). */
function claudeRequestFields(request) {
  const r = request && typeof request === 'object' ? request : {};
  const input = r.input && typeof r.input === 'object' ? r.input : {};
  const tool = typeof r.tool_name === 'string' ? r.tool_name : 'tool';
  const command = typeof input.command === 'string' ? input.command : null;
  const file = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : null;
  const title = typeof r.description === 'string' && r.description.trim() ? r.description
    : typeof input.description === 'string' ? input.description
      : typeof r.display_name === 'string' ? r.display_name : tool;
  return { tool, title, command, path: file, input: inputText(r.input) };
}

/**
 * Claude's answer to a can_use_tool request: allow with its input as asked (the Agent SDK's shape, which needs
 * updatedInput), or deny with why, which Claude reads as the tool's result.
 */
function claudeResponseLine(requestId, input, allow, message) {
  const response = allow
    ? { behavior: 'allow', updatedInput: input && typeof input === 'object' ? input : {} }
    : { behavior: 'deny', message };
  return `${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })}\n`;
}

/** One argument as a shell reads it back: as it is when it holds nothing a shell would split or expand, else single-quoted. */
function shellWord(arg) {
  const s = String(arg);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * The command a request leads with: a shell string as the agent gave it, or an argument vector shell-quoted word by
 * word, so a shell reading of the line is exactly the vector that runs (`["bash","-c","rm -rf $HOME"]` is
 * `bash -c 'rm -rf $HOME'`, never `bash -c rm -rf $HOME`).
 */
function commandLine(command) {
  if (typeof command === 'string') return command;
  if (Array.isArray(command) && command.length) return command.map(shellWord).join(' ');
  return null;
}

/** What a Devin session/request_permission asks: its tool call's kind, title and command or file. */
function devinRequestFields(params) {
  const p = params && typeof params === 'object' ? params : {};
  const call = p.toolCall && typeof p.toolCall === 'object' ? p.toolCall : {};
  const raw = call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {};
  const command = commandLine(raw.command);
  const loc = Array.isArray(call.locations) ? call.locations.find(l => l && typeof l.path === 'string') : null;
  const file = typeof raw.file_path === 'string' ? raw.file_path : typeof raw.path === 'string' ? raw.path : loc ? loc.path : null;
  // What Devin says it would do: its raw input and, for an edit, the diff it shows (ACP tool call content).
  const content = Array.isArray(call.content) && call.content.length ? call.content : null;
  return {
    tool: typeof call.kind === 'string' ? call.kind : 'tool',
    title: typeof call.title === 'string' ? call.title : null,
    command, path: file,
    input: inputText(content ? { rawInput: call.rawInput ?? null, content } : call.rawInput),
  };
}

/** Why a denied request was denied, for the agent (it reads this as the tool's result). */
function denialMessage(by) {
  if (by === 'timeout') return 'No answer came in time, so termag denied this. Ask again if it is still needed.';
  if (by === 'oversize') return 'This was too large to show the person in the chat, so termag denied it unseen. Do it in smaller steps.';
  if (by === 'unseen') return 'This said nothing termag could show the person of what it would run, so termag denied it unseen.';
  if (by === 'always-only') return 'This could only be allowed from now on, never just once, so termag denied it without asking.';
  if (by === 'stopped' || by === 'ended' || by === 'cancelled') return 'The turn stopped before the person answered.';
  return 'The person denied this in the chat.';
}

/**
 * The runner's side: write the person's answer to a waiting request. 'no-approval' when the turn has no such
 * request, 'expired' when its time is up (the turn denies it), 'answered' when the person already answered (the first
 * answer stands), 'closed' when the turn settled it itself first (a stop, the agent withdrawing it).
 */
function answerApproval(dir, id, allow, { now = Date.now, answeredBy = null } = {}) {
  if (!isApprovalId(id) || typeof allow !== 'boolean') return 'no-approval';
  let request;
  try { request = JSON.parse(fs.readFileSync(requestFile(dir, id), 'utf8')); } catch { return 'no-approval'; }
  const deadline = Date.parse(request && request.expiresAt);
  if (!Number.isFinite(deadline) || now() >= deadline) return 'expired';
  try {
    writeOnce(answerFile(dir, id), JSON.stringify({ allow, at: new Date(now()).toISOString(), ...(answeredBy ? { answeredBy } : {}) }));
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      let was = null;
      try { was = JSON.parse(fs.readFileSync(answerFile(dir, id), 'utf8')); } catch { /* unreadable: it stands */ }
      return was && typeof was.by === 'string' && was.by !== 'person' ? 'closed' : 'answered';
    }
    throw e;
  }
  return 'ok';
}

/**
 * Write an answer file once, whole: to a temporary file, then linked into place, which fails with EEXIST if an answer
 * is already there. Nobody ever reads half an answer, and the first one to land stands.
 */
function writeOnce(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* gone already */ }
  }
}

function readAnswer(dir, id) {
  try {
    const a = JSON.parse(fs.readFileSync(answerFile(dir, id), 'utf8'));
    return a && typeof a.allow === 'boolean' ? { allow: a.allow, at: Date.parse(a.at), answeredBy: answeredByOf(a.answeredBy) } : null;
  } catch { return null; }
}

/**
 * A turn process's approvals. `open(fields, context)` records a request (its file, then its event through `emit`)
 * and resolves once it is answered: { allow, by }. `emit(event, context)` gets the context it was opened with (Devin's
 * tool call id), for the request and its answer alike. `cancel(id, by)` and `cancelAll(by)` answer waiting ones as denied
 * (a stop, the turn's end, the agent withdrawing it). Each answer is emitted once, as a permission-answer event.
 */
function createApprovals({ dir, engine, emit, now = Date.now, waitMs = APPROVAL_WAIT_MS, pollMs = APPROVAL_POLL_MS, setInterval: every = setInterval, clearInterval: stop = clearInterval }) {
  const waiting = new Map();
  let next = 0;
  let timer = null;
  const settle = (id, allow, by, answeredBy = null) => {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (!waiting.size && timer) { stop(timer); timer = null; }
    // Settled by the turn (a timeout, a stop, its end, the agent withdrawing it): its answer is on file too, so one the
    // person sends after it is refused, not taken and dropped.
    if (by !== 'person') {
      try { writeOnce(answerFile(dir, id), JSON.stringify({ allow, at: new Date(now()).toISOString(), by })); } catch { /* the person's came first, or the folder is gone */ }
    }
    emit(answerEvent(id, allow, by, waiting.size, answeredBy), w.context);
    w.resolve({ allow, by });
  };
  const tick = () => {
    for (const [id, w] of [...waiting]) {
      const a = readAnswer(dir, id);
      // An answer counts only if it came in time: one written after the deadline, before this poll, is a timeout.
      if (a && Number.isFinite(a.at) && a.at < w.deadline) settle(id, a.allow, 'person', a.answeredBy);
      else if (a || now() >= w.deadline) settle(id, false, 'timeout');
    }
  };
  return {
    open(fields, context = null) {
      next += 1;
      const id = `p${next}`;
      const at = now();
      // Too big to show, or refused by its caller: never put to the person, said and denied at once. One too big carries
      // nothing of what it would run.
      const denied = oversize(fields) ? 'oversize' : REFUSALS.has(fields.refuse) ? fields.refuse : null;
      if (denied) {
        const stamp = new Date(at).toISOString();
        const shown = denied === 'oversize' ? { command: null, path: null, input: null } : {};
        emit({ ...requestEvent({ ...fields, ...shown, id, engine, at: stamp, expiresAt: stamp }), ...(denied === 'oversize' ? { oversize: true } : { refused: denied }) }, context);
        // The turn's other requests still wait: the answer says how many, as every answer does.
        emit(answerEvent(id, false, denied, waiting.size), context);
        return { id, answered: Promise.resolve({ allow: false, by: denied }) };
      }
      const deadline = at + waitMs;
      const event = requestEvent({ ...fields, id, engine, at: new Date(at).toISOString(), expiresAt: new Date(deadline).toISOString() });
      fs.mkdirSync(path.join(dir, APPROVALS_DIR), { recursive: true, mode: 0o700 });
      fs.writeFileSync(requestFile(dir, id), JSON.stringify(event), { mode: 0o600 });
      let resolve;
      const answered = new Promise((r) => { resolve = r; });
      waiting.set(id, { resolve, deadline, context });
      emit(event, context);
      if (!timer) {
        timer = every(tick, pollMs);
        if (timer && timer.unref) timer.unref();
      }
      return { id, answered };
    },
    cancel(id, by = 'cancelled') { settle(id, false, by); },
    cancelAll(by) { for (const id of [...waiting.keys()]) settle(id, false, by); },
    pending() { return [...waiting.keys()]; },
    tick,
  };
}

module.exports = {
  APPROVALS_DIR, APPROVAL_WAIT_MS, APPROVAL_POLL_MS, INPUT_MAX, isApprovalId, requestFile, answerFile, requestEvent, answerEvent,
  claudeRequestFields, claudeResponseLine, devinRequestFields, denialMessage, answerApproval, readAnswer, createApprovals, commandLine, writeOnce,
};
