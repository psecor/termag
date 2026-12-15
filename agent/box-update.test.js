'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CAPABILITIES, BOX_UPDATE_UNIT, readCheckoutCommit, readCheckoutCommitDate, boxUpdateUnitLoaded, startBoxUpdate, migrateMarkerPath } = require('./box-update');

const SHA = 'a3f1c2d4e5b6a7c8d9e0f1a2b3c4d5e6f7a8b9c0';

// A fake execFile that records calls and answers from a table.
function fakeExec(answer) {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return answer(cmd, args);
  };
  return { exec, calls };
}

test('the agent announces the box-update capability', () => {
  assert.deepEqual(CAPABILITIES, ['box-update-v1', 'box-update-migrate-v1']);
});

const CHECKOUT = '/home/ada/src/termag';
const same = (p) => p;

test('readCheckoutCommit asks git for the top level and HEAD of the checkout and returns the full sha', async () => {
  const { exec, calls } = fakeExec(async () => ({ stdout: `${CHECKOUT}\n${SHA}\n` }));
  assert.equal(await readCheckoutCommit(exec, CHECKOUT, same), SHA);
  assert.deepEqual(calls[0].args, ['-C', CHECKOUT, 'rev-parse', '--show-toplevel', 'HEAD']);
  assert.equal(calls[0].cmd, 'git');
  assert.ok(calls[0].opts.timeout > 0, 'bounded');
});

test('readCheckoutCommit compares the top level after resolving symlinks in the checkout path', async () => {
  const { exec } = fakeExec(async () => ({ stdout: `/data/home/ada/src/termag\n${SHA}\n` }));
  assert.equal(await readCheckoutCommit(exec, CHECKOUT, () => '/data/home/ada/src/termag'), SHA);
  // A realpath that fails (the directory is gone) falls back to the path as given.
  assert.equal(await readCheckoutCommit(exec, '/data/home/ada/src/termag', () => { throw new Error('ENOENT'); }), SHA);
});

test('readCheckoutCommit is null for an enclosing, unrelated repository', async () => {
  // An agent copied to /home/ada/project/vendor/termag/agent inside /home/ada/project's repository.
  const { exec } = fakeExec(async () => ({ stdout: `/home/ada/project\n${SHA}\n` }));
  assert.equal(await readCheckoutCommit(exec, '/home/ada/project/vendor/termag', same), null);
});

test('readCheckoutCommit is null outside a checkout, for garbage, and when git is missing', async () => {
  assert.equal(await readCheckoutCommit(fakeExec(async () => { throw new Error('not a git repository'); }).exec, '/x', same), null);
  assert.equal(await readCheckoutCommit(fakeExec(async () => ({ stdout: '/x\nHEAD\n' })).exec, '/x', same), null);
  assert.equal(await readCheckoutCommit(fakeExec(async () => ({ stdout: `/x\n${SHA.slice(0, 12)}\n` })).exec, '/x', same), null);
  assert.equal(await readCheckoutCommit(fakeExec(async () => ({ stdout: '/x\n' })).exec, '/x', same), null);
  assert.equal(await readCheckoutCommit(fakeExec(async () => { const e = new Error('spawn git ENOENT'); e.code = 'ENOENT'; throw e; }).exec, '/x', same), null);
});

test('boxUpdateUnitLoaded is true only when systemd has the unit', async () => {
  const loaded = fakeExec(async () => ({ stdout: 'loaded\n' }));
  assert.equal(await boxUpdateUnitLoaded(loaded.exec), true);
  assert.deepEqual(loaded.calls[0].args, ['--user', 'show', '-p', 'LoadState', '--value', 'termag-box-update.service']);
  assert.equal(loaded.calls[0].cmd, 'systemctl');
  assert.ok(loaded.calls[0].opts.timeout > 0, 'bounded');
  assert.equal(await boxUpdateUnitLoaded(fakeExec(async () => ({ stdout: 'not-found\n' })).exec), false);
  assert.equal(await boxUpdateUnitLoaded(fakeExec(async () => ({ stdout: '' })).exec), false);
  assert.equal(await boxUpdateUnitLoaded(fakeExec(async () => { throw new Error('Failed to connect to bus'); }).exec), false);
});

test('startBoxUpdate starts the unit without blocking and says so', async () => {
  const { exec, calls } = fakeExec(async () => ({ stdout: '' }));
  assert.deepEqual(await startBoxUpdate(exec), { ok: true, started: true, unit: BOX_UPDATE_UNIT });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'systemctl');
  assert.deepEqual(calls[0].args, ['--user', 'start', '--no-block', 'termag-box-update.service']);
  assert.ok(calls[0].opts.timeout > 0, 'bounded');
});

test('startBoxUpdate with migrate leaves a marker for the unit, and takes it back when the start fails', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-'));
  const env = { XDG_RUNTIME_DIR: dir };
  const marker = migrateMarkerPath(env, 1000);
  assert.equal(marker, path.join(dir, 'termag', 'box-update-migrate'));
  const ok = fakeExec(async () => { assert.ok(fs.existsSync(marker), 'the marker is there before the unit starts'); return { stdout: '' }; });
  await startBoxUpdate(ok.exec, { migrate: true, env });
  assert.ok(fs.existsSync(marker));
  fs.unlinkSync(marker);
  await startBoxUpdate(ok.exec.bind(null), { env }).catch(() => {});
  assert.ok(!fs.existsSync(marker), 'a plain start leaves no marker');
  const bad = fakeExec(async () => { throw new Error('boom'); });
  await assert.rejects(startBoxUpdate(bad.exec, { migrate: true, env }), /could not start/);
  assert.ok(!fs.existsSync(marker), 'a failed start leaves no marker');
});

