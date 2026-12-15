'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');
const { promisify } = require('util');
const { MAX_DURATION_MS, addPrWorktree, catchUpPrWorktree, parseWorktreeList } = require('./git-worktree-pr');

const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
const run = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();
const deps = { execFile: (cmd, args, opts) => promisify(execFile)(cmd, args, { ...opts, env }) };

/**
 * An origin with main, a same-repo PR branch feat/x (pull/1) and a fork's PR
 * (pull/2, branch fork-branch not on origin); a clone of it as the project.
 */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtpr-'));
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  execFileSync('git', ['init', '-q', '-b', 'main', seed], { env });
  const commit = (cwd, msg) => run(cwd, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg);
  commit(seed, 'init');
  run(seed, 'remote', 'add', 'origin', origin);
  run(seed, 'push', '-q', 'origin', 'main');
  run(seed, 'checkout', '-q', '-b', 'feat/x'); commit(seed, 'pr 1 a'); commit(seed, 'pr 1 b');
  run(seed, 'push', '-q', 'origin', 'feat/x', 'feat/x:refs/pull/1/head');
  run(seed, 'checkout', '-q', '-b', 'fork-branch', 'main'); commit(seed, 'pr 2');
  run(seed, 'push', '-q', 'origin', 'fork-branch:refs/pull/2/head');
  const project = path.join(dir, 'project');
  execFileSync('git', ['clone', '-q', origin, project], { env });
  return { dir, project, commit, oid: (ref) => run(seed, 'rev-parse', ref) };
}
const same = f => ({ projectDir: f.project, worktreeName: 'proj-x', branch: 'feat/x', number: 1, sameRepo: true, headOid: f.oid('feat/x') });
const fork = f => ({ projectDir: f.project, worktreeName: 'proj-fork', branch: 'fork-branch', number: 2, sameRepo: false, headOid: f.oid('fork-branch') });
const upstreamOf = (wt) => { try { return run(wt, 'rev-parse', '--abbrev-ref', '@{u}'); } catch { return null; } };

test('parseWorktreeList reads paths, branches and prunable entries', () => {
  assert.deepStrictEqual(parseWorktreeList('worktree /p\nHEAD abc\nbranch refs/heads/main\n\nworktree /p/.worktrees/a\nHEAD def\ndetached\nprunable gitdir file points to non-existent location\n'),
    [{ path: '/p', branch: 'main', prunable: false }, { path: '/p/.worktrees/a', branch: null, prunable: true }]);
});

