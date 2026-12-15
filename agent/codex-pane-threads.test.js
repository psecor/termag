'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPaneThreads, isPaneThread, findRollout } = require('./codex-pane-threads');

const A = '01a232e5-c26c-7b90-a070-da8bc28acbb8';
const B = '01a232e4-4fe8-73d0-9d10-3bd2ad8cfc9d';

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-threads-'));
  const file = path.join(dir, 'state', 'codex-pane-threads.json');
  return { dir, file, threads: createPaneThreads({ file }) };
}
const any = { rolloutExists: () => true };

test('a pane resumes exactly the thread it recorded, in its own checkout', () => {
  const { file, threads } = store();
  threads.record('ada-web-main-agent', { threadId: A, cwd: '/home/ada/web' });
  assert.deepEqual(threads.resumable('ada-web-main-agent', '/home/ada/web', any), { threadId: A, reason: 'recorded' });
  // It outlives the agent: a new process reads the same file.
  assert.deepEqual(createPaneThreads({ file }).resumable('ada-web-main-agent', '/home/ada/web', any), { threadId: A, reason: 'recorded' });
});

test('a pane with no record, another checkout\'s record or no rollout starts fresh', () => {
  const { threads } = store();
  assert.equal(threads.resumable('ada-web-main-agent', '/home/ada/web', any).reason, 'none');
  threads.record('ada-web-main-agent', { threadId: A, cwd: '/home/ada/other' });
  assert.deepEqual(threads.resumable('ada-web-main-agent', '/home/ada/web', any), { threadId: null, reason: 'cwd' });
  threads.record('ada-web-main-agent', { threadId: A, cwd: '/home/ada/web' });
  assert.deepEqual(threads.resumable('ada-web-main-agent', '/home/ada/web', { rolloutExists: () => false }), { threadId: null, reason: 'no-rollout' });
});

test('a thread belongs to the pane that last reported it, never to two panes', () => {
  const { threads } = store();
  threads.record('ada-web-main-agent', { threadId: A, cwd: '/w/main' });
  threads.record('ada-web-fix-agent', { threadId: B, cwd: '/w/fix' });
  // The fix pane's owner ran `codex resume A` there: A is the fix pane's now.
  threads.record('ada-web-fix-agent', { threadId: A, cwd: '/w/fix' });
  assert.equal(threads.resumable('ada-web-main-agent', '/w/main', any).reason, 'none');
  assert.equal(threads.resumable('ada-web-fix-agent', '/w/fix', any).threadId, A);
});

test('a record two panes share (a hand-edited file) is resumed by neither', () => {
  const { file } = store();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = Date.now();
  fs.writeFileSync(file, JSON.stringify({ panes: { p1: { threadId: A, cwd: '/a', at }, p2: { threadId: A, cwd: '/b', at } } }));
  const threads = createPaneThreads({ file });
  assert.deepEqual(threads.resumable('p1', '/a', any), { threadId: null, reason: 'shared' });
  assert.deepEqual(threads.resumable('p2', '/b', any), { threadId: null, reason: 'shared' });
});

test('a fresh start forgets the pane\'s thread; a garbage file or id is no record', () => {
  const { file, threads } = store();
  threads.record('s', { threadId: A, cwd: '/w' });
  threads.forget('s');
  assert.equal(threads.resumable('s', '/w', any).reason, 'none');
  assert.equal(threads.record('s', { threadId: 'last', cwd: '/w' }), false);
  assert.equal(threads.record('s', { threadId: `${A}; rm -rf ~`, cwd: '/w' }), false);
  fs.writeFileSync(file, '{not json');
  assert.equal(createPaneThreads({ file }).resumable('s', '/w', any).reason, 'none');
});

test('a rename moves the record bound to its moved checkout; one that doesn\'t say where is never resumed (Cursor security review on #2465)', () => {
  const { threads } = store();
  threads.record('ada-old-agent', { threadId: A, cwd: '/home/ada/projects/old' });
  threads.record('ada-old-fix-agent', { threadId: B, cwd: '/home/ada/projects/old/.worktrees/fix' });
  threads.rename('ada-old-agent', 'ada-new-agent', { fromDir: '/home/ada/projects/old', toDir: '/home/ada/projects/new' });
  threads.rename('ada-old-fix-agent', 'ada-new-fix-agent', { fromDir: '/home/ada/projects/old', toDir: '/home/ada/projects/new' });
  assert.equal(threads.resumable('ada-old-agent', '/home/ada/projects/old', any).reason, 'none');
  assert.equal(threads.resumable('ada-new-agent', '/home/ada/projects/new', any).threadId, A);
  assert.equal(threads.resumable('ada-new-fix-agent', '/home/ada/projects/new/.worktrees/fix', any).threadId, B);
  // A workstream rename names its worktree's move: the record stays bound to it.
  threads.rename('ada-new-fix-agent', 'ada-new-feature-agent', { fromDir: '/home/ada/projects/new/.worktrees/fix', toDir: '/home/ada/projects/new/.worktrees/feature' });
  assert.equal(threads.get('ada-new-feature-agent').cwd, '/home/ada/projects/new/.worktrees/feature');
  assert.equal(threads.resumable('ada-new-feature-agent', '/home/ada/projects/new/.worktrees/feature', any).threadId, B);
  // Another project whose session name collides (shop-feature/main vs shop/feature) has another checkout: no.
  assert.equal(threads.resumable('ada-new-feature-agent', '/home/ada/projects/new-feature', any).reason, 'cwd');
  // An older orchestrator's rename says nothing about the checkout: bound to none, never resumed.
  threads.rename('ada-new-feature-agent', 'ada-new-x-agent');
  assert.equal(threads.get('ada-new-x-agent').cwd, null);
  assert.equal(threads.resumable('ada-new-x-agent', '/home/ada/projects/new/.worktrees/x', any).reason, 'cwd');
  assert.equal(threads.resumable('ada-new-x-agent', '/home/ada/projects/new-x', any).reason, 'cwd');
});

