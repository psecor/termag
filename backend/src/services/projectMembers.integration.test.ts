/**
 * Team projects T9-1 against a real Postgres: the leader's owner backfill
 * (backfillOwnerMembers) gives each project its creator's owner row, in
 * batches, is idempotent and makes one row under two concurrent runs, and
 * leaves a project whose creator's name for it is taken on the fallback; every
 * project createUserProject makes (+ New project, ensureUserProjects,
 * attachCheckout) has its owner row from the start; and the reads take a
 * project with no member rows as "its creator is the owner". The fakes can't
 * show the unique keys, ON CONFLICT or the NOT EXISTS of the backfill's query.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_project_members_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_project_members_${process.pid}$1`); });

describe.skipIf(!adminUrl)('project members against Postgres', () => {
  let prisma: typeof import('../db').prisma;
  let members: typeof import('./projectMembers');
  let up: typeof import('./userProjects');
  let seq = 0;

  async function user(id: string) {
    await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
  }

  /** A project as one made before T9-1: no member rows (written in SQL, as an older orchestrator would). */
  async function oldProject(userId: string, name = `Project ${++seq}`): Promise<string> {
    const id = `up-${String(++seq).padStart(4, '0')}`;
    await prisma.$executeRaw`INSERT INTO "user_projects" ("id", "userId", "name", "nameKey", "repoSetKey", "updatedAt")
      VALUES (${id}, ${userId}, ${name}, ${name.toLowerCase()}, '', now())`;
    return id;
  }

  const ownerRows = () => prisma.userProjectMember.findMany({ orderBy: { userProjectId: 'asc' } });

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
    members = await import('./projectMembers');
    up = await import('./userProjects');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    await prisma.userProjectMember.deleteMany();
    await prisma.userProject.deleteMany();
    await prisma.project.deleteMany();
    await prisma.user.deleteMany();
    await user('alice');
    await user('bob');
  });

  it('gives every project its creator as owner, in batches, and a second run writes nothing', async () => {
    const ids = [];
    for (let i = 0; i < 7; i++) ids.push(await oldProject(i % 2 ? 'bob' : 'alice'));
    expect(await prisma.userProjectMember.count()).toBe(0);

    expect(await members.backfillOwnerMembers(3)).toEqual({ created: 7, skipped: 0, synced: 0 });
    const rows = await ownerRows();
    expect(rows.map(r => r.userProjectId)).toEqual(ids);
    const projects = await prisma.userProject.findMany({ orderBy: { id: 'asc' } });
    for (const [i, r] of rows.entries()) {
      const p = projects[i];
      expect(r).toMatchObject({ userId: p.userId, role: 'owner', name: p.name, nameKey: p.nameKey, addedById: p.userId, renamedAt: null });
    }

    expect(await members.backfillOwnerMembers(3)).toEqual({ created: 0, skipped: 0, synced: 0 });
    expect(await prisma.userProjectMember.count()).toBe(7);
  });

  it('picks up only the projects a run missed, and makes one row per project under two runs at once', async () => {
    for (let i = 0; i < 5; i++) await oldProject('alice');
    await members.backfillOwnerMembers();
    for (let i = 0; i < 20; i++) await oldProject(i % 2 ? 'bob' : 'alice');

    const [a, b] = await Promise.all([members.backfillOwnerMembers(4), members.backfillOwnerMembers(4)]);
    expect(a.created + b.created).toBe(20);
    expect(a.skipped + b.skipped).toBe(0);
    expect(await prisma.userProjectMember.count()).toBe(25);
    const perProject = await prisma.userProjectMember.groupBy({ by: ['userProjectId'], _count: true });
    expect(perProject.every(g => g._count === 1)).toBe(true);
  });

  it('skips and counts a project whose creator already has a member row of that name, which then keeps the fallback', async () => {
    const mine = await oldProject('alice', 'Termag');
    // Not possible before T9-2: alice a member of bob's project under the name "Termag".
    const bobs = await oldProject('bob', 'Shared');
    await prisma.userProjectMember.create({ data: { userProjectId: bobs, userId: 'alice', role: 'editor', name: 'Termag', nameKey: 'termag', addedById: 'bob' } });

    expect(await members.backfillOwnerMembers()).toEqual({ created: 1, skipped: 1, synced: 0 });
    expect(await prisma.userProjectMember.findFirst({ where: { userProjectId: mine } })).toBeNull();
    expect(await members.projectMembers(mine)).toEqual([{ userId: 'alice', role: 'owner' }]);
    expect(await members.backfillOwnerMembers()).toEqual({ created: 0, skipped: 1, synced: 0 });
  });

  it('reads a project with no member rows as owned by its creator, and the rows once there are some', async () => {
    const id = await oldProject('alice');
    expect(await members.projectMembers(id)).toEqual([{ userId: 'alice', role: 'owner' }]);
    expect(await members.projectRole(id, 'alice')).toBe('owner');
    expect(await members.projectRole(id, 'bob')).toBeNull();

    await members.backfillOwnerMembers();
    await prisma.userProjectMember.create({ data: { userProjectId: id, userId: 'bob', role: 'viewer', name: 'x', nameKey: 'x', addedById: 'alice' } });
    expect(await members.projectMembers(id)).toEqual([{ userId: 'alice', role: 'owner' }, { userId: 'bob', role: 'viewer' }]);
    expect(await members.projectRole(id, 'bob')).toBe('viewer');
    expect(await members.projectMembers('no-such-project')).toEqual([]);
  });

  it('writes the owner row with every project createUserProject makes', async () => {
    const made = await up.createPersonUserProject('alice', { name: 'Docs', repoSetKey: '', repos: [] });
    expect(made.ok).toBe(true);
    const id = (made as { id: string }).id;
    expect(await prisma.userProjectMember.findMany({ where: { userProjectId: id } })).toEqual([
      expect.objectContaining({ userId: 'alice', role: 'owner', name: 'Docs', nameKey: 'docs', addedById: 'alice', renamedAt: null }),
    ]);

    // The backfill's path (ensureUserProjects) and a checkout's (attachCheckout) too.
    await prisma.project.create({ data: { userId: 'bob', name: 'c1', kind: 'normal', layout: 'repo', repoUrl: 'https://github.com/example-org/termag.git' } });
    expect(await up.ensureUserProjects('bob')).toEqual({ attached: 1, created: 1 });
    const c2 = await prisma.project.create({ data: { userId: 'bob', name: 'c2', kind: 'normal', layout: 'repo', repoUrl: 'https://github.com/example-org/webapp.git' } });
    await up.attachCheckout('bob', c2.id);
    const bobs = await prisma.userProject.findMany({ where: { userId: 'bob' }, include: { members: true } });
    expect(bobs).toHaveLength(2);
    for (const p of bobs) expect(p.members).toEqual([expect.objectContaining({ userId: 'bob', role: 'owner', name: p.name, nameKey: p.nameKey })]);

    expect(await members.backfillOwnerMembers()).toEqual({ created: 0, skipped: 0, synced: 0 });
  });

  it('brings a creator row an older process left behind back to its project\'s name, and leaves one they renamed', async () => {
    const id = await oldProject('alice', 'Termag');
    const other = await oldProject('alice', 'Docs');
    await members.backfillOwnerMembers();
    // Renames by an orchestrator that doesn't know the table: the projects change, the rows don't.
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Termag web', "nameKey" = 'termag web' WHERE "id" = ${id}`;
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Notes', "nameKey" = 'notes' WHERE "id" = ${other}`;
    await prisma.userProjectMember.updateMany({ where: { userProjectId: other }, data: { name: 'My docs', nameKey: 'my docs', renamedAt: new Date() } });

    expect(await members.backfillOwnerMembers()).toEqual({ created: 0, skipped: 0, synced: 1 });
    expect(await prisma.userProjectMember.findFirstOrThrow({ where: { userProjectId: id } })).toMatchObject({ name: 'Termag web', nameKey: 'termag web' });
    expect(await prisma.userProjectMember.findFirstOrThrow({ where: { userProjectId: other } })).toMatchObject({ name: 'My docs', nameKey: 'my docs' });
    expect(await members.backfillOwnerMembers()).toEqual({ created: 0, skipped: 0, synced: 0 });
  });

  it('repairs stale creator rows whose new names are each other\'s old ones, and keeps a row whose new name another row holds', async () => {
    const a = await oldProject('alice', 'Termag');
    const b = await oldProject('alice', 'Docs');
    const c = await oldProject('alice', 'Notes');
    await members.backfillOwnerMembers();
    // An older orchestrator swapped two names and moved a third: in any one order, a row lands on a name another still holds.
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'tmp', "nameKey" = 'tmp' WHERE "id" = ${a}`;
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Termag', "nameKey" = 'termag' WHERE "id" = ${b}`;
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Docs', "nameKey" = 'docs' WHERE "id" = ${a}`;
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Shared', "nameKey" = 'shared' WHERE "id" = ${c}`;
    // alice is in bob's project under the name "Shared" (a member row T9-2 writes).
    const bobs = await oldProject('bob', 'Bobs');
    await prisma.userProjectMember.create({ data: { userProjectId: bobs, userId: 'alice', role: 'editor', name: 'Shared', nameKey: 'shared', addedById: 'bob' } });

    expect(await members.backfillOwnerMembers()).toEqual({ created: 1, skipped: 0, synced: 2 });
    const name = async (id: string) => (await prisma.userProjectMember.findFirstOrThrow({ where: { userProjectId: id, userId: 'alice' } })).nameKey;
    expect([await name(a), await name(b), await name(c)]).toEqual(['docs', 'termag', 'notes']);
    // And a create still goes through for her.
    expect((await up.createPersonUserProject('alice', { name: 'Fresh', repoSetKey: '', repos: [] })).ok).toBe(true);
    expect(await members.backfillOwnerMembers()).toEqual({ created: 0, skipped: 0, synced: 0 });
  });

  it('gives a stale row its new name before another stale row falls back to it as its old one', async () => {
    const a = await oldProject('alice', 'Termag');
    const b = await oldProject('alice', 'Docs');
    await members.backfillOwnerMembers();
    // a (first in id order) moved to a name alice's row in bob's project holds; b took a's old name.
    const bobs = await oldProject('bob', 'Bobs');
    await prisma.userProjectMember.create({ data: { userProjectId: bobs, userId: 'alice', role: 'editor', name: 'Shared', nameKey: 'shared', addedById: 'bob' } });
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Shared', "nameKey" = 'shared' WHERE "id" = ${a}`;
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Termag', "nameKey" = 'termag' WHERE "id" = ${b}`;

    expect(await members.backfillOwnerMembers()).toEqual({ created: 1, skipped: 0, synced: 1 });
    const name = async (id: string) => (await prisma.userProjectMember.findFirstOrThrow({ where: { userProjectId: id, userId: 'alice' } })).nameKey;
    expect([await name(a), await name(b)]).toEqual(['termag 2', 'termag']);
    // b's old name is free again.
    expect((await up.createPersonUserProject('alice', { name: 'Docs', repoSetKey: '', repos: [] })).ok).toBe(true);
  });

  it('lets a person take a name a stale creator row still holds', async () => {
    const id = await oldProject('alice', 'Termag');
    await members.backfillOwnerMembers();
    await prisma.$executeRaw`UPDATE "user_projects" SET "name" = 'Termag web', "nameKey" = 'termag web' WHERE "id" = ${id}`;

    const made = await up.createPersonUserProject('alice', { name: 'Termag', repoSetKey: '', repos: [] });
    expect(made.ok).toBe(true);
    const rows = await prisma.userProjectMember.findMany({ where: { userId: 'alice' }, orderBy: { nameKey: 'asc' } });
    expect(rows.map(r => [r.userProjectId === id ? 'old' : 'new', r.nameKey])).toEqual([['new', 'termag'], ['old', 'termag web']]);
  });

  it('waits for a rename holding the person\'s lock, so the row it writes has the new name', async () => {
    const id = await oldProject('alice', 'Termag');
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>(r => { locked = r; });
    // A rename as routes/userProjectWrites.ts makes it: the person's lock, then the project's name.
    const rename = prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'user-projects:alice'}))`;
      locked();
      await held;
      await tx.userProject.update({ where: { id }, data: { name: 'Termag web', nameKey: 'termag web' } });
    });
    await lockTaken;
    const backfill = members.backfillOwnerMembers();
    await new Promise(r => setTimeout(r, 500));
    release();
    await rename;
    expect(await backfill).toMatchObject({ created: 1, skipped: 0 });
    expect(await prisma.userProjectMember.findFirstOrThrow({ where: { userProjectId: id } })).toMatchObject({ name: 'Termag web', nameKey: 'termag web' });
  });

  it('drops the member rows with their project', async () => {
    const id = await oldProject('alice');
    await members.backfillOwnerMembers();
    await prisma.userProject.delete({ where: { id } });
    expect(await prisma.userProjectMember.count()).toBe(0);
  });
});
