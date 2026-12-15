/**
 * Who may use each /api/user-projects route on a team project (the team-projects
 * design §6, T9-3), against a real Postgres, through the real routers and the
 * real sign-in middleware. Each route is called by an owner who didn't make the
 * project, an editor, a viewer, a person who isn't a member, and a box of the
 * owner's (its own agent token). A non-member gets 404 everywhere, so a
 * project's name doesn't leak; a member below the route's role gets 403; a box
 * reads what its owner reads and changes nothing (the writes are sign-in only).
 *
 * Stood in for: the flags (all on), the token check and the box binding (a
 * `box-<user>` bearer is that user's box), and the icon looks (they ask GitHub).
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import type { Server } from 'http';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_user_project_access_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_user_project_access_${process.pid}$1`); });

vi.mock('../services/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async () => true),
}));
vi.mock('../services/multiRepoFlag', async (importOriginal) => ({ ...(await importOriginal<typeof import('../services/multiRepoFlag')>()), multiRepoEnabled: vi.fn(async () => true) }));
vi.mock('../services/projectIconRefresh', () => ({
  refreshDueIconsInBackground: vi.fn(async () => undefined), refreshForPicker: vi.fn(async () => undefined), lastBestIcon: vi.fn(() => undefined),
}));
// A `box-<user>` bearer is a box of that user's, with the scope the agent routes take.
vi.mock('./agentTokens', () => ({
  validateAgentToken: vi.fn(async (raw: string) => {
    if (!raw.startsWith('box-')) return null;
    const { prisma } = await import('../db');
    const user = await prisma.user.findUnique({ where: { id: raw.slice(4) } });
    return user ? { user, token: { scope: 'agent' }, instance: { id: `box-of-${user.id}` } } : null;
  }),
}));
vi.mock('../services/boxSourceBinding', () => ({ bindDirectRequest: vi.fn(async () => ({ ok: true })) }));
vi.mock('../services/admin/adminAccess', () => ({ touchLastSeen: vi.fn() }));

type Caller = 'owner' | 'editor' | 'viewer' | 'stranger' | 'box';
const CALLERS: Caller[] = ['owner', 'editor', 'viewer', 'stranger', 'box'];
/** The people: alice made the project; olga is an owner she added. */
const PERSON: Record<Exclude<Caller, 'box'>, string> = { owner: 'olga', editor: 'eddie', viewer: 'vera', stranger: 'nora' };

interface Row {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  /** The status each caller gets. */
  want: Record<Caller, number>;
}

const P = 'up-team';
const ROUTES: Row[] = [
  { method: 'GET', path: `/${P}`, want: { owner: 200, editor: 200, viewer: 200, stranger: 404, box: 200 } },
  { method: 'GET', path: `/${P}/archive-plan`, want: { owner: 200, editor: 403, viewer: 403, stranger: 404, box: 401 } },
  { method: 'PATCH', path: `/${P}`, body: { name: 'Termag web' }, want: { owner: 200, editor: 403, viewer: 403, stranger: 404, box: 401 } },
  { method: 'PATCH', path: `/${P}`, body: { archived: true }, want: { owner: 200, editor: 403, viewer: 403, stranger: 404, box: 401 } },
  { method: 'POST', path: `/${P}/repos`, body: { url: 'https://github.com/example-org/webapp' }, want: { owner: 200, editor: 200, viewer: 403, stranger: 404, box: 401 } },
  { method: 'DELETE', path: `/${P}/repos/example-org/termag`, want: { owner: 200, editor: 200, viewer: 403, stranger: 404, box: 401 } },
  { method: 'POST', path: `/${P}/files`, want: { owner: 200, editor: 200, viewer: 403, stranger: 404, box: 401 } },
  { method: 'GET', path: `/${P}/icons`, want: { owner: 200, editor: 200, viewer: 403, stranger: 404, box: 401 } },
  { method: 'PUT', path: `/${P}/icon`, body: { choice: 'letter' }, want: { owner: 200, editor: 200, viewer: 403, stranger: 404, box: 401 } },
  { method: 'GET', path: `/${P}/members`, want: { owner: 200, editor: 200, viewer: 200, stranger: 404, box: 401 } },
  { method: 'POST', path: `/${P}/members`, body: { email: 'nora@example.com', role: 'viewer' }, want: { owner: 201, editor: 403, viewer: 403, stranger: 404, box: 401 } },
  { method: 'PATCH', path: `/${P}/members/me`, body: { name: 'Our termag' }, want: { owner: 200, editor: 200, viewer: 200, stranger: 404, box: 401 } },
  { method: 'PATCH', path: `/${P}/members/vera`, body: { role: 'editor' }, want: { owner: 200, editor: 403, viewer: 403, stranger: 404, box: 401 } },
];

