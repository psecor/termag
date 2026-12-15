/**
 * A session's last activity against a real Postgres (Workstream.lastActivityAt): the raw update writes the
 * one session's time, holds the minute in its own condition (a second orchestrator, or a restart, writes no sooner),
 * and leaves the row's updatedAt and lastActiveAt as they were.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it. Each run creates and
 * drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_activity_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_activity_${process.pid}$1`); });

const T0 = new Date('2026-11-18T15:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

describe.skipIf(!adminUrl)('session activity against Postgres', () => {
  let prisma: typeof import('../db').prisma;
  let activity: typeof import('./sessionActivity');

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../db'));
    activity = await import('./sessionActivity');
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.project.create({ data: { id: 'p1', name: 'api', userId: 'u1' } });
    await prisma.workstream.createMany({ data: [
      { projectId: 'p1', name: 'main', branch: 'main', lastActiveAt: at(-86_400_000), updatedAt: at(-86_400_000) },
      { projectId: 'p1', name: 'side', branch: 'side' },
    ] });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const row = (name: string) => prisma.workstream.findUniqueOrThrow({ where: { projectId_name: { projectId: 'p1', name } } });

  it("writes the session's time, and only that session's; updatedAt and lastActiveAt stay", async () => {
    const before = await row('main');
    expect(before.lastActivityAt).toBeNull();
    expect(await activity.noteWorkstreamActivity('p1', 'main', T0)).toBe(true);
    const after = await row('main');
    expect(after.lastActivityAt?.toISOString()).toBe(T0.toISOString());
    expect(after.updatedAt.toISOString()).toBe(before.updatedAt.toISOString());
    expect(after.lastActiveAt.toISOString()).toBe(before.lastActiveAt.toISOString());
    expect((await row('side')).lastActivityAt).toBeNull();
  });

  it('holds the minute in the update itself: a write from a fresh process within it changes nothing', async () => {
    // A second orchestrator (or this one restarted) has no memory of the first write.
    activity.resetSessionActivityForTests();
    expect(await activity.noteWorkstreamActivity('p1', 'main', at(30_000))).toBe(false);
    expect((await row('main')).lastActivityAt?.toISOString()).toBe(T0.toISOString());
    // A minute on to the millisecond is a minute: the update agrees with the map's count.
    activity.resetSessionActivityForTests();
    expect(await activity.noteWorkstreamActivity('p1', 'main', at(activity.ACTIVITY_THROTTLE_MS))).toBe(true);
    expect((await row('main')).lastActivityAt?.toISOString()).toBe(at(activity.ACTIVITY_THROTTLE_MS).toISOString());
  });

  it('a session that is not there is no write', async () => {
    expect(await activity.noteWorkstreamActivity('p1', 'gone', T0)).toBe(false);
  });
});
