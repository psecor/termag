'use strict';
/**
 * The `git-worktree-add-pr` RPC: a worktree at <projectDir>/.worktrees/<worktreeName> on a pull
 * request's own branch, so the agent there works on the PR itself and a push
 * updates it.
 *
 *   1. `git fetch origin +refs/pull/<n>/head`, which must land on `headOid`,
 *      the PR's head as GitHub reports it: anything else means this project's
 *      origin is not the PR's repository, and nothing is checked out.
 *   2. The branch already in a live worktree: that path itself is reused; one
 *      under .worktrees/ (a plain `git worktree` an agent made) is adopted, and
 *      its directory name comes back so the workstream takes it, if its HEAD
 *      is the PR's head or ahead of or behind it. Elsewhere (the main
 *      checkout), or holding other work: an error, since git allows a branch
 *      in one worktree only. Stale (prunable) entries are ignored.
 *   3. Otherwise the local branch if there is one: fast-forwarded when it is
 *      behind the PR's head, kept when it is ahead (unpushed work), refused
 *      when it has diverged or is unrelated. Else a new branch at the PR's
 *      head, untracked. A PR from the same repository then gets its upstream
 *      (origin/<branch>), so a plain `git push` updates it; a fork's never
 *      tracks anything, so a push cannot land on the shared repository.
 *   `worktreePath` (absolute, worktree-pr-path-v1): the worktree goes there
 *      instead, for a multi-repo project's <wsRoot>/<repo>. A worktree already
 *      at that path on the branch is reused; one anywhere else is refused, not
 *      adopted, since the workstream's other repositories would be missing.
 *   `reviewBranch` (a review chat, worktree-pr-review-branch-v1):
 *      when the PR's branch is already a local branch or a worktree has it
 *      (steps 2 and 3), it is often the person's own (a stacked PR, a
 *      session's working branch), and marking it would make every later turn
 *      on it read-only. The review gets a new branch at the PR's head instead,
 *      named `reviewBranch` (or `-2` to `-5` after it when that is taken),
 *      tracking nothing and marked `fork`, as a review beside its session's
 *      checkout is (routes/prs.ts copyOf). The existing branch is left as it
 *      was: not adopted, fast-forwarded, re-tracked or marked. A worktree
 *      already at the path on one of those names (a retry) is reused, caught
 *      up to the PR's head when it is behind, refused when it is anything else.
 *      Either way the branch records `branch.<name>.termagCheckout` (`pr` or
 *      `fork`). That is how the chat runner knows the workstream was checked
 *      out from a pull request after HEAD has moved on. Absence of the key
 *      is not trust. A branch-off is `own` only when its source is already
 *      marked own, or it is the main worktree's current same-repo branch
 *      (git-worktree-own.js). Anything else stays unmarked.
 *
 * Every git call goes through execFile with an argument list: nothing here is
 * parsed by a shell.
 */

const fs = require('fs');
const path = require('path');

const CAPABILITIES = ['worktree-pr-v1', 'worktree-pr-path-v1', 'worktree-pr-review-branch-v1', 'worktree-pr-catch-up-v1'];
/** How many names a review's own branch tries: `reviewBranch`, then `-2` to `-5`. */
const REVIEW_BRANCH_TRIES = 5;

const NAME = /^[A-Za-z0-9_-]+$/;
const OID = /^[0-9a-f]{40}$/;
// A fetch from a big repository can take a while, and so can writing out its
// checkout (`worktree add`); the other steps only read refs.
const FETCH_TIMEOUT_MS = 90_000;
const CHECKOUT_TIMEOUT_MS = 90_000;
const LOCAL_TIMEOUT_MS = 20_000;
/** For a read whose answer is a list of paths (a big PR's added files). */
const BIG = { maxBuffer: 64 * 1024 * 1024 };
/** The longest one call can take (two fetches, the checkout and the ref steps), for the orchestrator's RPC timeout. */
// At most 12 ref steps: check-ref-format, rev-parse x4, prune, list, merge-base x4, branch -f or --set-upstream-to.
// A review's own branch (reviewBranch) takes one fetch and as many: check-ref-format, rev-parse x7, prune, list, config x2
// (a retry's reuse: rev-parse x3, merge-base, config x2, and a fast-forward on the checkout's budget).
const MAX_DURATION_MS = 2 * FETCH_TIMEOUT_MS + CHECKOUT_TIMEOUT_MS + 12 * LOCAL_TIMEOUT_MS;

