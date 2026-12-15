'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { backfillUnmarkedPrBranches, bornInOwnWorktree, markOwnCheckout, ownUpstreamTrusted, startRefAttestsOwn } = require('./git-worktree-own');

const run = promisify(execFile);

test('a new branch-off records own, and replaces a foreign latch only when the start attests', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  await run('git', ['init', '-q', '-b', 'main', path.join(dir, 'seed')], { env });
  const seed = path.join(dir, 'seed');
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  const topic = path.join(project, '.worktrees', 'topic');
  await git(project, 'worktree', 'add', '-q', '-b', 'topic', topic, 'HEAD');
  const marked = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.equal(marked.marked, true);
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.termagCheckout')).stdout.trim(), 'own');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.remote')).stdout.trim(), 'origin');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/heads/topic');

  await git(topic, 'config', '--local', 'branch.topic.merge', 'refs/heads/main');
  await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/heads/main');

  // A start that does not attest (here a raw commit) leaves the foreign latch
  // alone: only an attested start may replace it (Cursor Security, PR 2625).
  await git(project, 'config', '--local', 'branch.topic.termagCheckout', 'pr');
  await git(project, 'config', '--local', 'branch.topic.remote', 'origin');
  await git(project, 'config', '--local', 'branch.topic.merge', 'refs/pull/1/head');
  const head = (await git(project, 'rev-parse', 'HEAD')).stdout.trim();
  const kept = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: head }, { execFile: exec });
  assert.deepEqual(kept, { marked: false, reason: 'start' });
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.termagCheckout')).stdout.trim(), 'pr');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/pull/1/head');

  // An attested start replaces the latch: the branch name is reused as a fresh
  // branch-off, so own and an origin upstream replace the pull ref.
  const replaced = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(replaced, { marked: true });
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.termagCheckout')).stdout.trim(), 'own');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/heads/topic');

  const local = path.join(dir, 'local');
  await run('git', ['init', '-q', '-b', 'main', local], { env });
  await git(local, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const side = path.join(local, '.worktrees', 'side');
  await git(local, 'worktree', 'add', '-q', '-b', 'side', side, 'HEAD');
  const sideMarked = await markOwnCheckout({ worktreePath: side, branch: 'side', repoPath: local, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(sideMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(side, 'config', '--local', '--get', 'branch.side.termagCheckout'));
  await assert.rejects(git(side, 'config', '--local', '--get', 'branch.side.remote'));
});

test('a start ref that moved since the worktree was added is not marked own', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-moved-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  await run('git', ['init', '-q', '-b', 'main', path.join(dir, 'seed')], { env });
  const seed = path.join(dir, 'seed');
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  const topic = path.join(project, '.worktrees', 'topic');
  await git(project, 'worktree', 'add', '-q', '-b', 'topic', topic, 'HEAD');
  // The project's HEAD moves after the tree was made: attesting it now would
  // bless the older commit the tree still holds.
  await git(project, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'main moves');
  const marked = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(marked, { marked: false, reason: 'moved' });
  await assert.rejects(git(topic, 'config', '--local', '--get', 'branch.topic.termagCheckout'));
  await assert.rejects(git(topic, 'config', '--local', '--get', 'branch.topic.remote'));
});

test('an attested start replaces a foreign upstream kept without a checkout marker', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-upstream-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  await run('git', ['init', '-q', '-b', 'main', path.join(dir, 'seed')], { env });
  const seed = path.join(dir, 'seed');
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  const topic = path.join(project, '.worktrees', 'topic');
  await git(project, 'worktree', 'add', '-q', '-b', 'topic', topic, 'HEAD');
  // A reused branch can keep a fork upstream without any pr/fork marker.
  await git(project, 'config', '--local', 'branch.topic.remote', 'fork');
  await git(project, 'config', '--local', 'branch.topic.merge', 'refs/heads/topic');
  const marked = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(marked, { marked: true });
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.termagCheckout')).stdout.trim(), 'own');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.remote')).stdout.trim(), 'origin');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/heads/topic');

  // A start that does not attest keeps the foreign upstream for the refusal.
  await git(project, 'config', '--local', 'branch.topic.remote', 'fork');
  await git(project, 'config', '--local', 'branch.topic.merge', 'refs/heads/topic');
  const head = (await git(project, 'rev-parse', 'HEAD')).stdout.trim();
  const kept = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: head }, { execFile: exec });
  assert.deepEqual(kept, { marked: false, reason: 'start' });
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.remote')).stdout.trim(), 'fork');

  // A same-repository heads upstream under another remote name is inherited
  // config (autoSetupMerge=inherit), not foreign evidence: keep it.
  await git(project, 'config', '--local', 'remote.upstream.url', origin);
  await git(project, 'config', '--local', 'branch.topic.remote', 'upstream');
  await git(project, 'config', '--local', 'branch.topic.merge', 'refs/heads/main');
  const inherited = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(inherited, { marked: true });
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.remote')).stdout.trim(), 'upstream');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/heads/main');
});

test('an attested start replaces a pull-shaped refs/heads upstream kept on a reused branch', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-refs-heads-pull-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  const seed = path.join(dir, 'seed');
  await run('git', ['init', '-q', '-b', 'main', seed], { env });
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  // git records these merge refs for a branch tracking origin/pr/<n> or
  // origin/pull/<n>/head. markOwnCheckout must read them as pull evidence and
  // replace them with the origin branch once the start attests (Cursor
  // Security, PR 2625).
  for (const [name, merge] of [['pr-shaped', 'refs/heads/pr/42'], ['pull-shaped', 'refs/heads/pull/42/head']]) {
    const wt = path.join(project, '.worktrees', name);
    await git(project, 'worktree', 'add', '-q', '-b', name, wt, 'HEAD');
    await git(project, 'config', '--local', `branch.${name}.remote`, 'origin');
    await git(project, 'config', '--local', `branch.${name}.merge`, merge);
    const marked = await markOwnCheckout({ worktreePath: wt, branch: name, repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
    assert.deepEqual(marked, { marked: true }, `${merge}: the attested start marks the checkout own`);
    assert.equal((await git(wt, 'config', '--local', '--get', `branch.${name}.termagCheckout`)).stdout.trim(), 'own');
    assert.equal((await git(wt, 'config', '--local', '--get', `branch.${name}.remote`)).stdout.trim(), 'origin', `${merge}: the remote is replaced`);
    assert.equal((await git(wt, 'config', '--local', '--get', `branch.${name}.merge`)).stdout.trim(), `refs/heads/${name}`, `${merge}: the pull-shaped merge is replaced`);
  }
});

test('a second pull-shaped merge value does not replace the real upstream', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-two-merges-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  await run('git', ['init', '-q', '-b', 'main', path.join(dir, 'seed')], { env });
  const seed = path.join(dir, 'seed');
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  const topic = path.join(project, '.worktrees', 'topic');
  await git(project, 'worktree', 'add', '-q', '-b', 'topic', topic, 'HEAD');
  // Git resolves @{upstream} from the FIRST merge value. A reused branch can
  // carry a second pull-head entry; reading the last one (config --get) must
  // not delete both and repoint the branch (Devin, PR 2625).
  await git(project, 'config', '--local', 'remote.upstream.url', origin);
  await git(project, 'config', '--local', 'branch.topic.remote', 'upstream');
  await git(project, 'config', '--local', 'branch.topic.merge', 'refs/heads/main');
  await git(project, 'config', '--local', '--add', 'branch.topic.merge', 'refs/heads/pr/42');
  const marked = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(marked, { marked: true });
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.remote')).stdout.trim(), 'upstream', 'the real remote is kept');
  assert.deepEqual((await git(topic, 'config', '--local', '--get-all', 'branch.topic.merge')).stdout.trim().split('\n'),
    ['refs/heads/main', 'refs/heads/pr/42'], 'both merge values are kept in order');
});

