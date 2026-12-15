/**
 * Session follow's rules, pure: what a followed PR
 * looked like at the last read (the snapshot), what counts as a change since,
 * how changes wait together until an update is due, and when a follow ends.
 * The reads are prFollowGithub.ts's; the sweep that runs them is
 * prFollowWatch.ts.
 *
 * Every comment, review and check name here came from GitHub, written by
 * whoever could comment on the PR: it is data, kept short, and the update's
 * text (prFollowMessage.ts) quotes it as data, never as an instruction.
 */

export const FOLLOW_FLAG = 'session-follow-enabled' as const;

export type FollowInstruction = 'act' | 'tell';
export const FOLLOW_INSTRUCTIONS: readonly FollowInstruction[] = ['act', 'tell'];
export type FollowSource = 'opened' | 'manual';
export type FollowEndReason = 'merged' | 'closed' | 'unfollowed' | 'gone';

export function isFollowInstruction(v: unknown): v is FollowInstruction {
  return v === 'act' || v === 'tell';
}

/** The light read of a PR: only what says whether it changed. */
export interface PrLight {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  updatedAt: string | null;
  head: string | null;
  mergeable: string | null;
  reviewDecision: string | null;
  rollup: string | null;
  /**
   * How many of the head's checks are in each state ("IN_PROGRESS:8,SUCCESS:11"):
   * moves as each check finishes, where the rollup stays FAILURE after the first
   * failure.
   */
  counts: string | null;
}

export interface PrCheck { name: string; failed: boolean; required: boolean; url: string | null }
export interface PrItem {
  kind: 'comment' | 'thread' | 'review';
  id: string;
  author: string | null;
  bot: boolean;
  /** A review's state (APPROVED, CHANGES_REQUESTED, COMMENTED); null for a comment. */
  state: string | null;
  body: string;
  url: string | null;
  at: string;
  /** A review thread's file and line. */
  path: string | null;
  line: number | null;
  /**
   * The author is the repository's owner, a member of its organization or a collaborator on it, or a GitHub App
   * installed on it (Bugbot): their text is quoted to the agent. Anyone else's is named, never quoted, and wakes nobody.
   */
  trusted?: boolean;
  /**
   * What GitHub's author association says of a trusted person, no more: only an owner is sure to write; a member is
   * in the organization, and a collaborator may have been given read only. The block's label says which (#2035).
   */
  association?: 'OWNER' | 'MEMBER' | 'COLLABORATOR';
}

/** The detail read of a PR, made only when its light read changed. */
export interface PrDetail extends PrLight {
  viewer: string;
  checks: PrCheck[];
  items: PrItem[];
  /**
   * For each list GitHub answered full (more there than the read takes), the
   * time of the oldest item it returned: anything new before it was not read.
   */
  capped: string[];
}

export interface FollowSnapshot {
  v: 1;
  state: PrLight['state'];
  updatedAt: string | null;
  head: string | null;
  mergeable: string | null;
  reviewDecision: string | null;
  rollup: string | null;
  counts?: string | null;
  /** The checks already reported failed on `head`. */
  failed: string[];
  /** The newest comment or review time seen: anything later is new. */
  seenAt: string | null;
  /** Reads in a row that found no PR (a token that lost access, a deleted repo). */
  missing?: number;
  /** Only the missing count: no read has found the PR yet, so the next one that does is the baseline. */
  unread?: boolean;
}

export type FollowChange =
  /** `more`: failures past the names kept; `moreRequired`: how many of those are required (they sort first). */
  | { kind: 'checks-failed'; head: string | null; checks: { name: string; required: boolean; url: string | null }[]; more?: number; moreRequired?: number }
  | { kind: 'checks-passed'; head: string | null }
  | { kind: 'comment' | 'thread' | 'review' | 'bugbot'; id: string; author: string | null; state: string | null; body: string; url: string | null; at: string; path: string | null; line: number | null; trusted?: boolean; bot?: boolean; association?: PrItem['association'] }
  | { kind: 'conflict' }
  | { kind: 'approved' }
  /** More comments came than one read takes: some are only on GitHub. */
  | { kind: 'more' };

