/**
 * Clear on a space orchestrator thread (slack/session/claims.ts resetAgentConversation, through
 * onConversationReset): a fresh session, so its provenance (mixed, the memory snapshot) may start over, but only
 * once the box's chat for the thread is a fresh session too, and only if nothing marked it since.
 *
 *   1. read the thread's row, its provenance columns as they are;
 *   2. reset the thread's chat on the box (`chat-reset`): until then its Claude session still holds the
 *      editor-written context, and clearing mixed would open tools over it (review 4496917100);
 *   3. clear the provenance only if those columns are unchanged since step 1: a turn that marked it mixed
 *      meanwhile (an editor's message, in the old session or the new one) keeps it mixed (review 4496917218). The
 *      columns, not the row's updatedAt, which a run's claim release also moves (review 4497261498); markMixed
 *      moves a seq in mixedReasons on every write, so a merge to the same reasons still shows.
 *
 * Any failure keeps the session mixed: the runner's next turn is a guest, which is the safe side.
 *
 * chat-reset goes over the box's agent socket, which only one orchestrator process holds, and Slack's Clear may land
 * in another (review 4593625933). So the box's reset is durable: a Clear that couldn't reset every chat records its
 * mark as the row's boxResetOwedAt, and one that did clears any owed one. The driver, which sends from the process
 * holding the socket (wake.ts drains there), settles an owed reset first (settleOwedReset): it resets the chats, or
 * doesn't send. So a Slack thread that says it started over never resumes the old session. Null owes nothing, so a
 * column added by db push (which runs no backfill) starts every existing thread as settled.
 */
import type { SlackChat } from './slackChat';

export interface ClearDeps {
  thread(channelId: string, threadTs: string): Promise<{ scope: string; spaceId: string | null; routeSeq: number; mixedReasons: unknown; memoryVersions: unknown } | null>;
  /**
   * The binding's chats on the orchestrator box, the owner's and the guest's (slackChat.ts, one per profile), those
   * that were made; null when there is no box (no session to reset).
   */
  spaceChat(spaceId: string, channelId: string, threadTs: string, routeSeq: number): Promise<{ host: { userId: string; instanceId: string }; chats: SlackChat[] } | null>;
  /** Writes the thread's session mark (resetAt), whatever claim holds the row. */
  markReset(channelId: string, threadTs: string, at: Date): Promise<void>;
  /** chat-reset on the box; throws when the box didn't confirm it. */
  resetBoxChat(host: { userId: string; instanceId: string }, chat: SlackChat): Promise<void>;
  /** The session mark of a Clear whose chat-reset is still owed to the box (boxResetOwedAt), or null. */
  owedReset(channelId: string, threadTs: string): Promise<Date | null>;
  /** Records a Clear's chat-reset as owed, at its mark; never moves it back. */
  oweReset(channelId: string, threadTs: string, mark: Date): Promise<void>;
  /** The box's chats were reset for `mark`: an owed reset at or before it is settled. */
  settleReset(channelId: string, threadTs: string, mark: Date): Promise<void>;
  /** Clears mixedAt, mixedReasons and memoryVersions only while those columns are still what `seen` holds. */
  clearProvenanceIfUnchanged(channelId: string, threadTs: string, seen: { mixedReasons: unknown; memoryVersions: unknown }): Promise<boolean>;
  log?(line: string): void;
}

export type ClearOutcome = 'not-space' | 'cleared' | 'kept';

/**
 * Clears (and owed resets, settleOwedReset) in flight in this process, by thread key, one at a time: a turn on the
 * thread waits for them (clearSettled).
 */
const inFlight = new Map<string, Promise<unknown>>();

/** How many Clears of a thread have started in this process: a turn that saw it change wrote nothing of the old session. */
const generations = new Map<string, number>();
/** Threads whose Clear generation is kept, the oldest dropped past it (review 4497825257): a turn compares it only within its own run. */
export const MAX_CLEAR_GENERATIONS = 10_000;
let nextGeneration = 0;
export function clearGeneration(key: string): number { return generations.get(key) ?? 0; }
function bumpGeneration(key: string): void {
  // A process-wide counter, never reused, so a dropped entry's thread can't read an old value as unchanged.
  generations.delete(key);
  generations.set(key, ++nextGeneration);
  while (generations.size > MAX_CLEAR_GENERATIONS) generations.delete(generations.keys().next().value!);
}