test('a repeated remote entry uses the last one, as git does', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-two-remotes-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  await run('git', ['init', '-q', '-b', 'main', path.join(dir, 'seed')], { env });
  const seed = path.join(dir, 'seed');
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  const topic = path.join(project, '.worktrees', 'topic');
  await git(project, 'worktree', 'add', '-q', '-b', 'topic', topic, 'HEAD');
  // Git resolves branch.<name>.remote from the LAST value (config --get), unlike
  // merge (the first). A stale earlier remote must not make the start look
  // foreign and drop the real same-repo upstream (Devin, PR 2625).
  await git(project, 'config', '--local', 'remote.upstream.url', origin);
  await git(project, 'config', '--local', 'branch.topic.remote', 'old-upstream');
  await git(project, 'config', '--local', '--add', 'branch.topic.remote', 'upstream');
  await git(project, 'config', '--local', 'branch.topic.merge', 'refs/heads/main');
  const marked = await markOwnCheckout({ worktreePath: topic, branch: 'topic', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(marked, { marked: true });
  assert.deepEqual((await git(topic, 'config', '--local', '--get-all', 'branch.topic.remote')).stdout.trim().split('\n'),
    ['old-upstream', 'upstream'], 'both remote values are kept');
  assert.equal((await git(topic, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/heads/main');
});

test('startRefAttestsOwn is an already-own branch or the main worktree current same-repo branch', () => {
  const origin = 'https://github.com/example-org/webapp.git';
  const fork = 'git@github.com:contributor/webapp.git';
  const same = 'git@github.com:example-org/webapp.git';
  assert.equal(startRefAttestsOwn('refs/heads/main', { originUrl: origin }), false);
  // A missing marker plus a same-repo upstream is not proof.
  assert.equal(startRefAttestsOwn('refs/heads/main', { originUrl: origin, upstreamRemoteUrl: origin }), false);
  assert.equal(startRefAttestsOwn('refs/heads/main', {
    originUrl: origin, upstreamRemoteUrl: origin, currentBranch: 'main',
  }), true);
  assert.equal(startRefAttestsOwn('refs/heads/feat', {
    originUrl: origin, upstreamRemoteUrl: origin, currentBranch: 'main',
  }), false);
  assert.equal(startRefAttestsOwn('refs/heads/feat', { originUrl: origin, upstreamRemoteUrl: fork }), false);
  // A bare origin/<name> is not proof, including origin/main, until it is the current branch.
  assert.equal(startRefAttestsOwn('refs/remotes/origin/main', { originUrl: origin }), false);
  assert.equal(startRefAttestsOwn('refs/remotes/origin/main', {
    originUrl: origin, upstreamRemoteUrl: origin, currentBranch: 'main',
  }), true);
  assert.equal(startRefAttestsOwn('refs/remotes/origin/feat', {
    originUrl: origin, upstreamRemoteUrl: origin, currentBranch: 'main',
  }), false);
  assert.equal(startRefAttestsOwn('refs/remotes/origin/main', { originUrl: '' }), false);
  assert.equal(startRefAttestsOwn('refs/remotes/origin/pr/4', { originUrl: origin }), false);
  assert.equal(startRefAttestsOwn('refs/remotes/origin/pull/4/head', { originUrl: origin }), false);
  assert.equal(startRefAttestsOwn('refs/pull/4/head', { originUrl: origin }), false);
  // A local branch named `pr/42` is a branch name, not a pull ref: it attests
  // when it is the main worktree's current branch and tracks an ordinary
  // origin branch, but not when its own upstream is a pull head (Devin, PR 2625).
  assert.equal(startRefAttestsOwn('refs/heads/pr/42', {
    originUrl: origin, currentBranch: 'pr/42', upstreamRemoteUrl: origin, upstreamMerge: 'refs/heads/main', upstreamRemote: 'origin',
  }), true);
  assert.equal(startRefAttestsOwn('refs/heads/pr/42', {
    originUrl: origin, currentBranch: 'pr/42', upstreamRemoteUrl: origin, upstreamMerge: 'refs/heads/pr/42', upstreamRemote: 'origin',
  }), false);
  assert.equal(startRefAttestsOwn('refs/tags/v1', { originUrl: origin }), false);
  assert.equal(startRefAttestsOwn('HEAD', { originUrl: origin }), false);
  assert.equal(startRefAttestsOwn(null, { originUrl: origin }), false);
  assert.equal(startRefAttestsOwn('refs/remotes/fork/main', {
    originUrl: origin, remoteUrl: fork, currentBranch: 'main', upstreamRemoteUrl: origin,
  }), false);
  assert.equal(startRefAttestsOwn('refs/remotes/mirror/main', {
    originUrl: origin, remoteUrl: same, currentBranch: 'main', upstreamRemoteUrl: origin,
  }), false);
  assert.equal(startRefAttestsOwn('refs/heads/feat', { checkout: 'pr' }), false);
  assert.equal(startRefAttestsOwn('refs/heads/feat', { checkout: 'fork' }), false);
  assert.equal(startRefAttestsOwn('refs/heads/feat', { checkout: 'own' }), true);
  assert.equal(startRefAttestsOwn('refs/remotes/origin/feat', { checkout: 'own', originUrl: origin }), true);
  assert.equal(startRefAttestsOwn('refs/remotes/fork/feat', { checkout: 'own', originUrl: origin, remoteUrl: fork }), false);
  assert.equal(startRefAttestsOwn('refs/heads/feat', {
    checkout: 'own', originUrl: origin, upstreamRemoteUrl: fork,
  }), true);
  assert.equal(startRefAttestsOwn('refs/heads/feat', {
    checkout: 'own', upstreamMerge: 'refs/pull/3/head', originUrl: origin, upstreamRemoteUrl: origin,
  }), false);
  assert.equal(startRefAttestsOwn('refs/heads/feat', { upstreamMerge: 'refs/pull/3/head' }), false);
  assert.equal(startRefAttestsOwn('refs/heads/feat', { upstreamRef: 'origin/pr/3' }), false);
  assert.equal(startRefAttestsOwn('refs/heads/main', {
    originUrl: origin, upstreamRemoteUrl: same,
    upstreamMerge: 'refs/heads/main', upstreamRef: 'origin/main', currentBranch: 'main',
  }), true);
  assert.equal(startRefAttestsOwn('refs/heads/main', {
    upstreamMerge: 'refs/heads/main', upstreamRef: 'origin/main', currentBranch: 'main',
  }), false);
  assert.equal(startRefAttestsOwn('refs/remotes/origin/feat', { originUrl: origin, checkout: 'pr' }), false);
});

test('a raw commit or a pull ref is not marked own, and a same-repo branch that shares its commit still is', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const commit = (cwd, msg) => git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-start-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  const seed = path.join(dir, 'seed');
  await run('git', ['init', '-q', '-b', 'main', seed], { env });
  await commit(seed, 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  const mainOid = (await git(project, 'rev-parse', 'HEAD')).stdout.trim();
  await git(project, 'update-ref', 'refs/pull/4/head', mainOid);
  await git(project, 'update-ref', 'refs/remotes/origin/pr/4', mainOid);

  const off = path.join(project, '.worktrees', 'off-main');
  await git(project, 'worktree', 'add', '-q', '-b', 'off-main', off, 'main');
  const branchOff = await markOwnCheckout({ worktreePath: off, branch: 'off-main', repoPath: project, startPoint: 'main' }, { execFile: exec });
  assert.equal(branchOff.marked, true);
  assert.equal((await git(off, 'config', '--local', '--get', 'branch.off-main.termagCheckout')).stdout.trim(), 'own');

  await git(project, 'checkout', '-q', '--detach');
  await commit(project, 'pr only');
  const raw = (await git(project, 'rev-parse', 'HEAD')).stdout.trim();
  await git(project, 'update-ref', 'refs/pull/9/head', raw);
  await git(project, 'checkout', '-q', 'main');

  const fromOid = path.join(project, '.worktrees', 'from-oid');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-oid', fromOid, raw);
  const oidMarked = await markOwnCheckout({ worktreePath: fromOid, branch: 'from-oid', repoPath: project, startPoint: raw }, { execFile: exec });
  assert.deepEqual(oidMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromOid, 'config', '--local', '--get', 'branch.from-oid.termagCheckout'));
  await assert.rejects(git(fromOid, 'config', '--local', '--get', 'branch.from-oid.remote'));
  await assert.rejects(git(fromOid, 'config', '--local', '--get', 'branch.from-oid.merge'));

  const fromPull = path.join(project, '.worktrees', 'from-pull');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-pull', fromPull, 'refs/pull/9/head');
  const pullMarked = await markOwnCheckout({ worktreePath: fromPull, branch: 'from-pull', repoPath: project, startPoint: 'refs/pull/9/head' }, { execFile: exec });
  assert.deepEqual(pullMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromPull, 'config', '--local', '--get', 'branch.from-pull.termagCheckout'));
  await assert.rejects(git(fromPull, 'config', '--local', '--get', 'branch.from-pull.merge'));

  const fromPr = path.join(project, '.worktrees', 'from-pr');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-pr', fromPr, 'origin/pr/4');
  const prMarked = await markOwnCheckout({ worktreePath: fromPr, branch: 'from-pr', repoPath: project, startPoint: 'origin/pr/4' }, { execFile: exec });
  assert.deepEqual(prMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromPr, 'config', '--local', '--get', 'branch.from-pr.termagCheckout'));

  const fromOrigin = path.join(project, '.worktrees', 'from-origin');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-origin', fromOrigin, 'origin/main');
  const originMarked = await markOwnCheckout({ worktreePath: fromOrigin, branch: 'from-origin', repoPath: project, startPoint: 'origin/main' }, { execFile: exec });
  assert.equal(originMarked.marked, true);
  assert.equal((await git(fromOrigin, 'config', '--local', '--get', 'branch.from-origin.termagCheckout')).stdout.trim(), 'own');
  // git already tracks origin/main. The marker must not replace that with a made-up branch.
  assert.equal((await git(fromOrigin, 'config', '--local', '--get', 'branch.from-origin.merge')).stdout.trim(), 'refs/heads/main');

  await git(project, 'tag', 'v1', 'main');
  const fromTag = path.join(project, '.worktrees', 'from-tag');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-tag', fromTag, 'v1');
  const tagMarked = await markOwnCheckout({ worktreePath: fromTag, branch: 'from-tag', repoPath: project, startPoint: 'v1' }, { execFile: exec });
  assert.deepEqual(tagMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromTag, 'config', '--local', '--get', 'branch.from-tag.termagCheckout'));

  await git(project, 'checkout', '-q', '--detach', 'main');
  const fromDetach = path.join(project, '.worktrees', 'from-detach');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-detach', fromDetach, 'HEAD');
  const detachMarked = await markOwnCheckout({ worktreePath: fromDetach, branch: 'from-detach', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(detachMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromDetach, 'config', '--local', '--get', 'branch.from-detach.termagCheckout'));
  await git(project, 'checkout', '-q', 'main');
  // Detached branch-off must not label main, which also tracks origin/main, as a pull request.
  await assert.rejects(git(project, 'config', '--local', '--get', 'branch.main.termagCheckout'));

  const other = path.join(dir, 'other.git');
  await run('git', ['init', '-q', '--bare', '-b', 'main', other], { env });
  const otherSeed = path.join(dir, 'other-seed');
  await run('git', ['init', '-q', '-b', 'main', otherSeed], { env });
  await commit(otherSeed, 'fork');
  await git(otherSeed, 'remote', 'add', 'origin', other);
  await git(otherSeed, 'push', '-q', 'origin', 'main');
  await git(project, 'remote', 'add', 'fork', other);
  await git(project, 'fetch', '-q', 'fork');
  const fromFork = path.join(project, '.worktrees', 'from-fork');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-fork', fromFork, 'fork/main');
  const forkMarked = await markOwnCheckout({ worktreePath: fromFork, branch: 'from-fork', repoPath: project, startPoint: 'fork/main' }, { execFile: exec });
  assert.deepEqual(forkMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromFork, 'config', '--local', '--get', 'branch.from-fork.termagCheckout'));
  // git tracks the fork branch it started from. That is not an invented origin upstream.
  assert.equal((await git(fromFork, 'config', '--local', '--get', 'branch.from-fork.remote')).stdout.trim(), 'fork');
  assert.equal((await git(fromFork, 'config', '--local', '--get', 'branch.from-fork.merge')).stdout.trim(), 'refs/heads/main');
});

