// The inbox behind the bell, one copy per tab, shared by the bell and
// Settings: read through the route while anything shows it, and read again on each `notification` frame. A page
// that's open marks its own items read, as they arrive (useMarkPageRead).
import { useEffect, useSyncExternalStore } from 'react';
import { notificationsApi, type InboxItem, type InboxList } from '../services/api';
import { notificationEvents } from './notificationEvents';

export interface InboxState extends InboxList {
  loaded: boolean;
  error: boolean;
}

const EMPTY: InboxState = { loaded: false, error: false, unread: 0, inbox: true, items: [] };
/** Frames that come together (a burst, a mark-read and its echo) are read once. */
const REFETCH_MS = 150;

let state: InboxState = EMPTY;
const subscribers = new Set<() => void>();
let users = 0;
let stopEvents: (() => void) | null = null;
let timer: number | undefined;
let generation = 0;

function set(next: InboxState): void {
  state = next;
  for (const fn of subscribers) fn();
}

async function load(): Promise<void> {
  const gen = ++generation;
  try {
    const r = await notificationsApi.list();
    if (gen === generation) set({ ...r, loaded: true, error: false });
  } catch {
    if (gen === generation) set({ ...state, loaded: true, error: true });
  }
}

function soon(): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => { void load(); }, REFETCH_MS);
}

function start(): void {
  if (users++ > 0) return;
  void load();
  stopEvents = notificationEvents.subscribe(soon);
}

function stop(): void {
  if (--users > 0) return;
  stopEvents?.();
  stopEvents = null;
  window.clearTimeout(timer);
  generation++;
  state = EMPTY;
}

/** An item as read here at once, the count with it, before the server says so. */
function markedLocally(ids: (item: InboxItem) => boolean): void {
  let n = 0;
  const items = state.items.map(i => { if (!i.unread || !ids(i)) return i; n++; return { ...i, unread: false, count: 0 }; });
  if (n) set({ ...state, items, unread: state.inbox ? Math.max(0, state.unread - n) : 0 });
}

export const inbox = {
  async read(id: string): Promise<void> {
    markedLocally(i => i.id === id);
    try { await notificationsApi.read(id); } catch { /* the next read says how it stands */ }
    soon();
  },
  async readAll(): Promise<void> {
    markedLocally(() => true);
    try { await notificationsApi.readAll(); } catch { /* as above */ }
    soon();
  },
  async setInbox(on: boolean): Promise<void> {
    await notificationsApi.saveSettings({ inbox: on });
    await load();
  },
  /** For tests: forget everything. */
  reset(): void {
    stopEvents?.();
    stopEvents = null;
    users = 0;
    generation++;
    window.clearTimeout(timer);
    state = EMPTY;
  },
};

function subscribe(fn: () => void): () => void {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}

/** The inbox while `enabled` (comment-notifications-enabled): read on mount, live after. */
export function useInbox(enabled: boolean): InboxState {
  useEffect(() => {
    if (!enabled) return undefined;
    start();
    return stop;
  }, [enabled]);
  const s = useSyncExternalStore(subscribe, () => state);
  return enabled ? s : EMPTY;
}

/** How long a burst of frames waits before the open page marks itself read once. */
const MARK_MS = 300;

/**
 * The page open here marks its items read: on opening, whenever the tab comes back into view, and on each
 * `notification` frame while it's in view (a new comment there made one). A tab in the background is not looking,
 * so its items stay unread until it's back.
 */
export function useMarkPageRead(enabled: boolean, space: string, path: string): void {
  useEffect(() => {
    if (!enabled || !space || !path) return undefined;
    let t: number | undefined;
    const visible = () => document.visibilityState === 'visible';
    // Hiding the tab cancels a mark still waiting, and the timer looks again when it fires (Bugbot, Devin, #2832).
    const mark = () => {
      window.clearTimeout(t);
      if (!visible()) return;
      t = window.setTimeout(() => { if (visible()) void notificationsApi.readAll({ space, path }).catch(() => {}); }, MARK_MS);
    };
    mark();
    const off = notificationEvents.subscribe(mark);
    document.addEventListener('visibilitychange', mark);
    return () => { off(); document.removeEventListener('visibilitychange', mark); window.clearTimeout(t); };
  }, [enabled, space, path]);
}
