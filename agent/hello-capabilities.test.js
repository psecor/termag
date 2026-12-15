'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const browserPane = require('./browser-pane');
const portTunnel = require('./port-tunnel');
const toolUpdate = require('./tool-update');
const { helloCapabilities, STATE_KEYS } = require('./hello-capabilities');

const fullest = () => helloCapabilities({
  boxUpdateCapable: true,
  toolComponents: Object.keys(toolUpdate.TOOL_UNITS), // every tool whose update unit a box can have
  askRunnerInstalled: true,
  askChats: true,
  askPushCapable: true,
  askModeCapable: true,
  projectCloneCapable: true,
  warm: true,
  isLinux: true,
  browserPaneCaps: [
    ...browserPane.CAPABILITIES,
    browserPane.GUEST_CAPABILITY,
    browserPane.PROFILES_CAPABILITY,
  ],
  wrapperCapabilities: ['claude-runner-wrapper-v2', 'claude-runner-wrapper-v3'],
  t3Installed: true,
  t3Updatable: true,
  portForwardCaps: portTunnel.capabilities({ canCheckPorts: () => true }),
  // A box that can run Codex on both harnesses (chat-runner.js claudeCodexCapabilities/
  // fireworksCodexCapabilities): the fullest list has to carry them too (Cursor Bugbot #2366).
  chatCapabilities: ['chat-codex-claude-bedrock-v1', 'chat-codex-claude-pdfs-v1', 'chat-codex-fireworks-v1'],
});

test('every capability a fully set-up box can announce is well formed for the orchestrator', () => {
  // The orchestrator's parser (backend/src/services/agentHello.ts) filters
  // anything but /^[a-z0-9-]{1,64}$/ out silently, so one bad string here
  // would read as a missing capability on the far side.
  const many = fullest();
  assert.ok(many.length > 0);
  for (const c of many) assert.match(c, /^[a-z0-9-]{1,64}$/);
});

test('the list has no duplicates and keeps the order sendHello built before the extraction', () => {
  const many = fullest();
  assert.equal(new Set(many).size, many.length, 'a duplicate capability is sloppy; the order is load-bearing for the canary diff');
  // The port-forward capabilities are last (they were what an old bound cut
  // off first); the browser pane's chromium answer is announced whether or
  // not a Chromium was found.
  const portCaps = portTunnel.capabilities({ canCheckPorts: () => true });
  assert.ok(portCaps.includes('port-forward-v1'));
  assert.deepEqual(many.slice(-portCaps.length), portCaps);
});

test('agent.js passes exactly the state keys this module reads, so none is misspelled into nothing', () => {
  // A key the module does not read is a capability that is never announced,
  // with no error anywhere: the port forward went missing that way while the
  // list was being extracted into this module. Read the call's keys out of
  // agent.js and compare (Agent CI runs every agent/*.test.js).
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'agent.js'), 'utf8');
  const call = src.match(/capabilities: helloCapabilities\(\{\n([\s\S]*?)\n\s*\}\),/);
  assert.ok(call, 'agent.js sendHello builds its capabilities with helloCapabilities({ ... })');
  const passed = call[1].split('\n').map((l) => l.match(/^\s*([A-Za-z0-9_]+)\s*[:,]/)).filter(Boolean).map((m) => m[1]);
  assert.deepEqual([...passed].sort(), [...STATE_KEYS].sort());
});

test('an unknown state key is warned about, not silently ignored', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  helloCapabilities({ portForwardCapabilities: ['port-forward-v1'] });
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /unknown state key portForwardCapabilities/);
});

test('every box announces codex-pane-thread-v1, so the orchestrator may ask for a pane\'s thread', () => {
  assert.ok(helloCapabilities({}).includes('codex-pane-thread-v1'));
});