test('branching off a pull-request local branch does not mark the new branch own', async () => {
  const { checkoutOwnTree, readCheckoutFacts } = require('./chat-runner');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-pr-branch-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  const seed = path.join(dir, 'seed');
  await run('git', ['init', '-q', '-b', 'main', seed], { env });
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  await git(project, 'branch', 'feat');
  await git(project, 'config', '--local', 'branch.feat.termagCheckout', 'pr');
  await git(project, 'config', '--local', 'branch.feat.remote', 'origin');
  await git(project, 'config', '--local', 'branch.feat.merge', 'refs/heads/feat');
  const fromPr = path.join(project, '.worktrees', 'from-pr-branch');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-pr-branch', fromPr, 'feat');
  const prMarked = await markOwnCheckout({ worktreePath: fromPr, branch: 'from-pr-branch', repoPath: project, startPoint: 'feat' }, { execFile: exec });
  assert.deepEqual(prMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromPr, 'config', '--local', '--get', 'branch.from-pr-branch.termagCheckout'));
  await assert.rejects(git(fromPr, 'config', '--local', '--get', 'branch.from-pr-branch.remote'));
  await assert.rejects(git(fromPr, 'config', '--local', '--get', 'branch.from-pr-branch.merge'));
  assert.equal((await git(project, 'config', '--local', '--get', 'branch.feat.termagCheckout')).stdout.trim(), 'pr');
  const facts = await readCheckoutFacts(fromPr, run);
  assert.equal(facts.checkout, null);
  assert.equal(checkoutOwnTree(facts), false);

  await git(project, 'checkout', '-q', 'feat');
  const fromHead = path.join(project, '.worktrees', 'from-pr-head');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-pr-head', fromHead, 'HEAD');
  const headMarked = await markOwnCheckout({ worktreePath: fromHead, branch: 'from-pr-head', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.deepEqual(headMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromHead, 'config', '--local', '--get', 'branch.from-pr-head.termagCheckout'));
  await git(project, 'checkout', '-q', 'main');

  await git(project, 'branch', 'forked');
  await git(project, 'config', '--local', 'branch.forked.termagCheckout', 'fork');
  const fromFork = path.join(project, '.worktrees', 'from-fork-branch');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-fork-branch', fromFork, 'forked');
  const forkMarked = await markOwnCheckout({ worktreePath: fromFork, branch: 'from-fork-branch', repoPath: project, startPoint: 'forked' }, { execFile: exec });
  assert.deepEqual(forkMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromFork, 'config', '--local', '--get', 'branch.from-fork-branch.termagCheckout'));

  await git(project, 'branch', 'tracks-pull');
  await git(project, 'config', '--local', 'branch.tracks-pull.remote', 'origin');
  await git(project, 'config', '--local', 'branch.tracks-pull.merge', 'refs/pull/3/head');
  const fromPull = path.join(project, '.worktrees', 'from-tracks-pull');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-tracks-pull', fromPull, 'tracks-pull');
  const pullMarked = await markOwnCheckout({ worktreePath: fromPull, branch: 'from-tracks-pull', repoPath: project, startPoint: 'tracks-pull' }, { execFile: exec });
  assert.deepEqual(pullMarked, { marked: false, reason: 'start' });
  await assert.rejects(git(fromPull, 'config', '--local', '--get', 'branch.from-tracks-pull.termagCheckout'));
  await assert.rejects(git(fromPull, 'config', '--local', '--get', 'branch.from-tracks-pull.merge'));

  const mainOid = (await git(project, 'rev-parse', 'main')).stdout.trim();
  await git(project, 'update-ref', 'refs/pull/4/head', mainOid);
  await git(project, 'update-ref', 'refs/remotes/origin/pr/4', mainOid);
  const off = path.join(project, '.worktrees', 'off-main');
  await git(project, 'worktree', 'add', '-q', '-b', 'off-main', off, 'main');
  const branchOff = await markOwnCheckout({ worktreePath: off, branch: 'off-main', repoPath: project, startPoint: 'main' }, { execFile: exec });
  assert.equal(branchOff.marked, true);
  assert.equal((await git(off, 'config', '--local', '--get', 'branch.off-main.termagCheckout')).stdout.trim(), 'own');
  const mainFacts = await readCheckoutFacts(off, run);
  assert.equal(checkoutOwnTree(mainFacts), true);

  const fromOrigin = path.join(project, '.worktrees', 'from-origin-feat');
  await git(project, 'update-ref', 'refs/remotes/origin/feat', 'feat');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-origin-feat', fromOrigin, 'origin/feat');
  const originFeat = await markOwnCheckout({ worktreePath: fromOrigin, branch: 'from-origin-feat', repoPath: project, startPoint: 'origin/feat' }, { execFile: exec });
  assert.deepEqual(originFeat, { marked: false, reason: 'start' });
  await assert.rejects(git(fromOrigin, 'config', '--local', '--get', 'branch.from-origin-feat.termagCheckout'));
});

