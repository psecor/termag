// Try early for What's new: the person's rows, loaded once per page and
// shared by every What's new button, which rows they've seen, and the switch.
// A switch saves on the server, then puts the new opt-ins on the user and
// loads the page's flags again (GET /api/flags evaluates the opt-ins), so
// browser-read flags flip without a reload (server-read ones follow on the
// next request).
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { FLAGS, setFlagValues } from '../flags';
import { refreshBackendChoices } from '../providers/useBackendChoices';
import { featureFlagsApi, tryEarlyApi } from '../services/api';
import { addSeen } from './view';
import { TRY_EARLY_SEEN_KEY, parseTryEarlySeen, type TryEarlyAnswer } from './tryEarly';

interface TryEarlyStore { answer: TryEarlyAnswer | null; failed: boolean }

let store: TryEarlyStore = { answer: null, failed: false };
let loading: Promise<void> | null = null;
// Bumped when a switch starts and when it ends: a GET that began before the
// latest bump may have read the lists from before the switch, so its answer
// is dropped rather than rolling the rows back (Bugbot on #1896).
let writes = 0;
const listeners = new Set<() => void>();
const NOTHING_SEEN: ReadonlySet<string> = new Set();
let seenCache: { raw: string | null; seen: ReadonlySet<string> } = { raw: null, seen: NOTHING_SEEN };

function update(next: Partial<TryEarlyStore>): void {
  store = { ...store, ...next };
  listeners.forEach(l => l());
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => { if (e.key === TRY_EARLY_SEEN_KEY) onChange(); };
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(onChange); window.removeEventListener('storage', onStorage); };
}

/** GET /api/try-early once at a time; a failure leaves the last rows and says so, and a switch since wins. */
export function loadTryEarly(): Promise<void> {
  if (!loading) {
    const at = writes;
    loading = tryEarlyApi.get()
      .then(answer => { if (at === writes) update({ answer, failed: false }); }, () => { if (at === writes) update({ failed: true }); })
      .finally(() => { loading = null; });
  }
  return loading;
}

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function readSeen(): ReadonlySet<string> {
  let raw: string | null = null;
  try { raw = storage()?.getItem(TRY_EARLY_SEEN_KEY) ?? null; } catch { /* blocked: nothing seen */ }
  if (raw !== seenCache.raw) seenCache = { raw, seen: parseTryEarlySeen(raw) };
  return seenCache.seen;
}

/** Marks these flags' rows seen, keeping only flags that still have a row. */
export function markTryEarlySeen(flags: readonly string[]): void {
  const seen = readSeen();
  if (flags.every(f => seen.has(f))) return;
  const known = store.answer?.rows.map(r => r.flag) ?? [];
  try { storage()?.setItem(TRY_EARLY_SEEN_KEY, addSeen(seen, flags, known)); } catch { return; }
  listeners.forEach(l => l());
}

const readStore = () => store;

/** The rows (null until loaded), whether the last load failed, and what's been seen; loads them while `enabled`. */
export function useTryEarly(enabled: boolean): { answer: TryEarlyAnswer | null; failed: boolean; seen: ReadonlySet<string> } {
  const { answer, failed } = useSyncExternalStore(subscribe, readStore, readStore);
  const seen = useSyncExternalStore(subscribe, readSeen, () => NOTHING_SEEN);
  useEffect(() => { if (enabled && !store.answer) void loadTryEarly(); }, [enabled]);
  return { answer: enabled ? answer : null, failed: enabled && failed, seen };
}

/** Switch one flag on or off for this person; resolves with the new rows, rejects as the request did. */
export function useTryEarlySwitch(): (flag: string, on: boolean) => Promise<TryEarlyAnswer> {
  const { noteEarlyAccess } = useAuth();
  return useCallback(async (flag: string, on: boolean) => {
    writes++;
    const answer = await tryEarlyApi.set(flag, on).finally(() => { writes++; });
    if (flag === FLAGS.chatCodex) refreshBackendChoices();
    update({ answer, failed: false });
    noteEarlyAccess(answer);
    // The page's flags again, now evaluated with the new opt-ins. A failed read keeps the old values;
    // the next page load reads them anyway.
    const flags = await featureFlagsApi.get().catch(() => null);
    if (flags) setFlagValues(flags.flags);
    return answer;
  }, [noteEarlyAccess]);
}

export function resetTryEarlyForTests(): void {
  store = { answer: null, failed: false };
  loading = null;
  writes = 0;
  seenCache = { raw: null, seen: NOTHING_SEEN };
}
