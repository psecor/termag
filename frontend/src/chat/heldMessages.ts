// Steer or queue: what Enter
// does in the SDK chat's composer while the agent works.
//
// Steer sends now (steerWay), and never stops the turn. Queue holds the message here, in the browser,
// keyed by who is signed in and the chat: listed above the composer with a
// pencil (edit it back into the composer) and a trash can (delete it after a
// confirmation) each, sent together when the turn ends, or now, the steer way,
// on Enter with an empty composer. The list is kept in memory for the tab, so
// moving between chats keeps it, and its text in the tab's sessionStorage, so a
// reload does too (attachments held with a message are not kept across a
// reload, and the row says so). Signing out forgets every list (forgetAllHeld).
import type { ChatState } from './sdkChat';
import type { PreparedImage } from './chatImageData';
import type { BoxFile, TextFile } from './chatTextFiles';

export type SendMode = 'steer' | 'queue';

/**
 * Where a message sent now goes, the steer way. Steer never stops the turn:
 * Stop is the composer's own button, and only that ends a turn.
 * - `send`: nothing runs, or the running turn reads it: a live Claude turn
 *   takes it after its next tool call (chat-live-v1), in the same turn.
 * - `next`: the running turn can't take it now (Cursor, Devin and pi take
 *   nothing mid-turn; a Claude turn still starting, compacting, stopping or no
 *   longer reading). It goes to the box as any send does: the box puts it into
 *   the running turn if that turn reads input when it lands, else holds it as
 *   the next turn. The send's answer (`live`) tells its bubble which.
 */
export type SteerWay = 'send' | 'next';

export function steerWay(state: Pick<ChatState, 'running' | 'liveTurn' | 'stopRequested' | 'compacting'>, sendsLive: boolean): SteerWay {
  if (!state.running) return 'send';
  return state.liveTurn === true && sendsLive && !state.stopRequested && !state.compacting ? 'send' : 'next';
}

/**
 * What the composer's placeholder adds while the agent works: where a message
 * sent now goes. `mode` null is the composer before the person is loaded.
 * `noSteer`: the chat's agent, when it takes no message mid-turn at all
 * (Cursor, Devin, pi), so the composer says so rather than offering a steer.
 */
export function workingHint(mode: SendMode | null, way: SteerWay, live: boolean, noSteer?: string | null): string {
  if (mode === 'queue') return 'queued until this turn ends';
  if (mode === 'steer') {
    if (way === 'send') return 'it reads this at its next step';
    return noSteer ? `${noSteer} can't take messages mid-turn: sent after this turn` : 'sent after this turn';
  }
  return live ? 'it reads this at its next step' : 'sent after this turn';
}

/** One held message, as the composer had it when Enter held it. */
export interface HeldMessage {
  id: string;
  text: string;
  images: PreparedImage[];
  files: TextFile[];
  boxFiles: BoxFile[];
  /** Attachments it had that a reload didn't keep. */
  lost?: number;
}

let lastId = 0;
/** A new held message's id, unique in this tab. */
export function heldId(): string {
  lastId += 1;
  return `held-${Date.now().toString(36)}-${lastId}`;
}

/** Whether a held message has anything to send: a reload keeps only that an attachment-only one had attachments. */
export function heldSendable(m: HeldMessage): boolean {
  return m.text.trim() !== '' || m.images.length > 0 || m.files.length > 0 || m.boxFiles.length > 0;
}

/** What several held messages go as: one message, their texts in order, a blank line between, with all their attachments. */
export function joinHeld(list: readonly HeldMessage[]): Omit<HeldMessage, 'id' | 'lost'> {
  return {
    text: list.map(m => m.text.trim()).filter(Boolean).join('\n\n'),
    images: list.flatMap(m => m.images),
    files: list.flatMap(m => m.files),
    boxFiles: list.flatMap(m => m.boxFiles),
  };
}

