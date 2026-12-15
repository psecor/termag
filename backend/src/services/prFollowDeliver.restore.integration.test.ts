/**
 * claimFollows and restoreFollows against a real Postgres. A claim is all or nothing: a write that fails rolls back
 * the claims before it (Devin, #2041). An update that didn't go goes back on its follow, checked against the PR as
 * it is now, under a row lock, and never over changes a read recorded after the claim (Bugbot, #2041). The claim leaves `pending` SQL NULL, which only a real database
 * tells apart from JSON null, and a read can leave quiet changes with no `pendingSince`.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it. Each run creates and
 * drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import { Prisma } from '@prisma/client';
import type { FollowRow } from './prFollowWatch';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_followrestore_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_followrestore_${process.pid}$1`); });

describe.skipIf(!adminUrl)('claimFollows and restoreFollows, against Postgres', () => {
  let prisma: typeof import('../db').prisma;
  let restoreFollows: typeof import('./prFollowDeliver').restoreFollows;
  let claimFollows: typeof import('./prFollowDeliver').claimFollows;
  let wsId = '';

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
    ({ restoreFollows, claimFollows } = await import('./prFollowDeliver'));
    // A row whose update always fails (PR #9999), to show a claim's earlier writes roll back with it.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION fail_9999() RETURNS trigger AS $$ BEGIN IF NEW.number = 9999 THEN RAISE EXCEPTION 'write failed'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe('CREATE TRIGGER fail_9999 BEFORE UPDATE ON pr_follows FOR EACH ROW EXECUTE FUNCTION fail_9999()');
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    const p = await prisma.project.create({ data: { userId: 'u1', name: 'termag' } });
    wsId = (await prisma.workstream.create({ data: { projectId: p.id, name: 'main', branch: 'main' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => { await prisma.prFollow.deleteMany({}); });

  const since = new Date('2026-11-18T20:00:00Z');
  const at = new Date('2026-11-18T20:10:00Z');
  const sent = { changes: [{ kind: 'conflict' as const }], dropped: 0 };
  /** The row as the tick read it, before its claim. */
  const tickRow = (id: string): FollowRow => ({
    id, userId: 'u1', workstreamId: wsId, repo: 'example-org/termag', number: 2041, instruction: 'act',
    snapshot: null, pending: sent, pendingSince: since, deliveredAt: null,
  });
  /** A follow as its claim left it, or with `pending` written over it since. */
  const follow = async (o: { number?: number; pending?: unknown; pendingSince?: Date | null; endedAt?: Date } = {}) => (await prisma.prFollow.create({
    data: {
      userId: 'u1', workstreamId: wsId, repo: 'example-org/termag', number: o.number ?? 2041, instruction: 'act', source: 'manual',
      snapshot: { v: 1, state: 'OPEN', updatedAt: null, head: 'bbb', mergeable: 'CONFLICTING', reviewDecision: 'APPROVED', rollup: null, failed: [], seenAt: null },
      pending: o.pending === undefined ? Prisma.DbNull : (o.pending as Prisma.InputJsonValue), pendingSince: o.pendingSince ?? null,
      deliveredAt: at, ...(o.endedAt ? { endedAt: o.endedAt, endReason: 'unfollowed' } : {}),
    },
  })).id;
  const read = (id: string) => prisma.prFollow.findUniqueOrThrow({ where: { id }, select: { pending: true, pendingSince: true, deliveredAt: true } });

  it('puts an update back as it was on a follow still as its claim left it', async () => {
    const id = await follow();
    await restoreFollows([tickRow(id)], at, false);
    expect(await read(id)).toEqual({ pending: sent, pendingSince: since, deliveredAt: null });
  });

  it('keeps the gap when asked (a refused update), from the claim', async () => {
    const id = await follow();
    await restoreFollows([tickRow(id)], at, true);
    expect((await read(id)).deliveredAt).toEqual(at);
  });

  it('never writes over changes a read recorded since the claim, quiet ones with no pendingSince included', async () => {
    const quiet = await follow({ pending: { changes: [{ kind: 'checks-passed', head: 'bbb' }], dropped: 0 } });
    const loud = await follow({ number: 2043, pending: { changes: [{ kind: 'approved' }], dropped: 2 }, pendingSince: new Date('2026-11-18T20:08:00Z') });
    await restoreFollows([tickRow(quiet), tickRow(loud)], at, false);
    const q = await read(quiet);
    expect((q.pending as { changes: { kind: string }[] }).changes.map(c => c.kind).sort()).toEqual(['checks-passed', 'conflict']);
    expect(q.pendingSince).toEqual(since);
    const l = await read(loud);
    expect((l.pending as { changes: { kind: string }[] }).changes.map(c => c.kind).sort()).toEqual(['approved', 'conflict']);
    expect((l.pending as { dropped: number }).dropped).toBe(2);
    // The earlier of the two: the update's own changes waited longest.
    expect(l.pendingSince).toEqual(since);
  });

  it('claims every live follow, and says which: an ended one is not claimed', async () => {
    const a = await follow({ pending: sent, pendingSince: since });
    const ended = await follow({ number: 2043, pending: sent, pendingSince: since, endedAt: at });
    expect(await claimFollows([a, ended], at)).toEqual([a]);
    expect(await read(a)).toEqual({ pending: null, pendingSince: null, deliveredAt: at });
  });

  it('rolls back the whole claim when one write fails: nothing is cleared without going (Devin, #2041)', async () => {
    const first = await follow({ pending: sent, pendingSince: since });
    const failing = await follow({ number: 9999, pending: sent, pendingSince: since });
    await expect(claimFollows([first, failing], new Date('2026-11-18T20:20:00Z'))).rejects.toThrow();
    expect(await read(first)).toEqual({ pending: sent, pendingSince: since, deliveredAt: at });
    expect(await read(failing)).toEqual({ pending: sent, pendingSince: since, deliveredAt: at });
  });

  it('puts back only what still holds: a read since the claim that found the conflict cleared (and wrote nothing) wins (Bugbot, #2041)', async () => {
    const id = await follow();
    await prisma.prFollow.update({ where: { id }, data: { snapshot: { v: 1, state: 'OPEN', updatedAt: null, head: 'bbb', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', rollup: null, failed: [], seenAt: null } } });
    await restoreFollows([tickRow(id)], at, false);
    expect(await read(id)).toEqual({ pending: null, pendingSince: null, deliveredAt: null });
  });

  it('puts back all of an update or none of it: a write that fails rolls back the rest (Bugbot, #2041)', async () => {
    const first = await follow();
    const failing = await follow({ number: 9999 });
    await expect(restoreFollows([tickRow(first), tickRow(failing)], at, false)).rejects.toThrow();
    // Neither put back: the claim stands for both, the same for each, never one restored and one not.
    expect(await read(first)).toEqual({ pending: null, pendingSince: null, deliveredAt: at });
    expect(await read(failing)).toEqual({ pending: null, pendingSince: null, deliveredAt: at });
  });

  it("takes the claim's time off a follow ended since the claim, so a send that didn't go starts no gap (Bugbot, #2041)", async () => {
    const id = await follow({ endedAt: at });
    await restoreFollows([tickRow(id)], at, false);
    expect(await read(id)).toEqual({ pending: null, pendingSince: null, deliveredAt: null });
    // Refused keeps the gap, ended or not.
    const refused = await follow({ number: 2043, endedAt: at });
    await restoreFollows([tickRow(refused)], at, true);
    expect((await read(refused)).deliveredAt).toEqual(at);
  });

  it("takes the claim's time off a follow made again since the claim, which carried it over (Bugbot, #2041)", async () => {
    const claimed = await follow({ endedAt: at });
    // Following again: a new row with the old one's deliveredAt, the old one deleted (routes/follows.ts).
    await prisma.prFollow.delete({ where: { id: claimed } });
    const again = await follow();
    await restoreFollows([tickRow(claimed)], at, false);
    expect((await read(again)).deliveredAt).toBeNull();
  });

  it('leaves an ended follow alone', async () => {
    const id = await follow({ endedAt: at });
    await restoreFollows([tickRow(id)], at, false);
    expect((await read(id)).pending).toBeNull();
  });
});
