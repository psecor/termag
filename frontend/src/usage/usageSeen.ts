// Whether this browser has opened Settings › Usage: the rail marks it NEW until then.
import { useSyncExternalStore } from 'react';

export const USAGE_SEEN_KEY = 'termag.usage.seen';
const listeners = new Set<() => void>();

function read(): boolean {
  try { return localStorage.getItem(USAGE_SEEN_KEY) === '1'; } catch { return true; }
}

export function markUsageSeen(): void {
  if (read()) return;
  try { localStorage.setItem(USAGE_SEEN_KEY, '1'); } catch { /* private mode: it just stays NEW */ }
  for (const l of listeners) l();
}

export function useUsageSeen(): boolean {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb); }; }, read, () => true);
}
