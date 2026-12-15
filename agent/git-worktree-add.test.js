'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ADD_TIMEOUT_MS, addWorktree, classifyWorktreeAddError, clearPendingFinalize, execFileGroup, firstGitLine, resumePendingAdd } = require('./git-worktree-add');

const execFileAsync = promisify(execFile);
const ID = ['-c', 'user.email=t@example.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
const git = (cwd, args) => execFileAsync('git', ['-C', cwd, ...ID, ...args]).then(r => r.stdout.trim());

/** A repository with one commit, under a fresh temp root. */
async function repo(t, { commit = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-worktree-add-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'proj');
  await execFileAsync('git', ['init', '-q', '-b', 'main', dir]);
  if (commit) await git(dir, ['commit', '-q', '--allow-empty', '-m', 'first']);
  return { root, dir, wt: (name) => path.join(dir, '.worktrees', name) };
}

const add = (opts) => addWorktree(opts, { execFile: execFileAsync });
const branchOf = (dir) => git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
/** The record a killed add leaves in the linked worktree's git admin dir. */
const pendingFile = (wtPath) => {
  const gitDir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(wtPath, '.git'), 'utf8'))[1].trim();
  return path.join(path.resolve(wtPath, gitDir), 'termag-pending-finalize');
};

test('a plain add goes through with nothing to recover', async (t) => {
  const { dir, wt } = await repo(t);
  assert.deepEqual(await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { recovered: [] });
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a registered worktree whose directory was deleted is cleared, and the add retried', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['worktree', 'add', '-q', '-b', 'old', wt('a'), 'HEAD']);
  fs.rmSync(wt('a'), { recursive: true, force: true });
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  // git made me/a before refusing the path, so the retry meets it and reuses it.
  assert.deepEqual(got.recovered, ['cleared-stale-worktree', 'reused-leftover-branch']);
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a second add after one that failed on a stale path is not blocked by the branch the first made', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['worktree', 'add', '-q', '-b', 'old', wt('a'), 'HEAD']);
  fs.rmSync(wt('a'), { recursive: true, force: true });
  // What a box did before this: a bare add, which fails and leaves me/a behind.
  await assert.rejects(git(dir, ['worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']));
  assert.ok(await git(dir, ['rev-parse', '--verify', 'refs/heads/me/a']));
  await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a leftover branch held by a deleted worktree at the requested path is cleared, fast-forwarded and reused', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
  fs.rmSync(wt('a'), { recursive: true, force: true });
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'second']);
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['cleared-stale-worktree', 'reused-leftover-branch']);
  assert.equal(await branchOf(wt('a')), 'me/a');
  assert.equal(await git(wt('a'), ['rev-parse', 'HEAD']), await git(dir, ['rev-parse', 'main']));
});

test('a worktree moved with plain mv keeps its registration and the add reports branch-checked-out', async (t) => {
  const { root, dir, wt } = await repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['commit', '-q', '-m', 'a']);
  await git(dir, ['worktree', 'add', '-q', '-b', 'me/a', wt('moved'), 'HEAD']);
  // A staged change makes the index something to lose.
  fs.writeFileSync(path.join(wt('moved'), 'a.txt'), 'staged\n');
  await git(wt('moved'), ['add', 'a.txt']);
  const movedTo = path.join(root, 'moved-elsewhere');
  fs.renameSync(wt('moved'), movedTo);
  const tip = await git(dir, ['rev-parse', 'refs/heads/me/a']);
  // git cannot tell this moved registration from one whose directory was
  // deleted: both still have their admin dir and a `gitdir` naming the old
  // path. Clearing it would cut the moved checkout off its index, so the add
  // reports the holder instead of removing it (PR 2625).
  const err = await add({ projectDir: dir, worktreePath: wt('new'), branch: 'me/a', ref: 'HEAD' }).catch(e => e);
  assert.equal(err.errorCode, 'branch-checked-out');
  assert.ok(err.message.includes(wt('moved')), err.message);
  assert.equal(fs.existsSync(wt('new')), false, 'nothing was added at the requested path');
  // The registration, the branch and the moved checkout's staged index survive.
  assert.match(await git(dir, ['worktree', 'list', '--porcelain']), /\.worktrees\/moved/);
  assert.equal(await git(dir, ['rev-parse', 'refs/heads/me/a']), tip, 'the branch is not moved');
  assert.equal(await git(movedTo, ['status', '--porcelain']), 'M  a.txt');
});

test('a leftover branch with no worktree and no commits of its own is reused', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['branch', 'me/a']);
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a leftover branch with work the start lacks is never deleted', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['worktree', 'add', '-q', '-b', 'me/a', wt('old'), 'HEAD']);
  await git(wt('old'), ['commit', '-q', '--allow-empty', '-m', 'work']);
  const tip = await git(dir, ['rev-parse', 'me/a']);
  await git(dir, ['worktree', 'remove', wt('old')]);
  const err = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }).catch(e => e);
  assert.equal(err.errorCode, 'branch-diverged');
  assert.match(err.message, /me\/a already exists with commits/);
  assert.equal(await git(dir, ['rev-parse', 'me/a']), tip);
  assert.equal(fs.existsSync(wt('a')), false);
});

