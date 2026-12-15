// Page comment threads on their way to an agent (behind
// page-comments-send-enabled). The Comments panel (PageComments.tsx) picks the threads; the file's composer under the
// page (FileChat.tsx) carries them as one card and sends them; a side panel's file has none, and the conversation beside
// it carries them (SdkChatView.tsx). The two are siblings, so the picked threads go between them through this
// store, keyed by space, as a compose link's text does (chat/fileChat.ts).
// Nothing here is sent anywhere: the composer's Send does that, through POST /:space/comments/send.
import { useSyncExternalStore } from 'react';
import type { SendMode } from '../chat/heldMessages';
import type { PageThreadView } from '../services/api';
import type { PageAnchor } from './frameProtocol';
import type { MdKind } from './surface';
import { anchorLabel } from './commentsModel';

/** One thread in the card: enough to show it, and the heading its element is under, as the page reads it. */
export interface BatchThread {
  id: string;
  label: string;
  /** Who wrote its first comment, as the space shows them. */
  who: string;
  body: string;
  replies: number;
  heading: string | null;
  /** On a Markdown file: its block's source lines (`first-last`) and kind, as the file view last drew them. */
  lines?: string | null;
  kind?: MdKind | null;
}

export interface CommentBatch {
  space: string;
  path: string;
  threads: BatchThread[];
  /** The box that last wrote the page: the composer picks a session on it, if it has one (sendTarget.ts). */
  writerBox: string | null;
}

/** The most threads one send takes (backend services/pageComments/pageComments.ts SEND_MAX). */
export const SEND_MAX = 50;

const batches = new Map<string, CommentBatch>();
const listeners = new Set<() => void>();
const composers = new Map<string, number>();
// A file of a space, for what's kept by the file a batch is from (its send on its way, and why one didn't go).
const fileKey = (space: string, path: string) => `${space}\n${path}`;
function changed(): void { for (const l of listeners) l(); }
function subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; }

/**
 * The threads to send from a file of `space`, put in its composer. A batch for the same page adds to the one there
 * (a thread already in it stays once); one for another page replaces it.
 */
export function addToBatch(batch: CommentBatch): void {
  const cur = batches.get(batch.space);
  if (cur && cur.path === batch.path) {
    const have = new Set(cur.threads.map(t => t.id));
    // Never past what one send takes: the offer and Add stop there first, so this only guards (Devin, #2613).
    const threads = [...cur.threads, ...batch.threads.filter(t => !have.has(t.id))].slice(0, SEND_MAX);
    batches.set(batch.space, { ...cur, writerBox: batch.writerBox ?? cur.writerBox, threads });
  } else {
    // A batch of its own: why the last one didn't go isn't about it (Devin, Bugbot, #2807).
    batches.set(batch.space, { ...batch, threads: batch.threads.slice(0, SEND_MAX) });
    sendErrors.delete(fileKey(batch.space, batch.path));
    if (cur) sendErrors.delete(fileKey(batch.space, cur.path));
  }
  changed();
}

/**
 * The threads waiting in a page's batch, said again from the file as it's drawn now: their heading, lines and kind
 * move with an edit, so a send names where they are, not where they were when they were added. Unchanged, nothing
 * is told.
 */
export function restageBatch(space: string, path: string, again: (id: string) => Pick<BatchThread, 'heading' | 'lines' | 'kind'> | null): void {
  const cur = batches.get(space);
  if (!cur || cur.path !== path) return;
  let moved = false;
  const threads = cur.threads.map(t => {
    const now = again(t.id);
    if (!now || (now.heading === t.heading && (now.lines ?? null) === (t.lines ?? null) && (now.kind ?? null) === (t.kind ?? null))) return t;
    moved = true;
    const { lines: _l, kind: _k, ...rest } = t;
    return { ...rest, heading: now.heading, ...(now.lines ? { lines: now.lines } : {}), ...(now.kind ? { kind: now.kind } : {}) };
  });
  if (!moved) return;
  batches.set(space, { ...cur, threads });
  changed();
}

/**
 * What a send says about each thread besides its id, by thread id: its heading, and on a Markdown file its block's
 * lines and kind, as the file was last drawn. Every send path carries all three (Devin, #2703).
 */
export function batchPlaces(batch: CommentBatch): { headings: Record<string, string>; lines: Record<string, string>; kinds: Record<string, string> } {
  const headings: Record<string, string> = {};
  const lines: Record<string, string> = {};
  const kinds: Record<string, string> = {};
  for (const t of batch.threads) {
    if (t.heading) headings[t.id] = t.heading;
    if (t.lines) lines[t.id] = t.lines;
    if (t.kind) kinds[t.id] = t.kind;
  }
  return { headings, lines, kinds };
}

