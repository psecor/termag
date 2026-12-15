// PR reviews in the simple UI: the review queue
// the sidebar's Reviews section and the Reviews page draw, built from the
// lab's PR pipeline (GET /api/prs: its review lanes, review groups and
// deferrals) and what termag knows of each review: a review session on a
// checkout of the PR, an agent review in a session's review pane (the lab's
// Review with Devin), and the rounds the user posted. Pure, for the tests.
import type { PrGroupMember, PrPipelineResponse, PrReviewers, PrReviewGroup, PrRow, PrWorkstreamLink } from '../services/api';
import { deferrals, lanesOf, rowParam } from '../utils/prPipeline';

/** Where a PR stands for the user, in the order the queue shows them. */
/** Reviewed is the finished ones (approved, or the PR merged or closed): folded at the page's foot, never counted. */
export type QueueSection = 'your-call' | 'pushed' | 'to-review' | 'reviewing' | 'waiting' | 'team' | 'reviewed';
export const SECTION_ORDER: readonly QueueSection[] = ['your-call', 'pushed', 'to-review', 'reviewing', 'waiting', 'team'];
export const SECTION_NAME: Record<QueueSection, string> = {
  'your-call': 'Your call',
  pushed: 'Changed since your review',
  'to-review': 'To review',
  reviewing: 'Reviewing',
  waiting: 'Waiting on the author',
  team: 'Asks your team',
  reviewed: 'Reviewed',
};
/** The sections that need the user now: what the sidebar counts. */
export const NEEDS_YOU: readonly QueueSection[] = ['your-call', 'pushed'];

/**
 * What the sidebar's Reviews section lists: what needs the user, what a reviewer
 * is reading, and every review session, whatever its section, since a review
 * session is listed here instead of in its space (reviewsData's sessionKeys
 * hides exactly these, so none is left with no row at all).
 */
export function sidebarItems(q: Pick<ReviewQueue, 'items' | 'grouped' | 'deferred'>): QueueItem[] {
  // A grouped request's row is its card on the Reviews page, and a deferred one's is folded away, but a review
  // session on either still lives here: a deferral hides a request, not a session.
  const session = (i: QueueItem) => i.session != null;
  return [...q.items.filter(i => NEEDS_YOU.includes(i.section) || i.section === 'reviewing' || session(i)), ...q.grouped.filter(session), ...q.deferred.filter(session)];
}

/** An agent review (the lab's review pane) of a PR, as the agent session's status carries it. */
export interface AgentReview {
  projectId: string;
  workstream: string;
  /** The pane's tmux session: slot 1 is the review role's own name. */
  session: string | null;
  number: number;
  url: string | null;
  reviewer: string;
  state: 'reviewing' | 'waiting' | 'done' | 'exited';
  /** Done and looked at since. */
  seen: boolean;
  /** When its state last changed, as the review sweep read it (the server's clock); absent from an older backend. */
  at?: string | null;
}

/** A review session's live state, as the sidebar's row has it. */
export type SessionState = 'working' | 'approval' | 'unread' | 'done' | 'error' | 'off';

/** What the user posted on a PR, and on which head (services/prReviewRounds.ts). */
export interface PostedRound {
  repo: string;
  number: number;
  round: number;
  headSha: string;
  event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
  comments: number;
  postedAt: string;
  /** The PR's title and author when it was posted (absent from an older backend). */
  title?: string;
  author?: string | null;
  /** What the user posted in the rounds before this one, oldest first. */
  earlier?: Array<{ round: number; headSha?: string; event: PostedRound['event']; comments: number; postedAt: string }>;
  /** The PR as GitHub has it now, where it could be read. */
  now: { state: 'open' | 'merged' | 'closed'; headSha: string | null; askedAgain: boolean; title: string; author: string | null; url: string } | null;
}

export interface QueueItem {
  /** owner/name#n */
  key: string;
  repo: string;
  number: number;
  title: string;
  author: string | null;
  url: string | null;
  section: QueueSection;
  /** The line under the title, in parts. */
  why: string[];
  /** When the row's state began, for its age. */
  at: string | null;
  row: PrRow | null;
  /** The review session on a checkout of the PR (the lab's "New workstream for #N"). */
  session: PrWorkstreamLink | null;
  agent: AgentReview | null;
  round: PostedRound | null;
  /** Ends a deferral (epoch ms). */
  deferredUntil: number | null;
}