test('reusing a leftover branch clears the soft stamps and leaves the foreign latch to markOwnCheckout', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'second']);
  // Behind the start, so recovery fast-forwards it onto the start.
  await git(dir, ['branch', 'feat', 'HEAD~1']);
  for (const [key, value] of [
    ['termagCheckout', 'pr'], ['termagPrSource', 'backfill'], ['termagUnattended', 'true'],
    ['termagOwnBase', 'deadbeef'], ['remote', 'origin'], ['merge', 'refs/pull/1/head'], ['description', 'keep me'],
  ]) await git(dir, ['config', `branch.feat.${key}`, value]);
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  // The stamps that describe the old tip go, except the unattended cap: a
  // descendant may inherit it through this branch name alone, so a reused branch
  // keeps it (Cursor Security, PR 2625).
  assert.equal(await git(dir, ['config', '--get', 'branch.feat.termagUnattended']), 'true', 'branch.feat.termagUnattended is kept');
  for (const key of ['termagOwnBase']) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]).catch(() => null), null, `branch.feat.${key} is cleared`);
  }
  // ...but the pr/fork latch stays until markOwnCheckout attests this start and
  // replaces it; dropping it here could leave a foreign checkout with no proof.
  for (const [key, value] of [['termagCheckout', 'pr'], ['termagPrSource', 'backfill'], ['remote', 'origin'], ['merge', 'refs/pull/1/head']]) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]), value, `branch.feat.${key} is kept`);
  }
  assert.equal(await git(dir, ['config', '--get', 'branch.feat.description']), 'keep me');
});

test('a locally tracking leftover branch has its local upstream cleared, not kept as a fork', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['branch', '--track', 'feature', 'main']);
  assert.equal(await git(dir, ['config', '--get', 'branch.feature.remote']), '.', 'git records a local upstream as .');
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'feature', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  // `.` is not a foreign source; keeping it made a Full access chat read-only.
  for (const key of ['remote', 'merge']) {
    assert.equal(await git(dir, ['config', '--get', `branch.feature.${key}`]).catch(() => null), null, `branch.feature.${key} is cleared`);
  }
});

test('a locally tracking pull-shaped branch name is a local branch, not a pull latch', async (t) => {
  const { dir, wt } = await repo(t);
  // `pr/42` here is another local branch (remote `.`), not a fetched pull
  // head: resetBranchMetadata must clear the tracking, or the recovered chat
  // is confined as if it were a pull-request checkout (Devin, PR 2625).
  await git(dir, ['branch', 'pr/42', 'main']);
  await git(dir, ['branch', '--track', 'topic', 'pr/42']);
  assert.equal(await git(dir, ['config', '--get', 'branch.topic.remote']), '.');
  assert.equal(await git(dir, ['config', '--get', 'branch.topic.merge']), 'refs/heads/pr/42');
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'topic', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  for (const key of ['remote', 'merge']) {
    assert.equal(await git(dir, ['config', '--get', `branch.topic.${key}`]).catch(() => null), null, `branch.topic.${key} is cleared`);
  }
});

test('a leftover branch tracking a fetched pull head under refs/heads keeps its upstream for markOwnCheckout', async (t) => {
  const { dir, wt } = await repo(t);
  // git records these merge refs for a branch tracking origin/pr/<n> or
  // origin/pull/<n>/head. They are foreign evidence, so resetBranchMetadata
  // must not unset them before markOwnCheckout can attest the start
  // (Cursor Security, PR 2625).
  for (const [name, merge] of [['pr-shaped', 'refs/heads/pr/42'], ['pull-shaped', 'refs/heads/pull/42/head']]) {
    await git(dir, ['branch', name]);
    await git(dir, ['config', `branch.${name}.remote`, 'origin']);
    await git(dir, ['config', `branch.${name}.merge`, merge]);
    const got = await add({ projectDir: dir, worktreePath: wt(name), branch: name, ref: 'HEAD' });
    assert.deepEqual(got.recovered, ['reused-leftover-branch']);
    assert.equal(await git(dir, ['config', '--get', `branch.${name}.remote`]).catch(() => null), 'origin', `${merge}: the remote is kept`);
    assert.equal(await git(dir, ['config', '--get', `branch.${name}.merge`]).catch(() => null), merge, `${merge}: the pull-shaped merge is kept`);
  }
});

test('a pr/fork latch survives when the reused branch is not moved off its own tip', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['branch', 'feat']);
  // The start is the branch itself, so the tree stays on the PR/fork commit.
  for (const [key, value] of [
    ['termagCheckout', 'pr'], ['termagPrSource', 'backfill'], ['termagUnattended', 'true'],
    ['termagOwnBase', 'deadbeef'], ['remote', 'origin'], ['merge', 'refs/pull/1/head'], ['description', 'keep me'],
  ]) await git(dir, ['config', `branch.feat.${key}`, value]);
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'feat' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  // The latches markOwnCheckout and foreignSourceRefusal rely on are kept...
  for (const [key, value] of [['termagCheckout', 'pr'], ['termagPrSource', 'backfill'], ['remote', 'origin'], ['merge', 'refs/pull/1/head']]) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]), value, `branch.feat.${key} is kept`);
  }
  // ...and the stamps that would only make markOwnCheckout judge wrongly are not,
  // except the unattended cap a descendant may still inherit.
  assert.equal(await git(dir, ['config', '--get', 'branch.feat.termagUnattended']), 'true', 'branch.feat.termagUnattended is kept');
  for (const key of ['termagOwnBase']) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]).catch(() => null), null, `branch.feat.${key} is cleared`);
  }
  assert.equal(await git(dir, ['config', '--get', 'branch.feat.description']), 'keep me');

  // A fork remote (not origin) is the other upstream latch.
  await git(dir, ['branch', 'forked']);
  await git(dir, ['config', 'branch.forked.remote', 'upstream']);
  await git(dir, ['config', 'branch.forked.merge', 'refs/heads/forked']);
  await add({ projectDir: dir, worktreePath: wt('b'), branch: 'forked', ref: 'forked' });
  assert.equal(await git(dir, ['config', '--get', 'branch.forked.remote']), 'upstream');
  assert.equal(await git(dir, ['config', '--get', 'branch.forked.merge']), 'refs/heads/forked');
});