/**
 * The driver's wait for a Clear of this thread, at most `maxMs`. True once none is in flight; false when one is
 * still running after the wait, and then the turn is not sent (review 4497545473): it would land in the chat the
 * reset is about to wipe.
 */
export async function clearSettled(key: string, maxMs = 20_000): Promise<boolean> {
  const pending = inFlight.get(key);
  if (!pending) return true;
  const done = await Promise.race([pending.then(() => true, () => true), new Promise<boolean>(r => { const t = setTimeout(() => r(false), maxMs); t.unref?.(); })]);
  return done && !inFlight.has(key);
}

/** `landed`: the Slack-side reset's own write (claims.ts); the row is read only after it. */
export function clearSpaceSession(key: string, deps: ClearDeps, landed: Promise<void> = Promise.resolve()): Promise<ClearOutcome> {
  bumpGeneration(key);
  // One Clear of a thread at a time: a second waits for the first, so the one in flight (what clearSettled waits on)
  // never finishes while an earlier chat-reset is still running, and a turn can't land in the chat it wipes (review 4499227736).
  const before = inFlight.get(key);
  const run = Promise.all([before?.catch(() => undefined), landed])
    .then(() => clearOnce(key, deps))
    .finally(() => { if (inFlight.get(key) === run) inFlight.delete(key); });
  inFlight.set(key, run);
  return run;
}

async function clearOnce(key: string, deps: ClearDeps): Promise<ClearOutcome> {
  const i = key.indexOf(':');
  if (i <= 0) return 'not-space';
  const channelId = key.slice(0, i);
  const threadTs = key.slice(i + 1);
  const row = await deps.thread(channelId, threadTs);
  if (!row || row.scope !== 'space' || !row.spaceId) return 'not-space';
  // The session mark, written here and unfenced: claims.ts's own resetAt write is fenced by a running turn's claim,
  // so a turn in another process would never see a Clear through it (review 4498140817). Every process's driver
  // reads it (sessionMark): a recent one it didn't finish itself means a Clear is running there (4498115068).
  const mark = new Date();
  // Owed before anything is tried, and settled only once every chat is reset: a Clear that dies or throws anywhere
  // in between (a drain, a crash, a failed lookup) leaves the reset owed, and the next turn does it first wherever it
  // is sent from (review 4623305901).
  await deps.oweReset(channelId, threadTs, mark);
  await deps.markReset(channelId, threadTs, mark);
  const state = { boxMayStillReset: false };
  try {
    return await resetThenClear(key, channelId, threadTs, row, deps, state, mark);
  } finally {
    // Finished, whatever the outcome: a Clear the box refused is not one still running (review 4498698531). One
    // whose chat-reset timed out may still be resetting on the box, so its mark stays "maybe running" for the grace,
    // and a turn sent meanwhile is held rather than wiped by the late reset (review 4498804590).
    if (!state.boxMayStillReset) rememberDone(key, mark.toISOString());
  }
}

async function resetThenClear(
  key: string, channelId: string, threadTs: string,
  row: { spaceId: string | null; routeSeq: number; mixedReasons: unknown; memoryVersions: unknown },
  deps: ClearDeps,
  state: { boxMayStillReset: boolean },
  mark: Date,
): Promise<ClearOutcome> {
  const why = await resetChats(row, channelId, threadTs, deps);
  if (why) {
    if (/timed out/i.test(why)) state.boxMayStillReset = true;
    // Still owed (clearOnce wrote it first): the next turn resets the chats before it is sent.
    deps.log?.(`[SPACE-SLACK] ${key}: Clear could not reset the box's chat, so the session stays mixed and the next turn resets it first: ${why}`);
    return 'kept';
  }
  await deps.settleReset(channelId, threadTs, mark);
  const cleared = await deps.clearProvenanceIfUnchanged(channelId, threadTs, { mixedReasons: row.mixedReasons, memoryVersions: row.memoryVersions });
  if (!cleared) deps.log?.(`[SPACE-SLACK] ${key}: the session changed during Clear; its provenance is kept`);
  return cleared ? 'cleared' : 'kept';
}

