// The chat history a cold page load asks for before it knows the view it
// needs: ChatRoute cannot tell it is an SDK chat until GET /api/projects
// answers (chat/simpleChat.ts needs the project), which is a round trip ahead
// of the history request. When the tab last had this very chat open, the
// route starts the request now and the view takes it when it mounts, so the
// two run in parallel instead of one after the other.
//
// Kept per chat, once, and only briefly: a preload nobody took is stale
// anyway, and the view's own request is then the one that stands.
import { chatApi, type ChatHistoryReply } from '../services/api';

/**
 * How long a preloaded answer waits for the view that asked for it. It is
 * measured from when the box answered, not from the ask: GET /api/projects'
 * tail (p99 3.05 s) and a cold path of 4–10 s are spent before the view can
 * take it. A minute is well past both, and still brief for a transcript of a
 * few MB.
 */
export const PRELOAD_TTL_MS = 60_000;

/** How many chats' answers may wait at once: the route starts one per mount, and one nobody took is stale anyway. */
export const PRELOAD_CHATS = 2;

interface Preload {
  /** When the ask went out: how long a still-unanswered one is waited for. */
  at: number;
  /** The same instant on the tab's own clock, so the load's fetch timing starts where the request did. */
  startedAt: number;
  /** When the box answered, so the view's wait is measured from then; null while the ask is out. */
  settledAt: number | null;
  /** Asked for without an ETag, so always whole; typed as the reply union the API answers with. */
  answer: Promise<ChatHistoryReply>;
  /** The timer that drops this entry if nobody takes it. */
  timer: ReturnType<typeof setTimeout> | null;
}

const byChat = new Map<string, Preload>();

const keyOf = (projectId: string, workstream: string) => `${projectId}|${workstream}`;

/** (Re)arm the drop for an entry nobody took; taking or replacing it clears the timer first. */
function expireIn(key: string, entry: Preload, ms: number): void {
  if (entry.timer != null) clearTimeout(entry.timer);
  const timer = setTimeout(() => { if (byChat.get(key) === entry) byChat.delete(key); }, ms);
  // A test or a worker should not be held open by a preload's timer.
  (timer as unknown as { unref?: () => void }).unref?.();
  entry.timer = timer;
}

/** Forget entries past their TTL, then the oldest past PRELOAD_CHATS. */
function prune(): void {
  const now = Date.now();
  for (const [key, entry] of byChat) {
    if (now - (entry.settledAt ?? entry.at) > PRELOAD_TTL_MS) byChat.delete(key);
  }
  while (byChat.size > PRELOAD_CHATS) byChat.delete(byChat.keys().next().value as string);
}

/** Start the history request for a chat now, for the view that is about to mount (once per chat). */
export function preloadHistory(projectId: string, workstream: string): void {
  const key = keyOf(projectId, workstream);
  if (byChat.has(key)) return;
  const answer = chatApi.history(projectId, workstream);
  const entry: Preload = { at: Date.now(), startedAt: performance.now(), settledAt: null, answer, timer: null };
  byChat.set(key, entry);
  // Nobody may ever take it (the project's answer says this is not an SDK
  // chat after all): its failure is the taker's to report, not an unhandled
  // one. Either way the wait is measured from when the box answered, and a
  // request still out at the TTL is not kept: the view's own ask then stands.
  const settled = () => { entry.settledAt = Date.now(); expireIn(key, entry, PRELOAD_TTL_MS); };
  answer.then(settled, settled);
  expireIn(key, entry, PRELOAD_TTL_MS);
  prune();
}

/** Forget a preload the route resolved will not be taken after all (a pane chat, a recovery view, a held project). */
export function dropPreload(projectId: string, workstream: string): void {
  const key = keyOf(projectId, workstream);
  const found = byChat.get(key);
  if (!found) return;
  if (found.timer != null) clearTimeout(found.timer);
  byChat.delete(key);
}

/**
 * The preloaded answer for a chat, taken once, with the time its request went
 * out (`performance.now()`, so the load's fetch timing starts where the
 * request did rather than where the view got round to waiting). Null when
 * there is none or it is too old.
 */
export function takeHistory(projectId: string, workstream: string): { answer: Promise<ChatHistoryReply>; startedAt: number } | null {
  const key = keyOf(projectId, workstream);
  const found = byChat.get(key);
  if (!found) return null;
  byChat.delete(key);
  if (found.timer != null) clearTimeout(found.timer);
  // From settlement: the ask's own time is not the tab's to pay twice for.
  if (Date.now() - (found.settledAt ?? found.at) > PRELOAD_TTL_MS) return null;
  return { answer: found.answer, startedAt: found.startedAt };
}

/** Forget every preload (tests). */
export function forgetPreloads(): void {
  for (const entry of byChat.values()) if (entry.timer != null) clearTimeout(entry.timer);
  byChat.clear();
}
