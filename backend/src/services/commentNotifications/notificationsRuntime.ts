/**
 * The live wiring of comment notifications: the Prisma store, the flag, the
 * notifier the comment routes call, the NOTIFY that reaches every process, the feed that hears it, the inbox's
 * reads, and the leader's daily cleanup.
 */
import { prisma } from '../../db';
import { boolVariation } from '../featureFlags';
import { listen } from '../pgListener';
import type { FeedClient } from '../spaces/spaceFileFeed';
import { prismaSpaceStore } from '../spaces/spaceStorePrisma';
import { failRoot, traceSweep } from '../tracing/spans';
import type { NotificationSettings } from '../../routes/notifications';
import { commentNotifier, type WrittenComment } from './commentNotifier';
import { inboxItems, type InboxComment, type InboxItemView } from './inboxView';
import { NOTIFICATION_CHANNEL, notificationFeed, notificationPayload, parseNotificationPayload } from './notificationFeed';
import { prismaNotificationStore, type NotificationRow } from './notificationStore';

export const notificationStore = prismaNotificationStore(prisma);

const FLAG_USER = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

/** comment-notifications-enabled for the person; off when it can't be read. */
export async function commentNotificationsEnabledFor(userId: string): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: FLAG_USER });
    return !!user && await boolVariation('comment-notifications-enabled', user, false);
  } catch {
    return false;
  }
}

/** The flag on for them, and at least one of their comment switches: with all three off, nothing is written. */
async function wantsCommentNotifications(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { ...FLAG_USER, suspendedAt: true, commentNotifyInbox: true, commentNotifyBrowser: true, commentNotifySlack: true },
  });
  if (!user || user.suspendedAt) return false;
  if (!user.commentNotifyInbox && !user.commentNotifyBrowser && !user.commentNotifySlack) return false;
  return boolVariation('comment-notifications-enabled', user, false);
}

/** Tells every process to send the person a live frame; a failure costs only the live update. */
export function publishNotification(userId: string): void {
  prisma.$executeRaw`SELECT pg_notify(${NOTIFICATION_CHANNEL}, ${notificationPayload(userId)})`
    .catch(err => console.warn(`[NOTIFICATIONS] notify failed: ${(err as Error).message}`));
}

const notifier = commentNotifier({
  store: notificationStore,
  threadWriters: async threadId => (await prisma.pageComment.findMany({
    where: { OR: [{ id: threadId }, { threadId }] }, select: { authorUserId: true }, distinct: ['authorUserId'],
  })).map(r => r.authorUserId),
  members: async spaceId => {
    const space = await prisma.space.findUnique({ where: { id: spaceId }, select: { deletedAt: true } });
    if (!space || space.deletedAt) return null;
    return prismaSpaceStore.memberRoles(spaceId);
  },
  wants: wantsCommentNotifications,
  publish: publishNotification,
});

/** A new thread or a reply was stored and recorded: the inbox rows it makes, in the background. Never throws. */
export function notifyCommentWrite(c: WrittenComment): void {
  notifier(c).catch(err => console.warn(`[NOTIFICATIONS] comment ${c.id} failed: ${(err as Error).message}`));
}

