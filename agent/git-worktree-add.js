'use strict';
/**
 * The `git worktree add -b` step of the `git-worktree-add` RPC (agent.js),
 * with the failures a box can get out of on its own handled here.
 *
 * Production (Dec 2026) saw 44% of these adds fail on a couple of boxes,
 * repeating, and the backend's telemetry kept only "AgentReplyError". The
 * shapes a box gets into, and what this does about each:
 *
 *   stale-worktree      the path is "a missing but already registered
 *                       worktree": its directory was deleted without `git
 *                       worktree remove`. Remove that one registration, then
 *                       retry once. Never a repository-wide `prune`, which
 *                       would also drop an unrelated worktree moved without
 *                       `git worktree repair` (losing its index).
 *   branch-exists       the branch is left over from an earlier worktree (or a
 *                       half-done add that made the branch and then failed).
 *                       When no live worktree holds it and its tip is already
 *                       in the start ref's history, it carries no work of its
 *                       own: reuse it and retry once. The retry attaches the
 *                       existing branch (fast-forwarded to the start when that
 *                       is a fast-forward) instead of deleting and recreating
 *                       it, so its reflog (which may be the only reference to
 *                       an abandoned commit) and its branch config survive. A
 *                       blocking registration whose directory is gone is
 *                       removed first, but only at the requested path: one at
 *                       another path is not removed because a worktree moved
 *                       with plain `mv` looks the same and would lose its
 *                       index (see branch-checked-out). Once the attach has
 *                       succeeded the reused branch's soft stamps (an `own`
 *                       mark, own bases, unattended) and a same-remote upstream
 *                       are reset; `own` goes with the fast-forward itself, so a
 *                       later attach failure cannot leave the new tip looking
 *                       own. A pr/fork marker, its source note and a pull/fork
 *                       upstream are left for markOwnCheckout: it drops them
 *                       only once this start has attested and it writes own.
 *   branch-checked-out  a live worktree at another path holds the branch. Also
 *                       a registration at another path whose directory is
 *                       missing: that is either a deleted worktree or one moved
 *                       with plain `mv`, and the two are indistinguishable to
 *                       git, so it is not cleared (the moved one still has its
 *                       files and index; `git worktree repair` reconnects it).
 *                       Not reused: the backend runs its sessions at the path
 *                       it asked for. Reported with that path.
 *   branch-diverged     the leftover branch has commits the start lacks: never
 *                       modified, reported.
 *   branch-changed      the leftover branch moved to a commit the start lacks
 *                       while it was being recovered (another writer): not
 *                       overwritten, reported; retry is safe.
 *   path-exists         a non-empty directory that is not a worktree on the
 *                       branch is at the path (git takes an empty one).
 *                       Reported, never removed. The one exception is a
 *                       half-checked-out directory this call's own add left
 *                       when it was killed at its timeout: it did not exist
 *                       before the call, git registered nothing for it, and
 *                       it has no `.git` file, so it is this attempt's partial
 *                       checkout and nothing can have adopted it.
 *   timeout             git did not finish the add within its wait. The add
 *                       runs in its own process group, so the timeout kills the
 *                       checkout child git started as well as git itself
 *                       (execFileGroup); otherwise that child would keep
 *                       writing after the cleanup below. This call's own
 *                       partial checkout (above) is cleared first, then the
 *                       failure is reported without a retry: another attempt
 *                       would outlast the caller's wait. A later add retries.
 *                       If git had registered the worktree (it does that before
 *                       it populates the files, and a post-checkout hook can
 *                       hang after the checkout), a record of the attempt is
 *                       left in the tree's git admin dir (resumePendingAdd).
 *                       The next add at the same path on the same branch and
 *                       start either finishes its ownership marking, when the
 *                       checkout is complete, or removes the half-populated
 *                       checkout this call created and adds it afresh. Neither
 *                       happens for a tree this call cannot show it created,
 *                       and a record it cannot verify now (unreadable, a
 *                       different request, or no time left) is inconclusive:
 *                       the retry neither adopts the tree nor drops the record.
 *   project-missing, not-a-repository, unborn-head, invalid-ref, git-locked,
 *   dubious-ownership   reported, with the git message.
 *
 * Each kind is recovered from once, and at most two per add: a failed add
 * makes its branch before git refuses the path, so a recovery's retry meets
 * that branch (and so did every later try on the box, before this). A
 * reported failure is an Error whose message names the cause and carries
 * git's first line (the reply's `error`; the backend's agentReplyCode turns
 * it into the span's code, agentRegistry.ts), and whose `errorCode` is one of
 * the words above, for tests and logs here. Every git call is an argument
 * list. No recovery deletes a branch or removes a registration it cannot
 * show is this add's to remove.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// Kept at the wait the tightest caller gives a standard checkout (the workspace route's
// 30 s, workspaceWorkstreams.ts); a fetching add gets a larger budget from agent.js,
// allocated from the backend's 90 s wait (routes/workstreams.ts) after the fetch. A
// longer attempt would keep working after that caller has given up and leave a worktree
// no workstream row owns (Devin, PR 2625). A killed attempt is reported after this
// call's own partial checkout is cleared, never retried, so recovery cannot outlast the
// caller either.
const ADD_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 5_000;
/** Recoveries per add: a stale registration, then the branch it left behind. */
const MAX_RECOVERIES = 2;
/** A killed registered add's record, in the linked worktree's git admin dir (resumePendingAdd). */
const PENDING_FINALIZE_FILE = 'termag-pending-finalize';

