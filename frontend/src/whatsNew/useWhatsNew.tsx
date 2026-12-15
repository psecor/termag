// What's new for a button to show and open: whether the
// flag is on, each tab's entries for this person, what they've seen, and the
// dialog, loaded the first time it opens.
import React, { Suspense, useMemo, useState, useSyncExternalStore } from 'react';
import { lazyChunk } from '../utils/staleChunk';
import { FLAGS, useFlag, useOnFlags, type FlagKey } from '../flags';
import { SEEN_KEY, addSeen, localDay, parseSeen, tabEntries, unseenIds } from './view';
import { SURFACES, WHATS_NEW_ENTRIES, type Surface, type WhatsNewEntry } from './whatsNew';
import { unseenTryEarly, visibleRows, type TryEarlyRow } from './tryEarly';
import { loadTryEarly, useTryEarly } from './useTryEarly';
import './whatsNew.css';

const WhatsNewDialog = lazyChunk(() => import('./WhatsNewDialog'));

const ENTRY_FLAGS: FlagKey[] = [...new Set(WHATS_NEW_ENTRIES.flatMap(e => e.flags))];
const KNOWN_IDS = WHATS_NEW_ENTRIES.map(e => e.id);
const NOTHING_SEEN: ReadonlySet<string> = new Set();

export type Tabs = Record<Surface, WhatsNewEntry[]>;

/** The dialog's tabs: one per surface, and Try early. */
export type DialogTab = Surface | 'try-early';

/** Try early for this person: shown only under try-early-enabled; `rows` null until loaded. */
export interface TryEarlyView { enabled: boolean; rows: TryEarlyRow[] | null; failed: boolean; seen: ReadonlySet<string>; unseen: number }

// Seen state, in localStorage and shared by every button on the page: a tab
// opened in one place clears the dot on the others, and in other windows
// through the storage event.
const listeners = new Set<() => void>();
let cached: { raw: string | null; seen: ReadonlySet<string> } = { raw: null, seen: NOTHING_SEEN };

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function readSeen(): ReadonlySet<string> {
  let raw: string | null = null;
  try { raw = storage()?.getItem(SEEN_KEY) ?? null; } catch { /* storage blocked: nothing seen */ }
  if (raw !== cached.raw) cached = { raw, seen: parseSeen(raw) };
  return cached.seen;
}

function subscribeSeen(onChange: () => void): () => void {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => { if (e.key === SEEN_KEY) onChange(); };
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(onChange); window.removeEventListener('storage', onStorage); };
}

/** Marks `ids` seen, keeping only the ids of entries that still exist. */
export function markSeen(ids: readonly string[]): void {
  const seen = readSeen();
  if (ids.every(id => seen.has(id))) return;
  try { storage()?.setItem(SEEN_KEY, addSeen(seen, ids, KNOWN_IDS)); } catch { return; /* full or blocked */ }
  listeners.forEach(l => l());
}

export function useWhatsNew(): { enabled: boolean; tabs: Tabs; seen: ReadonlySet<string>; tryEarly: TryEarlyView } {
  const enabled = useFlag(FLAGS.whatsNew, false);
  const tryEarlyOn = useFlag(FLAGS.tryEarly, false);
  const early = useTryEarly(enabled && tryEarlyOn);
  const onFlags = useOnFlags(ENTRY_FLAGS);
  const onKey = [...onFlags].sort().join(' ');
  const seen = useSyncExternalStore(subscribeSeen, readSeen, () => NOTHING_SEEN);
  const today = localDay();
  const tabs = useMemo(() => {
    const on = new Set(onKey.split(' '));
    return Object.fromEntries(SURFACES.map(s => [s, tabEntries(WHATS_NEW_ENTRIES, s, k => on.has(k), today)])) as Tabs;
  }, [onKey, today]);
  const rows = useMemo(() => {
    const on = new Set(onKey.split(' '));
    return early.answer ? visibleRows(early.answer.rows, WHATS_NEW_ENTRIES, k => on.has(k)) : null;
  }, [early.answer, onKey]);
  const tryEarly: TryEarlyView = {
    enabled: enabled && tryEarlyOn, rows, failed: early.failed, seen: early.seen,
    unseen: rows ? unseenTryEarly(rows, early.seen).length : 0,
  };
  return { enabled, tabs, seen, tryEarly };
}

/**
 * For a What's new button in `surface`'s UI: whether to show it, how many of
 * that UI's entries and of Try early's features are unseen (its dot), the
 * Try early part alone (the account menu's line), `open` (on the surface's
 * tab) and `openTab`, and the dialog to render beside the button (null while
 * closed).
 */
export function useWhatsNewDialog(surface: Surface): { enabled: boolean; unseen: number; tryEarlyUnseen: number; open: () => void; openTab: (tab: DialogTab) => void; dialog: React.ReactNode } {
  const { enabled, tabs, seen, tryEarly } = useWhatsNew();
  const [openOn, setOpenOn] = useState<DialogTab | null>(null);
  const dialog = enabled && openOn
    ? <Suspense fallback={null}><WhatsNewDialog surface={openOn} tabs={tabs} seen={seen} tryEarly={tryEarly} onRetryTryEarly={() => void loadTryEarly()} onClose={() => setOpenOn(null)} /></Suspense>
    : null;
  const openTab = (tab: DialogTab) => {
    // Opening is when someone looks: what they see is current, not the page load's.
    if (tryEarly.enabled) void loadTryEarly();
    setOpenOn(tab);
  };
  return { enabled, unseen: unseenIds(tabs[surface], seen).length + tryEarly.unseen, tryEarlyUnseen: tryEarly.unseen, open: () => openTab(surface), openTab, dialog };
}

/** The button's accessible name: "What's new", and how many are unseen. */
export function whatsNewLabel(unseen: number): string {
  return unseen ? `What's new, ${unseen} unseen` : "What's new";
}