export interface QueueGroup {
  group: PrReviewGroup;
  /** Members left to review, the viewer's own left out: of `shown` when the filters narrow the card. */
  left: number;
  /**
   * With filters set, the members that match them, in the group's order: the card lists only these and says
   * how many it hides. Review all together still reviews the whole group. Absent with no filters.
   */
  shown?: PrGroupMember[];
}

export interface ReviewQueue {
  items: QueueItem[];
  deferred: QueueItem[];
  /** Requests a group's card shows instead of a row: the sidebar still lists one with a review session. */
  grouped: QueueItem[];
  /** Finished reviews, newest first: they keep their session tied to the PR once it leaves the lanes. */
  reviewed: QueueItem[];
  groups: QueueGroup[];
  viewer: string | null;
  /** How many need the user: the sidebar's count. */
  needYou: number;
}

export const prKey = (repo: string, number: number) => `${repo}#${number}`;

/** Whether the user approved the PR in this round or a later one: in its latest posted round or any before it. */
/** The same commit: GitHub's full SHA and a reviewer's short one, in either case. */
export function sameHead(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const n = Math.max(7, Math.min(a.length, b.length));
  return a.slice(0, n).toLowerCase() === b.slice(0, n).toLowerCase();
}

/**
 * The rounds the user posted on a PR that were of `head`: a card's, or a follow-up's. Matched by the head, not the
 * round number, which a reviewer may well give again (round 1, after an approve and an ask again).
 */
export function postedAt(rounds: readonly PostedRound[], repo: string, number: number, head: string | null | undefined) {
  return rounds.filter(r => r.repo.toLowerCase() === repo.toLowerCase() && r.number === number)
    .flatMap(r => [r, ...(r.earlier ?? [])]).filter(x => sameHead(x.headSha, head));
}

/** An approval the user posted of this head. */
export function approvedSince(rounds: readonly PostedRound[], repo: string, number: number, head: string | null | undefined): boolean {
  return postedAt(rounds, repo, number, head).some(x => x.event === 'APPROVE');
}
/** "termag#804", the way rows are labelled. */
export const prShort = (repo: string, number: number) => `${repo.split('/')[1] ?? repo}#${number}`;

export interface QueueInputs {
  prs: PrPipelineResponse | null | undefined;
  now: number;
  /** A linked review session's live state; null when there is no such row. */
  sessionState?: (link: PrWorkstreamLink) => SessionState | null;
  agentReviews?: readonly AgentReview[];
  rounds?: readonly PostedRound[];
}

const REVIEW_LANES = new Set(['needs_my_review', 'team_review']);

