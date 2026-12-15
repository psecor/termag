/**
 * The relay of a space orchestrator's turn back to the Slack turn waiting for it.
 *
 * `chatRunner.onChatEvent` hears a chat's events only in the process its box is connected to (every process
 * relays its own boxes; gotcha `automation-run-is-chat-turn`: only the relay or a timeout ends a turn). The Slack
 * turn runs in whichever process holds its run claim. So each process watches the space chats' events
 * (`slack-<hash>` workstreams), delivers them to a turn waiting here, and otherwise forwards them, reduced to
 * what a reply needs, as Postgres NOTIFYs on `termag_space_turn` (services/pgListener.ts, the bus ask replies
 * use), which the waiting process delivers. NOTIFYs from one sender arrive in order; this side sends a chat's one
 * at a time, so a turn's text and its end arrive in the order the box sent them. Each chat has its own chain, so a
 * slow NOTIFY holds back only its own chat's events (review 4569168184).
 *
 * Streamed text is batched before it is forwarded: a chat's deltas go in one NOTIFY every RELAY_FLUSH_MS, or as soon
 * as they fill a piece (TEXT_CHUNK_BYTES), and always before the chat's next other event. And the final answer
 * isn't sent again when it is the end of what was streamed: its `result` says how much of the streamed text it is
 * (`tail`). A turn waiting here gets every event at once, unbatched.
 */
import { chatKeyFor, onChatEvent, type ChatEventSeen } from '../chatRunner';
import { isSlackChatWorkstreamName } from './slackChat';

export const SPACE_TURN_CHANNEL = 'termag_space_turn';
/**
 * Postgres refuses a NOTIFY payload of 8000 bytes or more. A text piece is cut so its JSON-encoded UTF-8 stays
 * under this, leaving room for the chat key and the event's other fields (review 4496916790, 4496954716: a
 * 3,000-character cut of CJK or emoji text was over the cap, and the NOTIFY failed).
 */
export const TEXT_CHUNK_BYTES = 6000;

/** How long a chat's streamed text waits to be forwarded with the deltas after it. */
export const RELAY_FLUSH_MS = 150;
/** The streamed text a forwarded turn keeps, to send its final answer as a `tail` of it; past this it sends it whole. */
export const MAX_TRACKED_STREAM = 200_000;

/** The loaded memory list rides in one start event only under this many bytes (the NOTIFY cap is 8000). */
export const MAX_LOADED_BYTES = 6000;

/** Every event says which box turn it is of (chat-runner's turnId; null from a box that doesn't say). */
export type RelayEvent = RelayEventBody & { turnId?: string | null };

type RelayEventBody =
  /**
   * The turn started (turn-start). For a space turn on a box with chat-guest-v1: what its session loaded of
   * the space's memory, and whether the box demoted the turn for memory the backend never checked.
   * `loaded` null: none reported (or over MAX_LOADED_BYTES, `truncated`: the box still checked it, file by file; the driver then records what
   * the box was served as the snapshot).
   */
  | { k: 'start'; loaded: Array<{ path: string; etag: string }> | null; truncated: boolean; unchecked: boolean; sendId?: string | null; notStarted?: boolean }
  /**
   * A streamed text delta. `at`, from the relay's forwarder only: where it starts in the text forwarded for the
   * turn, so a waiting turn sees a NOTIFY lost on the way (review 4622848843).
   */
  | { k: 'text'; chunk: string; at?: number }
  /**
   * The turn's final answer (Claude's `result`), in pieces when long; `last` on the final piece. `tail`, from the
   * relay's forwarder only: the answer is the last `tail` UTF-16 units of the turn's streamed text, not sent again
   * (one piece, `chunk` empty), whose end is at `of` in the forwarded text (the `at` of the text events). `part`:
   * the piece's index, so a waiting turn sees a piece lost on the way (review 4623305887).
   */
  | { k: 'result'; chunk: string; last: boolean; isError: boolean; tail?: number; of?: number; part?: number }
  | { k: 'error'; message: string }
  /** `notStarted`: the turn ended before any process ran (chat-runner.js closeTurn): it loaded nothing. */
  | { k: 'end'; notStarted?: boolean };

