/**
 * Settles page comment threads sent to an agent once its turn ends.
 * A sent thread reads "With <session>" while it's `working`. The agent's reply makes it `replied`, its resolve `done`
 * (routes/pageComments.ts). A thread the turn ended without touching goes back to unsent, so nobody waits on it and the
 * next Send counts it again.
 *
 * Which threads a turn settles: those of the batch it was sent, by the batch's id, never by its text. The send route
 * mints the id and records it, with the sender, on each thread's mark (`sentBatch`, `sentById`). The browser sends the
 * batch's message with that id as the chat send's own id (`sendId`), which a held message keeps into its delivery. When
 * the box takes the send, its answer names the turn that took it (routes/chat.ts noteChatSendTaken), and that turn is
 * written on the batch's own rows, the sender's, still `working` (`sentTurnId`, bindTurn): in the database, so a restart
 * or deploy doesn't lose it (Bugbot, #2614). At the turn's end, only that session's rows bound to that turn and still
 * `working` are unsent (settleTurn). So a turn's text names nothing: anyone else typing the batch message, or a sender's
 * note holding it, settles no thread, and nobody's send but the sender's own is touched (Cursor security, #2614).
 *
 * A send the box queued (behind a running turn, or behind a Codex compaction it starts first) names no turn yet, only
 * its place in the queue. The box's queue starts one job per turn, oldest first, so the batch's turn is the queue's
 * `position`-th turn to start on that session after the answer, not counting compactions; it is followed to that turn
 * (Devin, #2614). A job ahead of it dropped only makes the batch settle a turn later, never earlier. A Stop that drops
 * the batch's own message (by its text, as the box names it) takes the batch back. A queued batch is followed in this
 * process's memory only, until its turn starts and it's bound: if the orchestrator restarts before then, its threads
 * the turn doesn't touch stay `working` until they're sent again, replied to or resolved. The exact fix is the box
 * naming every send's `sendId` on its turn-start (agent/chat-runner.js), so a queued batch binds like any other.
 *
 * A send that no turn took is taken back the same way, by its id: a held message the chat refuses (chatHeld.ts
 * onHeldRefused), a direct send whose turn never started, or an answer that names neither a turn nor a place. Its
 * threads go back to unsent, so they can be sent again (Devin, #2614). A settle whose write fails is tried again a
 * few times (Bugbot, #2614).
 */
import type { ChatEventSeen, ChatSendsDropped, ChatSendTaken } from '../chatRunner';
import type { CommentChange } from './pageCommentFeed';
import type { PageCommentStore, SentBatch } from './pageCommentStore';

/** The most ended turns, and queued batches, remembered at once: past it, the oldest goes. */
const TURNS_MAX = 1000;
/** How long a failed settle waits before each try again: then it's given up, and logged. */
const RETRY_MS = [5_000, 30_000, 120_000];
/** A batch's id as the send route mints it (randomUUID): any other send id is never a batch. */
const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isBatchId(v: unknown): v is string {
  return typeof v === 'string' && BATCH_ID.test(v);
}

export interface SentSettleDeps {
  comments: Pick<PageCommentStore, 'settleBatch' | 'bindTurn' | 'settleTurn'>;
  onChange: (c: CommentChange) => void;
  /** The waits before each retry of a failed settle (tests); RETRY_MS by default. */
  retryMs?: readonly number[];
}

/** A held message refused for good, with its chat's workstream name (the batch's `sentToWorkstream`). */
export interface RefusedSend {
  projectId: string;
  workstream: string;
  senderId: string;
  sendId: string | null;
}

export interface SentSettle {
  /** For chatRunner's onChatEvent: a turn's end settles the batches it took. */
  listener: (seen: ChatEventSeen) => void;
  /** For chatRunner's onChatSendTaken: a batch's send, followed to the turn that took it, or taken back. */
  taken: (t: ChatSendTaken) => void;
  /** A held batch the chat refused: its threads go back to unsent. */
  refused: (r: RefusedSend) => void;
  /** For chatRunner's onChatSendsDropped: a Stop dropped the chat's queue, and a batch waiting there goes back. */
  dropped: (d: ChatSendsDropped) => void;
  /** Waits for the writes so far, retries included (tests). */
  idle: () => Promise<void>;
}

const keyOf = (projectId: string, turnId: string) => `${projectId}|${turnId}`;

/** Keeps `key` in `map` as its newest, dropping the oldest past TURNS_MAX. */
function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  map.set(key, value);
  if (map.size > TURNS_MAX) map.delete(map.keys().next().value!);
}

