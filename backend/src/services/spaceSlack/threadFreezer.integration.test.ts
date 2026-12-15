/**
 * The Prisma ThreadFreezer (threadFreezer.ts) against a real Postgres: at link
 * every thread in the channel freezes, at unlink only its `space` threads, a
 * frozen thread keeps its first frozenAt, other channels are untouched, and
 * this process's in-memory bindings follow. Through link()/unlink() too, wired
 * as spaceSlackLinkDeps() wires it.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_space_freeze_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_space_freeze_${process.pid}$1`); });
vi.mock('../../slack/app', () => ({ getSlackApp: () => null }));

const backendDir = join(__dirname, '../../..');

describe.skipIf(!adminUrl)('prismaThreadFreezer against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let freezer: typeof import('./threadFreezer').prismaThreadFreezer;
  let claims: typeof import('../../slack/session/claims');

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    // Far from UTC, so a timestamp the database's own clock wrote (not Prisma's) would show up hours off.
    await admin.query(`ALTER DATABASE ${dbName} SET timezone TO 'Pacific/Kiritimati'`);
    await admin.end();
    const push = spawnSync(join(backendDir, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'], { cwd: backendDir, env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../../db'));
    ({ prismaThreadFreezer: freezer } = await import('./threadFreezer'));
    claims = await import('../../slack/session/claims');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const thread = (channelId: string, threadTs: string, scope: string, frozenAt: Date | null = null) =>
    prisma.slackAgentThread.create({ data: { channelId, threadTs, scope, frozenAt, ownerSlackId: 'U1' } });
  const frozen = async (channelId: string) => Object.fromEntries(
    (await prisma.slackAgentThread.findMany({ where: { channelId } })).map(t => [t.threadTs, t.frozenAt?.toISOString() ?? null]));

  beforeEach(async () => {
    claims.resetAgentThreadsForTests();
    await prisma.slackAgentThread.deleteMany({});
  });

  it('at link freezes every thread in the channel, personal ones and an earlier link\'s leftover space ones, and keeps an earlier freeze', async () => {
    const earlier = new Date('2026-01-01T00:00:00Z');
    const at = new Date('2026-11-06T10:00:00Z');
    await thread('C1', '1.1', 'personal');
    await thread('C1', '1.2', 'space');
    await thread('C1', '1.3', 'personal', earlier);
    await thread('C2', '2.1', 'personal');
    expect(await freezer.freezeAtLink('C1', 'payments', at)).toBe(2);
    // 1.2: a space thread an earlier unlink's failed freeze left unfrozen; a new claim freezes it.
    expect(await frozen('C1')).toEqual({ '1.1': at.toISOString(), '1.2': at.toISOString(), '1.3': earlier.toISOString() });
    expect(await frozen('C2')).toEqual({ '2.1': null });
    // This process's bindings follow, so a loaded thread sees the freeze at once.
    expect(claims.threadBindingOf(claims.threadKey('C1', '1.1')).frozenAt).toEqual(at);
    expect(claims.threadBindingOf(claims.threadKey('C2', '2.1')).frozenAt).toBeNull();
  });

  it('keeps an unloaded thread\'s space binding: it is built from the row, not written back as personal', async () => {
    const at = new Date('2026-11-06T12:00:00Z');
    await prisma.slackAgentThread.create({ data: { channelId: 'C3', threadTs: '3.1', scope: 'space', spaceId: 'sp-1', routeSeq: 2, ownerSlackId: 'U1' } });
    expect(await freezer.freezeAtUnlink('C3', 'payments', at)).toBe(1);
    expect(claims.threadBindingOf(claims.threadKey('C3', '3.1'))).toEqual({ scope: 'space', spaceId: 'sp-1', routeSeq: 2, frozenAt: at });
    expect(await prisma.slackAgentThread.findUnique({ where: { channelId_threadTs: { channelId: 'C3', threadTs: '3.1' } } }))
      .toMatchObject({ scope: 'space', spaceId: 'sp-1', routeSeq: 2, frozenAt: at });
  });

  it('a same-space repeat (the no-op retrying a failed freeze) leaves the live link\'s space threads alone', async () => {
    const at = new Date('2026-11-06T13:00:00Z');
    await thread('C4', '4.1', 'personal');
    await thread('C4', '4.2', 'space');
    expect(await freezer.freezeAtLink('C4', 'payments', at, { repeat: true })).toBe(1);
    expect(await frozen('C4')).toEqual({ '4.1': at.toISOString(), '4.2': null });
  });

  it('at unlink freezes only the channel\'s space threads, and counts them first for the preview', async () => {
    const at = new Date('2026-11-06T11:00:00Z');
    await thread('C1', '1.1', 'space');
    await thread('C1', '1.2', 'space');
    await thread('C1', '1.3', 'personal');
    await thread('C1', '1.4', 'router');
    expect(await freezer.spaceThreadCount('C1')).toBe(2);
    expect(await freezer.freezeAtUnlink('C1', 'payments', at)).toBe(2);
    expect(await frozen('C1')).toEqual({ '1.1': at.toISOString(), '1.2': at.toISOString(), '1.3': null, '1.4': null });
    expect(await freezer.spaceThreadCount('C1')).toBe(0);
  });

  it('lists the unlinked channels that still have unfrozen space threads, for the reconcile to freeze again', async () => {
    await prisma.user.create({ data: { id: 'uf1', googleId: 'g-uf1', googleEmail: 'uf1@example.com', unixUsername: 'uf1', displayName: 'uf1' } });
    await prisma.space.create({ data: { id: 'sf1', name: 'freeze-ledger', createdById: 'uf1' } });
    await prisma.spaceSlack.create({
      data: {
        id: 'ssf1', spaceId: 'sf1', enabledById: 'uf1', runnerUserId: 'uf1',
        channels: { create: [
          { channelId: 'CU1', teamId: 'T1', name: 'gone', linkedById: 'uf1', linkedVia: 'web', unlinkedAt: new Date() },
          { channelId: 'CU2', teamId: 'T1', name: 'gone-frozen', linkedById: 'uf1', linkedVia: 'web', unlinkedAt: new Date() },
          { channelId: 'CL1', teamId: 'T1', name: 'live', linkedById: 'uf1', linkedVia: 'web' },
        ] },
      },
    });
    await thread('CU1', '1.1', 'space');
    await thread('CU1', '1.2', 'personal');
    // Last active long ago: the retry's freeze must count as activity, or agentStore's prune would drop it.
    const stale = new Date('2026-01-01T00:00:00Z');
    await prisma.slackAgentThread.update({ where: { channelId_threadTs: { channelId: 'CU1', threadTs: '1.1' } }, data: { updatedAt: stale } });
    await thread('CU2', '2.1', 'space', new Date('2026-01-01T00:00:00Z'));
    await thread('CL1', '3.1', 'space'); // the live link's own
    expect(await freezer.unfrozenUnlinkedChannels!()).toEqual(['CU1']);
    const at = new Date('2026-11-21T09:00:00Z');
    expect(await freezer.refreezeUnlinked!('CU1', at)).toBe(1);
    expect(await frozen('CU1')).toEqual({ '1.1': at.toISOString(), '1.2': null });
    const touched = await prisma.slackAgentThread.findUnique({ where: { channelId_threadTs: { channelId: 'CU1', threadTs: '1.1' } } });
    // Prisma's @updatedAt, in UTC whatever the session's timezone: within a minute of now.
    expect(Math.abs(touched!.updatedAt.getTime() - Date.now())).toBeLessThan(60_000);
    expect(claims.threadBindingOf(claims.threadKey('CU1', '1.1')).frozenAt).toEqual(at);
    expect(await freezer.unfrozenUnlinkedChannels!()).toEqual([]);
    // A live link's channel is never frozen by the retry.
    expect(await freezer.refreezeUnlinked!('CL1', at)).toBe(0);
    expect(await frozen('CL1')).toEqual({ '3.1': null });
  });

  /** An unlinked channel with one unfrozen space thread, for the lock tests. */
  const unlinkedChannel = async (id: string) => {
    await prisma.user.create({ data: { id: `u-${id}`, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: `u${id.toLowerCase()}`, displayName: id } });
    await prisma.space.create({ data: { id: `s-${id}`, name: `space-${id.toLowerCase()}`, createdById: `u-${id}` } });
    await prisma.spaceSlack.create({
      data: { id: `ss-${id}`, spaceId: `s-${id}`, enabledById: `u-${id}`, runnerUserId: `u-${id}`,
        channels: { create: { channelId: id, teamId: 'T1', name: id.toLowerCase(), linkedById: `u-${id}`, linkedVia: 'web', unlinkedAt: new Date() } } },
    });
    await thread(id, '9.1', 'space');
  };
  /**
   * Runs `body` while a second connection holds a row lock (`sql`, in an open
   * transaction). `commit` ends it; whatever happens in `body`, the transaction
   * is rolled back if still open and the connection closed, so a failed
   * assertion can't leave a lock or a connection behind.
   */
  const withLockHeld = async (sql: string, params: unknown[], body: (held: { pid: number; commit: () => Promise<void> }) => Promise<void>) => {
    const other = new Client({ connectionString: dbUrl });
    await other.connect();
    let open = false;
    try {
      const { rows } = await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await other.query('BEGIN');
      open = true;
      await other.query(sql, params);
      await body({ pid: rows[0].pid, commit: async () => { await other.query('COMMIT'); open = false; } });
    } finally {
      if (open) await other.query('ROLLBACK').catch(() => {});
      await other.end();
    }
  };
  /**
   * Waits until some backend is blocked on a lock `holderPid` holds (pg_stat_activity, pg_blocking_pids): proof the
   * retry is waiting on it. A retry that fails before it gets there throws its own error here, not a timeout.
   */
  const blockedOn = async (holderPid: number, retry: Promise<unknown>, timeoutMs = 2_000) => {
    let failure: { error: unknown } | undefined;
    retry.catch(error => { failure = { error }; });
    const watcher = new Client({ connectionString: dbUrl });
    await watcher.connect();
    try {
      for (const start = Date.now(); Date.now() - start < timeoutMs; await new Promise(r => setTimeout(r, 25))) {
        if (failure) throw failure.error;
        const { rows } = await watcher.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`, [holderPid]);
        if (rows.length) return true;
      }
      return false;
    } finally {
      await watcher.end();
    }
  };

  it('a relink in flight holds the retry, which then sees the channel linked and freezes nothing', async () => {
    await unlinkedChannel('CR1');
    let retry: Promise<number> | undefined;
    // The retry is awaited only after withLockHeld has released the lock (committed, or rolled back on a failure).
    await withLockHeld(`UPDATE space_channels SET "unlinkedAt" = NULL WHERE "channelId" = $1`, ['CR1'], async relink => {
      retry = freezer.refreezeUnlinked!('CR1', new Date());
      retry.catch(() => {});
      expect(await blockedOn(relink.pid, retry)).toBe(true); // waiting on the link row's lock
      await relink.commit();
    });
    expect(await retry).toBe(0);
    expect(await frozen('CR1')).toEqual({ '9.1': null });
  });

  it('a freeze another writer commits first keeps its time, in the row and in the bindings', async () => {
    await unlinkedChannel('CR2');
    const first = new Date('2026-11-21T09:00:00Z');
    let retry: Promise<number> | undefined;
    await withLockHeld(`UPDATE slack_agent_threads SET "frozenAt" = $1 WHERE "channelId" = $2`, [first, 'CR2'], async unlinkFreeze => {
      retry = freezer.refreezeUnlinked!('CR2', new Date('2026-11-21T09:01:00Z'));
      retry.catch(() => {});
      expect(await blockedOn(unlinkFreeze.pid, retry)).toBe(true); // waiting on the thread row's lock
      await unlinkFreeze.commit();
    });
    expect(await retry).toBe(0);
    expect(await frozen('CR2')).toEqual({ '9.1': first.toISOString() });
    // Not rewritten with the retry's later time.
    expect(claims.threadBindingOf(claims.threadKey('CR2', '9.1')).frozenAt).toBeNull();
  });

  it('is what spaceSlackLinkDeps() wires into link() and unlink()', async () => {
    const { spaceSlackLinkDeps } = await import('./runtime');
    expect(spaceSlackLinkDeps().freezer).toBe(freezer);
  });
});
