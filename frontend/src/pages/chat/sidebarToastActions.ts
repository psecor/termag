// A sidebar toast other than the archive's (useCardActions.tsx draws them): multiplayer chat's "Jo removed you".
// The toasts are LaunchPad's global snackbarQueue, which the sidebar's region shows, bottom left above its foot
// (sessionCard.css .sb-toast-region).
import { snackbarQueue } from '@launchpad-ui/components';
import type { ReactNode } from 'react';

/** A toast in the sidebar's region. */
export function addSidebarToast(content: { title: ReactNode; description?: string; status?: 'info' | 'error' }, opts: { timeout?: number } = {}): string {
  return snackbarQueue.add({ status: 'info', ...content }, opts.timeout ? { timeout: opts.timeout } : {});
}
