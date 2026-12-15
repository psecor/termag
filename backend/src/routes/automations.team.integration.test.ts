/**
 * Team projects T9-5 against a real Postgres: a team project's automation runs
 * as its creator (no runner, no takeover; plans/decisions.md). When its creator
 * leaves the project or is removed from it, their automations there pause with
 * `runner_left` (services/projectMembers.ts rehomeLeaver), and nothing starts
 * one again while they're outside it: not a resume, not another save, not a
 * run by hand (routes/automations.ts, services/automations/projectPlace.ts
 * runnerOutside). Their checkouts go to their own project for the set; the
 * automation stays in the team project, paused, until they rejoin and resume
 * it, or move it to a project of theirs, which resumes it there. Rejoining
 * resumes nothing by itself. A pause alone is always allowed.
 *
 * Stood in for: the flags (all on), and the box a run would start on (an
 * automation with no box: its run is refused for that, after the runner check).
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_team_automations_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_team_automations_${process.pid}$1`); });

vi.mock('../services/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async () => true),
}));

const TERMAG = 'https://github.com/example-org/termag.git';

describe.skipIf(!adminUrl)("a team project's automations, when their creator leaves", () => {
  let prisma: typeof import('../db').prisma;
  let pm: typeof import('../services/projectMembers');
  let up: typeof import('../services/userProjects');
  let routes: typeof import('./automations');
  let team = '';
  let seq = 0;

  const person = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }) as Promise<Express.User>;
  async function automation(userId: string, userProjectId: string) {
    const p = await prisma.project.create({ data: { userId, name: `a${++seq}`, kind: 'automation' } });
    return prisma.automation.create({ data: { projectId: p.id, userId, prompt: 'x', schedule: null, userProjectId } });
  }
  const paused = async (id: string) => (await prisma.automation.findUniqueOrThrow({ where: { id } })).pausedReason;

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
    pm = await import('../services/projectMembers');
    up = await import('../services/userProjects');
    routes = await import('./automations');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    // The scheduler's runs leave background writes that may reconnect after the disconnect: drop it regardless.
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "users", "user_projects", "spaces", "projects" CASCADE');
    for (const id of ['alice', 'bob']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
    }
    const made = await up.createPersonUserProject('alice', { name: 'Termag', repoSetKey: 'example-org/termag', repos: [{ repoKey: 'example-org/termag', name: 'termag', url: TERMAG, defaultBranch: null }] } as never);
    if (!made.ok) throw new Error('create failed');
    team = made.id;
    expect(await pm.makeTeam(team, 'alice')).toMatchObject({ ok: true });
    expect(await pm.addMember(team, 'alice', { email: 'bob@example.com', role: 'editor' })).toMatchObject({ ok: true });
  });

  it("pauses a leaver's automations with runner_left, keeps them paused through a resume, an edit or a run by hand, and after a rejoin until they resume", async () => {
    const bobs = await automation('bob', team);
    const alices = await automation('alice', team);
    const bob = await person('bob');
    expect(await pm.removeMember(team, 'bob', 'bob')).toMatchObject({ ok: true, left: true, rehomed: { paused: 1 } });
    expect(await paused(bobs.id)).toBe('runner_left');
    expect(await paused(alices.id)).toBeNull();
    // Its list and detail say why, to its creator.
    const view = await routes.automationDetailFor(bob, bobs.id);
    expect(view).toMatchObject({ status: 200, body: { pausedReason: 'runner_left' } });

    expect(await routes.updateAutomationFor(bob, bobs.id, {})).toMatchObject({ status: 409, body: { code: 'runner_left' } });
    expect(await routes.updateAutomationFor(bob, bobs.id, { prompt: 'y' })).toMatchObject({ status: 409, body: { code: 'runner_left' } });
    expect(await routes.runNowFor(bob, bobs.id)).toMatchObject({ status: 409, body: { code: 'runner_left' } });
    expect(await paused(bobs.id)).toBe('runner_left');
    expect(await prisma.automationRun.count({ where: { automationId: bobs.id } })).toBe(0);
    // A pause alone is still his to make.
    expect((await routes.updateAutomationFor(bob, bobs.id, { enabled: false })).status).toBe(200);
    expect(await paused(bobs.id)).toBe('runner_left');

    // Back in the project: still paused, until he resumes it.
    expect(await pm.addMember(team, 'alice', { email: 'bob@example.com', role: 'editor' })).toMatchObject({ ok: true });
    expect(await paused(bobs.id)).toBe('runner_left');
    expect(await routes.updateAutomationFor(bob, bobs.id, { enabled: true })).toMatchObject({ status: 200 });
    expect(await paused(bobs.id)).toBeNull();
  });

  it("pauses a removed member's automations, re-homes their checkouts to their own project, and resumes one only once it's moved there", async () => {
    const bobs = await automation('bob', team);
    const checkout = await prisma.project.create({ data: { userId: 'bob', name: 'c', kind: 'normal', layout: 'repo', repoUrl: TERMAG, userProjectId: team } });
    const bob = await person('bob');
    expect(await pm.removeMember(team, 'alice', 'bob')).toMatchObject({ ok: true, left: false, rehomed: { moved: 1, made: 1, paused: 1 } });
    const home = (await prisma.project.findUniqueOrThrow({ where: { id: checkout.id } })).userProjectId!;
    expect(await prisma.userProject.findUniqueOrThrow({ where: { id: home } })).toMatchObject({ userId: 'bob', teamAt: null });
    // The automation stays in the team project, paused: its checkout moving doesn't move it, or run it there.
    expect(await prisma.automation.findUniqueOrThrow({ where: { id: bobs.id } })).toMatchObject({ userProjectId: team, pausedReason: 'runner_left' });
    expect(await routes.updateAutomationFor(bob, bobs.id, {})).toMatchObject({ status: 409, body: { code: 'runner_left' } });
    // Moved to the project his checkouts went to, it runs there again.
    expect(await routes.updateAutomationFor(bob, bobs.id, { userProjectId: home })).toMatchObject({ status: 200 });
    expect(await prisma.automation.findUniqueOrThrow({ where: { id: bobs.id } })).toMatchObject({ userProjectId: home, pausedReason: null });
  });

  it("skips a Run now left pending from before its creator left, as paused, instead of starting it later (Bugbot)", async () => {
    const { resolvePending } = await import('../services/automations/scheduler');
    const bobs = await automation('bob', team);
    const now = new Date();
    const run = await prisma.automationRun.create({ data: { automationId: bobs.id, trigger: 'manual', scheduledFor: now, state: 'pending' } });
    expect(await pm.removeMember(team, 'bob', 'bob')).toMatchObject({ ok: true, left: true });
    await resolvePending(now);
    expect(await prisma.automationRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ state: 'skipped', reason: 'paused' });
  });

  it("never starts a scheduled run while its creator is outside the project, even if a save cleared the pause (Bugbot)", async () => {
    const { resolvePending } = await import('../services/automations/scheduler');
    const bobs = await automation('bob', team);
    const now = new Date();
    expect(await pm.removeMember(team, 'bob', 'bob')).toMatchObject({ ok: true, left: true });
    // A save that read him as a member before the removal landed after it.
    await prisma.automation.update({ where: { id: bobs.id }, data: { pausedReason: null } });
    const run = await prisma.automationRun.create({ data: { automationId: bobs.id, trigger: 'schedule', scheduledFor: now, state: 'pending' } });
    await resolvePending(now);
    expect(await prisma.automationRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ state: 'skipped', reason: 'paused' });
  });

  it("refuses a departed creator's save with runner_left before it reads or makes their Project files or My files (Bugbot)", async () => {
    const bobs = await automation('bob', team);
    const bob = await person('bob');
    expect(await pm.removeMember(team, 'bob', 'bob')).toMatchObject({ ok: true, left: true });
    expect(await routes.updateAutomationFor(bob, bobs.id, { notes: 'project' })).toMatchObject({ status: 409, body: { code: 'runner_left' } });
    expect(await routes.updateAutomationFor(bob, bobs.id, { notes: 'mine' })).toMatchObject({ status: 409, body: { code: 'runner_left' } });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 'bob' } })).myFilesSpaceId).toBeNull();
    // Sending back the project it's in isn't a move (Bugbot).
    expect(await routes.updateAutomationFor(bob, bobs.id, { userProjectId: team, prompt: 'y' })).toMatchObject({ status: 409, body: { code: 'runner_left' } });
  });

  it('runs a member\'s automation in a team project as before', async () => {
    const bobs = await automation('bob', team);
    const bob = await person('bob');
    expect(await routes.updateAutomationFor(bob, bobs.id, { prompt: 'y' })).toMatchObject({ status: 200 });
    // Refused for the missing box, not for him.
    expect((await routes.runNowFor(bob, bobs.id)).body).not.toMatchObject({ code: 'runner_left' });
  });
});