/** Worktrees from `git worktree list --porcelain`: path, branch (null when detached), and whether git calls it prunable. */
function parseWorktreeList(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice('worktree '.length), branch: null, prunable: false }; out.push(cur); }
    else if (cur && line.startsWith('branch refs/heads/')) cur.branch = line.slice('branch refs/heads/'.length);
    else if (cur && (line === 'prunable' || line.startsWith('prunable '))) cur.prunable = true;
  }
  return out;
}

function real(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

async function addPrWorktree({ projectDir, worktreeName, worktreePath: atPath, branch, number, sameRepo, headOid, reviewBranch }, { execFile }) {
  if (!projectDir || !worktreeName || !branch || !number || !headOid) {
    throw new Error('projectDir, worktreeName, branch, number and headOid are required');
  }
  if (!NAME.test(worktreeName)) throw new Error('worktreeName must be alphanumeric with dashes/underscores only');
  if (atPath !== undefined && (typeof atPath !== 'string' || !path.isAbsolute(atPath) || atPath.split('/').includes('..'))) {
    throw new Error('worktreePath must be an absolute path');
  }
  if (typeof branch !== 'string' || branch.startsWith('-')) throw new Error('branch contains disallowed characters');
  if (reviewBranch !== undefined && (typeof reviewBranch !== 'string' || !NAME.test(reviewBranch) || reviewBranch.startsWith('-'))) {
    throw new Error('reviewBranch must be alphanumeric with dashes/underscores only');
  }
  if (!Number.isInteger(number) || number < 1) throw new Error('number must be a PR number');
  if (!OID.test(headOid)) throw new Error('headOid must be a full commit id');
  // No hooks, ever: a core.hooksPath inside the checkout (husky's `.husky/_`, a relative path) would run the PR's own
  // post-checkout or post-merge as the box user, outside any review's confinement (Devin).
  const git = (args, cwd = projectDir, timeout = LOCAL_TIMEOUT_MS) => execFile('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { timeout });
  const ok = (args, cwd) => git(args, cwd).then(() => true, () => false);
  const oidOf = async (ref, cwd) => (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)).stdout.trim();
  // `a` is the same as, or an ancestor of, `b`.
  const within = (a, b, cwd) => ok(['merge-base', '--is-ancestor', a, b], cwd);
  const related = async (tip, cwd) => tip === headOid || await within(tip, headOid, cwd) || await within(headOid, tip, cwd);
  // On the branch, not on a ref that happens to point at today's HEAD: a later
  // commit and a fetch that moves origin/pr/<n> leave this in place, and main
  // does not inherit it. The runner does not treat a missing key as the
  // project's own tree; this only marks the checkouts this RPC creates.
  // A `pr` from here is a real pull request's head, never the backfill's
  // inference (git-worktree-own.js termagPrSource), so any such note a
  // reused branch name carried goes.
  const markCheckout = async (name = branch, kind = sameRepo ? 'pr' : 'fork') => {
    await git(['config', '--local', '--unset-all', `branch.${name}.termagPrSource`]).catch(() => undefined);
    return git(['config', '--local', `branch.${name}.termagCheckout`, kind]);
  };
  const isLocal = name => ok(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);

  // git's own rule for branch names (GitHub allows more than a short allowlist would).
  if (!await ok(['check-ref-format', '--branch', branch])) throw new Error('branch contains disallowed characters');

  const prRef = `refs/remotes/origin/pr/${number}`;
  await git(['fetch', 'origin', `+refs/pull/${number}/head:${prRef}`], projectDir, FETCH_TIMEOUT_MS);
  const fetched = await oidOf(prRef);
  if (fetched !== headOid) {
    throw new Error(`origin's pull/${number} is ${fetched.slice(0, 8)}, not the PR's head ${headOid.slice(0, 8)}: this project is not a checkout of the PR's repository`);
  }

  const root = real(projectDir) ?? projectDir;
  const worktreePath = atPath ?? `${projectDir}/.worktrees/${worktreeName}`;
  // Forget worktrees whose directory is gone, so neither the list nor `worktree add` counts them.
  await git(['worktree', 'prune']).catch(() => undefined);
  const { stdout: list } = await git(['worktree', 'list', '--porcelain']);
  const holder = parseWorktreeList(list).find(w => w.branch === branch && !w.prunable && fs.existsSync(w.path));
  // A review chat where the PR's branch is already here: a branch of its own (reviewBranch, above).
  if (reviewBranch && (holder || await isLocal(branch))) {
    const names = Array.from({ length: REVIEW_BRANCH_TRIES }, (_, i) => (i === 0 ? reviewBranch : `${reviewBranch}-${i + 1}`));
    // A retry of this request (its answer was lost, or the row wasn't written): its worktree is here already, on one
    // of its names. Reused, as the PR's own branch at this path is below, so a retry isn't stuck on "already exists".
    const here = real(worktreePath);
    const left = here && parseWorktreeList(list).find(w => !w.prunable && real(w.path) === here);
    if (left && names.includes(left.branch)) {
      // At the head it was asked for: one the PR has moved past since the first try is caught up; anything else (work
      // on top, a force-push away) is no review of this head.
      const tip = await oidOf('HEAD', left.path);
      if (tip !== headOid && !await within(tip, headOid, left.path)) throw new Error(`${left.branch} is checked out at ${left.path} with work that is not this PR's head`);
      if (tip !== headOid) await git(['merge', '--ff-only', '--quiet', headOid], left.path, CHECKOUT_TIMEOUT_MS);
      await markCheckout(left.branch, 'fork');
      return { ok: true, path: worktreePath, branch: left.branch, existing: true };
    }
    let own = null;
    for (const name of names) if (!own && !await isLocal(name)) own = name;
    if (!own) throw new Error(`local branches ${reviewBranch} to ${reviewBranch}-${REVIEW_BRANCH_TRIES} already exist; delete one, then try again`);
    await git(['worktree', 'add', '--no-track', '-b', own, worktreePath, headOid], projectDir, CHECKOUT_TIMEOUT_MS);
    await markCheckout(own, 'fork');
    return { ok: true, path: worktreePath, branch: own };
  }
  if (holder) {
    const at = real(holder.path) ?? holder.path;
    const tip = await oidOf('HEAD', holder.path);
    if (!await related(tip, holder.path)) throw new Error(`${branch} is checked out at ${holder.path} with work that is not this PR's`);
    if (at === real(worktreePath)) {
      await markCheckout();
      return { ok: true, path: worktreePath, existing: true };
    }
    const prefix = `${root}/.worktrees/`;
    const rel = at.startsWith(prefix) ? at.slice(prefix.length) : null;
    if (!atPath && rel && NAME.test(rel)) {
      await markCheckout();
      return { ok: true, path: holder.path, adopted: rel };
    }
    throw new Error(`${branch} is already checked out at ${holder.path}`);
  }

  // The PR's own branch on origin, for its upstream; a fork's is not there.
  let upstream = false;
  if (sameRepo) {
    upstream = await git(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], projectDir, FETCH_TIMEOUT_MS)
      .then(() => true, () => false);
  }

  const local = await ok(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  let fastForwarded = false;
  if (local) {
    const tip = await oidOf(`refs/heads/${branch}`);
    if (tip !== headOid && !await within(headOid, tip)) {
      // Behind the PR: catch it up (nothing has it checked out, see above). Diverged or unrelated: leave it alone.
      if (!await within(tip, headOid)) {
        throw new Error(`a local branch ${branch} already exists with other work; rename or delete it, or attach the PR to its workstream instead`);
      }
      await git(['branch', '-f', branch, headOid]);
      fastForwarded = true;
    }
    await git(['worktree', 'add', worktreePath, branch], projectDir, CHECKOUT_TIMEOUT_MS);
  } else {
    await git(['worktree', 'add', '--no-track', '-b', branch, worktreePath, headOid], projectDir, CHECKOUT_TIMEOUT_MS);
  }
  if (upstream) await git(['branch', `--set-upstream-to=origin/${branch}`, branch], worktreePath).catch(() => undefined);
  await markCheckout();
  return { ok: true, path: worktreePath, localBranch: local, fastForwarded, upstream };
}

/**
 * The `git-worktree-pr-catch-up` RPC (worktree-pr-catch-up-v1): a review's checkout brought to its pull
 * request's head as GitHub has it now, before a later round's turn reads it. A review of someone else's PR runs
 * read-only (chat-runner.js turnModeFor: no shell), so its reviewer can't fetch the new head itself; before this,
 * nothing did, and round 2 read round 1's head.
 *
 *   - Only `<projectDir>/.worktrees/<worktreeName>`, a live worktree of the project, on a branch marked `pr` or `fork`
 *     (one git-worktree-add-pr made). Never the main checkout, a detached HEAD, or a branch that isn't marked so (the
 *     person's own). The mark is read, never written, so the checkout stays exactly as read-only as it was.
 *   - `git fetch origin +refs/pull/<n>/head:refs/remotes/origin/pr/<n>`, which must land on `headOid`, as for a new
 *     checkout.
 *   - Already at the head: left as it is.
 *   - Changes in its tracked files, or a file there (untracked or ignored, say a .env setup copied in) where the head
 *     adds one: left as it is, whatever the PR did. git would overwrite an ignored file silently (Devin). A clean
 *     tracked file or directory there (the PR turned a file into a directory, or back) is replaced by the move,
 *     unless a repository is in it (a `.git` anywhere under it: a submodule's checkout, or one made there), Devin.
 *   - Behind the head: fast-forwarded (`merge --ff-only --no-overwrite-ignore`).
 *   - Anything else (the PR force-pushed, or rewound to an older commit, Devin): moved (`reset --keep`) only when
 *     HEAD is a head the PR had, as an earlier fetch of pull/<n>/head recorded it (that ref's reflog): nothing but the
 *     PR's own old commits is left behind, and the branch's reflog keeps those. Otherwise left as it is: `ahead` with
 *     commits of its own on the head, `diverged` with others.
 *
 * Every git call runs with core.hooksPath=/dev/null, as git-worktree-add-pr's do, and through execFile with an
 * argument list. Answers `{ ok: true, head, at, moved, from?, kept? }`: `at` is HEAD after, `kept` why it didn't move
 * (`ahead`, `changes`, `diverged`). Throws on bad input, a checkout it won't touch, or a fetch that fails.
 */
async function catchUpPrWorktree({ projectDir, worktreeName, number, headOid }, { execFile }) {
  if (!projectDir || !worktreeName || !number || !headOid) throw new Error('projectDir, worktreeName, number and headOid are required');
  if (!NAME.test(worktreeName) || worktreeName === 'main') throw new Error('worktreeName must be a workstream\'s worktree');
  if (!Number.isInteger(number) || number < 1) throw new Error('number must be a PR number');
  if (!OID.test(headOid)) throw new Error('headOid must be a full commit id');
  const git = (args, cwd = projectDir, timeout = LOCAL_TIMEOUT_MS, more = {}) => execFile('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { timeout, ...more });
  const out = async (args, cwd) => (await git(args, cwd)).stdout.trim();
  const ok = (args, cwd) => git(args, cwd).then(() => true, () => false);

  const worktreePath = `${projectDir}/.worktrees/${worktreeName}`;
  const here = real(worktreePath);
  const entry = here && parseWorktreeList(await out(['worktree', 'list', '--porcelain'])).find(w => !w.prunable && real(w.path) === here);
  if (!entry) throw new Error(`no worktree of this project at .worktrees/${worktreeName}`);
  if (here === real(projectDir)) throw new Error('that is the project\'s own checkout');
  const branch = entry.branch;
  if (!branch) throw new Error(`.worktrees/${worktreeName} is not on a branch`);
  const mark = await out(['config', '--local', '--get', `branch.${branch}.termagCheckout`], entry.path).catch(() => '');
  if (mark !== 'pr' && mark !== 'fork') throw new Error(`${branch} is not a pull request's checkout`);

  const prRef = `refs/remotes/origin/pr/${number}`;
  await git(['fetch', 'origin', `+refs/pull/${number}/head:${prRef}`], projectDir, FETCH_TIMEOUT_MS);
  const fetched = await out(['rev-parse', '--verify', '--quiet', `${prRef}^{commit}`]);
  if (fetched !== headOid) throw new Error(`origin's pull/${number} is ${fetched.slice(0, 8)}, not the PR's head ${headOid.slice(0, 8)}`);

  const tip = await out(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], entry.path);
  const stay = kept => ({ ok: true, head: headOid, at: tip, moved: false, ...(kept ? { kept } : {}) });
  if (tip === headOid) return stay();
  if (await out(['status', '--porcelain', '--untracked-files=no'], entry.path)) return stay('changes');
  const behind = await ok(['merge-base', '--is-ancestor', tip, headOid], entry.path);
  if (!behind) {
    // Force-pushed, or rewound: only from a head the PR had (this fetch's reflog), so no commit of this checkout's own
    // is dropped.
    const heads = (await out(['log', '-g', '--format=%H', prRef]).catch(() => '')).split('\n');
    if (!heads.includes(tip)) return stay(await ok(['merge-base', '--is-ancestor', headOid, tip], entry.path) ? 'ahead' : 'diverged');
  }
  // A file the head adds that is here already, untracked or ignored, stays the person's: the move waits. A clean
  // tracked file or directory in its place (the PR turned a file into a directory, or back, Devin) is the checkout's
  // own, and the same move replaces it: so only when nothing untracked or ignored is there with it, and no repository
  // is in it (a submodule, or one made there): git deletes the whole directory, and it can't see into those (Devin).
  const added = (await git(['diff', '--name-only', '--no-renames', '-z', '--diff-filter=A', tip, headOid], entry.path, LOCAL_TIMEOUT_MS, BIG)).stdout;
  const replaced = new Set();
  for (const f of added.split('\0').filter(Boolean)) {
    const there = inTheWay(entry.path, f);
    if (!there || replaced.has(there)) continue;
    const tracked = await ok(['cat-file', '-e', `${tip}:${there}`], entry.path);
    if (!tracked || (await git(['ls-files', '-z', '--others', '--directory', '--', `:(literal)${there}`], entry.path, LOCAL_TIMEOUT_MS, BIG)).stdout) return stay('changes');
    if (await holdsRepository(path.join(entry.path, there))) return stay('changes');
    replaced.add(there);
  }
  if (behind) await git(['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', headOid], entry.path, CHECKOUT_TIMEOUT_MS);
  else await git(['reset', '--keep', '--quiet', headOid], entry.path, CHECKOUT_TIMEOUT_MS);
  return { ok: true, head: headOid, at: await out(['rev-parse', 'HEAD'], entry.path), moved: true, from: tip };
}

/**
 * What a file the head adds at `file` would land on in the checkout, as a path from its root: the file's own path
 * (a file or directory there), or a non-directory above it. Null when nothing is there.
 */
function inTheWay(root, file) {
  const parts = file.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join('/');
    let st;
    try { st = fs.lstatSync(path.join(root, at)); } catch { return null; }
    if (i === parts.length || !st.isDirectory()) return at;
  }
  return null;
}

/**
 * Whether a directory has a `.git` (a file or a directory) anywhere in it: a submodule's checkout, or a repository
 * made there. The outer checkout's status and ls-files never look inside one, so its commits, stashes and files are
 * invisible to them. Symlinks aren't followed, the one at `dir` included: git replaces a tracked link, never what it
 * points at (Devin). False for a file or a link.
 */
async function holdsRepository(dir) {
  const st = await fs.promises.lstat(dir).catch(() => null);
  if (!st?.isDirectory()) return false;
  const todo = [dir];
  while (todo.length) {
    const here = todo.pop();
    let ents;
    try { ents = await fs.promises.readdir(here, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name === '.git') return true;
      if (e.isDirectory()) todo.push(path.join(here, e.name));
    }
  }
  return false;
}

module.exports = { CAPABILITIES, MAX_DURATION_MS, addPrWorktree, catchUpPrWorktree, parseWorktreeList };