/** The queue, every item in exactly one section. */
export function reviewQueue({ prs, now, sessionState, agentReviews = [], rounds = [] }: QueueInputs): ReviewQueue {
  const viewer = prs && prs.connected ? prs.viewer : null;
  const defer = deferrals(prs, now);
  const items = new Map<string, QueueItem>();
  // A PR is one item: the first put (an agent review's first), with a review session put after it attached.
  // Keyed without case: an agent review's repo is its URL's, a round's is stored lowercase, a row's is GitHub's own.
  const put = (it: QueueItem) => {
    const k = it.key.toLowerCase();
    const was = items.get(k);
    if (!was) items.set(k, it);
    else if (!was.session && it.session) items.set(k, { ...was, session: it.session });
  };

  const rows = lanesOf(prs).filter(l => REVIEW_LANES.has(l.id)).flatMap(l => l.rows)
    .filter((r): r is PrRow & { repo: string; number: number } => r.kind === 'pr' && !!r.repo && r.number != null);
  const byKey = new Map(rows.map(r => [prKey(r.repo, r.number), r]));
  // Any lane's row: an agent review can be of the user's own PR, and a PR you reviewed can be listed only
  // under merged or mine, neither of them a review lane. Keyed lowercase, as the rounds are.
  const anyRow = new Map(lanesOf(prs).flatMap(l => l.rows)
    .filter((r): r is PrRow & { repo: string; number: number } => r.kind === 'pr' && !!r.repo && r.number != null)
    .map(r => [prKey(r.repo.toLowerCase(), r.number), r]));
  // A PR that left the lanes (you reviewed it) keeps its stored link to the review session: a manual one.
  const earlier = new Map((prs && prs.connected ? prs.earlier ?? [] : []).filter(e => e.source === 'manual').map(e => [prKey(e.repo.toLowerCase(), e.number), e.workstream]));
  const latestRound = new Map<string, PostedRound>();
  const finished: QueueItem[] = [];
  // Finished reviews no one asked for again: a review lane can still list one (GitHub keeps a team's request after
  // any verdict), and it stays finished rather than coming back as a request.
  const settled = new Set<string>();
  for (const r of rounds) {
    const k = prKey(r.repo.toLowerCase(), r.number);
    const was = latestRound.get(k);
    if (!was || r.round > was.round) latestRound.set(k, r);
  }

  // Agent reviews first: a PR can have one whatever its lane, the user's own included.
  for (const a of agentReviews) {
    const repo = repoOfUrl(a.url);
    if (!repo) continue;
    const key = prKey(repo, a.number);
    const row = byKey.get(key) ?? null;
    const base = itemBase(key, repo, a.number, row, anyRow.get(prKey(repo.toLowerCase(), a.number)));
    if (a.state === 'reviewing') put({ ...base, section: 'reviewing', agent: a, why: [`${a.reviewer} is reading it`] });
    else if (a.state === 'waiting') put({ ...base, section: 'your-call', agent: a, why: [`${a.reviewer} needs an answer`] });
    else if (a.state === 'done' && !a.seen) put({ ...base, section: 'your-call', agent: a, why: [`${a.reviewer}'s review is ready`] });
  }

  // What the user posted: waiting on the author, or changed since.
  for (const [key, r] of latestRound) {
    const row = rows.find(x => x.repo.toLowerCase() === r.repo.toLowerCase() && x.number === r.number) ?? null;
    // The head couldn't be read (a GitHub blip): the round stands on what's known, open at the head it was posted
    // on and asked again only by a request newer than it (the lanes say), rather than dropping out and letting a
    // request GitHub kept after it come back as a new one.
    const now = r.now ?? {
      state: 'open' as const, headSha: null, askedAgain: !!row?.requestedAt && Date.parse(row.requestedAt) > Date.parse(r.postedAt),
      title: row?.title ?? r.title ?? prShort(r.repo, r.number), author: row?.author ?? r.author ?? null, url: row?.url ?? `https://github.com/${r.repo}/pull/${r.number}`,
    };
    const base = { ...itemBase(row ? prKey(row.repo, row.number) : key, row?.repo ?? r.repo, r.number, row), title: row?.title ?? now.title, author: row?.author ?? now.author, url: row?.url ?? now.url, round: { ...r, now } };
    // A review session is one the user started on the PR (a manual link), as on the rows' path below:
    // a session of theirs that merely has the PR's branch checked out is not.
    // Its row in a review lane, else in any lane (a merged PR, one of yours), else its stored link.
    const linked = row ?? anyRow.get(key) ?? null;
    const session = (linked?.workstream && linked.linkedBy === 'manual' ? linked.workstream : null) ?? earlier.get(key) ?? null;
    const changed = (now.headSha && now.headSha !== r.headSha) || now.askedAgain;
    const state = session && sessionState ? sessionState(session) : null;
    if (r.event === 'APPROVE' || now.state !== 'open') {
      const end = now.state === 'open' ? [] : [now.state];
      finished.push({ ...base, session, section: 'reviewed', why: [`you ${eventWord(r.event)}`, ...end], at: r.postedAt });
      if (!now.askedAgain) settled.add(key);
      continue;
    }
    if (changed) {
      put({ ...base, session, section: state === 'working' ? 'reviewing' : 'pushed', why: [now.askedAgain ? 'asked for your review again' : 'pushed since your review', `round ${r.round + 1}`], at: row?.requestedAt ?? null });
    } else {
      put({ ...base, session, section: 'waiting', why: [`you ${eventWord(r.event)}`, `${r.comments} ${r.comments === 1 ? 'comment' : 'comments'}`], at: r.postedAt });
    }
  }

  for (const r of rows) {
    if (settled.has(prKey(r.repo.toLowerCase(), r.number))) continue;
    const key = prKey(r.repo, r.number);
    const base = itemBase(key, r.repo, r.number, r);
    const session = r.workstream && r.linkedBy === 'manual' ? r.workstream : null;
    const state = session && sessionState ? sessionState(session) : null;
    const asks = r.lane === 'needs_my_review' && r.askedYou !== false;
    if (state === 'working') { put({ ...base, session, section: 'reviewing', why: [r.author ?? 'someone', 'the reviewer is reading it'] }); continue; }
    if (state === 'approval') { put({ ...base, session, section: 'your-call', why: [r.author ?? 'someone', 'the reviewer needs an answer'] }); continue; }
    // A review that failed (a rate limit, a crash) isn't one waiting to be posted: it needs you for another reason.
    if (session && state === 'error') { put({ ...base, session, section: 'your-call', why: [r.author ?? 'someone', 'the review stopped on an error'] }); continue; }
    if (session && (state === 'unread' || state === 'done')) { put({ ...base, session, section: 'your-call', why: [r.author ?? 'someone', 'reviewed', 'nothing posted yet'] }); continue; }
    put({ ...base, session, section: asks ? 'to-review' : 'team', why: [r.author ?? 'someone', asks ? 'asks you' : 'asks your team'] });
  }

  const all = [...items.values()];
  const shown: QueueItem[] = [];
  const deferred: QueueItem[] = [];
  for (const it of all) {
    const until = it.row ? defer.get(rowParam(it.row)) : undefined;
    // A deferral hides a request, never a review that needs you.
    if (until !== undefined && (it.section === 'to-review' || it.section === 'team')) deferred.push({ ...it, deferredUntil: until });
    else shown.push(it);
  }
  const groups = openGroupsOf(prs).map(group => ({ group, left: leftToReview(group, viewer).length }));
  // A grouped PR is shown in its group's card, not twice.
  // Lowercased: groups keep members as stored (lowercase), lane rows in GitHub's own case.
  const grouped = new Set(groups.flatMap(g => g.group.members.map(m => prKey(m.repo.toLowerCase(), m.number))));
  const folded = (it: QueueItem) => grouped.has(prKey(it.repo.toLowerCase(), it.number)) && (it.section === 'to-review' || it.section === 'team');
  const ungrouped = shown.filter(it => !folded(it));
  return {
    items: sortQueue(ungrouped),
    grouped: shown.filter(folded),
    deferred,
    // An approved PR asked again is a request once more, not a finished review.
    reviewed: finished.filter(it => !items.has(it.key.toLowerCase())).sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')),
    groups,
    viewer,
    needYou: ungrouped.filter(it => NEEDS_YOU.includes(it.section)).length,
  };
}