/** git's own text from a failed execFile: stderr, else the message. */
function gitText(err) {
  if (!err) return '';
  const stderr = typeof err.stderr === 'string' ? err.stderr : (err.stderr ? String(err.stderr) : '');
  return (stderr.trim() || String(err.message || '')).trim();
}

/** The first `fatal:`/`error:` line of git's text, else its first line, without the prefix. */
function firstGitLine(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  const line = lines.find(l => /^(fatal|error):/i.test(l)) || lines[0] || '';
  return line.replace(/^(fatal|error):\s*/i, '').slice(0, 300);
}

/**
 * Which known failure git's text describes, or 'unknown'. Matched on the
 * English messages git has printed since 2.17; a box's git is not localised.
 */
function classifyWorktreeAddError(text) {
  const t = String(text || '');
  if (/is a missing but (already registered|locked) worktree/i.test(t)) return 'stale-worktree';
  if (/a branch named '.*' already exists/i.test(t)) return 'branch-exists';
  if (/is already (checked out|used by worktree) at/i.test(t)) return 'branch-checked-out';
  if (/cannot change to '.*': No such file or directory/i.test(t)) return 'project-missing';
  if (/not a git repository/i.test(t)) return 'not-a-repository';
  if (/detected dubious ownership/i.test(t)) return 'dubious-ownership';
  if (/Unable to create '.*\.lock': File exists|cannot lock ref/i.test(t)) return 'git-locked';
  if (/invalid reference: HEAD\b|not a valid object name:? '?HEAD'?|unborn branch|No possible source branch/i.test(t)) return 'unborn-head';
  if (/invalid reference|not a valid object name|not a commit/i.test(t)) return 'invalid-ref';
  if (/'.*' already exists/i.test(t)) return 'path-exists';
  return 'unknown';
}

/** An Error with the cause in words and a code for telemetry. */
function addError(code, message) {
  const err = new Error(message);
  err.errorCode = code;
  return err;
}

/**
 * How long a timed-out add's process group gets to leave after SIGTERM before it
 * is SIGKILLed. The group is watched, not just timed: once every member has
 * exited this rejects immediately, so the grace is an upper bound, not a wait.
 * It was 150 ms, which SIGKILLed git mid-cleanup on a large checkout; a 3 s
 * bound left 5 of 5 late kills clean where 150 ms left 6 of 7 stuck
 * (PR 2625).
 */
const KILL_GRACE_MS = 3000;

/**
 * True when `gitFile` is a linked-worktree `.git` file whose admin dir is gone.
 *
 * A live checkout's `.git` file names an existing `.../worktrees/<name>`.
 * `git worktree add` deletes that admin dir before the files, so an add killed
 * mid-cleanup can leave a half-populated tree whose `.git` still names a dir
 * that no longer exists. That dangling file is the one shape a partial checkout
 * has a `.git` for, and `clearPartialCheckout` may clear it; a `.git` directory
 * (a real repository) or a file naming a live admin dir is never this.
 */
function gitFileDangles(gitFile) {
  let stat;
  try { stat = fs.lstatSync(gitFile); } catch { return false; }
  if (!stat.isFile()) return false;
  let text;
  try { text = fs.readFileSync(gitFile, 'utf8'); } catch { return false; }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return false;
  const target = m[1].trim();
  if (!target) return false;
  const abs = path.isAbsolute(target) ? target : path.resolve(path.dirname(gitFile), target);
  // Only a worktree admin dir: a submodule's `.git` names `modules/`, which a
  // `worktree add` here does not create, so it is not a half-made checkout.
  // Split on both separators: git writes forward slashes even on Windows.
  return abs.split(/[\\/]/).includes('worktrees') && !fs.existsSync(abs);
}

/**
 * `execFile` for the add itself: the call runs in its own process group, so its
 * timeout kills what git started too.
 *
 * `execFile`'s `timeout` signals only the `git worktree add` process it was
 * given. git populates the new directory with a child of its own (`git reset
 * --hard` in 2.43, `git checkout` in 2.56): the child is reparented when git
 * dies and keeps writing, after this call's partial-checkout cleanup has run.
 * The directory then comes back as a full checkout with no `.git` file and no
 * registration, and every later add there fails `path-exists` until someone
 * deletes it by hand (PR 2625). Detaching the add makes it a
 * process-group leader, so `process.kill(-pid, ...)` reaches git and its
 * children. SIGTERM goes out first; the group is then watched until every
 * member exits, and SIGKILL is only the fallback after a bounded grace, so the
 * timeout handler's cleanup cannot race a writer that is still alive (or
 * SIGKILL git in the middle of removing the checkout's admin dir).
 *
 * The resolved/rejected shape matches `execFile`: a timeout is an Error with
 * `killed` and `signal` set, which is how the caller recognizes a kill. Kept as
 * an injectable dep (`execFileGroup`) so tests can still drive the add with a
 * fake; the read-only git helpers keep using `execFile`.
 *
 * Spawned with `spawn`, not `execFile`: execFile passes its options through a
 * normalizer that drops `detached`, so the child stayed in the agent's own
 * process group and the group signal missed it (verified on Node 24).
 */
