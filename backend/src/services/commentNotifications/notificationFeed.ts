/**
 * The inbox arriving live. Whichever process changes a person's
 * notifications, a comment's upsert or a mark-read, sends their user id as a Postgres NOTIFY on
 * NOTIFICATION_CHANNEL; every process hears it over its one LISTEN connection (services/pgListener.ts) and
 * sends a `{ type: 'notification' }` frame to that person's status sockets. The frame carries nothing else:
 * the browser reads the count and the list again through the route.
 */
import type { FeedClient } from '../spaces/spaceFileFeed';

export const NOTIFICATION_CHANNEL = 'termag_notification';

export interface NotificationFrame {
  type: 'notification';
  /** After this process's LISTEN connection came back: changes may have gone by unheard. */
  resync?: true;
}

export function notificationPayload(userId: string): string {
  return JSON.stringify({ u: userId });
}

export function parseNotificationPayload(payload: string): string | null {
  let v: unknown;
  try { v = JSON.parse(payload); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const u = (v as Record<string, unknown>).u;
  return typeof u === 'string' && u ? u : null;
}

export function notificationFeed(clients: () => Iterable<FeedClient>) {
  function send(admit: (userId: string) => boolean, frame: NotificationFrame): number {
    const body = JSON.stringify(frame);
    let sent = 0;
    for (const c of clients()) {
      if (!admit(c.userId)) continue;
      c.send(body);
      sent++;
    }
    return sent;
  }
  return {
    deliver: (userId: string) => send(u => u === userId, { type: 'notification' }),
    resync: () => send(() => true, { type: 'notification', resync: true }),
  };
}