/**
 * A group's members left to review: open, not checked off, and not yours. The card's "N of M to review",
 * Review next and Review all together all go by it, so none counts or opens a closed PR the others skip.
 */
export function leftToReview(group: PrReviewGroup, viewer: string | null): PrGroupMember[] {
  // GitHub logins compare without case, as the lab's own counts do.
  const mine = (author: string | null) => !!viewer && !!author && author.toLowerCase() === viewer.toLowerCase();
  return group.members.filter(m => m.state === 'open' && !m.checked && !mine(m.author));
}

function itemBase(key: string, repo: string, number: number, row: PrRow | null, meta: PrRow | null = row): Omit<QueueItem, 'section' | 'why'> {
  return {
    key, repo, number,
    title: meta?.title ?? `${prShort(repo, number)}`,
    author: meta?.author ?? null,
    url: meta?.url ?? `https://github.com/${repo}/pull/${number}`,
    at: row?.requestedAt ?? row?.at ?? null,
    row, session: null, agent: null, round: null, deferredUntil: null,
  };
}

function openGroupsOf(prs: PrPipelineResponse | null | undefined): PrReviewGroup[] {
  return prs && prs.connected ? (prs.groups ?? []).filter(g => !g.closedAt && !g.done) : [];
}

function sortQueue(items: QueueItem[]): QueueItem[] {
  const order = new Map(SECTION_ORDER.map((s, i) => [s, i]));
  // Oldest request first within a section: it has waited longest.
  return [...items].sort((a, b) => (order.get(a.section)! - order.get(b.section)!) || (Date.parse(a.at ?? '') || 0) - (Date.parse(b.at ?? '') || 0));
}

function eventWord(e: PostedRound['event']): string {
  return e === 'REQUEST_CHANGES' ? 'requested changes' : e === 'APPROVE' ? 'approved' : 'commented';
}


/** owner/name of a GitHub PR URL, or null. */
export function repoOfUrl(url: string | null | undefined): string | null {
  const m = url ? /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/\d+/.exec(url) : null;
  return m ? `${m[1]}/${m[2]}` : null;
}

