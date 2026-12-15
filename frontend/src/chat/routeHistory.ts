// Whether the chat header's Back and Forward (pages/chat/ChatNavButtons.tsx)
// have somewhere to go in this app's own route history: sessions, files and
// pages, never the page before termag or a site after it.
//
// Back: anything but the entry the app loaded on: react-router's history
// index (history.state.idx) above 0, which a redirect's replace keeps; where
// there's none, a location.key other than 'default' (a replace on the first
// entry gives it a new key, so the index comes first). Forward: the Navigation
// API's next entry, if it is one of termag's. Its entries() are the
// same-origin entries contiguous with the current one (the HTML spec walks out
// from the current entry and stops at the first cross-origin one), so the next
// of them is the next entry, never one past a site in between. Where a browser
// has no Navigation API, a small counter of react-router's index: the highest
// one a push reached since this page loaded, kept in memory only, so a fresh
// load (an address-bar visit, a return from another site) starts with nothing
// ahead, and a return from the back-forward cache starts again where it is.
import { useEffect, useSyncExternalStore } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';


type NavEntry = { url: string | null; index: number };
/** The Navigation API, as far as this reads it (lib.dom may not have it yet). */
export type NavigationLike = { currentEntry: NavEntry | null; entries(): NavEntry[] };

/** A history entry this app (served under `base`, e.g. "/termag") would show. */
export function isAppUrl(url: string | null, origin: string, base: string): boolean {
  if (!url) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  return u.origin === origin && (u.pathname === base || u.pathname.startsWith(`${base}/`));
}

/** Whether the Navigation API's next entry is one of this app's. */
export function canGoForwardIn(nav: NavigationLike, origin: string, base: string): boolean {
  const at = nav.currentEntry?.index ?? -1;
  if (at < 0) return false;
  return isAppUrl(nav.entries()[at + 1]?.url ?? null, origin, base);
}

/** The counter after a navigation to index `idx`: a push makes it the top (dropping what was ahead); a pop or replace keeps it. */
export function historyTopAfter(top: number | null, idx: number, action: 'PUSH' | 'POP' | 'REPLACE'): number {
  if (action === 'PUSH' || top == null) return idx;
  return Math.max(top, idx);
}

/** The fallback's counter: the highest history index a push reached since this page loaded. */
let historyTop: number | null = null;
/** Bumped when the page comes back from the back-forward cache, where what was ahead may be another site's now. */
let restoreEpoch = 0;
const restoreListeners = new Set<() => void>();
if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', e => {
    if (!e.persisted) return;
    historyTop = null;
    restoreEpoch += 1;
    restoreListeners.forEach(l => l());
  });
}
const onRestore = (l: () => void) => { restoreListeners.add(l); return () => { restoreListeners.delete(l); }; };

/** For tests: forget the counter, as a fresh load does. */
export function resetRouteHistoryForTests(): void { historyTop = null; }

function historyIdx(): number | null {
  const idx = (window.history.state as { idx?: unknown } | null)?.idx;
  return typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 ? idx : null;
}

/** The router's basename, as main.tsx's BrowserRouter sets it. */
const BASE = '/termag';

/** The fallback's counter as of this navigation: the kept top, moved by it. */
function useHistoryTop(): { idx: number | null; top: number | null } {
  const action = useNavigationType();
  useLocation();
  useSyncExternalStore(onRestore, () => restoreEpoch);
  const idx = historyIdx();
  return { idx, top: idx == null ? null : historyTopAfter(historyTop, idx, action) };
}

/**
 * Keeps the fallback's counter on every navigation. Called once, by ChatApp, which every page of the chat is in,
 * so a page with no header (and no Back and Forward) still moves it.
 */
export function useTrackRouteHistory(): void {
  const { top } = useHistoryTop();
  const { key } = useLocation();
  useEffect(() => { if (top != null) historyTop = top; }, [top, key]);
}

export function useRouteHistory(): { canGoBack: boolean; canGoForward: boolean } {
  const location = useLocation();
  const { idx, top } = useHistoryTop();
  const nav = (window as { navigation?: NavigationLike }).navigation;
  const canGoForward = nav && typeof nav.entries === 'function'
    ? canGoForwardIn(nav, window.location.origin, BASE)
    : idx != null && top != null && idx < top;
  return { canGoBack: idx != null ? idx > 0 : location.key !== 'default', canGoForward };
}
