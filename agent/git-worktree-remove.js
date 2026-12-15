'use strict';
/**
 * The worktree half of the `git-worktree-remove` RPC (agent.js), idempotent:
 * a worktree that is already gone is removed, not an error. The backend turns
 * any failure here into a 409 before it deletes the Workstream row, and the
 * automation sweep (backend services/automations/scheduler.ts
 * retireBeyondKeep) asks again on its next tick, so a worktree git can no
 * longer remove was asked about once a minute, forever (Dec 2026: ~2.2k
 * failed `git-worktree-remove` calls a week on three boxes).
 *
 * "Already gone" is either of:
 * - the directory is not there (removed by hand, or by a `git worktree remove`
 *   run outside termag): git's stale record is pruned. A path we cannot stat
 *   for any other reason (permission denied, I/O error) is not "gone": it may
 *   still hold the checkout, and the caller must not delete the Workstream.
 * - the directory is there but git says it "is not a working tree": git has
 *   no record of it, usually because an earlier remove dropped the record and
 *   then failed to delete every file. git's records are pruned, and the
 *   directory is deleted only when we can attribute it to our own worktree: it
 *   is empty, or its `.git` is a FILE pointing into `projectDir`'s worktree
 *   metadata for a record git no longer has (`staleWorktreeKind`). A `.git`
 *   directory is a repository of its own, and a gitfile that still resolves is
 *   a live worktree; both stay, with the files around them, even with force:
 *   a replacement checkout at the old path is not ours to delete. `leftover`
 *   says a directory stayed; the worktree itself is gone either way.
 *
 * A prune that fails (the main checkout is gone too) does not fail the
 * removal: there is then no record left to prune.
 *
 * Every git call is an argument list. Nothing here is parsed by a shell.
 */

const fsDefault = require('fs');
const path = require('path');

const GIT_TIMEOUT_MS = 30_000;

/** git's message for a path it has no worktree record of. */
const NOT_A_WORKING_TREE = /is not a working tree/;

async function prune(execFile, projectDir) {
  try {
    await execFile('git', ['-C', projectDir, 'worktree', 'prune'], { timeout: GIT_TIMEOUT_MS });
    return null;
  } catch (err) {
    return lastLine(err);
  }
}

function lastLine(err) {
  const lines = String((err && (err.stderr || err.message)) || '').trim().split('\n').map(l => l.trim()).filter(Boolean);
  return lines.pop() || null;
}

/** The absolute path a `.git` file points at, or null when it is not a gitfile. */
function gitdirOf(fs, gitPath) {
  let text;
  try { text = fs.readFileSync(gitPath, 'utf8'); } catch { return null; }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  return match ? path.resolve(path.dirname(gitPath), match[1]) : null;
}

/**
 * `p` with the symlinks in its existing part resolved, or null when that cannot be determined. The target of a stale
 * record is gone, so only its existing parents can be resolved. A project directory may be a symlink
 * (docs/agents/gotchas.md "Project dir symlinks"): git writes a worktree's record from the repository it opens, so the
 * canonical path is what it wrote, and comparing that to a symlinked project path would reject our own marker
 * (Devin, #2622).
 */
function canonicalPath(fs, p) {
  let head = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) return null; // cannot tell: fail closed
      const parent = path.dirname(head);
      if (parent === head) return null;
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

