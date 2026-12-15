'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { removeGitWorktree } = require('./git-worktree-remove');

const run = promisify(execFile);
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
const exec = (cmd, args, opts) => run(cmd, args, { ...opts, env });
const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], { env });

async function repoWithWorktree(name = 'run-1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-remove-'));
  const project = path.join(dir, 'project');
  await run('git', ['init', '-q', '-b', 'main', project], { env });
  await git(project, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const wt = path.join(project, '.worktrees', name);
  await git(project, 'worktree', 'add', '-q', '-b', name, wt, 'HEAD');
  return { project, wt };
}

async function worktreeList(project) {
  return (await git(project, 'worktree', 'list', '--porcelain')).stdout;
}

test('removes a live worktree', async () => {
  const { project, wt } = await repoWithWorktree();
  const r = await removeGitWorktree({ projectDir: project, worktreePath: wt, force: false }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: false, leftover: null, pruneError: null });
  assert.equal(fs.existsSync(wt), false);
  assert.doesNotMatch(await worktreeList(project), /run-1/);
});

test('a missing directory is already removed, and its stale record is pruned', async () => {
  const { project, wt } = await repoWithWorktree();
  fs.rmSync(wt, { recursive: true, force: true });
  const r = await removeGitWorktree({ projectDir: project, worktreePath: wt, force: false }, { execFile: exec });
  assert.equal(r.alreadyRemoved, true);
  assert.equal(r.leftover, null);
  assert.doesNotMatch(await worktreeList(project), /run-1/);
});

test('a directory git calls "not a working tree" is already removed; one holding only a stale .git file is deleted', async () => {
  const { project, wt } = await repoWithWorktree();
  // An earlier remove dropped git's record and left the directory: only its .git pointer remains.
  fs.rmSync(path.join(project, '.git', 'worktrees', 'run-1'), { recursive: true, force: true });
  await assert.rejects(git(project, 'worktree', 'remove', wt), /is not a working tree/);
  for (const entry of fs.readdirSync(wt)) if (entry !== '.git') fs.rmSync(path.join(wt, entry), { recursive: true });
  const r = await removeGitWorktree({ projectDir: project, worktreePath: wt, force: false }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: true, leftover: null, pruneError: null });
  assert.equal(fs.existsSync(wt), false);
});

test('without force, a "not a working tree" directory with files in it is left on disk and reported, not an error', async () => {
  const { project, wt } = await repoWithWorktree();
  fs.rmSync(path.join(project, '.git', 'worktrees', 'run-1'), { recursive: true, force: true });
  fs.writeFileSync(path.join(wt, 'notes.txt'), 'mine');
  const r = await removeGitWorktree({ projectDir: project, worktreePath: wt, force: false }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: true, leftover: wt, pruneError: null });
  assert.equal(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf8'), 'mine');
});

test('with force, a "not a working tree" directory is deleted with its files', async () => {
  const { project, wt } = await repoWithWorktree();
  fs.rmSync(path.join(project, '.git', 'worktrees', 'run-1'), { recursive: true, force: true });
  fs.writeFileSync(path.join(wt, 'notes.txt'), 'scratch');
  const r = await removeGitWorktree({ projectDir: project, worktreePath: wt, force: true }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: true, leftover: null, pruneError: null });
  assert.equal(fs.existsSync(wt), false);
});

test('a replacement repository at the old path is never deleted, even with force (Devin, #2622)', async () => {
  const { project, wt } = await repoWithWorktree();
  fs.rmSync(path.join(project, '.git', 'worktrees', 'run-1'), { recursive: true, force: true });
  fs.rmSync(wt, { recursive: true, force: true });
  // Someone initialized another repository where the worktree used to be: its `.git` is a directory, not our marker.
  await run('git', ['init', '-q', wt], { env });
  fs.writeFileSync(path.join(wt, 'mine.txt'), 'work');
  const r = await removeGitWorktree({ projectDir: project, worktreePath: wt, force: true }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: true, leftover: wt, pruneError: null });
  assert.equal(fs.existsSync(path.join(wt, '.git', 'HEAD')), true);
  assert.equal(fs.readFileSync(path.join(wt, 'mine.txt'), 'utf8'), 'work');
});

test('a gitfile whose worktree record still exists is a live worktree, not a stale leftover, and is left even with force', async () => {
  const { project } = await repoWithWorktree('run-1');
  // A second, live worktree: its record must survive the prune, so the copy's pointer is not "stale".
  const other = path.join(project, '.worktrees', 'run-2');
  await git(project, 'worktree', 'add', '-q', '-b', 'run-2', other, 'HEAD');
  const copy = path.join(project, '.worktrees', 'copy');
  fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy, '.git'), `gitdir: ${path.join(project, '.git', 'worktrees', 'run-2')}\n`);
  const r = await removeGitWorktree({ projectDir: project, worktreePath: copy, force: true }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: true, leftover: copy, pruneError: null });
  assert.equal(fs.existsSync(path.join(copy, '.git')), true);
  assert.match(await worktreeList(project), /run-2/);
});