// ── Filters ────────────────────────────────────────────────────────────────
// The Reviews page's filter bar, GitHub's PR list's in spirit: which
// repositories, the review state, the author (bots apart), draft or ready,
// failing CI, and text over the title and number. They narrow every section,
// the group cards, Deferred and Reviewed; the sidebar's count is the whole queue.

export type ReviewStateFilter = 'not-approved' | 'approved' | 'changes';
export type DraftFilter = 'draft' | 'ready';

export interface QueueFilters {
  /** owner/name, compared without case; empty is every repository. */
  repos: string[];
  review: ReviewStateFilter | null;
  /** A GitHub login, compared without case. */
  author: string | null;
  hideBots: boolean;
  draft: DraftFilter | null;
  ciFailing: boolean;
  /** A PR reference (12, #12, termag#12, owner/termag#12), matched exactly, or text looked for in the title. */
  q: string;
}

export const NO_FILTERS: QueueFilters = { repos: [], review: null, author: null, hideBots: false, draft: null, ciFailing: false, q: '' };

export function hasFilters(f: QueueFilters): boolean {
  return f.repos.length > 0 || f.review !== null || f.author !== null || f.hideBots || f.draft !== null || f.ciFailing || f.q.trim() !== '';
}

/** What a filter reads of a PR: a queue item, or a review group's member. */
export interface FilterSubject {
  repo: string;
  number: number;
  title: string;
  author: string | null;
  row: PrRow | null;
  /** A group member's own read of its reviewers, used when its row has none. */
  reviewers?: PrReviewers | null;
}

/**
 * Where a PR's reviews stand. GitHub's review decision when the repo requires
 * reviews (REVIEW_REQUIRED is not approved yet, whoever approved: it still
 * wants a second approver or a code owner); with no review required, people's
 * latest opinions, a request for changes over an approval. Bots' reviews are
 * not counted. Unknown when nothing was read (no row, or an older backend).
 */
export function reviewStateOf(p: FilterSubject): 'approved' | 'changes' | 'none' | 'unknown' {
  const decision = p.row?.reviewDecision;
  if (decision === 'APPROVED') return 'approved';
  if (decision === 'CHANGES_REQUESTED') return 'changes';
  if (decision === 'REVIEW_REQUIRED') return 'none';
  const reviewers = p.row?.reviewers ?? p.reviewers ?? null;
  if (reviewers) return reviewers.changes.length > 0 ? 'changes' : reviewers.approved.length > 0 ? 'approved' : 'none';
  // The row says GitHub requires no review and its reviewers weren't read: nobody's opinion is known to be in.
  if (decision === null) return 'none';
  return 'unknown';
}

/** Apps that open PRs, by login as GitHub's GraphQL gives it (no [bot]). */
const BOT_AUTHORS = new Set([
  'dependabot', 'renovate', 'devin-ai-integration', 'github-actions', 'copilot', 'copilot-swe-agent', 'cursor', 'claude',
  'openai-codex', 'snyk-bot', 'mergify', 'pre-commit-ci',
]);

/** A login that is an app's: any [bot] login, or one of BOT_AUTHORS. */
export function isBotAuthor(login: string | null | undefined): boolean {
  if (!login) return false;
  const l = login.toLowerCase();
  return l.endsWith('[bot]') || BOT_AUTHORS.has(l);
}

export function matchesFilters(p: FilterSubject, f: QueueFilters): boolean {
  if (f.repos.length > 0 && !f.repos.some(r => r.toLowerCase() === p.repo.toLowerCase())) return false;
  if (f.author !== null && (p.author ?? '').toLowerCase() !== f.author.toLowerCase()) return false;
  if (f.hideBots && isBotAuthor(p.author)) return false;
  if (f.review !== null) {
    const state = reviewStateOf(p);
    if (f.review === 'not-approved' ? state !== 'none' && state !== 'changes' : state !== (f.review === 'approved' ? 'approved' : 'changes')) return false;
  }
  // Draft and CI are the lane row's: a PR with none matches neither filter.
  if (f.draft !== null && (!p.row || p.row.badges.includes('draft') !== (f.draft === 'draft'))) return false;
  if (f.ciFailing && !(p.row && (p.row.checksFailed || p.row.failingChecks.length > 0))) return false;
  const q = f.q.trim().toLowerCase();
  if (q && !matchesText(p, q)) return false;
  return true;
}

