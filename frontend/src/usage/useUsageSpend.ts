// The person's own spend (Frontend): one read
// shared by everything that shows it (the Chat widget headline and the Labs
// surfaces, which can be mounted at once), while usage-spend-enabled is on;
// again every five minutes and when the tab comes back. The useUsagePace
// pattern, on the ledger's own answer; the routes memoize their reads.
import { useEffect, useSyncExternalStore } from 'react';
import { usageSpendApi } from '../services/api';
import type { SpendSummaryData } from './spend';

export const USAGE_SPEND_REFRESH_MS = 5 * 60_000;

let latest: SpendSummaryData | null = null;
/**
 * Whether the first read since the first reader came has answered, with a figure or a failure: a reader that must
 * not show a stand-in while the figure is on its way (the sidebar card's headline) waits on it.
 */
let settled = false;
/** Bumped when the last reader goes: an answer to a read from before then is dropped (Bugbot on #2676). */
let generation = 0;
/** This generation's reads in flight: a failure ends the wait only when no other read may still bring a figure. */
let inFlight = 0;
let users = 0;
let timer: number | null = null;
const listeners = new Set<() => void>();

function emit() { for (const l of listeners) l(); }

function load() {
  const gen = generation;
  inFlight += 1;
  usageSpendApi.get().then(p => {
    if (gen !== generation) return;
    inFlight -= 1;
    latest = p; settled = true; emit();
  }).catch(() => {
    if (gen !== generation) return;
    inFlight -= 1;
    // Keep the last answer; a 404 means the flag went off. Still an answer: a reader waiting on it stops waiting,
    // unless another read (a refetch overlapping the first) may yet bring the figure.
    if (!settled && inFlight === 0) { settled = true; emit(); }
  });
}

function onVisible() { if (document.visibilityState === 'visible') load(); }

/** The first reader starts the reads; the last one to go stops them. */
function acquire() {
  users += 1;
  if (users > 1) return;
  load();
  timer = window.setInterval(() => { if (document.visibilityState === 'visible') load(); }, USAGE_SPEND_REFRESH_MS);
  document.addEventListener('visibilitychange', onVisible);
}

function release() {
  users = Math.max(0, users - 1);
  if (users > 0) return;
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  document.removeEventListener('visibilitychange', onVisible);
  latest = null;
  settled = false;
  generation += 1;
  inFlight = 0;
  emit();
}

/** The spend, or null when it is off (the flag, or no answer yet). */
export function useUsageSpend(enabled: boolean): SpendSummaryData | null {
  useEffect(() => {
    if (!enabled) return;
    acquire();
    return release;
  }, [enabled]);
  const spend = useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => latest, () => null);
  return enabled ? spend : null;
}

/**
 * Whether the spend read has answered (a figure or a failure) while `enabled`; true while off, as there is nothing to
 * wait for then.
 */
export function useUsageSpendSettled(enabled: boolean): boolean {
  useEffect(() => {
    if (!enabled) return;
    acquire();
    return release;
  }, [enabled]);
  const s = useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => settled, () => false);
  return enabled ? s : true;
}

/** Tests only. */
export function resetUsageSpendForTests(): void {
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  users = 0;
  latest = null;
  settled = false;
  generation += 1;
  inFlight = 0;
}