/** A held goal command (`/goal …`): it must go as its own message, never joined with neighbouring text. */
export function heldGoal(m: HeldMessage): boolean {
  return /^\/goal(?:\s|$)/.test(m.text.trim());
}

/**
 * Held messages grouped for sending, oldest first: a goal command is always its own message, since joined with
 * neighbouring text it no longer starts the message (and the runner only reads `/goal` there), or it takes the text
 * after it as its objective. Consecutive ordinary messages still go together, as before.
 */
export function heldSegments(list: readonly HeldMessage[]): HeldMessage[][] {
  const out: HeldMessage[][] = [];
  for (const m of list) {
    const last = out[out.length - 1];
    if (heldGoal(m) || !last || heldGoal(last[0])) out.push([m]);
    else last.push(m);
  }
  return out;
}

/** A held message's row: its first line, cut to `max` characters, or what it carries when it has no text. */
export function heldPreview(m: HeldMessage, max = 140): string {
  const first = m.text.trim().split('\n')[0] ?? '';
  if (first) return first.length > max ? `${first.slice(0, max - 1)}…` : first;
  const n = m.images.length + m.files.length + m.boxFiles.length + (m.lost ?? 0);
  return n === 1 ? '1 attachment' : `${n} attachments`;
}

interface StoreLike { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

export const HELD_PREFIX = 'termag.chat.held.';
const memory = new Map<string, HeldMessage[]>();
const listeners = new Set<() => void>();
const EMPTY: HeldMessage[] = [];

const tabStore = (): StoreLike | null => {
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { return null; }
};

function readStored(store: StoreLike | null, key: string): HeldMessage[] {
  let raw: string | null = null;
  try { raw = store?.getItem(HELD_PREFIX + key) ?? null; } catch { return EMPTY; }
  if (!raw) return EMPTY;
  try {
    const rows = JSON.parse(raw) as unknown;
    if (!Array.isArray(rows)) return EMPTY;
    return rows.flatMap(r => (r && typeof r.id === 'string' && typeof r.text === 'string'
      ? [{ id: r.id, text: r.text, images: [], files: [], boxFiles: [], ...(Number(r.attachments) > 0 ? { lost: Number(r.attachments) } : {}) }]
      : []));
  } catch { return EMPTY; }
}

/** The messages held for a chat (`key`: the signed-in user, then project and workstream), oldest first. */
export function heldFor(key: string, store: StoreLike | null = tabStore()): HeldMessage[] {
  let list = memory.get(key);
  if (!list) {
    list = readStored(store, key);
    memory.set(key, list);
  }
  return list;
}

export function setHeld(key: string, list: HeldMessage[], store: StoreLike | null = tabStore()): void {
  memory.set(key, list.length ? list : EMPTY);
  try {
    if (!list.length) store?.removeItem(HELD_PREFIX + key);
    else store?.setItem(HELD_PREFIX + key, JSON.stringify(list.map(m => ({ id: m.id, text: m.text, attachments: m.images.length + m.files.length + m.boxFiles.length + (m.lost ?? 0) }))));
  } catch { /* a full or blocked storage keeps the list for this tab only */ }
  for (const l of listeners) l();
}

export function subscribeHeld(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Signing out: forget every held list, in memory and in the tab's storage, so the next person never sees one. */
export function forgetAllHeld(store: (StoreLike & { readonly length: number; key(i: number): string | null }) | null = tabStore() as never): void {
  memory.clear();
  try {
    const keys: string[] = [];
    for (let i = 0; store && i < store.length; i++) {
      const k = store.key(i);
      if (k?.startsWith(HELD_PREFIX)) keys.push(k);
    }
    for (const k of keys) store?.removeItem(k);
  } catch { /* nothing kept */ }
  for (const l of listeners) l();
}

/** For tests: forget what this tab holds. */
export function resetHeldForTests(): void {
  memory.clear();
}
