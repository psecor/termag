import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';

/**
 * `desktop-mac-threads-enabled`, for the person: their Macs copy Mac-only
 * desktop threads to termag, and termag web lists them and queues replies.
 * Off by default.
 */
export const DESKTOP_MAC_THREADS_FLAG = 'desktop-mac-threads-enabled';

export async function desktopMacThreadsEnabled(user: FlagUser): Promise<boolean> {
  return boolVariation(DESKTOP_MAC_THREADS_FLAG, user, false);
}
