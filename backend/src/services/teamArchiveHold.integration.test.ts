/**
 * A checkout of an archived team project stays archived (services/teamArchiveHold.ts) against a real Postgres:
 * a chat's reopen and Lab's PATCH refuse it with 409 team_project_archived before anything else, and once an
 * owner unarchives the project the same checkout reopens. A personal project's archive holds nothing.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import { vi } from 'vitest';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_team_archive_hold_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_team_archive_hold_${process.pid}$1`); });

const T = 'up-team';

describe.skipIf(!adminUrl)('an archived team project holds its checkouts archived', () => {
  let prisma: typeof import('../db').prisma;
  let hold: typeof import('./teamArchiveHold');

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
    hold = await import('./teamArchiveHold');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "users", "user_projects", "projects" CASCADE');
    for (const id of ['alice', 'eddie']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
    }
    await prisma.userProject.create({
      data: {
        id: T, userId: 'alice', name: 'Termag', nameKey: 'termag', repoSetKey: '', origin: 'person', teamAt: new Date(), archivedAt: new Date(),
        members: { create: [
          { userId: 'alice', role: 'owner', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
          { userId: 'eddie', role: 'editor', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
        ] },
      },
    });
    // eddie's chat, archived by the owner's sweep.
    await prisma.project.create({ data: {
      id: 'c-eddie', userId: 'eddie', name: 'c-eddie', kind: 'normal', layout: 'repo', archived: true, userProjectId: T,
    } });
    await prisma.workstream.create({ data: { id: 'w-eddie', name: 'main', branch: 'main', projectId: 'c-eddie' } });
    await prisma.workflow.create({ data: { projectId: 'c-eddie', workstreamId: 'w-eddie', type: 'agent', provider: 'claude-chat' } });
  });

  const eddie = async () => (await prisma.user.findUniqueOrThrow({ where: { id: 'eddie' } })) as Express.User;
  const archived = async () => (await prisma.project.findUniqueOrThrow({ where: { id: 'c-eddie' } })).archived;

  it("refuses a chat's reopen while its team project is archived, and reopens it once an owner brings the project back (Devin)", async () => {
    const { reopenChatFor } = await import('../routes/chats');
    expect(await reopenChatFor(await eddie(), 'c-eddie')).toMatchObject({ status: 409, body: { code: 'team_project_archived', error: 'Termag is archived: its sessions reopen once an owner unarchives it' } });
    expect(await archived()).toBe(true);
    expect(await hold.unarchiveUnlessHeld('c-eddie', { archived: false })).toMatchObject({ code: 'team_project_archived' });
    expect(await archived()).toBe(true);
    await prisma.userProject.update({ where: { id: T }, data: { archivedAt: null } });
    expect(await hold.teamArchiveHold('c-eddie')).toBeNull();
    expect(await hold.unarchiveUnlessHeld('c-eddie', { archived: false })).toBeNull();
    expect(await archived()).toBe(false);
  });

  it("refuses Lab's unarchive the same way (Devin)", async () => {
    const express = (await import('express')).default;
    const { projectsRouter } = await import('../routes/projects');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 'eddie' } as Express.User; next(); });
    app.use('/api/projects', projectsRouter());
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/c-eddie`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: false }) })
      .then(async r => ({ status: r.status, body: await r.json() as { code?: string } }));
    server.close();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('team_project_archived');
    expect(await archived()).toBe(true);
  });

  it("leaves a held checkout on another box out of a plain create's un-archive, so the create makes a new one (Devin)", async () => {
    const { archivedLookups } = await import('./repoCreate');
    await prisma.project.update({ where: { id: 'c-eddie' }, data: { name: 'Termag' } });
    const found = async () => {
      for (const where of archivedLookups(false, 'box-b')) {
        const p = await prisma.project.findFirst({ where: { userId: 'eddie', name: 'Termag', ...where } });
        if (p) return p.id;
      }
      return null;
    };
    expect(await found()).toBeNull();
    // The original stays archived, held by its team project.
    expect(await archived()).toBe(true);
    await prisma.userProject.update({ where: { id: T }, data: { archivedAt: null } });
    expect(await found()).toBe('c-eddie');
  });

  it("answers 503 busy, not a 500, when the sweep holds the project's lock past the wait (Bugbot)", async () => {
    const holder = new Client({ connectionString: dbUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`user-projects:p:${T}`]);
      expect(await hold.unarchiveUnlessHeld('c-eddie', { archived: false }, 500))
        .toMatchObject({ status: 503, code: 'user_projects_unavailable' });
      expect(await archived()).toBe(true);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });

  it("holds nothing under a personal project's archive", async () => {
    await prisma.userProject.update({ where: { id: T }, data: { teamAt: null } });
    expect(await hold.teamArchiveHold('c-eddie')).toBeNull();
  });
});