test('a failed attach does not erase a reused branch\'s marks or upstream', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['branch', 'feat']);
  const settings = [
    ['termagCheckout', 'pr'], ['termagPrSource', 'backfill'], ['termagUnattended', 'true'],
    ['termagOwnBase', 'deadbeef'], ['remote', 'origin'], ['merge', 'refs/heads/feat'],
  ];
  for (const [key, value] of settings) await git(dir, ['config', `branch.feat.${key}`, value]);
  // The destination is occupied, so the retry that attaches the reused branch fails.
  fs.mkdirSync(wt('a'), { recursive: true });
  fs.writeFileSync(path.join(wt('a'), 'keep.txt'), 'mine');
  const err = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }).catch(e => e);
  assert.equal(err.errorCode, 'path-exists');
  // Nothing was created, so nothing may have been forgotten: the branch can be tried again.
  for (const [key, value] of settings) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]).catch(() => null), value, `branch.feat.${key} survives`);
  }
  assert.equal(fs.readFileSync(path.join(wt('a'), 'keep.txt'), 'utf8'), 'mine');
});

test('recovering a leftover branch keeps its reflog and branch config', async (t) => {
  const { dir, wt } = await repo(t);
  // A branch reset back to the start: its old tip survives only in the reflog.
  await git(dir, ['checkout', '-q', '-b', 'feat']);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'abandoned']);
  const abandoned = await git(dir, ['rev-parse', 'HEAD']);
  await git(dir, ['reset', '-q', '--hard', 'main']);
  await git(dir, ['checkout', '-q', 'main']);
  await git(dir, ['config', 'branch.feat.description', 'keep me']);
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' });
  // Reused, not deleted and re-made: `branch -D` would drop both the reflog and the config.
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  const reflog = await git(dir, ['reflog', 'show', '--format=%H %gs', 'refs/heads/feat']);
  assert.match(reflog, /reset: moving to main/);
  assert.ok(reflog.includes(abandoned), `the abandoned commit stays in the reflog:\n${reflog}`);
  assert.equal(await git(dir, ['config', '--get', 'branch.feat.description']), 'keep me');
});

for (const [label, ref] of [['short', 'prototype'], ['fully qualified', 'refs/heads/prototype']]) {
  test(`a branch-off whose base is the destination branch (${label} ref) keeps it`, async (t) => {
    const { dir, wt } = await repo(t);
    await git(dir, ['branch', 'prototype']);
    const tip = await git(dir, ['rev-parse', 'refs/heads/prototype']);
    const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'prototype', ref });
    assert.deepEqual(got.recovered, ['reused-leftover-branch']);
    assert.equal(await git(dir, ['rev-parse', 'refs/heads/prototype']), tip, 'the base itself is not deleted');
    assert.equal(await branchOf(wt('a')), 'prototype');
  });
}

test('recovery leaves an unrelated worktree moved without repair repairable', async (t) => {
  const { root, dir, wt } = await repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['commit', '-q', '-m', 'a']);
  await git(dir, ['worktree', 'add', '-q', '-b', 'moved', wt('moved'), 'HEAD']);
  // A staged change and a different working file: the index must survive.
  fs.writeFileSync(path.join(wt('moved'), 'a.txt'), 'staged\n');
  await git(wt('moved'), ['add', 'a.txt']);
  fs.writeFileSync(path.join(wt('moved'), 'a.txt'), 'worktree\n');
  const movedTo = path.join(root, 'moved-elsewhere');
  fs.renameSync(wt('moved'), movedTo);
  await git(dir, ['branch', 'me/a']);
  const got = await add({ projectDir: dir, worktreePath: wt('new'), branch: 'me/a', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  // Its registration and index are untouched, so `git worktree repair` can still reconnect it.
  assert.match(await git(dir, ['worktree', 'list', '--porcelain']), /\.worktrees\/moved/);
  assert.equal(await git(movedTo, ['status', '--porcelain']), 'MM a.txt');
});

test('a leftover branch advanced by another writer during recovery is not overwritten', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'second']);
  await git(dir, ['branch', 'feat', 'HEAD~1']); // contained in the start, not equal to it
  const tip = await git(dir, ['rev-parse', 'feat']);
  // The concurrent writer's commit: a child of tip, not contained in the start.
  const tree = await git(dir, ['rev-parse', `${tip}^{tree}`]);
  const concurrent = await git(dir, ['commit-tree', tree, '-p', tip, '-m', 'concurrent']);
  let raced = false;
  const execFile = async (cmd, args, opts) => {
    if (!raced && args.includes('merge-base') && args.includes('--is-ancestor')) {
      raced = true;
      await execFileAsync('git', ['-C', dir, ...ID, 'update-ref', 'refs/heads/feat', concurrent]);
    }
    return execFileAsync(cmd, args, opts);
  };
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'branch-changed');
  assert.equal(await git(dir, ['rev-parse', 'refs/heads/feat']), concurrent, 'the concurrent commit is kept');
  assert.equal(fs.existsSync(wt('a')), false);
});

/** An execFile whose first `worktree add -b` fails as a killed checkout that left `leave` behind. */
function killedAddOnce(leave) {
  let killed = false;
  return async (cmd, args, opts) => {
    const isAdd = args.includes('worktree') && args.includes('add') && args.includes('-b');
    if (isAdd && !killed) {
      killed = true;
      await leave();
      throw Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM', stderr: '' });
    }
    return execFileAsync(cmd, args, opts);
  };
}