/** Leaves out one thread (the card's ×), or every thread (`id` omitted: sent, or the card dropped). */
export function dropFromBatch(space: string, id?: string): void {
  const cur = batches.get(space);
  if (!cur) return;
  const threads = id ? cur.threads.filter(t => t.id !== id) : [];
  if (threads.length) batches.set(space, { ...cur, threads }); else { batches.delete(space); sendErrors.delete(fileKey(space, cur.path)); }
  changed();
}

/**
 * Leaves out the threads a send took, from the batch it took them from: one that ends after the space's batch became
 * another page's leaves that one alone, and threads added meanwhile stay for the next message (Bugbot, #2807).
 */
export function dropSent(space: string, path: string, ids: readonly string[]): void {
  const cur = batches.get(space);
  if (!cur || cur.path !== path) return;
  const sent = new Set(ids);
  const threads = cur.threads.filter(t => !sent.has(t.id));
  if (threads.length === cur.threads.length) return;
  if (threads.length) batches.set(space, { ...cur, threads }); else { batches.delete(space); sendErrors.delete(fileKey(space, path)); }
  changed();
}

// A batch's send on its way, and why the last one didn't go, by the file it's from. Kept here, not in a card: another
// Send waits for one on its way, from the card before it draws busy (a second Enter at once) or from one mounted
// meanwhile (a side panel's tab shown again), and the card shown then says why one didn't go (Bugbot, #2807). By file,
// not space: a send still on its way when the space's batch becomes another page's neither holds that page's composer
// nor writes its line there (Bugbot, #2807). The line goes with the batch, and is about the session it was sent to: a
// composer aimed elsewhere shows none.
const sendings = new Set<string>();
const sendErrors = new Map<string, { error: string; to: string }>();
export function setBatchSending(space: string, path: string, on: boolean): void {
  const k = fileKey(space, path);
  if (sendings.has(k) === on) return;
  if (on) sendings.add(k); else sendings.delete(k);
  changed();
}
export function batchSending(space: string, path: string): boolean { return sendings.has(fileKey(space, path)); }
export function useBatchSending(space: string, path: string): boolean {
  return useSyncExternalStore(subscribe, () => sendings.has(fileKey(space, path)), () => false);
}
export function setBatchError(space: string, path: string, to: string, error: string | null): void {
  const k = fileKey(space, path);
  const cur = sendErrors.get(k);
  if (cur ? cur.error === error && cur.to === to : error === null) return;
  if (error) sendErrors.set(k, { error, to }); else sendErrors.delete(k);
  changed();
}
export function useBatchError(space: string, path: string, to: string): string | null {
  return useSyncExternalStore(subscribe, () => { const e = sendErrors.get(fileKey(space, path)); return e && e.to === to ? e.error : null; }, () => null);
}

/** The batch the composer of `space` carries for `path`, or null. */
export function useBatch(space: string, path: string): CommentBatch | null {
  const b = useSyncExternalStore(subscribe, () => batches.get(space) ?? null, () => null);
  return b && b.path === path ? b : null;
}

/** The composer of `space` takes a batch while it is mounted: until one is, the panel offers no Send. */
export function onBatchComposer(space: string): () => void {
  composers.set(space, (composers.get(space) ?? 0) + 1);
  changed();
  return () => {
    const n = (composers.get(space) ?? 1) - 1;
    if (n > 0) composers.set(space, n); else composers.delete(space);
    changed();
  };
}

export function useBatchComposer(space: string): boolean {
  return useSyncExternalStore(subscribe, () => (composers.get(space) ?? 0) > 0, () => false);
}

/**
 * The file a side panel shows beside a conversation, by that chat (SidePanel.tsx): while it does, that chat lends the
 * panel's composer its send (pages/chat/CommentsCard.tsx useBesideChatHandle, PanelComposer.tsx).
 */
export type PanelFile = { space: string; path: string };
const beside = new Map<string, PanelFile>();
const besideKey = (projectId: string, workstream: string) => `${projectId}\u0000${workstream}`;

/** The side panel beside chat `projectId`/`workstream` shows `file`, until the returned function is called. */
export function showBesideChat(projectId: string, workstream: string, file: PanelFile): () => void {
  const key = besideKey(projectId, workstream);
  const entry = { ...file };
  beside.set(key, entry);
  changed();
  return () => {
    // Only its own: a panel showing another file since has said so already.
    if (beside.get(key) !== entry) return;
    beside.delete(key);
    changed();
  };
}

