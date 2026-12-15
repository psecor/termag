/**
 * The inbox store against a real Postgres: the comment upsert's ON CONFLICT (counts, actors merged in SQL, a read
 * row going unread), the list's access join, mark-read, the cleanup, and the cascades.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it. Each run creates and
 * drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_notifications_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_notifications_${process.pid}$1`); });

const at = (m: number) => new Date(Date.parse('2026-12-11T12:00:00Z') + m * 60_000);

describe.skipIf(!adminUrl)('the inbox store against Postgres', () => {
  let store: import('./notificationStore').NotificationStore;
  let prisma: typeof import('../../db').prisma;
  let spaceId: string;
  let threadId: string;
  let replyId: string;

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../../db'));
    store = (await import('./notificationStore')).prismaNotificationStore(prisma);
    for (const u of ['jo', 'maya', 'sam']) {
      await prisma.user.create({ data: { id: u, googleId: `g-${u}`, googleEmail: `${u}@example.com`, unixUsername: u, displayName: u } });
    }
    spaceId = (await prisma.space.create({ data: { name: 'plans', createdById: 'jo' } })).id;
    await prisma.spaceMember.createMany({ data: [
      { spaceId, userId: 'jo', role: 'owner', addedById: 'jo' },
      { spaceId, userId: 'maya', role: 'editor', addedById: 'jo' },
    ] });
    threadId = (await prisma.pageComment.create({ data: { spaceId, path: 'plan.html', body: 'EU first?', authorUserId: 'jo' } })).id;
    replyId = (await prisma.pageComment.create({ data: { spaceId, path: 'plan.html', threadId, body: 'Agreed', authorUserId: 'maya' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    if (!adminUrl) return;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const up = (userId: string, actor: { userId: string; instanceId?: string }, m: number, reason: 'reply' | 'new-thread' = 'reply', commentId = replyId) =>
    store.upsertComment({ userId, spaceId, threadId, commentId, reason, actor, at: at(m) });

  it('counts a burst on one row, merges its actors newest first, and keeps its first reason', async () => {
    await up('jo', { userId: 'sam' }, 0, 'new-thread', threadId);
    await up('jo', { userId: 'maya' }, 1);
    await up('jo', { userId: 'jo', instanceId: 'box1' }, 2);
    await up('jo', { userId: 'maya' }, 3);
    await up('jo', { userId: 'olive' }, 4);
    const [row] = await store.list('jo', 50);
    expect(row).toMatchObject({ unreadCount: 5, reason: 'new-thread', latestCommentId: replyId, readAt: null, groupKey: `comment-thread:${threadId}` });
    expect(row.actors).toEqual([{ userId: 'olive' }, { userId: 'maya' }, { userId: 'jo', instanceId: 'box1' }]);
    expect(row.lastEventAt.toISOString()).toBe(at(4).toISOString());
    expect(await store.unreadCount('jo')).toBe(1);
  });

  it('counts two comments racing on one row', async () => {
    await Promise.all([up('maya', { userId: 'sam' }, 10), up('maya', { userId: 'jo' }, 10)]);
    const [row] = await store.list('maya', 50);
    expect(row.unreadCount).toBe(2);
    expect(row.actors).toHaveLength(2);
  });

  it('marks read, then goes unread again with a fresh count, actor, reason and Slack copy', async () => {
    const [row] = await store.list('jo', 50);
    await prisma.notification.update({ where: { id: row.id }, data: { slackSentAt: at(5) } });
    expect(await store.markRead('jo', row.id, at(6))).toBe(true);
    expect(await store.markRead('maya', row.id, at(6))).toBe(false);
    expect(await store.unreadCount('jo')).toBe(0);
    await up('jo', { userId: 'maya' }, 7);
    const back = await prisma.notification.findUniqueOrThrow({ where: { id: row.id } });
    expect(back).toMatchObject({ unreadCount: 1, reason: 'reply', readAt: null, slackSentAt: null, actors: [{ userId: 'maya' }] });
  });

  it("marks a page's threads, or all, read", async () => {
    expect(await store.markAllRead('jo', at(8), ['other'])).toBe(0);
    expect(await store.markAllRead('jo', at(8), [])).toBe(0);
    expect(await store.markAllRead('jo', at(8), [threadId])).toBe(1);
    await up('jo', { userId: 'maya' }, 9);
    expect(await store.markAllRead('jo', at(9))).toBe(1);
  });

  it("hides the rows of a space they've left, and the cleanup removes them", async () => {
    await up('sam', { userId: 'maya' }, 11);
    expect(await store.list('sam', 50)).toEqual([]);
    expect(await store.unreadCount('sam')).toBe(0);
    const r = await store.cleanup(at(12));
    expect(r.unreadable).toBe(1);
    expect(await prisma.notification.count({ where: { userId: 'sam' } })).toBe(0);
  });

  it('cleans up old read and unread rows, and caps each person', async () => {
    const day = 86_400_000;
    const now = new Date(at(0).getTime() + 100 * day);
    const r = await store.cleanup(now);
    // jo's row was read at(9): older than 30 days at now. maya's is unread since at(10): older than 90.
    expect(r).toMatchObject({ readExpired: 1, unreadExpired: 1 });
    const extra = Array.from({ length: 203 }, (_, i) => ({
      userId: 'jo', kind: 'comment', groupKey: `x:${i}`, reason: 'reply', spaceId, actors: [], unreadCount: 1, lastEventAt: new Date(now.getTime() + i),
    }));
    await prisma.notification.createMany({ data: extra });
    expect((await store.cleanup(now)).overCap).toBe(3);
    const oldest = await prisma.notification.findFirst({ where: { userId: 'jo' }, orderBy: { lastEventAt: 'asc' } });
    expect(oldest?.groupKey).toBe('x:3');
  });

  it('goes with its thread, and sets the newest comment null when that comment goes', async () => {
    await prisma.notification.deleteMany({});
    await up('jo', { userId: 'maya' }, 20);
    await prisma.pageComment.delete({ where: { id: replyId } });
    expect((await prisma.notification.findFirstOrThrow({ where: { userId: 'jo' } })).latestCommentId).toBeNull();
    await prisma.pageComment.delete({ where: { id: threadId } });
    expect(await prisma.notification.count({ where: { userId: 'jo' } })).toBe(0);
  });
});
