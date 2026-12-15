'use strict';
/**
 * The non-PR worktree path (`git-worktree-add`). A branch-off is this
 * repository's own tree only when the source branch is already marked
 * `own`, or it is the branch checked out in the main worktree and that
 * branch's upstream is this repository. A missing `termagCheckout` plus a
 * same-repo origin upstream is not that proof, and neither is a bare
 * `refs/remotes/origin/<name>`: an existing pull-request checkout has the
 * same shape. This writes the proof the chat runner reads, the marker
 * `own`, and an upstream of `origin/<branch>` when the new branch does not
 * already track something.
 *
 * Anything else leaves the new worktree unmarked and does not invent an
 * upstream, so the runner stays on dontAsk. A `pr` or `fork` marker, a
 * pull-ref upstream, and a remote other than origin stay read-only. An
 * existing local branch that already tracks `origin/<that branch>` and has
 * no marker is backfilled as `pr`, except the main worktree's current
 * branch, the default branch, the branch being created, and one a session
 * made in a live own worktree on a trusted start with that start's startup
 * config (the chat runner's bornAttestsOwn), which the runner also marks
 * `own` when it first sees it. The default is whatever `origin/HEAD`
 * names, or `origin/main` / `origin/master` when that symref is missing
 * (the same fallback as git-branch-state.js). Another ref that happens
 * to point at the same commit is not consulted.
 *
 * Every git call is an argument list. Nothing here is parsed by a shell.
 */

const LOCAL_TIMEOUT_MS = 20_000;

async function git(execFile, cwd, args) {
  return execFile('git', ['-C', cwd, ...args], { timeout: LOCAL_TIMEOUT_MS });
}

/**
 * The value git itself resolves for a key in `cwd`: the merged config (system,
 * global, the repository, and -- with `extensions.worktreeConfig` -- the
 * worktree `cwd` names), last value winning as git's own lookup does. Never
 * `--local`: a worktree-scoped `branch.<n>.remote` (a fork selected for this
 * worktree, or one set in the main checkout's `config.worktree`) must be the
 * value judged, not the shared `origin` entry hidden behind it, or a start
 * whose effective upstream is foreign attests and the writer stamps it `own`
 * (Cursor Security, PR 2625). Callers pass the worktree whose
 * `config.worktree` is in force: `repoPath` for a branch-off of the main
 * checkout. Writes stay `--local`; only reads widened.
 */
async function configGet(execFile, cwd, key) {
  try {
    return String((await git(execFile, cwd, ['config', '--get', key])).stdout || '').trim();
  } catch {
    return '';
  }
}

/**
 * The first configured value of a key, which is the one git resolves
 * `@{upstream}` from. `configGet` returns the last, and a branch can carry
 * more than one `merge` (an ordinary branch plus a pull-head entry); reading
 * the last would mistake that second entry for the real upstream (Devin,
 * PR 2625). Like `configGet`, this reads the merged scope in force at `cwd`:
 * a worktree can supply the first `branch.<n>.merge` (a pull ref), which a
 * `--local` read would miss and treat the branch as trusted (Cursor Security,
 * PR 2625).
 */
async function configGetFirst(execFile, cwd, key) {
  try {
    const out = String((await git(execFile, cwd, ['config', '--null', '--get-all', key])).stdout || '');
    return (out.split('\0')[0] || '').trim();
  } catch {
    return '';
  }
}

/**
 * A termag marker key (`termagCheckout`, `termagPrSource`, the own-base
 * stamps) in the scope it is written: always `--local`. The chat runner reads
 * these with `--local` too, so a merged read here would let a worktree
 * `config.worktree` value win while the runner still sees the shared one: a
 * start whose shared mark is `pr` could attest own, and `bornInOwnWorktree`
 * could trust a worktree-scoped `own` the runner never reads (Cursor Bugbot,
 * PR 2625). Only git's own tracking keys (`branch.<n>.remote` / `merge`)
 * follow the merged scope; everything termag writes is local, so every reader
 * of it must be local too.
 */
async function configGetLocal(execFile, cwd, key) {
  try {
    return String((await git(execFile, cwd, ['config', '--local', '--get', key])).stdout || '').trim();
  } catch {
    return '';
  }
}

/** The first `--local` value of a key, to compare with the effective first. */
async function configGetFirstLocal(execFile, cwd, key) {
  try {
    const out = String((await git(execFile, cwd, ['config', '--local', '--null', '--get-all', key])).stdout || '');
    return (out.split('\0')[0] || '').trim();
  } catch {
    return '';
  }
}

/**
 * As chat-runner.js remoteUrl: the first configured URL when that names a
 * GitHub repository (a box's broker rewrite would hide it), else as
 * `remote get-url` expands insteadOf (an alias such as `gh:owner/name`).
 */
async function remoteUrl(execFile, cwd, remote) {
  if (!remote || remote.startsWith('-')) return '';
  try {
    const configured = String((await git(execFile, cwd, ['config', '--get-all', `remote.${remote}.url`])).stdout || '').split('\n')[0].trim();
    if (githubSlug(configured)) return configured;
  } catch { /* no url configured: get-url says what git uses */ }
  try {
    return String((await git(execFile, cwd, ['remote', 'get-url', '--', remote])).stdout || '').trim();
  } catch {
    return '';
  }
}

/**
 * `owner/name` for a GitHub https or ssh remote, lowercased. Same shape as
 * chat-runner.js githubSlug, so a fork URL and this repo's origin compare
 * as repositories rather than as strings.
 */