test('a killed add leaves no stuck path: its partial checkout is cleared, and a later add succeeds', async (t) => {
  const { dir, wt } = await repo(t);
  const execFile = killedAddOnce(async () => {
    // What a checkout killed mid-way leaves: the branch (git makes it first)
    // and a non-empty, unregistered directory of files from ref. No `.git` file.
    await execFileAsync('git', ['-C', dir, ...ID, 'branch', 'me/a', 'HEAD']);
    fs.mkdirSync(wt('a'), { recursive: true });
    fs.writeFileSync(path.join(wt('a'), 'partial.txt'), 'half');
  });
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  assert.equal(fs.existsSync(path.join(wt('a'), 'partial.txt')), false, 'the partial checkout is cleared');
  // The add is not retried within the call (it would outlast the caller); the next one starts clean.
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a real timed-out add kills its checkout child, leaving no unregistered directory', async (t) => {
  const { dir, wt } = await repo(t);
  // git populates the new worktree with a child of its own (`git reset --hard`
  // here). 30,000 tiny files make that child take long enough that a 50 ms
  // timeout reliably fires while it is still writing; 6,000 was too fast on
  // this box, where the child finished before the timeout handler's cleanup.
  for (let d = 0; d < 20; d++) fs.mkdirSync(path.join(dir, `d${d}`), { recursive: true });
  for (let i = 0; i < 30_000; i++) fs.writeFileSync(path.join(dir, `d${i % 20}`, `f${i}.txt`), 'x');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'many files']);
  const err = await addWorktree(
    { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD', timeoutMs: 50 },
    { execFile: execFileAsync, execFileGroup },
  ).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  // The orphan checkout child wrote after the direct git process was signalled.
  // Give it time to show it survived: on the unfixed code it repopulates the
  // directory the timeout handler just removed, with no `.git` file and no
  // registration, and every later add there is stuck on path-exists.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const listed = (await git(dir, ['worktree', 'list', '--porcelain'])).split('\n');
  const registered = listed.some((line) => line === `worktree ${wt('a')}`);
  const left = fs.existsSync(wt('a'));
  assert.ok(!left || registered, 'a timed-out add left an unregistered directory at the path');
  // If nothing was left, the path is free: the next add goes through rather
  // than path-exists. (A rare run that git had already registered is a checkout
  // the caller's own resume/adopt flow handles, not an addWorktree call.)
  if (!left) {
    await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
    assert.equal(await branchOf(wt('a')), 'me/a');
  }
});

test('a timed-out group that leaves on SIGTERM is waited for, not SIGKILLed mid-cleanup', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-worktree-add-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'cleaned');
  // A late kill lands while the checkout child is still cleaning up. git removes
  // the admin dir before the files, so a SIGKILL before the SIGTERM handler runs
  // leaves a tree whose `.git` names a missing gitdir (PR 2625).
  // The handler takes 300 ms; the grace is 2 s, so the group leaves well before
  // it and the marker proves the cleanup was allowed to finish.
  //
  // The timeout must outlast Node's cold start: a SIGTERM sent before
  // `process.on('SIGTERM', ...)` has run hits the default handler and kills the
  // child with no cleanup. 40 ms raced CI (Cursor Bugbot, PR 2625), so give the
  // child a boot budget far larger than any real startup.
  const BOOT_MS = 1500;
  const script = `process.on('SIGTERM', () => setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(marker)}, 'done'); process.exit(0); }, 300)); setInterval(() => {}, 1000);`;
  const err = await execFileGroup(process.execPath, ['-e', script], { timeout: BOOT_MS, killGraceMs: 2000 }).catch(e => e);
  assert.equal(err.killed, true);
  assert.equal(err.signal, 'SIGTERM', 'the group exited on SIGTERM rather than being SIGKILLed early');
  assert.equal(fs.existsSync(marker), true, 'the SIGTERM cleanup ran to completion');
});

test('a group that ignores SIGTERM is still ended at the grace deadline', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-worktree-add-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = 'process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);';
  // As above, the timeout outlasts Node's cold start so the child is actually
  // ignoring SIGTERM when it arrives rather than dying on the default handler.
  const BOOT_MS = 1500;
  const GRACE_MS = 400;
  const started = Date.now();
  const err = await execFileGroup(process.execPath, ['-e', script], { timeout: BOOT_MS, killGraceMs: GRACE_MS }).catch(e => e);
  assert.equal(err.signal, 'SIGKILL');
  assert.ok(
    Date.now() - started >= BOOT_MS + GRACE_MS - 100,
    'SIGKILL comes at the grace deadline, no earlier',
  );
});