/**
 * The search box: a PR reference (12, #12, termag#12, owner/termag#12) matches
 * that PR's number exactly, in that repository when one is named; any other
 * text is looked for in the title. `q` is trimmed and lowercase.
 */
function matchesText(p: FilterSubject, q: string): boolean {
  const ref = /^(?:(?:([\w.-]+)\/)?([\w.-]+)#|#)?(\d+)$/.exec(q);
  if (ref) {
    const [, owner, name, n] = ref;
    if (Number(n) !== p.number) return false;
    if (!name) return true;
    const repo = p.repo.toLowerCase();
    return owner ? repo === `${owner}/${name}` : repo.split('/')[1] === name;
  }
  return p.title.toLowerCase().includes(q);
}

/** The queue as filtered: a group card stays while any of its members matches. */
export function filterQueue(q: ReviewQueue, f: QueueFilters): ReviewQueue {
  if (!hasFilters(f)) return q;
  const keep = (it: QueueItem) => matchesFilters(it, f);
  const items = q.items.filter(keep);
  return {
    ...q,
    items,
    deferred: q.deferred.filter(keep),
    grouped: q.grouped.filter(keep),
    reviewed: q.reviewed.filter(keep),
    groups: q.groups.flatMap(g => {
      const shown = g.group.members.filter(m => matchesFilters(memberSubject(m), f));
      return shown.length ? [{ ...g, shown, left: leftToReview({ ...g.group, members: shown }, q.viewer).length }] : [];
    }),
    needYou: items.filter(it => NEEDS_YOU.includes(it.section)).length,
  };
}

function memberSubject(m: PrGroupMember): FilterSubject {
  return { repo: m.repo, number: m.number, title: m.title, author: m.author, row: m.row, reviewers: m.reviewers ?? null };
}

/**
 * The one note under the filter bar, if any: "nothing" when nothing asks for a
 * review (filters or not), "no-match" when the queue has PRs but the filters
 * leave none of them, in any section, Deferred and Reviewed included. None
 * while the queue loads, failed or GitHub isn't connected: those say so themselves.
 */
export function queueNote(
  all: ReviewQueue, shown: ReviewQueue, f: QueueFilters, state: { loading: boolean; failed: boolean; disconnected: boolean; short?: boolean },
): 'nothing' | 'no-match' | null {
  if (state.loading || state.failed || state.disconnected) return null;
  // GitHub didn't answer the review search this time: an empty queue is unknown, not "nothing asks for your review".
  if (all.items.length === 0 && all.groups.length === 0) return state.short ? null : 'nothing';
  const any = shown.items.length + shown.groups.length + shown.deferred.length + shown.reviewed.length > 0;
  return hasFilters(f) && !any ? 'no-match' : null;
}

/** Whether GitHub left the review requests unread in this answer (GET /api/prs `incomplete`), so the queue may be short. */
export function reviewsShort(prs: PrPipelineResponse | null | undefined): boolean {
  return !!prs && prs.connected && (prs.incomplete ?? []).includes('review');
}

/**
 * Whether this answer named any part GitHub did not answer (GET /api/prs `incomplete`): the list
 * may be short, and the next read should ask GitHub again rather than serve the memo's partial one.
 */
export function prsPartial(prs: PrPipelineResponse | null | undefined): boolean {
  return !!prs && prs.connected && (prs.incomplete ?? []).length > 0;
}

/** Each section's count as the page shows it: its rows, and in To review its group cards. */
export function sectionCounts(q: ReviewQueue): Record<QueueSection, number> {
  const out = Object.fromEntries([...SECTION_ORDER, 'reviewed'].map(s => [s, 0])) as Record<QueueSection, number>;
  for (const it of q.items) out[it.section] += 1;
  out['to-review'] += q.groups.length;
  out.reviewed = q.reviewed.length;
  return out;
}

/** The repositories and authors the whole queue holds, for the filter menus: lowercase repos, logins as GitHub has them, sorted. */
export function filterOptions(q: ReviewQueue): { repos: string[]; authors: string[] } {
  const subjects: FilterSubject[] = [...q.items, ...q.deferred, ...q.reviewed, ...q.groups.flatMap(g => g.group.members.map(memberSubject))];
  const repos = new Set(subjects.map(s => s.repo.toLowerCase()));
  const authors = new Map<string, string>();
  for (const s of subjects) if (s.author && !authors.has(s.author.toLowerCase())) authors.set(s.author.toLowerCase(), s.author);
  const byName = (a: string, b: string) => a.toLowerCase().localeCompare(b.toLowerCase());
  return { repos: [...repos].sort(byName), authors: [...authors.values()].sort(byName) };
}

// The URL's names for the filters: ?review=not-approved&repo=owner/name&repo=…&author=…&bots=hide&draft=ready&ci=failing&q=…
const FILTER_PARAMS = ['review', 'repo', 'author', 'bots', 'draft', 'ci', 'q'] as const;
const REVIEW_VALUES: readonly ReviewStateFilter[] = ['not-approved', 'approved', 'changes'];
const DRAFT_VALUES: readonly DraftFilter[] = ['draft', 'ready'];
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const LOGIN_RE = /^[\w.[\]-]+$/;

/** The filters a URL's query names; a value it does not know is no filter. */
export function filtersFromSearch(params: URLSearchParams): QueueFilters {
  const review = params.get('review');
  const draft = params.get('draft');
  const author = params.get('author');
  return {
    repos: [...new Set(params.getAll('repo').filter(r => REPO_RE.test(r)))],
    review: REVIEW_VALUES.includes(review as ReviewStateFilter) ? review as ReviewStateFilter : null,
    author: author && LOGIN_RE.test(author) ? author : null,
    hideBots: params.get('bots') === 'hide',
    draft: DRAFT_VALUES.includes(draft as DraftFilter) ? draft as DraftFilter : null,
    ciFailing: params.get('ci') === 'failing',
    q: params.get('q') ?? '',
  };
}

/** `base` with its filter parameters replaced by these filters' (none set, none written). */
export function filtersToSearch(f: QueueFilters, base: URLSearchParams = new URLSearchParams()): URLSearchParams {
  const out = new URLSearchParams(base);
  for (const k of FILTER_PARAMS) out.delete(k);
  if (f.review) out.set('review', f.review);
  for (const r of f.repos) out.append('repo', r);
  if (f.author) out.set('author', f.author);
  if (f.hideBots) out.set('bots', 'hide');
  if (f.draft) out.set('draft', f.draft);
  if (f.ciFailing) out.set('ci', 'failing');
  if (f.q.trim()) out.set('q', f.q);
  return out;
}

/** Whether a URL's query names any filter, set or not: such a link is followed rather than the remembered choice. */
export function searchNamesFilters(params: URLSearchParams): boolean {
  return FILTER_PARAMS.some(k => params.has(k));
}

/**
 * What opening the page does with the remembered choice: a URL that names any filter parameter is the
 * user's choice now (a shared link included), so it is remembered as it is; a URL that names none brings the
 * remembered choice back, when there is one.
 */
export function filtersOnOpen(params: URLSearchParams, remembered: QueueFilters): { apply?: QueueFilters; remember?: QueueFilters } {
  if (searchNamesFilters(params)) return { remember: filtersFromSearch(params) };
  return hasFilters(remembered) ? { apply: remembered } : {};
}

interface FilterStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
const rememberedKey = (user: string) => `termag.chat.reviewFilters.${user.toLowerCase()}`;

/** The user's last filters in this browser, kept as the URL's query. */
export function readRememberedFilters(storage: FilterStorage | null, user: string | null): QueueFilters {
  if (!storage || !user) return NO_FILTERS;
  try {
    const raw = storage.getItem(rememberedKey(user));
    return raw ? filtersFromSearch(new URLSearchParams(raw)) : NO_FILTERS;
  } catch { return NO_FILTERS; }
}

export function writeRememberedFilters(storage: FilterStorage | null, user: string | null, f: QueueFilters): void {
  if (!storage || !user) return;
  try { storage.setItem(rememberedKey(user), filtersToSearch(f).toString()); } catch { /* private mode, full storage */ }
}

// ── Routes and links ───────────────────────────────────────────────────────

/** A PR's page in the simple UI. */
export function prPath(repo: string, number: number): string {
  const [owner, name] = repo.split('/');
  return `/pr/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${number}`;
}

/**
 * A PR named the ways people paste one: a GitHub URL, owner/name#N, or a
 * termag path that mirrors GitHub's (`/gh/<owner>/<name>/pull/<n>`, so
 * swapping github.com for termag in the address bar opens the review here).
 */
export function parsePrRef(raw: string): { repo: string; number: number } | null {
  const s = raw.trim();
  const url = /^(?:https?:\/\/)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i.exec(s);
  if (url) return { repo: `${url[1]}/${url[2]}`, number: Number(url[3]) };
  const path = /\/gh\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(s);
  if (path) return { repo: `${path[1]}/${path[2]}`, number: Number(path[3]) };
  const ref = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(s);
  if (ref) return { repo: `${ref[1]}/${ref[2]}`, number: Number(ref[3]) };
  return null;
}

const ORGS = 'org:example-org org:example-team';
const Q: Partial<Record<QueueSection, string>> = {
  'to-review': `is:open is:pr user-review-requested:@me ${ORGS}`,
  team: `is:open is:pr review-requested:@me -user-review-requested:@me ${ORGS}`,
  waiting: `is:open is:pr reviewed-by:@me -review-requested:@me -author:@me ${ORGS}`,
};

/** The same list on GitHub, so the queue can be checked against it. */
export function githubListUrl(section: QueueSection): string | null {
  const q = Q[section];
  return q ? `https://github.com/pulls?q=${encodeURIComponent(q)}` : null;
}

// ---- The sidebar redesign's reviews (user-projects-enabled) ----

/**
 * The blue "Review N pull requests" row: the PRs that ask for your review by name and that you haven't started (no
 * review session on them yet), with who asked, each once in the order the queue has them. Deferred ones aren't in
 * `queue.items`, so they don't count.
 */
export function reviewAsks(
  queue: Pick<ReviewQueue, 'items' | 'grouped'>,
  /**
   * The PRs the person's agent reviews are on (reviewsData agentReviews, read ones too: the queue drops a read one's
   * mark), by repository and number (agentReviewRepo); one whose repository isn't known started nothing here.
   */
  startedByAgents: ReadonlyArray<{ repo: string | null; number: number }> = [],
): { count: number; requesters: string[] } {
  // A request folded into a group's card on the Reviews page still asks you.
  const started = (i: QueueItem) => startedByAgents.some(a => a.repo !== null && a.number === i.number && a.repo.toLowerCase() === i.repo.toLowerCase());
  const asks = [...queue.items, ...queue.grouped].filter(i => i.section === 'to-review' && !i.session && !i.agent && !started(i));
  const requesters = [...new Set(asks.flatMap(i => (i.author ? [i.author] : [])))];
  return { count: asks.length, requesters };
}

/**
 * The review sessions that are your call (Your call, Pushed since your review), by their session's row key: they sit in
 * Needs you. Not one you `archived` (its row key): Needs you keeps a session in the list, so an archived review that
 * stayed your call could never leave it for Archived. The PR is still on the Reviews page.
 */
export function yourCallSessions(
  queue: Pick<ReviewQueue, 'items'>,
  keyOf: (projectId: string, workstream: string) => string,
  archived: ReadonlySet<string> = new Set(),
): Set<string> {
  return new Set(queue.items.filter(i => NEEDS_YOU.includes(i.section) && i.session)
    .map(i => keyOf(i.session!.projectId, i.session!.workstream))
    .filter(k => !archived.has(k)));
}

/** Two letters for an avatar: a login's first two parts' initials (ada-lovelace → AL), else its first two letters. */
export function loginInitials(login: string): string {
  const parts = login.split(/[-_.\s]+/).filter(Boolean);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : login.slice(0, 2);
  return letters.toUpperCase();
}

/** The mark a review session that's your call shows (yourCallSessions): Needs you's, unless it already needs you. */
export function reviewCallKind<K extends string>(kind: K, yourCall: boolean): K | 'approval' {
  return yourCall && kind !== 'approval' && kind !== 'unread' && kind !== 'error' ? 'approval' : kind;
}

/**
 * The repository an agent review is on: its PR URL's owner/name, else its checkout's one repository; null when
 * neither says (a shared viewer's review has no URL, and a multi-repo checkout can't tell).
 */
export function agentReviewRepo(url: string | null, checkoutRepoKeys: readonly string[] | undefined): string | null {
  const m = url ? /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/i.exec(url) : null;
  if (m) return m[1].toLowerCase();
  return checkoutRepoKeys && checkoutRepoKeys.length === 1 ? checkoutRepoKeys[0].toLowerCase() : null;
}