test('a local start is own only when it is already marked own, or it is the main worktree current same-repo branch', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const absent = async (cwd, key) => assert.rejects(git(cwd, 'config', '--local', '--get', key));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-local-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  const forkBare = path.join(dir, 'fork.git');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  await run('git', ['init', '-q', '--bare', '-b', 'main', forkBare], { env });
  const seed = path.join(dir, 'seed');
  await run('git', ['init', '-q', '-b', 'main', seed], { env });
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main', 'main:refs/pull/4/head');
  await run('git', ['clone', '-q', origin, project], { env });
  await git(project, 'remote', 'add', 'contributor', forkBare);

  const add = async (name, start) => {
    const wt = path.join(project, '.worktrees', name);
    await git(project, 'worktree', 'add', '-q', '-b', name, wt, start);
    const marked = await markOwnCheckout({ worktreePath: wt, branch: name, repoPath: project, startPoint: start }, { execFile: exec });
    return { wt, marked };
  };

  await git(project, 'branch', 'no-up');
  const noUp = await add('from-no-up', 'no-up');
  assert.deepEqual(noUp.marked, { marked: false, reason: 'start' });
  await absent(noUp.wt, 'branch.from-no-up.termagCheckout');
  await absent(noUp.wt, 'branch.from-no-up.remote');
  await absent(noUp.wt, 'branch.from-no-up.merge');

  await git(project, 'fetch', '-q', 'origin', 'refs/pull/4/head:fetched-pr');
  const fetched = await add('from-fetched', 'fetched-pr');
  assert.deepEqual(fetched.marked, { marked: false, reason: 'start' });
  await absent(fetched.wt, 'branch.from-fetched.termagCheckout');
  await absent(fetched.wt, 'branch.from-fetched.remote');
  await absent(fetched.wt, 'branch.from-fetched.merge');

  await git(project, 'branch', 'fork-local');
  await git(project, 'config', '--local', 'branch.fork-local.remote', 'contributor');
  await git(project, 'config', '--local', 'branch.fork-local.merge', 'refs/heads/main');
  const forkLocal = await add('from-fork-local', 'fork-local');
  assert.deepEqual(forkLocal.marked, { marked: false, reason: 'start' });
  await absent(forkLocal.wt, 'branch.from-fork-local.termagCheckout');
  await absent(forkLocal.wt, 'branch.from-fork-local.remote');
  await absent(forkLocal.wt, 'branch.from-fork-local.merge');

  await git(project, 'branch', 'tracks-pull');
  await git(project, 'config', '--local', 'branch.tracks-pull.termagCheckout', 'own');
  await git(project, 'config', '--local', 'branch.tracks-pull.remote', 'origin');
  await git(project, 'config', '--local', 'branch.tracks-pull.merge', 'refs/pull/4/head');
  const pullOwn = await add('from-pull-own', 'tracks-pull');
  assert.deepEqual(pullOwn.marked, { marked: false, reason: 'start' });
  await absent(pullOwn.wt, 'branch.from-pull-own.termagCheckout');
  await absent(pullOwn.wt, 'branch.from-pull-own.remote');

  await git(project, 'branch', 'owned');
  await git(project, 'config', '--local', 'branch.owned.termagCheckout', 'own');
  const owned = await add('from-owned', 'owned');
  assert.equal(owned.marked.marked, true);
  assert.equal((await git(owned.wt, 'config', '--local', '--get', 'branch.from-owned.termagCheckout')).stdout.trim(), 'own');
  assert.equal((await git(owned.wt, 'config', '--local', '--get', 'branch.from-owned.remote')).stdout.trim(), 'origin');
  assert.equal((await git(owned.wt, 'config', '--local', '--get', 'branch.from-owned.merge')).stdout.trim(), 'refs/heads/from-owned');

  await git(project, 'branch', 'tracks-origin');
  await git(project, 'config', '--local', 'branch.tracks-origin.remote', 'origin');
  await git(project, 'config', '--local', 'branch.tracks-origin.merge', 'refs/heads/main');
  const tracks = await add('from-tracks-origin', 'tracks-origin');
  assert.deepEqual(tracks.marked, { marked: false, reason: 'start' });
  await absent(tracks.wt, 'branch.from-tracks-origin.termagCheckout');
  await absent(tracks.wt, 'branch.from-tracks-origin.remote');
  await absent(tracks.wt, 'branch.from-tracks-origin.merge');
  // Tracking origin/main under another name is not origin/<that branch>, so it is not backfilled as pr.
  await absent(project, 'branch.tracks-origin.termagCheckout');

  const mainOid = (await git(project, 'rev-parse', 'main')).stdout.trim();
  await git(project, 'update-ref', 'refs/pull/9/head', mainOid);
  await git(project, 'update-ref', 'refs/remotes/origin/pr/9', mainOid);
  const off = await add('off-main', 'main');
  assert.equal(off.marked.marked, true);
  assert.equal((await git(off.wt, 'config', '--local', '--get', 'branch.off-main.termagCheckout')).stdout.trim(), 'own');
  await absent(project, 'branch.main.termagCheckout');

  // Under a box's broker rewrite, main tracking origin's repository through an
  // alias (`gh:`, which names it only once expanded) is still origin's; a fork
  // behind the same alias is not.
  await git(project, 'remote', 'set-url', 'origin', 'https://github.com/example-org/termag.git');
  await git(project, 'config', '--local', 'url.https://broker.example.test/.insteadOf', 'https://github.com/');
  await git(project, 'config', '--local', 'url.https://github.com/.insteadOf', 'gh:');
  await git(project, 'remote', 'add', 'alias', 'gh:example-org/termag.git');
  await git(project, 'config', '--local', 'branch.main.remote', 'alias');
  const aliased = await add('off-main-alias', 'main');
  assert.equal(aliased.marked.marked, true);
  await git(project, 'remote', 'set-url', 'alias', 'gh:colleague/termag.git');
  const forked = await add('off-main-alias-fork', 'main');
  assert.deepEqual(forked.marked, { marked: false, reason: 'start' });
});

