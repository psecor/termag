/**
 * The Prisma attempt store's archive sweep query against a real Postgres: `instancesToArchive` pages through the
 * unarchived instances by id after a cursor, so a sweep can pass instances still running (attempts.ts archiveEnded).
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as processSlots.integration.test.ts). Skipped without it. Each run
 * creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_attempts_prisma_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_attempts_prisma_${process.pid}$1`); });

describe.skipIf(!adminUrl)("the attempt store's archive sweep, against Postgres", () => {
  let prisma: typeof import('../../db').prisma;
  let store: typeof import('./attemptsPrisma').prismaAttemptStore;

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
    ({ prismaAttemptStore: store } = await import('./attemptsPrisma'));
    // Attempt rows alone: the process, space and project they hang off don't matter to the query.
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    const rows: [string, string, string | null][] = [
      ['a1', 'pi_c', null], ['a2', 'pi_a', null], ['a3', 'pi_a', null], ['a4', 'pi_b', null], ['a5', 'pi_d', '2026-12-08T10:00:00Z'],
    ];
    for (const [id, pi, archived] of rows) {
      await db.query(
        `INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "leaseToken", "lockUntil", state, "sessionArchivedAt")
         VALUES ($1, 'p1', $2, $1, 'build', 'agent.x', 'x', 1, 'm', 'e', $1, now(), 'completed', $3)`, [id, pi, archived]);
    }
    await db.end();
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('lists each unarchived instance once, by id, after the cursor', async () => {
    expect(await store.instancesToArchive(2, null)).toEqual(['pi_a', 'pi_b']);
    expect(await store.instancesToArchive(2, 'pi_b')).toEqual(['pi_c']);
    expect(await store.instancesToArchive(10, 'pi_c')).toEqual([]);
  });

  it('lists every open attempt, past the first page, oldest first', async () => {
    const OPEN_PAGE = 500;
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica'); // the rows alone, as the setup's
    await db.query(`INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "leaseToken", "lockUntil", state, "startedAt")
      SELECT 'open' || lpad(g::text, 4, '0'), 'p1', 'pi_open', 'open' || g, 'build', 'agent.x', 'x', 1, 'm', 'e', 'open' || g, now(), 'running', now() + g * interval '1 millisecond' FROM generate_series(1, ${OPEN_PAGE + 3}) g`);
    const open = (await store.openAttempts()).filter((a) => a.processInstanceId === 'pi_open');
    expect(open).toHaveLength(OPEN_PAGE + 3);
    expect(open.at(-1)!.id).toBe(`open${String(OPEN_PAGE + 3).padStart(4, '0')}`);
    await db.query(`DELETE FROM agent_process_attempts WHERE "processInstanceId" = 'pi_open'`);
    await db.end();
  });

  it('lists every open attempt even when the last one of a page ends, or is removed, before the next page is read', async () => {
    const OPEN_PAGE = 500;
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    await db.query(`INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "leaseToken", "lockUntil", state, "startedAt")
      SELECT 'edge' || lpad(g::text, 4, '0'), 'p1', 'pi_edge', 'edge' || g, 'build', 'agent.x', 'x', 1, 'm', 'e', 'edge' || g, now(), 'running', now() + g * interval '1 millisecond' FROM generate_series(1, ${OPEN_PAGE + 3}) g`);
    // The last row of the first page is removed between the two page reads, and the one before it ends.
    const real = prisma.agentProcessAttempt.findMany.bind(prisma.agentProcessAttempt);
    let reads = 0;
    const spy = vi.spyOn(prisma.agentProcessAttempt, 'findMany').mockImplementation((async (args: never) => {
      const page = await real(args);
      if (++reads === 1) {
        await db.query(`UPDATE agent_process_attempts SET state = 'completed' WHERE id = $1`, [page[page.length - 2]!.id]);
        await db.query(`DELETE FROM agent_process_attempts WHERE id = $1`, [page[page.length - 1]!.id]);
      }
      return page;
    }) as never);
    try {
      const open = (await store.openAttempts()).filter((a) => a.processInstanceId === 'pi_edge');
      expect(open).toHaveLength(OPEN_PAGE + 3);
      expect(reads).toBeGreaterThan(1);
      expect(open.at(-1)!.id).toBe(`edge${String(OPEN_PAGE + 3).padStart(4, '0')}`);
    } finally {
      spy.mockRestore();
      await db.query(`DELETE FROM agent_process_attempts WHERE "processInstanceId" = 'pi_edge'`);
      await db.end();
    }
  });

  it('moves an attempt only from the state it was read in, with its lease, and keeps no lease once it ends', async () => {
    await prisma.agentProcessAttempt.update({ where: { id: 'a1' }, data: { state: 'starting', automationRunId: null, leaseToken: 'lease-a1' } });
    // agent_process_attempts.automationRunId has a foreign key to automation_runs: link with no row behind it, as the attempts above.
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('ALTER TABLE agent_process_attempts DROP CONSTRAINT IF EXISTS "agent_process_attempts_automationRunId_fkey"');
    await db.end();
    // Two links of one starting attempt: one run.
    expect(await store.transition('a1', 'starting', 'lease-a1', 'running', { automationRunId: 'run_1' })).toBe(true);
    expect(await store.transition('a1', 'starting', 'lease-a1', 'running', { automationRunId: 'run_2' })).toBe(false);
    expect((await prisma.agentProcessAttempt.findUniqueOrThrow({ where: { id: 'a1' } })).automationRunId).toBe('run_1');
    // Another lease moves nothing; `to` null keeps the state.
    expect(await store.transition('a1', 'running', 'lease-other', 'failed', {})).toBe(false);
    expect(await store.transition('a1', 'running', 'lease-a1', null, { lockUntil: new Date('2026-12-09T12:00:00Z') })).toBe(true);
    expect(await prisma.agentProcessAttempt.findUniqueOrThrow({ where: { id: 'a1' } })).toMatchObject({ state: 'running', lockUntil: new Date('2026-12-09T12:00:00Z') });
    // Ended, with its lease cleared: the old lease moves it no further.
    expect(await store.transition('a1', 'running', 'lease-a1', 'lost', { leaseToken: null, finishedAt: new Date() })).toBe(true);
    expect(await prisma.agentProcessAttempt.findUniqueOrThrow({ where: { id: 'a1' } })).toMatchObject({ state: 'lost', leaseToken: null });
    expect(await store.transition('a1', 'lost', 'lease-a1', 'failed', {})).toBe(false);
    expect((await store.openAttempts()).map((x) => x.id)).not.toContain('a1');
  });

  it('keeps every variable of sets made in parallel, and holds them to the limit together', async () => {
    await prisma.agentProcessAttempt.update({ where: { id: 'a2' }, data: { state: 'running', additions: { executionId: 'e', definitionId: 'd', outcomes: [] } } });
    const names = Array.from({ length: 8 }, (_, n) => `v${n}`);
    const results = await Promise.all(names.map((n) => store.addSet('a2', n, n, (sets) => Object.keys(sets).length <= 6)));
    expect(results.filter((r) => r === 'set')).toHaveLength(6);
    expect(results.filter((r) => r === 'too_much')).toHaveLength(2);
    const row = await prisma.agentProcessAttempt.findUniqueOrThrow({ where: { id: 'a2' } });
    expect(Object.keys((row.additions as { sets: Record<string, string> }).sets)).toHaveLength(6);
    expect(row.additions).toMatchObject({ executionId: 'e' });
    await prisma.agentProcessAttempt.update({ where: { id: 'a2' }, data: { state: 'completed' } });
    expect(await store.addSet('a2', 'late', 1, () => true)).toBe('over');
  });

  it("reads a step's role text from the version deployed behind its definition, never from anything newer", async () => {
    const { prismaProcessRoles } = await import('./attemptsPrisma');
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    const insert = (id: string, version: number, definition: string | null, roles: object | null) => db.query(
      `INSERT INTO agent_process_versions (id, "processId", version, source, summary, "bpmnSha", "bpmnSpaceVersionId", checker, state, "engineDefinitionId", roles)
       VALUES ($1, 'pr1', $2, 'hand-written', 's', 'sha', 'sv', '{}', 'deployed', $3, $4)`, [id, version, definition, roles ? JSON.stringify(roles) : null]);
    await insert('v1', 1, 'def:1', { triager: 'as approved' });
    await insert('v2', 2, 'def:2', { triager: 'a later version' });
    await insert('v0', 3, 'def:0', null);
    await db.end();
    expect(await prismaProcessRoles('pr1', 'def:1')).toEqual({ triager: 'as approved' });
    expect(await prismaProcessRoles('pr1', 'def:0')).toBeNull();
    expect(await prismaProcessRoles('pr1', 'def:none')).toBeNull();
    expect(await prismaProcessRoles('pr-other', 'def:1')).toBeNull();
  });

  it("keeps a result's reason on the attempt, gives the newest one by when its result was made, and drops it on release", async () => {
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    for (const id of ['w1', 'w2', 'w3']) {
      await db.query(
        `INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "leaseToken", "lockUntil", state)
         VALUES ($1, 'p1', 'pi_why', $1, 'review', 'agent.reviewer', 'reviewer', 1, 'm', 'e', 'lease-' || $1, now(), 'running')`, [id]);
    }
    await db.end();
    expect(await store.whyCandidates('pi_why')).toEqual([]);
    // w1's result was made first, but its `completed` write landed last: the result's time orders them, not the write's.
    expect(await store.transition('w1', 'running', 'lease-w1', 'completing', { outcome: 'reject', why: 'Tests fail on main.', resultAt: new Date('2026-12-14T10:00:00Z') })).toBe(true);
    expect(await store.transition('w1', 'completing', 'lease-w1', 'completed', { finishedAt: new Date('2026-12-14T12:00:00Z') })).toBe(true);
    expect(await store.attempt('w1')).toMatchObject({ outcome: 'reject', why: 'Tests fail on main.', state: 'completed', resultAt: new Date('2026-12-14T10:00:00Z'), finishedAt: new Date('2026-12-14T12:00:00Z') });
    expect(await store.transition('w2', 'running', 'lease-w2', 'completing', { outcome: 'approve', why: 'Fixed and green.', resultAt: new Date('2026-12-14T11:00:00Z') })).toBe(true);
    expect(await store.transition('w2', 'completing', 'lease-w2', 'completed', { finishedAt: new Date('2026-12-14T11:00:01Z') })).toBe(true);
    // The newest completed one by its result's time (w2's), though w1's write is later.
    expect(await store.whyCandidates('pi_why')).toEqual([expect.objectContaining({ externalTaskId: 'w2', state: 'completed', outcome: 'approve', why: 'Fixed and green.', resultAt: new Date('2026-12-14T11:00:00Z') })]);
    // A claim whose engine call failed goes back to running with neither, and has no finish time while it is claimed.
    expect(await store.transition('w3', 'running', 'lease-w3', 'completing', { outcome: 'approve', why: 'Late.', resultAt: new Date('2026-12-14T11:20:00Z') })).toBe(true);
    expect(await store.attempt('w3')).toMatchObject({ state: 'completing', finishedAt: null });
    expect(await store.transition('w3', 'completing', 'lease-w3', 'running', { outcome: null, why: null, resultAt: null })).toBe(true);
    expect(await store.attempt('w3')).toMatchObject({ state: 'running', outcome: null, why: null, resultAt: null, finishedAt: null });
    expect(await store.whyCandidates('pi_other')).toEqual([]);
    // A result the engine took whose `completed` write hasn't landed: the next step is already fetched, and gets it.
    expect(await store.transition('w3', 'running', 'lease-w3', 'completing', { outcome: 'reject', why: 'Still failing.', resultAt: new Date('2026-12-14T11:30:00Z') })).toBe(true);
    expect(await store.whyCandidates('pi_why')).toHaveLength(2);
    expect(await store.whyCandidates('pi_why')).toEqual(expect.arrayContaining([
      expect.objectContaining({ externalTaskId: 'w2', state: 'completed' }),
      expect.objectContaining({ externalTaskId: 'w3', state: 'completing', outcome: 'reject', why: 'Still failing.', resultAt: new Date('2026-12-14T11:30:00Z') }),
    ]));
  });

  it("never loses the newest reason when a claim's `completed` write lands while the candidates are read", async () => {
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    for (const id of ['r1', 'r2']) {
      await db.query(
        `INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "leaseToken", "lockUntil", state, outcome, why, "resultAt")
         VALUES ($1, 'p1', 'pi_race', $1, 'review', 'agent.reviewer', 'reviewer', 1, 'm', 'e', 'lease-' || $1, now(), $2, 'approve', 'reason ' || $1, $3)`,
        [id, id === 'r1' ? 'completed' : 'completing', id === 'r1' ? '2026-12-14T10:00:00Z' : '2026-12-14T11:00:00Z']);
    }
    // r2 is claimed; its `completed` write lands after one read of the candidates and before another.
    const model = prisma.agentProcessAttempt;
    const first = model.findFirst.bind(model), many = model.findMany.bind(model);
    let landed: () => void = () => {};
    const afterFirst = new Promise<void>((r) => { landed = r; });
    const spyFirst = vi.spyOn(model, 'findFirst').mockImplementation(((args: never) => {
      const q = first(args) as Promise<unknown>;
      return q.then(async (rows) => {
        await db.query(`UPDATE agent_process_attempts SET state = 'completed', "finishedAt" = now() WHERE id = 'r2'`);
        landed();
        return rows;
      });
    }) as never);
    const spyMany = vi.spyOn(model, 'findMany').mockImplementation(((args: never) =>
      Promise.race([afterFirst, new Promise((r) => setTimeout(r, 300))]).then(() => many(args))) as never);
    try {
      const got = await store.whyCandidates('pi_race');
      expect(got.map((c) => c.why)).toContain('reason r2');
    } finally {
      spyFirst.mockRestore();
      spyMany.mockRestore();
      await db.end();
    }
  });

  it("links each attempt of the instance page to the session it ran in, archived or not, and a keyed one through its session", async () => {
    const { prismaPageStore } = await import('./processesPrisma');
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    await db.query('ALTER TABLE agent_process_attempts DROP CONSTRAINT IF EXISTS "agent_process_attempts_automationRunId_fkey"');
    await db.query(`INSERT INTO workstreams (id, "projectId", name, branch, "explorerArchivedAt", "updatedAt") VALUES ('ws_a', 'proj_1', 'ap-review-1', 'b', NULL, now()), ('ws_b', 'proj_1', 'ap-dev-1', 'b', now(), now()), ('ws_old', 'proj_1', 'ap-dev-0', 'b', NULL, now())`);
    await db.query(`INSERT INTO automation_runs (id, "automationId", trigger, "scheduledFor", state, "workstreamId") VALUES ('run_a', 'au', 'manual', now(), 'done', 'ws_a'), ('run_b', 'au', 'manual', now() + interval '1 second', 'done', NULL), ('run_c', 'au', 'manual', now() + interval '2 seconds', 'done', NULL)`);
    await db.query(`INSERT INTO agent_process_sessions (id, "processId", "processInstanceId", "sessionKey", "workstreamId", "projectId", "instanceId", replacements, "replacedWorkstreamId", "updatedAt") VALUES ('s_dev', 'p1', 'pi_pg', 'dev', 'ws_b', 'proj_1', 'box', 1, 'ws_old', now())`);
    const rows: [string, string | null, string | null, number | null, string | null][] = [
      // id, run, session, the session generation it began in, sessionArchivedAt
      ['pa1', 'run_a', null, null, '2026-12-14T12:00:00Z'],
      ['pa2', 'run_b', 's_dev', 1, null],
      ['pa3', 'run_c', 's_dev', 0, null],
      ['pa4', null, null, null, null],
    ];
    // pa5 asked a person; pa6, its task's next attempt, resumed in the same session and took its run's link.
    await db.query(`INSERT INTO workstreams (id, "projectId", name, branch, "updatedAt") VALUES ('ws_ask', 'proj_1', 'ap-triage-1', 'b', now())`);
    await db.query(`INSERT INTO automation_runs (id, "automationId", trigger, "scheduledFor", state, "workstreamId") VALUES ('run_ask1', 'au', 'manual', now() + interval '3 seconds', 'done', NULL), ('run_ask2', 'au', 'manual', now() + interval '4 seconds', 'done', 'ws_ask')`);
    for (const [id, run, state, additions, at] of [
      ['pa5', 'run_ask1', 'asked', {}, '2026-12-14T11:00:00Z'], ['pa6', 'run_ask2', 'completed', { continueWorkstreamId: 'ws_ask' }, '2026-12-14T11:05:00Z'],
      // Never got a run: no session, whatever came after it.
      ['pa7', null, 'lost', {}, '2026-12-14T10:59:00Z'],
    ] as const) {
      await db.query(
        `INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "lockUntil", state, "automationRunId", additions, "startedAt")
         VALUES ($1, 'p1', 'pi_ask', 'task_ask', 'triage', 'agent.triager', 'triager', 1, 'm', 'e', now(), $2, $3, $4, $5)`, [id, state, run, JSON.stringify(additions), at]);
    }
    for (const [n, [id, run, sid, gen, archived]] of rows.entries()) {
      await db.query(
        `INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "leaseToken", "lockUntil", state, outcome, why, "automationRunId", "sessionId", additions, "sessionArchivedAt", "startedAt")
         VALUES ($1, 'p1', 'pi_pg', $1, 'review', 'agent.reviewer', 'reviewer', 1, 'm', 'e', NULL, now(), 'completed', 'approve', 'Looks right.', $2, $3, $4, $5, $6)`,
        [id, run, sid, JSON.stringify(gen === null ? {} : { sessionGeneration: gen }), archived, new Date(Date.parse('2026-12-14T10:00:00Z') + n * 1000)]);
    }
    await db.end();
    const got = await prismaPageStore.instanceAttempts('p1', 'pi_pg', 10);
    expect(got.map((a) => [a.id, a.why, a.session])).toEqual([
      ['pa1', 'Looks right.', { projectId: 'proj_1', workstream: 'ap-review-1', archived: true }],
      ['pa2', 'Looks right.', { projectId: 'proj_1', workstream: 'ap-dev-1', archived: true }],
      ['pa3', 'Looks right.', { projectId: 'proj_1', workstream: 'ap-dev-0', archived: false }],
      ['pa4', 'Looks right.', null],
    ]);
    expect(got[0]).not.toHaveProperty('additions');
    const asked = await prismaPageStore.instanceAttempts('p1', 'pi_ask', 10);
    expect(asked.map((a) => [a.id, a.session?.workstream ?? null])).toEqual([['pa7', null], ['pa5', 'ap-triage-1'], ['pa6', 'ap-triage-1']]);
    // Only an attempt that asked takes its session from the attempt that resumed it: a lost one, or one whose
    // successor started a session of its own, is never linked to a session a later attempt continued.
    const db2 = new Client({ connectionString: dbUrl });
    await db2.connect();
    await db2.query('SET session_replication_role = replica');
    await db2.query(`INSERT INTO workstreams (id, "projectId", name, branch, "updatedAt") VALUES ('ws_lost', 'proj_1', 'ap-triage-2', 'b', now())`);
    await db2.query(`INSERT INTO automation_runs (id, "automationId", trigger, "scheduledFor", state, "workstreamId") VALUES ('run_l1', 'au', 'manual', now() + interval '5 seconds', 'done', NULL), ('run_l2', 'au', 'manual', now() + interval '6 seconds', 'done', NULL), ('run_l3', 'au', 'manual', now() + interval '7 seconds', 'done', 'ws_lost')`);
    for (const [id, run, state, additions, at] of [
      ['pl1', 'run_l1', 'lost', {}, '2026-12-14T12:00:00Z'],
      ['pl2', 'run_l2', 'asked', {}, '2026-12-14T12:01:00Z'],
      ['pl3', 'run_l3', 'completed', { continueWorkstreamId: 'ws_lost' }, '2026-12-14T12:02:00Z'],
    ] as const) {
      await db2.query(
        `INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "lockUntil", state, "automationRunId", additions, "startedAt")
         VALUES ($1, 'p1', 'pi_lost', 'task_lost', 'triage', 'agent.triager', 'triager', 1, 'm', 'e', now(), $2, $3, $4, $5)`, [id, state, run, JSON.stringify(additions), at]);
    }
    await db2.end();
    const lost = await prismaPageStore.instanceAttempts('p1', 'pi_lost', 10);
    // pl1 was lost (no ask): none. pl2 asked, and pl3 resumed it. pl3 holds the run link.
    expect(lost.map((a) => [a.id, a.session?.workstream ?? null])).toEqual([['pl1', null], ['pl2', 'ap-triage-2'], ['pl3', 'ap-triage-2']]);
  });
});