/** The file a side panel shows beside this chat, or null. */
export function usePanelFileBeside(projectId: string, workstream: string): PanelFile | null {
  return useSyncExternalStore(subscribe, () => beside.get(besideKey(projectId, workstream)) ?? null, () => null);
}

/**
 * What a comments send needs of the chat it goes to (pages/chat/CommentsCard.tsx useCommentsCard): its name, whether
 * a turn is running, whether it takes a message of its own now, and its send, as a message whose id is the batch's.
 * A conversation beside a side panel publishes its own (`publishBesideChat`), so a composer in the panel sends
 * through it and never mounts a second chat hook on a chat that view already has open.
 */
export type CommentsChat = {
  name: string;
  running: boolean;
  /** Ready, nothing waiting in its pre-ready queue, and no stopped box holding sends. */
  ready: boolean;
  send: (mode: SendMode | undefined, text: string, id: string) => Promise<boolean>;
};
const besideChats = new Map<string, CommentsChat>();

/** Chat `projectId`/`workstream`, beside a side panel, takes comments through `chat` until the returned function is called. */
export function publishBesideChat(projectId: string, workstream: string, chat: CommentsChat): () => void {
  const key = besideKey(projectId, workstream);
  besideChats.set(key, chat);
  changed();
  return () => {
    // Only its own: the chat has said it again since (it started or stopped running).
    if (besideChats.get(key) !== chat) return;
    besideChats.delete(key);
    changed();
  };
}

/** The chat beside the side panel, as it takes comments, or null while none does. */
export function useBesideChat(projectId: string, workstream: string): CommentsChat | null {
  return useSyncExternalStore(subscribe, () => besideChats.get(besideKey(projectId, workstream)) ?? null, () => null);
}

/**
 * What a file's Comments panel offers its composer: the open threads nobody has sent that aren't in the
 * message yet, as cards would show them, for the composer's "Add N" beside its Send. Keyed by space, as the batch is.
 */
export type BatchOffer = { space: string; path: string; writerBox: string | null; threads: BatchThread[] };
// By file, then by the Comments panel making it: the same space's files, or one file, can be open in two places at once
// (the main pane and the side panel), and one panel's change or unmount never takes the other's offer away (Bugbot and
// Devin, #2804). The latest panel's shows.
const offers = new Map<string, Map<object, BatchOffer>>();
const offeredBy = new Map<object, string>();
const offerKey = (space: string, path: string) => `${space}\u0000${path}`;
const sameOffer = (a: BatchOffer, b: BatchOffer) => a.writerBox === b.writerBox && JSON.stringify(a.threads) === JSON.stringify(b.threads);

/**
 * The offer of the Comments panel `owner` (any object it keeps, e.g. a ref), or null: it offers none, or has gone. One
 * offered again as it was tells nothing; any change in a thread (a reply, a redraw that moves it) is a new offer, so Add
 * N never copies a stale card.
 */
export function offerBatch(owner: object, offer: BatchOffer | null): void {
  const was = offeredBy.get(owner);
  const key = offer ? offerKey(offer.space, offer.path) : null;
  if (was != null && was !== key) {
    const there = offers.get(was);
    there?.delete(owner);
    if (there && !there.size) offers.delete(was);
    offeredBy.delete(owner);
    if (!offer) { changed(); return; }
  }
  if (!offer || !key) return;
  const here = offers.get(key) ?? new Map<object, BatchOffer>();
  const cur = here.get(owner);
  if (cur && sameOffer(cur, offer)) return;
  here.delete(owner);
  here.set(owner, offer);
  offers.set(key, here);
  offeredBy.set(owner, key);
  changed();
}

function offerFor(space: string, path: string): BatchOffer | null {
  const here = offers.get(offerKey(space, path));
  if (!here) return null;
  let last: BatchOffer | null = null;
  for (const o of here.values()) last = o;
  return last;
}

/** The threads a composer for `path` in `space` may add with its "Add N": none for another file's offer. */
export function useBatchOffer(space: string, path: string): BatchOffer | null {
  return useSyncExternalStore(subscribe, () => offerFor(space, path), () => null);
}

/** Puts every thread on offer in the message (the composer's "Add N"), as the panel's Add does one. */
export function addOffered(space: string, path: string): void {
  const o = offerFor(space, path);
  if (!o || !o.threads.length) return;
  addToBatch({ space, path, writerBox: o.writerBox, threads: o.threads });
}

/**
 * The number the composer gives the batch's first card: its quotes come first (pages/chat/QuoteReply.tsx). The
 * Comments list shows each thread in the message by its card's number, so the two agree.
 */