test('startBoxUpdate with migrate leaves no marker when a run is already in flight', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-'));
  const env = { XDG_RUNTIME_DIR: dir };
  const marker = migrateMarkerPath(env, 1000);
  for (const state of ['active', 'activating']) {
    const calls = [];
    const exec = async (cmd, args) => {
      calls.push(args.join(' '));
      if (args.includes('is-active')) return { stdout: `${state}\n` };
      return { stdout: '' };
    };
    const r = await startBoxUpdate(exec, { migrate: true, env });
    assert.equal(r.ok, true);
    assert.ok(!fs.existsSync(marker), `no marker while the unit is ${state}`);
    assert.ok(calls.some((c) => /start/.test(c) && !/is-active/.test(c)), 'it still asks for the start');
  }
});

test('startBoxUpdate reads a running oneshot from the failed is-active (exit 3, stdout activating)', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-'));
  const env = { XDG_RUNTIME_DIR: dir };
  const marker = migrateMarkerPath(env, 1000);
  const exec = async (cmd, args) => {
    if (args.includes('is-active')) { const e = new Error('Command failed: systemctl'); e.code = 3; e.stdout = 'activating\n'; throw e; }
    return { stdout: '' };
  };
  await startBoxUpdate(exec, { migrate: true, env });
  assert.ok(!fs.existsSync(marker), 'no marker while the oneshot is activating');
  const inactive = async (cmd, args) => {
    if (args.includes('is-active')) { const e = new Error('Command failed: systemctl'); e.code = 3; e.stdout = 'inactive\n'; throw e; }
    return { stdout: '' };
  };
  await startBoxUpdate(inactive, { migrate: true, env });
  assert.ok(fs.existsSync(marker), 'an inactive unit gets the marker');
});

test('a box without the unit yet gets a clear error, other failures the last systemctl line', async () => {
  const missing = fakeExec(async () => {
    const e = new Error('Command failed: systemctl');
    e.stderr = 'Failed to start termag-box-update.service: Unit termag-box-update.service not found.\n';
    throw e;
  });
  await assert.rejects(startBoxUpdate(missing.exec), /termag-box-update\.service is not installed on this box; run termag-reconcile/);

  const other = fakeExec(async () => {
    const e = new Error('Command failed: systemctl');
    e.stderr = 'Failed to connect to bus: No medium found\n';
    throw e;
  });
  await assert.rejects(startBoxUpdate(other.exec), /could not start termag-box-update\.service: Failed to connect to bus: No medium found/);

  const bare = fakeExec(async () => { throw new Error('spawn systemctl ENOENT'); });
  await assert.rejects(startBoxUpdate(bare.exec), /could not start termag-box-update\.service: spawn systemctl ENOENT/);
});

test('readCheckoutCommitDate asks git for the committer date of HEAD and returns it as ISO 8601, null otherwise', async () => {
  const { exec, calls } = fakeExec(async () => ({ stdout: '2026-10-09T22:04:03-07:00\n' }));
  assert.equal(await readCheckoutCommitDate(exec, CHECKOUT), '2026-10-09T22:04:03-07:00');
  assert.deepEqual(calls[0].args, ['-C', CHECKOUT, 'show', '-s', '--format=%cI', 'HEAD']);
  const bad = fakeExec(async () => ({ stdout: 'fatal: not a git repository\n' }));
  assert.equal(await readCheckoutCommitDate(bad.exec, CHECKOUT), null);
  const thrown = fakeExec(async () => { throw new Error('ENOENT'); });
  assert.equal(await readCheckoutCommitDate(thrown.exec, CHECKOUT), null);
});

const os = require('node:os');
const fsp = require('node:fs');
const nodePath = require('node:path');
const { connectedUrlPath, connectedUrl, recordConnectedUrl } = require('./box-update');

test('the connected URL is recorded without its query, atomically, mode 0600', () => {
  const dir = fsp.mkdtempSync(nodePath.join(os.tmpdir(), 'agent-url-'));
  const file = nodePath.join(dir, 'termag', 'agent-url');
  try {
    assert.equal(recordConnectedUrl('wss://orch.example.test/termag/ws/agent?token=secret', { env: { TERMAG_AGENT_URL_FILE: file } }), file);
    assert.equal(fsp.readFileSync(file, 'utf8'), 'wss://orch.example.test/termag/ws/agent\n');
    assert.equal(fsp.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fsp.readdirSync(nodePath.dirname(file)), ['agent-url'], 'no temp file left');
    recordConnectedUrl('ws://127.0.0.1:3040/termag/ws/agent', { env: { TERMAG_AGENT_URL_FILE: file } });
    assert.equal(fsp.readFileSync(file, 'utf8'), 'ws://127.0.0.1:3040/termag/ws/agent\n', 'a restart overwrites it');
  } finally {
    fsp.rmSync(dir, { recursive: true, force: true });
  }
});

test('the URL file sits in the runtime directory, and a failed write is null, never a throw', () => {
  assert.equal(connectedUrlPath({ XDG_RUNTIME_DIR: '/run/user/7' }, 7), '/run/user/7/termag/agent-url');
  assert.equal(connectedUrlPath({}, 9), '/run/user/9/termag/agent-url');
  assert.equal(connectedUrl('wss://h/p?x=1'), 'wss://h/p');
  const broken = { mkdirSync() { throw new Error('read-only'); }, unlinkSync() {} };
  assert.equal(recordConnectedUrl('wss://h/p', { env: {}, uid: 1, fsImpl: broken }), null);
});