/** The rows as the inbox shows them: each one's thread and newest comment, read now, and the names. */
export async function inboxView(userId: string, rows: NotificationRow[]): Promise<InboxItemView[]> {
  const ids = [...new Set(rows.flatMap(r => [r.threadId, r.latestCommentId].filter((id): id is string => !!id)))];
  const spaceIds = [...new Set(rows.map(r => r.spaceId).filter((id): id is string => !!id))];
  const [comments, spaces] = await Promise.all([
    ids.length ? prisma.pageComment.findMany({
      where: { id: { in: ids } },
      select: { id: true, path: true, anchor: true, body: true, authorUserId: true, actorInstanceId: true, resolvedAt: true },
    }) : [],
    spaceIds.length ? prisma.space.findMany({ where: { id: { in: spaceIds } }, select: { id: true, name: true } }) : [],
  ]);
  const byId = new Map<string, InboxComment>(comments.map(c => [c.id, c]));
  const personIds = [...new Set([...rows.flatMap(r => r.actors.map(a => a.userId)), ...comments.map(c => c.authorUserId)])];
  const boxIds = [...new Set([...rows.flatMap(r => r.actors.map(a => a.instanceId)), ...comments.map(c => c.actorInstanceId)].filter((id): id is string => !!id))];
  const [people, boxes] = await Promise.all([
    personIds.length ? prisma.user.findMany({ where: { id: { in: personIds } }, select: { id: true, displayName: true, googleEmail: true } }) : [],
    boxIds.length ? prisma.instance.findMany({ where: { id: { in: boxIds } }, select: { id: true, name: true } }) : [],
  ]);
  const names = new Map(people.map(p => [p.id, p.displayName || p.googleEmail]));
  const boxNames = new Map(boxes.map(b => [b.id, b.name]));
  return inboxItems(rows, {
    viewer: userId,
    comments: byId,
    spaceNames: new Map(spaces.map(s => [s.id, s.name])),
    person: id => names.get(id) ?? 'A former member',
    box: id => boxNames.get(id) ?? null,
  });
}

export async function notificationSettings(userId: string): Promise<NotificationSettings> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { commentNotifyInbox: true } });
  return { inbox: u?.commentNotifyInbox ?? true };
}

export async function saveNotificationSettings(userId: string, s: Partial<NotificationSettings>): Promise<NotificationSettings> {
  const u = await prisma.user.update({
    where: { id: userId },
    data: { ...(s.inbox !== undefined ? { commentNotifyInbox: s.inbox } : {}) },
    select: { commentNotifyInbox: true },
  });
  return { inbox: u.commentNotifyInbox };
}

/** The space, by id or name, when the person can read it: a member, the space not deleted. */
export async function readableSpaceFor(userId: string, idOrName: string): Promise<string | null> {
  const space = await prismaSpaceStore.findSpace(idOrName);
  if (!space || space.deletedAt) return null;
  return (await prismaSpaceStore.memberRoles(space.id)).has(userId) ? space.id : null;
}

export async function pageThreadIds(spaceId: string, path: string): Promise<string[]> {
  return (await prisma.pageComment.findMany({ where: { spaceId, path, threadId: null }, select: { id: true } })).map(r => r.id);
}

/** Hears NOTIFICATION_CHANNEL in this process and sends each person's sockets the frame. Returns the stop. */
export function startNotificationFeed(clients: () => Iterable<FeedClient>): () => void {
  const feed = notificationFeed(clients);
  let first = true;
  return listen(NOTIFICATION_CHANNEL, {
    onPayload: payload => {
      const userId = parseNotificationPayload(payload);
      if (userId) feed.deliver(userId);
    },
    onListening: () => {
      if (first) { first = false; return; }
      feed.resync();
    },
    missed: 'inbox changes meanwhile reach open tabs only at the resync',
  });
}

/** The cleanup's period: daily, and once soon after this process starts leading. */
export const NOTIFICATION_SWEEP_MS = 24 * 3600_000;
const FIRST_SWEEP_MS = 10 * 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let firstTimer: ReturnType<typeof setTimeout> | null = null;

export function startNotificationSweep(intervalMs = NOTIFICATION_SWEEP_MS): void {
  if (timer) return;
  const tick = traceSweep('notifications', () => notificationStore.cleanup(new Date())
    .then(r => {
      const n = r.readExpired + r.unreadExpired + r.overCap + r.unreadable;
      if (n) console.log(`[NOTIFICATIONS] cleanup removed ${n} row(s): ${JSON.stringify(r)}`);
    })
    .catch(err => { failRoot(err); console.error('[NOTIFICATIONS] cleanup failed:', err); }));
  timer = setInterval(tick, intervalMs);
  timer.unref();
  firstTimer = setTimeout(tick, Math.min(FIRST_SWEEP_MS, intervalMs));
  firstTimer.unref();
}

export function stopNotificationSweep(): void {
  if (timer) clearInterval(timer);
  if (firstTimer) clearTimeout(firstTimer);
  timer = null;
  firstTimer = null;
}
