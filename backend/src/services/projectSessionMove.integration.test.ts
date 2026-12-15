/**
 * Moving a project's sessions into its Project files against a real
 * Postgres: only the caller's own sessions of that project in the source space
 * move, never another project's, one with no project, an automation's run or
 * another person's; the count says how many stay and why; a re-run moves
 * nothing; and a moved session's connected, capable box is granted the target
 * now, while one not connected is left to its next hello; and the store reads
 * the server's memory.copy records.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_session_move_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_session_move_${process.pid}$1`); });

vi.mock('./featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./featureFlags')>()),
  boolVariation: vi.fn(async (key: string, _u: unknown, fallback: boolean) =>
    (key === 'user-projects-enabled' || key === 'project-files-enabled' ? true : fallback)),
}));
const connected = vi.hoisted(() => ({ agents: new Map<string, string[]>() }));
vi.mock('./agentRegistry', () => ({
  connectedOwnedBoxes: () => [],
  connectedInstanceIds: () => [...connected.agents.keys()],
  instanceAgentTransport: (id: string) => (connected.agents.has(id) ? { capabilities: connected.agents.get(id), helloReceived: true } : null),
  onBoxAgentHello: () => () => {},
}));
// The spaces store's grant, without the S3 side.
vi.mock('./spaces/spacesRuntime', async () => {
  const { prisma } = await import('../db');
  return {
    spaceStore: {
      addGrant: async (spaceId: string, instanceId: string, userId: string) => {
        await prisma.spaceBox.create({ data: { spaceId, instanceId, addedById: userId } });
      },
      recordEvent: async () => {},
    },
  };
});

const CAPABLE = ['chat-runner-v1', 'project-files-v1'];

describe.skipIf(!adminUrl)('moving a project\'s sessions into its Project files, against Postgres', () => {
  let sm: typeof import('./projectSessionMove');
  let pf: typeof import('./projectFiles');
  let prisma: typeof import('../db').prisma;
  let seq = 0;

  async function person(unix: string) {
    return prisma.user.create({
      data: { id: unix, googleId: `g-${unix}`, googleEmail: `${unix}@example.com`, unixUsername: unix, displayName: unix },
      select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true },
    });
  }
  async function project(userId: string, name: string) {
    return prisma.userProject.create({ data: { userId, name, nameKey: name.toLowerCase(), repoSetKey: `set-${++seq}` } });
  }
  async function box(userId: string) {
    const id = `box-${++seq}`;
    await prisma.instance.create({ data: { id, name: id, userId, status: 'ready', kind: 'ec2' } });
    return id;
  }
  async function space(name: string, ownerId: string) {
    const s = await prisma.space.create({ data: { name, createdById: ownerId } });
    await prisma.spaceMember.create({ data: { spaceId: s.id, userId: ownerId, role: 'owner', addedById: ownerId } });
    return s;
  }
  async function session(userId: string, boxId: string, userProjectId: string | null, spaceId: string) {
    const checkout = await prisma.project.create({ data: { userId, name: `c${++seq}`, kind: 'normal', instanceId: boxId, userProjectId } });
    return prisma.workstream.create({ data: { projectId: checkout.id, name: 'main', branch: 'main', spaceId, spaceFixedAt: new Date() } });
  }
  const spaceOf = async (id: string) => (await prisma.workstream.findUniqueOrThrow({ where: { id } })).spaceId;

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
    sm = await import('./projectSessionMove');
    pf = await import('./projectFiles');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('moves only the caller\'s own sessions of the project in that space, says what stays, and moves nothing twice', async () => {
    const ana = await person('ana');
    const bo = await person('bo');
    const termag = await project(ana.id, 'termag');
    const docs = await project(ana.id, 'docs');
    const old = await space('ana-space', ana.id);
    await prisma.spaceMember.create({ data: { spaceId: old.id, userId: bo.id, role: 'editor', addedById: ana.id } });
    const files = (await pf.ensureProjectFiles(termag.id, ana.id))!;
    const other = await space('ana-other', ana.id);
    const b1 = await box(ana.id);
    const b2 = await box(ana.id);
    const mine1 = await session(ana.id, b1, termag.id, old.id);
    const mine2 = await session(ana.id, b2, termag.id, old.id);
    const elsewhere = await session(ana.id, b1, termag.id, other.id);
    const docsOne = await session(ana.id, b1, docs.id, old.id);
    const noProject = await session(ana.id, b1, null, old.id);
    const run = await session(ana.id, b1, termag.id, old.id);
    const auto = await prisma.automation.create({ data: { projectId: (await prisma.workstream.findUniqueOrThrow({ where: { id: run.id } })).projectId, userId: ana.id, schedule: '0 * * * *', timezone: 'UTC', prompt: 'p', spaceName: old.name } });
    await prisma.automationRun.create({ data: { automationId: auto.id, trigger: 'schedule', state: 'done', workstreamId: run.id, scheduledFor: new Date() } });
    const bos = await session(bo.id, await box(bo.id), null, old.id);

    expect(await sm.countSessionMove(ana.id, termag.id, old.id)).toEqual({ sessions: 2, stay: { otherProjects: 2, automationRuns: 1, otherPeople: 1 } });
    // Bo can't move Ana's: his count of her project is nothing.
    expect((await sm.countSessionMove(bo.id, termag.id, old.id)).sessions).toBe(0);

    const grant = vi.fn(async () => {});
    expect(await sm.moveSessions(ana, termag.id, old.id, files.id, { grant })).toBe(2);
    expect(await spaceOf(mine1.id)).toBe(files.id);
    expect(await spaceOf(mine2.id)).toBe(files.id);
    for (const ws of [elsewhere, docsOne, noProject, run]) expect(await spaceOf(ws.id)).not.toBe(files.id);
    expect(await spaceOf(bos.id)).toBe(old.id);
    expect((await prisma.workstream.findUniqueOrThrow({ where: { id: mine1.id } })).spaceFixedAt).not.toBeNull();
    expect(grant).toHaveBeenCalledWith(ana, expect.arrayContaining([expect.objectContaining({ id: b1 }), expect.objectContaining({ id: b2 })]), termag.id);

    expect(await sm.moveSessions(ana, termag.id, old.id, files.id, { grant })).toBe(0);
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it('grants the Project files now to a moved session\'s connected, capable box, and leaves one not connected to its hello', async () => {
    const cy = await person('cy');
    const termag = await project(cy.id, 'termag');
    const old = await space('cy-space', cy.id);
    const files = (await pf.ensureProjectFiles(termag.id, cy.id))!;
    const up = await box(cy.id);
    const down = await box(cy.id);
    await session(cy.id, up, termag.id, old.id);
    await session(cy.id, down, termag.id, old.id);
    connected.agents.set(up, CAPABLE);
    expect(await sm.moveSessions(cy, termag.id, old.id, files.id)).toBe(2);
    expect(await prisma.spaceBox.findMany({ where: { spaceId: files.id }, select: { instanceId: true } })).toEqual([{ instanceId: up }]);
    // The not-connected box's hello grants it, by the path every session takes.
    connected.agents.set(down, CAPABLE);
    await pf.grantOnHello(cy, { id: down, name: down, kind: 'ec2', userId: cy.id }, CAPABLE);
    expect((await prisma.spaceBox.findMany({ where: { spaceId: files.id }, select: { instanceId: true } })).map(g => g.instanceId).sort()).toEqual([up, down].sort());
  });

  it('reads a space\'s memory.copy records over its whole history, and only that action (spaceStorePrisma eventsOfAction)', async () => {
    const { prismaSpaceStore } = await import('./spaces/spaceStorePrisma');
    const fy = await person('fy');
    const s = await space('fy-files', fy.id);
    await prisma.spaceEvent.create({ data: { spaceId: s.id, actorUserId: fy.id, action: 'memory.copy', path: '.termag/memory/a.md', note: '{"s":"x"}', at: new Date(0) } });
    await prisma.spaceEvent.create({ data: { spaceId: s.id, actorUserId: fy.id, action: 'file.put', path: '.termag/memory/b.md', note: 'copied from x:.termag/memory/b.md' } });
    expect(await prismaSpaceStore.eventsOfAction(s.id, 'memory.copy')).toEqual([{ path: '.termag/memory/a.md', note: '{"s":"x"}' }]);
  });

  it('moves nothing into a space that is no longer the project\'s Project files (checked in the write)', async () => {
    const gu = await person('gu');
    const termag = await project(gu.id, 'termag');
    const old = await space('gu-space', gu.id);
    const files = (await pf.ensureProjectFiles(termag.id, gu.id))!;
    const stale = await space('gu-stale', gu.id);
    const ws = await session(gu.id, await box(gu.id), termag.id, old.id);
    expect(await sm.moveSessions(gu, termag.id, old.id, stale.id, { grant: async () => {} })).toBe(0);
    expect(await spaceOf(ws.id)).toBe(old.id);
    expect(await sm.moveSessions(gu, termag.id, old.id, files.id, { grant: async () => {} })).toBe(1);
  });

  it('knows only the caller\'s own projects', async () => {
    const di = await person('di');
    const ed = await person('ed');
    const termag = await project(di.id, 'termag');
    expect(await sm.projectOf(ed.id, termag.id)).toBeNull();
    expect(await sm.projectOf(di.id, termag.id)).toMatchObject({ id: termag.id, name: 'termag', filesSpaceId: null });
  });
});