/** The part of a chat event a Slack reply needs, or null. Pure. */
export function relayEventsOf(event: unknown): RelayEvent[] {
  const ev = event as Record<string, unknown> | null;
  if (!ev || typeof ev !== 'object') return [];
  if (ev.type === 'stream_event') {
    const inner = ev.event as { type?: string; delta?: { type?: string; text?: unknown } } | undefined;
    if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
      return splitText(inner.delta.text).map(chunk => ({ k: 'text' as const, chunk }));
    }
    return [];
  }
  if (ev.type === 'result') {
    const text = typeof ev.result === 'string' ? ev.result : '';
    const parts = splitText(text);
    return parts.map((chunk, i) => ({ k: 'result' as const, chunk, last: i === parts.length - 1, isError: ev.is_error === true, part: i }));
  }
  if (ev.type === 'runner-error') return [{ k: 'error', message: typeof ev.message === 'string' ? ev.message.slice(0, 1000) : 'the turn failed' }];
  if (ev.type === 'turn-start') {
    const raw = Array.isArray(ev.memoryLoaded) ? (ev.memoryLoaded as Array<{ path?: unknown; etag?: unknown }>) : null;
    const loaded = raw ? raw.filter(v => typeof v.path === 'string' && typeof v.etag === 'string').map(v => ({ path: String(v.path).slice(0, 300), etag: String(v.etag).slice(0, 100) })) : null;
    const truncated = !!loaded && Buffer.byteLength(JSON.stringify(loaded)) > MAX_LOADED_BYTES;
    // The send the turn is (agent/chat-runner.js, a space turn's turn-start): how the driver knows its own turn.
    const sendId = typeof ev.sendId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(ev.sendId) ? ev.sendId : null;
    // notStarted: the turn ended before any process (chat-runner.js), and this start is its last word on what it loaded.
    return [{ k: 'start', loaded: truncated ? null : loaded, truncated, unchecked: ev.memoryUnchecked === true, ...(sendId ? { sendId } : {}), ...(ev.notStarted === true ? { notStarted: true } : {}) }];
  }
  if (ev.type === 'turn-end') return [{ k: 'end', ...(ev.notStarted === true ? { notStarted: true } : {}) }];
  return [];
}

/** Pieces of `text`, each under TEXT_CHUNK_BYTES as JSON-encoded UTF-8, cut only between code points. */
export function splitText(text: string): string[] {
  if (!text) return [''];
  const out: string[] = [];
  let piece = '';
  let bytes = 0;
  for (const ch of text) {
    // JSON's escapes count: a quote or a newline is two bytes, a control character six.
    const n = Buffer.byteLength(JSON.stringify(ch)) - 2;
    if (bytes + n > TEXT_CHUNK_BYTES && piece) { out.push(piece); piece = ''; bytes = 0; }
    piece += ch;
    bytes += n;
  }
  out.push(piece);
  return out;
}

export function encodeRelay(chatKey: string, e: RelayEvent): string {
  return `${chatKey}\t${JSON.stringify(e)}`;
}

export function decodeRelay(payload: string): { chatKey: string; event: RelayEvent } | null {
  const tab = payload.indexOf('\t');
  if (tab <= 0) return null;
  try {
    const event = JSON.parse(payload.slice(tab + 1)) as RelayEvent;
    if (!event || typeof event !== 'object' || !['start', 'text', 'result', 'error', 'end'].includes(event.k)) return null;
    return { chatKey: payload.slice(0, tab), event };
  } catch {
    return null;
  }
}

type Watcher = (e: RelayEvent) => void;
const watchers = new Map<string, Watcher>();

/** A Slack turn waits for its chat's events here; the returned function stops watching. One watcher per chat. */
export function watchSpaceChat(chatKey: string, watcher: Watcher): () => void {
  watchers.set(chatKey, watcher);
  return () => { if (watchers.get(chatKey) === watcher) watchers.delete(chatKey); };
}

function deliver(chatKey: string, e: RelayEvent): boolean {
  const w = watchers.get(chatKey);
  if (!w) return false;
  try { w(e); } catch (err) { console.warn(`[SPACE-SLACK] relay ${chatKey}: ${(err as Error).message}`); }
  return true;
}

export interface RelayDeps {
  /** Sends one NOTIFY on SPACE_TURN_CHANNEL. */
  publish(payload: string): Promise<void>;
  /** pgListener.listen. */
  listen(channel: string, handler: { onPayload(payload: string): void; missed?: string }): () => void;
  /** chatRunner.onChatEvent. */
  onChatEvent?: (listener: (seen: ChatEventSeen) => void) => () => void;
  /** RELAY_FLUSH_MS, for tests. */
  flushMs?: number;
}

/** A chat's forwarding: its NOTIFY chain, its text not yet sent, and its turn's streamed text (for `tail`). */
interface Outbox {
  chain: Promise<void>;
  turnId: string | null;
  pending: string;
  pendingBytes: number;
  timer?: NodeJS.Timeout;
  streamed: string;
  tracking: boolean;
  /** How much text was forwarded for the turn: the next text event's `at`. */
  sent: number;
}