test('a killed add that left a tree whose .git names a deleted admin dir is still cleared', async (t) => {
  const { dir, wt } = await repo(t);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'branch', 'me/a', 'HEAD']);
    fs.mkdirSync(wt('a'), { recursive: true });
    fs.writeFileSync(path.join(wt('a'), 'partial.txt'), 'half');
    // git removed the admin dir first, so the `.git` file dangles at a missing
    // gitdir and `path-exists` used to stick forever (PR 2625).
    fs.writeFileSync(path.join(wt('a'), '.git'), `gitdir: ${path.join(dir, '.git', 'worktrees', 'a')}\n`);
  });
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  assert.equal(fs.existsSync(wt('a')), false, 'the dangling partial checkout is cleared');
  await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a plain add keeps the fixed wait; a fetching add uses the budget it is given', async (t) => {
  const { dir, wt } = await repo(t);
  const timeouts = [];
  const execFile = async (cmd, args, opts) => {
    if (args.includes('worktree') && args.includes('add')) timeouts.push(opts && opts.timeout);
    return execFileAsync(cmd, args, opts);
  };
  await addWorktree({ projectDir: dir, worktreePath: wt('plain'), branch: 'me/plain', ref: 'HEAD' }, { execFile });
  assert.deepEqual(timeouts, [ADD_TIMEOUT_MS], 'a plain add keeps the fixed wait');
  // What agent.js passes for a fetch: the 90 s wait less the fetch and finalization.
  await addWorktree({ projectDir: dir, worktreePath: wt('fetch'), branch: 'me/fetch', ref: 'HEAD', timeoutMs: 64_000 }, { execFile });
  assert.deepEqual(timeouts, [ADD_TIMEOUT_MS, 64_000], 'a fetching add gets the caller\'s budget');
});

test('two interrupted checkouts still leave the path usable for a later create', async (t) => {
  const { dir, wt } = await repo(t);
  const leavePartial = async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'branch', 'me/a', 'HEAD']).catch(() => undefined);
    fs.mkdirSync(wt('a'), { recursive: true });
    fs.writeFileSync(path.join(wt('a'), 'partial.txt'), 'half');
  };
  for (let i = 0; i < 2; i++) {
    const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile: killedAddOnce(leavePartial) }).catch(e => e);
    assert.equal(err.errorCode, 'timeout');
    assert.equal(fs.existsSync(path.join(wt('a'), 'partial.txt')), false, `attempt ${i + 1} left nothing`);
  }
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a killed add that git registered is preserved, not force-removed', async (t) => {
  const { dir, wt } = await repo(t);
  // A post-checkout hook can write files and hang; by then git has registered the
  // tree and set HEAD, so the retry finishes that attempt (resumePendingAdd)
  // instead of deleting hook output.
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
    fs.writeFileSync(path.join(wt('a'), 'draft.txt'), 'hook wrote this');
  });
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  assert.equal(fs.readFileSync(path.join(wt('a'), 'draft.txt'), 'utf8'), 'hook wrote this', 'a registered checkout is not removed');
  assert.equal(await branchOf(wt('a')), 'me/a');
});

test('a killed add that git registered records its attempt, which a matching add resumes', async (t) => {
  const { dir, wt } = await repo(t);
  const start = await git(dir, ['rev-parse', 'HEAD']);
  // A complete checkout whose post-checkout hook hung: git registered the tree,
  // its HEAD is the branch, and every tracked file is there.
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
    // A killed add dies holding git's `initializing` lock.
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'lock', '--reason', 'initializing', wt('a')]);
  });
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  assert.equal(await branchOf(wt('a')), 'me/a', 'the completed checkout is preserved');
  // The record is in the linked worktree's admin dir, not in the checkout.
  const gitDir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(wt('a'), '.git'), 'utf8'))[1].trim();
  assert.ok(fs.existsSync(path.join(gitDir, 'termag-pending-finalize')));
  // The same request resumes it, and the stale init lock goes with the resume.
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'complete' });
  assert.equal(fs.existsSync(path.join(gitDir, 'locked')), false, 'the stale initializing lock is cleared');
  assert.equal(start, await git(wt('a'), ['rev-parse', 'HEAD']), 'resuming does not move the tree');
  clearPendingFinalize(wt('a'));
  assert.equal(fs.existsSync(path.join(gitDir, 'termag-pending-finalize')), false);
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), null);
});

test('a start ref that moved is not attested, and a whole tree is preserved', async (t) => {
  const { dir, wt } = await repo(t);
  const oldStart = await git(dir, ['rev-parse', 'HEAD']);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'lock', '--reason', 'initializing', wt('a')]);
  });
  await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  // The retry fetches first, so HEAD may now name a newer commit. Attesting it
  // by name would bless a tree at the old, non-attesting commit.
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'main moves']);
  const newStart = await git(dir, ['rev-parse', 'HEAD']);
  assert.notEqual(oldStart, newStart);
  // A whole checkout may hold hook output or edits: it is preserved and left to
  // ordinary existing-worktree adoption, never attested against the new start.
  assert.equal(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), null);
  assert.ok(fs.existsSync(wt('a')), 'a whole tree is not force-removed');
  assert.equal(await git(wt('a'), ['rev-parse', 'HEAD']), oldStart, 'the tree is not moved to the new start');
  // The record is gone, so the stale init lock must not outlive it.
  assert.equal(fs.existsSync(path.join(path.dirname(pendingFile(wt('a'))), 'locked')), false, 'the initializing lock is cleared');
});

test('a moved start removes a proven partial checkout, which has nothing to keep', async (t) => {
  const { dir, wt } = await repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['commit', '-q', '-m', 'a']);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '--no-checkout', '-b', 'me/a', wt('a'), 'HEAD']);
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'lock', '--reason', 'initializing', wt('a')]);
  });
  await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'main moves']);
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'reuse' });
  assert.equal(fs.existsSync(wt('a')), false);
});

test('a pending record whose start is unreadable now is inconclusive', async (t) => {
  const { dir, wt } = await repo(t);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
  });
  await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  const startUnreadable = async (cmd, args, opts) => {
    if (args[1] === dir && args.includes('rev-parse') && args[args.length - 1] === 'HEAD^{commit}') throw new Error('boom');
    return execFileAsync(cmd, args, opts);
  };
  assert.deepEqual(await resumePendingAdd(startUnreadable, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'inconclusive' });
  assert.ok(fs.existsSync(wt('a')), 'an unprovable checkout is not removed');
});

