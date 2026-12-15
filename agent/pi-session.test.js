'use strict';
// A Self-hosted chat's stored transcript (Claude-shaped, chat-turn.js
// createTranscriptTee) restored into pi's own session file, version 3
// (pi-session.js piSessionFromClaude).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { piSessionFromClaude } = require('./pi-session');

const SESSION = 'd19250bb-94ce-4b99-b55a-de9911e8d39f';
const CWD = '/tmp/sdk/wd';

/** The session file's message entries, parsed. */
function messagesOf(jsonl) {
  return String(jsonl).split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(e => e.type === 'message');
}

test('piSessionFromClaude: a tool-call turn stops as toolUse, a text turn as stop (pi\'s own spelling)', () => {
  const transcript = [
    { type: 'user', message: { role: 'user', content: 'list the files' } },
    { type: 'assistant', message: { role: 'assistant', model: 'glm-5.3-flash', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } },
    { type: 'assistant', message: { role: 'assistant', model: 'glm-5.3-flash', content: [{ type: 'text', text: 'one file: a.txt' }] } },
  ].map(e => JSON.stringify(e)).join('\n');
  const entries = messagesOf(piSessionFromClaude(transcript, { sessionId: SESSION, cwd: CWD }));
  const assistant = entries.filter(e => e.message.role === 'assistant');
  assert.equal(assistant.length, 2);
  assert.ok(assistant[0].message.content.some(b => b.type === 'toolCall'), 'the tool_use block became a toolCall');
  assert.equal(assistant[0].message.stopReason, 'toolUse');
  assert.equal(assistant[1].message.stopReason, 'stop');
});

test('piSessionFromClaude: a thinking block alone is a stop, not a tool turn', () => {
  const transcript = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'ok' }] } });
  const [entry] = messagesOf(piSessionFromClaude(transcript, { sessionId: SESSION, cwd: CWD }));
  assert.equal(entry.message.stopReason, 'stop');
});

test('piSessionFromClaude: a restored turn names the managed provider and its bare model id', () => {
  // The next turn runs `--provider termag-selfhost --model glm-5.3-flash` (chat-runner.js piTurnArgs,
  // pi-selfhost-provider.ts). pi keys a session's usage by provider/model, so the restored turn must
  // carry that provider; a stored `selfhost/x` names the interactive pane's provider and is reduced
  // to this one's model id.
  for (const stored of ['glm-5.3-flash', 'selfhost/glm-5.3-flash']) {
    const transcript = JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: stored, content: [{ type: 'text', text: 'hi' }] } });
    const [entry] = messagesOf(piSessionFromClaude(transcript, { sessionId: SESSION, cwd: CWD }));
    assert.equal(entry.message.provider, 'termag-selfhost', stored);
    assert.equal(entry.message.model, 'glm-5.3-flash', stored);
  }
});
