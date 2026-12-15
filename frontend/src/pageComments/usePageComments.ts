// A page's comments for the comment layer: read
// through the routes, read again when a `page-comment` frame names this file
// (or a resync names nothing), and written through the routes. Arrivals from
// anyone else (not this tab's own writes) are passed to `onArrive` for a toast.
import { useCallback, useEffect, useRef, useState } from 'react';
import { pageCommentsApi, type PageThreadView } from '../services/api';
import { frameConcerns, pageCommentEvents } from './commentEvents';
import { arrivals, type Arrival } from './commentsModel';
import type { PageAnchor } from './frameProtocol';

/** Frames that come together (a reply and its resolve) are read once. */
const REFETCH_MS = 150;

/**
 * What an error came from: reading the list, posting a new thread, or a change to one (a reply, a resolve, a
 * removal). Each clears only on its own kind's success, so a live refetch, or a reply elsewhere, never wipes the
 * reason a post was refused while its composer is still open (Bugbot). A post's is the composer's alone: it shows
 * there, and goes when the composer closes (Devin).
 */
export type PageCommentsErrorFrom = 'load' | 'post' | 'thread';

export interface PageCommentsState {
  threads: PageThreadView[];
  loaded: boolean;
  canComment: boolean;
  /** The person may send this page's threads to an agent (page-comments-send-enabled, an editor or owner). */
  canSend: boolean;
  /** The box that last wrote the page, for the composer's default session; null when no box did, or not told. */
  writerBox: string | null;
  error: string | null;
  errorFrom: PageCommentsErrorFrom | null;
}

const EMPTY: PageCommentsState = { threads: [], loaded: false, canComment: false, canSend: false, writerBox: null, error: null, errorFrom: null };

/** The state with an error from `from` cleared, and any other kind's left as it was. */
function cleared(s: PageCommentsState, from: PageCommentsErrorFrom): PageCommentsState {
  return s.errorFrom === from ? { ...s, error: null, errorFrom: null } : s;
}

function errorText(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' ? data.error : fallback;
}