function execFileGroup(command, args, options = {}) {
  const { timeout, killGraceMs = KILL_GRACE_MS, maxBuffer = 1024 * 1024, ...rest } = options;
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { ...rest, detached, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;
    let graceTimer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      fn(value);
    };
    const signalGroup = (signal) => {
      try {
        // A detached child leads its own group, so the negative pid signals it
        // and everything git started. The direct child is the fallback where
        // process groups do not exist.
        if (detached && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* the group is already gone */ }
    };
    // Does anything in the add's process group still exist? Signal 0 only tests
    // for it: ESRCH means every member (git and the checkout child it started)
    // has exited, EPERM means one is there but is not ours to signal. Without a
    // detached leader the direct child is all there is to watch.
    const groupAlive = () => {
      if (detached && child.pid) {
        try { process.kill(-child.pid, 0); return true; }
        catch (e) { return e.code === 'EPERM'; }
      }
      return child.exitCode === null && child.signalCode === null;
    };
    const collect = (chunk) => {
      if (stdout.length + stderr.length > maxBuffer) {
        signalGroup('SIGKILL');
        const err = new Error(`Command failed: ${command} ${args.join(' ')}`);
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        settle(reject, err);
        return;
      }
      return chunk;
    };
    child.stdout.on('data', (chunk) => { const c = collect(chunk); if (c) stdout += c; });
    child.stderr.on('data', (chunk) => { const c = collect(chunk); if (c) stderr += c; });
    child.on('error', (err) => {
      if (timedOut) return; // the grace timer settles a timeout
      err.stdout = stdout;
      err.stderr = stderr;
      settle(reject, err);
    });
    child.on('close', (code, signal) => {
      // A timeout always rejects from the grace timer below, after SIGKILL has
      // reached the group; the child's own exit does not mean its children are
      // gone.
      if (timedOut) return;
      if (code === 0) {
        settle(resolve, { stdout, stderr });
        return;
      }
      const err = new Error(`Command failed: ${command} ${args.join(' ')}`);
      err.code = code;
      err.signal = signal;
      err.stdout = stdout;
      err.stderr = stderr;
      settle(reject, err);
    });
    if (Number.isFinite(timeout) && timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        signalGroup('SIGTERM');
        // Let the group exit on SIGTERM before escalating. git removes a
        // worktree's admin dir before its files, so a SIGKILL that lands in the
        // middle of that cleanup leaves a tree whose `.git` names a missing
        // gitdir, which then sticks at path-exists (PR 2625). When
        // every member has exited this rejects right away with SIGTERM; a group
        // that ignores SIGTERM gets SIGKILL at the grace deadline.
        const deadline = Date.now() + Math.max(0, killGraceMs);
        const waitForGroupExit = () => {
          if (settled) return;
          if (!groupAlive()) {
            const err = new Error(`Command failed: ${command} ${args.join(' ')}`);
            err.killed = true;
            err.signal = 'SIGTERM';
            err.stdout = stdout;
            err.stderr = stderr;
            settle(reject, err);
            return;
          }
          if (Date.now() >= deadline) {
            signalGroup('SIGKILL');
            const err = new Error(`Command failed: ${command} ${args.join(' ')}`);
            err.killed = true;
            err.signal = 'SIGKILL';
            err.stdout = stdout;
            err.stderr = stderr;
            settle(reject, err);
            return;
          }
          graceTimer = setTimeout(waitForGroupExit, 25);
        };
        // Poll immediately: a group that already left should not wait a tick.
        waitForGroupExit();
      }, timeout);
    }
  });
}

const DESCRIBE = {
  'stale-worktree': (o) => `${o.worktreePath} is registered as a worktree whose directory is gone, and removing its registration did not clear it`,
  'branch-exists': (o) => `branch ${o.branch} already exists`,
  'branch-checked-out': (o) => `branch ${o.branch} is already checked out in another worktree`,
  'branch-changed': (o) => `branch ${o.branch} changed while it was being recovered; try again`,
  timeout: (o) => `git did not finish adding ${o.worktreePath} within ${Math.round((o.timeoutMs || ADD_TIMEOUT_MS) / 1000)}s`,
  'project-missing': (o) => `the project directory ${o.projectDir} does not exist`,
  'not-a-repository': (o) => `${o.projectDir} is not a git repository`,
  'dubious-ownership': (o) => `git refuses ${o.projectDir}: it is owned by another user (safe.directory)`,
  'git-locked': () => 'another git process holds a lock in this repository (or a stale .lock file was left behind)',
  'unborn-head': (o) => `${o.projectDir} has no commits yet, so there is nothing to branch from`,
  'invalid-ref': (o) => `the start ${o.ref} is not a commit in this repository`,
  'path-exists': (o) => `${o.worktreePath} already exists and is not a worktree on ${o.branch}`,
  unknown: () => 'git worktree add failed',
};

function reported(code, opts, text) {
  const detail = firstGitLine(text);
  const what = (DESCRIBE[code] || DESCRIBE.unknown)(opts);
  return addError(code, `${what}${detail ? ` (git: ${detail})` : ''}`);
}

/** `git worktree list --porcelain` as { path, branch } entries (branch without refs/heads/, null when detached). */
function parseWorktrees(text) {
  const out = [];
  for (const block of String(text || '').split(/\n\s*\n/)) {
    let wtPath = null, branch = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length);
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
    if (wtPath) out.push({ path: wtPath, branch });
  }
  return out;
}

/** The git admin dir of a linked worktree (`worktreePath/.git` is a file naming it), or null. */
function linkedGitDir(worktreePath) {
  const dotGit = path.join(worktreePath, '.git');
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    return m ? path.resolve(worktreePath, m[1].trim()) : null;
  } catch { return null; }
}

/** Where a killed add's pending record lives for `worktreePath`, or null. */
function pendingFinalizeFile(worktreePath) {
  const dir = linkedGitDir(worktreePath);
  return dir ? path.join(dir, PENDING_FINALIZE_FILE) : null;
}

/** Drop a killed add's record after its checkout was finalized or removed. */
function clearPendingFinalize(worktreePath) {
  const file = pendingFinalizeFile(worktreePath);
  if (!file) return;
  try { fs.unlinkSync(file); } catch { /* already gone */ }
}

