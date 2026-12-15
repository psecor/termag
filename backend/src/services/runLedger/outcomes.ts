// What became of a PR, for the run ledger: the termag marker, the task type, the
// links a PR's title and body make to earlier PRs, and the signals the outcome pass reads from GitHub. Pure.
import { classifyAuthor, type ClassifyLists } from '../prAnalytics/classify';

export const TASK_TYPES = ['feature', 'fix', 'refactor', 'perf', 'docs', 'test', 'chore', 'review', 'other'] as const;
export type TaskType = typeof TASK_TYPES[number];
const isTaskType = (v: unknown): v is TaskType => typeof v === 'string' && (TASK_TYPES as readonly string[]).includes(v);

/** A title's conventional type as a task type, as deploy/termag-pr-create maps it. */
export function taskTypeOfTitle(title: string): TaskType {
  if (/^Revert "/.test(title)) return 'fix';
  const type = /^([A-Za-z]+)[(:!]/.exec(title)?.[1]?.toLowerCase() ?? '';
  switch (type) {
    case 'feat': return 'feature';
    case 'fix': case 'revert': return 'fix';
    case 'refactor': case 'perf': case 'docs': case 'test': return type;
    case 'chore': case 'ci': case 'build': case 'style': case 'deps': return 'chore';
    default: return 'other';
  }
}

export interface Marker { termagMarker: boolean; markerModel: string | null; markerEffort: string | null; markerTask: TaskType | null }

const isMarker = (line: string) => /^<!-- termag: .* -->$/.test(line);

/** Quoted Markdown examples are outside the wrapper metadata. */
function displacedMarker(lines: string[]): string | undefined {
  let fence = '';
  let candidate: string | undefined;
  for (const line of lines) {
    const text = fence ? line : line.replace(/^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/, '');
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (opening) {
      const [, run, rest] = opening;
      if (!fence && (run[0] === '~' || !rest.includes('`'))) fence = run;
      else if (fence[0] === run[0] && run.length >= fence.length && !rest.trim()) fence = '';
      continue;
    }
    if (fence) continue;
    if (line.startsWith('<sub>Opened from termag</sub>')) break;
    if (isMarker(line)) {
      if (candidate) return undefined;
      candidate = line;
    }
  }
  return candidate;
}

/** Read wrapper metadata, allowing notes before it and ignoring comments after the footer. */
export function markerOf(body: string | null | undefined): Marker {
  const lines = String(body ?? '').split('\n').map(line => line.replace(/\r$/, ''));
  const begin = lines.indexOf('<!-- TERMAG_PR_BODY_BEGIN -->');
  const end = begin >= 0 ? lines.indexOf('<!-- TERMAG_PR_BODY_END -->', begin + 1) : -1;
  let line: string | undefined;
  if (end < 0) {
    line = lines.map(line => line.trim()).filter(isMarker).pop();
  } else {
    const tail = lines.slice(end + 1);
    line = tail.find(line => line.trim() !== '');
    if (line && !isMarker(line)) line = displacedMarker(tail);
  }
  if (!line || !isMarker(line)) return { termagMarker: false, markerModel: null, markerEffort: null, markerTask: null };
  const fields = new Map(line.slice('<!-- termag: '.length, -' -->'.length).split(/\s+/).map(kv => {
    const i = kv.indexOf('=');
    return i > 0 ? [kv.slice(0, i), kv.slice(i + 1)] as const : [kv, ''] as const;
  }));
  const value = (k: string) => { const v = fields.get(k); return v && v.length <= 200 ? v : null; };
  const task = value('task');
  return { termagMarker: true, markerModel: value('model'), markerEffort: value('effort'), markerTask: isTaskType(task) ? task : null };
}

export interface PrLink { toRepo: string; toNumber: number; kind: 'fixes' | 'follow-up' | 'reverts'; source: 'trailer' | 'body' | 'revert' }

const REF = String.raw`((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)`;
const TRAILER = new RegExp(String.raw`^[ \t]*(Fixes|Follow-up to):?[ \t]+${REF}`, 'gim');
const MENTION = new RegExp(String.raw`\b(fix(?:es|ed)?|follow[- ]?up(?: to| of| on| for)?|regress(?:ion|ed)? (?:from|in|by)|introduced (?:in|by))[ \t]*:?[ \t]+${REF}`, 'gi');
const REVERTS = /\bReverts ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/g;
const REVERT_SHA = /\bThis reverts commit ([0-9a-f]{40})\b/gi;

/** The largest PR number a link can name: github_pr_links.toNumber is a Postgres int4. Anyone can type a larger one. */
export const MAX_PR_NUMBER = 2_147_483_647;

function ref(raw: string, repo: string): { toRepo: string; toNumber: number } | null {
  const [r, n] = raw.split('#');
  const toNumber = Number(n);
  if (!Number.isSafeInteger(toNumber) || toNumber <= 0 || toNumber > MAX_PR_NUMBER) return null;
  return { toRepo: (r || repo).toLowerCase(), toNumber };
}

/**
 * The earlier PRs a PR's title and body name: `Fixes:` and `Follow-up to` lines (the termag-pr skill's, as
 * trailers), other mentions ("fixes #12", "a follow-up to #12", "regression from #12"), and GitHub's Revert
 * ("Reverts owner/repo#12"). A number may be an issue's: the reader keeps only links that name a PR it has. Plus the
 * merge commits a revert's body names, for the caller to resolve to their PRs. Never the PR itself; each (PR, kind)
 * once, its strongest source kept (trailer, then revert, then body).
 */
export function linksOf(pr: { repo: string; number: number; title: string | null | undefined; body: string | null | undefined }): { links: PrLink[]; revertShas: string[] } {
  const repo = pr.repo.toLowerCase();
  const text = `${pr.title ?? ''}\n${pr.body ?? ''}`;
  const found: PrLink[] = [];
  const add = (raw: string | { toRepo: string; toNumber: number }, kind: PrLink['kind'], source: PrLink['source']) => {
    const r = typeof raw === 'string' ? ref(raw, repo) : raw;
    if (!r || (r.toRepo === repo && r.toNumber === pr.number)) return;
    found.push({ ...r, kind, source });
  };
  for (const m of text.matchAll(TRAILER)) add(m[2]!, /^fixes/i.test(m[1]!) ? 'fixes' : 'follow-up', 'trailer');
  for (const m of text.matchAll(MENTION)) add(m[2]!, /^follow/i.test(m[1]!) ? 'follow-up' : 'fixes', 'body');
  for (const m of text.matchAll(REVERTS)) add(`${m[1]}#${m[2]}`, 'reverts', 'revert');
  const rank = { trailer: 0, revert: 1, body: 2 } as const;
  const best = new Map<string, PrLink>();
  for (const l of found) {
    const k = `${l.toRepo}#${l.toNumber}|${l.kind}`;
    const was = best.get(k);
    if (!was || rank[l.source] < rank[was.source]) best.set(k, l);
  }
  const revertShas = [...new Set([...text.matchAll(REVERT_SHA)].map(m => m[1]!.toLowerCase()))];
  return { links: [...best.values()], revertShas };
}

/** The outcome pass's read of one PR (prAnalytics/github.ts OUTCOME_FIELDS). */
export interface OutcomeNode {
  id: string;
  number: number;
  title: string | null;
  body: string | null;
  createdAt: string;
  mergedAt: string | null;
  repository: { nameWithOwner: string };
  reviews: { nodes: Array<{ author: { login: string; __typename?: string } | null; state: string; commit: { oid: string } | null }> };
  reviewThreads: { nodes: Array<{ comments: { nodes: Array<{ author: { login: string; __typename?: string } | null }> } }> };
  commits: {
    totalCount: number;
    nodes: Array<{ commit: { oid: string; message: string; checkSuites: { totalCount?: number; nodes: Array<{ status: string; conclusion: string | null; checkRuns: { nodes: Array<{ name: string }> } }> } } }>;
  };
}

export interface OutcomeSignals {
  reviewRounds: number;
  humanChangeRequests: number;
  humanReviewThreads: number;
  bugbotFindings: number;
  botFindings: number;
  commits: number;
  humanCommits: number;
  ciFirstPush: 'pass' | 'fail' | null;
  ciReruns: number;
}

/** Whether any of a PR's Actions suites is still queued or running: its CI isn't final yet. */
export function ciPending(n: OutcomeNode): boolean {
  return n.commits.nodes.some(c => c.commit.checkSuites.nodes.some(s => s.status !== 'COMPLETED'));
}

/** Cursor Bugbot's GraphQL login (its review threads are its findings). */
export const BUGBOT_LOGIN = 'cursor';
const AGENT_TRAILER = /^co-authored-by:\s*(claude|devin|cursor|codex|kimi|copilot|gemini|openai|gpt)/im;
const isMerge = (message: string) => /^Merge (branch|remote-tracking branch|pull request|[0-9a-f]{7,40} into)/.test(message);
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/**
 * A PR's signals from its outcome read. People are classified as the PR ingester classifies authors; the PR's own
 * author is left out of reviews and threads, except Bugbot's. Human-added commits are counted for an agent PR only (`agentPr`).
 */
export function signalsOf(n: OutcomeNode, ctx: { authorLogin: string; agentPr: boolean; lists: ClassifyLists }): OutcomeSignals {
  const me = ctx.authorLogin.toLowerCase();
  const who = (a: { login: string; __typename?: string } | null) => ({ login: (a?.login ?? '').toLowerCase(), cls: classifyAuthor(a?.login ?? '', a?.__typename ?? '', ctx.lists) });
  // Bugbot is never the author's own review, even on a PR Cursor's agent opened (GraphQL names both `cursor`).
  const other = (w: { login: string }) => !!w.login && (w.login !== me || w.login === BUGBOT_LOGIN);
  const reviews = n.reviews.nodes.map(r => ({ ...r, who: who(r.author) })).filter(r => other(r.who));
  const firsts = n.reviewThreads.nodes.map(t => who(t.comments.nodes[0]?.author ?? null)).filter(other);
  const commits = n.commits.nodes.map(c => c.commit).filter(c => !isMerge(c.message));
  // CI: GitHub Actions on the first head that had any (a PR's first commits, pushed together, often have none).
  const firstRun = commits.find(c => c.checkSuites.nodes.length > 0);
  const suites = firstRun?.checkSuites.nodes ?? [];
  // More suites than the query read: one past the cap could have failed, so the first push's CI is unknown, not a pass.
  const capped = (firstRun?.checkSuites.totalCount ?? suites.length) > suites.length;
  const ciFirstPush = !firstRun || capped || suites.some(s => s.status !== 'COMPLETED') ? null
    : suites.every(s => PASSED.has(s.conclusion ?? '')) ? 'pass' : 'fail';
  let ciReruns = 0;
  for (const c of n.commits.nodes) {
    for (const s of c.commit.checkSuites.nodes) {
      const seen = new Map<string, number>();
      for (const r of s.checkRuns.nodes) seen.set(r.name, (seen.get(r.name) ?? 0) + 1);
      for (const k of seen.values()) ciReruns += k - 1;
    }
  }
  return {
    reviewRounds: new Set(reviews.flatMap(r => (r.commit?.oid ? [r.commit.oid] : []))).size,
    humanChangeRequests: reviews.filter(r => r.who.cls === 'human' && r.state === 'CHANGES_REQUESTED').length,
    humanReviewThreads: firsts.filter(w => w.cls === 'human').length,
    bugbotFindings: firsts.filter(w => w.login === BUGBOT_LOGIN).length,
    botFindings: firsts.filter(w => w.cls !== 'human' && w.login !== BUGBOT_LOGIN).length,
    commits: Math.max(0, n.commits.totalCount - (n.commits.nodes.length - commits.length)),
    humanCommits: ctx.agentPr ? commits.filter(c => !AGENT_TRAILER.test(c.message)).length : 0,
    ciFirstPush,
    ciReruns,
  };
}
