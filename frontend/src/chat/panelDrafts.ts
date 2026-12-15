// What's typed in a side panel's composer (pages/chat/PanelComposer.tsx), per person, chat and file: kept as the
// conversation composer's draft is (localStorage, useHandedDraft.ts) under a key of its own, so a tab shown again or a
// reload finds it (Devin, #2807). Every view of the file reads the one copy, so a send that ends after its tab was
// shown again clears the box that tab shows (Bugbot, #2807), and a change in another tab (its sign-out) shows here too.
// Only a browser whose storage can't be written keeps one in this page instead. The key names the person, and signing
// out forgets them all (contexts/AuthContext.tsx), as it does held and queued messages: another account in this
// browser never sees them (Devin, #2807).
import { useCallback, useSyncExternalStore } from 'react';
import { QUOTES_PREFIX } from './quoteComposer';
import { DRAFT_PREFIX, readDraft, storage } from './useHandedDraft';

const PANEL = 'panel';
const drafts = new Map<string, string>();
const subs = new Set<() => void>();
function notify(): void { for (const f of subs) f(); }
// Another tab's change to a panel draft (a sign-out there forgets them all).
const onStorage = (e: StorageEvent) => { if (e.key == null || e.key.startsWith(DRAFT_PREFIX + PANEL)) notify(); };
const subscribe = (f: () => void) => {
  if (!subs.size && typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  subs.add(f);
  return () => { subs.delete(f); if (!subs.size && typeof window !== 'undefined') window.removeEventListener('storage', onStorage); };
};

/** Writes the browser's copy, or (storage that can't be written) this page's own; false for the latter. */
function store(key: string, text: string): boolean {
  try {
    const s = storage();
    if (!s) return false;
    if (text) s.setItem(DRAFT_PREFIX + key, text); else s.removeItem(DRAFT_PREFIX + key);
    return true;
  } catch { return false; }
}

export function panelDraftKey(userId: string, projectId: string, workstream: string, space: string, path: string): string {
  return `${PANEL}${JSON.stringify([userId, projectId, workstream, space, path])}`;
}

export function usePanelDraft(key: string, max: number): [string, (next: string) => void] {
  const text = useSyncExternalStore(subscribe, () => drafts.get(key) ?? readDraft(storage(), key));
  const setText = useCallback((next: string) => {
    const t = next.slice(0, max);
    if (store(key, t)) drafts.delete(key); else drafts.set(key, t);
    notify();
  }, [key, max]);
  return [text, setText];
}

/**
 * Empties draft `key` once what it held was sent, unless it's changed since: another tab showing the file beside the
 * same chat may have typed more while the send was on its way, and that stays (Devin, #2807).
 */
export function clearSentPanelDraft(key: string, sent: string): void {
  const now = drafts.get(key) ?? readDraft(storage(), key);
  if (now !== sent) return;
  if (store(key, '')) drafts.delete(key); else drafts.set(key, '');
  notify();
}

/** Every panel draft in this browser, gone, and the page quotes kept with them (PanelComposer.tsx): at sign-out. */
export function forgetPanelDrafts(): void {
  drafts.clear();
  try {
    const store = typeof localStorage === 'undefined' ? null : localStorage;
    if (store) {
      for (let i = store.length - 1; i >= 0; i--) {
        const k = store.key(i);
        if (k?.startsWith(DRAFT_PREFIX + PANEL) || k?.startsWith(QUOTES_PREFIX + PANEL)) store.removeItem(k);
      }
    }
  } catch { /* blocked: nothing was kept there */ }
  notify();
}

/** For tests: what this page holds, without the browser's storage. */
export function resetPanelDraftMemory(): void { drafts.clear(); }