export function usePageComments(space: string, path: string, onArrive?: (a: Arrival[]) => void) {
  const [state, setState] = useState<PageCommentsState>(EMPTY);
  // Another file: its state starts empty in this very render, so nothing drawn or published for the new file (the
  // composer's Add N, an Add) carries the last file's threads until the effect below resets them (Bugbot, #2804).
  const file = `${space}\n${path}`;
  const [stateOf, setStateOf] = useState(file);
  if (stateOf !== file) { setStateOf(file); setState(EMPTY); }
  // The file shown now: a read for the last one that answers before its effect's cleanup is dropped (Bugbot, #2804).
  const shown = useRef(file);
  shown.current = file;
  const threadsRef = useRef<PageThreadView[] | null>(null);
  const mine = useRef(new Set<string>());
  const arrive = useRef(onArrive);
  arrive.current = onArrive;
  const generation = useRef(0);

  const take = useCallback((threads: PageThreadView[], canComment?: boolean, send?: { canSend: boolean; writerBox: string | null }) => {
    const found = arrivals(threadsRef.current, threads, mine.current);
    threadsRef.current = threads;
    setState(s => ({ ...cleared(s, 'load'), threads, loaded: true, canComment: canComment ?? s.canComment, ...(send ?? {}) }));
    if (found.length) arrive.current?.(found);
  }, []);

  /** Reads on the way: a post that drops one starts another (merge). */
  const reading = useRef(0);
  const load = useCallback(async () => {
    // One for a file no longer shown (a follow-up read the last file's write asked for) reads nothing, and so never
    // overtakes the shown file's own read (Bugbot, #2804).
    const asked = `${space}\n${path}`;
    if (shown.current !== asked) return;
    const gen = ++generation.current;
    const current = () => gen === generation.current && shown.current === asked;
    reading.current++;
    try {
      const r = await pageCommentsApi.list(space, path);
      if (current()) take(r.threads, r.canComment, { canSend: r.canSend === true, writerBox: r.writerBox ?? null });
    } catch (err) {
      if (current()) setState(s => ({ ...s, loaded: true, error: errorText(err, 'Could not load comments.'), errorFrom: 'load' }));
    } finally {
      reading.current--;
    }
  }, [space, path, take]);

  useEffect(() => {
    threadsRef.current = null;
    mine.current = new Set();
    setState(EMPTY);
    void load();
    let timer: number | undefined;
    const off = pageCommentEvents.subscribe(frame => {
      if (!frameConcerns(frame, space, path)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { void load(); }, REFETCH_MS);
    });
    return () => { off(); window.clearTimeout(timer); generation.current++; };
  }, [space, path, load]);

  /** One thread as the server answered it, put in its place (or added). */
  const merge = useCallback((thread: PageThreadView) => {
    // The last file's write that answers after the file changed: its thread isn't this file's (Bugbot, #2804).
    if (shown.current !== `${space}\n${path}`) return;
    // A list read before this write would answer without it: it's dropped, and read again now, as what it would have
    // brought (another person's thread) shouldn't wait for the next event (Bugbot).
    const dropped = reading.current > 0;
    generation.current++;
    mine.current.add(thread.id);
    const prev = threadsRef.current ?? [];
    const i = prev.findIndex(t => t.id === thread.id);
    const next = i < 0 ? [...prev, thread] : prev.map(t => (t.id === thread.id ? thread : t));
    threadsRef.current = next;
    setState(s => ({ ...s, threads: next }));
    if (dropped) void load();
  }, [load, space, path]);

  const act = useCallback(async <T,>(fn: () => Promise<T>, fallback: string, from: PageCommentsErrorFrom): Promise<T | null> => {
    try {
      const r = await fn();
      setState(s => cleared(s, from));
      return r;
    } catch (err) {
      setState(s => ({ ...s, error: errorText(err, fallback), errorFrom: from }));
      return null;
    }
  }, []);

  const add = useCallback(async (anchor: PageAnchor, body: string) => {
    const r = await act(() => pageCommentsApi.add(space, path, anchor, body), 'Could not post the comment.', 'post');
    if (r) merge(r.thread);
    return r?.thread ?? null;
  }, [space, path, act, merge]);

  const reply = useCallback(async (id: string, body: string) => {
    const r = await act(() => pageCommentsApi.reply(space, id, body), 'Could not post the reply.', 'thread');
    // The server answers with the whole thread, oldest first: the newest reply is this one.
    if (r) { const own = r.thread.replies[r.thread.replies.length - 1]; if (own) mine.current.add(own.id); merge(r.thread); }
    return !!r;
  }, [space, act, merge]);

  const setResolved = useCallback(async (id: string, resolved: boolean) => {
    const r = await act(() => (resolved ? pageCommentsApi.resolve(space, id) : pageCommentsApi.reopen(space, id)), 'Could not change the thread.', 'thread');
    if (r) merge(r.thread);
  }, [space, act, merge]);

  /** A comment the server removed, gone from the list here: a thread with its replies, or one reply. */
  const drop = useCallback((id: string) => {
    // A read on the way may still hold it: it's dropped, and the read that follows brings the rest.
    generation.current++;
    const prev = threadsRef.current ?? [];
    const next = prev.filter(t => t.id !== id)
      .map(t => (t.replies.some(r => r.id === id) ? { ...t, replies: t.replies.filter(r => r.id !== id) } : t));
    threadsRef.current = next;
    setState(s => ({ ...s, threads: next }));
  }, []);

  const remove = useCallback(async (id: string) => {
    const r = await act(() => pageCommentsApi.remove(space, id), 'Could not remove the comment.', 'thread');
    // Gone at once, as the server answered, so a read that fails after it can't leave it showing (Bugbot).
    if (r) { drop(id); await load(); }
  }, [space, act, drop, load]);

  /** Clears the error, or only one from `from`. */
  const clearError = useCallback((from?: PageCommentsErrorFrom) => {
    setState(s => (from ? cleared(s, from) : { ...s, error: null, errorFrom: null }));
  }, []);

  return { ...state, add, reply, setResolved, remove, reload: load, clearError };
}