export interface FollowPending {
  changes: FollowChange[];
  /** Comments and reviews left out to keep the update short. */
  dropped: number;
}

/** The longest comment or review body an update keeps. */
export const BODY_MAX = 1500;
/** The most comments and reviews one update carries; the oldest beyond it are counted, not kept. */
export const ITEMS_MAX = 25;
/** The most failed checks one update names. */
export const CHECKS_MAX = 20;
/** A follow whose PR could not be found this many light reads in a row (an hour) ends as gone. */
export const MISSING_MAX = 60;

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);
export const isFailedConclusion = (c: unknown): boolean => typeof c === 'string' && FAILED_CONCLUSIONS.has(c);

/** Cursor's Bugbot comments as the `cursor` app. */
export function isBugbot(author: string | null, bot: boolean): boolean {
  return bot && !!author && /^cursor(\[bot\])?$/i.test(author);
}

function clip(s: string, max: number): string {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}

/** Whether the light read says the PR changed since the snapshot (or there is none yet). */
export function lightChanged(prev: FollowSnapshot | null, now: PrLight): boolean {
  if (!prev || prev.unread) return true;
  return prev.state !== now.state || prev.updatedAt !== now.updatedAt || prev.head !== now.head
    // UNKNOWN is GitHub still working it out, not a change.
    || (now.mergeable === 'UNKNOWN' ? false : prev.mergeable !== now.mergeable)
    || prev.reviewDecision !== now.reviewDecision || prev.rollup !== now.rollup
    || (prev.counts ?? null) !== now.counts;
}

/** The snapshot of a follow no read has found the PR for yet: only how many reads missed it. */
export function unreadSnapshot(missing: number): FollowSnapshot {
  return { v: 1, unread: true, missing, state: 'OPEN', updatedAt: null, head: null, mergeable: null, reviewDecision: null, rollup: null, counts: null, failed: [], seenAt: null };
}

/** What a list of failed checks past CHECKS_MAX loses: how many, and how many of those are required. */
function overflow(checks: { required: boolean }[]): { more?: number; moreRequired?: number } {
  const cut = checks.slice(CHECKS_MAX);
  const required = cut.filter(c => c.required).length;
  return { ...(cut.length ? { more: cut.length } : {}), ...(required ? { moreRequired: required } : {}) };
}

/** Required checks first, so the ones that wake the session are never the ones cut. */
const requiredFirst = <T extends { required: boolean }>(a: T, b: T) => Number(b.required) - Number(a.required);

function newest(items: PrItem[], from: string | null): string | null {
  return items.reduce<string | null>((m, i) => (m === null || i.at > m ? i.at : m), from);
}

/**
 * Compare a detail read with the snapshot: the new snapshot, and what changed.
 * The first read only sets the snapshot: a follow reports what happens after
 * it starts, not the PR's past. The viewer's own comments and reviews are not
 * changes (the agent answering, as the viewer, or the person).
 */