describe.skipIf(!adminUrl)('who may use each /api/user-projects route on a team project', () => {
  let prisma: typeof import('../db').prisma;
  let server: Server;
  let base = '';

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
    const express = (await import('express')).default;
    const { userProjectsRouter } = await import('./userProjects');
    const app = express();
    app.use(express.json());
    // The session: `x-user` is who is signed in (the real middleware reads req.user, as passport sets it).
    app.use(async (req, _res, next) => {
      const id = req.header('x-user');
      if (id) req.user = (await prisma.user.findUnique({ where: { id } })) as Express.User;
      next();
    });
    app.use('/api/user-projects', userProjectsRouter());
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/user-projects`;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "users", "user_projects", "spaces" CASCADE');
    for (const id of ['alice', ...Object.values(PERSON)]) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
    }
    await prisma.userProject.create({
      data: {
        id: P, userId: 'alice', name: 'Termag', nameKey: 'termag', repoSetKey: 'example-org/termag', origin: 'person', teamAt: new Date(),
        repos: { create: [{ repoKey: 'example-org/termag', url: 'https://github.com/example-org/termag', position: 0 }] },
        members: {
          create: [
            { userId: 'alice', role: 'owner', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
            { userId: 'olga', role: 'owner', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
            { userId: 'eddie', role: 'editor', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
            { userId: 'vera', role: 'viewer', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
          ],
        },
      },
    });
  });

  async function call(caller: Caller, row: Row): Promise<number> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (caller === 'box') headers.authorization = 'Bearer box-olga';
    else headers['x-user'] = PERSON[caller];
    const res = await fetch(`${base}${row.path}`, { method: row.method, headers, body: row.body === undefined ? undefined : JSON.stringify(row.body) });
    return res.status;
  }

  for (const row of ROUTES) {
    for (const caller of CALLERS) {
      it(`${row.method} ${row.path}${row.body ? ` ${JSON.stringify(row.body)}` : ''} as ${caller === 'box' ? "the owner's box" : `the ${caller}`}: ${row.want[caller]}`, async () => {
        expect(await call(caller, row)).toBe(row.want[caller]);
      });
    }
  }

  it('lists the team project for each member, with their role and their own name for it, and not for anyone else', async () => {
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: P, userId: 'vera' } }, data: { name: 'Our termag', nameKey: 'our termag', renamedAt: new Date() } });
    const list = async (headers: Record<string, string>) =>
      ((await (await fetch(base, { headers })).json()) as { projects: Array<{ id: string; name: string; role: string; team: boolean; members: number }> }).projects;
    expect(await list({ 'x-user': 'olga' })).toEqual([expect.objectContaining({ id: P, name: 'Termag', role: 'owner', team: true, members: 4 })]);
    expect(await list({ 'x-user': 'eddie' })).toEqual([expect.objectContaining({ id: P, role: 'editor' })]);
    expect(await list({ 'x-user': 'vera' })).toEqual([expect.objectContaining({ id: P, name: 'Our termag', role: 'viewer' })]);
    expect(await list({ 'x-user': 'nora' })).toEqual([]);
    expect(await list({ authorization: 'Bearer box-vera' })).toEqual([expect.objectContaining({ id: P, role: 'viewer' })]);
  });

  it('checks a non-creator owner\'s rename against the creator\'s names, and renames it for every member who hasn\'t', async () => {
    await prisma.userProject.create({ data: { id: 'up-alices', userId: 'alice', name: 'Docs', nameKey: 'docs', repoSetKey: '', origin: 'person' } });
    const patch = (name: string) => fetch(`${base}/${P}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user': 'olga' }, body: JSON.stringify({ name }) });
    const taken = await patch('docs');
    expect(taken.status).toBe(409);
    // Nothing of the creator's own project beyond that the name is taken: not its id, its exact name or whether it's archived (Devin).
    const body = await taken.json() as Record<string, unknown>;
    expect(body).toEqual({ code: 'user_project_name_taken', field: 'name', error: "The project's creator already has a project called docs" });
    expect((await patch('Termag web')).status).toBe(200);
    const rows = await prisma.userProjectMember.findMany({ where: { userProjectId: P }, orderBy: { userId: 'asc' } });
    expect(rows.map(r => [r.userId, r.name])).toEqual([['alice', 'Termag web'], ['eddie', 'Termag web'], ['olga', 'Termag web'], ['vera', 'Termag web']]);
  });

  it("lets its creator rename or archive it only while they're an owner: demoted, a 403; removed, a 404 (Devin, #2660)", async () => {
    const patch = (body: object) => fetch(`${base}/${P}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user': 'alice' }, body: JSON.stringify(body) });
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: P, userId: 'alice' } }, data: { role: 'editor' } });
    expect((await patch({ name: 'Mine now' })).status).toBe(403);
    expect((await patch({ archived: true })).status).toBe(403);
    await prisma.userProjectMember.delete({ where: { userProjectId_userId: { userProjectId: P, userId: 'alice' } } });
    expect((await patch({ name: 'Mine now' })).status).toBe(404);
    const row = await prisma.userProject.findUniqueOrThrow({ where: { id: P } });
    expect([row.name, row.archivedAt]).toEqual(['Termag', null]);
  });

  it("renames nothing when an owner sends back their own name for the project", async () => {
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: P, userId: 'olga' } }, data: { name: 'Termag (team)', nameKey: 'termag (team)' } });
    const patch = (name: string) => fetch(`${base}/${P}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user': 'olga' }, body: JSON.stringify({ name }) });
    const same = await patch('Termag (team)');
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ name: 'Termag (team)' });
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: P } })).name).toBe('Termag');
    expect((await prisma.userProjectMember.findMany({ where: { userProjectId: P }, orderBy: { userId: 'asc' } })).map(r => r.name))
      .toEqual(['Termag', 'Termag', 'Termag (team)', 'Termag']);
  });

  it("takes the project's shared name as an owner's own when their suffixed name is renamed to it, or says why not (review)", async () => {
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: P, userId: 'olga' } }, data: { name: 'Termag (team)', nameKey: 'termag (team)', renamedAt: null } });
    const patch = (name: string) => fetch(`${base}/${P}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user': 'olga' }, body: JSON.stringify({ name }) });
    const olgas = async () => (await prisma.userProjectMember.findUniqueOrThrow({ where: { userProjectId_userId: { userProjectId: P, userId: 'olga' } } })).name;
    // Her own project holds the name: a 409 that says so, nothing renamed.
    const mine = await prisma.userProject.create({ data: { userId: 'olga', name: 'Termag', nameKey: 'termag', repoSetKey: 'other' } });
    const refused = await patch('Termag');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'user_project_name_taken', field: 'name', error: 'You already have a project called Termag' });
    expect(await olgas()).toBe('Termag (team)');
    // Once it's free, the shared name becomes hers.
    await prisma.userProject.update({ where: { id: mine.id }, data: { name: 'Elsewhere', nameKey: 'elsewhere' } });
    const taken = await patch('Termag');
    expect(taken.status).toBe(200);
    expect(await taken.json()).toMatchObject({ name: 'Termag' });
    expect(await olgas()).toBe('Termag');
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: P } })).name).toBe('Termag');
  });

  it("answers an owner's unarchive 503 busy once the archive sweep has held the project's lock past the wait (Bugbot)", async () => {
    const writes = await import('./userProjectWrites');
    await prisma.userProject.update({ where: { id: P }, data: { archivedAt: new Date() } });
    const was = writes.UNARCHIVE_LOCK_WAIT.ms;
    writes.UNARCHIVE_LOCK_WAIT.ms = 300;
    const holder = new Client({ connectionString: dbUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`user-projects:p:${P}`]);
      const res = await Promise.race([
        fetch(`${base}/${P}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user': 'olga' }, body: JSON.stringify({ archived: false }) })
          .then(async r => ({ status: r.status, body: await r.json() as { code?: string } })),
        new Promise(r => setTimeout(() => r('waiting'), 3000)),
      ]);
      expect(res).toMatchObject({ status: 503, body: { code: 'user_projects_unavailable' } });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      writes.UNARCHIVE_LOCK_WAIT.ms = was;
    }
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: P } })).archivedAt).not.toBeNull();
  }, 20_000);

  it('gives a viewer the Project files an editor made, and never makes them for a viewer', async () => {
    const files = (who: string) => fetch(`${base}/${P}/files`, { method: 'POST', headers: { 'x-user': who } });
    expect((await files('vera')).status).toBe(403);
    expect(await prisma.space.count()).toBe(0);
    expect((await files('eddie')).status).toBe(200);
    const viewed = await files('vera');
    expect(viewed.status).toBe(200);
    const space = await prisma.space.findFirstOrThrow({ include: { members: { orderBy: { userId: 'asc' } } } });
    expect(space.name).toBe('alice-termag');
    expect((await viewed.json()).filesSpace).toEqual({ name: space.name });
    // Made by an editor, it holds the project's members at their roles: its owners own it.
    expect(space.members.map(m => [m.userId, m.role])).toEqual([['alice', 'owner'], ['eddie', 'editor'], ['olga', 'owner'], ['vera', 'viewer']]);
  });
});