test('a recorded attempt is not resumed once the checkout moved under it', async (t) => {
  const { dir, wt } = await repo(t);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
  });
  await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  // A session already used the tree: its branch tip is no longer the recorded start.
  await git(wt('a'), ['commit', '-q', '--allow-empty', '-m', 'session work']);
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), null);
  assert.equal(fs.existsSync(wt('a')), true, 'a checkout that moved is never removed');
});

test('a killed add that git registered mid-checkout is cleared, not adopted', async (t) => {
  const { dir, wt } = await repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['commit', '-q', '-m', 'a']);
  // git registers the worktree and its HEAD before it populates the files;
  // a killed checkout has no index and no tracked files (`--no-checkout` is
  // exactly that state, without waiting for a real kill).
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '--no-checkout', '-b', 'me/a', wt('a'), 'HEAD']);
    // git holds `locked initializing` while it creates a worktree; a killed add leaves it.
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'lock', '--reason', 'initializing', wt('a')]);
  });
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'reuse' });
  assert.equal(fs.existsSync(wt('a')), false, 'the half-populated checkout is removed');
  // The path is usable again: the branch remains and a later add reuses it.
  const got = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' });
  assert.deepEqual(got.recovered, ['reused-leftover-branch']);
  assert.equal(fs.readFileSync(path.join(wt('a'), 'a.txt'), 'utf8'), 'one\n');
});

test('a checkout that wrote its index is preserved, even with a file missing', async (t) => {
  const { dir, wt } = await repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['commit', '-q', '-m', 'a']);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
    // Someone removed a tracked file from a real checkout; it is not a half checkout.
    fs.rmSync(path.join(wt('a'), 'a.txt'));
  });
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'complete' });
  assert.equal(await branchOf(wt('a')), 'me/a', 'a checkout with an index is never removed');
});

test('a killed attach resets a reused branch\'s stale metadata before the retry finalizes it', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'second']);
  await git(dir, ['branch', 'feat', 'HEAD~1']); // behind the start: recovery fast-forwards it
  // An old `own` mark and its normal origin upstream describe the old tip.
  for (const [key, value] of [['termagCheckout', 'own'], ['remote', 'origin'], ['merge', 'refs/heads/feat'], ['termagUnattended', 'true']]) {
    await git(dir, ['config', `branch.feat.${key}`, value]);
  }
  let killedAttach = false;
  const execFile = async (cmd, args, opts) => {
    const isAdd = args.includes('worktree') && args.includes('add');
    if (isAdd && !args.includes('-b') && !killedAttach) {
      killedAttach = true;
      // git registers and populates the worktree before the post-checkout hook;
      // the hook then times out.
      await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', wt('a'), 'feat']);
      await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'lock', '--reason', 'initializing', wt('a')]);
      throw Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM', stderr: '' });
    }
    return execFileAsync(cmd, args, opts);
  };
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  // The attach did happen (git registered it first), so the fast-forwarded branch's
  // old own mark and upstream are reset even though the call failed. The unattended
  // cap stays: a descendant may inherit it through this branch name (Cursor
  // Security, PR 2625).
  for (const key of ['termagCheckout', 'remote', 'merge']) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]).catch(() => null), null, `branch.feat.${key} is cleared`);
  }
  assert.equal(await git(dir, ['config', '--get', 'branch.feat.termagUnattended']), 'true', 'branch.feat.termagUnattended is kept');
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }), { action: 'complete' });
});

test('a fast-forwarded branch keeps no own mark when its attach fails', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'second']);
  await git(dir, ['branch', 'feat', 'HEAD~1']);
  for (const [key, value] of [['termagCheckout', 'own'], ['remote', 'origin'], ['merge', 'refs/heads/feat']]) {
    await git(dir, ['config', `branch.feat.${key}`, value]);
  }
  // The destination is occupied, so the attach after the fast-forward fails; the
  // branch has already moved onto the new start and must not look own there.
  fs.mkdirSync(wt('a'), { recursive: true });
  fs.writeFileSync(path.join(wt('a'), 'keep.txt'), 'mine');
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }, { execFile: execFileAsync }).catch(e => e);
  assert.equal(err.errorCode, 'path-exists');
  assert.equal(await git(dir, ['rev-parse', 'feat']), await git(dir, ['rev-parse', 'HEAD']), 'the branch was fast-forwarded');
  for (const key of ['termagCheckout', 'remote', 'merge']) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]).catch(() => null), null, `branch.feat.${key} is cleared with the move`);
  }
  assert.equal(fs.readFileSync(path.join(wt('a'), 'keep.txt'), 'utf8'), 'mine');
});

test('a config lock that blocks clearing the own mark stops the fast-forward', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'second']);
  await git(dir, ['branch', 'feat', 'HEAD~1']);
  for (const [key, value] of [['termagCheckout', 'own'], ['remote', 'origin'], ['merge', 'refs/heads/feat']]) {
    await git(dir, ['config', `branch.feat.${key}`, value]);
  }
  const oldTip = await git(dir, ['rev-parse', 'feat']);
  fs.writeFileSync(path.join(dir, '.git', 'config.lock'), '');
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }, { execFile: execFileAsync }).catch(e => e);
  fs.rmSync(path.join(dir, '.git', 'config.lock'));
  assert.equal(err.errorCode, 'git-locked');
  // The ref never moved off the tip the surviving own mark describes.
  assert.equal(await git(dir, ['rev-parse', 'feat']), oldTip, 'the branch is not moved under an own mark');
  assert.equal(await git(dir, ['config', '--get', 'branch.feat.termagCheckout']), 'own');
});

