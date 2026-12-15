'use strict';
// agent.js's chat-send handler copies the fields it hands chat-runner.js sendMessage one by one, so a field the
// runner takes but the handler leaves out is dropped without a sound: Codex's gateway was (every Codex turn refused
// "termag sent this Codex turn no gateway to call"), and so was a turn's Project files. This holds the two lists
// together: each field sendMessage reads is one the handler passes on.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Taken by another path: an ask's chat goes to ask-chat.js, which builds its own `ask`.
const NOT_FROM_CHAT_SEND = new Set(['ask']);

function runnerFields() {
  const src = fs.readFileSync(path.join(__dirname, 'chat-runner.js'), 'utf8');
  const m = /\basync sendMessage\(\{([^}]*)\}\)/.exec(src);
  assert.ok(m, 'chat-runner.js has `async sendMessage({ … })`');
  return m[1].split(',').map(f => f.trim().split(':')[0].trim()).filter(Boolean);
}

function handlerFields() {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  // The handler hands sendMessage chatSendArgs(msg, cwd), which builds the fields (#2339).
  assert.match(src, /case 'chat-send': \{[\s\S]*?chats\.sendMessage\(chatSendArgs\(msg, cwd\)\)|const args = chatSendArgs\(msg, cwd\);\s*respond\(ws, requestId, await chats\.sendMessage\(args\)\);/,
    "agent.js's chat-send handler calls chats.sendMessage with chatSendArgs(msg, cwd)");
  const m = /function chatSendArgs\(msg, cwd\) \{\s*return \{([\s\S]*?)\n  \};\n\}/.exec(src);
  assert.ok(m, 'agent.js has chatSendArgs(msg, cwd) returning { … }');
  const body = m[1].replace(/\/\/[^\n]*/g, '');
  const named = [...body.matchAll(/\b([A-Za-z_$][\w$]*)\s*:/g)].map(x => x[1]);
  // Shorthand ones (`cwd,`): an item between commas that is a bare name.
  const shorthand = body.split(',').map(x => x.trim()).filter(x => /^[A-Za-z_$][\w$]*$/.test(x));
  return new Set([...named, ...shorthand]);
}

test("agent.js's chat-send hands chat-runner.js sendMessage every field it reads", () => {
  const passed = handlerFields();
  const fields = runnerFields();
  assert.ok(fields.includes('codexGateway') && fields.includes('files'), 'read the destructured fields');
  const dropped = fields.filter(f => !NOT_FROM_CHAT_SEND.has(f) && !passed.has(f));
  assert.deepEqual(dropped, [], `sendMessage reads ${dropped.join(', ')}, which agent.js's chat-send never passes`);
});

test("a Codex send's gateway and a turn's files go on as the message carried them", () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  assert.match(src, /\bcodexGateway: msg\.codexGateway\b/);
  assert.match(src, /\bfiles: msg\.files\b/);
  assert.match(src, /\bcontext: msg\.context\b/);
});

test("chat-backend-fallback-v1: a defaulted send's and compact's fallback go on as the message carried them", () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  assert.match(src, /function chatSendArgs\(msg, cwd\) \{[\s\S]*?\bbackendFallback: msg\.backendFallback\b[\s\S]*?\n\}/);
  assert.match(src, /case 'chat-compact': \{[\s\S]*?chats\.compact\(\{[\s\S]*?\bbackendFallback: msg\.backendFallback\b[\s\S]*?\}\)\);/);
});

test("an automation run's compact keeps the run's automationRun, so its system prompt matches its turns'", () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  assert.match(src, /case 'chat-compact': \{[\s\S]*?\bautomationRun: msg\.automationRun === true\b[\s\S]*?\}\)\);/);
});

test("chat-compact-isolated-v1: an unattended Full access compact's routes go on as the orchestrator sent them", () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  assert.match(src, /case 'chat-compact': \{[\s\S]*?\bisolatedCompact: msg\.isolatedCompact\b[\s\S]*?\}\)\);/);
});

// The queue-replace handler copies the fields it hands queueReplace one by one, as chat-send's does
// (above): the sender re-bind's `from` and `people` were dropped without a sound (Agentic Security
// Review on #2618) — every field queueReplace reads is one the handler passes on.
function queueReplaceFields() {
  const src = fs.readFileSync(path.join(__dirname, 'chat-runner.js'), 'utf8');
  const m = /\basync function queueReplace\([^,]+, \{([^}]*)\}\)/.exec(src);
  assert.ok(m, 'chat-runner.js has `async function queueReplace(chatKey, { … })`');
  return m[1].split(',').map(f => f.trim().split(':')[0].trim()).filter(Boolean);
}

test("agent.js's chat-queue-replace hands chat-runner.js queueReplace every field it reads", () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  const m = /case 'chat-queue-replace': \{[\s\S]*?chats\.queueReplace\(msg\.chatKey, \{([\s\S]*?)\}\)\);/.exec(src);
  assert.ok(m, "agent.js's chat-queue-replace case calls chats.queueReplace(msg.chatKey, { … })");
  const passed = new Set(m[1].split(',').map(x => x.trim()).map(x => (x.includes(':') ? x.split(':')[0].trim().replace(/^msg\./, '') : x.replace(/^msg\./, ''))).filter(Boolean));
  const dropped = queueReplaceFields().filter(f => !passed.has(f));
  assert.deepEqual(dropped, [], `queueReplace reads ${dropped.join(', ')}, which agent.js's chat-queue-replace never passes`);
});
