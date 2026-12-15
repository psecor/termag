'use strict';

/**
 * A checkout's fingerprint (chat-compact-unchanged-v1): HEAD and one git tree of the whole working tree, so two
 * fingerprints are equal only when nothing in it changed.
 *
 * The tree is written in a private index, never the checkout's, with every file `git add -A` would take, plus the
 * startup config Claude loads even where it's ignored (`.claude/`, `.mcp.json`, pi's `.pi/`; chat-runner.js
 * STARTUP_CONFIG_PATHS, a local settings file included). A file edited, added or removed anywhere, a commit, a
 * checkout or a pull: each changes the fingerprint. That index starts with HEAD's paths and no stat cache, so every
 * file is hashed from disk each time: slower on a large checkout, but nothing rests on a timestamp (Bugbot, Devin on
 * #2364). The blobs and trees hashing writes go to a private object directory that reads the checkout's own as an
 * alternate, and is removed after, so nothing is left in the checkout's object store (Devin on #2364).
 *
 * The work tree hashed is the session's own (Cursor Security Agent on #2364): the directory, from the cwd up, that
 * holds the `.git` git discovers, pinned with `--git-dir` and `--work-tree` on every call, so a `core.worktree`
 * can't point the hash at a decoy copy. Sparse checkout is off, so its patterns can't leave a file unread.
 *
 * Hashing runs nothing from the checkout (Cursor Security Agent on #2364; the lockdown gitsync's box script uses,
 * cli-go/internal/gitsync/boxscript.sh): attributes come from the empty tree, never the work tree's `.gitattributes`,
 * and no global or system attributes file is read, so no clean filter or process driver in `.git/config` is selected.
 * `.git/info/attributes`, which that doesn't hide, refuses the fingerprint when it names a filter. No hooks,
 * fsmonitor, autocrlf or auto-gc, and no GIT_* variables from the agent's own environment. A git without
 * `--attr-source` (before 2.41) fails the call, so the fingerprint is null and the compact refused.
 *
 * What the tree holds is what's on disk (Cursor Security Agent and Devin on #2364): an index entry marked
 * assume-unchanged or skip-worktree, in the checkout's index or the private one, whose file git would not read again,
 * refuses the fingerprint; what the owner staged, and how git normalized it, never changes it (the private index
 * holds HEAD's paths, not the staged blobs); and startup config that is a symlink or a gitlink, whose bytes are
 * elsewhere and not in the tree, refuses it too.
 *
 * Used by the chat runner: an unattended compact of a Full access
 * session starts Claude with the checkout's hooks, MCP commands and settings, so it runs only on the checkout its
 * owner's last attended turn ended on. What starts is then what last started with them there.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile: execFileCb } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFileCb);

/** What the agent's environment may not tell git: where the repository, index or objects are, or extra config. */
const GIT_ENV_DROPPED = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|COMMON_DIR|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_GLOBAL|ATTR_SOURCE|EXTERNAL_DIFF|EXEC_PATH)$/;