/**
 * The real path of `p`, resolving symlinked ancestors even when `p` itself does
 * not exist yet (a stale registration names a directory that is gone). Projects
 * on a box are symlinks, and git records canonical paths in `worktree list`.
 */
function canonicalPath(p) {
  let cur = p;
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest); } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** Whether two paths name the same checkout, through symlinks and missing leaves alike. */
function samePath(a, b) {
  return a === b || canonicalPath(a) === canonicalPath(b);
}

/** A configured upstream that names a pull request rather than a branch (git-worktree-own.js isPullUpstream). */
function looksLikePullRef(name, { localTracking = false } = {}) {
  if (/^refs\/pull\/\d+\/head$/.test(name)
    || /^refs\/remotes\/[^/]+\/pr\/\d+$/.test(name)
    || /^refs\/remotes\/[^/]+\/pull\/\d+\/head$/.test(name)) return true;
  // With git's local-tracking remote `.`, a `refs/heads/pr/<n>` merge or a
  // `./pr/<n>` upstream names another local branch, not a pull head, so a
  // recovered chat must not be confined for it (Devin, PR 2625).
  if (localTracking) return false;
  return /^[^/]+\/pr\/\d+$/.test(name)
    || /^[^/]+\/pull\/\d+\/head$/.test(name)
    // The merge refs git records for those fetch refspecs.
    || /^refs\/heads\/pr\/\d+$/.test(name)
    || /^refs\/heads\/pull\/\d+\/head$/.test(name);
}

const BRANCH_SOFT_KEYS = ['termagOwnBases', 'termagOwnBase', 'termagOwnBasePrev', 'termagOwnBaseAt', 'termagUnattended'];

/**
 * Drop the stamps a reused branch carries for a *different* start, so the
 * worktree is judged by its own start (nothing here is a commit; the reflog
 * stays). An `own` mark, the own-base history, the unattended stamp and a
 * same-remote upstream all describe the old tip and go.
 *
 * A `pr`/`fork` marker, its termagPrSource note, and a pull or fork upstream are
 * foreign latches and are left alone: only markOwnCheckout may drop them, once
 * the start has attested and it writes its own mark (Cursor Security, PR 2625).
 * Clearing them here could leave a checkout that is still foreign with no proof
 * it is. `.` (git's local-tracking remote) and a normal origin branch are not
 * latches and are cleared; keeping `.` made ownTreeRefusal reject the tree.
 *
 * With `strict`, the security-relevant unsets (an `own` mark and a same-remote
 * upstream) must actually succeed: a config lock fails with anything but git's
 * exit 5 ("no such key"), and the caller must then not move the branch. Soft
 * stamps stay best-effort in every mode. Returns false only when a strict unset
 * failed.
 *
 * `keepUnattended` leaves the unattended cap in place: a caller clearing stamps
 * does not know whether the replacement checkout will attach, and dropping the
 * cap would fail open for any descendant whose only cap is the parent branch
 * name. A reused leftover branch keeps the cap on every reset, including the
 * post-attach one: the descendants it inherited the cap to are not enumerated
 * here, so the ancestor key is the record they still consult (Cursor Security,
 * PR 2625). An attended reuse therefore stays capped (auto mode) until a fresh
 * branch is started, the safe side of the capability-lineage policy.
 */
async function resetBranchMetadata(execFile, projectDir, branch, { strict = false, keepUnattended = false } = {}) {
  const git = (args) => execFile('git', ['-C', projectDir, ...args], { timeout: READ_TIMEOUT_MS });
  const get = (key) => git(['config', '--local', '--get', `branch.${branch}.${key}`])
    .then(r => String(r.stdout || '').trim(), () => '');
  // Git resolves the remote from the LAST value and `@{upstream}`'s merge
  // from the FIRST; `--get` already returns the last (Devin, PR 2625).
  const getFirst = (key) => git(['config', '--local', '--null', '--get-all', `branch.${branch}.${key}`])
    .then(r => (String(r.stdout || '').split('\0')[0] || '').trim(), () => '');
  const unset = async (key, required = false) => {
    try {
      await git(['config', '--local', '--unset-all', `branch.${branch}.${key}`]);
      return true;
    } catch (err) {
      return !required || !!(err && err.code === 5); // 5: the key was already absent
    }
  };
  const marker = await get('termagCheckout');
  const remote = await get('remote');
  const merge = await getFirst('merge');
  const foreignLatch = marker === 'pr' || marker === 'fork';
  const foreignUpstream = looksLikePullRef(merge, { localTracking: remote === '.' })
    || (remote !== '' && remote !== '.' && remote !== 'origin');
  let ok = true;
  for (const key of BRANCH_SOFT_KEYS) {
    if (keepUnattended && key === 'termagUnattended') continue;
    await unset(key);
  }
  if (!foreignLatch) {
    ok = (await unset('termagCheckout', strict)) && ok;
    await unset('termagPrSource');
  }
  if (!foreignUpstream) {
    ok = (await unset('remote', strict)) && ok;
    ok = (await unset('merge', strict)) && ok;
  }
  return ok;
}

// Every branch config key resetBranchMetadata can clear. A caller that must not
// lose it (a fast-forward whose move then fails) snapshots these first.
const BRANCH_RESET_KEYS = [...BRANCH_SOFT_KEYS, 'termagCheckout', 'termagPrSource', 'remote', 'merge'];