function githubSlug(url) {
  if (typeof url !== 'string') return null;
  const m = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

function sameRepository(originUrl, upstreamUrl) {
  if (typeof originUrl !== 'string' || typeof upstreamUrl !== 'string') return false;
  const origin = githubSlug(originUrl);
  const upstream = githubSlug(upstreamUrl);
  if (origin || upstream) return origin != null && origin === upstream;
  const norm = (u) => u.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  return norm(originUrl) !== '' && norm(originUrl) === norm(upstreamUrl);
}

/**
 * A pull-request ref in the full form `rev-parse --symbolic-full-name` returns,
 * including the `refs/heads/pr/<n>` and `refs/heads/pull/<n>/head` merge refs
 * git records for a branch tracking a fetched pull head.
 */
function isTrackedPullRef(name) {
  return /^refs\/pull\/\d+\/head$/.test(name)
    || /^refs\/remotes\/[^/]+\/pr\/\d+$/.test(name)
    || /^refs\/remotes\/[^/]+\/pull\/\d+\/head$/.test(name)
    || /^refs\/heads\/pr\/\d+$/.test(name)
    || /^refs\/heads\/pull\/\d+\/head$/.test(name);
}

/** The local branch a start ref names: `refs/heads/X`, or the same-named branch of a remote-tracking ref. */
function localBranchName(fullRef) {
  if (typeof fullRef !== 'string') return null;
  if (fullRef.startsWith('refs/heads/') && fullRef.length > 'refs/heads/'.length) return fullRef.slice('refs/heads/'.length);
  const remote = /^refs\/remotes\/[^/]+\/(.+)$/.exec(fullRef);
  if (!remote || remote[1] === 'HEAD') return null;
  return remote[1];
}

/**
 * A configured upstream that is a pull-request ref: `refs/pull/<n>/head`, a
 * remote-tracking pull ref, `origin/pr/<n>`, or the `refs/heads/pr/<n>` merge
 * shape git records for a branch tracking a fetched pull head. The local
 * `refs/heads/*` shapes only mean a pull head when the tracking remote is a
 * real remote: with git's local-tracking remote `.`, `refs/heads/pr/42` is
 * just another local branch, so a recovered chat must not be confined for it
 * (Devin, PR 2625).
 */
function isPullUpstream(name, { localTracking = false } = {}) {
  if (typeof name !== 'string' || !name) return false;
  if (/^refs\/pull\/\d+\/head$/.test(name)) return true;
  if (/^refs\/remotes\/[^/]+\/(?:pr\/\d+|pull\/\d+\/head)$/.test(name)) return true;
  if (localTracking) return false;
  return /^refs\/heads\/(?:pr\/\d+|pull\/\d+\/head)$/.test(name)
    || /^[^/]+\/(?:pr\/\d+|pull\/\d+\/head)$/.test(name);
}

/**
 * The local branch this start resolved to is not a pull-request checkout.
 * Only that branch's own marker and its own upstream count.
 */
function sourceBranchAllowsOwn({ checkout = '', upstreamMerge = '', upstreamRef = '', upstreamRemote = '' } = {}) {
  if (checkout === 'pr' || checkout === 'fork') return false;
  const localTracking = upstreamRemote === '.';
  if (isPullUpstream(upstreamMerge, { localTracking }) || isPullUpstream(upstreamRef, { localTracking })) return false;
  return true;
}

/**
 * Whether `fullRef` may be recorded as this repository's own tree.
 * `fullRef` is the start point's symbolic name, or null when it was a raw
 * commit. HEAD that did not resolve to a branch (detached) is not one.
 * True only when that branch is already marked `own`, or `currentBranch`
 * is the main worktree's checkout, the ref names that same branch (as
 * `refs/heads/<name>` or `refs/remotes/origin/<name>`), and its upstream
 * remote is this repository. A missing marker, a bare `origin/<name>`, a
 * `pr` or `fork` marker, a pull-ref upstream, and any other remote do not
 * attest. `remoteUrl` is accepted and ignored: a non-origin remote is not
 * proof.
 */
function startRefAttestsOwn(fullRef, { originUrl = '', upstreamRemoteUrl = '', checkout = '', upstreamMerge = '', upstreamRef = '', upstreamRemote = '', currentBranch = '' } = {}) {
  if (typeof fullRef !== 'string' || !fullRef || fullRef === 'HEAD') return false;
  // A bare symbolic local start is a branch name, not a pull ref: a local
  // branch can legitimately be called `pr/42` while tracking `origin/main`
  // (Devin, PR 2625). Pull-ness is judged by that branch's own upstream
  // below; the remote-tracking and `refs/pull/*` start shapes stay rejected.
  const local = fullRef.startsWith('refs/heads/');
  if (!local && isTrackedPullRef(fullRef)) return false;
  if (!sourceBranchAllowsOwn({ checkout, upstreamMerge, upstreamRef, upstreamRemote })) return false;
  const name = localBranchName(fullRef);
  if (!name) return false;
  const remote = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(fullRef);
  if (!local && !(remote && remote[1] === 'origin')) return false;
  if (checkout === 'own') return true;
  if (!currentBranch || name !== currentBranch) return false;
  return sameRepository(originUrl, upstreamRemoteUrl);
}

/** A branch name that is safe to interpolate into a `branch.<name>.*` config key. */
function branchConfigSafe(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 200
    && !name.startsWith('-') && !name.includes('..') && !/[\0\n\r\s~^:?*[\\]/.test(name);
}

/** The branch checked out in the main worktree, or '' when `repoPath` is detached or itself a linked worktree. */
async function mainWorktreeBranch(execFile, repoPath) {
  if (!repoPath) return '';
  try {
    const gitDir = String((await git(execFile, repoPath, ['rev-parse', '--path-format=absolute', '--git-dir'])).stdout || '').trim().replace(/\/+$/, '');
    const commonDir = String((await git(execFile, repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout || '').trim().replace(/\/+$/, '');
    if (!gitDir || gitDir !== commonDir) return '';
    const head = String((await git(execFile, repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout || '').trim();
    return head && head !== 'HEAD' ? head : '';
  } catch {
    return '';
  }
}

async function refExists(execFile, repoPath, ref) {
  try {
    await git(execFile, repoPath, ['rev-parse', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The default branch, so it is not labelled a pull request. `origin/HEAD`
 * when that ref is symbolic. A missing or non-symbolic `origin/HEAD` is
 * normal (an old clone, a hand-added remote); then `origin/main`, else
 * `origin/master`, else `main`, the same fallback as git-branch-state.js.
 */
async function originHeadBranch(execFile, repoPath) {
  try {
    const name = String((await git(execFile, repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout || '').trim();
    if (name.startsWith('origin/')) return name.slice('origin/'.length);
  } catch { /* missing, or a direct ref rather than a symref */ }
  if (await refExists(execFile, repoPath, 'refs/remotes/origin/main')) return 'main';
  if (await refExists(execFile, repoPath, 'refs/remotes/origin/master')) return 'master';
  return 'main';
}

/**
 * origin's default branch as the clone recorded it, for trust: only what
 * the symbolic `refs/remotes/origin/HEAD` names, never originHeadBranch's
 * main/master guess, which any branch of that name would satisfy (Cursor
 * Security, PR 2010). '' when the symref is missing or not symbolic; then
 * no branch is trusted as the trunk by name until one is recorded
 * (markOwnCheckout's remoteDefaultNow writes it). The guess stays for what
 * grants nothing (the backfill leaving a branch unmarked).
 */
async function originDefaultVerified(execFile, repoPath) {
  try {
    const name = String((await git(execFile, repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).stdout || '').trim();
    return name.startsWith('origin/') && name.length > 'origin/'.length ? name.slice('origin/'.length) : '';
  } catch { return ''; }
}

const BORN_MAX_HOPS = 8;

/** A branch of origin by a `Created from` name (`origin/<b>` or its full ref, never HEAD or a pull ref), or null. */
function originBranchName(name) {
  const m = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(typeof name === 'string' ? name : '');
  if (!m || m[1] === 'HEAD' || /^(?:pr|pull)\/\d+(?:\/|$)/.test(m[1])) return null;
  return `origin/${m[1]}`;
}

/**
 * Whether a branch marked `own` is still this repository's own tree: no
 * upstream, or an upstream of a `refs/heads/*` branch on this repository.
 * The marker says the branch was made from a trusted base, not that a
 * person may not have pointed it at a fork since; a child made off it must
 * not inherit the trust when they have.
 */
async function ownUpstreamTrusted(execFile, cwd, name) {
  // Git resolves the remote from the LAST value and the merge from the FIRST.
  const remoteName = await configGet(execFile, cwd, `branch.${name}.remote`);
  const merge = await configGetFirst(execFile, cwd, `branch.${name}.merge`);
  if (!remoteName || !merge) return true;
  if (isPullUpstream(merge, { localTracking: remoteName === '.' }) || !/^refs\/heads\/.+/.test(merge)) return false;
  return sameRepository(await remoteUrl(execFile, cwd, 'origin'), await remoteUrl(execFile, cwd, remoteName));
}

/** The backfill's note beside a `pr` mark it inferred (termagPrSource). */
const BACKFILL_PR_SOURCE = 'backfill';

/** Whether `name`'s `pr` mark is one the backfill inferred, not a pull request's head. */
async function backfillPrMark(execFile, cwd, name) {
  return await configGetLocal(execFile, cwd, `branch.${name}.termagPrSource`) === BACKFILL_PR_SOURCE;
}

/** Whether commit `a` is `b` or an ancestor of it. */
async function isAncestor(execFile, cwd, a, b) {
  try { await git(execFile, cwd, ['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; }
}

const OID_RE = /^[0-9a-f]{40,64}$/;

/**
 * The commit an `own` branch's startup config was verified on, which a
 * child's startup config is compared with: never the branch's tip, which
 * moves with whatever is committed or merged onto it, and never its
 * upstream's, which anyone who can push to origin moves.
 *
 * - `branch.<b>.termagOwnBase`, written beside the mark (with
 *   `termagOwnBaseAt`, the branch's creation time, the runner's ignored-file
 *   cutoff once the reflog has expired): by markOwnCheckout
 *   (the start it attested) and by the chat runner (the base commit it
 *   compared with). A recorded value that is not a commit here is no base.
 * - With none recorded (a mark from before this, or one a person set by
 *   hand), the commit git's reflog says the branch was created at, but only
 *   when that commit is on origin's default branch: the trunk is the one
 *   base trusted by name. A mark on a branch cut from any other ref, or
 *   whose reflog has expired, has no base, so a child of it has to walk
 *   back further or stays read-only.
 *
 * Legacy limit, kept on purpose: an own branch marked before the record
 * existed and cut from a trusted branch other than the trunk (a worktree
 * made from the main worktree's feature branch) has no base, though a
 * worktree made from the same start today records one. Its children reach
 * trust only through the trunk or another verified commit; recovering the
 * old start would mean trusting where that branch's remote ref is now.
 *
 * `recordedOnly` skips the creation-commit fallback (the chat runner's
 * re-read of a branch it marked itself). The full commit id, or null.
 * ownBaseCommits adds the bases it was verified on before (recordOwnBase).
 */
async function ownBaseCommit(execFile, cwd, name, { recordedOnly = false } = {}) {
  if (!branchConfigSafe(name)) return null;
  const recorded = await recordedOwnBases(execFile, cwd, name);
  if (recorded) return recorded[0] || null;
  if (recordedOnly) return null;
  const lines = await reflog(execFile, cwd, `refs/heads/${name}`);
  if (!lines.length) return null;
  const [start, subject] = lines[lines.length - 1];
  if (!OID_RE.test(start) || !/^branch: Created from \S+$/.test(subject)) return null;
  const defaultName = await originDefaultVerified(execFile, cwd);
  if (!defaultName) return null;
  const trunk = `refs/remotes/origin/${defaultName}`;
  if (!(await refExists(execFile, cwd, trunk))) return null;
  return await isAncestor(execFile, cwd, start, trunk) ? start : null;
}

// How many earlier verified bases a branch keeps beside its current one, so
// a child cut before the branch was re-verified on a newer commit (a
// rebase, in another worktree) can still be compared with the one it has.
const OWN_BASE_HISTORY = 4;

/**
 * The bases recorded for `name`, newest first, read in one config lookup:
 * `branch.<b>.termagOwnBases`, the current base and up to OWN_BASE_HISTORY
 * earlier ones as one space-separated value, which recordOwnBase writes in
 * a single git config write (git replaces the file whole, so a reader sees
 * the old snapshot or the new one, never a list being rebuilt: Devin, PR
 * 2010). Without it, the legacy `termagOwnBase` (and `termagOwnBasePrev`).
 * null when nothing is recorded; [] when the current one is not a commit
 * here (no base, as before); else the valid commits.
 */
async function recordedOwnBases(execFile, cwd, name) {
  const lines = async key => {
    try { return String((await git(execFile, cwd, ['config', '--local', '--get-all', key])).stdout || '').split('\n').map(l => l.trim()).filter(Boolean); } catch { return []; }
  };
  const valid = async c => OID_RE.test(c) && await refExists(execFile, cwd, `${c}^{commit}`);
  const snapshot = (await lines(`branch.${name}.termagOwnBases`)).pop();
  let listed;
  if (snapshot) {
    listed = snapshot.split(/\s+/).filter(Boolean);
  } else {
    const legacy = await configGetLocal(execFile, cwd, `branch.${name}.termagOwnBase`);
    if (!legacy) return null;
    listed = [legacy, ...(await lines(`branch.${name}.termagOwnBasePrev`)).reverse()];
  }
  if (!listed.length || !(await valid(listed[0]))) return [];
  const out = [listed[0]];
  for (const c of listed.slice(1)) {
    if (out.length > OWN_BASE_HISTORY) break;
    if (!out.includes(c) && await valid(c)) out.push(c);
  }
  return out;
}

/**
 * Every verified base of an own branch, newest first: the recorded ones
 * (recordedOwnBases), else ownBaseCommit's creation-commit fallback. []
 * when it has no base.
 */
async function ownBaseCommits(execFile, cwd, name, opts = {}) {
  if (!branchConfigSafe(name)) return [];
  const recorded = await recordedOwnBases(execFile, cwd, name);
  if (recorded) return recorded;
  const fallback = await ownBaseCommit(execFile, cwd, name, opts);
  return fallback ? [fallback] : [];
}

/**
 * Record `commit` as `name`'s verified base, keeping the ones it replaces
 * (oldest dropped past OWN_BASE_HISTORY). Only for a commit the caller has
 * just compared clean. The snapshot is one write, made first; the legacy
 * `termagOwnBase` follows for older readers, and the old
 * `termagOwnBasePrev` list goes last, when nothing reads it any more. Two
 * writers at once: git's config lock makes one fail (its caller reads
 * again next turn); the snapshot either holds is a complete one.
 */
async function recordOwnBase(execFile, cwd, name, commit) {
  if (!branchConfigSafe(name) || !OID_RE.test(commit)) return;
  const current = (await recordedOwnBases(execFile, cwd, name)) || [];
  if (current[0] === commit && (await configGetLocal(execFile, cwd, `branch.${name}.termagOwnBases`))) return;
  const next = [commit, ...current.filter(c => c !== commit)].slice(0, OWN_BASE_HISTORY + 1);
  await git(execFile, cwd, ['config', '--local', '--replace-all', `branch.${name}.termagOwnBases`, next.join(' ')]);
  await git(execFile, cwd, ['config', '--local', `branch.${name}.termagOwnBase`, commit]);
  await git(execFile, cwd, ['config', '--local', '--unset-all', `branch.${name}.termagOwnBasePrev`]).catch(() => undefined);
}

/** A local branch that tracks a `refs/heads/*` branch of origin and is not marked `pr` or `fork`. */
async function tracksOriginBranch(execFile, cwd, name) {
  const marker = await configGetLocal(execFile, cwd, `branch.${name}.termagCheckout`);
  if (marker === 'pr' || marker === 'fork') return false;
  const merge = await configGetFirst(execFile, cwd, `branch.${name}.merge`);
  if ((await configGet(execFile, cwd, `branch.${name}.remote`)) !== 'origin') return false;
  return /^refs\/heads\/.+/.test(merge) && !isPullUpstream(merge) && !/^refs\/heads\/(?:pr|pull)\/\d+(?:\/|$)/.test(merge);
}

/** `git log -g` of `ref` in `cwd` as [oid, subject, unix seconds] triples, newest first; [] when it has none. */
async function reflog(execFile, cwd, ref) {
  try {
    const out = String((await git(execFile, cwd, ['log', '-g', '--date=unix', '--format=%H%x09%gd%x09%gs', ref, '--'])).stdout || '');
    return out.split('\n').filter(Boolean).map(l => {
      const [oid, selector = '', ...rest] = l.split('\t');
      return [oid, rest.join('\t'), Number((/@\{(\d+)\}$/.exec(selector) || [])[1])];
    });
  } catch {
    return [];
  }
}

// `git switch -c` writes the branch's first entry and HEAD's move in one
// command; a later `git switch` to a branch made elsewhere is a separate one.
const SAME_COMMAND_SECONDS = 2;

/**
 * Whether `branch` was made inside the linked worktree at `worktreePath`,
 * on that worktree's own tree: the session's `git switch -c <b>
 * origin/<base>` (or `-c <b>` off the branch it was on) in the worktree
 * termag made for it and marked `own` (markOwnCheckout). Two reflogs say
 * so, and both must:
 *
 * - the branch's own (shared) reflog starts with git's `branch: Created
 *   from <R>` (a fetch into a local branch writes `fetch …` instead; a
 *   rename keeps the line), and
 * - this worktree's HEAD reflog, which is per worktree, has `checkout:
 *   moving from <P> to <branch>` at that first commit and within
 *   SAME_COMMAND_SECONDS of it: the branch was switched to here as it was
 *   made, not made in the main worktree or another and switched to later.
 *
 * <P> must be `own` (and still this repository's: an own branch a person
 * has since pointed at a fork or a pull ref is no longer proof), or itself
 * made in this worktree the same way (up to BORN_MAX_HOPS back), so the
 * chain ends at the branch termag marked when it made the worktree. <R>
 * must be a branch of origin (never a pull ref), HEAD (which was <P>), or a
 * local branch that is own, made here, or tracks a branch of origin. A
 * commit id, a tag, FETCH_HEAD, a pull ref, a `pr` or `fork` link, an
 * expired reflog, and any branch made elsewhere are not. Startup config is
 * not judged here; the chat runner still checks it for a branch that tracks
 * nothing (originStartOf) and for one it marks own (readCheckoutFacts).
 *
 * `ignoreMarker` skips `branch`'s own marker (not its chain's): the chat
 * runner asks about an unmarked branch, and about one marked `pr`, to tell
 * the person when the mark looks wrong. `{ from, parent, createdAt }` (R,
 * P, and when the branch was made in unix seconds), or null.
 */
async function bornInOwnWorktree(execFile, worktreePath, branch, { ignoreMarker = false, headLog = null, seen = new Set() } = {}) {
  if (!worktreePath || !branchConfigSafe(branch) || seen.has(branch) || seen.size > BORN_MAX_HOPS) return null;
  const visited = new Set([...seen, branch]);
  if (!ignoreMarker) {
    const marker = await configGetLocal(execFile, worktreePath, `branch.${branch}.termagCheckout`);
    if (marker === 'own') return await ownUpstreamTrusted(execFile, worktreePath, branch) ? { from: branch, parent: null } : null;
    // A `pr` the backfill inferred (backfillUnmarkedPrBranches) is a guess
    // about the branch's own tree, for the main worktree's check, not a
    // pull request's head: as a link in a chain it counts as the unmarked
    // branch it was, so it still needs its own reflog proof below and gives
    // no trust of its own (bornStartOf walks past it to its start). A `pr`
    // from git-worktree-pr, a `fork`, and a backfill mark from before the
    // note existed stay ineligible.
    if (marker === 'fork') return null;
    if (marker === 'pr' && !(await backfillPrMark(execFile, worktreePath, branch))) return null;
  }
  const lines = await reflog(execFile, worktreePath, `refs/heads/${branch}`);
  if (!lines.length) return null;
  const [start, subject, createdAt] = lines[lines.length - 1];
  const created = /^branch: Created from (\S+)$/.exec(subject);
  if (!/^[0-9a-f]{40,64}$/.test(start) || !created) return null;
  const names = new Set([branch]);
  for (const [, gs] of lines) {
    const m = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/\S+$/.exec(gs);
    if (m) names.add(m[1]);
  }
  const head = headLog || await reflog(execFile, worktreePath, 'HEAD');
  let parent = '';
  for (const [oid, gs, at] of head) {
    const m = oid === start && Math.abs(at - createdAt) <= SAME_COMMAND_SECONDS ? /^checkout: moving from (\S+) to (\S+)$/.exec(gs) : null;
    if (m && names.has(m[2])) parent = m[1];
  }
  if (!parent || names.has(parent)) return null;
  const sub = { headLog: head, seen: visited };
  if (!(await bornInOwnWorktree(execFile, worktreePath, parent, sub))) return null;
  const from = created[1];
  if (from === 'HEAD' || from === parent || originBranchName(from)) return { from: originBranchName(from) || parent, parent, createdAt };
  const local = from.startsWith('refs/heads/') ? from.slice('refs/heads/'.length) : from;
  if (!branchConfigSafe(local) || from.startsWith('refs/') && !from.startsWith('refs/heads/')) return null;
  if (!(await refExists(execFile, worktreePath, `refs/heads/${local}`))) return null;
  if (await bornInOwnWorktree(execFile, worktreePath, local, sub) || await tracksOriginBranch(execFile, worktreePath, local)) return { from: local, parent, createdAt };
  return null;
}

/**
 * The branch this linked worktree was last on that is marked `own`, by its
 * HEAD reflog, or '': where a read-only session can go back to.
 */
async function worktreeOwnBranch(execFile, worktreePath) {
  for (const [, gs] of await reflog(execFile, worktreePath, 'HEAD')) {
    const m = /^checkout: moving from (\S+) to (\S+)$/.exec(gs);
    if (!m) continue;
    for (const name of [m[2], m[1]]) {
      if (branchConfigSafe(name) && await configGetLocal(execFile, worktreePath, `branch.${name}.termagCheckout`) === 'own') return name;
    }
  }
  return '';
}

/**
 * Each linked worktree's path (`git worktree list --porcelain`; the main
 * worktree is first and not one). A worktree whose directory is gone is
 * still listed until `git worktree prune`.
 */
async function worktreeCheckouts(execFile, repoPath) {
  const linked = [];
  const branchOf = new Map();
  let out = '';
  try {
    out = String((await git(execFile, repoPath, ['worktree', 'list', '--porcelain'])).stdout || '');
  } catch {
    return { linked, branchOf, ok: false };
  }
  let first = true;
  for (const block of out.split(/\n\s*\n/)) {
    const wt = /^worktree (.+)$/m.exec(block);
    if (wt && !first) {
      linked.push(wt[1].trim());
      const b = /^branch refs\/heads\/(.+)$/m.exec(block);
      if (b) branchOf.set(wt[1].trim(), b[1].trim());
    }
    if (wt) first = false;
  }
  return { linked, branchOf, ok: true };
}

/**
 * The chat runner's own test (chat-runner.js bornAttestsOwn): made in that
 * worktree, on a trusted start, with that start's startup config. Required
 * when called, not at load: chat-runner.js requires this module.
 */
function defaultAttestsOwn(execFile, worktreePath, branch, opts) {
  return require('./chat-runner').bornAttestsOwn(execFile, worktreePath, branch, opts);
}

/**
 * Existing same-repo pull-request branches: `origin/<name>` upstream and no
 * marker. They are indistinguishable from a fetched PR head, so they become
 * `pr`. The main worktree's current branch, the default branch and the
 * branch being created are the project's own tree and stay unmarked, and so
 * does a branch the chat runner would mark `own` itself (`attestsOwn`, by
 * default its bornAttestsOwn): made in a live own worktree, on a trusted
 * start, with that start's startup config. That is a session's own pushed
 * branch (observability-7, 2026-11: a second worktree session stamped the
 * first one's live branch `pr`, and its chat stayed read-only). Being made
 * in the worktree is not enough on its own: a `switch -c <b>
 * origin/<another branch>` is made there too, and left unmarked it would
 * pass a later main-worktree checkout's own-tree check.
 * Every other branch with a PR head's shape is stamped, including one a
 * hand-made worktree has checked out: that worktree was never marked own,
 * and leaving the branch unmarked would let a later main-worktree checkout
 * of it pass the own-tree check. The branch just created stays unmarked
 * too; this path decides that one itself. Each stamp is noted as the
 * backfill's (`termagPrSource`), which only bornInOwnWorktree's chain walk
 * reads: the branch itself stays `pr` for every check.
 */
async function backfillUnmarkedPrBranches(execFile, repoPath, { currentBranch = '', skipBranch = '', attestsOwn = defaultAttestsOwn } = {}) {
  if (!repoPath) return;
  const keep = new Set([currentBranch, skipBranch, await originHeadBranch(execFile, repoPath)].filter(Boolean));
  // The live worktrees are read for bornInOwnWorktree below. If the list
  // cannot be read, mark nothing.
  const live = await worktreeCheckouts(execFile, repoPath);
  if (!live.ok) return;
  const headLogs = new Map();
  let listed = '';
  try {
    listed = String((await git(execFile, repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout || '');
  } catch {
    return;
  }
  for (const raw of listed.split('\n')) {
    const name = raw.trim();
    if (!branchConfigSafe(name) || keep.has(name)) continue;
    const marker = await configGetLocal(execFile, repoPath, `branch.${name}.termagCheckout`);
    if (marker) continue;
    const remoteName = await configGet(execFile, repoPath, `branch.${name}.remote`);
    // Git resolves `@{upstream}`'s merge from the FIRST value; reading the
    // last would let a later worktree-appended merge hide `refs/heads/<name>`,
    // skip the `pr` stamp, and leave the main checkout treating that
    // unmarked origin branch as its own tree (Cursor Bugbot, PR 2625).
    const merge = await configGetFirst(execFile, repoPath, `branch.${name}.merge`);
    if (remoteName !== 'origin' || merge !== `refs/heads/${name}`) continue;
    // The session's own branch in a live worktree, which the runner would
    // mark own (the same test it applies): checked out there, its working
    // tree counts too; switched away from, only what it has committed.
    let born = false;
    for (const wt of live.linked) {
      if (!headLogs.has(wt)) headLogs.set(wt, await reflog(execFile, wt, 'HEAD'));
      const head = live.branchOf.get(wt) === name ? 'HEAD' : `refs/heads/${name}`;
      let ok = false;
      try { ok = !!(await attestsOwn(execFile, wt, name, { head, headLog: headLogs.get(wt) })); } catch { ok = false; }
      if (ok) { born = true; break; }
    }
    if (born) continue;
    await git(execFile, repoPath, ['config', '--local', `branch.${name}.termagCheckout`, 'pr']);
    // Noted as inferred, so a later branch the session made off this one is
    // still judged by its own start (bornInOwnWorktree), whichever of the
    // two this loop reached first.
    await git(execFile, repoPath, ['config', '--local', `branch.${name}.termagPrSource`, BACKFILL_PR_SOURCE]);
  }
}

/** The start point's full ref, or null when it is a raw commit or not a ref. Resolved in the repo the branch was added from, so HEAD is that checkout. */
async function resolvedStartRef(execFile, repoPath, startPoint) {
  if (!repoPath || typeof startPoint !== 'string' || !startPoint || startPoint.startsWith('-') || startPoint.includes('..')) return null;
  try {
    const { stdout } = await git(execFile, repoPath, ['rev-parse', '--verify', '--symbolic-full-name', '--end-of-options', startPoint]);
    const name = String(stdout || '').trim();
    return name || null;
  } catch {
    return null;
  }
}

/**
 * Whether a start that a person asked for from a fresh fetch (agent.js
 * `git-worktree-add` with `attended`, worktree-fetch.js) is origin's default
 * branch: `refs/remotes/origin/<default>`, in a repository with an origin,
 * and its local branch not a
 * pull-request checkout; the default is read from the remote now
 * (remoteDefaultNow), not guessed. That branch is the repository's trunk,
 * never a pull request's head, so it is this repository's own tree whatever branch the
 * main worktree is on, as a fresh clone's checkout is. Any other
 * `origin/<name>`, including the branch the person named for the fetch, is
 * not: a same-repo pull request's head has that shape too.
 */
function fetchedDefaultAttestsOwn(fullRef, remoteDefault, { originUrl = '', checkout = '', upstreamMerge = '', upstreamRef = '', upstreamRemote = '' } = {}) {
  if (!remoteDefault || !originUrl || typeof fullRef !== 'string') return false;
  if (!sourceBranchAllowsOwn({ checkout, upstreamMerge, upstreamRef, upstreamRemote })) return false;
  return fullRef === `refs/remotes/origin/${remoteDefault}`;
}

const REMOTE_HEAD_TIMEOUT_MS = 10_000;

/**
 * origin's default branch as the remote has it now: `git remote set-head
 * origin --auto` (what a fresh clone records), then the symref it wrote. ''
 * when the remote cannot say. Never originHeadBranch's main/master guess, and
 * never a symref left from the clone: a branch that used to be the default,
 * or merely exists, is not the trunk. It costs a second network round trip
 * (up to REMOTE_HEAD_TIMEOUT_MS, inside the orchestrator's 90 s wait for the
 * add), and it rewrites the project's own refs/remotes/origin/HEAD, which
 * originHeadBranch and git-branch-state.js read: a correction to what a fresh
 * clone would record, made as a side effect of a worktree session starting.
 */
async function remoteDefaultNow(execFile, repoPath) {
  try {
    await execFile('git', ['-C', repoPath, 'remote', 'set-head', 'origin', '--auto'], { timeout: REMOTE_HEAD_TIMEOUT_MS });
    const name = String((await git(execFile, repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout || '').trim();
    return name.startsWith('origin/') ? name.slice('origin/'.length) : '';
  } catch {
    return '';
  }
}

/**
 * Record that `branch` in `worktreePath` is a branch-off of this repository.
 * Does not replace `pr` or `fork`. Does not replace an upstream that is
 * already configured. Does nothing unless `startPoint`, resolved in
 * `repoPath`, is a branch already marked `own` or the main worktree's
 * current same-repo branch, or (`fetchedDefault`, a person's fetch of it)
 * origin's default branch: no marker, no invented upstream. Other unmarked
 * `origin/<name>` branches are backfilled as `pr` first.
 */
async function markOwnCheckout({ worktreePath, branch, repoPath, startPoint, fetchedDefault = false }, { execFile, attestsOwn }) {
  if (!worktreePath || typeof branch !== 'string' || !branch || branch.startsWith('-') || branch.includes('..')) {
    throw new Error('worktreePath and branch are required');
  }
  const currentBranch = await mainWorktreeBranch(execFile, repoPath);
  // Asked before the backfill, which keeps origin/HEAD's branch unmarked: a
  // stale symref there would stamp the real default's local branch `pr`.
  const remoteDefault = fetchedDefault === true && repoPath ? await remoteDefaultNow(execFile, repoPath) : '';
  await backfillUnmarkedPrBranches(execFile, repoPath, { currentBranch, skipBranch: branch, ...(attestsOwn ? { attestsOwn } : {}) });
  const fullRef = await resolvedStartRef(execFile, repoPath, startPoint);
  const originUrl = repoPath ? await remoteUrl(execFile, repoPath, 'origin') : '';
  const source = localBranchName(fullRef);
  let checkout = '';
  let upstreamMerge = '';
  let upstreamRef = '';
  let upstreamRemote = '';
  let upstreamRemoteUrl = '';
  if (repoPath && branchConfigSafe(source)) {
    checkout = await configGetLocal(execFile, repoPath, `branch.${source}.termagCheckout`);
    upstreamMerge = await configGetFirst(execFile, repoPath, `branch.${source}.merge`);
    const remoteName = await configGet(execFile, repoPath, `branch.${source}.remote`);
    upstreamRemote = remoteName;
    if (remoteName && upstreamMerge && !remoteName.startsWith('-') && !upstreamMerge.startsWith('-')) {
      upstreamRef = upstreamMerge.startsWith('refs/heads/')
        ? `${remoteName}/${upstreamMerge.slice('refs/heads/'.length)}`
        : upstreamMerge;
      upstreamRemoteUrl = await remoteUrl(execFile, repoPath, remoteName);
    }
  }
  const attests = startRefAttestsOwn(fullRef, { originUrl, upstreamRemoteUrl, checkout, upstreamMerge, upstreamRef, upstreamRemote, currentBranch })
    || fetchedDefaultAttestsOwn(fullRef, remoteDefault, { originUrl, checkout, upstreamMerge, upstreamRef, upstreamRemote });
  if (!attests) return { marked: false, reason: 'start' };

  const key = `branch.${branch}.termagCheckout`;
  let existing = await configGetLocal(execFile, worktreePath, key);
  // The tree must be at the commit the start resolves to now. A ref that moved
  // since the worktree was added (a fetch, a checkout in the main worktree)
  // must not attest an older tree by name: that is how a non-attesting checkout
  // could be blessed as the project's own (Cursor Security, PR 2625).
  if (repoPath) {
    const commitOf = async (cwd, what) => {
      try { return String((await git(execFile, cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${what}^{commit}`])).stdout || '').trim(); } catch { return ''; }
    };
    const [startCommit, headCommit] = await Promise.all([commitOf(repoPath, startPoint), commitOf(worktreePath, 'HEAD')]);
    if (!OID_RE.test(startCommit) || startCommit !== headCommit) return { marked: false, reason: 'moved' };
  }
  // Reaching here means the start attested. A `pr`/`fork` mark and its upstream
  // left on the branch name belong to a checkout that is being replaced by this
  // one, so the latch may go now — and only now: without attestation the early
  // return above leaves it in place (Cursor Security, PR 2625).
  if (existing === 'pr' || existing === 'fork') {
    for (const k of ['termagCheckout', 'termagPrSource', 'remote', 'merge']) {
      await git(execFile, worktreePath, ['config', '--local', '--unset-all', `branch.${branch}.${k}`]).catch(() => undefined);
    }
    existing = '';
  }
  if (existing !== 'own') {
    await git(execFile, worktreePath, ['config', '--local', key, 'own']);
    // The commit just attested, which a child's startup config is compared
    // with (ownBaseCommit), recorded only when the new branch descends from it.
    let base = '';
    try { base = String((await git(execFile, repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${startPoint}^{commit}`])).stdout || '').trim(); } catch { base = ''; }
    if (OID_RE.test(base) && await isAncestor(execFile, worktreePath, base, `refs/heads/${branch}`)) {
      await recordOwnBase(execFile, worktreePath, branch, base);
      // When the branch was created, the ignored-file cutoff the runner uses
      // with this base (chat-runner.js branchCreatedAt), kept past reflog expiry.
      const created = await reflog(execFile, worktreePath, `refs/heads/${branch}`);
      const at = created.length ? created[created.length - 1][2] : NaN;
      if (Number.isInteger(at) && at > 0) {
        await git(execFile, worktreePath, ['config', '--local', `branch.${branch}.termagOwnBaseAt`, String(at)]);
      }
    }
  }

  const remoteKey = `branch.${branch}.remote`;
  const mergeKey = `branch.${branch}.merge`;
  // Git resolves the remote from the LAST value and `@{upstream}`'s merge
  // from the FIRST; a branch can carry a second pull-head merge entry beside
  // its real upstream, and reading the last would delete both and repoint the
  // branch (Devin, PR 2625).
  let configuredRemote = await configGet(execFile, worktreePath, remoteKey);
  let merge = await configGetFirst(execFile, worktreePath, mergeKey);
  // A checkout hook can set a worktree-scoped tracking value on this worktree
  // (autoSetupMerge=inherit copies the source branch's tracking into the shared
  // config, and the hook then sets `branch.<b>.remote` in `config.worktree`).
  // Every write below is `--local`, so rewriting the shared pair beside a
  // worktree override would change what git resolves: the effective remote would
  // stay the fork while the shared merge became `refs/heads/<branch>`, and the
  // branch would track `fork/<branch>` instead of the inherited `fork/<main>`.
  // Leave the tracking alone when the effective values are not the shared ones
  // this repair owns; the effective upstream still governs chat trust (Devin,
  // PR 2625). One override is not deliberate tracking, though: a reused PR
  // branch's latch cleanup above unsets the shared pair, while the checkout
  // hook can leave `branch.<b>.remote=origin` in the worktree config alone.
  // That selects the same remote this repair writes, so supplying the missing
  // merge gives the reused workstream an upstream instead of leaving it marked
  // `own` but tracking nothing (a read-only chat). A fork remote, an inherited
  // merge or a pull ref is complete on its own and stays untouched (Devin and
  // Cursor, PR 2625).
  const sharedRemote = await configGetLocal(execFile, worktreePath, remoteKey);
  const sharedMerge = await configGetFirstLocal(execFile, worktreePath, mergeKey);
  // A PR-shaped branch name (`pr/42`, `pull/42/head`) is pull evidence to the
  // chat runner, so writing `refs/heads/pr/42` as its merge would make an
  // otherwise writable own branch read-only. Leave those on the no-upstream
  // fallback; only an ordinary name gets the generated merge (Devin, PR 2625).
  const originOnlyOverride = !sharedRemote && !sharedMerge && configuredRemote === 'origin' && !merge
    && !isPullUpstream(`refs/heads/${branch}`);
  if ((configuredRemote !== sharedRemote || merge !== sharedMerge) && !originOnlyOverride) return { marked: true };
  // This start attested, so a fork, pull-ref or local-tracking upstream kept on
  // the reused branch name is stale evidence ownTreeRefusal still reads as
  // foreign; replace it with the origin branch a fresh branch-off records. A
  // same-repository heads upstream is left as configured, whatever the remote
  // is called (git's autoSetupMerge=inherit copies one onto a fresh branch, and
  // a same-repo alias such as `upstream` is not foreign evidence). Without
  // attestation the early return above keeps a foreign upstream in place
  // (Devin, PR 2625).
  const upstreamUrl = configuredRemote && configuredRemote !== '.' ? await remoteUrl(execFile, worktreePath, configuredRemote) : '';
  const sameRepoHeads = configuredRemote !== '.' && /^refs\/heads\/.+/.test(merge)
    && sameRepository(originUrl, upstreamUrl);
  if (isPullUpstream(merge, { localTracking: configuredRemote === '.' }) || configuredRemote === '.' || (configuredRemote !== '' && configuredRemote !== 'origin' && !sameRepoHeads)) {
    for (const key of [remoteKey, mergeKey]) {
      await git(execFile, worktreePath, ['config', '--local', '--unset-all', key]).catch(() => undefined);
    }
    configuredRemote = '';
    merge = '';
  }
  if (!(configuredRemote && merge)) {
    if (originUrl) {
      await git(execFile, worktreePath, ['config', '--local', remoteKey, 'origin']);
      await git(execFile, worktreePath, ['config', '--local', mergeKey, `refs/heads/${branch}`]);
    }
  }
  return { marked: true };
}

module.exports = { backfillPrMark, backfillUnmarkedPrBranches, bornInOwnWorktree, markOwnCheckout, originDefaultVerified, originHeadBranch, ownBaseCommit, ownBaseCommits, ownUpstreamTrusted, recordOwnBase, startRefAttestsOwn, worktreeOwnBranch };