/** Whether an attributes file names a filter (a clean or process command would run), macros included. */
function namesFilter(text) {
  return String(text).split('\n').some(line => !/^\s*#/.test(line) && /(^|\s)-?!?filter(=|\s|$)/.test(line));
}

/** The most one git call may print: a checkout's whole file list (Devin on #2364: 1 MiB was a large repo's refusal). */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
/** Paths per `git add` call, to keep each command line short. */
const ADD_CHUNK = 500;

/** How long one git call may take; a checkout too slow to hash is refused, never assumed unchanged. */
const GIT_TIMEOUT_MS = 30_000;

/**
 * The checkout's fingerprint, `{ head, tree }`, or null when it can't be read (not a git checkout, no commit, git
 * failed or was too slow): a caller refuses on null.
 * `startupPaths`: the pathspecs of the startup config that count even where ignored.
 */
async function checkoutFingerprint(cwd, { startupPaths, execFile = execFileAsync, fsImpl = fs, tmpDir = os.tmpdir() } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const baseEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_ENV_DROPPED.test(k))), GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const LOCKED = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
    '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
    // The private index is written whole, never split, so nothing lands beside the checkout's index or expires there (Bugbot on #2364).
    '-c', 'core.splitIndex=false', '-c', 'splitIndex.sharedIndexExpire=never',
    // No sparse checkout: its patterns would have read-tree mark paths skip-worktree and add -A pass them by (Cursor Security Agent on #2364).
    '-c', 'core.sparseCheckout=false', '-c', 'core.sparseCheckoutCone=false', '-c', 'index.sparse=false'];
  let attrSource = null;
  let pinned = [];
  const git = async (args, extraEnv) => {
    const { stdout } = await execFile('git', ['-C', cwd, ...pinned, ...(attrSource ? [`--attr-source=${attrSource}`] : []), ...LOCKED, ...args],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, env: { ...baseEnv, ...(extraEnv || {}) } });
    return String(stdout || '').trim();
  };
  let tmp = null;
  try {
    // The session's work tree: the directory, from the cwd up, holding the .git git discovers (Cursor Security Agent on
    // #2364). Pinned on every later call, so core.worktree can't send the hash somewhere else.
    const gitDir = fsImpl.realpathSync(await git(['rev-parse', '--absolute-git-dir']));
    let top = fsImpl.realpathSync(cwd);
    for (;;) {
      let dotGit = null;
      try { dotGit = fsImpl.lstatSync(path.join(top, '.git')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (dotGit) {
        const named = dotGit.isFile()
          ? (/^gitdir: (.+)$/m.exec(fsImpl.readFileSync(path.join(top, '.git'), 'utf8')) || [])[1]
          : path.join(top, '.git');
        if (!named || fsImpl.realpathSync(path.resolve(top, named.trim())) !== gitDir) return null;
        break;
      }
      const up = path.dirname(top);
      if (up === top) return null;
      top = up;
    }
    pinned = [`--git-dir=${gitDir}`, `--work-tree=${top}`];
    // The empty tree in the checkout's own hash (sha1 or sha256): every later call takes its attributes from it.
    const empty = await git(['hash-object', '-t', 'tree', '/dev/null']);
    if (!/^[0-9a-f]{40,64}$/.test(empty)) return null;
    attrSource = empty;
    const infoAttributes = path.resolve(cwd, await git(['rev-parse', '--git-path', 'info/attributes']));
    try { if (namesFilter(fsImpl.readFileSync(infoAttributes, 'utf8'))) return null; } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const head = await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
    if (!/^[0-9a-f]{40,64}$/.test(head)) return null;
    const objects = path.resolve(cwd, await git(['rev-parse', '--git-path', 'objects']));
    tmp = fsImpl.mkdtempSync(path.join(tmpDir, 'termag-fingerprint-'));
    // Git finds no repository when the object directory it's given is missing.
    fsImpl.mkdirSync(path.join(tmp, 'objects'));
    // The checkout's objects, and the alternates it reads itself (relative ones are relative to its object dir).
    let alternates = [];
    try {
      alternates = fsImpl.readFileSync(path.join(objects, 'info', 'alternates'), 'utf8').split('\n')
        .map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => path.resolve(objects, l));
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    // A private index that starts empty: nothing of the checkout's stat cache comes with it (below).
    const env = {
      GIT_INDEX_FILE: path.join(tmp, 'index'),
      GIT_OBJECT_DIRECTORY: path.join(tmp, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects, ...alternates].join(path.delimiter),
    };
    // The checkout's own index is only read, here, for what it holds and its flags: an entry git trusts without
    // reading the file (assume-unchanged: a lowercase tag; skip-worktree: S) refuses the fingerprint.
    // The whole checkout's entries, from its top whatever the cwd: ls-files lists only the cwd's subtree otherwise.
    const tagged = (await git(['ls-files', '-v', '-z', '--full-name', '--', ':/'])).split('\0').filter(Boolean);
    if (tagged.some(line => /^[a-z]/.test(line) || line.startsWith('S '))) return null;
    const indexed = new Set(tagged.map(line => line.slice(2)));
    // HEAD's paths with no stat cache at all, so add -A hashes every file from disk: what the tree holds never
    // depends on when the checkout's index was last written, or on how a staged blob was normalized (Bugbot, Devin on #2364).
    await git(['read-tree', '--no-sparse-checkout', 'HEAD'], env);
    await git(['add', '-A'], env);
    // A file staged though ignored (git add -f) that the reset dropped, and add -A won't take again (Devin on #2364).
    const inHead = new Set((await git(['ls-files', '-z', '--full-name', '--', ':/'], env)).split('\0').filter(Boolean));
    const forced = [...indexed].filter(f => !inHead.has(f) && (() => { try { fsImpl.lstatSync(path.join(top, f)); return true; } catch { return false; } })());
    for (let i = 0; i < forced.length; i += ADD_CHUNK) {
      await git(['add', '-f', '--', ...forced.slice(i, i + ADD_CHUNK).map(f => `:(top,literal)${f}`)], env);
    }
    // The ignored startup config, by name: `git add -f` on a pathspec that matches nothing fails.
    if (startupPaths && startupPaths.length) {
      const ignored = (await git(['ls-files', '-z', '--full-name', '--others', '--ignored', '--exclude-standard', '--', ...startupPaths], env)).split('\0').filter(Boolean);
      if (ignored.length) await git(['add', '-f', '--', ...ignored.map(f => `:(top,literal)${f}`)], env);
    }
    // Startup config whose bytes are somewhere else: a symlink (its target text is all the tree holds) or a gitlink.
    if (startupPaths && startupPaths.length) {
      const staged = (await git(['ls-files', '-s', '-z', '--', ...startupPaths], env)).split('\0').filter(Boolean);
      if (staged.some(line => /^(120000|160000) /.test(line))) return null;
    }
    // Nothing in the private index may be one git passed by unread either.
    const built = (await git(['ls-files', '-v', '-z', '--full-name', '--', ':/'], env)).split('\0').filter(Boolean);
    if (built.some(line => /^[a-z]/.test(line) || line.startsWith('S '))) return null;
    const tree = await git(['write-tree'], env);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return null;
    return { head, tree };
  } catch {
    return null;
  } finally {
    if (tmp) { try { fsImpl.rmSync(tmp, { recursive: true, force: true }); } catch { /* already gone */ } }
  }
}

/** Whether a fingerprint recorded for `cwd` is the one it has now; any missing piece is a change. */
function sameCheckout(recorded, cwd, now) {
  return !!recorded && !!now && recorded.cwd === cwd && recorded.head === now.head && recorded.tree === now.tree;
}

module.exports = { checkoutFingerprint, sameCheckout, namesFilter };