/**
 * Read the branch config resetBranchMetadata can clear, so a fast-forward that
 * does not actually move the ref can put it back: clearing the old tip's own
 * mark, own-base history and upstream before the move is only safe if a failed
 * move restores them (Devin/Cursor, PR 2625).
 *
 * Every value of a key is kept, in order: git allows repeated
 * `branch.<name>.merge` entries, resolves `@{upstream}` from the first, and
 * `resetBranchMetadata` unsets all of them, so saving only `--get`'s last value
 * would move the restored branch onto a different upstream (Devin, PR 2625).
 */
async function snapshotBranchMetadata(execFile, projectDir, branch) {
  const git = (args) => execFile('git', ['-C', projectDir, ...args], { timeout: READ_TIMEOUT_MS });
  const saved = new Map();
  for (const key of BRANCH_RESET_KEYS) {
    try {
      // --null terminates every value with NUL, so an empty value and a
      // multi-value key both round-trip; an unset key exits nonzero with no output.
      const r = await git(['config', '--local', '--null', '--get-all', `branch.${branch}.${key}`]);
      const values = String(r.stdout || '').split('\0');
      if (values.length && values[values.length - 1] === '') values.pop();
      if (values.length) saved.set(key, values);
    } catch { /* this key was not set */ }
  }
  return saved;
}

/** Put back what snapshotBranchMetadata read, in order, and drop any key it recorded as absent. */
async function restoreBranchMetadata(execFile, projectDir, branch, saved) {
  const git = (args) => execFile('git', ['-C', projectDir, ...args], { timeout: READ_TIMEOUT_MS });
  for (const key of BRANCH_RESET_KEYS) {
    const full = `branch.${branch}.${key}`;
    const values = saved.get(key);
    try {
      // Unset first so what follows is exactly the saved list in order, not the
      // (possibly repeated) values the reset left behind.
      await git(['config', '--local', '--unset-all', full]);
    } catch { /* the key was already absent */ }
    for (const value of values || []) {
      try { await git(['config', '--local', '--add', full, value]); } catch { /* best effort: never mask the failure that brought us here */ }
    }
  }
}

/**
 * Whether a registered checkout is whole. A checkout killed while populating
 * has written no index (git writes it once the files are in) and is missing
 * tracked files; `diff-index --quiet --diff-filter=D` exits 1 only for those,
 * so a hook that modifies a file, or a user who removed one from a real
 * checkout, is not mistaken for a half checkout. A tree with an index is
 * 'complete' whatever its working files look like: preserving it is always the
 * safe side.
 */
async function checkoutState(execFile, worktreePath, timeout = READ_TIMEOUT_MS) {
  const admin = linkedGitDir(worktreePath);
  if (!admin || fs.existsSync(path.join(admin, 'index'))) return 'complete';
  try {
    await execFile('git', ['-C', worktreePath, 'diff-index', '--quiet', '--diff-filter=D', 'HEAD', '--'], { timeout });
    return 'complete';
  } catch (err) {
    return err && err.code === 1 ? 'partial' : 'unknown';
  }
}

/**
 * Drop git's own `initializing` lock, the stale one a killed `worktree add`
 * leaves behind (it sets the lock before populating files and clears it on its
 * way out). A resumed tree must not keep it: `worktree remove` refuses a locked
 * tree even with `--force`. Any other lock reason is left alone.
 */
async function unlockInitializing(execFile, projectDir, worktreePath, timeout = READ_TIMEOUT_MS) {
  const admin = linkedGitDir(worktreePath);
  let lock = '';
  try { lock = admin ? fs.readFileSync(path.join(admin, 'locked'), 'utf8').trim() : ''; } catch { return; }
  if (lock !== 'initializing') return;
  await execFile('git', ['-C', projectDir, 'worktree', 'unlock', '--', worktreePath], { timeout }).catch(() => undefined);
}

/**
 * Remove a half-populated checkout a killed add left. It is the caller's to
 * remove only because resumePendingAdd matched the attempt's record (this
 * call's own path, branch and start, and the path was free when that add
 * began). git holds it `locked initializing` until it finishes; a killed add
 * leaves that lock behind and `worktree remove --force` refuses it, so that
 * one reason is unlocked first.
 */
async function removePartialWorktree(execFile, projectDir, worktreePath, deadline) {
  const cap = deadline === undefined ? ADD_TIMEOUT_MS : Math.max(1_000, Math.min(ADD_TIMEOUT_MS, deadline - Date.now()));
  const git = (args) => execFile('git', ['-C', projectDir, ...args], { timeout: cap });
  await unlockInitializing(execFile, projectDir, worktreePath, cap);
  return git(['worktree', 'remove', '--force', '--', worktreePath]).then(() => true, () => false);
}

/**
 * Resume the attempt a killed add recorded (see the module comment). Only a
 * record matching this exact path, branch and start ref is used, and only when
 * the tree still stands where that attempt left it: the worktree's HEAD and
 * the branch tip must both be the recorded start. The start ref must still
 * resolve to that same commit — otherwise the checkout is not the one this
 * request would make now, and attesting the ref by name would bless an old,
 * possibly non-attesting tree (Cursor Security, PR 2625). With a moved start a
 * half checkout is removed, while a whole one is preserved and handed to the
 * ordinary existing-worktree adoption unmarked: it may hold hook output or
 * edits, and it must not be attested against the new start.
 *
 * Returns a distinct outcome for every state, because "no record" and "cannot
 * tell" must not be treated alike:
 *   null                    no record at all for this worktree (or a whole tree
 *                           from a moved start): the ordinary existing-worktree
 *                           adoption applies.
 *   { action: 'inconclusive' } a record exists but this add cannot prove the
 *                           tree now (unreadable HEAD/tip/start, a different
 *                           ref, a completeness check that could not run, or
 *                           no time left). Keep the record; adopt or delete
 *                           nothing.
 *   { action: 'complete' }  the checkout is whole; the caller writes ownership
 *                           and then calls clearPendingFinalize.
 *   { action: 'reuse' }     the checkout is this attempt's but half-populated,
 *                           or its start moved; it was removed, so a fresh add
 *                           may run (a failed removal still returns this, so
 *                           the caller fails rather than adopt the tree).
 * `deadline` (a Date.now() value) bounds the reads and the removal to what the
 * caller still has; a checkout with no time left is inconclusive.
 */
