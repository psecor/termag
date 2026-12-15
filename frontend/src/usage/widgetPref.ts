// Whether the sidebar widget is the full card or collapsed to one line (its
// chevron), per browser like the sidebar's other view settings.
import { useSyncExternalStore } from 'react';

export const USAGE_WIDGET_KEY = 'termag.usage.widget';
const listeners = new Set<() => void>();

function read(): boolean {
  try { return localStorage.getItem(USAGE_WIDGET_KEY) === 'line'; } catch { return false; }
}

export function setUsageWidgetCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(USAGE_WIDGET_KEY, 'line');
    else localStorage.removeItem(USAGE_WIDGET_KEY);
  } catch { /* private mode */ }
  for (const l of listeners) l();
}

export function useUsageWidgetCollapsed(): boolean {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb); }; }, read, () => false);
}
