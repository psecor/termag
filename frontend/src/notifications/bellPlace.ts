// Where the inbox bell is on a page: a main-pane header holds it when the
// page has one. A page without (the New session page) has it in the main pane's corner, or on the rail while the
// sidebar is collapsed to it. Two counters in one small store, the rail and the headers holding a bell, so the
// fallbacks know to stay out, and mounts in any order settle before paint.
import { useLayoutEffect, useSyncExternalStore } from 'react';
import { CHAT_NARROW_QUERY } from '../chat/chatLayout';

let rails = 0;
let hosts = 0;
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** The rail is on screen while this is mounted (SidebarRail). */
export function useMarkRail(): void {
  useLayoutEffect(() => {
    rails++;
    emit();
    return () => { rails--; emit(); };
  }, []);
}

/** Whether the sidebar is collapsed to its rail. */
export function useRailShown(): boolean {
  return useSyncExternalStore(subscribe, () => rails > 0, () => false);
}

/** A header holds the bell while `on`. */
export function useHostBell(on: boolean): void {
  useLayoutEffect(() => {
    if (!on) return undefined;
    hosts++;
    emit();
    return () => { hosts--; emit(); };
  }, [on]);
}

/** Whether a header holds the bell, so the rail leaves it out. */
export function useBellHosted(): boolean {
  return useSyncExternalStore(subscribe, () => hosts > 0, () => false);
}

/**
 * A phone's width (chat/chatLayout.ts CHAT_NARROW_QUERY, where the sidebar is the sessions page or a drawer, never
 * docked): the bell stays in the sidebar head there. False where the browser can't say (tests).
 */
export function usePhoneWidth(): boolean {
  return useSyncExternalStore(cb => {
    const mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(CHAT_NARROW_QUERY) : null;
    mq?.addEventListener?.('change', cb);
    return () => mq?.removeEventListener?.('change', cb);
  }, () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(CHAT_NARROW_QUERY).matches : false), () => false);
}

/**
 * Sent when the inbox opens an item or Settings: on a phone the sessions drawer the bell sits in closes (ChatApp), even
 * when the link only changes the query (a thread on the page already open), which the drawer's own close misses.
 */
export const INBOX_NAVIGATED_EVENT = 'termag:inbox-navigated';
export function announceInboxNavigated(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(INBOX_NAVIGATED_EVENT));
}
