/**
 * storedRawCompleteOf against a real Postgres (chatTranscriptStore.ts): the
 * ordered byteStart/byteEnd rows Prisma returns (BigInt columns, ascending,
 * with a count of those holding `raw` beside them) must give the same verdict
 * as storedRawOf's row-by-row one. Whole, gapped, overlapping, past-the-end,
 * raw-missing and capped chunk sets are covered, including a gap and an
 * equal-sized overlap that cancel in a sum of lengths.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_chat_transcript_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_chat_transcript_${process.pid}$1`); });

const PROJECT = 'p1';
const WORKSTREAM = 'ws1';
const SESSION = 's1';

describe.skipIf(!adminUrl)('the stored copy\'s completeness against Postgres', () => {
  let prisma: typeof import('../db').prisma;
  let storedRawOf: typeof import('./chatTranscriptStore').storedRawOf;
  let storedRawCompleteOf: typeof import('./chatTranscriptStore').storedRawCompleteOf;
  let appendChunk: typeof import('./chatTranscriptStore').appendChunk;
  const cfg = { materials: null, rawCap: 64 << 20 };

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
    ({ storedRawOf, storedRawCompleteOf, appendChunk } = await import('./chatTranscriptStore'));
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    await prisma.project.create({ data: { id: PROJECT, name: PROJECT, userId: 'u1' } });
    await prisma.workstream.create({ data: { id: WORKSTREAM, projectId: PROJECT, name: 'main', branch: 'main' } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  /** One live session with `rawBytes` stored and `rawCapped`, holding `rows` as its chunks. */
  async function seed(rawBytes: number, rows: Array<{ start: number; end: number; raw?: boolean }>, rawCapped = false) {
    await prisma.chatTranscriptChunk.deleteMany({ where: { projectId: PROJECT, workstreamId: WORKSTREAM } });
    await prisma.chatTranscript.deleteMany({ where: { projectId: PROJECT, workstreamId: WORKSTREAM } });
    await prisma.chatTranscript.create({ data: { projectId: PROJECT, workstreamId: WORKSTREAM, sessionId: SESSION, rawBytes: BigInt(rawBytes), rawCapped } });
    for (const r of rows) {
      await prisma.chatTranscriptChunk.create({
        data: {
          projectId: PROJECT, workstreamId: WORKSTREAM, sessionId: SESSION,
          byteStart: BigInt(r.start), byteEnd: BigInt(r.end), sealed: false,
          raw: r.raw === false ? null : Buffer.from('x'), entries: Buffer.from('[]'), entryCount: 0,
        },
      });
    }
  }

  /** Both verdicts, each the other's. */
  async function expectAgrees(complete: boolean) {
    const raw = await storedRawOf(PROJECT, WORKSTREAM);
    expect(raw).not.toBeNull();
    expect(raw!.complete).toBe(complete);
    expect(await storedRawCompleteOf(PROJECT, WORKSTREAM)).toBe(complete);
  }

  it('agrees on a whole session built through appendChunk', async () => {
    await prisma.chatTranscript.deleteMany({ where: { projectId: PROJECT, workstreamId: WORKSTREAM } });
    const a = Buffer.from('{"type":"user","message":"one"}\n');
    const b = Buffer.from('{"type":"assistant","message":"two"}\n');
    expect(await appendChunk(cfg, { projectId: PROJECT, workstreamId: WORKSTREAM, sessionId: SESSION, byteStart: 0 }, a)).toEqual({ ok: true, rawBytes: a.length });
    expect(await appendChunk(cfg, { projectId: PROJECT, workstreamId: WORKSTREAM, sessionId: SESSION, byteStart: a.length }, b)).toMatchObject({ ok: true });
    await expectAgrees(true);
  });

  it('agrees on contiguous chunks of uneven size', async () => {
    await seed(30, [{ start: 0, end: 5 }, { start: 5, end: 13 }, { start: 13, end: 30 }]);
    await expectAgrees(true);
  });

  it('agrees on a gap', async () => {
    await seed(20, [{ start: 0, end: 8 }, { start: 12, end: 20 }]);
    await expectAgrees(false);
  });

  it('agrees on an overlapping range', async () => {
    // A true duplicate (the same byteStart twice) cannot exist: byteStart is in
    // the chunk's primary key. An overlap is the case worth pinning.
    await seed(20, [{ start: 0, end: 12 }, { start: 8, end: 20 }]);
    await expectAgrees(false);
  });

  it('agrees when a gap and an overlap cancel in a sum of lengths', async () => {
    // Lengths 8 + 8 + 4 = 20 and the span is 0..20, but bytes 12-15 are missing
    // and 4-7 are duplicated. A sum of signed deltas would call this complete.
    await seed(20, [{ start: 0, end: 8 }, { start: 4, end: 12 }, { start: 16, end: 20 }]);
    await expectAgrees(false);
  });

  it('agrees on a chunk ending past the session\'s rawBytes', async () => {
    await seed(10, [{ start: 0, end: 10 }, { start: 10, end: 15 }]);
    await expectAgrees(false);
  });

  it('agrees on a chunk whose raw bytes are missing', async () => {
    await seed(16, [{ start: 0, end: 8 }, { start: 8, end: 16, raw: false }]);
    await expectAgrees(false);
  });

  it('agrees on a capped session, whose raw copy is not the file', async () => {
    await seed(16, [{ start: 0, end: 16 }], true);
    await expectAgrees(false);
  });
});