test('a pending record matches a worktree git registered under a canonical path (symlinked project)', async (t) => {
  const { root, dir } = await repo(t);
  const link = path.join(root, 'link');
  fs.symlinkSync(dir, link);
  const linkWt = path.join(link, '.worktrees', 'a');
  const realWt = path.join(dir, '.worktrees', 'a');
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', link, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', linkWt, 'HEAD']);
  });
  const err = await addWorktree({ projectDir: link, worktreePath: linkWt, branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'timeout');
  // Git records the real path, not the symlink the caller used.
  assert.ok((await git(dir, ['worktree', 'list', '--porcelain'])).includes(realWt), 'git lists the canonical path');
  assert.ok(fs.existsSync(pendingFile(linkWt)), 'the attempt was recorded through the symlink');
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: link, worktreePath: linkWt, branch: 'me/a', ref: 'HEAD' }), { action: 'complete' });
});

test('an inconclusive record is neither finished nor deleted', async (t) => {
  const { dir, wt } = await repo(t);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '-b', 'me/a', wt('a'), 'HEAD']);
  });
  await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  // Same branch but another ref: the record does not describe this request.
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'main' }), { action: 'inconclusive' });
  assert.ok(fs.existsSync(pendingFile(wt('a'))), 'the record is kept');
  // HEAD unreadable now: still inconclusive, still kept.
  const headUnreadable = async (cmd, args, opts) => {
    if (args[1] === wt('a') && args.includes('rev-parse') && args[args.length - 1] === 'HEAD') throw new Error('boom');
    return execFileAsync(cmd, args, opts);
  };
  assert.deepEqual(await resumePendingAdd(headUnreadable, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'inconclusive' });
  assert.ok(fs.existsSync(pendingFile(wt('a'))), 'the record is still kept');
  // Once it can be read, the right request finishes it.
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'complete' });
});

test('an unreadable completeness check is inconclusive, not a finished checkout', async (t) => {
  const { dir, wt } = await repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['commit', '-q', '-m', 'a']);
  // Registered HEAD with no index and no files: what a killed checkout leaves.
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '--no-checkout', '-b', 'me/a', wt('a'), 'HEAD']);
  });
  await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  const unreadable = async (cmd, args, opts) => {
    if (args.includes('diff-index')) throw Object.assign(new Error('Command failed'), { code: 2, stderr: 'boom' });
    return execFileAsync(cmd, args, opts);
  };
  assert.deepEqual(await resumePendingAdd(unreadable, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }), { action: 'inconclusive' });
  assert.ok(fs.existsSync(wt('a')), 'the tree is not removed');
  assert.ok(fs.existsSync(pendingFile(wt('a'))), 'the record is kept');
});

test('a partial checkout with no time left is inconclusive, not removed', async (t) => {
  const { dir, wt } = await repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['commit', '-q', '-m', 'a']);
  const execFile = killedAddOnce(async () => {
    await execFileAsync('git', ['-C', dir, ...ID, 'worktree', 'add', '-q', '--no-checkout', '-b', 'me/a', wt('a'), 'HEAD']);
  });
  await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.deepEqual(await resumePendingAdd(execFileAsync, { projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD', deadline: Date.now() - 1_000 }), { action: 'inconclusive' });
  assert.ok(fs.existsSync(wt('a')), 'the tree is not removed after the caller gave up');
  assert.ok(fs.existsSync(pendingFile(wt('a'))), 'the record is kept for a later add');
});

test('a locked worktree still holding the branch is not bypassed by advancing it', async (t) => {
  const { root, dir, wt } = await repo(t);
  await git(dir, ['worktree', 'add', '-q', '-b', 'feat', wt('old'), 'HEAD']);
  await git(dir, ['worktree', 'lock', wt('old')]);
  fs.renameSync(wt('old'), path.join(root, 'locked-elsewhere'));
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'main advances']);
  const tip = await git(dir, ['rev-parse', 'feat']);
  const err = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }).catch(e => e);
  assert.equal(err.errorCode, 'branch-checked-out');
  assert.equal(await git(dir, ['rev-parse', 'refs/heads/feat']), tip, 'the branch is not advanced past the locked worktree');
  assert.equal(fs.existsSync(wt('a')), false);
});

test('a branch checked out in a live worktree elsewhere is reported with that path', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['worktree', 'add', '-q', '-b', 'me/a', wt('other'), 'HEAD']);
  const err = await add({ projectDir: dir, worktreePath: wt('a'), branch: 'me/a', ref: 'HEAD' }).catch(e => e);
  assert.equal(err.errorCode, 'branch-checked-out');
  assert.ok(err.message.includes(wt('other')), err.message);
  assert.equal(await branchOf(wt('other')), 'me/a');
});

test('an empty directory at the path is used; a non-empty one is reported and left as it was', async (t) => {
  const { dir, wt } = await repo(t);
  fs.mkdirSync(wt('empty'), { recursive: true });
  const got = await add({ projectDir: dir, worktreePath: wt('empty'), branch: 'me/e', ref: 'HEAD' });
  assert.deepEqual(got.recovered, []);
  assert.equal(await branchOf(wt('empty')), 'me/e');

  fs.mkdirSync(wt('full'), { recursive: true });
  fs.writeFileSync(path.join(wt('full'), 'keep.txt'), 'mine');
  const err = await add({ projectDir: dir, worktreePath: wt('full'), branch: 'me/f', ref: 'HEAD' }).catch(e => e);
  assert.equal(err.errorCode, 'path-exists');
  assert.equal(fs.readFileSync(path.join(wt('full'), 'keep.txt'), 'utf8'), 'mine');
});

