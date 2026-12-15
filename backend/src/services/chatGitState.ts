/**
 * Where a chat's checkout stood at its last turn end,
 * kept on the session's stored transcript row (`chat_transcripts.gitState`).
 * When the box is terminated and the chat continues on a new one, the first
 * turn there is told this, so Claude knows what went with the old disk.
 *
 * Read over `git-branch-state` (agent/git-branch-state.js, local refs only, no
 * fetch) right after the turn end's transcript pull. Small on purpose: the branch, HEAD, its
 * upstream, whether HEAD is pushed, counts of unpushed commits and of
 * uncommitted and untracked files, and the workstream's open PR. Never a file
 * name, a diff or the origin URL (which may carry a token).
 *
 * `checkout` is each repository's branch or detached HEAD, for the simple UI's
 * sidebar and context card (GET /api/projects `checkout`): the branch line
 * follows the live checkout, not the branch the session was created on
 * (Workstream.branch, never updated). A multi-repo project's workstream root is
 * no repository, so there each repository's worktree is read, and the record's
 * own fields stay empty.
 */

import { prisma } from '../db';
import { isChatRunnerProvider } from '../providers/registry';
import { sendToInstanceAgent } from './agentRegistry';
import { isWorkspace } from './projectRepos';
import { checkoutNameOf } from './checkoutOf';
import { projectDirFor } from './tmux';
import { isSpaceSlackChat } from './spaceSlack/slackChatName';
import { notifyWorkspaceChange } from './workspaceEvents';

/** The JSON of one record never exceeds this. */
export const GIT_STATE_MAX_BYTES = 1024;
const RPC_TIMEOUT_MS = 10_000;
const REF = /^[^\s\x00-\x1f\x7f~^:?*[\\]{1,200}$/;
const SHA = /^[0-9a-f]{40,64}$/;

export interface ChatGitState {
  /** null: a detached HEAD, or not a checkout. */
  branch: string | null;
  head: string | null;
  /** The branch's upstream (`origin/feat`), null when it was never pushed. */
  upstream: string | null;
  /** HEAD is on its upstream. null: it can't be told (no upstream, or its ref is gone). */
  pushed: boolean | null;
  /** Commits on HEAD its upstream lacks; with no upstream, those its base branch lacks. */
  unpushed: number | null;
  /** The base `unpushed` counted against, when there is no upstream (`origin/main`). */
  unpushedAgainst?: string;
  uncommitted: number | null;
  untracked: number | null;
  pr: { number: number; url: string } | null;
  at: string;
  /** Each repository's checkout, by position; one entry with `repo` null in a single-repository project. Absent on older records. */
  checkout?: CheckoutEntry[];
}

/** One repository's checkout at a turn end. */
export interface CheckoutEntry {
  /** The repository's directory in a multi-repo project (ProjectRepo name); null in a single-repository one. */
  repo: string | null;
  /** null: a detached HEAD. */
  branch: string | null;
  head: string | null;
  /** origin's default branch (`main`), which `aheadOfBase` is counted against. */
  base: string | null;
  /** Commits on HEAD that origin/<base> lacks; 0 on a detached HEAD means HEAD is a commit of the default branch. */
  aheadOfBase: number | null;
}

/** One entry's JSON never exceeds this (8 repositories stay under 4 KiB). */
export const CHECKOUT_ENTRY_MAX_BYTES = 448;
// As ProjectRepo names are (services/projectRepos.ts REPO_NAME_RE).
const REPO_DIR = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

const count = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null);
const ref = (v: unknown): string | null => (typeof v === 'string' && REF.test(v) ? v : null);

/** The record from a `git-branch-state` answer, every field re-validated. */
export function gitStateFrom(raw: Record<string, unknown>, pr: ChatGitState['pr'], at: Date): ChatGitState {
  const upstream = ref(raw.upstream);
  const abKnown = raw.abKnown === true;
  const ahead = count(raw.ahead);
  const baseBranch = ref(raw.baseBranch);
  const aheadOfBase = count(raw.aheadOfBase);
  const state: ChatGitState = {
    branch: ref(raw.branch),
    head: typeof raw.head === 'string' && SHA.test(raw.head) ? raw.head : null,
    upstream,
    pushed: upstream && abKnown && ahead != null ? ahead === 0 : null,
    unpushed: upstream ? (abKnown ? ahead : null) : aheadOfBase,
    ...(!upstream && aheadOfBase != null && baseBranch ? { unpushedAgainst: `origin/${baseBranch}` } : {}),
    // An older agent reports dirtiness only, not counts.
    uncommitted: count(raw.changed),
    untracked: count(raw.untracked),
    pr: pr && Number.isSafeInteger(pr.number) && pr.number > 0 && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url) ? pr : null,
    at: at.toISOString(),
  };
  return Buffer.byteLength(JSON.stringify(state)) <= GIT_STATE_MAX_BYTES ? state : { ...state, branch: null, upstream: null };
}

