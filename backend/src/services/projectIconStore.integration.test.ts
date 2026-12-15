/**
 * Project icons' rows against a real Postgres:
 * the same image is one row, an icon is served and chosen only by its owner, an
 * upload nothing shows is deleted, and a deleted image leaves its project
 * automatic.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_project_icons_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_project_icons_${process.pid}$1`); });

/** A distinct PNG per tag (the signature, then the tag): enough for the sniff, and a hash of its own. */
const img = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);

describe.skipIf(!adminUrl)('project icons against Postgres', () => {
  let store: typeof import('./projectIconStore');
  let views: typeof import('./userProjectViews');
  let prisma: typeof import('../db').prisma;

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
    store = await import('./projectIconStore');
    views = await import('./userProjectViews');
    for (const id of ['own', 'pal']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
    }
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const project = (userId: string, name: string, repoKey = 'e2e-org/sample') => prisma.userProject.create({
    data: {
      userId, name, nameKey: name.toLowerCase(), repoSetKey: repoKey,
      repos: { create: [{ repoKey, url: `https://github.com/${repoKey}` }] },
    },
    select: { id: true },
  });

  const session = async (name: string) => {
    const checkout = await prisma.project.create({ data: { userId: 'own', name } });
    return prisma.workstream.create({ data: { projectId: checkout.id, name: 'main', branch: 'main' } });
  };

  it('sets and clears session icons, rejects foreign icons and checks session ownership', async () => {
    const ws = await session('session-choice');
    const saved = await store.saveUpload('own', img('session-choice'));
    const foreign = await store.saveUpload('pal', img('foreign-session-choice'));
    if (!saved.ok || !foreign.ok) throw new Error('upload failed');
    const plan = { ok: true as const, iconChoice: 'image', iconId: saved.id };
    expect((await store.setSessionIcon('pal', ws.projectId, 'main', plan)).status).toBe(404);
    expect((await store.setSessionIcon('own', ws.projectId, 'main', { ...plan, iconId: foreign.id })).status).toBe(404);
    expect((await store.setSessionIcon('own', ws.projectId, 'main', plan)).status).toBe(200);
    expect((await prisma.workstream.findUniqueOrThrow({ where: { id: ws.id } })).iconId).toBe(saved.id);
    expect((await store.setSessionIcon('own', ws.projectId, 'main', { ok: true, iconChoice: 'emoji', iconEmoji: '🚀', iconId: null })).status).toBe(200);
    expect(await prisma.projectIcon.findUnique({ where: { id: saved.id } })).toBeNull();
    expect((await prisma.workstream.findUniqueOrThrow({ where: { id: ws.id } })).iconEmoji).toBe('🚀');
    await store.setSessionIcon('own', ws.projectId, 'main', { ok: true, iconChoice: null, iconId: null });
    expect(await prisma.workstream.findUnique({ where: { id: ws.id } })).toMatchObject({ iconId: null, iconChoice: null, iconEmoji: null });
  });

  it.each([
    ['session', 'session'], ['project', 'session'], ['session', 'project'], ['project', 'project'],
  ] as const)('keeps an icon when %s cleanup races an in-flight %s reference', async (cleanup, reference) => {
    const tag = `${cleanup}-${reference}`;
    const saved = await store.saveUpload('own', img(tag));
    if (!saved.ok) throw new Error('upload failed');
    const ws = await session(`cleanup-${tag}`);
    const p = await project('own', `Cleanup ${tag}`, `e2e-org/cleanup-${tag}`);
    if (cleanup === 'session') await prisma.workstream.update({ where: { id: ws.id }, data: { iconId: saved.id, iconChoice: 'image' } });
    else await prisma.userProject.update({ where: { id: p.id }, data: { iconId: saved.id, iconChoice: 'image' } });
    const targetWs = await session(`reference-${tag}`);
    const targetProject = await project('own', `Reference ${tag}`, `e2e-org/reference-${tag}`);
    const concurrent = new Client({ connectionString: dbUrl });
    await concurrent.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await concurrent.query('BEGIN');
      await concurrent.query('SELECT id FROM project_icons WHERE id = $1 FOR UPDATE', [saved.id]);
      const plan = { ok: true as const, iconChoice: null, iconId: null };
      const clearing = cleanup === 'session'
        ? store.setSessionIcon('own', ws.projectId, 'main', plan)
        : store.setProjectIcon('own', p.id, plan);
      pending = clearing;
      await vi.waitFor(async () => {
        await concurrent.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await concurrent.query(`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%project_icons%' AND pid <> pg_backend_pid()
        ) AS waiting`);
        expect(rows[0].waiting).toBe(true);
      }, { timeout: 2000 });
      if (reference === 'session') await concurrent.query('UPDATE workstreams SET "iconChoice" = \'image\', "iconId" = $1 WHERE id = $2', [saved.id, targetWs.id]);
      else await concurrent.query('UPDATE user_projects SET "iconChoice" = \'image\', "iconId" = $1 WHERE id = $2', [saved.id, targetProject.id]);
      await concurrent.query('COMMIT');
      expect((await clearing).status).toBe(200);
      expect(await prisma.projectIcon.findUnique({ where: { id: saved.id } })).not.toBeNull();
      const target = reference === 'session'
        ? await prisma.workstream.findUniqueOrThrow({ where: { id: targetWs.id } })
        : await prisma.userProject.findUniqueOrThrow({ where: { id: targetProject.id } });
      expect(target.iconId).toBe(saved.id);
    } finally {
      await concurrent.query('ROLLBACK');
      await concurrent.end();
      await pending?.catch(() => {});
    }
  });

  it('stores an image once per repository, and reads it only for its owner', async () => {
    const a = await store.saveIcon('own', { data: img('red'), repoKey: 'e2e-org/sample', path: 'public/favicon.png' });
    const again = await store.saveIcon('own', { data: img('red'), repoKey: 'e2e-org/sample', path: 'static/favicon.png' });
    expect(a.ok && again.ok && a.id === again.id).toBe(true);
    expect(await prisma.projectIcon.count({ where: { userId: 'own', repoKey: 'e2e-org/sample' } })).toBe(1);
    const id = a.ok ? a.id : '';
    const row = await prisma.projectIcon.findUniqueOrThrow({ where: { id } });
    expect([row.userId, row.mimeType]).toEqual(['own', 'image/png']);
    // Only its owner's reads name it: another person's picker for the same repository lists none.
    expect((await store.repoIcons('pal', [{ repoKey: 'e2e-org/sample' }]))[0].candidates).toEqual([]);
    expect((await store.saveIcon('own', { data: Buffer.from('<svg><script>1</script></svg>') })).ok).toBe(false); // not an image it takes
  });

  it('round trips emoji and clears it when another choice is saved', async () => {
    const p = await project('own', 'Emoji', 'e2e-org/emoji');
    await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'emoji', iconId: null, iconEmoji: '🚀' });
    expect((await store.projectIconsFor('own', p.id))).toMatchObject({ choice: 'emoji', emoji: '🚀' });
    expect((await views.userProjectViewFor('own', p.id))?.icon).toMatchObject({ choice: 'emoji', emoji: '🚀' });
    await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'letter', iconId: null });
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: p.id } })).iconEmoji).toBeNull();
  });

  it("chooses an image only of the caller's own, and the view says so", async () => {
    const p = await project('own', 'Sample');
    const mine = await store.saveIcon('own', { data: img('blue'), repoKey: 'e2e-org/sample', path: 'favicon.png' });
    const theirs = await store.saveIcon('pal', { data: img('green'), repoKey: 'e2e-org/sample', path: 'favicon.png' });
    if (!mine.ok || !theirs.ok) throw new Error('save failed');
    expect((await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'image', iconId: theirs.id })).status).toBe(404);
    expect((await store.setProjectIcon('pal', p.id, { ok: true, iconChoice: 'letter', iconId: null })).status).toBe(404);
    expect((await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'image', iconId: mine.id })).status).toBe(200);
    expect((await views.userProjectViewFor('own', p.id))?.icon).toMatchObject({ choice: 'image', imageId: mine.id });
    const picker = await store.projectIconsFor('own', p.id);
    expect(picker?.choice).toBe('image');
    expect(picker?.repos[0].candidates.map(c => c.path).sort()).toEqual(['favicon.png', 'public/favicon.png']);
    expect(picker?.repos[0].candidates.every(c => c.src.startsWith('data:image/png;base64,'))).toBe(true);
    // The project list carries the chosen image inline, as a data: URI.
    expect((await views.userProjectViewFor('own', p.id))?.icon.src).toBe(`data:image/png;base64,${img('blue').toString('base64')}`);
    expect(await store.projectIconsFor('pal', p.id)).toBeNull();
  });

  it('deletes an upload once no project shows it, and an image gone leaves its project automatic', async () => {
    const p = await project('own', 'Uploads', 'e2e-org/other');
    // An image of no repository (repoKey ""): what an upload stores (POST /icons, a later step).
    const up = await store.saveIcon('own', { data: img('purple') });
    if (!up.ok) throw new Error('upload failed');
    await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'image', iconId: up.id });
    expect((await store.projectIconsFor('own', p.id))?.upload?.id).toBe(up.id);
    // Choosing the letters drops the upload nothing else shows.
    await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'letter', iconId: null });
    expect(await prisma.projectIcon.findUnique({ where: { id: up.id } })).toBeNull();

    // A detected icon deleted under a project that shows it: automatic again, the repository's pointer cleared too.
    const fav = await store.saveIcon('own', { data: img('teal'), repoKey: 'e2e-org/other', path: 'favicon.png' });
    if (!fav.ok) throw new Error('save failed');
    await prisma.userProjectRepo.updateMany({ where: { userProjectId: p.id }, data: { iconId: fav.id } });
    await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'image', iconId: fav.id });
    await prisma.projectIcon.delete({ where: { id: fav.id } });
    const view = await views.userProjectViewFor('own', p.id);
    expect(view?.icon).toEqual({ choice: 'auto', imageId: null, src: null });
    expect(view?.repos[0].iconId).toBeNull();
  });
  it('keeps uploads referenced by sessions during both cleanup paths and clears a deleted FK', async () => {
    const p = await project('own', 'Session icons', 'e2e-org/session-icons');
    const saved = await store.saveUpload('own', img('session-icon'));
    if (!saved.ok) throw new Error('upload failed');
    const checkout = await prisma.project.create({ data: { userId: 'own', name: 'session-icons' } });
    const ws = await prisma.workstream.create({ data: { projectId: checkout.id, name: 'main', branch: 'main', iconChoice: 'image', iconId: saved.id } });
    await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'image', iconId: saved.id });
    await store.setProjectIcon('own', p.id, { ok: true, iconChoice: 'letter', iconId: null });
    expect(await prisma.projectIcon.findUnique({ where: { id: saved.id } })).not.toBeNull();
    await prisma.projectIcon.update({ where: { id: saved.id }, data: { createdAt: new Date(Date.now() - 2 * 86_400_000) } });
    expect((await store.saveUpload('own', img('next-session-icon'))).ok).toBe(true);
    expect(await prisma.projectIcon.findUnique({ where: { id: saved.id } })).not.toBeNull();
    await prisma.projectIcon.delete({ where: { id: saved.id } });
    expect((await prisma.workstream.findUniqueOrThrow({ where: { id: ws.id } })).iconId).toBeNull();
  });

  it("takes rasters only as uploads, and deletes a person's old uploads nothing shows at their next one", async () => {
    // An ICO is an icon the repositories may have, but not an upload; an SVG isn't an image the store takes at all.
    expect(await store.saveUpload('pal', Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]))).toEqual({ ok: false, error: 'Upload a PNG, JPEG, GIF or WebP image' });
    expect((await store.saveUpload('pal', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).ok).toBe(false);
    const png = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([n])]);
    const p = await project('pal', 'Pal');
    const shown = await store.saveUpload('pal', png(1));
    const stale = await store.saveUpload('pal', png(2));
    if (!shown.ok || !stale.ok) throw new Error('upload failed');
    await store.setProjectIcon('pal', p.id, { ok: true, iconChoice: 'image', iconId: shown.id });
    await prisma.projectIcon.updateMany({ where: { id: { in: [shown.id, stale.id] } }, data: { createdAt: new Date(Date.now() - 2 * 86_400_000) } });
    expect((await store.saveUpload('pal', png(3))).ok).toBe(true);
    expect(await prisma.projectIcon.findUnique({ where: { id: stale.id } })).toBeNull();
    expect(await prisma.projectIcon.findUnique({ where: { id: shown.id } })).not.toBeNull();
  });
});