test('a stale marker is recognised through a symlinked project path (Devin, #2622)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-remove-'));
  const real = path.join(dir, 'repo');
  await run('git', ['init', '-q', '-b', 'main', real], { env });
  await git(real, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const alias = path.join(dir, 'project');
  fs.symlinkSync(real, alias);
  // Created through the symlink, as the agent does: git writes the record from the repository it actually opens.
  const wt = path.join(alias, '.worktrees', 'run-1');
  await git(alias, 'worktree', 'add', '-q', '-b', 'run-1', wt, 'HEAD');
  const marker = fs.readFileSync(path.join(wt, '.git'), 'utf8');
  assert.ok(marker.includes(real), `the marker should name the canonical repository, got ${marker}`);
  // An earlier remove dropped the record; the marker left behind points at the canonical path, not the alias.
  fs.rmSync(path.join(real, '.git', 'worktrees', 'run-1'), { recursive: true, force: true });
  const r = await removeGitWorktree({ projectDir: alias, worktreePath: wt, force: false }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: true, leftover: null, pruneError: null });
  assert.equal(fs.existsSync(wt), false);
});

test('a record we cannot read is not treated as dropped, even with force (Bugbot, #2622)', async () => {
  const { project, wt } = await repoWithWorktree();
  fs.rmSync(path.join(project, '.git', 'worktrees', 'run-1'), { recursive: true, force: true });
  fs.writeFileSync(path.join(wt, 'notes.txt'), 'work');
  // `stat` of the dropped record answers EACCES, not ENOENT: it may still be there, so the directory is not ours to delete.
  const metadata = path.join(project, '.git', 'worktrees', 'run-1');
  const fsWithUnreadableRecord = {
    ...fs,
    statSync: (p, ...rest) => {
      if (String(p) === metadata) {
        const err = new Error(`EACCES: permission denied, stat '${p}'`);
        err.code = 'EACCES';
        throw err;
      }
      return fs.statSync(p, ...rest);
    },
  };
  const r = await removeGitWorktree(
    { projectDir: project, worktreePath: wt, force: true },
    { execFile: exec, fs: fsWithUnreadableRecord },
  );
  assert.deepEqual(r, { alreadyRemoved: true, leftover: wt, pruneError: null });
  assert.equal(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf8'), 'work');
});

test('a "not a working tree" directory with no marker is not deleted, even with force (its files are not ours to judge)', async () => {
  const { project, wt } = await repoWithWorktree();
  fs.rmSync(path.join(project, '.git', 'worktrees', 'run-1'), { recursive: true, force: true });
  fs.rmSync(path.join(wt, '.git'));
  fs.writeFileSync(path.join(wt, 'notes.txt'), 'someone else');
  const r = await removeGitWorktree({ projectDir: project, worktreePath: wt, force: true }, { execFile: exec });
  assert.deepEqual(r, { alreadyRemoved: true, leftover: wt, pruneError: null });
  assert.equal(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf8'), 'someone else');
});

test('a worktree path we cannot traverse is an error, not "already removed" (Devin, #2622)', { skip: process.getuid && process.getuid() === 0 }, async () => {
  const { project, wt } = await repoWithWorktree();
  const parent = path.join(project, '.worktrees');
  fs.chmodSync(parent, 0o000);
  try {
    await assert.rejects(
      removeGitWorktree({ projectDir: project, worktreePath: wt, force: false }, { execFile: exec }),
      /EACCES/,
    );
  } finally {
    fs.chmodSync(parent, 0o755);
  }
});

test("git's refusal of a worktree it knows still fails: uncommitted changes without force", async () => {
  const { project, wt } = await repoWithWorktree();
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'x');
  await assert.rejects(
    removeGitWorktree({ projectDir: project, worktreePath: wt, force: false }, { execFile: exec }),
    /modified or untracked files/,
  );
  assert.equal(fs.existsSync(path.join(wt, 'dirty.txt')), true);
});

test('a missing worktree whose main checkout is gone too is removed, with the prune failure reported', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-remove-'));
  const project = path.join(dir, 'gone');
  const r = await removeGitWorktree({ projectDir: project, worktreePath: path.join(project, '.worktrees', 'x'), force: false }, { execFile: exec });
  assert.equal(r.alreadyRemoved, true);
  assert.equal(r.leftover, null);
  assert.equal(typeof r.pruneError, 'string');
});