/** Starts the relay in this process; returns the stop. */
export function startSpaceTurnRelay(deps: RelayDeps): () => void {
  const outboxes = new Map<string, Outbox>();
  const flushMs = deps.flushMs ?? RELAY_FLUSH_MS;
  // One NOTIFY at a time per chat, so a chat's events arrive in order; other chats don't wait on it.
  const enqueue = (chatKey: string, box: Outbox, e: RelayEvent) => {
    box.chain = box.chain.then(() => deps.publish(encodeRelay(chatKey, e))).catch(err => {
      console.warn(`[SPACE-SLACK] relay ${chatKey}: NOTIFY failed: ${(err as Error).message}`);
    });
  };
  const flush = (chatKey: string, box: Outbox) => {
    if (box.timer) { clearTimeout(box.timer); box.timer = undefined; }
    if (!box.pending) return;
    for (const chunk of splitText(box.pending)) { enqueue(chatKey, box, { k: 'text', chunk, at: box.sent, turnId: box.turnId }); box.sent += chunk.length; }
    box.pending = '';
    box.pendingBytes = 0;
  };
  // A chat whose turn ended is forgotten once its chain is done and nothing came since (its streamed text is kept until then).
  const forgetWhenIdle = (chatKey: string, box: Outbox) => {
    const at = box.chain;
    void at.then(() => { if (outboxes.get(chatKey) === box && box.chain === at && !box.pending) outboxes.delete(chatKey); });
  };
  const forward = (chatKey: string, turnId: string | null, bodies: RelayEventBody[]) => {
    let box = outboxes.get(chatKey);
    if (!box) { box = { chain: Promise.resolve(), turnId, pending: '', pendingBytes: 0, streamed: '', tracking: true, sent: 0 }; outboxes.set(chatKey, box); }
    if (box.turnId !== turnId) { flush(chatKey, box); box.turnId = turnId; box.streamed = ''; box.tracking = true; box.sent = 0; }
    // The final answer, when it is the end of the streamed text: only how much of it (the receiver has it).
    const full = bodies[0]?.k === 'result' ? bodies.map(b => (b as { chunk: string }).chunk).join('') : null;
    if (full && box.tracking && box.streamed.endsWith(full)) {
      bodies = [{ k: 'result', chunk: '', last: true, isError: (bodies[0] as { isError: boolean }).isError, tail: full.length, part: 0 }];
    }
    for (const body of bodies) {
      if (body.k === 'text') {
        box.pending += body.chunk;
        box.pendingBytes += Buffer.byteLength(JSON.stringify(body.chunk)) - 2;
        if (box.tracking) {
          box.streamed += body.chunk;
          if (box.streamed.length > MAX_TRACKED_STREAM) { box.tracking = false; box.streamed = ''; }
        }
        if (box.pendingBytes >= TEXT_CHUNK_BYTES) flush(chatKey, box);
        else if (!box.timer) {
          const b = box;
          b.timer = setTimeout(() => { b.timer = undefined; flush(chatKey, b); }, flushMs);
          b.timer.unref?.();
        }
        continue;
      }
      // Anything else goes after the text before it.
      flush(chatKey, box);
      enqueue(chatKey, box, { ...body, ...(body.k === 'result' && body.tail !== undefined ? { of: box.sent } : {}), turnId });
      if (body.k === 'end') { box.streamed = ''; box.tracking = true; box.sent = 0; forgetWhenIdle(chatKey, box); }
    }
  };
  const offEvents = (deps.onChatEvent ?? onChatEvent)(seen => {
    if (!isSlackChatWorkstreamName(seen.workstream)) return;
    const chatKey = chatKeyFor(seen.projectId, seen.workstreamId);
    const turnId = seen.turnId ?? null;
    const bodies = relayEventsOf(seen.event);
    if (!bodies.length) return;
    // A turn waiting here: every event at once.
    if (watchers.has(chatKey)) { for (const body of bodies) deliver(chatKey, { ...body, turnId }); return; }
    // Another process's turn: batched, in order.
    forward(chatKey, turnId, bodies);
  });
  const offListen = deps.listen(SPACE_TURN_CHANNEL, {
    onPayload(payload) {
      const got = decodeRelay(payload);
      if (got) deliver(got.chatKey, got.event);
    },
    missed: "a space orchestrator turn's text from another process; the turn's timeout ends it",
  });
  return () => {
    offEvents();
    // Text still waiting goes out now rather than being lost.
    for (const [chatKey, box] of outboxes) flush(chatKey, box);
    offListen();
  };
}

/** For tests. */
export function resetSpaceChatWatchers(): void { watchers.clear(); }