/** A repository's checkout from a `git-branch-state` answer, re-validated; null when it is no checkout. */
export function checkoutFrom(raw: Record<string, unknown>, repo: string | null): CheckoutEntry | null {
  const head = typeof raw.head === 'string' && SHA.test(raw.head) ? raw.head : null;
  const branch = ref(raw.branch);
  if (!head && !branch) return null;
  const entry: CheckoutEntry = {
    repo: typeof repo === 'string' && REPO_DIR.test(repo) ? repo : null, branch, head, base: ref(raw.baseBranch), aheadOfBase: count(raw.aheadOfBase),
  };
  // Past the cap the base goes first (the longest names it takes still fit without it), then the branch.
  const fits = (e: CheckoutEntry) => Buffer.byteLength(JSON.stringify(e)) <= CHECKOUT_ENTRY_MAX_BYTES;
  if (fits(entry)) return entry;
  const noBase = { ...entry, base: null, aheadOfBase: null };
  return fits(noBase) ? noBase : { ...noBase, branch: null };
}

/**
 * What the branch line and its tip show of a checkout (frontend chat/checkoutLabel.ts): each repository's branch,
 * commit and default branch, and whether a detached HEAD is on it. A change to any of them is pushed.
 */
export function checkoutKey(c: CheckoutEntry[] | undefined | null): string {
  return JSON.stringify((c ?? []).map(e => [e.repo, e.branch, e.head, e.base, e.aheadOfBase === 0]));
}

/** A stored record's checkout, each entry re-checked; null for an older record or something else. */
export function checkoutOf(v: unknown): CheckoutEntry[] | null {
  const s = parseGitState(v);
  if (!s || !Array.isArray(s.checkout)) return null;
  const out = s.checkout.flatMap(e => {
    if (!e || typeof e !== 'object') return [];
    const c = checkoutFrom({ branch: e.branch, head: e.head, baseBranch: e.base, aheadOfBase: e.aheadOfBase }, e.repo);
    return c ? [c] : [];
  });
  return out.length ? out : null;
}

/** A stored record, or null when the column holds something else. */
export function parseGitState(v: unknown): ChatGitState | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== 'string') return null;
  return o as unknown as ChatGitState;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * One line for the agent: "Last state on the old box: HEAD at abc1234 on a
 * branch, 1 commit not pushed to its upstream (lost), 2 uncommitted files
 * lost." Fixed wording, a short SHA and counts only: no branch, upstream or
 * repository name, since the notice is hidden from the person (only the model
 * reads it) and a ref name is free text whoever made the branch chose. The
 * agent can run git on the new box for the names.
 */
export function describeGitState(s: ChatGitState | null): string {
  // A multi-repo record keeps only its repositories' checkouts, which the notice does not describe (yet).
  if (!s || s.checkout?.some(c => c.repo !== null)) return 'No git state was recorded on the old box.';
  const parts: string[] = [];
  const sha = s.head && /^[0-9a-f]{7,64}$/.test(s.head) ? s.head.slice(0, 7) : null;
  parts.push(sha ? `HEAD at ${sha} ${s.branch ? 'on a branch' : '(detached)'}` : 'no commit');
  const n = (v: number | null | undefined) => (Number.isSafeInteger(v) && (v as number) > 0 ? v as number : 0);
  if (s.upstream) {
    if (s.pushed === true) parts.push('pushed to its upstream');
    else if (n(s.unpushed)) parts.push(`${plural(n(s.unpushed), 'commit')} not pushed to its upstream (lost)`);
    else parts.push('whether it was pushed is unknown');
  } else if (sha) {
    parts.push(n(s.unpushed) ? `never pushed, ${plural(n(s.unpushed), 'commit')} not on the default branch (lost)` : 'never pushed');
  }
  const lost: string[] = [];
  if (n(s.uncommitted)) lost.push(plural(n(s.uncommitted), 'uncommitted file'));
  if (n(s.untracked)) lost.push(plural(n(s.untracked), 'untracked file'));
  if (lost.length) parts.push(`${lost.join(' and ')} lost`);
  else if (s.uncommitted === 0 && s.untracked === 0) parts.push('nothing uncommitted');
  if (s.pr && Number.isSafeInteger(s.pr.number) && s.pr.number > 0) parts.push(`an open PR #${s.pr.number}`);
  const at = typeof s.at === 'string' && !Number.isNaN(Date.parse(s.at)) ? new Date(s.at).toISOString() : 'unknown';
  return `Last state on the old box: ${parts.join(', ')}. Recorded at its last turn end, ${at}.`;
}