/** Whether `p` is there, reading any error but absence (an unreadable parent) as "cannot tell, so it may be". */
function maybeExists(fs, p) {
  try { fs.statSync(p); return true; } catch (err) {
    return !(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
  }
}

/**
 * What is left at `dir`, which git says is not a working tree: `'empty'`, `'stale'` (only the `.git` file that pointed
 * at a record git has dropped: an earlier remove's leftovers), `'stale-with-files'` (the same marker, plus files), or
 * null when it cannot be attributed to our worktree. A `.git` directory is a repository of its own; a gitfile whose
 * target still exists is a live worktree; files with no marker are someone else's. None of those may be deleted (Devin:
 * a replacement checkout at an old worktree path is not proof of a stale one).
 */
function staleWorktreeKind(fs, projectDir, dir) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch (err) {
    // It vanished between the stat and here: nothing left to delete. Anything else (unreadable) leaves it in place.
    return err && err.code === 'ENOENT' ? 'empty' : null;
  }
  if (entries.length === 0) return 'empty';
  if (!entries.includes('.git')) return null;
  let stat;
  try { stat = fs.lstatSync(path.join(dir, '.git')); } catch { return null; }
  if (!stat.isFile()) return null;
  const gitdir = gitdirOf(fs, path.join(dir, '.git'));
  if (!gitdir) return null;
  const canonicalGitdir = canonicalPath(fs, gitdir);
  const metadata = canonicalPath(fs, path.join(projectDir, '.git', 'worktrees'));
  if (!canonicalGitdir || !metadata) return null;
  if (canonicalGitdir !== metadata && !canonicalGitdir.startsWith(metadata + path.sep)) return null;
  // Absence, not an unreadable parent: a record we cannot read may still be live, and the directory is not ours to delete.
  if (maybeExists(fs, gitdir)) return null;
  return entries.length === 1 ? 'stale' : 'stale-with-files';
}

/**
 * Whether `dir` is there, by a stat that tells "absent" from "cannot tell". Per Devin (#2622): `existsSync` answers
 * false for a path behind a directory we cannot traverse, and removing the Workstream on that answer would destroy a
 * checkout that is still there.
 */
async function present(fs, dir) {
  try {
    await fs.promises.stat(dir);
    return true;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return false;
    throw err;
  }
}

/**
 * Remove the worktree at `worktreePath` of the repository at `projectDir`.
 * Resolves `{ alreadyRemoved, leftover, pruneError }`: `alreadyRemoved` when git
 * had nothing to remove, `leftover` the path of a directory left on disk (see
 * above) or null. Rejects only when git refuses a worktree it does know
 * (uncommitted changes without force, a locked worktree, …), with git's error,
 * or when `worktreePath` cannot be stat'ed for a reason other than absence.
 */
async function removeGitWorktree({ projectDir, worktreePath, force }, deps = {}) {
  const fs = deps.fs || fsDefault;
  const execFile = deps.execFile;
  if (!(await present(fs, worktreePath))) {
    const pruneError = await prune(execFile, projectDir);
    return { alreadyRemoved: true, leftover: null, pruneError };
  }
  try {
    await execFile('git', ['-C', projectDir, 'worktree', 'remove', ...(force ? ['--force'] : []), worktreePath], { timeout: GIT_TIMEOUT_MS });
    return { alreadyRemoved: false, leftover: null, pruneError: null };
  } catch (err) {
    const text = `${(err && err.stderr) || ''}\n${(err && err.message) || ''}`;
    if (!NOT_A_WORKING_TREE.test(text)) throw err;
  }
  // Before the prune: a record that is still there (a worktree moved by hand, whose metadata git is about to drop) makes
  // the pointer live, and the directory not ours to delete.
  const kind = staleWorktreeKind(fs, projectDir, worktreePath);
  const pruneError = await prune(execFile, projectDir);
  let leftover = worktreePath;
  // A verified own leftover with files may hold uncommitted work: force is what discards that, as `worktree remove
  // --force` would. Unverified contents stay whatever the caller asked.
  if (kind === 'empty' || kind === 'stale' || (kind === 'stale-with-files' && force)) {
    try {
      await fs.promises.rm(worktreePath, { recursive: true, force: true });
      leftover = null;
    } catch { /* a file the user can't delete: the directory stays, and leftover says so */ }
  }
  return { alreadyRemoved: true, leftover, pruneError };
}

module.exports = { removeGitWorktree, NOT_A_WORKING_TREE };
