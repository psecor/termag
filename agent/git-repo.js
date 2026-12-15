// Initial-commit helper for project repos.
//
// A freshly `git init`-ed project repo has an unborn HEAD, and `git worktree
// add ... HEAD` refuses to resolve one ("invalid reference: HEAD"). Branching
// off a brand-new project therefore failed until somebody made a commit by
// hand. Creating the project's first commit at creation time removes that
// manual step.
//
// Mirror of backend/src/services/gitRepo.ts — the backend can't be imported
// here (the agent ships standalone, no build step), so the two must stay in
// sync by hand.

const { exec } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');

const execAsync = promisify(exec);

const INITIAL_COMMIT_MESSAGE = 'Initial commit';

// Seeded into every new project dir by init-wiki. Staged into the initial
// commit when they exist so the first commit carries the project's wiki files
// rather than being empty; an empty commit is still made when they don't.
const SEEDED_FILES = ['AGENTS.md', 'CLAUDE.md'];

// Used only when the host has no git identity configured (boxes get one from
// cloud-init). Without a fallback, `git commit` fails outright.
const FALLBACK_AUTHOR_NAME = 'termag';
const FALLBACK_AUTHOR_EMAIL = 'termag@localhost';

function shellEscape(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

// True only when `dir` is itself the top level of a repo. A project dir nested
// inside an unrelated repo (someone cloned termag into ~/termag/) resolves to
// that outer repo, where committing would be actively wrong.
async function isRepoRoot(dir) {
  try {
    const { stdout } = await execAsync(`git -C ${shellEscape(dir)} rev-parse --show-toplevel`);
    const [realDir, realTop] = await Promise.all([
      fs.promises.realpath(dir),
      fs.promises.realpath(stdout.trim()),
    ]);
    return realDir === realTop;
  } catch {
    return false;
  }
}

async function hasGitIdentity(dir) {
  for (const key of ['user.name', 'user.email']) {
    try {
      const { stdout } = await execAsync(`git -C ${shellEscape(dir)} config --get ${key}`);
      if (!stdout.trim()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function hasCommits(dir) {
  try {
    await execAsync(`git -C ${shellEscape(dir)} rev-parse --verify HEAD`);
    return true;
  } catch {
    return false;
  }
}

// `git init dir`, tolerating a concurrent one. A new project's init-wiki and
// tmux-create both init its dir, and the agent runs them at once; two inits
// race on copying git's templates, and the loser fails with "cannot copy
// ...: File exists" (Linux and homebrew git alike). The repo is there either
// way, so a failure that leaves `dir` a repo root is not one.
//
// The loser usually fails while the winner is still copying templates, before
// it has written .git/HEAD, so an immediate repo-root check fails too (on an
// Ubuntu host, in ~80% of collisions) and the create was reported as failed
// with the repo sitting there intact. Poll briefly for the winner to finish
// before giving up. The backend's copy (services/gitRepo.ts, services/tmux.ts)
// runs its inits one after another, so it has no such race.
const GIT_INIT_SETTLE_ATTEMPTS = 20;
const GIT_INIT_SETTLE_MS = 100;

// loser can fail before the winner has written .git/HEAD, though, when `dir`
// isn't a repo yet: so on "File exists" it waits for the winner, up to
// INIT_RACE_WAIT_MS, before calling it a failure. The backend's copy
// (services/gitRepo.ts, services/tmux.ts) runs its inits one after another, so
// it has no such race.
const INIT_RACE_WAIT_MS = 2000;
const INIT_RACE_POLL_MS = 50;

async function gitInit(dir) {
  try {
    // C locale, so the "File exists" below is git's English on any box (Devin, #2426).
    await execAsync(`git init ${shellEscape(dir)}`, { env: { ...process.env, LC_ALL: 'C' } });
  } catch (err) {
    if (await isRepoRoot(dir)) return;
    // A dir that is a file says "File exists" too, and no winner is coming.
    const isDir = await fs.promises.stat(dir).then((s) => s.isDirectory(), () => false);
    if (!isDir || !/File exists/.test(String(err.stderr || err.message))) throw err;
    const deadline = Date.now() + INIT_RACE_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, INIT_RACE_POLL_MS));
      if (await isRepoRoot(dir)) return;
    }
    throw err;
  }
}

// Make `dir` a git repo with at least one commit: `git init` unless it is
// already a repo root, then the initial commit. Idempotent.
//
// A project with no agent workflow never goes through tmux session creation,
// so this is the only thing that makes its dir a repo at all.
async function ensureProjectRepo(dir) {
  if (!(await isRepoRoot(dir))) {
    await gitInit(dir);
  }
  return ensureInitialCommit(dir);
}

// Give `dir` a first commit when it is a repo with an unborn HEAD. Returns
// 'skipped' when `dir` isn't a repo root, 'existing' when it already has
// commits, 'created' otherwise. Idempotent.
async function ensureInitialCommit(dir) {
  if (!(await isRepoRoot(dir))) return 'skipped';
  if (await hasCommits(dir)) return 'existing';
  // No check for a clone in flight here: git state can't tell one from an
  // abandoned clone (Start empty leaves `origin` and no commits). The callers
  // decide from the project's repoUrl and run this only when nothing is still
  // to be checked out; a local first commit would own the branch name the
  // pane checkout's `checkout --track` creates.
  const seeded = SEEDED_FILES.filter(f => fs.existsSync(path.join(dir, f)));
  if (seeded.length > 0) {
    // Best effort: a .gitignore that covers a seeded file makes `git add` fail,
    // which shouldn't stop the repo from getting its first commit.
    await execAsync(
      `git -C ${shellEscape(dir)} add -- ${seeded.map(shellEscape).join(' ')}`
    ).catch(() => {});
  }

  const identity = (await hasGitIdentity(dir))
    ? ''
    : ` -c user.name=${shellEscape(FALLBACK_AUTHOR_NAME)} -c user.email=${shellEscape(FALLBACK_AUTHOR_EMAIL)}`;

  // --allow-empty: the commit must happen even with nothing staged, since its
  // only job is to give HEAD something to point at.
  // --no-verify: a globally-installed pre-commit hook must not block it.
  await execAsync(
    `git -c commit.gpgsign=false${identity} -C ${shellEscape(dir)} ` +
    `commit --allow-empty --no-verify -m ${shellEscape(INITIAL_COMMIT_MESSAGE)}`
  );
  return 'created';
}

module.exports = {
  gitInit,
  ensureProjectRepo,
  ensureInitialCommit,
  hasCommits,
  INITIAL_COMMIT_MESSAGE,
  SEEDED_FILES,
};