async function resumePendingAdd(execFile, { projectDir, worktreePath, branch, ref, deadline }) {
  const file = pendingFinalizeFile(worktreePath);
  if (!file || !fs.existsSync(file)) return null;
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { action: 'inconclusive' }; }
  if (!record || record.branch !== branch || record.ref !== ref) return { action: 'inconclusive' };
  const cap = deadline === undefined ? Infinity : Math.max(500, deadline - Date.now());
  const read = async (cwd, args) => {
    try { return String((await execFile('git', ['-C', cwd, ...args], { timeout: Math.min(READ_TIMEOUT_MS, cap) })).stdout || '').trim(); } catch { return null; }
  };
  const [head, tip, startNow] = await Promise.all([
    read(worktreePath, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    read(projectDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]),
    read(projectDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]),
  ]);
  // Could not read the tree now (a still-running git, a lock): keep the record
  // for a later add instead of guessing.
  if (head === null || tip === null || startNow === null || !head || !tip || !startNow) return { action: 'inconclusive' };
  if (head !== record.start || tip !== record.start) {
    // The checkout moved: this record conclusively no longer describes it.
    clearPendingFinalize(worktreePath);
    return null;
  }
  if (startNow !== record.start) {
    // The start ref moved (a retry fetches again), so this is not the tree this
    // request would make now: it must not be attested against the new start. A
    // half checkout has nothing to keep and is removed; a whole one may hold
    // hook output or edits, so it is preserved and dropped from this attempt
    // (ordinary existing-worktree adoption, unmarked) rather than force-removed
    // (Devin/Cursor, PR 2625).
    const state = await checkoutState(execFile, worktreePath, Math.min(READ_TIMEOUT_MS, cap));
    if (state === 'partial') {
      if (deadline !== undefined && deadline - Date.now() <= 0) return { action: 'inconclusive' };
      if (await removePartialWorktree(execFile, projectDir, worktreePath, deadline)) clearPendingFinalize(worktreePath);
      return { action: 'reuse' };
    }
    if (state !== 'complete') return { action: 'inconclusive' };
    // The record is dropped, so no later add will unlock this tree: drop the
    // stale init lock now, or a workstream removal cannot even force it away.
    await unlockInitializing(execFile, projectDir, worktreePath, Math.min(READ_TIMEOUT_MS, cap));
    clearPendingFinalize(worktreePath);
    return null;
  }
  const state = await checkoutState(execFile, worktreePath, Math.min(READ_TIMEOUT_MS, cap));
  if (state === 'partial') {
    // Removing a half checkout takes the same budget the caller still has.
    if (deadline !== undefined && deadline - Date.now() <= 0) return { action: 'inconclusive' };
    if (await removePartialWorktree(execFile, projectDir, worktreePath, deadline)) clearPendingFinalize(worktreePath);
    return { action: 'reuse' };
  }
  // 'complete' only: 'unknown' (a diff-index timeout or fatal) is not proof.
  if (state !== 'complete') return { action: 'inconclusive' };
  // Complete: the stale init lock can go so a later removal works normally.
  await unlockInitializing(execFile, projectDir, worktreePath);
  return { action: 'complete' };
}

/**
 * @param {{ projectDir: string, worktreePath: string, branch: string, ref: string, timeoutMs?: number }} opts
 * @param {{ execFile: Function, exists?: (p: string) => boolean}} deps
 * @returns {Promise<{ recovered: string[] }>} what was cleared before the add went through ([] when the first try did)
 */