export function diffDetail(prior: FollowSnapshot | null, d: PrDetail): { snapshot: FollowSnapshot; changes: FollowChange[] } {
  const prev = prior && !prior.unread ? prior : null;
  // GitHub answers UNKNOWN while it recomputes mergeability (after a push, say): the last known answer stands.
  const mergeable = d.mergeable === 'UNKNOWN' && prev ? prev.mergeable : d.mergeable;
  const failedNow = d.checks.filter(c => c.failed);
  const sameHead = !!prev && prev.head === d.head;
  const reported = new Set(sameHead ? prev!.failed : []);
  const snapshot: FollowSnapshot = {
    v: 1, state: d.state, updatedAt: d.updatedAt, head: d.head, mergeable,
    reviewDecision: d.reviewDecision, rollup: d.rollup, counts: d.counts,
    // The checks failing now, every one already reported or reported below: one that went green drops out, so failing
    // again after a re-run is news, not a repeat (Devin, #2035).
    failed: [...new Set(failedNow.map(c => c.name))].sort(),
    seenAt: newest(d.items, prev?.seenAt ?? null),
  };
  if (!prev) return { snapshot, changes: [] };
  const changes: FollowChange[] = [];
  const fresh = failedNow.filter(c => !reported.has(c.name)).sort(requiredFirst);
  if (fresh.length) {
    changes.push({
      kind: 'checks-failed', head: d.head,
      checks: fresh.slice(0, CHECKS_MAX).map(c => ({ name: clip(c.name, 120), required: c.required, url: c.url })),
      ...overflow(fresh),
    });
  }
  if (d.rollup === 'SUCCESS' && (prev.rollup !== 'SUCCESS' || !sameHead)) changes.push({ kind: 'checks-passed', head: d.head });
  const viewer = d.viewer.toLowerCase();
  const items = d.items
    .filter(i => !prev.seenAt || i.at > prev.seenAt)
    .filter(i => !viewer || i.author?.toLowerCase() !== viewer)
    // A review with no body says only its verdict: an approval is the approval below, a bare comment review nothing.
    .filter(i => i.kind !== 'review' || i.body.trim() || i.state === 'CHANGES_REQUESTED')
    .sort((a, b) => a.at.localeCompare(b.at));
  // A list GitHub answered full, whose oldest item is new: there may be new ones older still that weren't read.
  if (d.capped.some(at => !prev.seenAt || at > prev.seenAt)) changes.push({ kind: 'more' });
  for (const i of items) {
    changes.push({
      kind: isBugbot(i.author, i.bot) ? 'bugbot' : i.kind,
      id: i.id, author: i.author, state: i.state, url: i.url, at: i.at, path: i.path, line: i.line, ...(i.bot ? { bot: true } : {}),
      // Someone who can't write to the repository: their text is never kept, so it can't reach the agent. Said
      // either way, so a change with no mark (one stored before the mark existed) reads as untrusted.
      ...(i.trusted === true ? { body: clip(i.body.trim(), BODY_MAX), trusted: true, ...(i.association ? { association: i.association } : {}) } : { body: '', trusted: false }),
    });
  }
  if (mergeable === 'CONFLICTING' && prev.mergeable !== 'CONFLICTING') changes.push({ kind: 'conflict' });
  if (d.reviewDecision === 'APPROVED' && prev.reviewDecision !== 'APPROVED') changes.push({ kind: 'approved' });
  return { snapshot, changes };
}

const isItem = (c: FollowChange): c is Extract<FollowChange, { id: string }> => 'id' in c;

/**
 * Add changes to what is waiting. Checks keep only the newest head's: a
 * failure on an older head was pushed over. A conflict that cleared before the
 * update went is dropped. Comments and reviews keep the newest ITEMS_MAX.
 */
