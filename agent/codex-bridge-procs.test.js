'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findBridgeProcesses, bridgeSession, inspectStray } = require('./codex-bridge-procs');

function fakeProc(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  for (const [pid, argv] of Object.entries(entries)) {
    fs.mkdirSync(path.join(dir, pid));
    fs.writeFileSync(path.join(dir, pid, 'cmdline'), argv.join('\0') + '\0');
  }
  fs.mkdirSync(path.join(dir, 'self'));
  return dir;
}

test('finds only the pane bridges of the named session', () => {
  const B = '/home/ada/src/termag/agent/codex-status-bridge.js';
  const proc = fakeProc({
    101: ['node', B, '--session', 'ada-web-agent', '--cwd', '/w', '--listen-port', '4100', '--listen-only', '--status-endpoint', 'http://x'],
    102: ['/usr/bin/node', B, '--session', 'ada-web-fix-agent', '--listen-only'],
    103: ['/bin/sh', '-c', `node ${B} --session ada-web-agent --listen-only`],
    104: ['node', B, '--session', 'ada-web-agent'],
    105: ['codex', 'app-server', '--listen', 'ws://127.0.0.1:4100'],
    106: ['node', '/tmp/other.js', '--session', 'ada-web-agent', '--listen-only'],
  });
  assert.deepEqual(findBridgeProcesses('ada-web-agent', { proc, uid: undefined }).sort(), [101]);
  assert.deepEqual(findBridgeProcesses('ada-web-fix-agent', { proc, uid: undefined }), [102]);
  assert.deepEqual(findBridgeProcesses('nope', { proc, uid: undefined }), []);
  assert.deepEqual(findBridgeProcesses('x', { proc: path.join(proc, 'missing') }), []);
});

test('another user\'s processes are never matched', () => {
  const proc = fakeProc({ 201: ['node', '/a/codex-status-bridge.js', '--session', 's', '--listen-only'] });
  assert.deepEqual(findBridgeProcesses('s', { proc, uid: 999999 }), []);
  assert.equal(bridgeSession(['node']), null);
});

test('a stray\'s descendants and whether it leads its process group come from /proc stat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  const stat = (pid, ppid, pgrp, comm = 'node') => {
    fs.mkdirSync(path.join(dir, String(pid)));
    fs.writeFileSync(path.join(dir, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} ${pgrp} ${pgrp} 0 -1\n`);
  };
  stat(100, 1, 100, 'node agent.js');
  stat(300, 100, 100);            // an exec()ed bridge in the agent's group
  stat(301, 300, 100, 'bash) x'); // its telemetry wrapper (a ")" in the name)
  stat(302, 301, 100, 'codex');   // and the app server
  stat(400, 1, 400);              // a detached bridge
  stat(401, 400, 400, 'codex');
  stat(500, 100, 100);            // unrelated
  assert.deepEqual(inspectStray(300, { proc: dir }), { descendants: [301, 302], leader: false });
  assert.deepEqual(inspectStray(400, { proc: dir }), { descendants: [401], leader: true });
  assert.deepEqual(inspectStray(999, { proc: dir }), { descendants: [], leader: false });
});
