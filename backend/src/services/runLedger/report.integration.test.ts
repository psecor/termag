/**
 * ledgerReport's raw SQL against a real Postgres: a turn's cost goes to the PR
 * its attempt worked toward, not to one that had closed before it; only a merged later PR's link is a verified fix;
 * an agent PR whose signals were never read is left out; the human base rate comes from people's PRs in the same
 * repos. Needs TERMAG_TEST_PG_URL (an admin URL). Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_run_ledger_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_run_ledger_${process.pid}$1`); });

const NOW = Date.parse('2026-11-25T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000);
const REPO = 'example-org/termag';

describe.skipIf(!adminUrl)('run ledger report against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let ledgerReport: typeof import('./report').ledgerReport;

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
    ({ ledgerReport } = await import('./report'));

    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    const pr = (number: number, o: { merged?: Date | null; closed: Date; author?: string; marker?: boolean; signals?: boolean; task?: string; human?: boolean }) => prisma.githubPr.create({
      data: {
        id: `PR_${number}`, repo: REPO, repoVisibility: 'internal', number, authorLogin: o.author ?? 'u1-gh', authorType: 'User', authorClass: 'human',
        creditSource: 'author', state: o.merged === null ? 'CLOSED' : 'MERGED', createdAt: new Date(o.closed.getTime() - 3_600_000),
        mergedAt: o.merged === null ? null : (o.merged ?? o.closed), closedAt: o.closed, prUpdatedAt: o.closed,
        outcome: { create: { termagMarker: o.marker ?? !o.human, taskType: o.task ?? 'feature', reviewRounds: 2, signalsAt: o.signals === false ? null : o.closed } },
      },
    });
    // Agent PRs: #1 and #2 clean, #3 fixed later by a merged PR (#10), #4 named by an unmerged PR only (#11), #5 unread.
    await pr(1, { closed: daysAgo(30) });
    await pr(2, { closed: daysAgo(30) });
    await pr(3, { closed: daysAgo(30) });
    await pr(4, { closed: daysAgo(30) });
    await pr(5, { closed: daysAgo(30), signals: false });
    await pr(10, { closed: daysAgo(28), human: true, author: 'someone' });
    await pr(11, { closed: daysAgo(28), merged: null, human: true, author: 'someone' });
    // Human base rate: two people's PRs in the same repo, one fixed later.
    await pr(20, { closed: daysAgo(40), human: true, author: 'alice' });
    await pr(21, { closed: daysAgo(40), human: true, author: 'bob' });
    await prisma.githubPrLink.createMany({ data: [
      { fromPrId: 'PR_10', toRepo: REPO, toNumber: 3, kind: 'fixes', source: 'trailer', at: daysAgo(28) },
      { fromPrId: 'PR_11', toRepo: REPO, toNumber: 4, kind: 'fixes', source: 'body', at: daysAgo(28) },
      { fromPrId: 'PR_10', toRepo: REPO, toNumber: 21, kind: 'fixes', source: 'body', at: daysAgo(28) },
    ] });
    // #30: an attempt's PR with no marker, authored by its owner, that the ingester saw as a person's: agent, not human.
    await pr(30, { closed: daysAgo(30), human: true });
    await prisma.userCredential.create({ data: { userId: 'u1', provider: 'github', label: '@u1-gh', ciphertext: Buffer.from('x') } });
    await prisma.agentAttempt.create({
      data: {
        id: 'a30', userId: 'u1', kind: 'chat', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', startedAt: daysAgo(31),
        turns: { create: [{ turnId: 't1', at: new Date(daysAgo(30).getTime() - 7_200_000), costUsd: 2 }] },
        prs: { create: [{ repo: REPO, number: 30, source: 'session', linkedAt: new Date(daysAgo(30).getTime() - 3_600_000) }] },
      },
    });
    // #40 and #41: one ask run published both at once; its $4 turn is theirs, half each. Its $3 turn after #40 closed
    // is #41's alone. Each its own task type, so each share shows in its own cell.
    await pr(40, { closed: daysAgo(30) });
    await pr(41, { closed: daysAgo(25), task: 'chore' });
    await prisma.agentAttempt.create({
      data: {
        id: 'a40', userId: 'u1', kind: 'ask', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', startedAt: daysAgo(31),
        turns: { create: [{ turnId: 't1', at: new Date(daysAgo(30).getTime() - 7_200_000), costUsd: 4 }, { turnId: 't2', at: daysAgo(28), costUsd: 3 }] },
        prs: { create: [40, 41].map(number => ({ repo: REPO, number, source: 'ask', linkedAt: new Date(daysAgo(30).getTime() - 3_600_000) })) },
      },
    });
    // #50 had closed long before a model switch's first turn ($3), which still linked to it (the session's last PR);
    // the attempt's next turn ($2) opened #51. Both turns are #51's.
    await pr(50, { closed: daysAgo(40) });
    await pr(51, { closed: daysAgo(30), task: 'docs' });
    await prisma.agentAttempt.create({
      data: {
        id: 'a50', userId: 'u1', kind: 'chat', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', startedAt: daysAgo(33),
        turns: { create: [{ turnId: 't1', at: daysAgo(32), costUsd: 3 }, { turnId: 't2', at: daysAgo(31), costUsd: 2 }] },
        prs: { create: [
          { repo: REPO, number: 50, source: 'session', linkedAt: new Date(daysAgo(32).getTime() + 60_000) },
          { repo: REPO, number: 51, source: 'session', linkedAt: new Date(daysAgo(31).getTime() + 60_000) },
        ] },
      },
    });
    // #60 then #61 from one attempt: the $2 turn that opened #60, and the $3 turn after it while #60 was still open,
    // are #60's though #61 came later; the $1 turn that opened #61 (#60 still open) is #61's.
    await pr(60, { closed: daysAgo(29), task: 'refactor' });
    await pr(61, { closed: daysAgo(28), task: 'test' });
    await prisma.agentAttempt.create({
      data: {
        id: 'a60', userId: 'u1', kind: 'chat', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', startedAt: daysAgo(33),
        turns: { create: [
          { turnId: 't1', at: daysAgo(32), costUsd: 2 },
          { turnId: 't2', at: daysAgo(31), costUsd: 3 },
          { turnId: 't3', at: daysAgo(30), costUsd: 1 },
        ] },
        prs: { create: [
          { repo: REPO, number: 60, source: 'session', linkedAt: new Date(daysAgo(32).getTime() - 60_000) },
          { repo: REPO, number: 61, source: 'session', linkedAt: new Date(daysAgo(30).getTime() - 60_000) },
        ] },
      },
    });
    // #70 is in a repo the ingester doesn't cover, so it never closes in github_prs: the $4 turn while it was "open",
    // before tracked #71 was linked, is still #71's.
    await pr(71, { closed: daysAgo(28), task: 'perf' });
    await prisma.agentAttempt.create({
      data: {
        id: 'a70', userId: 'u1', kind: 'chat', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', startedAt: daysAgo(33),
        turns: { create: [{ turnId: 't1', at: daysAgo(31), costUsd: 4 }, { turnId: 't2', at: daysAgo(30), costUsd: 1 }] },
        prs: { create: [
          { repo: 'example-org/elsewhere', number: 70, source: 'session', linkedAt: new Date(daysAgo(32).getTime() - 60_000) },
          { repo: REPO, number: 71, source: 'session', linkedAt: new Date(daysAgo(30).getTime() - 60_000) },
        ] },
      },
    });
    // One attempt per agent PR, $2 a PR; #1's attempt also has a $50 turn after #1 closed (a new task): no PR's.
    for (const n of [1, 2, 3, 4, 5]) {
      await prisma.agentAttempt.create({
        data: {
          id: `a${n}`, userId: 'u1', kind: 'chat', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', startedAt: daysAgo(31),
          turns: { create: [
            { turnId: 't1', at: new Date(daysAgo(30).getTime() - 7_200_000), costUsd: 1 },
            { turnId: 't2', at: new Date(daysAgo(30).getTime() - 3_600_000), costUsd: 1 },
            ...(n === 1 ? [{ turnId: 't3', at: daysAgo(20), costUsd: 50 }] : []),
          ] },
          prs: { create: [{ repo: REPO, number: n, source: 'session', linkedAt: new Date(daysAgo(30).getTime() - 5_400_000) }] },
        },
      });
    }
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('prices clean changes from turns before each PR closed, counts only merged fixes, and leaves unread PRs out', async () => {
    const r = await ledgerReport(90, NOW);
    expect(r.cells.map(c => c.taskType)).toEqual(['chore', 'docs', 'feature', 'perf', 'refactor', 'test']);
    const cell = (t: string) => r.cells.find(c => c.taskType === t)!;
    expect(cell('feature')).toMatchObject({
      model: 'claude-opus-5-5', effort: 'high',
      prs: 6, // #5's signals were never read; #30 is its owner's, with no marker; #40 shares a turn with #41; #50 took none
      clean: 5, // #3 was fixed by merged #10; #4 is named only by unmerged #11
      costUsd: 12, // $2 each; #1's turn after it closed is no PR's
    });
    expect(cell('feature').costPerClean).toBeCloseTo(12 / 5, 2);
    expect(cell('feature').fixRate).toBeCloseTo(1 / 6, 5);
    // #41: half the shared turn, and all of the turn after #40 closed.
    expect(cell('chore')).toMatchObject({ prs: 1, clean: 1, costUsd: 5 });
    // #51: its own turn, and the one linked first to #50, which had closed.
    expect(cell('docs')).toMatchObject({ prs: 1, clean: 1, costUsd: 5 });
    // #60: the turn that opened it and the one after, while it was open; #61: only the turn that opened it.
    // #71: its own turn, and the one before it that an uncovered repo's PR would otherwise have kept.
    expect(cell('perf')).toMatchObject({ prs: 1, clean: 1, costUsd: 5 });
    expect(cell('refactor')).toMatchObject({ prs: 1, clean: 1, costUsd: 5 });
    expect(cell('test')).toMatchObject({ prs: 1, clean: 1, costUsd: 1 });
    expect(r.repos).toEqual([REPO]);
    // People's PRs: #10, #20 and #21 merged (#21 fixed by #10), #11 closed unmerged; #30 is an attempt's, not theirs.
    expect(r.human).toEqual([expect.objectContaining({ taskType: 'feature', prs: 4, merged: 3, clean: 2 })]);
    expect(r.human[0]!.fixRate).toBeCloseTo(1 / 3, 5);
  });

  // After the report's case: #80 is still open, so it never enters the report's window.
  it('prices named PRs for a receipt, open or unread ones too, with the chat that spent it', async () => {
    const { prCostsFor } = await import('./prCost');
    await prisma.githubPr.create({
      data: {
        id: 'PR_80', repo: REPO, repoVisibility: 'internal', number: 80, authorLogin: 'u1-gh', authorType: 'User', authorClass: 'human',
        creditSource: 'author', state: 'OPEN', createdAt: daysAgo(2), mergedAt: null, closedAt: null, prUpdatedAt: daysAgo(1),
      },
    });
    await prisma.agentAttempt.create({
      data: {
        id: 'a80', userId: 'u1', workstreamId: 'w80', kind: 'chat', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', startedAt: daysAgo(3),
        turns: { create: [{ turnId: 't1', at: daysAgo(2), costUsd: 3 }, { turnId: 't2', at: daysAgo(1), costUsd: 1.5 }] },
        prs: { create: [{ repo: REPO, number: 80, source: 'session', linkedAt: daysAgo(2) }] },
      },
    });
    const rows = await prCostsFor([`${REPO}#80`, `${REPO}#5`, `${REPO}#41`, `${REPO}#999`], undefined, new Date(NOW));
    const usd = (n: number) => rows.filter(r => r.number === n).reduce((s, r) => s + r.usd, 0);
    // #80: open, no outcome row, its owner's (author match). #5: signals never read. #41: as in the report.
    expect(usd(80)).toBeCloseTo(4.5, 5);
    expect(rows.find(r => r.number === 80)).toMatchObject({ kind: 'chat', userId: 'u1', workstreamId: 'w80' });
    expect(usd(5)).toBeCloseTo(2, 5);
    expect(usd(41)).toBeCloseTo(5, 5);
    expect(rows.map(r => r.number).sort((a, b) => a - b)).toEqual([5, 41, 80]);
    expect(await prCostsFor([])).toEqual([]);
  });

  // After the receipt case: #81 is #80's twin whose one run had no list price (a Fireworks Auto chat's turns carry none),
  // and whose author's login GitHub gives in capitals, matched to the lowercase credential label all the same.
  it('names the agent PRs among named ones whether or not a turn was priced', async () => {
    const { agentPrKeys, prCostsFor } = await import('./prCost');
    await prisma.githubPr.create({
      data: {
        id: 'PR_81', repo: REPO, repoVisibility: 'internal', number: 81, authorLogin: 'U1-GH', authorType: 'User', authorClass: 'human',
        creditSource: 'author', state: 'OPEN', createdAt: daysAgo(2), mergedAt: null, closedAt: null, prUpdatedAt: daysAgo(1),
      },
    });
    await prisma.agentAttempt.create({
      data: {
        id: 'a81', userId: 'u1', workstreamId: 'w81', kind: 'chat', provider: 'fireworks', model: 'auto', effort: 'high', startedAt: daysAgo(3),
        turns: { create: [{ turnId: 't1', at: daysAgo(2), costUsd: null }] },
        prs: { create: [{ repo: REPO, number: 81, source: 'session', linkedAt: daysAgo(2) }] },
      },
    });
    expect(await prCostsFor([`${REPO}#81`], undefined, new Date(NOW))).toEqual([]);
    // #80 and #81 are agent PRs, #81 with no priced turn; #999 isn't one termag read.
    const keys = await agentPrKeys([`${REPO}#80`, `${REPO}#81`, `${REPO}#999`]);
    expect([...keys].sort()).toEqual([`${REPO}#80`, `${REPO}#81`]);
    expect(await agentPrKeys([])).toEqual(new Set());
  });

  it('shows a receipt to its author alone: anyone else is answered as for a PR termag hasn\'t read', async () => {
    const { prReceipt, prReceiptSummaries } = await import('../prReceipts');
    const now = { now: NOW };
    expect(await prReceipt(`${REPO}#80`, 'u1', now)).toMatchObject({ agent: true, cost: { usd: 4.5 }, outcome: 'open', signals: null });
    expect(await prReceipt(`${REPO}#81`, 'u1', now)).toMatchObject({ agent: true, cost: null });
    expect(await prReceipt(`${REPO}#80`, 'someone-else', now)).toBeNull();
    expect(await prReceiptSummaries([`${REPO}#80`, `${REPO}#81`], 'u1', now)).toEqual({
      [`${REPO}#80`]: { agent: true, usd: 4.5, outcome: 'open' },
      [`${REPO}#81`]: { agent: true, usd: null, outcome: 'open' },
    });
    expect(await prReceiptSummaries([`${REPO}#80`], 'someone-else', now)).toEqual({});
  });
});
