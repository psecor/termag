/**
 * Removing a workstream's git worktree from the orchestrator's own disk (the
 * path for projects with no box). Lives apart from the route so the real-git
 * test below can exercise it without Prisma or Slack.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'path';

const execAsync = promisify(exec);

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** There, by a stat that tells "absent" from "cannot tell": `existsSync` answers false behind a directory we cannot
 *  traverse, and removing the workstream on that answer would destroy a checkout that is still there. */
function present(dir: string): boolean {
  try {
    statSync(dir);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/** The absolute path a `.git` file points at, or null when it is not a gitfile (agent/git-worktree-remove.js's `gitdirOf`). */
function gitdirOf(gitPath: string): string | null {
  let text: string;
  try { text = readFileSync(gitPath, 'utf8'); } catch { return null; }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  return match ? path.resolve(path.dirname(gitPath), match[1]) : null;
}

/** `p` with the symlinks in its existing part resolved, or null when that cannot be determined. The target of a stale
 *  record is gone, so only its existing parents can be resolved. A project directory may be a symlink
 *  (docs/agents/gotchas.md "Project dir symlinks"): git writes the record from the repository it opens, so the canonical
 *  path is what it wrote (agent/git-worktree-remove.js's `canonicalPath` mirrors this). */
function canonicalPath(p: string): string | null {
  let head = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(head), ...tail);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = path.dirname(head);
      if (parent === head) return null;
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

/** Whether a path exists, reading any error but absence (an unreadable parent) as "cannot tell, so it may". */
function maybeExists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return !(code === 'ENOENT' || code === 'ENOTDIR');
  }
}

/**
 * What is left at `dir`, which git says is not a working tree: `'empty'`, `'stale'` (only the `.git` file that pointed
 * at a record git has dropped), `'stale-with-files'` (the same marker, plus files), or null when it cannot be attributed
 * to our worktree. A `.git` directory is a repository of its own, a gitfile whose target still exists is a live worktree,
 * and files with no marker are someone else's: none of those may be deleted. The agent's `staleWorktreeKind` mirrors
 * this.
 */
function staleWorktreeKind(projDir: string, dir: string): 'empty' | 'stale' | 'stale-with-files' | null {
  let entries: string[];
  try { entries = readdirSync(dir); } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'empty' : null;
  }
  if (entries.length === 0) return 'empty';
  if (!entries.includes('.git')) return null;
  try { if (!lstatSync(path.join(dir, '.git')).isFile()) return null; } catch { return null; }
  const gitdir = gitdirOf(path.join(dir, '.git'));
  if (!gitdir) return null;
  const canonicalGitdir = canonicalPath(gitdir);
  const metadata = canonicalPath(path.join(projDir, '.git', 'worktrees'));
  if (!canonicalGitdir || !metadata) return null;
  if (canonicalGitdir !== metadata && !canonicalGitdir.startsWith(metadata + path.sep)) return null;
  // Absence, not an unreadable parent: a record we cannot read may still be live, and the directory is not ours to delete.
  if (maybeExists(gitdir)) return null;
  return entries.length === 1 ? 'stale' : 'stale-with-files';
}

// Returns a warning string if the branch couldn't be deleted (e.g. unmerged
// work without --force); null on success or when no branch was given.
//
// A worktree directory that is already gone (removed by hand, or by a `git
// worktree remove` run outside termag) counts as removed: `git worktree
// remove` would fail with "is not a working tree", and the route treats any
// failure here as a 409 *before* deleting the Workstream row — which left an
// orphan the UI could never remove. Prune git's stale bookkeeping instead and
// go on to the branch. So does a directory git says "is not a working tree"
// (its record was dropped, its files not all deleted) when it can be
// attributed to our own worktree: it is empty, or its `.git` is a file into
// this repository's dropped worktree metadata. A `.git` directory or a live
// gitfile is someone else's checkout and stays, even with force; a stat that
// fails for anything but absence is an error, not "already gone". The agent
// RPC (`git-worktree-remove`, agent/git-worktree-remove.js) mirrors this.
export async function gitWorktreeRemoveLocal(
  projDir: string,
  worktreeName: string,
  branch: string | null,
  force: boolean,
): Promise<string | null> {
  const worktreePath = `${projDir}/.worktrees/${worktreeName}`;
  if (!present(worktreePath)) {
    await execAsync(`git -C ${shellEscape(projDir)} worktree prune`);
  } else {
    const forceFlag = force ? ' --force' : '';
    try {
      await execAsync(
        `git -C ${shellEscape(projDir)} worktree remove${forceFlag} ${shellEscape(worktreePath)}`,
      );
    } catch (err) {
      if (!/is not a working tree/.test((err as Error).message)) throw err;
      // Before the prune: a record that is still there (a worktree moved by hand, whose metadata git is about to drop)
      // makes the pointer live, and the directory not ours to delete.
      const kind = staleWorktreeKind(projDir, worktreePath);
      await execAsync(`git -C ${shellEscape(projDir)} worktree prune`).catch(() => {});
      // A verified own leftover with files may hold uncommitted work: force is what discards that. Unverified contents
      // (a replacement checkout, a `.git` directory, a live gitfile) stay whatever the caller asked.
      if (kind === 'empty' || kind === 'stale' || (kind === 'stale-with-files' && force)) {
        try { rmSync(worktreePath, { recursive: true, force: true }); } catch { /* left on disk */ }
      }
    }
  }
  if (!branch) return null;
  const flag = force ? '-D' : '-d';
  try {
    await execAsync(
      `git -C ${shellEscape(projDir)} branch ${flag} ${shellEscape(branch)}`,
    );
    return null;
  } catch (err) {
    return lastGitError((err as Error).message);
  }
}

/** The line of git's stderr to show as the warning: the last `error:` /
 *  `fatal:` line when there is one, else the last non-`hint:` line. git
 *  follows "error: the branch … is not fully merged" with advice — a bare
 *  "If you are sure you want to delete it…" line in 2.43, `hint:`-prefixed
 *  lines in newer versions — and the user should see the reason, not the advice. */
export function lastGitError(message: string): string | null {
  const lines = message.trim().split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('hint:'));
  const errors = lines.filter(l => /^(error|fatal):/.test(l));
  return (errors.length ? errors : lines).pop() ?? null;
}
