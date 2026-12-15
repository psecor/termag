'use strict';
// The `chat-resume-claim` RPC (Open in full UI): the frame the orchestrator
// sends must reach chat-runner.js's claimResume whole. Cursor caught #2270's
// first fix dropping `files` here: the launcher then cleared TERMAG_SPACE and
// TERMAG_MY_FILES and never restored the chat's, so a Lab resume could not
// use the chat's Project files or My files. This drives the RPC handler the
// way agent.js's message switch does (the frame, then claimResume), through
// the real runner and its launcher script, and reads the env the launcher
// gives the resumed agent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createChatRunner } = require('./chat-runner');
const { chatResumeClaim, resumeClaimOptions } = require('./chat-resume-claim');

const CHAT = 'p1--main';
const SESSION = '5109190e-c0d2-4f72-9c15-3c4c57fb126c';
const OWN = {
  repo: true, branch: 'main', checkout: 'own', mainWorktree: true,
  originUrl: 'git@github.com:org/repo.git', upstreamUrl: 'git@github.com:org/repo.git',
  upstreamRef: 'origin/main', upstreamMerge: 'refs/heads/main', fork: false,
};

function runner(home, claudeBin) {
  return createChatRunner({
    investigationFor: () => null,
    home, username: 'alice', claudeBin, env: { PATH: '/usr/bin', TMUX: 'x' },
    send: () => true,
    isOpen: () => true,
    startProcess: async () => {},
    sessionAlive: async () => false,
    signalPid: () => {},
    readCheckout: async () => OWN,
    // A test names no resource, calls no model, and asks no title.
    telemetrySettings: async () => null,
    titleGenerator: async () => null,
    headingGenerator: async () => null,
    planUsage: { current: async () => null },
  });
}

/** What agent.js's respond() does, recorded: the RPC's answer. */
function recorder() {
  const answers = [];
  const respond = (ws, requestId, data) => { answers.push({ ws, requestId, data }); };
  return { answers, respond };
}

test('agent RPC: chat-resume-claim carries the chat files into the resumed agent env, over stale exports', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-rpc-claim-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'checkout');
  fs.mkdirSync(path.join(home, '.termag/chats'), { recursive: true });
  fs.mkdirSync(cwd);
  // As a turn leaves it (chat-turn.js stateRecord).
  fs.writeFileSync(path.join(home, `.termag/chats/${CHAT}.json`), JSON.stringify({ sessionId: SESSION, cwd, engine: 'claude' }));
  // The resumed agent names the destinations it inherits.
  const claude = path.join(root, 'claude');
  fs.writeFileSync(claude, '#!/bin/sh\nprintf "%s\\n" "${TERMAG_SPACE-unset}" "${TERMAG_MY_FILES-unset}"\n', { mode: 0o755 });
  const r = runner(home, claude);
  const script = path.join(home, `.termag/chat-resume/${CHAT}`);
  const runLauncher = () => execFileSync(script, [], {
    encoding: 'utf8',
    // A pane shell's stale exports must not survive into the resumed session.
    env: { HOME: home, PATH: '/usr/bin:/bin', TERMAG_SPACE: 'stale', TERMAG_MY_FILES: 'stale' },
  }).trim().split('\n');

  // The frame chatRunner.ts's chatResumeClaimPayload sends (project-files-v1).
  const frame = {
    type: 'chat-resume-claim', chatKey: CHAT, cwd, permissionMode: 'bypassPermissions',
    engine: 'claude', files: { project: 'proj-files', mine: 'my-files' },
  };
  const first = recorder();
  await chatResumeClaim({ chats: r, respond: first.respond, ws: 'ws', requestId: 'r1', remapPath: p => p }, frame);
  assert.equal(first.answers.length, 1);
  assert.equal(first.answers[0].requestId, 'r1');
  assert.equal(first.answers[0].data.claimed, true);
  assert.equal(first.answers[0].data.line, `"$HOME/.termag/chat-resume/${CHAT}"`);

  // The granted destinations reach the resumed agent, and the pane shell's
  // stale ones are cleared first (the launcher unsets, then exports).
  const launcher = fs.readFileSync(script, 'utf8');
  assert.ok(launcher.includes('unset TERMAG_SPACE TERMAG_MY_FILES'));
  assert.ok(launcher.includes("export TERMAG_SPACE='proj-files'"));
  assert.ok(launcher.includes("export TERMAG_MY_FILES='my-files'"));
  assert.deepEqual(runLauncher(), ['proj-files', 'my-files']);

  // A frame with no files (an older orchestrator, or both flags off) still
  // clears the stale exports: the resumed session inherits neither.
  await r.releaseResume(CHAT);
  const second = recorder();
  await chatResumeClaim({ chats: r, respond: second.respond, ws: 'ws', requestId: 'r2', remapPath: p => p }, { ...frame, files: undefined });
  assert.equal(second.answers[0].data.claimed, true);
  assert.ok(fs.existsSync(script));
  assert.deepEqual(runLauncher(), ['unset', 'unset']);
});

test('agent RPC: the frame fields are copied whole, cwd remapped', () => {
  const files = { project: 'proj-files', mine: null };
  const opts = resumeClaimOptions({
    cwd: '/home/u/proj', permissionMode: 'dontAsk', backend: 'fireworks', model: 'm', fastModel: 'fm', context: 'ctx', models: ['a'],
    toolSearch: true, backendFallback: { model: 'sonnet' }, project: 'proj', workstream: 'main', engine: 'codex', codexGateway: 'https://gw/openai/v1',
    ownerTurn: true, brokerMcp: { servers: [] }, files,
  }, p => p.replace('/home/u', '/Users/u'));
  assert.deepEqual(opts, {
    cwd: '/Users/u/proj', permissionMode: 'dontAsk',
    backend: 'fireworks', model: 'm', fastModel: 'fm', context: 'ctx', models: ['a'],
    toolSearch: true, backendFallback: { model: 'sonnet' }, project: 'proj', workstream: 'main', engine: 'codex', codexGateway: 'https://gw/openai/v1',
    ownerTurn: true, brokerMcp: { servers: [] },
    files,
  });
});

test("agent.js's chat-resume-claim calls the handler above, so the fields cannot be un-wired", () => {
  const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
  assert.match(src, /case 'chat-resume-claim':[\s\S]*?await chatResumeClaim\(\{ chats, respond, ws, requestId, remapPath \}, msg\);/);
});
