// Whether the sidebar shows the spend-pace widget: on by
// default for everyone (decision 5), switched off in Settings › Usage. Per
// browser, like the sidebar's other view settings (chat/sidebarView.ts).
import { useSyncExternalStore } from 'react';

export const USAGE_SIDEBAR_KEY = 'termag.usage.sidebar';
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

export function usageInSidebar(): boolean {
  try { return storage()?.getItem(USAGE_SIDEBAR_KEY) !== 'off'; } catch { return true; }
}

export function setUsageInSidebar(on: boolean): void {
  try {
    if (on) storage()?.removeItem(USAGE_SIDEBAR_KEY);
    else storage()?.setItem(USAGE_SIDEBAR_KEY, 'off');
  } catch { /* private mode, full storage */ }
  for (const l of listeners) l();
}

export function useUsageInSidebar(): boolean {
  return useSyncExternalStore(
    cb => {
      listeners.add(cb);
      const onStorage = (e: StorageEvent) => { if (e.key === USAGE_SIDEBAR_KEY) cb(); };
      window.addEventListener('storage', onStorage);
      return () => { listeners.delete(cb); window.removeEventListener('storage', onStorage); };
    },
    usageInSidebar,
    () => true,
  );
}