/** The workstream's PR, unless GitHub says it is closed or merged. */
async function openPrOf(workstreamId: string): Promise<ChatGitState['pr']> {
  const link = await prisma.workstreamPr.findFirst({ where: { workstreamId }, orderBy: { updatedAt: 'desc' }, select: { repo: true, number: true } });
  if (!link) return null;
  const known = await prisma.githubPr.findFirst({ where: { repo: link.repo, number: link.number }, select: { state: true } });
  if (known && known.state !== 'OPEN') return null;
  return { number: link.number, url: `https://github.com/${link.repo}/pull/${link.number}` };
}

/**
 * Record the chat's git state on its live stored session, after a turn end.
 * Only for the box the project lives on, a chat-runner chat that is not an
 * ask's, a session the store already has, and the flag on for the owner. A
 * failure is logged; it never touches the turn.
 */
export async function recordChatGitState(chat: { instanceId: string; projectId: string; workstreamId: string }, now = new Date()): Promise<void> {
  try {
    const ws = await prisma.workstream.findUnique({
      where: { id: chat.workstreamId },
      select: {
        name: true, projectId: true,
        askThread: { select: { id: true } },
        workflows: { where: { type: 'agent' }, select: { provider: true } },
        project: {
          select: {
            name: true, kind: true, instanceId: true, layout: true, instance: { select: { hostHome: true } },
            // A repository still cloning (one added since) has no worktree to read yet.
            repos: { where: { setupStatus: 'ready' }, select: { name: true }, orderBy: { position: 'asc' } },
            user: { select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } },
          },
        },
      },
    });
    if (!ws || ws.projectId !== chat.projectId || ws.project.instanceId !== chat.instanceId) return;
    if (ws.askThread || !ws.workflows.some(w => isChatRunnerProvider(w.provider))) return;
    // A Slack thread's chat runs in main's checkout and has no `.worktrees/slack-*` to read.
    if (isSpaceSlackChat(ws.project, ws.name)) return;
    const current = await prisma.chatTranscript.findFirst({ where: { projectId: chat.projectId, workstreamId: chat.workstreamId, current: true }, select: { sessionId: true, gitState: true } });
    if (!current) return;
    // A Restart's continuation reads the checkout it runs in, the session it continues'.
    const cwd = projectDirFor({ name: ws.project.name, user: ws.project.user, instance: { hostHome: ws.project.instance?.hostHome ?? null } }, await checkoutNameOf(ws.projectId, ws.name));
    const read = (dir: string) => sendToInstanceAgent(chat.instanceId, 'git-branch-state', { cwd: dir }, RPC_TIMEOUT_MS) as Promise<Record<string, unknown>>;
    const pr = await openPrOf(chat.workstreamId);
    let state: ChatGitState;
    if (isWorkspace(ws.project)) {
      // Each repository's worktree, read together (at most eight, as the PR lanes read them). One that can't be read
      // keeps what the last turn end recorded for it, so a timeout doesn't drop it from the line; one never read is left out.
      const repos = ws.project.repos ?? [];
      const before = checkoutOf(current.gitState) ?? [];
      const raws = await Promise.all(repos.map(r => read(`${cwd}/${r.name}`).catch(() => null)));
      const got = raws.map((raw, i) => (raw ? checkoutFrom(raw, repos[i].name) : null));
      // None could be read: nothing is recorded, as before there was a per-repository read.
      if (got.every(c => c === null)) return;
      const checkout = got.flatMap((c, i) => {
        const kept = c ?? (raws[i] === null ? before.find(e => e.repo === repos[i].name) : undefined);
        return kept ? [kept] : [];
      });
      state = { ...gitStateFrom({}, pr, now), checkout };
    } else {
      const raw = (await read(cwd)) ?? {};
      const c = checkoutFrom(raw, null);
      state = { ...gitStateFrom(raw, pr, now), checkout: c ? [c] : [] };
    }
    await prisma.chatTranscript.updateMany({
      where: { projectId: chat.projectId, workstreamId: chat.workstreamId, sessionId: current.sessionId },
      data: { gitState: state as unknown as object, gitStateAt: now },
    });
    // Everyone who lists the project (its owner and those it's shared with) re-reads it when the branch line changed.
    if (checkoutKey(checkoutOf(current.gitState)) !== checkoutKey(state.checkout)) {
      const shares = await prisma.projectShare.findMany({ where: { projectId: chat.projectId }, select: { userId: true } });
      for (const u of new Set([ws.project.user.id, ...shares.map(s => s.userId)])) notifyWorkspaceChange(u, 'projects');
    }
  } catch (err) {
    console.error('[TRANSCRIPT] %s--%s: git state not recorded: %s', chat.projectId, chat.workstreamId, err instanceof Error ? err.message : String(err));
  }
}
