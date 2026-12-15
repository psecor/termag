/**
 * The orchestrator's system write (systemWriter.ts) against a real Postgres:
 * the `file.put` row it records, the NOTIFY it sends on SPACE_FILE_CHANNEL,
 * that NOTIFY reaching an open view through the LISTEN feed
 * (spacesRuntime.ts startSpaceFileFeed, as index.ts runs it), and the 412 on a
 * stale ETag. S3 is spacesTestkit's MemorySpaceObjects.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import { SPACE_FILE_CHANNEL } from './spaceFileBus';
import { SpaceOpError } from './spaceFileOps';
import { objectKey } from './spacePaths';
import { MemorySpaceObjects } from './spacesTestkit';
import { SYSTEM_ACTOR, systemSpaceWriter, type WriteSpaceFileAsSystem } from './systemWriter';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_syswrite_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_syswrite_${process.pid}$1`); });

const PATH = '.termag/processes/demo/dashboard.ui.json';

/** Resolves with the first value `pred` accepts among those `push`ed, or rejects after `ms`. */
function waiter<T>() {
  const seen: T[] = [];
  let wake: (() => void) | null = null;
  return {
    seen,
    push(v: T) { seen.push(v); wake?.(); },
    async until(pred: (v: T) => boolean, ms = 5000): Promise<T> {
      const deadline = Date.now() + ms;
      for (;;) {
        const hit = seen.find(pred);
        if (hit !== undefined) return hit;
        if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(seen)}`);
        await new Promise<void>(r => { wake = r; setTimeout(r, 50); });
      }
    },
  };
}

describe.skipIf(!adminUrl)('system space writes against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let runtime: typeof import('./spacesRuntime');
  let objects: MemorySpaceObjects;
  let write: WriteSpaceFileAsSystem;
  let listener: Client;
  let stopFeed: (() => void) | null = null;
  const notifies = waiter<string>();
  const frames = waiter<{ userId: string; frame: Record<string, unknown> }>();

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
    runtime = await import('./spacesRuntime');
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.user.create({ data: { id: 'u2', googleId: 'g-u2', googleEmail: 'u2@example.com', unixUsername: 'u2', displayName: 'u2' } });
    await prisma.space.create({ data: { id: 's1', name: 'procs', createdById: 'u1', members: { create: { userId: 'u1', role: 'owner', addedById: 'u1' } } } });

    // A raw LISTEN, to see the NOTIFY's payload as Postgres carries it.
    listener = new Client({ connectionString: dbUrl });
    await listener.connect();
    listener.on('notification', n => { if (n.channel === SPACE_FILE_CHANNEL && n.payload) notifies.push(n.payload); });
    await listener.query(`LISTEN ${SPACE_FILE_CHANNEL}`);

    // The orchestrator's own feed, over open status sockets of a member (u1) and a non-member (u2).
    stopFeed = runtime.startSpaceFileFeed(() => ['u1', 'u2'].map(userId => ({ userId, send: (f: string) => frames.push({ userId, frame: JSON.parse(f) }) })));
    await new Promise(r => setTimeout(r, 500));

    objects = new MemorySpaceObjects();
    write = systemSpaceWriter({ store: runtime.spaceStore, objects: async () => objects, onFileChange: runtime.notifySpaceFileChange });
  }, 120_000);

  afterAll(async () => {
    stopFeed?.();
    await listener?.end().catch(() => {});
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('records file.put by system, NOTIFYs it, and the feed sends it to the open view of a member only', async () => {
    const out = await write('s1', PATH, Buffer.from('{"type":"Card"}'), { note: 'dashboard refresh', contentType: 'application/json' });
    const etag = objects.etagOf(objectKey('s1', PATH));
    expect(out.etag).toBe(etag);

    const rows = await prisma.spaceEvent.findMany({ where: { spaceId: 's1', path: PATH } });
    expect(rows).toEqual([expect.objectContaining({
      actorUserId: SYSTEM_ACTOR, actorInstanceId: null, action: 'file.put', bytes: 15n, versionId: 'v1', note: 'dashboard refresh', surface: null,
    })]);

    const payload = await notifies.until(p => p.includes(PATH));
    expect(JSON.parse(payload)).toEqual({ s: 's1', k: 'put', p: PATH, e: etag });

    const frame = await frames.until(f => f.frame.path === PATH);
    expect(frame).toEqual({ userId: 'u1', frame: { type: 'space-file', space: 'procs', kind: 'put', path: PATH, etag } });
    await new Promise(r => setTimeout(r, 200));
    expect(frames.seen.filter(f => f.userId === 'u2')).toEqual([]);

    const space = await prisma.space.findUniqueOrThrow({ where: { id: 's1' } });
    expect(space.usedBytes).toBe(15n);
    console.log(`[transcript] space_events row: ${JSON.stringify(rows[0], (_k, v) => (typeof v === 'bigint' ? Number(v) : v))}`);
    console.log(`[transcript] NOTIFY ${SPACE_FILE_CHANNEL}: ${payload}`);
    console.log(`[transcript] status-socket frame to ${frame.userId}: ${JSON.stringify(frame.frame)}`);
  });

  it('writes over the ETag it was given, and refuses a stale one with 412 changed, recording and sending nothing', async () => {
    const first = (await prisma.spaceEvent.count({ where: { spaceId: 's1', action: 'file.put' } }));
    const stale = objects.etagOf(objectKey('s1', PATH))!;
    const next = await write('s1', PATH, Buffer.from('{"type":"Card","v":2}'), { condition: { ifMatch: stale } });
    await notifies.until(p => JSON.parse(p).e === next.etag);
    const before = notifies.seen.length;

    let err: unknown;
    try { await write('s1', PATH, Buffer.from('{"v":3}'), { condition: { ifMatch: stale } }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SpaceOpError);
    const refusal = err as SpaceOpError;
    expect([refusal.status, refusal.code]).toEqual([412, 'changed']);
    expect(refusal.extra).toMatchObject({ path: PATH, yours: stale, now: next.etag, by: 'termag (system)' });
    console.log(`[transcript] stale write: ${refusal.status} ${refusal.message}`);

    expect(await prisma.spaceEvent.count({ where: { spaceId: 's1', action: 'file.put' } })).toBe(first + 1);
    await new Promise(r => setTimeout(r, 300));
    expect(notifies.seen.length).toBe(before);
    expect(objects.bodies.get(objectKey('s1', PATH))?.toString()).toBe('{"type":"Card","v":2}');
  });
});