test('checks out a same-repo PR on its own branch, tracking origin', async () => {
  const f = fixture();
  const got = await addPrWorktree(same(f), deps);
  const wt = path.join(f.project, '.worktrees', 'proj-x');
  assert.deepStrictEqual(got, { ok: true, path: wt, localBranch: false, fastForwarded: false, upstream: true });
  assert.strictEqual(run(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/x');
  assert.strictEqual(run(wt, 'rev-parse', 'HEAD'), f.oid('feat/x'));
  assert.strictEqual(upstreamOf(wt), 'origin/feat/x');
  assert.strictEqual(run(wt, 'config', '--local', '--get', 'branch.feat/x.termagCheckout'), 'pr');
  assert.deepStrictEqual(await addPrWorktree(same(f), deps), { ok: true, path: wt, existing: true });
});

test('a pull-request checkout clears a backfill note a reused branch name carried (PR 2010 follow-up)', async () => {
  const f = fixture();
  // Inert: a local branch of the same name the backfill once stamped.
  run(f.project, 'branch', '-q', 'feat/x', 'origin/main');
  run(f.project, 'config', '--local', 'branch.feat/x.termagCheckout', 'pr');
  run(f.project, 'config', '--local', 'branch.feat/x.termagPrSource', 'backfill');
  assert.strictEqual((await addPrWorktree(same(f), deps)).ok, true);
  assert.strictEqual(run(f.project, 'config', '--local', '--get', 'branch.feat/x.termagCheckout'), 'pr');
  assert.throws(() => run(f.project, 'config', '--local', '--get', 'branch.feat/x.termagPrSource'));
});

test('checks out a fork\'s PR from pull/<n>/head with no upstream at all (Devin 1)', async () => {
  const f = fixture();
  const got = await addPrWorktree(fork(f), deps);
  assert.strictEqual(got.upstream, false);
  assert.strictEqual(run(got.path, 'rev-parse', 'HEAD'), f.oid('fork-branch'));
  assert.strictEqual(upstreamOf(got.path), null);
  assert.strictEqual(run(got.path, 'config', '--local', '--get', 'branch.fork-branch.termagCheckout'), 'fork');
});

test('refuses when origin\'s pull ref is not the PR\'s head: the wrong repository (Devin 2)', async () => {
  const f = fixture();
  await assert.rejects(addPrWorktree({ ...same(f), headOid: f.oid('main') }, deps), /not a checkout of the PR's repository/);
  assert.strictEqual(fs.existsSync(path.join(f.project, '.worktrees', 'proj-x')), false);
});

test('refuses a fork PR whose branch name is an unrelated local branch (Devin 3, Bugbot)', async () => {
  const f = fixture();
  run(f.project, 'branch', 'fork-branch', 'origin/main');
  f.commit(f.project, 'unrelated');
  run(f.project, 'branch', '-f', 'fork-branch', 'HEAD');
  run(f.project, 'reset', '-q', '--hard', 'origin/main');
  await assert.rejects(addPrWorktree(fork(f), deps), /already exists with other work/);
});

test('fast-forwards a local branch behind the PR, and keeps one ahead of it (Devin 4)', async () => {
  const f = fixture();
  run(f.project, 'branch', 'feat/x', `${f.oid('feat/x')}~1`);
  const got = await addPrWorktree(same(f), deps);
  assert.strictEqual(got.fastForwarded, true);
  assert.strictEqual(run(got.path, 'rev-parse', 'HEAD'), f.oid('feat/x'));

  const g = fixture();
  run(g.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  run(g.project, 'checkout', '-q', 'feat/x'); g.commit(g.project, 'unpushed'); const ahead = run(g.project, 'rev-parse', 'HEAD');
  run(g.project, 'checkout', '-q', 'main');
  const kept = await addPrWorktree(same(g), deps);
  assert.strictEqual(kept.fastForwarded, false);
  assert.strictEqual(run(kept.path, 'rev-parse', 'HEAD'), ahead);
});

test('adopts a live worktree on the branch, through a symlinked project dir too, and refuses the main checkout (Devin 5)', async () => {
  const f = fixture();
  run(f.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  run(f.project, 'worktree', 'add', '-q', path.join(f.project, '.worktrees', 'agent-made'), 'feat/x');
  const link = path.join(f.dir, 'linked');
  fs.symlinkSync(f.project, link);
  const got = await addPrWorktree({ ...same(f), projectDir: link }, deps);
  assert.strictEqual(got.adopted, 'agent-made');
  await assert.rejects(addPrWorktree({ ...same(f), worktreeName: 'proj-main', branch: 'main', headOid: f.oid('feat/x') }, deps),
    /main is checked out at .* with work that is not this PR's|main is already checked out at/);
});

test('ignores a stale worktree whose directory is gone (Bugbot), and refuses one holding other work', async () => {
  const f = fixture();
  run(f.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  const gone = path.join(f.project, '.worktrees', 'gone');
  run(f.project, 'worktree', 'add', '-q', gone, 'feat/x');
  fs.rmSync(gone, { recursive: true, force: true });
  const got = await addPrWorktree(same(f), deps);
  assert.strictEqual(got.adopted, undefined);
  assert.strictEqual(run(got.path, 'rev-parse', 'HEAD'), f.oid('feat/x'));

  const g = fixture();
  run(g.project, 'branch', 'feat/x', 'origin/main');
  const other = path.join(g.project, '.worktrees', 'other');
  run(g.project, 'worktree', 'add', '-q', other, 'feat/x');
  g.commit(other, 'not the PR');
  await assert.rejects(addPrWorktree(same(g), deps), /with work that is not this PR's/);
});

test('checks out at an absolute worktreePath, reuses it, and adopts nothing elsewhere (multi-repo)', async () => {
  const f = fixture();
  const at = path.join(f.dir, 'ws-root', 'repo');
  fs.mkdirSync(path.dirname(at));
  const got = await addPrWorktree({ ...same(f), worktreePath: at }, deps);
  assert.deepStrictEqual(got, { ok: true, path: at, localBranch: false, fastForwarded: false, upstream: true });
  assert.strictEqual(run(at, 'rev-parse', 'HEAD'), f.oid('feat/x'));
  assert.strictEqual(fs.existsSync(path.join(f.project, '.worktrees', 'proj-x')), false);
  assert.deepStrictEqual(await addPrWorktree({ ...same(f), worktreePath: at }, deps), { ok: true, path: at, existing: true });

  const g = fixture();
  run(g.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  run(g.project, 'worktree', 'add', '-q', path.join(g.project, '.worktrees', 'agent-made'), 'feat/x');
  await assert.rejects(addPrWorktree({ ...same(g), worktreePath: path.join(g.dir, 'ws-root', 'repo') }, deps), /feat\/x is already checked out at .*agent-made/);
  await assert.rejects(addPrWorktree({ ...same(g), worktreePath: 'relative/repo' }, { execFile: () => { throw new Error('ran git'); } }), /worktreePath/);
});

const markOf = (cwd, b) => { try { return run(cwd, 'config', '--local', '--get', `branch.${b}.termagCheckout`); } catch { return null; } };
const review = f => ({ ...same(f), reviewBranch: 'proj-x-review' });

test('a review chat on a PR whose branch is a local branch here gets a branch of its own, and leaves that one alone (b)', async () => {
  const f = fixture();
  // The person's own branch, behind the PR's head (a plain checkout would fast-forward it), tracking origin, marked own.
  run(f.project, 'branch', '-q', '--track', 'feat/x', 'origin/feat/x');
  run(f.project, 'branch', '-q', '-f', 'feat/x', `${f.oid('feat/x')}~1`);
  run(f.project, 'config', '--local', 'branch.feat/x.termagCheckout', 'own');
  const got = await addPrWorktree(review(f), deps);
  const wt = path.join(f.project, '.worktrees', 'proj-x');
  assert.deepStrictEqual(got, { ok: true, path: wt, branch: 'proj-x-review' });
  assert.strictEqual(run(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'proj-x-review');
  assert.strictEqual(run(wt, 'rev-parse', 'HEAD'), f.oid('feat/x'));
  assert.strictEqual(upstreamOf(wt), null, 'tracks nothing, so no push lands on the PR');
  assert.strictEqual(markOf(f.project, 'proj-x-review'), 'fork');
  // Untouched: not fast-forwarded, still tracking its own origin branch, still marked own.
  assert.strictEqual(run(f.project, 'rev-parse', 'feat/x'), f.oid('feat/x~1'));
  assert.strictEqual(run(f.project, 'rev-parse', '--abbrev-ref', 'feat/x@{u}'), 'origin/feat/x');
  assert.strictEqual(markOf(f.project, 'feat/x'), 'own');

  // Diverged from the PR (a plain checkout refuses): the review opens all the same.
  const g = fixture();
  run(g.project, 'branch', '-q', 'feat/x', 'origin/main');
  run(g.project, 'checkout', '-q', 'feat/x'); g.commit(g.project, 'mine'); run(g.project, 'checkout', '-q', 'main');
  assert.strictEqual((await addPrWorktree(review(g), deps)).branch, 'proj-x-review');
  assert.strictEqual(markOf(g.project, 'feat/x'), null);
});

test('a review chat on a PR whose branch a worktree has gets a branch of its own, never that worktree (a)', async () => {
  const f = fixture();
  run(f.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  const mine = path.join(f.project, '.worktrees', 'foundation');
  run(f.project, 'worktree', 'add', '-q', mine, 'feat/x');
  const got = await addPrWorktree(review(f), deps);
  assert.strictEqual(got.adopted, undefined);
  assert.deepStrictEqual(got, { ok: true, path: path.join(f.project, '.worktrees', 'proj-x'), branch: 'proj-x-review' });
  assert.strictEqual(run(got.path, 'rev-parse', 'HEAD'), f.oid('feat/x'));
  assert.strictEqual(markOf(f.project, 'feat/x'), null, 'the worktree that has it is not marked a pull request\'s');
  assert.strictEqual(markOf(f.project, 'proj-x-review'), 'fork');
  // The main checkout having it (a plain checkout refuses), and other work on it: the same.
  const g = fixture();
  run(g.project, 'checkout', '-q', '-b', 'feat/x', 'origin/main'); g.commit(g.project, 'mine');
  assert.strictEqual((await addPrWorktree(review(g), deps)).branch, 'proj-x-review');
  assert.strictEqual(markOf(g.project, 'feat/x'), null);
});

test('a review chat\'s own branch takes the next free name; a PR branch that is not here is checked out as before', async () => {
  const f = fixture();
  run(f.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  run(f.project, 'branch', '-q', 'proj-x-review', 'origin/main');
  const got = await addPrWorktree(review(f), deps);
  assert.strictEqual(got.branch, 'proj-x-review-2');
  assert.strictEqual(markOf(f.project, 'proj-x-review'), null);
  for (const n of [3, 4, 5]) run(f.project, 'branch', '-q', `proj-x-review-${n}`, 'origin/main');
  await assert.rejects(addPrWorktree({ ...review(f), worktreeName: 'proj-y' }, deps), /proj-x-review to proj-x-review-5 already exist/);

  // Not a local branch anywhere: the PR's own branch, tracking origin and marked pr (No prompts needs that checkout).
  const g = fixture();
  const kept = await addPrWorktree(review(g), deps);
  assert.deepStrictEqual(kept, { ok: true, path: path.join(g.project, '.worktrees', 'proj-x'), localBranch: false, fastForwarded: false, upstream: true });
  assert.strictEqual(markOf(g.project, 'feat/x'), 'pr');
});

test('a retry of a review chat reuses the worktree its first try left, and nothing else at its path (Bugbot)', async () => {
  const f = fixture();
  run(f.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  const first = await addPrWorktree(review(f), deps);
  // The first answer lost, and its mark too (a failure between the checkout and its config): the retry marks it again.
  run(f.project, 'config', '--local', '--unset', 'branch.proj-x-review.termagCheckout');
  assert.deepStrictEqual(await addPrWorktree(review(f), deps), { ...first, existing: true });
  assert.strictEqual(markOf(f.project, 'proj-x-review'), 'fork');
  assert.throws(() => run(f.project, 'rev-parse', '--verify', '--quiet', 'refs/heads/proj-x-review-2'), 'no second name used up');
  assert.strictEqual(markOf(f.project, 'feat/x'), null);
  // The PR moved on before the retry: the leftover is caught up to the head it was asked for (Devin).
  const seed = path.join(f.dir, 'seed');
  run(seed, 'checkout', '-q', 'feat/x'); f.commit(seed, 'pr 1 c');
  run(seed, 'push', '-q', 'origin', 'feat/x', '+feat/x:refs/pull/1/head');
  assert.strictEqual((await addPrWorktree(review(f), deps)).existing, true);
  assert.strictEqual(run(first.path, 'rev-parse', 'HEAD'), f.oid('feat/x'));
  // Work on top of the head (or anything not behind it): no review of this head, refused.
  f.commit(first.path, 'not the PR');
  await assert.rejects(addPrWorktree(review(f), deps), /with work that is not this PR's head/);

  // At the path on a branch that isn't one of its names: not this request's, never reused or marked.
  const g = fixture();
  run(g.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  run(g.project, 'worktree', 'add', '-q', '-b', 'other', path.join(g.project, '.worktrees', 'proj-x'), 'origin/main');
  await assert.rejects(addPrWorktree(review(g), deps));
  assert.strictEqual(markOf(g.project, 'other'), null);
  // On its name with work that isn't the PR's: refused.
  const h = fixture();
  run(h.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  const there = path.join(h.project, '.worktrees', 'proj-x');
  run(h.project, 'worktree', 'add', '-q', '-b', 'proj-x-review', there, 'origin/main');
  h.commit(there, 'not the PR');
  await assert.rejects(addPrWorktree(review(h), deps), /with work that is not this PR's/);
  assert.strictEqual(markOf(h.project, 'proj-x-review'), null);
});

test('runs no hook a PR carries, where the project keeps its hooks in the checkout (core.hooksPath relative; Devin)', async () => {
  const f = fixture();
  const seed = path.join(f.dir, 'seed');
  const ran = path.join(f.dir, 'ran');
  // The PR commits hooks/ that a relative core.hooksPath reads from the checkout git runs them in.
  run(seed, 'checkout', '-q', 'feat/x');
  fs.mkdirSync(path.join(seed, 'hooks'));
  for (const hook of ['post-checkout', 'post-merge']) {
    fs.writeFileSync(path.join(seed, 'hooks', hook), `#!/bin/sh\necho ${hook} >> '${ran}'\n`, { mode: 0o755 });
  }
  run(seed, 'add', 'hooks'); f.commit(seed, 'pr 1 hooks');
  run(seed, 'push', '-q', 'origin', 'feat/x', '+feat/x:refs/pull/1/head');
  run(f.project, 'config', 'core.hooksPath', 'hooks');
  // Without reviewBranch (the PR's own branch, checked out new), a review's own branch, and a retry's fast-forward.
  await addPrWorktree(same(f), deps);
  run(f.project, 'worktree', 'remove', '--force', path.join(f.project, '.worktrees', 'proj-x'));
  const first = await addPrWorktree({ ...review(f), worktreeName: 'proj-r', reviewBranch: 'proj-r' }, deps);
  f.commit(seed, 'pr 1 more');
  run(seed, 'push', '-q', 'origin', 'feat/x', '+feat/x:refs/pull/1/head');
  assert.strictEqual((await addPrWorktree({ ...review(f), worktreeName: 'proj-r', reviewBranch: 'proj-r' }, deps)).existing, true);
  assert.strictEqual(run(first.path, 'rev-parse', 'HEAD'), f.oid('feat/x'));
  assert.strictEqual(fs.existsSync(ran), false, fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '');
});

test('a review chat on a fork\'s PR named like a local branch leaves that branch alone too', async () => {
  const f = fixture();
  // The person's own fork-branch, behind the fork's head: a plain checkout fast-forwards it to the fork's commits.
  run(f.project, 'branch', '-q', 'fork-branch', 'origin/main');
  const got = await addPrWorktree({ ...fork(f), reviewBranch: 'proj-fork-review' }, deps);
  assert.strictEqual(got.branch, 'proj-fork-review');
  assert.strictEqual(run(got.path, 'rev-parse', 'HEAD'), f.oid('fork-branch'));
  assert.strictEqual(run(f.project, 'rev-parse', 'fork-branch'), run(f.project, 'rev-parse', 'origin/main'));
  assert.strictEqual(markOf(f.project, 'fork-branch'), null);
  assert.strictEqual(markOf(f.project, 'proj-fork-review'), 'fork');
});

test('without reviewBranch, a PR\'s local branch is checked out and marked as before (Lab, the desktop)', async () => {
  const f = fixture();
  run(f.project, 'branch', '-q', 'feat/x', `${f.oid('feat/x')}~1`);
  const got = await addPrWorktree(same(f), deps);
  assert.deepStrictEqual({ fastForwarded: got.fastForwarded, branch: got.branch }, { fastForwarded: true, branch: undefined });
  assert.strictEqual(run(got.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/x');
  assert.strictEqual(markOf(f.project, 'feat/x'), 'pr');
  const g = fixture();
  run(g.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  run(g.project, 'worktree', 'add', '-q', path.join(g.project, '.worktrees', 'agent-made'), 'feat/x');
  assert.strictEqual((await addPrWorktree(same(g), deps)).adopted, 'agent-made');
  assert.strictEqual(markOf(g.project, 'feat/x'), 'pr');
});

test('judges branch names by git check-ref-format, and refuses unsafe input before touching origin (Devin 6)', async () => {
  const f = fixture();
  await assert.rejects(addPrWorktree({ ...same(f), branch: 'a..b' }, deps), /branch/);
  await assert.rejects(addPrWorktree({ ...same(f), branch: '-a' }, deps), /branch/);
  const never = { execFile: () => { throw new Error('ran git'); } };
  await assert.rejects(addPrWorktree({ ...same(f), worktreeName: '../x' }, never), /worktreeName/);
  await assert.rejects(addPrWorktree({ ...same(f), number: 0 }, never), /number/);
  await assert.rejects(addPrWorktree({ ...same(f), headOid: 'abc' }, never), /headOid/);
  for (const bad of ['../x', '-x', 'a/b', 7, '']) {
    await assert.rejects(addPrWorktree({ ...same(f), reviewBranch: bad }, never), /reviewBranch/);
  }
});

test('gives the checkout the long budget, and says how long a call can take', async () => {
  const f = fixture();
  const seen = [];
  const spyArgs = [];
  const spy = { execFile: (cmd, args, opts) => { spyArgs.push(args); seen.push([args.slice(4, 6).join(' '), opts.timeout]); return deps.execFile(cmd, args, opts); } };
  await addPrWorktree(same(f), spy);
  assert.deepStrictEqual(seen.filter(([a]) => a.startsWith('worktree add')).map(([, t]) => t), [90_000]);
  assert.deepStrictEqual(seen.filter(([a]) => a.startsWith('fetch')).map(([, t]) => t), [90_000, 90_000]);
  assert.ok(seen.length > 0 && spyArgs.every(a => a.slice(2, 4).join(' ') === '-c core.hooksPath=/dev/null'), 'no git call runs a hook');
  // The orchestrator's RPC timeout (backend routes/workstreams.ts PR_CHECKOUT_TIMEOUT_MS) must be longer.
  assert.ok(MAX_DURATION_MS < 600_000);
});

// A later round: the review's checkout brought to the PR's new head before the round's turn reads it.
const push = (f, msg, branch = 'feat/x', n = 1) => {
  const seed = path.join(f.dir, 'seed');
  run(seed, 'checkout', '-q', branch); f.commit(seed, msg);
  run(seed, 'push', '-q', '-f', 'origin', `${branch}:refs/pull/${n}/head`);
  return f.oid(branch);
};
const catchUp = (f, worktreeName, headOid, n = 1) => catchUpPrWorktree({ projectDir: f.project, worktreeName, number: n, headOid }, deps);

test('A real layout: a project named apart from its repository, the review in .worktrees/ under a cut-short name', async () => {
  // webapp#80246 in project webapp-synthetic, workstream webapp-pr80246-dev-stack-prune-stale-pull-orph, on
  // the PR's branch dev-stack-prune-stale-pull-orphans.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtpr-'));
  const origin = path.join(dir, 'webapp.git');
  const seed = path.join(dir, 'seed');
  const branch = 'dev-stack-prune-stale-pull-orphans';
  const commit = msg => run(seed, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg);
  const pushPr = () => run(seed, 'push', '-q', '-f', 'origin', branch, `${branch}:refs/pull/80246/head`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  execFileSync('git', ['init', '-q', '-b', 'main', seed], { env });
  commit('init'); run(seed, 'remote', 'add', 'origin', origin); run(seed, 'push', '-q', 'origin', 'main');
  run(seed, 'checkout', '-q', '-b', branch); commit('round 1'); pushPr();
  const projectDir = path.join(dir, 'home', 'ada', 'termag', 'projects', 'webapp-synthetic');
  execFileSync('git', ['clone', '-q', origin, projectDir], { env });
  const worktreeName = 'webapp-pr80246-dev-stack-prune-stale-pull-orph';
  const round1 = run(seed, 'rev-parse', branch);
  const there = await addPrWorktree({ projectDir, worktreeName, branch, number: 80246, sameRepo: true, headOid: round1 }, deps);
  assert.strictEqual(there.path, path.join(projectDir, '.worktrees', worktreeName));
  // The author pushes and asks again: the next round's catch-up brings the checkout there, as a real fetch and
  // fast-forward did by hand.
  commit('round 2'); pushPr();
  const round2 = run(seed, 'rev-parse', branch);
  assert.deepStrictEqual(await catchUpPrWorktree({ projectDir, worktreeName, number: 80246, headOid: round2 }, deps),
    { ok: true, head: round2, at: round2, moved: true, from: round1 });
  assert.strictEqual(run(there.path, 'rev-parse', 'HEAD'), round2);
  assert.strictEqual(run(there.path, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
  assert.strictEqual(markOf(projectDir, branch), 'pr');
});

test('a later round moves the review\'s checkout to the PR\'s new head, and keeps its mark ', async () => {
  const f = fixture();
  // Round 1 on the PR's own branch (marked pr), then the author pushes and asks again.
  const first = await addPrWorktree(same(f), deps);
  const old = run(first.path, 'rev-parse', 'HEAD');
  const head = push(f, 'pr 1 c');
  assert.deepStrictEqual(await catchUp(f, 'proj-x', head), { ok: true, head, at: head, moved: true, from: old });
  assert.strictEqual(run(first.path, 'rev-parse', 'HEAD'), head);
  assert.strictEqual(run(first.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/x');
  assert.strictEqual(markOf(f.project, 'feat/x'), 'pr');
  // Asked again at the same head: nothing to do.
  assert.deepStrictEqual(await catchUp(f, 'proj-x', head), { ok: true, head, at: head, moved: false });
  // A review's own branch (marked fork) and a fork's PR are caught up the same way, their marks kept.
  const g = fixture();
  run(g.project, 'fetch', '-q', 'origin', 'feat/x:feat/x');
  const own = await addPrWorktree(review(g), deps);
  const gHead = push(g, 'pr 1 c');
  assert.strictEqual((await catchUp(g, 'proj-x', gHead)).moved, true);
  assert.strictEqual(run(own.path, 'rev-parse', 'HEAD'), gHead);
  assert.deepStrictEqual([markOf(g.project, 'proj-x-review'), markOf(g.project, 'feat/x')], ['fork', null]);
  const forked = await addPrWorktree(fork(g), deps);
  const forkHead = push(g, 'pr 2 b', 'fork-branch', 2);
  assert.strictEqual((await catchUp(g, 'proj-fork', forkHead, 2)).moved, true);
  assert.strictEqual(run(forked.path, 'rev-parse', 'HEAD'), forkHead);
  assert.strictEqual(markOf(g.project, 'fork-branch'), 'fork');
});

test('a force-pushed PR moves the checkout only from a head the PR had, with nothing of its own', async () => {
  const f = fixture();
  const first = await addPrWorktree(same(f), deps);
  const seed = path.join(f.dir, 'seed');
  // The author rebases: the new head is not a descendant of the one round 1 read.
  run(seed, 'checkout', '-q', 'feat/x'); run(seed, 'reset', '-q', '--hard', 'main'); f.commit(seed, 'pr 1 rebased');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const head = f.oid('feat/x');
  assert.strictEqual((await catchUp(f, 'proj-x', head)).moved, true);
  assert.strictEqual(run(first.path, 'rev-parse', 'HEAD'), head);
  assert.strictEqual(markOf(f.project, 'feat/x'), 'pr');
  // A commit of the checkout's own, then another force-push: not a head the PR had, so it stays.
  f.commit(first.path, 'not the PR\'s');
  const mine = run(first.path, 'rev-parse', 'HEAD');
  run(seed, 'reset', '-q', '--hard', 'main'); f.commit(seed, 'pr 1 rebased again');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  assert.deepStrictEqual(await catchUp(f, 'proj-x', f.oid('feat/x')), { ok: true, head: f.oid('feat/x'), at: mine, moved: false, kept: 'diverged' });
  assert.strictEqual(run(first.path, 'rev-parse', 'HEAD'), mine);
});

test('a PR rewound to an older commit moves the checkout back, as round 1 read a head the PR had (Devin)', async () => {
  const f = fixture();
  const first = await addPrWorktree(same(f), deps);
  const seed = path.join(f.dir, 'seed');
  // The author drops round 1's last commit: the new head is an ancestor of the one round 1 read.
  run(seed, 'checkout', '-q', 'feat/x'); run(seed, 'reset', '-q', '--hard', 'HEAD~1');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const head = f.oid('feat/x');
  const was = run(first.path, 'rev-parse', 'HEAD');
  assert.deepStrictEqual(await catchUp(f, 'proj-x', head), { ok: true, head, at: head, moved: true, from: was });
  assert.strictEqual(markOf(f.project, 'feat/x'), 'pr');
});

test('a catch-up never lands the head on a file the checkout has: ignored or untracked, it stays (Devin)', async () => {
  for (const ignored of [true, false]) {
    const f = fixture();
    const seed = path.join(f.dir, 'seed');
    run(seed, 'checkout', '-q', 'feat/x');
    fs.writeFileSync(path.join(seed, '.gitignore'), '.env\n'); run(seed, 'add', '.gitignore'); f.commit(seed, 'pr 1 ignores .env');
    run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
    const there = await addPrWorktree({ ...same(f), headOid: f.oid('feat/x') }, deps);
    const name = ignored ? '.env' : 'notes.txt';
    fs.writeFileSync(path.join(there.path, name), 'the person\'s own\n');
    // The author's next head starts tracking that very file.
    fs.writeFileSync(path.join(seed, name), 'the author\'s\n'); run(seed, 'add', '-f', name); f.commit(seed, `pr 1 tracks ${name}`);
    run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
    const was = run(there.path, 'rev-parse', 'HEAD');
    const head = f.oid('feat/x');
    assert.deepStrictEqual(await catchUp(f, 'proj-x', head), { ok: true, head, at: was, moved: false, kept: 'changes' });
    assert.strictEqual(fs.readFileSync(path.join(there.path, name), 'utf8'), 'the person\'s own\n');
    // Gone, the move goes on.
    fs.rmSync(path.join(there.path, name));
    assert.strictEqual((await catchUp(f, 'proj-x', head)).moved, true);
  }
});

test('a rewind or force-push never lands the head on a file the checkout has either (Devin)', async () => {
  // Rewound: round 1 read a head that deleted notes.txt; the person keeps notes of their own there; the author drops
  // that commit, so the head tracks notes.txt again.
  const f = fixture();
  const seed = path.join(f.dir, 'seed');
  run(seed, 'checkout', '-q', 'feat/x');
  fs.writeFileSync(path.join(seed, 'notes.txt'), 'the author\'s\n'); run(seed, 'add', 'notes.txt'); f.commit(seed, 'pr 1 notes');
  run(seed, 'rm', '-q', 'notes.txt'); f.commit(seed, 'pr 1 drops notes');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const there = await addPrWorktree({ ...same(f), headOid: f.oid('feat/x') }, deps);
  fs.writeFileSync(path.join(there.path, 'notes.txt'), 'the person\'s own\n');
  run(seed, 'reset', '-q', '--hard', 'HEAD~1'); run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const was = run(there.path, 'rev-parse', 'HEAD');
  assert.deepStrictEqual(await catchUp(f, 'proj-x', f.oid('feat/x')), { ok: true, head: f.oid('feat/x'), at: was, moved: false, kept: 'changes' });
  assert.strictEqual(fs.readFileSync(path.join(there.path, 'notes.txt'), 'utf8'), 'the person\'s own\n');
  // Force-pushed (rebased) onto a head that tracks an ignored file the checkout has.
  const g = fixture();
  const gSeed = path.join(g.dir, 'seed');
  run(gSeed, 'checkout', '-q', 'feat/x');
  fs.writeFileSync(path.join(gSeed, '.gitignore'), '.env\n'); run(gSeed, 'add', '.gitignore'); g.commit(gSeed, 'pr 1 ignores .env');
  run(gSeed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const gThere = await addPrWorktree({ ...same(g), headOid: g.oid('feat/x') }, deps);
  fs.writeFileSync(path.join(gThere.path, '.env'), 'SECRET=mine\n');
  run(gSeed, 'reset', '-q', '--hard', 'main');
  fs.writeFileSync(path.join(gSeed, '.gitignore'), '.env\n'); fs.writeFileSync(path.join(gSeed, '.env'), 'SECRET=theirs\n');
  run(gSeed, 'add', '-f', '.gitignore', '.env'); g.commit(gSeed, 'pr 1 rebased, tracks .env');
  run(gSeed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const gWas = run(gThere.path, 'rev-parse', 'HEAD');
  assert.deepStrictEqual(await catchUp(g, 'proj-x', g.oid('feat/x')), { ok: true, head: g.oid('feat/x'), at: gWas, moved: false, kept: 'changes' });
  assert.strictEqual(fs.readFileSync(path.join(gThere.path, '.env'), 'utf8'), 'SECRET=mine\n');
});

test('a PR that turns a file into a directory, or back, moves a clean checkout; one with ignored files in it stays (Devin)', async () => {
  for (const [from, to] of [['cfg', 'cfg/app.yaml'], ['cfg/app.yaml', 'cfg']]) {
    const f = fixture();
    const seed = path.join(f.dir, 'seed');
    run(seed, 'checkout', '-q', 'feat/x');
    fs.mkdirSync(path.join(seed, path.dirname(from)), { recursive: true });
    fs.writeFileSync(path.join(seed, from), 'before\n'); run(seed, 'add', from); f.commit(seed, `pr 1 ${from}`);
    run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
    const there = await addPrWorktree({ ...same(f), headOid: f.oid('feat/x') }, deps);
    run(seed, 'rm', '-q', '-r', from.split('/')[0]);
    fs.mkdirSync(path.join(seed, path.dirname(to)), { recursive: true });
    fs.writeFileSync(path.join(seed, to), 'after\n'); run(seed, 'add', to); f.commit(seed, `pr 1 ${to}`);
    run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
    const head = f.oid('feat/x');
    if (to === 'cfg') {
      // The directory the PR turns into a file has an ignored file of the person's in it: it stays.
      fs.writeFileSync(path.join(f.dir, 'excludes'), 'local.yaml\n');
      run(f.project, 'config', '--local', 'core.excludesFile', path.join(f.dir, 'excludes'));
      fs.writeFileSync(path.join(there.path, 'cfg', 'local.yaml'), 'mine\n');
      assert.strictEqual(run(there.path, 'status', '--porcelain'), '', 'local.yaml is ignored');
      const was = run(there.path, 'rev-parse', 'HEAD');
      assert.deepStrictEqual(await catchUp(f, 'proj-x', head), { ok: true, head, at: was, moved: false, kept: 'changes' });
      assert.strictEqual(fs.readFileSync(path.join(there.path, 'cfg', 'local.yaml'), 'utf8'), 'mine\n');
      fs.rmSync(path.join(there.path, 'cfg', 'local.yaml'));
    }
    assert.strictEqual((await catchUp(f, 'proj-x', head)).moved, true, `${from} → ${to}`);
    assert.strictEqual(run(there.path, 'rev-parse', 'HEAD'), head);
    assert.strictEqual(fs.readFileSync(path.join(there.path, to), 'utf8'), 'after\n');
  }
});

test('a PR that turns a tracked symlink into a directory moves a clean checkout, whatever the link points at (Devin)', async () => {
  const f = fixture();
  const seed = path.join(f.dir, 'seed');
  run(seed, 'checkout', '-q', 'feat/x');
  // cfg -> . : the checkout's own root, its .git in it.
  fs.symlinkSync('.', path.join(seed, 'cfg')); run(seed, 'add', 'cfg'); f.commit(seed, 'pr 1 cfg link');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const there = await addPrWorktree({ ...same(f), headOid: f.oid('feat/x') }, deps);
  assert.ok(fs.lstatSync(path.join(there.path, 'cfg')).isSymbolicLink());
  run(seed, 'rm', '-q', 'cfg');
  fs.mkdirSync(path.join(seed, 'cfg')); fs.writeFileSync(path.join(seed, 'cfg', 'app.yaml'), 'after\n');
  run(seed, 'add', 'cfg/app.yaml'); f.commit(seed, 'pr 1 cfg dir');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const head = f.oid('feat/x');
  assert.strictEqual((await catchUp(f, 'proj-x', head)).moved, true);
  assert.strictEqual(run(there.path, 'rev-parse', 'HEAD'), head);
  assert.strictEqual(fs.readFileSync(path.join(there.path, 'cfg', 'app.yaml'), 'utf8'), 'after\n');
  assert.ok(fs.existsSync(path.join(there.path, '.git')));
});

test('a directory the PR turns into a file stays while a repository of the person\'s is in it: nested or a submodule (Devin)', async () => {
  for (const kind of ['nested', 'submodule']) {
    const f = fixture();
    const seed = path.join(f.dir, 'seed');
    run(seed, 'checkout', '-q', 'feat/x');
    fs.mkdirSync(path.join(seed, 'cfg'));
    fs.writeFileSync(path.join(seed, 'cfg', 'app.yaml'), 'before\n'); run(seed, 'add', 'cfg/app.yaml');
    const sub = path.join(f.dir, 'subrepo');
    if (kind === 'submodule') {
      // A submodule at cfg/sub, at the commit its gitlink names, so the outer checkout reads clean.
      run(f.dir, 'init', '-q', '-b', 'main', sub);
      fs.writeFileSync(path.join(sub, 'lib.txt'), 'lib\n'); run(sub, 'add', 'lib.txt'); f.commit(sub, 'lib');
      run(seed, 'update-index', '--add', '--cacheinfo', `160000,${run(sub, 'rev-parse', 'HEAD')},cfg/sub`);
    }
    f.commit(seed, 'pr 1 cfg');
    run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
    const there = await addPrWorktree({ ...same(f), headOid: f.oid('feat/x') }, deps);
    // The person's work in a repository in cfg/ that the outer checkout doesn't see: a commit in a repository they
    // made there (all in cfg/.git), or notes in the submodule.
    const repo = path.join(there.path, 'cfg', kind === 'submodule' ? 'sub' : '');
    if (kind === 'submodule') {
      fs.rmSync(repo, { recursive: true, force: true }); execFileSync('git', ['clone', '-q', sub, repo], { env });
      fs.writeFileSync(path.join(repo, 'notes.txt'), 'mine\n');
    } else { run(repo, 'init', '-q'); run(repo, 'add', 'app.yaml'); f.commit(repo, 'mine'); }
    // What the catch-up reads of the outer checkout is clean: no tracked change, nothing untracked or ignored in cfg/.
    assert.strictEqual(run(there.path, 'status', '--porcelain', '--untracked-files=no'), '', kind);
    assert.strictEqual(run(there.path, 'ls-files', '--others', '--directory', '--', 'cfg'), '', kind);
    run(seed, 'rm', '-q', '-r', '--cached', 'cfg');
    fs.rmSync(path.join(seed, 'cfg'), { recursive: true, force: true });
    fs.writeFileSync(path.join(seed, 'cfg'), 'after\n'); run(seed, 'add', 'cfg'); f.commit(seed, 'pr 1 cfg is a file');
    run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
    const head = f.oid('feat/x');
    const was = run(there.path, 'rev-parse', 'HEAD');
    assert.deepStrictEqual(await catchUp(f, 'proj-x', head), { ok: true, head, at: was, moved: false, kept: 'changes' }, kind);
    if (kind === 'submodule') assert.strictEqual(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'mine\n');
    else assert.strictEqual(run(repo, 'log', '-1', '--format=%s'), 'mine');
  }
});

test('a catch-up leaves work alone: commits on top, changed files', async () => {
  const f = fixture();
  const first = await addPrWorktree(same(f), deps);
  // Ahead of the head (an unpushed commit): kept.
  f.commit(first.path, 'unpushed');
  const ahead = run(first.path, 'rev-parse', 'HEAD');
  assert.deepStrictEqual(await catchUp(f, 'proj-x', f.oid('feat/x')), { ok: true, head: f.oid('feat/x'), at: ahead, moved: false, kept: 'ahead' });
  // Behind the head, with a tracked file changed: kept, the change too.
  const g = fixture();
  const seed = path.join(g.dir, 'seed');
  run(seed, 'checkout', '-q', 'feat/x');
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n'); run(seed, 'add', 'a.txt'); g.commit(seed, 'pr 1 file');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  const there = await addPrWorktree({ ...same(g), headOid: g.oid('feat/x') }, deps);
  fs.writeFileSync(path.join(there.path, 'a.txt'), 'edited\n');
  const was = run(there.path, 'rev-parse', 'HEAD');
  const head = push(g, 'pr 1 more');
  assert.deepStrictEqual(await catchUp(g, 'proj-x', head), { ok: true, head, at: was, moved: false, kept: 'changes' });
  assert.strictEqual(fs.readFileSync(path.join(there.path, 'a.txt'), 'utf8'), 'edited\n');
});

test('a catch-up touches only a pull request\'s worktree, and only at the head GitHub named', async () => {
  const f = fixture();
  // The person's own worktree (unmarked, and marked own): never moved, even onto the PR.
  run(f.project, 'worktree', 'add', '-q', '-b', 'mine', path.join(f.project, '.worktrees', 'mine'), 'origin/main');
  await assert.rejects(catchUp(f, 'mine', f.oid('feat/x')), /not a pull request's checkout/);
  run(f.project, 'config', '--local', 'branch.mine.termagCheckout', 'own');
  await assert.rejects(catchUp(f, 'mine', f.oid('feat/x')), /not a pull request's checkout/);
  assert.strictEqual(run(path.join(f.project, '.worktrees', 'mine'), 'rev-parse', 'HEAD'), run(f.project, 'rev-parse', 'origin/main'));
  // No worktree there, a detached one, the main checkout's name.
  await assert.rejects(catchUp(f, 'nothing', f.oid('feat/x')), /no worktree/);
  run(f.project, 'worktree', 'add', '-q', '--detach', path.join(f.project, '.worktrees', 'loose'), 'origin/main');
  await assert.rejects(catchUp(f, 'loose', f.oid('feat/x')), /not on a branch/);
  const never = { execFile: () => { throw new Error('ran git'); } };
  await assert.rejects(catchUpPrWorktree({ projectDir: f.project, worktreeName: 'main', number: 1, headOid: f.oid('feat/x') }, never), /worktreeName/);
  await assert.rejects(catchUpPrWorktree({ projectDir: f.project, worktreeName: '../x', number: 1, headOid: f.oid('feat/x') }, never), /worktreeName/);
  await assert.rejects(catchUpPrWorktree({ projectDir: f.project, worktreeName: 'proj-x', number: 0, headOid: f.oid('feat/x') }, never), /number/);
  await assert.rejects(catchUpPrWorktree({ projectDir: f.project, worktreeName: 'proj-x', number: 1, headOid: 'abc' }, never), /headOid/);
  // A head pull/<n>/head isn't (GitHub moved again, or the wrong repository): nothing moves.
  const first = await addPrWorktree(same(f), deps);
  const was = run(first.path, 'rev-parse', 'HEAD');
  push(f, 'pr 1 c');
  await assert.rejects(catchUp(f, 'proj-x', f.oid('main')), /not the PR's head/);
  assert.strictEqual(run(first.path, 'rev-parse', 'HEAD'), was);
});

test('a catch-up runs no hook the PR carries, every git call with hooks off', async () => {
  const f = fixture();
  const seed = path.join(f.dir, 'seed');
  const ran = path.join(f.dir, 'ran');
  const first = await addPrWorktree(same(f), deps);
  // The new head commits hooks/ that a relative core.hooksPath would run, in a fast-forward and in a reset.
  run(seed, 'checkout', '-q', 'feat/x');
  fs.mkdirSync(path.join(seed, 'hooks'));
  for (const hook of ['post-checkout', 'post-merge', 'reference-transaction']) {
    fs.writeFileSync(path.join(seed, 'hooks', hook), `#!/bin/sh\necho ${hook} >> '${ran}'\n`, { mode: 0o755 });
  }
  run(seed, 'add', 'hooks'); f.commit(seed, 'pr 1 hooks');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  run(f.project, 'config', 'core.hooksPath', 'hooks');
  const args = [];
  const spy = { execFile: (cmd, a, opts) => { args.push(a); return deps.execFile(cmd, a, opts); } };
  assert.strictEqual((await catchUpPrWorktree({ projectDir: f.project, worktreeName: 'proj-x', number: 1, headOid: f.oid('feat/x') }, spy)).moved, true);
  run(seed, 'reset', '-q', '--hard', 'main'); f.commit(seed, 'pr 1 rebased');
  run(seed, 'push', '-q', '-f', 'origin', 'feat/x:refs/pull/1/head');
  assert.strictEqual((await catchUpPrWorktree({ projectDir: f.project, worktreeName: 'proj-x', number: 1, headOid: f.oid('feat/x') }, spy)).moved, true);
  assert.strictEqual(run(first.path, 'rev-parse', 'HEAD'), f.oid('feat/x'));
  assert.strictEqual(fs.existsSync(ran), false, fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '');
  assert.ok(args.length > 0 && args.every(a => a.slice(2, 4).join(' ') === '-c core.hooksPath=/dev/null'), 'no git call runs a hook');
});