async function addWorktree(opts, deps) {
  const { projectDir, worktreePath, branch, ref } = opts;
  const exists = deps.exists || ((p) => fs.existsSync(p));
  // A fetching caller passes the time it has left (agent.js); a plain add keeps
  // the fixed wait its own caller allows.
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : ADD_TIMEOUT_MS;
  const git = (args, timeout = READ_TIMEOUT_MS) => deps.execFile('git', ['-C', projectDir, ...args], { timeout });
  // The add only: its timeout must kill git's own checkout child too
  // (execFileGroup). Every other call is read-only and keeps the plain helper.
  const addExec = deps.execFileGroup || deps.execFile;
  const gitAt = (cwd, args, timeout = READ_TIMEOUT_MS) => deps.execFile('git', ['-C', cwd, ...args], { timeout });
  const quiet = (args) => git(args).then(r => String(r.stdout || '').trim(), () => null);

  if (!exists(projectDir)) throw reported('project-missing', opts, '');

  // Did this call start with the path free? A killed add may leave a half-made
  // checkout there; only one this call created may be cleared (see recover).
  const existedBefore = exists(worktreePath);
  // When the recovery reused a leftover branch, the retry attaches it rather
  // than creating it with -b. Its stale marks are reset only once that attach
  // succeeds: a failed attach must not erase settings a later attempt can use.
  let attach = false;
  let resetAfterAttach = false;
  const add = () => attach
    ? addExec('git', ['-C', projectDir, 'worktree', 'add', worktreePath, branch], { timeout: timeoutMs })
    : addExec('git', ['-C', projectDir, 'worktree', 'add', '-b', branch, worktreePath, ref], { timeout: timeoutMs });
  const recovered = [];

  /** Remove one registration whose directory is gone, and only that one. Never a repository-wide `prune`. */
  const clearStaleRegistration = async (registrationPath) => {
    if (exists(registrationPath)) return false; // a live worktree: not ours to remove here
    // No --force: with the directory gone there is nothing to lose, and if one
    // raced back into place git keeps it. A locked registration stays (as prune did).
    return git(['worktree', 'remove', '--', registrationPath]).then(() => true, () => false);
  };

  /**
   * Clear a half-made checkout a killed add left, only when it is provably this
   * attempt's partial one: no registration (git registers a worktree once it has
   * checked out) and either no `.git` or a `.git` that names a missing admin dir
   * (git removes the admin dir first, so a late kill leaves exactly that). A
   * registered tree or a `.git` naming a live admin dir may be complete - a
   * post-checkout hook, the backend's own timeout, or a concurrent create that
   * adopted it - so it is never force-removed here.
   */
  const clearPartialCheckout = async () => {
    const listed = parseWorktrees(await quiet(['worktree', 'list', '--porcelain']));
    if (listed.some(w => samePath(w.path, worktreePath))) return false;
    const gitFile = path.join(worktreePath, '.git');
    if (exists(gitFile) && !gitFileDangles(gitFile)) return false;
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* reported below */ }
    return !exists(worktreePath);
  };

  /**
   * Record that a killed add registered the worktree at this path on this
   * branch, exactly at the start, so a later add can finish or undo it. Only a
   * tree this call can show it made is recorded: the path was free before the
   * call (checked by the timeout handler), git lists it at the requested path
   * on the requested branch, and both HEAD and the branch tip are the start.
   */
  const recordPendingFinalize = async () => {
    const listed = parseWorktrees(await quiet(['worktree', 'list', '--porcelain']));
    if (!listed.some(w => samePath(w.path, worktreePath) && w.branch === branch)) return false;
    const start = await quiet(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!start) return false;
    const head = await gitAt(worktreePath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      .then(r => String(r.stdout || '').trim(), () => '');
    const tip = await quiet(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (head !== start || tip !== start) return false;
    const file = pendingFinalizeFile(worktreePath);
    if (!file) return false;
    try {
      fs.writeFileSync(file, JSON.stringify({ branch, ref, start }), { mode: 0o600 });
      return { start, tip };
    } catch { return false; }
  };

  /** Would the branch tip lose anything if it moved to `start`? Only a contained tip is safe. */
  const contained = (tip, start) => tip === start
    || git(['merge-base', '--is-ancestor', tip, start]).then(() => true, () => false);

  /** Clear what this failure allows; true when a retry is worth making. */
  const recover = async (code) => {
    if (code === 'stale-worktree') {
      // Only the registration git named (the requested path). An unrelated
      // stale registration, such as a worktree moved without `git worktree
      // repair`, keeps its admin files and stays repairable.
      if (!(await clearStaleRegistration(worktreePath))) return false;
      recovered.push('cleared-stale-worktree');
      return true;
    }
    if (code === 'branch-exists' || code === 'branch-checked-out') {
      // Who holds the branch? A registration whose directory is gone does not count.
      const listed = parseWorktrees(await quiet(['worktree', 'list', '--porcelain']));
      const holders = listed.filter(w => w.branch === branch);
      const live = holders.find(w => exists(w.path));
      if (live) {
        throw addError('branch-checked-out', `branch ${branch} is already checked out at ${live.path}, not at ${worktreePath}`);
      }
      // Clear only registrations that block this add: a stale one holding the
      // branch at the requested path, or one at the requested path. Nothing
      // else is pruned. A holder that cannot be cleared (a locked registration)
      // stays the branch's owner: abort before touching the ref, or moving it
      // would put that worktree's index out of step while git still refuses to
      // attach it.
      //
      // A branch holder at *another* path whose directory is missing is not
      // cleared either. A deleted worktree and one moved with plain `mv` look
      // identical to git (the registration's admin dir is intact and its
      // `gitdir` names the old, now-missing path); the moved checkout still has
      // its files and a valid index. Removing the registration would cut it off
      // from its admin dir and lose that index, while a `git worktree repair`
      // could reconnect it. Report the holder so it can be repaired or, if it
      // really is gone, removed (PR 2625). A worktree git lists
      // always still has its admin dir under `.git/worktrees/`, so absence of
      // the directory never proves the registration unrecoverable.
      let cleared = false;
      for (const w of listed) {
        if (w.branch === branch) {
          if (!samePath(w.path, worktreePath)) {
            throw addError('branch-checked-out', `branch ${branch} is already checked out at ${w.path}, not at ${worktreePath}`);
          }
          if (!(await clearStaleRegistration(w.path))) {
            throw addError('branch-checked-out', `branch ${branch} is already checked out at ${w.path}, not at ${worktreePath}`);
          }
          cleared = true;
        } else if (samePath(w.path, worktreePath)) {
          if (await clearStaleRegistration(w.path)) cleared = true;
        }
      }
      if (cleared) recovered.push('cleared-stale-worktree');
      // Free now. Reused only when it has nothing the start lacks.
      const [tip, start] = await Promise.all([
        quiet(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]),
        quiet(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]),
      ]);
      if (!tip) return true; // gone already (a race); a plain retry decides
      if (!start) return false;
      if (!(await contained(tip, start))) {
        throw addError('branch-diverged', `branch ${branch} already exists with commits that ${ref} does not have; delete or rename it to start a new workstream with this name`);
      }
      // Never delete it: `branch -D` also drops its reflog, which may be the only
      // reference to an abandoned commit, and its branch config. A fast-forward
      // to the start is done with the expected old value, so a concurrent
      // writer's commit is never overwritten (update-ref refuses on a mismatch).
      if (tip !== start) {
        // Snapshot the old tip's stamps before clearing them: a move that does
        // not happen must leave the branch exactly as it was (Devin/Cursor, PR
        // 2625). The unattended cap is held back until the replacement checkout
        // attaches, so a failed attach cannot drop it (Cursor Security, PR 2625).
        const saved = await snapshotBranchMetadata(deps.execFile, projectDir, branch);
        // The branch is about to point at a start its old `own` mark never
        // attested. Clear that mark and its same-remote upstream *before* the
        // move, and stop if git's config lock prevents it: moving first and
        // clearing afterwards would leave an untrusted tip looking own when the
        // unset fails (Cursor Security, PR 2625). With the ref still on the old
        // tip, the mark it describes remains valid. A pr/fork latch is kept for
        // markOwnCheckout to replace only if this start attests.
        if (!(await resetBranchMetadata(deps.execFile, projectDir, branch, { strict: true, keepUnattended: true }))) {
          await restoreBranchMetadata(deps.execFile, projectDir, branch, saved);
          throw addError('git-locked', `another git process holds a lock in this repository, so the reused branch ${branch}'s own mark could not be cleared; it was not moved to ${ref}`);
        }
        const moved = await git(['update-ref', '-m', 'termag: fast-forward to worktree base', `refs/heads/${branch}`, start, tip])
          .then(() => true, () => false);
        if (!moved) {
          // update-ref refused (a concurrent writer moved the tip, or the ref
          // lock could not be taken): the branch is still on its old tip, so put
          // back the tracking settings and ownership marks cleared above.
          await restoreBranchMetadata(deps.execFile, projectDir, branch, saved);
          throw addError('branch-changed', DESCRIBE['branch-changed'](opts));
        }
      }
      // Re-read right before attaching: `worktree add <path> <branch>` checks out
      // whatever the branch points at now. Refuse if a writer moved it away from
      // the start; nothing is lost either way, because it was never deleted.
      const now = await quiet(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
      if (!now || now !== start) throw addError('branch-changed', DESCRIBE['branch-changed'](opts));
      // A fresh `-b` branch has no branch config; make the reused one match, so
      // markOwnCheckout judges this worktree by its own start. The reset waits
      // for the attach to succeed: a failed attach (an occupied destination)
      // must not erase settings the leftover branch can still use (Devin, PR
      // 2625); resetBranchMetadata keeps a pr/fork latch for markOwnCheckout.
      attach = true;
      resetAfterAttach = true;
      recovered.push('reused-leftover-branch');
      return true;
    }
    return false;
  };

  // Each kind of failure is recovered from at most once. Two can follow each other: git makes the
  // branch before it refuses a stale path, so the retry after clearing it meets the branch it just made.
  const tried = new Set();
  for (;;) {
    try {
      await add();
      // The attach went through, so the reused branch's stale marks can go:
      // markOwnCheckout (the caller, after this returns) must judge the new
      // worktree by its own start, not by the branch it reuses. The unattended
      // cap is the exception: descendants may inherit it through this branch
      // name alone, so keep it (Cursor Security, PR 2625).
      if (resetAfterAttach) await resetBranchMetadata(deps.execFile, projectDir, branch, { keepUnattended: true });
      return { recovered };
    } catch (err) {
      const text = gitText(err);
      const killed = !!(err && (err.killed || err.signal));
      // A killed add (its timeout) leaves a half-checked-out directory at a
      // path this call created; clear it, or every later add there is stuck on
      // path-exists. Do not retry: this attempt already used the caller's wait,
      // and another would finish after the caller has given up (and leave a
      // worktree no workstream row owns). A later add starts clean and retries.
      //
      // A registered tree at the requested path, on the requested branch and
      // exactly at the start, is this attempt's too (the path was free when the
      // call began): git registers a worktree before it runs a post-checkout
      // hook, so a hook failure or timeout still means the checkout attached.
      // Record it so the next add can finish its marking, or remove it when git
      // was killed before it populated the files (resumePendingAdd). A reused
      // branch's metadata is reset here too: the attach did happen, and a
      // retry that finalizes this tree never sees the failed attempt's reset.
      let recordedLeftTree = false;
      if (!existedBefore && exists(worktreePath)) {
        if (killed && await clearPartialCheckout()) {
          recovered.push('cleared-partial-checkout');
        } else if (await recordPendingFinalize()) {
          if (attach) await resetBranchMetadata(deps.execFile, projectDir, branch, { keepUnattended: true });
          recovered.push('left-worktree-for-finalize');
          recordedLeftTree = true;
        }
      }
      if (killed) throw reported('timeout', { ...opts, timeoutMs }, '');
      const code = classifyWorktreeAddError(text);
      // The tree attached; retrying would only meet it at path-exists.
      if (recordedLeftTree) throw reported(code, opts, text);
      if (tried.has(code) || tried.size >= MAX_RECOVERIES) throw reported(code, opts, text);
      tried.add(code);
      let retry = false;
      try {
        retry = await recover(code);
      } catch (recoverErr) {
        if (recoverErr && recoverErr.errorCode) throw recoverErr;
        // A recovery step that failed itself: report the original failure.
      }
      if (!retry) throw reported(code, opts, text);
    }
  }
}

module.exports = { ADD_TIMEOUT_MS, addWorktree, classifyWorktreeAddError, clearPendingFinalize, execFileGroup, firstGitLine, parseWorktrees, resumePendingAdd };