test('a missing project, a non-repository, an unborn HEAD and a bad ref are reported with git\'s line', async (t) => {
  const { root, dir, wt } = await repo(t);
  const missing = await add({ projectDir: path.join(root, 'gone'), worktreePath: path.join(root, 'gone', 'w'), branch: 'b', ref: 'HEAD' }).catch(e => e);
  assert.equal(missing.errorCode, 'project-missing');

  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  // GIT_CEILING_DIRECTORIES is not set here, so a temp dir inside a checkout would not count as plain.
  const inRepo = await execFileAsync('git', ['-C', plain, 'rev-parse', '--git-dir']).then(() => true, () => false);
  if (!inRepo) {
    const notRepo = await add({ projectDir: plain, worktreePath: path.join(plain, 'w'), branch: 'b', ref: 'HEAD' }).catch(e => e);
    assert.equal(notRepo.errorCode, 'not-a-repository');
  }

  const unbornDir = path.join(root, 'unborn');
  await execFileAsync('git', ['init', '-q', '-b', 'main', unbornDir]);
  const unborn = await add({ projectDir: unbornDir, worktreePath: path.join(unbornDir, '.worktrees', 'w'), branch: 'b', ref: 'HEAD' }).catch(e => e);
  assert.equal(unborn.errorCode, 'unborn-head', unborn.message);
  // routes/workstreams.ts tells "the checkout has not landed" by git's own words.
  assert.match(unborn.message, /invalid reference: HEAD|not a valid object name/);

  const bad = await add({ projectDir: dir, worktreePath: wt('bad'), branch: 'me/bad', ref: 'no-such-ref' }).catch(e => e);
  assert.equal(bad.errorCode, 'invalid-ref', bad.message);
  assert.match(bad.message, /\(git: /);
});

test('classifyWorktreeAddError names the shapes git prints', () => {
  const cases = {
    "fatal: '/p/.worktrees/a' is a missing but already registered worktree;\nuse 'add -f' to override, or 'prune' or 'remove' to clear": 'stale-worktree',
    "fatal: a branch named 'me/a' already exists": 'branch-exists',
    "fatal: 'me/a' is already checked out at '/p/.worktrees/b'": 'branch-checked-out',
    "fatal: 'me/a' is already used by worktree at '/p/.worktrees/b'": 'branch-checked-out',
    "fatal: cannot change to '/p': No such file or directory": 'project-missing',
    'fatal: not a git repository (or any of the parent directories): .git': 'not-a-repository',
    "fatal: detected dubious ownership in repository at '/p'": 'dubious-ownership',
    "fatal: Unable to create '/p/.git/index.lock': File exists.": 'git-locked',
    "fatal: cannot lock ref 'refs/heads/me/a': Unable to create": 'git-locked',
    'fatal: invalid reference: HEAD': 'unborn-head',
    'fatal: invalid reference: origin/nope': 'invalid-ref',
    "fatal: '/p/.worktrees/a' already exists": 'path-exists',
    'something else entirely': 'unknown',
  };
  for (const [text, code] of Object.entries(cases)) assert.equal(classifyWorktreeAddError(text), code, text);
});

test('firstGitLine takes the fatal line without its prefix', () => {
  assert.equal(firstGitLine("Preparing worktree (new branch 'x')\nfatal: a branch named 'x' already exists\n"), "a branch named 'x' already exists");
  assert.equal(firstGitLine(''), '');
});

test('a fast-forward whose ref move fails restores the old tip\'s tracking and own marks', async (t) => {
  const { dir, wt } = await repo(t);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'second']);
  await git(dir, ['branch', 'feat', 'HEAD~1']); // behind the start: recovery fast-forwards it
  const stamps = [
    ['termagCheckout', 'own'], ['remote', 'origin'],
    ['termagOwnBase', 'deadbeef'], ['termagUnattended', 'true'],
  ];
  for (const [key, value] of stamps) await git(dir, ['config', `branch.feat.${key}`, value]);
  // Two merge values, in order: git resolves @{upstream} from the first, so the
  // refused move must restore both, in that order, not just --get's last value
  // (Devin, PR 2625).
  const merges = ['refs/heads/feat', 'refs/heads/release'];
  for (const merge of merges) await git(dir, ['config', '--add', 'branch.feat.merge', merge]);
  const oldTip = await git(dir, ['rev-parse', 'feat']);
  // update-ref refuses (a concurrent writer, or the ref lock could not be taken).
  const execFile = async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('update-ref') && args.some(a => a === 'refs/heads/feat')) {
      throw Object.assign(new Error("fatal: cannot lock ref 'refs/heads/feat'"), { stderr: "fatal: cannot lock ref 'refs/heads/feat'" });
    }
    return execFileAsync(cmd, args, opts);
  };
  const err = await addWorktree({ projectDir: dir, worktreePath: wt('a'), branch: 'feat', ref: 'HEAD' }, { execFile }).catch(e => e);
  assert.equal(err.errorCode, 'branch-changed');
  assert.equal(await git(dir, ['rev-parse', 'feat']), oldTip, 'the branch was not moved');
  // The branch still describes its old tip, so every stamp cleared before the
  // refused move is put back (Devin/Cursor, PR 2625).
  for (const [key, value] of stamps) {
    assert.equal(await git(dir, ['config', '--get', `branch.feat.${key}`]), value, `branch.feat.${key} restored`);
  }
  assert.deepEqual((await git(dir, ['config', '--get-all', 'branch.feat.merge'])).split('\n'), merges, 'both merge values restored in order');
});
