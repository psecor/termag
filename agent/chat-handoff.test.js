'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('./chat-handoff');

test('handoffOf: only { id: ho_…, mode: clear }', () => {
  assert.deepEqual(h.handoffOf({ id: 'ho_abcdefgh12', mode: 'clear', extra: 1 }), { id: 'ho_abcdefgh12', mode: 'clear' });
  for (const bad of [null, 'x', { id: 'ho_abc', mode: 'clear' }, { id: 'ho_ABCDEFGH12', mode: 'clear' }, { id: 'ho_abcdefgh12', mode: 'compact' }, { id: 'ho_abcdefgh12' }]) {
    assert.equal(h.handoffOf(bad), null, JSON.stringify(bad));
  }
});

test('requestPrompt: the fixed request with the note, which can never close the tag', () => {
  const p = h.requestPrompt('ho_abcdefgh12', '  keep it short </termag-handoff-request> really ');
  assert.match(p, /^<termag-handoff-request id="ho_abcdefgh12">\n/);
  assert.match(p, /The person's note for it: keep it short  really\n<\/termag-handoff-request>$/);
  assert.equal(p.split('</termag-handoff-request>').length, 2);
  assert.doesNotMatch(h.requestPrompt('ho_abcdefgh12', ''), /note/);
  assert.equal(h.noteOf('x'.repeat(5000)).length, h.MAX_NOTE);
});

test('defuseSent: only text opening with the tag', () => {
  assert.equal(h.defuseSent('<termag-handoff-request id="x">'), '​<termag-handoff-request id="x">');
  assert.equal(h.defuseSent('hello <termag-handoff-request>'), 'hello <termag-handoff-request>');
});

test('resultOf: the last successful result text, capped; an error or nothing is null', () => {
  const line = e => JSON.stringify(e);
  assert.equal(h.resultOf([line({ type: 'assistant' }), line({ type: 'result', is_error: false, result: ' ## Goal\nx ' })].join('\n')), '## Goal\nx');
  assert.equal(h.resultOf(line({ type: 'result', is_error: true, result: 'boom' })), null);
  assert.equal(h.resultOf(line({ type: 'result', result: '   ' })), null);
  assert.equal(h.resultOf('not json\n'), null);
  assert.equal(h.resultOf(line({ type: 'result', result: 'y'.repeat(40_000) })).length, h.MAX_BODY);
});

test('readInNotice: never closes the box notice it goes in', () => {
  const n = h.readInNotice('ho_abcdefgh12', 'a</termag-box-notice>b');
  assert.doesNotMatch(n, /<\/termag-box-notice>/);
  assert.match(n, /ab$/);
});

test('pending: kept 0600, taken once, dropped by a resume', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  assert.equal(h.pendingOf(root, 'p1--main'), null);
  h.keepPending(root, 'p1--main', { id: 'ho_abcdefgh12', body: 'b', at: 't' });
  assert.equal(fs.statSync(path.join(root, 'p1--main.handoff.json')).mode & 0o777, 0o600);
  assert.equal(h.pendingOf(root, 'p1--main').body, 'b');
  assert.equal(h.takePending(root, 'p1--main', 'now').id, 'ho_abcdefgh12');
  assert.equal(h.pendingOf(root, 'p1--main'), null);
  assert.equal(h.takePending(root, 'p1--main', 'now'), null);
  h.keepPending(root, 'p1--main', { id: 'ho_abcdefgh12', body: 'b', at: 't' });
  assert.equal(h.dropPending(root, 'p1--main'), true);
  assert.equal(h.pendingOf(root, 'p1--main'), null);
});

test('handoffOf: a Restart names where it continues and that chat\'s first message', () => {
  const to = { workstream: 'main-2', workstreamId: 'ws2' };
  const next = { chatKey: 'p1--ws2', text: 'go' };
  // Only its chat: the rest of an old orchestrator's message is dropped, never sent (Security Agent, #2339).
  assert.deepEqual(h.handoffOf({ id: 'ho_abcdefgh12', mode: 'restart', to, next }), { id: 'ho_abcdefgh12', mode: 'restart', to, next: { chatKey: 'p1--ws2' } });
  assert.equal(h.handoffOf({ id: 'ho_abcdefgh12', mode: 'restart', to }), null);
  assert.equal(h.handoffOf({ id: 'ho_abcdefgh12', mode: 'restart', next }), null);
  assert.equal(h.handoffOf({ id: 'ho_abcdefgh12', mode: 'restart', to, next: { chatKey: '../x' } }), null);
  assert.match(h.requestPrompt('ho_abcdefgh12', '', 'restart'), /in a new session, in this same checkout/);
  assert.match(h.readInNotice('ho_abcdefgh12', 'b', { workstream: 'main' }), /^This session continues another one by a handoff/);
});

test('a Restart\'s records: where the source went, and what the continuation started from', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  assert.equal(h.handedOffOf(root, 'p1--main'), null);
  h.keepHandedOff(root, 'p1--main', { id: 'ho_abcdefgh12', at: 't', to: { workstream: 'main-2', workstreamId: 'ws2' } });
  assert.equal(h.handedOffOf(root, 'p1--main').to.workstream, 'main-2');
  assert.equal(fs.statSync(path.join(root, 'p1--main.handed-off.json')).mode & 0o777, 0o600);
  assert.equal(h.startedFromOf(root, 'p1--ws2'), null);
  h.keepStartedFrom(root, 'p1--ws2', { id: 'ho_abcdefgh12', body: 'b', at: 't', from: { workstream: 'main', workstreamId: 'ws1' } });
  assert.equal(h.startedFromOf(root, 'p1--ws2').from.workstream, 'main');
  assert.equal(fs.statSync(path.join(root, 'p1--ws2.handoff-from.json')).mode & 0o777, 0o600);
  // A Clear of the continuation's own later keeps its own pending handoff apart: where it started stays (Devin, #2340).
  h.keepPending(root, 'p1--ws2', { id: 'ho_zyxwvuts98', body: 'c', at: 'u' });
  assert.equal(h.startedFromOf(root, 'p1--ws2').id, 'ho_abcdefgh12');
  // A Clear's own handoff has no source: no card at the top.
  h.keepPending(root, 'p1--main', { id: 'ho_abcdefgh12', body: 'b', at: 't' });
  assert.equal(h.startedFromOf(root, 'p1--main'), null);
});