export function mergePending(
  pending: FollowPending | null, changes: FollowChange[], now: { head: string | null; mergeable: string | null; reviewDecision: string | null },
): FollowPending {
  const all = [...(pending?.changes ?? []), ...changes];
  let dropped = pending?.dropped ?? 0;
  const items: FollowChange[] = [];
  const seen = new Set<string>();
  for (const c of all) {
    if (!isItem(c) || seen.has(c.id)) continue;
    seen.add(c.id);
    items.push(c);
  }
  if (items.length > ITEMS_MAX) {
    // Outside comments go first, oldest first, so a writer's comment (what makes the update due) is never the
    // one cut for them; past those, the oldest of the rest.
    const over = items.length - ITEMS_MAX;
    const cut = new Set([
      ...items.filter(c => isItem(c) && c.trusted !== true),
      ...items.filter(c => !(isItem(c) && c.trusted !== true)),
    ].slice(0, over));
    dropped += over;
    items.splice(0, items.length, ...items.filter(c => !cut.has(c)));
  }
  const out: FollowChange[] = [];
  const failed = new Map<string, { name: string; required: boolean; url: string | null }>();
  let passed = false;
  let more = 0;
  let moreRequired = 0;
  for (const c of all) {
    if (c.kind !== 'checks-failed' && c.kind !== 'checks-passed') continue;
    if (c.head !== now.head) continue;
    if (c.kind === 'checks-passed') { passed = true; continue; }
    // In order: a failure after a pass undoes the pass, and the failures before it, which went green (Devin and
    // Bugbot, #2035). So "then every check passed" only ever means a re-run that went green after the failure, and
    // the names are the ones failing now.
    if (passed) { failed.clear(); more = 0; moreRequired = 0; passed = false; }
    for (const k of c.checks) failed.set(k.name, k);
    more += c.more ?? 0;
    moreRequired += c.moreRequired ?? 0;
  }
  const names = [...failed.values()].sort(requiredFirst);
  const cut = overflow(names);
  more += cut.more ?? 0;
  moreRequired += cut.moreRequired ?? 0;
  if (names.length) out.push({ kind: 'checks-failed', head: now.head, checks: names.slice(0, CHECKS_MAX), ...(more ? { more } : {}), ...(moreRequired ? { moreRequired } : {}) });
  // Green after a failure on the same head (a re-run): the failure stays, said as fixed by the pass.
  if (passed) out.push({ kind: 'checks-passed', head: now.head });
  out.push(...items);
  if (all.some(c => c.kind === 'more') && items.length) out.push({ kind: 'more' });
  // A conflict or an approval that's undone before the update goes isn't news any more.
  if (all.some(c => c.kind === 'conflict') && now.mergeable === 'CONFLICTING') out.push({ kind: 'conflict' });
  if (all.some(c => c.kind === 'approved') && now.reviewDecision === 'APPROVED') out.push({ kind: 'approved' });
  return { changes: out, dropped };
}

/**
 * Whether a change is worth waking the session for on its own. A check that
 * isn't required failing, or every check going green, waits to go with the
 * next change that is: neither needs the agent by itself.
 */
export function isLoud(c: FollowChange): boolean {
  if (c.kind === 'checks-passed' || c.kind === 'more') return false;
  if (c.kind === 'checks-failed') return c.checks.some(k => k.required);
  // A comment from outside the repository's writers doesn't wake the session: it rides along, named only.
  if ('id' in c && c.trusted !== true) return false;
  return true;
}

/** Updates that land within this long of the first arrive as one (the RFC's 2 minutes). */
export const SETTLE_MS = 2 * 60_000;
/**
 * The least time between two updates to one session, across all the PRs it
 * follows (prFollowWatch.ts deliverDue reads the session's last): about one
 * CI run of termag's (8 to 10 minutes, and Bugbot's findings come up to 15
 * minutes after a push), so an update carries a run's results whole rather than
 * waking the box for each check, and a session's box is woken at most six
 * times an hour.
 */
export const MIN_GAP_MS = 10 * 60_000;

/** When the waiting changes are due to go: null while nothing loud waits. */
export function dueAt(f: { pending: FollowPending | null; pendingSince: Date | null; deliveredAt: Date | null }): number | null {
  if (!f.pending?.changes.some(isLoud) || !f.pendingSince) return null;
  const settle = f.pendingSince.getTime() + SETTLE_MS;
  const gap = f.deliveredAt ? f.deliveredAt.getTime() + MIN_GAP_MS : 0;
  return Math.max(settle, gap);
}

/** How a read ends a follow: a merge or a close; null while the PR is open. */
export function endOf(state: PrLight['state']): FollowEndReason | null {
  return state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : null;
}

/** The stored JSON read back, or null for anything that isn't one (a row from before, a hand edit). */
export function readSnapshot(v: unknown): FollowSnapshot | null {
  const s = v as FollowSnapshot | null;
  return s && typeof s === 'object' && s.v === 1 && typeof s.state === 'string' && Array.isArray(s.failed) ? s : null;
}

export function readPending(v: unknown): FollowPending | null {
  const p = v as FollowPending | null;
  return p && typeof p === 'object' && Array.isArray(p.changes) ? { changes: p.changes, dropped: typeof p.dropped === 'number' ? p.dropped : 0 } : null;
}
