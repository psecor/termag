'use strict';
// Run with: node --test agent/
//
// Mirrors backend/src/services/gitRepo.test.ts. The two implementations are
// duplicated by hand (the agent ships standalone), so both carry their own
// coverage of the same contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const { exec } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureInitialCommit, ensureProjectRepo, gitInit, hasCommits, INITIAL_COMMIT_MESSAGE } = require('./git-repo');

const execAsync = promisify(exec);

// Throwaway root per test, with git pointed at a blank config so the machine's
// own identity (or lack of one) can't change the outcome.
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'termag-gitrepo-'));
  fs.writeFileSync(path.join(root, 'gitconfig'), '');
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
  process.env.GIT_CONFIG_SYSTEM = '/dev/null';
  return root;
}

async function freshProject(root, name = 'proj') {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  await execAsync(`git init ${dir}`);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# proj\n');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '@AGENTS.md\n');
  return dir;
}

test('initial commit is what makes a worktree possible in a fresh project', async () => {
  const root = mkRoot();
  const dir = await freshProject(root);

  // The bug: branching off a new project fails on the unborn HEAD.
  await assert.rejects(
    execAsync(`git -C ${dir} worktree add -b feature ${dir}/.worktrees/feature HEAD`)
  );

  assert.equal(await ensureInitialCommit(dir), 'created');

  await execAsync(`git -C ${dir} worktree add -b feature ${dir}/.worktrees/feature HEAD`);
  const { stdout } = await execAsync(`git -C ${dir}/.worktrees/feature rev-parse --abbrev-ref HEAD`);
  assert.equal(stdout.trim(), 'feature');
});

test('initial commit carries the seeded wiki files and a termag fallback identity', async () => {
  const root = mkRoot();
  const dir = await freshProject(root);
  await ensureInitialCommit(dir);

  const { stdout: files } = await execAsync(`git -C ${dir} show --name-only --format= HEAD`);
  assert.deepEqual(files.split('\n').map(s => s.trim()).filter(Boolean).sort(), ['AGENTS.md', 'CLAUDE.md']);

  const { stdout: subject } = await execAsync(`git -C ${dir} log -1 --format=%s`);
  assert.equal(subject.trim(), INITIAL_COMMIT_MESSAGE);

  const { stdout: author } = await execAsync(`git -C ${dir} log -1 --format='%an <%ae>'`);
  assert.equal(author.trim(), 'termag <termag@localhost>');
});

test('initial commit is idempotent and never rewrites existing history', async () => {
  const root = mkRoot();
  const dir = await freshProject(root);
  await ensureInitialCommit(dir);
  const { stdout: first } = await execAsync(`git -C ${dir} rev-parse HEAD`);

  assert.equal(await ensureInitialCommit(dir), 'existing');

  const { stdout: second } = await execAsync(`git -C ${dir} rev-parse HEAD`);
  assert.equal(second.trim(), first.trim());
});

// A project created with no agent workflow never reaches tmux-create, so
// init-wiki is the only thing that can make its dir a repo.
test('a dir that was never git init-ed becomes a repo with a commit', async () => {
  const root = mkRoot();
  const dir = path.join(root, 'never-inited');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# proj\n');

  assert.equal(await ensureProjectRepo(dir), 'created');

  await execAsync(`git -C ${dir} worktree add -b feature ${dir}/.worktrees/feature HEAD`);
  const { stdout } = await execAsync(`git -C ${dir} show --name-only --format= HEAD`);
  assert.equal(stdout.trim(), 'AGENTS.md');
});

test('a dir that is not a repo root is left alone', async () => {
  const root = mkRoot();

  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(await ensureInitialCommit(plain), 'skipped');

  // Nested inside an unrelated repo: committing would land in the outer repo.
  const outer = path.join(root, 'outer');
  fs.mkdirSync(outer, { recursive: true });
  await execAsync(`git init ${outer}`);
  const nested = path.join(outer, 'projects', 'proj');
  fs.mkdirSync(nested, { recursive: true });

  assert.equal(await ensureInitialCommit(nested), 'skipped');
  assert.equal(await hasCommits(outer), false);
});

// Start empty after a failed pane checkout leaves `origin` behind with no
// commits. The clone is abandoned, so the project needs its first commit like
// any other, or it can never branch off.
test('a repo with a remote and no commits, an abandoned clone, gets its first commit', async () => {
  const root = mkRoot();
  const dir = await freshProject(root);
  await execAsync(`git -C ${dir} remote add origin https://example.invalid/repo.git`);

  assert.equal(await ensureProjectRepo(dir), 'created');
  assert.equal(await hasCommits(dir), true);
  await execAsync(`git -C ${dir} worktree add -b ws1 ${path.join(dir, '.worktrees', 'ws1')} HEAD`);
});

test('concurrent inits of one dir both succeed (init-wiki and tmux-create race)', async () => {
  for (let i = 0; i < 10; i++) {
    const dir = path.join(mkRoot(), 'proj');
    fs.mkdirSync(dir);
    await Promise.all([gitInit(dir), gitInit(dir), gitInit(dir)]);
    assert.ok(fs.existsSync(path.join(dir, '.git', 'HEAD')));
  }
});

// The race's worst case, made certain: the loser fails on "File exists" before the winner
// has written .git/HEAD, so the dir isn't a repo yet when it fails. A `git` on PATH
// fails the init that way, and runs the real one (the winner) only once gitInit has looked
// for a repo and found none, so its first check always fails (Devin, #2426), or after 5 s
// whatever happens. It says "File exists" only in the C locale, as git does in English,
// and German otherwise, with LC_ALL German here, so gitInit must ask for C. Every other
// command is git's.
test('a losing init that fails before the winner has written HEAD waits for the winner', async () => {
  const root = mkRoot();
  const dir = path.join(root, 'proj');
  fs.mkdirSync(dir);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const realGit = (await execAsync('command -v git')).stdout.trim();
  const looked = path.join(root, 'looked');
  fs.writeFileSync(path.join(bin, 'git'), [
    '#!/bin/sh',
    'if [ "$1" = init ]; then',
    `  (n=0; while [ ! -e '${looked}' ] && [ $n -lt 100 ]; do sleep 0.05; n=$((n+1)); done; exec '${realGit}' "$@") >/dev/null 2>&1 &`,
    '  why="Die Datei existiert bereits"; [ "$LC_ALL" = C ] && why="File exists"',
    `  echo "fatal: cannot copy '/usr/share/git-core/templates/info/exclude' to '$2/.git/info/exclude': $why" >&2`,
    '  exit 128',
    'fi',
    `'${realGit}' "$@"; rc=$?`,
    `case "$*" in *rev-parse*) touch '${looked}';; esac`,
    'exit $rc',
    '',
  ].join('\n'), { mode: 0o755 });
  const { PATH, LC_ALL } = process.env;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  process.env.LC_ALL = 'de_DE.UTF-8';
  try {
    await gitInit(dir);
  } finally {
    process.env.PATH = PATH;
    if (LC_ALL === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = LC_ALL;
  }
  assert.ok(fs.existsSync(path.join(dir, '.git', 'HEAD')));
});

test('gitInit still fails when the dir cannot become a repo', async () => {
  const file = path.join(mkRoot(), 'not-a-dir');
  fs.writeFileSync(file, 'x');
  await assert.rejects(gitInit(file));
});
