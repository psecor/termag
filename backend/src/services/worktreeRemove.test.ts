import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gitWorktreeRemoveLocal, lastGitError } from './worktreeRemove';

// Real git on a throwaway repo: the failure this guards against ("is not a
// working tree") comes from git itself, so a mocked exec would prove nothing.
const git = (dir: string, args: string) =>
  execSync(`git -C "${dir}" ${args}`, { stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).toString();

const branches = (dir: string) => git(dir, "branch --format='%(refname:short)'").trim().split('\n').sort();

describe('gitWorktreeRemoveLocal', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'termag-wt-'));
    git(dir, 'init -q -b main');
    git(dir, 'config user.email t@example.com');
    git(dir, 'config user.name t');
    writeFileSync(join(dir, 'README'), 'x\n');
    git(dir, 'add README');
    git(dir, 'commit -q -m init');
    git(dir, `worktree add -q -b feat ${join(dir, '.worktrees', 'feat')} HEAD`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('removes a live worktree and its branch', async () => {
    const warning = await gitWorktreeRemoveLocal(dir, 'feat', 'feat', true);
    expect(warning).toBeNull();
    expect(existsSync(join(dir, '.worktrees', 'feat'))).toBe(false);
    expect(branches(dir)).toEqual(['main']);
  });

  it('a worktree whose directory is already gone counts as removed: prunes, deletes the branch, no throw', async () => {
    rmSync(join(dir, '.worktrees', 'feat'), { recursive: true, force: true });
    // git still has the stale registration; `worktree remove` on it would fail.
    expect(git(dir, 'worktree list --porcelain')).toContain('.worktrees/feat');

    const warning = await gitWorktreeRemoveLocal(dir, 'feat', 'feat', true);
    expect(warning).toBeNull();
    expect(git(dir, 'worktree list --porcelain')).not.toContain('.worktrees/feat');
    expect(branches(dir)).toEqual(['main']);
  });

  it('a directory git calls "not a working tree" counts as removed: pruned, deleted when only its .git file is left', async () => {
    const wt = join(dir, '.worktrees', 'feat');
    // An earlier remove dropped git's record and left the directory behind.
    rmSync(join(dir, '.git', 'worktrees', 'feat'), { recursive: true, force: true });
    rmSync(join(wt, 'README'));
    const warning = await gitWorktreeRemoveLocal(dir, 'feat', 'feat', false);
    expect(warning).toBeNull();
    expect(existsSync(wt)).toBe(false);
    expect(branches(dir)).toEqual(['main']);
  });

  it('a "not a working tree" directory holding files stays on disk without force, and is not an error', async () => {
    const wt = join(dir, '.worktrees', 'feat');
    rmSync(join(dir, '.git', 'worktrees', 'feat'), { recursive: true, force: true });
    await expect(gitWorktreeRemoveLocal(dir, 'feat', null, false)).resolves.toBeNull();
    expect(existsSync(join(wt, 'README'))).toBe(true);
    await expect(gitWorktreeRemoveLocal(dir, 'feat', null, true)).resolves.toBeNull();
    expect(existsSync(wt)).toBe(false);
  });

  it('a replacement repository at the old path is not deleted, even with force (Devin, #2622)', async () => {
    const wt = join(dir, '.worktrees', 'feat');
    // Our record is gone and another repository now lives at the old path: its `.git` is a directory, not our marker.
    rmSync(join(dir, '.git', 'worktrees', 'feat'), { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
    mkdirSync(wt, { recursive: true });
    git(wt, 'init -q');
    writeFileSync(join(wt, 'mine.txt'), 'work\n');
    await expect(gitWorktreeRemoveLocal(dir, 'feat', null, true)).resolves.toBeNull();
    expect(existsSync(join(wt, '.git', 'HEAD'))).toBe(true);
    expect(readFileSync(join(wt, 'mine.txt'), 'utf8')).toBe('work\n');
  });

  it('a stale marker is recognised through a symlinked project path (Devin, #2622)', async () => {
    // docs/agents/gotchas.md "Project dir symlinks": git writes the record from the repository it opens, so the marker
    // names the canonical path while the project row holds the symlink.
    const holder = mkdtempSync(join(tmpdir(), 'termag-wt-alias-'));
    const alias = join(holder, 'project');
    symlinkSync(dir, alias);
    const wt = join(alias, '.worktrees', 'sym');
    git(alias, `worktree add -q -b sym ${wt} HEAD`);
    expect(readFileSync(join(wt, '.git'), 'utf8')).toContain(join(dir, '.git'));
    rmSync(join(dir, '.git', 'worktrees', 'sym'), { recursive: true, force: true });
    rmSync(join(wt, 'README'));
    try {
      await expect(gitWorktreeRemoveLocal(alias, 'sym', null, false)).resolves.toBeNull();
      expect(existsSync(wt)).toBe(false);
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it('a gitfile whose worktree record still exists is a live worktree, left even with force', async () => {
    const other = join(dir, '.worktrees', 'other');
    git(dir, `worktree add -q -b other ${other} HEAD`);
    const copy = join(dir, '.worktrees', 'copy');
    mkdirSync(copy);
    writeFileSync(join(copy, '.git'), `gitdir: ${join(dir, '.git', 'worktrees', 'other')}\n`);
    await expect(gitWorktreeRemoveLocal(dir, 'copy', null, true)).resolves.toBeNull();
    expect(existsSync(join(copy, '.git'))).toBe(true);
    expect(git(dir, 'worktree list --porcelain')).toContain('.worktrees/other');
  });

  it('a "not a working tree" directory with no marker is left, even with force', async () => {
    const wt = join(dir, '.worktrees', 'feat');
    rmSync(join(dir, '.git', 'worktrees', 'feat'), { recursive: true, force: true });
    rmSync(join(wt, '.git'));
    writeFileSync(join(wt, 'notes.md'), 'theirs\n');
    await expect(gitWorktreeRemoveLocal(dir, 'feat', null, true)).resolves.toBeNull();
    expect(readFileSync(join(wt, 'notes.md'), 'utf8')).toBe('theirs\n');
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)('a worktree path we cannot traverse is an error, not "already gone" (Devin, #2622)', async () => {
    const parent = join(dir, '.worktrees');
    execSync(`chmod 000 "${parent}"`);
    try {
      await expect(gitWorktreeRemoveLocal(dir, 'feat', null, false)).rejects.toThrow(/EACCES|permission denied/);
    } finally {
      execSync(`chmod 755 "${parent}"`);
    }
  });

  it('a live worktree with uncommitted changes is still refused without force', async () => {
    writeFileSync(join(dir, '.worktrees', 'feat', 'dirty'), 'y\n');
    await expect(gitWorktreeRemoveLocal(dir, 'feat', 'feat', false)).rejects.toThrow();
    expect(existsSync(join(dir, '.worktrees', 'feat'))).toBe(true);
  });

  it('an unmerged branch left behind without force is a warning, not an error', async () => {
    writeFileSync(join(dir, '.worktrees', 'feat', 'f'), 'z\n');
    git(join(dir, '.worktrees', 'feat'), 'add f');
    git(join(dir, '.worktrees', 'feat'), 'commit -q -m work');
    const warning = await gitWorktreeRemoveLocal(dir, 'feat', 'feat', false);
    expect(warning).toMatch(/not fully merged/);
    expect(branches(dir)).toEqual(['feat', 'main']);
  });
});

describe('lastGitError', () => {
  it('skips the hint lines newer git appends after the real error', () => {
    const msg = [
      "Command failed: git -C '/p' branch -d feat",
      "error: the branch 'feat' is not fully merged",
      'hint: If you are sure you want to delete it, run \'git branch -D feat\'',
      'hint: Disable this message with "git config set advice.forceDeleteBranch false"',
      '',
    ].join('\n');
    expect(lastGitError(msg)).toBe("error: the branch 'feat' is not fully merged");
    expect(lastGitError('fatal: boom\n')).toBe('fatal: boom');
    expect(lastGitError('   ')).toBeNull();
  });
  it('git 2.43 puts the advice on a bare line after the error', () => {
    const msg = "Command failed: git branch -d feat\nerror: the branch 'feat' is not fully merged.\nIf you are sure you want to delete it, run 'git branch -D feat'\n";
    expect(lastGitError(msg)).toBe("error: the branch 'feat' is not fully merged.");
  });
  it('falls back to the last line when git prints no error: prefix', () => {
    expect(lastGitError('something odd happened\nand then this\n')).toBe('and then this');
  });
});