/** chat-reset of every profile's chat of the binding; the first failure's message, or null when all were reset. */
async function resetChats(row: { spaceId: string | null; routeSeq: number }, channelId: string, threadTs: string, deps: ClearDeps): Promise<string | null> {
  const found = await deps.spaceChat(row.spaceId!, channelId, threadTs, row.routeSeq);
  // Every profile's chat: a guest's session holds the same thread's context (review 4569168179).
  for (const chat of found?.chats ?? []) {
    try {
      await deps.resetBoxChat(found!.host, chat);
    } catch (err) {
      return (err as Error).message;
    }
  }
  return null;
}

/**
 * Before a turn is sent: a Clear whose chat-reset didn't reach the box (boxResetOwedAt set) is finished here,
 * in the process the turn is sent from, which holds the box's socket (review 4593625933). True when the box's chats
 * are a fresh session for the thread's mark; false when they couldn't be reset, and then the turn is not sent.
 * Provenance is left as the Clear left it (kept mixed): the next Clear clears it.
 */
export function settleOwedReset(key: string, deps: ClearDeps): Promise<boolean> {
  // On the thread's Clear chain (review 4593870607): a Clear asked for meanwhile runs after this reset, never during
  // it, and the driver's Clear checks, which come after this, see it.
  const before = inFlight.get(key);
  const run = Promise.resolve(before?.catch(() => undefined)).then(() => settleOnce(key, deps));
  inFlight.set(key, run);
  void run.finally(() => { if (inFlight.get(key) === run) inFlight.delete(key); }).catch(() => undefined);
  return run;
}

async function settleOnce(key: string, deps: ClearDeps): Promise<boolean> {
  const i = key.indexOf(':');
  if (i <= 0) return true;
  const channelId = key.slice(0, i);
  const threadTs = key.slice(i + 1);
  const owed = await deps.owedReset(channelId, threadTs);
  if (!owed) return true;
  const row = await deps.thread(channelId, threadTs);
  if (!row || row.scope !== 'space' || !row.spaceId) return true;
  const why = await resetChats(row, channelId, threadTs, deps);
  if (why) {
    deps.log?.(`[SPACE-SLACK] ${key}: the box's chat still owes a Clear's reset, so the turn waits: ${why}`);
    return false;
  }
  await deps.settleReset(channelId, threadTs, owed);
  // That Clear is finished now, here too: its mark is the row's session mark (clearOnce's markReset), which another
  // process wrote, so without this clearMayBeRunning would hold the turn for REMOTE_CLEAR_GRACE_MS (review 4606310123).
  // A newer Clear's mark differs, and still holds it.
  rememberDone(key, owed.toISOString());
  return true;
}

/** How long a session mark another process wrote counts as a Clear still running: more than chat-reset's 15 s RPC. */
export const REMOTE_CLEAR_GRACE_MS = 30_000;
// The marks of Clears this process finished, by thread (bounded like the generations).
const done = new Map<string, string>();
function rememberDone(key: string, mark: string): void {
  done.delete(key);
  done.set(key, mark);
  while (done.size > MAX_CLEAR_GENERATIONS) done.delete(done.keys().next().value!);
}

/**
 * Whether a session mark (the row's resetAt) says a Clear may still be running, perhaps in another process: it is
 * recent, and not one this process finished. The driver refuses to send then, as it does for a Clear running here.
 */
export function clearMayBeRunning(key: string, mark: string | null, now = Date.now()): boolean {
  if (!mark) return false;
  const at = Date.parse(mark);
  if (!Number.isFinite(at) || now - at >= REMOTE_CLEAR_GRACE_MS) return false;
  return done.get(key) !== mark;
}
