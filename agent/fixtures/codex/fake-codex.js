#!/usr/bin/env node
'use strict';
// A stand-in for `codex app-server` (tests only): answers initialize, thread/start, thread/resume and turn/start, and
// plays a recording's notifications for the turn (0.169.0/*.jsonl, what codex-app.js wrote from the real binary), on
// the thread it opened. It writes what it saw (its argv, cwd, CODEX_ environment, every message from the client) to
// the scenario's `log`.
//   FAKE_CODEX_SCENARIO=<file>: { log, recording: '<name>', resume: 'ok'|'missing',
//     requests: [{ method, params }], waitInterrupt: true, interruptExits: true, interruptHangs: true,
//     ignoreTerm: true, replayCompletion: true, exit: code }
const fs = require('fs');
const path = require('path');

const scenario = JSON.parse(fs.readFileSync(process.env.FAKE_CODEX_SCENARIO, 'utf8'));
// A server that outlives the stop signal, to exercise the client's own cancellation deadline.
if (scenario.ignoreTerm) process.on('SIGTERM', () => {});
const log = (entry) => fs.appendFileSync(scenario.log, `${JSON.stringify(entry)}\n`);
log({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CODEX_|HOME$|OPENAI_)/.test(k))) });

const recorded = fs.readFileSync(path.join(__dirname, '0.169.0', `${scenario.recording || 'full-tools'}.jsonl`), 'utf8')
  .split('\n').filter(Boolean).map(l => JSON.parse(l));
const ready = recorded.find(l => l.termag === 'ready');
const recThread = ready.sessionId;
const notes = recorded.filter(l => typeof l.method === 'string');
const recTurn = (notes.find(l => l.method === 'turn/started') || { params: { turn: { id: '01a1eae7-0000-7000-8000-000000000001' } } }).params.turn.id;

let nextId = 5000;
const waiting = new Map();
let interrupted = null;
let steered = null;
const out = m => process.stdout.write(`${JSON.stringify(m)}\n`);
const ask = (method, params) => new Promise((resolve) => { const id = ++nextId; waiting.set(id, resolve); out({ jsonrpc: '2.0', id, method, params }); });
// The recording's thread and turn, renamed to the ones this run opened.
const as = (n, threadId) => JSON.parse(JSON.stringify(n).split(recThread).join(threadId));

async function turn(threadId) {
  // Codex's own noise, which codex-app.js keeps out of the turn's stream.
  out({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
  out({ method: 'item/started', params: { threadId: 'someone-elses-thread', turnId: 'x', item: { type: 'agentMessage', id: 'other', text: '' } } });
  for (const r of scenario.requests || []) {
    const answer = await ask(r.method, { threadId, turnId: recTurn, ...r.params });
    log({ answered: r.method, answer });
  }
  for (const n of notes) {
    if (scenario.waitInterrupt && n.method === 'turn/completed') break;
    if (scenario.waitSteer && n.method === 'turn/completed') await new Promise(r => { steered = r; });
    out(as(n, threadId));
  }
  if (scenario.exit != null) process.exit(scenario.exit);
  if (scenario.waitInterrupt) {
    await new Promise(r => { interrupted = r; });
    // A stop that takes the app server before it can answer the interrupt: it exits with no completion.
    if (scenario.interruptExits) process.exit(0);
    // A server that never answers the interrupt (and, with ignoreTerm, outlives the stop signal): the client's
    // cancellation deadline must end the turn.
    if (scenario.interruptHangs) await new Promise(() => {});
    out({ method: 'turn/completed', params: { threadId, turn: { id: recTurn, items: [], status: 'interrupted', error: null } } });
  }
}

let thread = null;
let carry = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  const lines = (carry + chunk).split('\n');
  carry = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    log({ got: m });
    if (m.id != null && !m.method) { const w = waiting.get(m.id); waiting.delete(m.id); if (w) w(m.result !== undefined ? { result: m.result } : { error: m.error }); continue; }
    if (m.method === 'initialize') out({ id: m.id, result: { userAgent: 'termag-chat/1 (fake)', codexHome: process.env.CODEX_HOME, platformFamily: 'unix', platformOs: 'linux' } });
    else if (m.method === 'thread/start') {
      thread = scenario.newThread || recThread;
      out({ id: m.id, result: { thread: { id: thread, cwd: m.params.cwd }, model: m.params.model || ready.model, modelProvider: 'openai', cwd: m.params.cwd, approvalPolicy: m.params.approvalPolicy, sandbox: { type: 'dangerFullAccess' }, ...scenario.permissionResponse } });
    } else if (m.method === 'thread/resume') {
      if (scenario.resume !== 'ok') { out({ id: m.id, error: { code: -32600, message: `no rollout found for thread id ${m.params.threadId}` } }); continue; }
      thread = m.params.threadId;
      out({ id: m.id, result: { thread: { id: thread, cwd: m.params.cwd }, model: m.params.model || ready.model, modelProvider: 'openai', cwd: m.params.cwd, approvalPolicy: m.params.approvalPolicy, sandbox: { type: 'dangerFullAccess' }, ...scenario.permissionResponse } });
    } else if (m.method === 'turn/start') {
      // A resumed thread replays its previous turn's notifications: this completion is not the turn being started.
      if (scenario.replayCompletion) out({ method: 'turn/completed', params: { threadId: m.params.threadId, turn: { id: '01a1eae7-0000-7000-8000-000000000000', items: [], status: 'completed', error: null } } });
      out({ id: m.id, result: { turn: { id: recTurn, items: [], status: 'inProgress', error: null } } });
      turn(m.params.threadId);
    } else if (m.method === 'turn/steer') {
      if (scenario.refuseSteer || m.params.expectedTurnId !== recTurn) out({ id: m.id, error: { code: -32600, message: 'turn already completed' } });
      else out({ id: m.id, result: { turnId: recTurn } });
      if (steered) steered();
    } else if (m.method === 'thread/compact/start') {
      out({ id: m.id, result: {} });
      if (scenario.earlyCompact) out({ method: 'turn/completed', params: { threadId: thread, turn: { id: recTurn, status: 'completed' } } });
      out({ method: 'turn/started', params: { threadId: thread, turn: { id: recTurn, status: 'inProgress' } } });
      // Codex's usual item sequence for a compaction: started, the new usage, then completed (the divider).
      if (scenario.compactItemStarted) {
        out({ method: 'item/started', params: { threadId: thread, turnId: recTurn, item: { type: 'contextCompaction', id: 'compact-1' } } });
        out({ method: 'thread/tokenUsage/updated', params: { threadId: thread, turnId: recTurn, tokenUsage: { last: { totalTokens: 1200 }, modelContextWindow: 258400 } } });
      }
      out({ method: 'item/completed', params: { threadId: thread, turnId: recTurn, item: { type: 'contextCompaction', id: 'compact-1' } } });
      if (!scenario.earlyCompact) out({ method: 'turn/completed', params: { threadId: thread, turn: { id: recTurn, status: 'completed' } } });
    } else if (m.method === 'config/mcpServer/reload') {
      out({ id: m.id, result: {} });
    } else if (m.method === 'turn/interrupt') {
      out({ id: m.id, result: {} });
      if (interrupted) interrupted();
    } else out({ id: m.id, error: { code: -32601, message: 'not in the stand-in' } });
  }
});
process.stdin.on('end', () => process.exit(0));
