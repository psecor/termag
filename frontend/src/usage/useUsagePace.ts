// The spend pace for the sidebar: one read shared by
// everything that shows it (the widget and the collapsed rail's dot, which can
// be mounted at once), while usage-pace-enabled is on and the person hasn't
// switched the widget off; again every five minutes and when the tab comes
// back. The route memoizes its the analytics source load, and the seat reading rides on
// chat turns, so this adds no poller of the seat.
import { useEffect, useSyncExternalStore } from 'react';
import { usagePaceApi } from '../services/api';
import type { UsagePace } from './pace';

export const USAGE_REFRESH_MS = 5 * 60_000;

let latest: UsagePace | null = null;
let users = 0;
let timer: number | null = null;
const listeners = new Set<() => void>();

function emit() { for (const l of listeners) l(); }

function load() {
  usagePaceApi.get().then(p => { latest = p; emit(); }).catch(() => { /* keep the last answer; a 404 means the flag went off */ });
}

function onVisible() { if (document.visibilityState === 'visible') load(); }

/** The first reader starts the reads; the last one to go stops them. */
function acquire() {
  users += 1;
  if (users > 1) return;
  load();
  timer = window.setInterval(() => { if (document.visibilityState === 'visible') load(); }, USAGE_REFRESH_MS);
  document.addEventListener('visibilitychange', onVisible);
}

function release() {
  users = Math.max(0, users - 1);
  if (users > 0) return;
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  document.removeEventListener('visibilitychange', onVisible);
  latest = null;
  emit();
}

export function useUsagePace(enabled: boolean): UsagePace | null {
  useEffect(() => {
    if (!enabled) return;
    acquire();
    return release;
  }, [enabled]);
  const pace = useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => latest, () => null);
  return enabled ? pace : null;
}

/** Tests only. */
export function resetUsagePaceForTests(): void {
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  users = 0;
  latest = null;
}
