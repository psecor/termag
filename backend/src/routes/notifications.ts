/**
 * The inbox's API, the browser's alone, behind
 * comment-notifications-enabled read for the person: off, every route is a 404 `notifications_disabled`.
 *
 *   GET   /api/notifications            → { unread, inbox, items }: the unread count and the newest 50 items
 *   POST  /api/notifications/:id/read   → { unread }: one item read
 *   POST  /api/notifications/read       { space?, path? } → { marked, unread }: every item read, or one page's
 *   PATCH /api/notifications/settings   { inbox } → { settings }
 *
 * Every row is the caller's own and about a space they can still read (notificationStore.ts). A mark-read tells
 * the person's other tabs (the live frame), so their bells agree.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { NotificationRow, NotificationStore } from '../services/commentNotifications/notificationStore';
import type { InboxItemView } from '../services/commentNotifications/inboxView';

/** How many items one list carries. */
export const INBOX_LIMIT = 50;

export interface NotificationSettings {
  /** The bell counts comment notifications. */
  inbox: boolean;
}

export interface NotificationsRouterDeps {
  store: NotificationStore;
  /** The signed-in person, or null (a 401). */
  userId: (req: Request) => string | null;
  /** comment-notifications-enabled for the person. */
  enabled: (userId: string) => Promise<boolean>;
  /** The rows as the browser shows them. */
  view: (userId: string, rows: NotificationRow[]) => Promise<InboxItemView[]>;
  settings: (userId: string) => Promise<NotificationSettings>;
  saveSettings: (userId: string, s: Partial<NotificationSettings>) => Promise<NotificationSettings>;
  /** A space they can read, by name or id: its id, or null. */
  readableSpace: (userId: string, space: string) => Promise<string | null>;
  /** The threads on one file of a space (their first comments' ids). */
  pageThreads: (spaceId: string, path: string) => Promise<string[]>;
  publish: (userId: string) => void;
  now?: () => number;
}

function handler(fn: (req: Request, res: Response, userId: string) => Promise<void>): RequestHandler {
  return asyncHandler(async (req, res) => {
    await fn(req, res, res.locals.notificationsUser as string);
  });
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
}

export function notificationsRouter(deps: NotificationsRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;

  router.use(asyncHandler(async (req, res, next) => {
    const userId = deps.userId(req);
    if (!userId) { res.status(401).json({ error: 'Unauthorized', code: 'auth_required' }); return; }
    if (!await deps.enabled(userId)) { res.status(404).json({ error: 'Notifications are not on for you', code: 'notifications_disabled' }); return; }
    res.locals.notificationsUser = userId;
    next();
  }));

  /** The unread count the bell shows: none while their inbox switch is off. */
  async function unreadFor(userId: string, settings?: NotificationSettings): Promise<number> {
    const s = settings ?? await deps.settings(userId);
    return s.inbox ? deps.store.unreadCount(userId) : 0;
  }

  router.get('/', handler(async (_req, res, userId) => {
    const settings = await deps.settings(userId);
    const rows = await deps.store.list(userId, INBOX_LIMIT);
    res.json({ unread: await unreadFor(userId, settings), inbox: settings.inbox, items: await deps.view(userId, rows) });
  }));

  router.post('/read', handler(async (req, res, userId) => {
    const b = bodyOf(req);
    let threads: string[] | undefined;
    if (b.space !== undefined || b.path !== undefined) {
      if (typeof b.space !== 'string' || !b.space || typeof b.path !== 'string' || !b.path) {
        res.status(400).json({ error: 'space and path go together, as strings', code: 'invalid_page' });
        return;
      }
      const spaceId = await deps.readableSpace(userId, b.space);
      // A space they can't read has no rows of theirs to mark.
      threads = spaceId ? await deps.pageThreads(spaceId, b.path) : [];
    }
    const marked = await deps.store.markAllRead(userId, new Date(now()), threads);
    if (marked) deps.publish(userId);
    res.json({ marked, unread: await unreadFor(userId) });
  }));

  router.post('/:id/read', handler(async (req, res, userId) => {
    if (await deps.store.markRead(userId, String(req.params.id), new Date(now()))) deps.publish(userId);
    res.json({ unread: await unreadFor(userId) });
  }));

  router.patch('/settings', handler(async (req, res, userId) => {
    const b = bodyOf(req);
    if (b.inbox === undefined) { res.status(400).json({ error: 'No supported setting supplied', code: 'invalid_settings' }); return; }
    if (typeof b.inbox !== 'boolean') { res.status(400).json({ error: 'inbox must be a boolean', code: 'invalid_settings' }); return; }
    const settings = await deps.saveSettings(userId, { inbox: b.inbox });
    deps.publish(userId);
    res.json({ settings });
  }));

  return router;
}
