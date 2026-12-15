/**
 * T9-6 against a real Postgres: a team project's process runs as its creator,
 * and people act on it by their project role (UserProjectMember, written by
 * services/projectMembers.ts), not by the files space's rows.
 *
 *   - another member starts it, and it is still its creator's process;
 *   - someone the files space lists but the project doesn't reads nothing;
 *   - removing the creator mid-run suspends it (the heartbeat's sweep), records
 *     why, and a resume is refused until they're back.
 *
 * The engine is the in-memory one (processesTestkit.ts): the real one's
 * suspension is processes.integration.test.ts's. Needs TERMAG_TEST_PG_URL, a
 * superuser URL (as db.integration.test.ts). Skipped without it. Each run
 * creates and drops its own database.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import { vi } from 'vitest';
import type { ProcessCaller } from './model';
import { fakeEngine, MemorySpaces } from './processesTestkit';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_process_creator_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_process_creator_${process.pid}$1`); });

const TRIAGE = readFileSync(join(__dirname, 'testdata/triage.bpmn'), 'utf8');
const TERMAG = 'https://github.com/example-org/termag.git';
const person = (userId: string): ProcessCaller => ({ userId, via: 'browser' });

describe.skipIf(!adminUrl)('a team process runs as its creator, against Postgres (T9-6)', () => {
  let prisma: typeof import('../../db').prisma;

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
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it("lets a member start alice's process as hers, hides it from a space-only member, and suspends it once alice is removed", async () => {
    const pm = await import('../projectMembers');
    const up = await import('../userProjects');
    const { prismaProcessStore } = await import('./processesPrisma');
    const { agentProcesses } = await import('./processes');
    const { defaultRegistry } = await import('./worker/loop');
    for (const id of ['alice', 'bob', 'carol']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
    }
    const made = await up.createPersonUserProject('alice', { name: 'Termag', repoSetKey: 'example-org/termag', repos: [{ repoKey: 'example-org/termag', name: 'termag', url: TERMAG, defaultBranch: null }] });
    if (!made.ok) throw new Error('create failed');
    const space = await prisma.space.create({ data: { name: 'termag-files', createdById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: space.id, userId: 'alice', role: 'owner', addedById: 'alice' } });
    await prisma.userProject.update({ where: { id: made.id }, data: { filesSpaceId: space.id } });
    expect(await pm.makeTeam(made.id, 'alice')).toMatchObject({ ok: true });
    expect(await pm.addMember(made.id, 'alice', { email: 'bob@example.com', role: 'editor' })).toMatchObject({ ok: true });

    // The files space as its rows say (projectMembers.ts mirrors the members), plus carol, whom only the space lists.
    const spaces = new MemorySpaces();
    spaces.addSpace(space.id, space.name, { alice: 'owner', bob: 'editor', carol: 'editor' });
    const eng = fakeEngine();
    const enabled = new Set(['alice', 'bob', 'carol']);
    const svc = agentProcesses({
      store: prismaProcessStore, spaces, engine: () => eng.engine, enabled: async (u) => enabled.has(u), registry: defaultRegistry(), log: () => {},
      personName: async (u) => (await prisma.user.findUnique({ where: { id: u } }))?.displayName ?? null,
    });

    const id = ((await svc.create(person('alice'), { space: space.name, slug: 'triage' })).body as { process: { id: string } }).process.id;
    spaces.put(space.id, '.termag/processes/triage/roles/triager.md', '# Triager');
    spaces.put(space.id, 'drafts/triage.bpmn', TRIAGE);
    expect((await svc.propose(person('alice'), id, { path: 'drafts/triage.bpmn' })).status).toBe(201);
    expect((await svc.approve(person('alice'), id, '1', { confirm: true })).status).toBe(200);

    // bob, an editor of the project, starts it; it stays alice's: its steps run as her (backing.ts).
    const started = await svc.start(person('bob'), id, { businessKey: 'k1' });
    expect(started.status).toBe(201);
    expect(await prisma.agentProcess.findUniqueOrThrow({ where: { id } })).toMatchObject({ createdById: 'alice', userProjectId: made.id });
    expect(await prisma.agentProcessRecord.findFirst({ where: { processId: id, kind: 'manual' } })).toMatchObject({ producer: 'person:bob' });
    // carol is in the files space, not the project: nothing.
    expect((await svc.show(person('carol'), id)).status).toBe(404);
    expect((await svc.start(person('carol'), id, {})).status).toBe(404);

    // alice is removed mid-run (bob is an owner first: a project keeps one). The sweep suspends it as hers no longer.
    expect(await pm.addMember(made.id, 'alice', { email: 'bob@example.com', role: 'owner' })).toMatchObject({ ok: true });
    expect(await svc.suspendUnrunnable()).toEqual([]);
    expect(await pm.removeMember(made.id, 'bob', 'alice')).toMatchObject({ ok: true });
    expect(await svc.suspendUnrunnable()).toEqual([{ id, problem: 'left_project' }]);
    expect((await prisma.agentProcess.findUniqueOrThrow({ where: { id } })).suspendedAt).not.toBeNull();
    expect(eng.instances.every((i) => i.suspended)).toBe(true);
    // Complete, so the sweep leaves it: no second suspension for the owners to read.
    expect(await prismaProcessStore.incompleteSuspension(id)).toBeNull();
    expect((await prismaProcessStore.processesToSweep()).map((p) => p.id)).not.toContain(id);
    expect(await prisma.agentProcessRecord.findFirst({ where: { processId: id, kind: 'process.suspended' } })).toMatchObject({
      producer: 'creator:left_project', trust: 'termag', summary: expect.stringContaining('alice is no longer a member of the project'),
    });
    // bob, the owner now, can't resume it as alice's; a start is refused the same way.
    expect(await svc.resume(person('bob'), id)).toMatchObject({ status: 409, body: { code: 'creator_unavailable' } });
    expect(await svc.start(person('bob'), id, {})).toMatchObject({ status: 409, body: { code: 'creator_unavailable' } });
    // alice back in the project: a person resumes it (nothing does by itself).
    expect(await pm.addMember(made.id, 'bob', { email: 'alice@example.com', role: 'editor' })).toMatchObject({ ok: true });
    expect((await prisma.agentProcess.findUniqueOrThrow({ where: { id } })).suspendedAt).not.toBeNull();
    expect((await svc.resume(person('bob'), id)).body).toMatchObject({ process: { suspended: false } });

    // A suspension the engine refuses part-way stays marked, and the next sweep finishes it.
    expect(await pm.removeMember(made.id, 'bob', 'alice')).toMatchObject({ ok: true });
    const real = eng.engine.setProcessSuspended.bind(eng.engine);
    eng.engine.setProcessSuspended = async () => { throw new Error('engine down'); };
    expect(await svc.suspendUnrunnable()).toEqual([]);
    expect(await prismaProcessStore.incompleteSuspension(id)).toEqual({ by: 'creator:left_project', reason: expect.stringContaining('no longer a member') });
    eng.engine.setProcessSuspended = real;
    expect(await svc.suspendUnrunnable()).toEqual([{ id, problem: 'left_project' }]);
    expect(await prismaProcessStore.incompleteSuspension(id)).toBeNull();
  });
});