test('an unmarked origin/<branch> is backfilled as pr and the new worktree stays unmarked', async () => {
  const { checkoutOwnTree, readCheckoutFacts } = require('./chat-runner');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const absent = async (cwd, key) => assert.rejects(git(cwd, 'config', '--local', '--get', key));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-backfill-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  const seed = path.join(dir, 'seed');
  await run('git', ['init', '-q', '-b', 'main', seed], { env });
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await run('git', ['clone', '-q', origin, project], { env });

  const track = async (name) => {
    await git(project, 'branch', name);
    await git(project, 'config', '--local', `branch.${name}.remote`, 'origin');
    await git(project, 'config', '--local', `branch.${name}.merge`, `refs/heads/${name}`);
  };
  await track('old-pr');
  await track('also-pr');
  await git(project, 'branch', 'owned');
  await git(project, 'config', '--local', 'branch.owned.termagCheckout', 'own');
  await git(project, 'config', '--local', 'branch.owned.remote', 'origin');
  await git(project, 'config', '--local', 'branch.owned.merge', 'refs/heads/owned');

  const fromPr = path.join(project, '.worktrees', 'from-old-pr');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-old-pr', fromPr, 'old-pr');
  const marked = await markOwnCheckout({ worktreePath: fromPr, branch: 'from-old-pr', repoPath: project, startPoint: 'old-pr' }, { execFile: exec });
  assert.deepEqual(marked, { marked: false, reason: 'start' });
  await absent(fromPr, 'branch.from-old-pr.termagCheckout');
  await absent(fromPr, 'branch.from-old-pr.remote');
  await absent(fromPr, 'branch.from-old-pr.merge');
  assert.equal((await git(project, 'config', '--local', '--get', 'branch.old-pr.termagCheckout')).stdout.trim(), 'pr');
  assert.equal((await git(project, 'config', '--local', '--get', 'branch.also-pr.termagCheckout')).stdout.trim(), 'pr');
  assert.equal((await git(project, 'config', '--local', '--get', 'branch.owned.termagCheckout')).stdout.trim(), 'own');
  await absent(project, 'branch.main.termagCheckout');
  const facts = await readCheckoutFacts(fromPr, run);
  assert.equal(facts.checkout, null);
  assert.equal(checkoutOwnTree(facts), false);

  await git(project, 'update-ref', 'refs/remotes/origin/old-pr', 'old-pr');
  const fromOrigin = path.join(project, '.worktrees', 'from-origin-old');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-origin-old', fromOrigin, 'origin/old-pr');
  const originMarked = await markOwnCheckout({ worktreePath: fromOrigin, branch: 'from-origin-old', repoPath: project, startPoint: 'origin/old-pr' }, { execFile: exec });
  assert.deepEqual(originMarked, { marked: false, reason: 'start' });
  await absent(fromOrigin, 'branch.from-origin-old.termagCheckout');
  const originFacts = await readCheckoutFacts(fromOrigin, run);
  assert.equal(checkoutOwnTree(originFacts), false);

  await track('current-topic');
  await git(project, 'checkout', '-q', 'current-topic');
  const fromCurrent = path.join(project, '.worktrees', 'from-current');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-current', fromCurrent, 'HEAD');
  const currentMarked = await markOwnCheckout({ worktreePath: fromCurrent, branch: 'from-current', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
  assert.equal(currentMarked.marked, true);
  assert.equal((await git(fromCurrent, 'config', '--local', '--get', 'branch.from-current.termagCheckout')).stdout.trim(), 'own');
  await absent(project, 'branch.current-topic.termagCheckout');
  const currentFacts = await readCheckoutFacts(fromCurrent, run);
  assert.equal(checkoutOwnTree(currentFacts), true);
  await git(project, 'checkout', '-q', 'main');
  await absent(project, 'branch.main.termagCheckout');
});

test('the backfill leaves a live worktree session\'s own pushed branches alone (observability-7)', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const marker = async (cwd, b) => { try { return (await git(cwd, 'config', '--local', '--get', `branch.${b}.termagCheckout`)).stdout.trim(); } catch { return ''; } };
  const commit = (cwd, msg) => git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-live-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await commit(seed, 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });

    // A legacy same-repo PR branch, made in the main worktree and checked out nowhere: still backfilled.
    await git(project, 'branch', 'legacy-pr');
    await git(project, 'push', '-q', '-u', 'origin', 'legacy-pr');

    // The first worktree session, and what its agent did there (no chat turn read it in between).
    const first = path.join(project, '.worktrees', 'your-goal');
    await git(project, 'worktree', 'add', '-q', '-b', 'your-goal', first, 'HEAD');
    assert.equal((await markOwnCheckout({ worktreePath: first, branch: 'your-goal', repoPath: project, startPoint: 'HEAD' }, { execFile: exec })).marked, true);
    await git(first, 'switch', '-q', '-c', 'ci-speedup', 'origin/main');
    await git(first, 'push', '-q', '-u', 'origin', 'ci-speedup');
    await git(first, 'switch', '-q', '-c', 'dev/ci-exp');
    await git(first, 'push', '-q', '-u', 'origin', 'dev/ci-exp');
    await git(first, 'switch', '-q', 'ci-speedup');
    await commit(first, 'speedup');
    // A worktree termag did not mark, with its branch pushed. Its chat is
    // read-only either way, but the branch still gets the `pr` latch: left
    // unmarked, a later main-worktree checkout would pass the own-tree check
    // on its PR head's upstream shape.
    const other = path.join(project, '.worktrees', 'other');
    await git(project, 'worktree', 'add', '-q', '-b', 'other', other, 'origin/main');
    await git(other, 'push', '-q', '-u', 'origin', 'other');

    // The second worktree session's mark runs the backfill.
    const second = path.join(project, '.worktrees', 'continuing');
    await git(project, 'worktree', 'add', '-q', '-b', 'continuing', second, 'HEAD');
    assert.equal((await markOwnCheckout({ worktreePath: second, branch: 'continuing', repoPath: project, startPoint: 'HEAD' }, { execFile: exec })).marked, true);
    assert.equal(await marker(project, 'ci-speedup'), '', 'checked out in the first worktree, made there');
    assert.equal(await marker(project, 'dev/ci-exp'), '', 'made there off ci-speedup, which it chains to your-goal');
    assert.equal(await marker(project, 'other'), 'pr', 'a live checkout termag did not mark');
    assert.equal(await marker(project, 'legacy-pr'), 'pr');
    assert.equal(await marker(project, 'your-goal'), 'own');

    // And the first session's chat keeps every tool on both branches.
    const { checkoutOwnTree, readCheckoutFacts } = require('./chat-runner');
    assert.equal(checkoutOwnTree(await readCheckoutFacts(first, run)), true);
    await git(first, 'switch', '-q', 'dev/ci-exp');
    assert.equal(checkoutOwnTree(await readCheckoutFacts(first, run)), true);
    // A legacy PR branch switched to in that worktree stays read-only.
    await git(first, 'switch', '-q', 'legacy-pr');
    assert.equal(checkoutOwnTree(await readCheckoutFacts(first, run)), false);
    // The hand-made worktree's branch keeps its `pr` latch: after the
    // worktree is gone, checking it out on the main worktree stays read-only
    // instead of passing the same-repo upstream shape.
    await git(project, 'worktree', 'remove', '--force', other);
    await git(project, 'checkout', '-q', 'other');
    assert.equal(checkoutOwnTree(await readCheckoutFacts(project, run)), false);
    await git(project, 'checkout', '-q', 'main');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing or non-symbolic origin/HEAD does not backfill main or master as pr', async () => {
  const { checkoutOwnTree, readCheckoutFacts } = require('./chat-runner');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const absent = async (cwd, key) => assert.rejects(git(cwd, 'config', '--local', '--get', key));
  const commit = (cwd, msg) => git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg);

  const setup = async (defaultBranch) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `worktree-own-head-${defaultBranch}-`));
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', defaultBranch, origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', defaultBranch, seed], { env });
    await commit(seed, 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', defaultBranch);
    await run('git', ['clone', '-q', origin, project], { env });
    await git(project, 'remote', 'set-head', 'origin', '-d');
    await assert.rejects(git(project, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'));
    return project;
  };

  const project = await setup('main');
  await git(project, 'checkout', '-q', '-b', 'side');
  await git(project, 'branch', 'old-pr');
  await git(project, 'config', '--local', 'branch.old-pr.remote', 'origin');
  await git(project, 'config', '--local', 'branch.old-pr.merge', 'refs/heads/old-pr');
  await git(project, 'branch', 'kept-fork');
  await git(project, 'config', '--local', 'branch.kept-fork.termagCheckout', 'fork');
  await git(project, 'branch', 'tracks-pull');
  await git(project, 'config', '--local', 'branch.tracks-pull.remote', 'origin');
  await git(project, 'config', '--local', 'branch.tracks-pull.merge', 'refs/pull/3/head');

  const fromPr = path.join(project, '.worktrees', 'from-old-pr');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-old-pr', fromPr, 'old-pr');
  const marked = await markOwnCheckout({ worktreePath: fromPr, branch: 'from-old-pr', repoPath: project, startPoint: 'old-pr' }, { execFile: exec });
  assert.deepEqual(marked, { marked: false, reason: 'start' });
  await absent(fromPr, 'branch.from-old-pr.termagCheckout');
  assert.equal(checkoutOwnTree(await readCheckoutFacts(fromPr, run)), false);
  assert.equal((await git(project, 'config', '--local', '--get', 'branch.old-pr.termagCheckout')).stdout.trim(), 'pr');
  await absent(project, 'branch.main.termagCheckout');
  assert.equal((await git(project, 'config', '--local', '--get', 'branch.kept-fork.termagCheckout')).stdout.trim(), 'fork');

  const fromPull = path.join(project, '.worktrees', 'from-pull');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-pull', fromPull, 'tracks-pull');
  const pullMarked = await markOwnCheckout({ worktreePath: fromPull, branch: 'from-pull', repoPath: project, startPoint: 'tracks-pull' }, { execFile: exec });
  assert.deepEqual(pullMarked, { marked: false, reason: 'start' });
  await absent(fromPull, 'branch.from-pull.termagCheckout');
  await absent(project, 'branch.tracks-pull.termagCheckout');
  assert.equal(checkoutOwnTree(await readCheckoutFacts(fromPull, run)), false);

  const fromFork = path.join(project, '.worktrees', 'from-fork');
  await git(project, 'worktree', 'add', '-q', '-b', 'from-fork', fromFork, 'kept-fork');
  const forkMarked = await markOwnCheckout({ worktreePath: fromFork, branch: 'from-fork', repoPath: project, startPoint: 'kept-fork' }, { execFile: exec });
  assert.deepEqual(forkMarked, { marked: false, reason: 'start' });
  await absent(fromFork, 'branch.from-fork.termagCheckout');
  assert.equal((await git(project, 'config', '--local', '--get', 'branch.kept-fork.termagCheckout')).stdout.trim(), 'fork');
  assert.equal(checkoutOwnTree(await readCheckoutFacts(fromFork, run)), false);

  await git(project, 'checkout', '-q', 'main');
  const mainFacts = await readCheckoutFacts(project, run);
  assert.equal(mainFacts.checkout, null);
  assert.equal(mainFacts.branch, 'main');
  assert.equal(checkoutOwnTree(mainFacts), true);

  // A direct ref at refs/remotes/origin/HEAD is not a symref. main still stays unmarked.
  await git(project, 'checkout', '-q', 'side');
  await git(project, 'update-ref', 'refs/remotes/origin/HEAD', 'main');
  await assert.rejects(git(project, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'));
  const again = path.join(project, '.worktrees', 'again');
  await git(project, 'worktree', 'add', '-q', '-b', 'again', again, 'old-pr');
  await markOwnCheckout({ worktreePath: again, branch: 'again', repoPath: project, startPoint: 'old-pr' }, { execFile: exec });
  await absent(project, 'branch.main.termagCheckout');

  const master = await setup('master');
  await assert.rejects(git(master, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'));
  await git(master, 'checkout', '-q', '-b', 'side');
  await git(master, 'branch', 'old-pr');
  await git(master, 'config', '--local', 'branch.old-pr.remote', 'origin');
  await git(master, 'config', '--local', 'branch.old-pr.merge', 'refs/heads/old-pr');
  const fromMasterPr = path.join(master, '.worktrees', 'from-old-pr');
  await git(master, 'worktree', 'add', '-q', '-b', 'from-old-pr', fromMasterPr, 'old-pr');
  const masterMarked = await markOwnCheckout({ worktreePath: fromMasterPr, branch: 'from-old-pr', repoPath: master, startPoint: 'old-pr' }, { execFile: exec });
  assert.deepEqual(masterMarked, { marked: false, reason: 'start' });
  assert.equal((await git(master, 'config', '--local', '--get', 'branch.old-pr.termagCheckout')).stdout.trim(), 'pr');
  await absent(master, 'branch.master.termagCheckout');
  await git(master, 'checkout', '-q', 'master');
  const masterFacts = await readCheckoutFacts(master, run);
  assert.equal(masterFacts.branch, 'master');
  assert.equal(masterFacts.checkout, null);
  assert.equal(checkoutOwnTree(masterFacts), true);
});

test("a person's fresh origin/<default> is own whatever the main worktree is on; no other origin/<name> is", async () => {
  const { checkoutOwnTree, readCheckoutFacts } = require('./chat-runner');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const absent = async (cwd, key) => assert.rejects(git(cwd, 'config', '--local', '--get', key));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-fetched-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  const seed = path.join(dir, 'seed');
  await run('git', ['init', '-q', '-b', 'main', seed], { env });
  await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(seed, 'push', '-q', 'origin', 'main:someone-else');
  await run('git', ['clone', '-q', origin, project], { env });
  await git(project, 'fetch', '-q', 'origin');
  // The project's checkout has moved off the default branch.
  await git(project, 'checkout', '-q', '-b', 'side');

  const add = async (name, start, fetchedDefault) => {
    const tree = path.join(project, '.worktrees', name);
    await git(project, 'worktree', 'add', '-q', '-b', name, tree, start);
    const marked = await markOwnCheckout({ worktreePath: tree, branch: name, repoPath: project, startPoint: start, fetchedDefault }, { execFile: exec });
    return { tree, marked };
  };

  // Without the person's fetch, an origin/main start is not proof while the checkout is elsewhere.
  const plain = await add('plain', 'origin/main', false);
  assert.deepEqual(plain.marked, { marked: false, reason: 'start' });
  await absent(plain.tree, 'branch.plain.termagCheckout');
  assert.equal(checkoutOwnTree(await readCheckoutFacts(plain.tree, run)), false);

  const fresh = await add('fresh', 'origin/main', true);
  assert.equal(fresh.marked.marked, true);
  assert.equal((await git(fresh.tree, 'config', '--local', '--get', 'branch.fresh.termagCheckout')).stdout.trim(), 'own');
  // It keeps the upstream git gave it, origin's main.
  assert.equal((await git(fresh.tree, 'config', '--local', '--get', 'branch.fresh.merge')).stdout.trim(), 'refs/heads/main');
  assert.equal(checkoutOwnTree(await readCheckoutFacts(fresh.tree, run)), true);

  // Another origin branch is shaped like a pull request's head: never own, fetched or not.
  const other = await add('other', 'origin/someone-else', true);
  assert.deepEqual(other.marked, { marked: false, reason: 'start' });
  await absent(other.tree, 'branch.other.termagCheckout');
  assert.equal(checkoutOwnTree(await readCheckoutFacts(other.tree, run)), false);

  // A stale origin/HEAD (a default from clone time) is read again from the remote, not believed.
  await git(project, 'remote', 'set-head', 'origin', 'someone-else');
  const stale = await add('stale', 'origin/someone-else', true);
  assert.deepEqual(stale.marked, { marked: false, reason: 'start' });
  assert.equal((await git(project, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).stdout.trim(), 'origin/main');

  // Read again before the backfill, too: with origin/HEAD stale, the real
  // default's local branch (main, tracking origin/main) is not stamped pr, and
  // a worktree from origin/main is still own.
  await git(project, 'remote', 'set-head', 'origin', 'someone-else');
  const again = await add('again', 'origin/main', true);
  assert.equal(again.marked.marked, true);
  await absent(project, 'branch.main.termagCheckout');
  assert.equal(checkoutOwnTree(await readCheckoutFacts(again.tree, run)), true);

  // A remote that cannot say what its default is attests nothing: no main/master guess.
  await git(project, 'remote', 'set-url', 'origin', path.join(dir, 'gone.git'));
  await git(project, 'remote', 'set-head', 'origin', '-d');
  const unreachable = await add('unreachable', 'origin/main', true);
  assert.deepEqual(unreachable.marked, { marked: false, reason: 'start' });
  await absent(unreachable.tree, 'branch.unreachable.termagCheckout');
});

test('ownBaseCommit is a recorded commit, or a creation commit on origin\'s default branch, never a tip', async () => {
  const { ownBaseCommit } = require('./git-worktree-own');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const commit = (cwd, msg) => git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-base-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    await run('git', ['clone', '-q', origin, project], { env });
    await commit(project, 'init');
    await git(project, 'push', '-q', '-u', 'origin', 'main');
    const mainOid = (await git(project, 'rev-parse', 'main')).stdout.trim();

    // No record: the creation commit, on the trunk, even after the tip moves.
    await git(project, 'branch', 'legacy', 'origin/main');
    await git(project, 'config', '--local', 'branch.legacy.termagCheckout', 'own');
    await git(project, 'switch', '-q', 'legacy');
    await commit(project, 'later work');
    // An empty clone records no origin/HEAD: a branch merely named main is
    // no trunk until the symref says so (Cursor Security, PR 2010).
    assert.equal(await ownBaseCommit(exec, project, 'legacy'), null);
    await git(project, 'remote', 'set-head', 'origin', 'main');
    assert.equal(await ownBaseCommit(exec, project, 'legacy'), mainOid);
    // No record and created off the trunk: no base.
    await git(project, 'branch', 'off-trunk', 'legacy');
    assert.equal(await ownBaseCommit(exec, project, 'off-trunk'), null);
    // No reflog to read: no base.
    await git(project, 'branch', 'no-log', 'main');
    await git(project, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', 'refs/heads/no-log');
    assert.equal(await ownBaseCommit(exec, project, 'no-log'), null);
    // A record is the base when it names a commit here, and no base otherwise.
    const later = (await git(project, 'rev-parse', 'legacy')).stdout.trim();
    await git(project, 'config', '--local', 'branch.off-trunk.termagOwnBase', later);
    assert.equal(await ownBaseCommit(exec, project, 'off-trunk'), later);
    await git(project, 'config', '--local', 'branch.legacy.termagOwnBase', 'not-a-commit');
    assert.equal(await ownBaseCommit(exec, project, 'legacy'), null, 'a bad record does not fall back to the reflog');
    await git(project, 'config', '--local', 'branch.legacy.termagOwnBase', '0'.repeat(40));
    assert.equal(await ownBaseCommit(exec, project, 'legacy'), null);
    await git(project, 'switch', '-q', 'main');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a worktree-scoped fork remote on the start branch keeps the worktree unmarked', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-scoped-remote-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });

    // The main checkout's effective upstream is a fork, for this worktree
    // only. Git resolves @{upstream} through it while --local still says the
    // shared origin / refs/heads entry (Cursor Security, PR 2625).
    await git(project, 'config', 'extensions.worktreeConfig', 'true');
    const fork = path.join(dir, 'fork.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', fork], { env });
    await git(project, 'remote', 'add', 'myfork', fork);
    await git(project, 'update-ref', 'refs/remotes/myfork/main', 'refs/remotes/origin/main');
    await git(project, 'config', '--worktree', 'branch.main.remote', 'myfork');
    assert.equal((await git(project, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')).stdout.trim(), 'myfork/main');
    assert.equal((await git(project, 'config', '--local', '--get', 'branch.main.remote')).stdout.trim(), 'origin');

    const topic = path.join(project, '.worktrees', 'forked-start');
    await git(project, 'worktree', 'add', '-q', '-b', 'forked-start', topic, 'HEAD');
    const marked = await markOwnCheckout({ worktreePath: topic, branch: 'forked-start', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
    assert.deepEqual(marked, { marked: false, reason: 'start' }, 'the effective fork remote is not this repository');
    await assert.rejects(git(topic, 'config', '--local', '--get', 'branch.forked-start.termagCheckout'));
    await assert.rejects(git(topic, 'config', '--local', '--get', 'branch.forked-start.remote'));

    // With the override gone the same start attests, so the refusal above is
    // about the effective remote, not the setup.
    await git(project, 'config', '--worktree', '--unset', 'branch.main.remote');
    const attested = await markOwnCheckout({ worktreePath: topic, branch: 'forked-start', repoPath: project, startPoint: 'HEAD' }, { execFile: exec });
    assert.deepEqual(attested, { marked: true });
    assert.equal((await git(topic, 'config', '--local', '--get', 'branch.forked-start.termagCheckout')).stdout.trim(), 'own');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an own branch whose worktree-scoped upstream is a fork or a pull ref is not trusted', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-scoped-trust-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });

    await git(project, 'config', 'extensions.worktreeConfig', 'true');
    const fork = path.join(dir, 'fork.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', fork], { env });
    await git(project, 'remote', 'add', 'myfork', fork);
    const wt = path.join(project, '.worktrees', 'topic');
    await git(project, 'worktree', 'add', '-q', '-b', 'topic', wt, 'HEAD');
    await git(project, 'config', '--local', 'branch.topic.remote', 'origin');
    await git(project, 'config', '--local', 'branch.topic.merge', 'refs/heads/topic');
    assert.equal(await ownUpstreamTrusted(exec, wt, 'topic'), true, 'a same-repo origin upstream is trusted');

    // A fork selected for this worktree only: the shared origin entry is not
    // the upstream git resolves for this branch.
    await git(wt, 'config', '--worktree', 'branch.topic.remote', 'myfork');
    assert.equal(await ownUpstreamTrusted(exec, wt, 'topic'), false);

    // The worktree supplies the first (and only) merge value: a pull ref.
    await git(wt, 'config', '--worktree', '--unset', 'branch.topic.remote');
    await git(project, 'config', '--local', '--unset', 'branch.topic.merge');
    await git(wt, 'config', '--worktree', 'branch.topic.merge', 'refs/pull/9/head');
    assert.equal((await git(wt, 'config', '--local', '--get', 'branch.topic.remote')).stdout.trim(), 'origin');
    await assert.rejects(git(wt, 'config', '--local', '--get', 'branch.topic.merge'), 'the pull merge is worktree-scoped, invisible to --local');
    assert.equal(await ownUpstreamTrusted(exec, wt, 'topic'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the pr backfill judges the first merge value git resolves, not a later worktree one', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-backfill-merge-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });

    // A local branch of origin with no marker: the backfill stamps it `pr`.
    await git(project, 'branch', 'topic', 'origin/main');
    await git(project, 'config', '--local', 'branch.topic.remote', 'origin');
    await git(project, 'config', '--local', 'branch.topic.merge', 'refs/heads/topic');

    // A worktree appends a pull merge after the shared one. Git resolves
    // @{upstream} from the FIRST value (`refs/heads/topic`); a last-value read
    // sees only the pull ref, skips the stamp, and leaves the main checkout
    // treating this unmarked origin branch as its own tree (Cursor Bugbot,
    // PR 2625).
    await git(project, 'config', 'extensions.worktreeConfig', 'true');
    await git(project, 'config', '--worktree', 'branch.topic.merge', 'refs/pull/9/head');
    await backfillUnmarkedPrBranches(exec, project, { currentBranch: 'main' });
    assert.equal((await git(project, 'config', '--local', '--get', 'branch.topic.termagCheckout')).stdout.trim(), 'pr');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a worktree-scoped own marker over a shared pr mark is not trusted', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-scoped-marker-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });

    // The shared mark says this branch is a pull request's head; a hook sets a
    // worktree-scoped `own` that the chat runner (which reads --local) never
    // sees. The writer must judge the same shared mark the runner does, or it
    // stamps a child `own` off a checkout the runner still refuses (Cursor
    // Bugbot, PR 2625).
    await git(project, 'config', 'extensions.worktreeConfig', 'true');
    await git(project, 'branch', 'topic', 'origin/main');
    await git(project, 'config', '--local', 'branch.topic.termagCheckout', 'pr');
    await git(project, 'config', '--worktree', 'branch.topic.termagCheckout', 'own');
    const topic = path.join(project, '.worktrees', 'child');
    await git(project, 'worktree', 'add', '-q', '-b', 'child', topic, 'origin/main');
    const marked = await markOwnCheckout({ worktreePath: topic, branch: 'child', repoPath: project, startPoint: 'topic' }, { execFile: exec });
    assert.deepEqual(marked, { marked: false, reason: 'start' });
    await assert.rejects(git(topic, 'config', '--local', '--get', 'branch.child.termagCheckout'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an upstream repair does not rewrite shared tracking beside a worktree override', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-scoped-repair-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });
    await git(project, 'config', 'extensions.worktreeConfig', 'true');
    const fork = path.join(dir, 'fork.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', fork], { env });
    await git(project, 'remote', 'add', 'myfork', fork);
    await git(project, 'update-ref', 'refs/remotes/myfork/main', 'refs/remotes/origin/main');

    // A new branch inherits the source's tracking in shared config, and a
    // checkout hook selects a fork remote for this worktree only. The repair
    // must not rewrite the shared pair beside that override: that would pair
    // the fork remote with the new branch name (`myfork/child`) instead of the
    // inherited `myfork/main` (Devin, PR 2625).
    const wt = path.join(project, '.worktrees', 'child');
    await git(project, 'worktree', 'add', '-q', '-b', 'child', wt, 'HEAD');
    await git(project, 'config', '--local', 'branch.child.remote', 'origin');
    await git(project, 'config', '--local', 'branch.child.merge', 'refs/heads/main');
    await git(wt, 'config', '--worktree', 'branch.child.remote', 'myfork');
    const marked = await markOwnCheckout({ worktreePath: wt, branch: 'child', repoPath: project, startPoint: 'main' }, { execFile: exec });
    assert.deepEqual(marked, { marked: true });
    assert.equal((await git(project, 'config', '--local', '--get', 'branch.child.merge')).stdout.trim(), 'refs/heads/main', 'shared tracking is left as inherited');
    assert.equal((await git(wt, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')).stdout.trim(), 'myfork/main');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a reused PR branch keeps its origin-only worktree override and gets the missing merge back', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-scoped-origin-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });
    await git(project, 'config', 'extensions.worktreeConfig', 'true');

    // A leftover PR branch at the requested start: its shared pair tracks the
    // pull head, and the checkout hook leaves `branch.topic.remote=origin` in
    // this worktree's config. The latch cleanup unsets the shared pair; the
    // repair must still write the merge so the reused branch has an upstream
    // instead of being marked `own` with nowhere to push (Devin and Cursor,
    // PR 2625).
    await git(project, 'branch', 'topic', 'main');
    await git(project, 'config', '--local', 'branch.topic.termagCheckout', 'pr');
    await git(project, 'config', '--local', 'branch.topic.remote', 'origin');
    await git(project, 'config', '--local', 'branch.topic.merge', 'refs/pull/9/head');
    const wt = path.join(project, '.worktrees', 'topic');
    await git(project, 'worktree', 'add', '-q', wt, 'topic');
    await git(wt, 'config', '--worktree', 'branch.topic.remote', 'origin');
    // The remote-tracking ref the rewritten upstream must resolve to.
    await git(project, 'update-ref', 'refs/remotes/origin/topic', 'refs/remotes/origin/main');

    const marked = await markOwnCheckout({ worktreePath: wt, branch: 'topic', repoPath: project, startPoint: 'main' }, { execFile: exec });
    assert.deepEqual(marked, { marked: true });
    assert.equal((await git(project, 'config', '--local', '--get', 'branch.topic.termagCheckout')).stdout.trim(), 'own');
    assert.equal((await git(project, 'config', '--local', '--get', 'branch.topic.merge')).stdout.trim(), 'refs/heads/topic');
    assert.equal((await git(wt, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')).stdout.trim(), 'origin/topic');
    const { checkoutOwnTree, readCheckoutFacts } = require('./chat-runner');
    assert.equal(checkoutOwnTree(await readCheckoutFacts(wt, run)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a reused PR-shaped branch keeps the no-upstream fallback instead of a pull-shaped merge', async () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });
  const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
  const absent = async (cwd, key) => assert.rejects(git(cwd, 'config', '--local', '--get', key));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-own-scoped-pr-name-'));
  try {
    const origin = path.join(dir, 'origin.git');
    const project = path.join(dir, 'project');
    await run('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    const seed = path.join(dir, 'seed');
    await run('git', ['init', '-q', '-b', 'main', seed], { env });
    await git(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');
    await run('git', ['clone', '-q', origin, project], { env });
    await git(project, 'config', 'extensions.worktreeConfig', 'true');

    // Same reused-branch shape as above, but the branch name is pull-shaped.
    // Writing refs/heads/pr/42 as its merge would make upstreamIsPull refuse
    // an otherwise writable own branch, so the repair must leave it on the
    // no-upstream fallback (Devin, PR 2625).
    await git(project, 'branch', 'pr/42', 'main');
    await git(project, 'config', '--local', 'branch.pr/42.termagCheckout', 'pr');
    await git(project, 'config', '--local', 'branch.pr/42.remote', 'origin');
    await git(project, 'config', '--local', 'branch.pr/42.merge', 'refs/pull/42/head');
    const wt = path.join(project, '.worktrees', 'pr42');
    await git(project, 'worktree', 'add', '-q', wt, 'pr/42');
    await git(wt, 'config', '--worktree', 'branch.pr/42.remote', 'origin');
    await git(project, 'update-ref', 'refs/remotes/origin/pr/42', 'refs/remotes/origin/main');

    const marked = await markOwnCheckout({ worktreePath: wt, branch: 'pr/42', repoPath: project, startPoint: 'main' }, { execFile: exec });
    assert.deepEqual(marked, { marked: true });
    assert.equal((await git(project, 'config', '--local', '--get', 'branch.pr/42.termagCheckout')).stdout.trim(), 'own');
    await absent(project, 'branch.pr/42.merge');
    await absent(project, 'branch.pr/42.remote');
    await assert.rejects(git(wt, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'));
    const { checkoutOwnTree, readCheckoutFacts } = require('./chat-runner');
    assert.equal(checkoutOwnTree(await readCheckoutFacts(wt, run)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