export function sentSettle(deps: SentSettleDeps): SentSettle {
  const retryMs = deps.retryMs ?? RETRY_MS;
  // Turns already ended, recently: a box's answer can reach us after its turn's end (a turn that fails at once), and
  // then the batch is settled as it's bound.
  const ended = new Map<string, true>();
  /** The queued batches bound to their turn lately, so a repeat of their queued answer can't follow them again. */
  const bound = new Map<string, true>();
  const idOf = (b: SentBatch) => `${b.batch}\0${b.byId}`;
  // Batches the box queued, by session, each with how many more turns start on it before its own, and the message this
  // server sent for it. In memory only, until that turn starts, when it's bound in the database like any other.
  const queued = new Map<string, Array<{ b: SentBatch; ahead: number; text: string }>>();
  const sessionOf = (projectId: string, workstream: string) => `${projectId}|${workstream}`;
  let chain: Promise<void> = Promise.resolve();
  let waiting = 0;
  let waited: (() => void) | null = null;
  /** One write, in order, tried again after RETRY_MS on a failure; its unsent rows each get a frame. */
  const write = (what: string, run: () => Promise<Array<{ id: string; spaceId: string; path: string }> | number>, tried = 0) => {
    chain = chain.then(async () => {
      const back = await run();
      if (typeof back === 'number') return;
      for (const c of back) deps.onChange({ spaceId: c.spaceId, path: c.path, kind: 'unsend', thread: c.id });
    }).catch(err => {
      const again = retryMs[tried];
      console.warn(`[PAGE-COMMENTS] ${what} failed${again === undefined ? ', giving up' : ', trying again'}: ${(err as Error).message}`);
      if (again === undefined) return;
      waiting++;
      setTimeout(() => {
        waiting--;
        write(what, run, tried + 1);
        if (!waiting && waited) { waited(); waited = null; }
      }, again).unref?.();
    });
  };
  const settle = (b: SentBatch) => write(`taking back batch ${b.batch} for ${b.projectId}/${b.workstream}`, () => deps.comments.settleBatch(b));
  const settleTurn = (projectId: string, workstream: string, turnId: string) =>
    write(`settling turn ${turnId} for ${projectId}/${workstream}`, () => deps.comments.settleTurn(projectId, workstream, turnId));
  // A turn that ended before its bind landed (the box's answer came after its turn-end, or the bind was tried again)
  // is settled by the bind itself, as it lands: the turn-end's own settle found nothing bound yet.
  const bind = (b: SentBatch, turnId: string) => {
    remember(bound, idOf(b), true);
    write(`binding batch ${b.batch} to turn ${turnId}`, async () => {
      await deps.comments.bindTurn(b, turnId);
      return ended.has(keyOf(b.projectId, turnId)) ? deps.comments.settleTurn(b.projectId, b.workstream, turnId) : 0;
    });
  };
  // Dropped from the box's queue before its turn (a Stop), as the box names it: by the batch's own message, the text
  // this server sent for it. A match only takes that batch back to unsent, its sender's own rows (settleBatch).
  const dropped = (d: ChatSendsDropped) => {
    const session = sessionOf(d.projectId, d.workstream);
    const list = queued.get(session);
    if (!list) return;
    const texts = new Set(d.texts);
    const left = list.filter(q => {
      if (!texts.has(q.text)) return true;
      settle(q.b);
      return false;
    });
    if (left.length) queued.set(session, left); else queued.delete(session);
  };
  const listener = (seen: ChatEventSeen) => {
    const ev = seen.event as { type?: unknown; compact?: unknown; texts?: unknown } | null;
    // The box's own word for what it dropped from the queue (one send stopped, or a Stop while a turn runs).
    if (ev?.type === 'queue-dropped') {
      const texts = Array.isArray(ev.texts) ? ev.texts.filter((t): t is string => typeof t === 'string') : [];
      dropped({ projectId: seen.projectId, workstream: seen.workstream, texts });
      return;
    }
    if (!seen.turnId) return;
    // A turn the box started from its queue (a compaction aside): one fewer ahead of each batch queued on the session.
    if (ev?.type === 'turn-start' && ev.compact !== true) {
      const session = sessionOf(seen.projectId, seen.workstream);
      const list = queued.get(session);
      if (!list) return;
      const left = list.filter(q => {
        q.ahead--;
        if (q.ahead > 0) return true;
        bind(q.b, seen.turnId!);
        return false;
      });
      if (left.length) queued.set(session, left); else queued.delete(session);
      return;
    }
    if (ev?.type !== 'turn-end') return;
    remember(ended, keyOf(seen.projectId, seen.turnId), true);
    // Any turn's end: only rows bound to this turn change, so one that took no batch changes nothing (one indexed
    // statement). Read from the database, so a batch bound before a restart is settled too.
    settleTurn(seen.projectId, seen.workstream, seen.turnId);
  };
  const taken = (t: ChatSendTaken) => {
    if (!isBatchId(t.sendId)) return;
    const b: SentBatch = { batch: t.sendId, byId: t.senderId, projectId: t.projectId, workstream: t.workstream };
    const a = (t.answer ?? {}) as { queued?: unknown; turnId?: unknown; notStarted?: unknown; position?: unknown };
    // No turn took it. A held message stays held for the next try; a direct send is over, so its threads go back.
    if (a.notStarted === true) {
      if (!t.delivering) settle(b);
      return;
    }
    // Queued: followed to the turn its place in the queue gives it (above).
    if (a.queued === true && Number.isSafeInteger(a.position) && (a.position as number) >= 1 && (a.position as number) < 1_000_000) {
      const session = sessionOf(t.projectId, t.workstream);
      // The same send answered again (a retried delivery: the box repeats its first answer) is the one already
      // followed, or already bound to its turn: it changes nothing (Bugbot, #2614). Past what this process remembers,
      // a bind never moves rows already bound to a turn (bindTurn).
      if (bound.has(idOf(b)) || (queued.get(session) ?? []).some(q => idOf(q.b) === idOf(b))) return;
      remember(queued, session, [...(queued.get(session) ?? []), { b, ahead: a.position as number, text: t.text }].slice(-TURNS_MAX));
      return;
    }
    // An answer naming no turn and no place in the queue: nothing to follow it by, so it is taken back now rather
    // than left `working` with nothing to settle it.
    if (a.queued === true || typeof a.turnId !== 'string' || !a.turnId) {
      settle(b);
      return;
    }
    bind(b, a.turnId);
  };
  const refused = (r: RefusedSend) => {
    if (!isBatchId(r.sendId)) return;
    settle({ batch: r.sendId, byId: r.senderId, projectId: r.projectId, workstream: r.workstream });
  };
  const idle = async (): Promise<void> => {
    for (;;) {
      await chain;
      if (!waiting) return;
      await new Promise<void>(resolve => { waited = resolve; });
    }
  };
  return { listener, taken, refused, dropped, idle };
}
