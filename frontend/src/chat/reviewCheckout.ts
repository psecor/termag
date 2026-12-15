// A review session's checkout brought to its PR's head. A review of
// someone else's PR is read-only, so its reviewer can't fetch a head the author pushed after round 1: termag asks the
// box to move the checkout (routes/prs.ts reviewCheckout) when the session is open and idle, and before Check the
// fixes sends a round. One call per session and head at a time, wherever it starts.
import { prsApi } from '../services/api';
import { apiErrorText } from '../utils/prPipeline';
import type { FollowUpCheckout } from './reviewCard';

interface Session { projectId: string; workstream: string }

const running = new Map<string, Promise<FollowUpCheckout>>();
const tried = new Map<string, { answer: FollowUpCheckout; at: number }>();
/** Each session's last call, so the next waits for it: two at once would race on one worktree (Bugbot). */
const lanes = new Map<string, Promise<FollowUpCheckout>>();
/** How long an answer stands for the session's own catch-up (opening it, a turn ending): then it asks again. */
export const CATCH_UP_STANDS_MS = 5 * 60_000;
const laneOf = (repo: string, number: number, s: Session) => `${repo.toLowerCase()}#${number}|${s.projectId}|${s.workstream}`;
const keyOf = (repo: string, number: number, s: Session, head: string | null) => `${laneOf(repo, number, s)}|${head ?? ''}`;
const PREFIX = "Couldn't move the checkout: ";

/**
 * Asks the box to bring the session's checkout to the PR's head. `head` is the head the browser knows (the server
 * reads GitHub's itself): one call per session and head at a time, its answer standing CATCH_UP_STANDS_MS, and with
 * `again` (Check the fixes) only while it left the checkout on that head. A session's calls go one after another,
 * whatever head each is for. Never throws.
 */
export function catchUpCheckout(repo: string, number: number, s: Session, head: string | null, o: { again?: boolean } = {}): Promise<FollowUpCheckout> {
  const k = keyOf(repo, number, s, head);
  const going = running.get(k);
  if (going) return going;
  const had = tried.get(k);
  const onHead = had && 'at' in had.answer && had.answer.at === had.answer.head;
  if (had && Date.now() - had.at < CATCH_UP_STANDS_MS && (!o.again || onHead)) return Promise.resolve(had.answer);
  const ask = (): Promise<FollowUpCheckout> => prsApi.reviewCheckout(repo, number, s.projectId, s.workstream).then(
    r => ({ at: r.at, head: r.head, moved: r.moved, ...(r.kept ? { kept: r.kept } : {}) }),
    err => {
      const text = apiErrorText(err, "termag couldn't reach it");
      return { error: (text.startsWith(PREFIX) ? text.slice(PREFIX.length) : text).slice(0, 300) };
    },
  );
  const lane = laneOf(repo, number, s);
  const before = lanes.get(lane);
  // `ask` never rejects, so neither does a lane.
  const p = (before ? before.then(ask) : ask()).then(r => { tried.set(k, { answer: r, at: Date.now() }); running.delete(k); return r; });
  running.set(k, p);
  lanes.set(lane, p);
  void p.then(() => { if (lanes.get(lane) === p) lanes.delete(lane); });
  return p;
}

/** For tests: forgets every answer. */
export function resetCheckoutCatchUps(): void {
  running.clear();
  tried.clear();
  lanes.clear();
}
