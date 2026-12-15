/**
 * The outcome and blame passes' raw SQL against a real Postgres: which
 * PRs are due for signals (closed in the window, in a grouped repo, unread or updated since), and which fixes are due
 * for blame (merged fixes with signals read, not blamed, in a repo whose first pass is done). Needs TERMAG_TEST_PG_URL
 * (an admin URL). Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_outcome_store_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_outcome_store_${process.pid}$1`); });

const NOW = Date.parse('2026-11-25T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000);

describe.skipIf(!adminUrl)('outcome and blame passes against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let store: typeof import('./outcomeStore');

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
    store = await import('./outcomeStore');

    await prisma.repoGroup.create({ data: { slug: 'termag', name: 'termag', members: [] } });
    await prisma.repoGroupMember.create({ data: { groupSlug: 'termag', repo: 'example-org/termag', visibility: 'internal' } });
    await prisma.githubRepoSync.create({ data: { repo: 'example-org/termag', backfillDone: true } });
    await prisma.githubRepoSync.create({ data: { repo: 'example-org/other', backfillDone: false } });
    const pr = (id: string, repo: string, o: { closed: Date | null; state?: string; updated?: Date; outcome?: { signalsAt?: Date | null; signalsTriedAt?: Date | null; blameAt?: Date | null; taskType?: string } | null }) => prisma.githubPr.create({
      data: {
        id, repo, repoVisibility: 'internal', number: Number(id.replace(/\D/g, '')), authorLogin: 'x', authorType: 'User', authorClass: 'human', creditSource: 'author',
        state: o.state ?? (o.closed ? 'MERGED' : 'OPEN'), createdAt: daysAgo(60), mergedAt: o.state === 'CLOSED' ? null : o.closed, closedAt: o.closed,
        prUpdatedAt: o.updated ?? o.closed ?? daysAgo(1), mergeSha: o.closed && o.state !== 'CLOSED' ? id.toLowerCase() : null,
        ...(o.outcome ? { outcome: { create: { taskType: o.outcome.taskType ?? 'feature', signalsAt: o.outcome.signalsAt ?? null, signalsTriedAt: o.outcome.signalsTriedAt ?? null, blameAt: o.outcome.blameAt ?? null } } } : {}),
      },
    });
    await pr('PR_1', 'example-org/termag', { closed: daysAgo(2), outcome: null }); // due: no outcome row
    await pr('PR_2', 'example-org/termag', { closed: daysAgo(3), outcome: { signalsAt: null } }); // due: never read
    await pr('PR_3', 'example-org/termag', { closed: daysAgo(4), outcome: { signalsAt: daysAgo(4) } }); // read, unchanged
    await pr('PR_4', 'example-org/termag', { closed: daysAgo(5), updated: daysAgo(1), outcome: { signalsAt: daysAgo(4) } }); // due: updated since
    await pr('PR_5', 'example-org/termag', { closed: daysAgo(400), outcome: null }); // outside any window
    await pr('PR_6', 'example-org/termag', { closed: null, outcome: null }); // open
    await pr('PR_7', 'example-org/other', { closed: daysAgo(2), outcome: null }); // in no group
    await pr('PR_8', 'example-org/termag', { closed: daysAgo(6), state: 'CLOSED', outcome: null }); // due: closed unmerged
    // Fixes for blame.
    await pr('PR_11', 'example-org/termag', { closed: daysAgo(3), outcome: { taskType: 'fix', signalsAt: daysAgo(3) } }); // due
    await pr('PR_12', 'example-org/termag', { closed: daysAgo(3), outcome: { taskType: 'fix', signalsAt: daysAgo(3), blameAt: daysAgo(2) } }); // blamed
    await pr('PR_13', 'example-org/termag', { closed: daysAgo(4.5), outcome: { taskType: 'fix', signalsAt: null } }); // signals unread
    await pr('PR_14', 'example-org/other', { closed: daysAgo(3), outcome: { taskType: 'fix', signalsAt: daysAgo(3) } }); // backfill not done
    // PR_9's read failed a minute before NOW: it waits out the retry. PR_10's failed three hours before: due again.
    await pr('PR_9', 'example-org/termag', { closed: daysAgo(2), outcome: { signalsAt: null, signalsTriedAt: new Date(NOW - 60_000) } });
    await pr('PR_10', 'example-org/termag', { closed: daysAgo(2.5), outcome: { signalsAt: null, signalsTriedAt: new Date(NOW - 3 * 3_600_000) } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('finds the PRs due for signals, newest closed first', async () => {
    // PR_13 (a fix) was never read either; PR_9's retry is waiting, PR_10's is past its wait.
    expect(await store.dueForSignals(prisma, 50, NOW)).toEqual(['PR_1', 'PR_10', 'PR_2', 'PR_13', 'PR_4', 'PR_8']);
  });

  it('leaves out a fix waiting out a failed blame', async () => {
    const seen: string[] = [];
    const retries = new store.BlameRetries();
    retries.failed('PR_11', NOW - 60_000);
    await store.blamePass({
      db: prisma,
      commit: async (_repo, sha) => { seen.push(sha); return { parent: null, files: [] }; },
      blame: async () => { throw new Error('unused'); },
      shouldPause: () => false,
      stopsPass: () => false,
      settles: () => false,
    }, 10, NOW, new store.HourlyBudget(10), retries);
    expect(seen).toEqual([]);
  });

  it('finds the fixes due for blame', async () => {
    const seen: string[] = [];
    await store.blamePass({
      db: prisma,
      commit: async (_repo, sha) => { seen.push(sha); return { parent: null, files: [] }; },
      blame: async () => { throw new Error('unused'); },
      shouldPause: () => false,
      stopsPass: () => false,
      settles: () => false,
    }, 10, NOW, new store.HourlyBudget(10), new store.BlameRetries());
    expect(seen).toEqual(['pr_11']);
    expect((await prisma.githubPrOutcome.findUnique({ where: { prId: 'PR_11' } }))?.blameAt).toBeTruthy();
  });
});