test('only a persistent top-level thread is a pane\'s own', () => {
  assert.equal(isPaneThread({ id: A, ephemeral: false, parentThreadId: null, source: 'cli' }), true);
  assert.equal(isPaneThread({ id: A, ephemeral: false, parentThreadId: null, source: 'vscode', forkedFromId: B }), true);
  assert.equal(isPaneThread({ id: A, ephemeral: true, parentThreadId: null, source: 'cli' }), false);
  assert.equal(isPaneThread({ id: A, ephemeral: false, parentThreadId: B, source: 'cli' }), false);
  assert.equal(isPaneThread({ id: A, ephemeral: false, parentThreadId: null, source: { subAgent: 'review' } }), false);
  assert.equal(isPaneThread({ id: A, ephemeral: false, parentThreadId: null, source: { subagent: 'compact' } }), false);
  assert.equal(isPaneThread({ id: 'nope' }), false);
  assert.equal(isPaneThread(null), false);
});

test('a rollout is found by its id under CODEX_HOME/sessions/YYYY/MM/DD', () => {
  const { dir } = store();
  const day = path.join(dir, 'sessions', '2026', '12', '01');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-01T18-37-28-${A}.jsonl`), '{}\n');
  assert.equal(findRollout(dir, A), path.join(day, `rollout-2026-12-01T18-37-28-${A}.jsonl`));
  assert.equal(findRollout(dir, B), null);
  assert.equal(findRollout(path.join(dir, 'missing'), A), null);
  assert.equal(findRollout(dir, '../../etc'), null);
});

test('a record-only rename never replaces the record already under the new name (Devin on #2465)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pane-threads-')), 'p.json');
  const t = createPaneThreads({ file });
  const A = '01a232e5-c26c-7b90-a070-da8bc28acbb8';
  const B = '01a232e4-4fe8-73d0-9d10-3bd2ad8cfc9d';
  t.record('ada-shop-fix-agent', { threadId: A, cwd: '/p/shop/.worktrees/fix' });
  t.record('ada-shop-feature-agent', { threadId: B, cwd: '/p/shop-feature' });
  assert.equal(t.rename('ada-shop-fix-agent', 'ada-shop-feature-agent', {}, { overwrite: false }), false);
  assert.equal(t.get('ada-shop-feature-agent').threadId, B, 'the other project\'s pane keeps its own thread');
  assert.equal(t.get('ada-shop-fix-agent').threadId, A, 'and the moved-from record stays put');
  assert.equal(t.rename('ada-shop-fix-agent', 'ada-shop-free-agent', {}, { overwrite: false }), true);
  assert.equal(t.get('ada-shop-free-agent').threadId, A);
});

test('a record is bound to its workstream: a reused name with another paneKey starts fresh (Bugbot on #2465)', () => {
  const { threads } = store();
  threads.record('ada-shop-fix-agent', { threadId: A, cwd: '/p/shop/.worktrees/fix', paneKey: 'ws-old' });
  // The old workstream was removed while its box was down; a new one reuses the name and checkout.
  assert.deepEqual(threads.resumable('ada-shop-fix-agent', '/p/shop/.worktrees/fix', { ...any, paneKey: 'ws-new' }), { threadId: null, reason: 'pane' });
  assert.equal(threads.resumable('ada-shop-fix-agent', '/p/shop/.worktrees/fix', { ...any, paneKey: 'ws-old' }).threadId, A);
  // A thread report without a key (the live bridge's) keeps the record's key; a rename carries it.
  threads.record('ada-shop-fix-agent', { threadId: A, cwd: '/p/shop/.worktrees/fix' });
  assert.equal(threads.get('ada-shop-fix-agent').paneKey, 'ws-old');
  threads.rename('ada-shop-fix-agent', 'ada-shop-feature-agent', { fromDir: '/p/shop/.worktrees/fix', toDir: '/p/shop/.worktrees/feature' });
  assert.equal(threads.get('ada-shop-feature-agent').paneKey, 'ws-old');
  // A record from before keys (or an older orchestrator, which sends none) is still resumed.
  threads.record('ada-shop-main-agent', { threadId: B, cwd: '/p/shop' });
  assert.equal(threads.resumable('ada-shop-main-agent', '/p/shop', { ...any, paneKey: 'ws-main' }).threadId, B);
  assert.equal(threads.resumable('ada-shop-feature-agent', '/p/shop/.worktrees/feature', any).threadId, A);
});

test('touch marks a record as in use, so the 90-day aging keeps it (Bugbot on #2465)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-threads-'));
  const file = path.join(dir, 'p.json');
  let t = 0;
  const day = 24 * 3600 * 1000;
  const threads = createPaneThreads({ file, now: () => t });
  threads.record('s', { threadId: A, cwd: '/w' });
  t = 80 * day;
  assert.equal(threads.touch('s'), true);
  assert.equal(threads.touch('none'), false);
  t = 150 * day;
  assert.equal(createPaneThreads({ file, now: () => t }).resumable('s', '/w', any).threadId, A);
  // Aging runs on a save: 120 days after the touch, any write drops it.
  t = 200 * day;
  const later = createPaneThreads({ file, now: () => t });
  later.record('other', { threadId: B, cwd: '/o' });
  assert.equal(later.resumable('s', '/w', any).reason, 'none');
});