const firsts = new Map<string, number>();
export function setBatchFirst(space: string, first: number): void {
  if ((firsts.get(space) ?? 1) === first) return;
  if (first === 1) firsts.delete(space); else firsts.set(space, first);
  changed();
}
export function useBatchFirst(space: string): number {
  return useSyncExternalStore(subscribe, () => firsts.get(space) ?? 1, () => 1);
}

/**
 * Who takes a quote of a file's page (6/7): the side panel's composer for the file it shows, which keeps it for
 * the agent (PanelComposer.tsx). The page's selection chip offers Quote (R) only while one does. The latest wins.
 */
const quoteTakers = new Map<string, (text: string) => void>();
export function onPageQuote(space: string, path: string, take: (text: string) => void): () => void {
  const k = offerKey(space, path);
  quoteTakers.set(k, take);
  changed();
  return () => { if (quoteTakers.get(k) === take) { quoteTakers.delete(k); changed(); } };
}
export function usePageQuote(space: string, path: string): ((text: string) => void) | null {
  return useSyncExternalStore(subscribe, () => quoteTakers.get(offerKey(space, path)) ?? null, () => null);
}

const shows = new Set<(space: string, path: string, id: string) => void>();

/**
 * A comment card's top line was clicked (pages/chat/QuoteReply.tsx CommentCards): the file's Comments panel, wherever
 * it's open (under the page in the main pane, or the side panel's file tab), shows that thread, as a quote's line shows
 * its source in the conversation.
 */
export function showThreadInFile(space: string, path: string, id: string): void {
  for (const fn of shows) fn(space, path, id);
}

/** Calls `fn` for each card's ask to show a thread (showThreadInFile), until the returned function is called. */
export function onShowThread(fn: (space: string, path: string, id: string) => void): () => void {
  shows.add(fn);
  return () => { shows.delete(fn); };
}

export function resetBatches(): void { batches.clear(); sendings.clear(); sendErrors.clear(); quoteTakers.clear(); composers.clear(); beside.clear(); besideChats.clear(); offers.clear(); offeredBy.clear(); firsts.clear(); changed(); }

/** A thread as the card shows it. */
export function batchThread(t: PageThreadView, heading: string | null, place: { lines: string | null; kind: MdKind } | null = null): BatchThread {
  return {
    id: t.id, label: anchorLabel(t, 60), who: t.author.name, body: t.body, replies: t.replies.length, heading,
    ...(place?.lines ? { lines: place.lines } : {}), ...(place ? { kind: place.kind } : {}),
  };
}

/** The open threads nobody has sent yet: what the panel offers the composer's Add N. */
export function sendable(threads: readonly PageThreadView[]): PageThreadView[] {
  return threads.filter(t => !t.resolved && !t.sent);
}

/**
 * The heading an anchor's element is under, read from the page's own HTML (parsed, never run): the element itself
 * when it is a heading, else the nearest heading before it. The page's scripts may build parts of it the source
 * doesn't have; then there is none. Page text, which the message quotes as such.
 */
export function headingFor(doc: Document | null, anchor: PageAnchor | null): string | null {
  if (!doc || !anchor) return null;
  let el: Element | null = null;
  if (anchor.id) el = doc.getElementById(anchor.id);
  if (!el && anchor.path) el = byPath(doc.body, anchor.path);
  if (!el) return null;
  const isHeading = (e: Element) => /^H[1-6]$/.test(e.tagName);
  if (isHeading(el)) return text(el);
  const all = [...doc.body.querySelectorAll('h1, h2, h3, h4, h5, h6')];
  let found: Element | null = null;
  for (const h of all) {
    if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) found = h;
    else break;
  }
  return found ? text(found) : null;
}

function text(e: Element): string | null {
  const t = (e.textContent ?? '').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, 120) : null;
}

/** An anchor's structural path (`tag` or `tag:n` steps from <body>, frontend/src/pageComments/bridge.ts) in a document. */
function byPath(body: Element | null, path: string): Element | null {
  let el: Element | null = body;
  for (const step of path.split('>')) {
    if (!el) return null;
    const [tag, nth] = step.split(':');
    const kids: Element[] = [...el.children].filter(c => c.tagName.toLowerCase() === tag);
    el = kids[(nth ? Number(nth) : 1) - 1] ?? null;
  }
  return el;
}

/** The page's HTML parsed for headingFor, once per version of the page; null where there's no DOMParser. */
export function parsePage(html: string): Document | null {
  try { return typeof DOMParser === 'undefined' ? null : new DOMParser().parseFromString(html, 'text/html'); } catch { return null; }
}
