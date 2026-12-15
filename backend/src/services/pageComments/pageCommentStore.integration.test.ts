/**
 * The page comment store against a real Postgres: a folder move's raw SQL
 * (starts_with, so a path's % or _ is only itself), removing a file or a
 * folder's comments, a thread taking its replies, and the space cascade.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_comments_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_comments_${process.pid}$1`); });

describe.skipIf(!adminUrl)('page comments against Postgres', () => {
  let store: import('./pageCommentStore').PageCommentStore;
  let prisma: typeof import('../../db').prisma;
  let spaceId: string;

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
    store = (await import('./pageCommentStore')).prismaPageCommentStore(prisma);
    await prisma.user.create({ data: { id: 'u1', googleId: 'g-u1', googleEmail: 'u1@example.com', unixUsername: 'u1', displayName: 'u1' } });
    spaceId = (await prisma.space.create({ data: { name: 'plans', createdById: 'u1' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const add = (path: string, threadId: string | null = null) => store.create({
    spaceId, path, threadId, anchor: threadId ? null : { v: 1, id: 'x' }, body: 'b', authorUserId: 'u1', actorInstanceId: null,
  });
  const paths = async () => (await prisma.pageComment.findMany({ where: { spaceId }, orderBy: { path: 'asc' } })).map(r => r.path);

  it('moves a folder\'s comments with their rest, and never a sibling that only looks alike', async () => {
    await add('docs/a.html');
    await add('docs/deep/b.html');
    await add('docs_x/c.html');
    await add('d%cs/e.html');
    await add('\u{1F4DD}/n.html');
    expect(await store.move(spaceId, 'docs/', 'archive/docs/')).toBe(2);
    expect(await store.move(spaceId, 'd_cs/', 'nope/')).toBe(0);
    expect(await store.move(spaceId, '\u{1F4DD}/', 'notes/')).toBe(1);
    expect(await paths()).toEqual(['archive/docs/a.html', 'archive/docs/deep/b.html', 'd%cs/e.html', 'docs_x/c.html', 'notes/n.html']);
    expect(await store.move(spaceId, 'd%cs/e.html', 'e.html')).toBe(1);
    expect(await store.removeFor(spaceId, { prefix: 'archive/' })).toBe(2);
    expect(await store.removeFor(spaceId, { prefix: 'docs_/' })).toBe(0);
    expect(await paths()).toEqual(['docs_x/c.html', 'e.html', 'notes/n.html']);
    await prisma.pageComment.deleteMany({ where: { spaceId } });
  });

  it('keeps the anchor JSON, resolves and reopens, and a thread takes its replies', async () => {
    const t = await add('plan.html');
    await add('plan.html', t.id);
    await add('plan.html', t.id);
    expect((await store.get(t.id))?.anchor).toEqual({ v: 1, id: 'x' });
    expect(await store.threadCount(spaceId, 'plan.html')).toBe(1);
    expect(await store.replyCount(t.id)).toBe(2);
    const at = new Date('2026-11-24T12:00:00Z');
    expect((await store.setResolved(t.id, { userId: 'u1', at })).resolvedAt).toEqual(at);
    expect((await store.setResolved(t.id, null)).resolvedById).toBeNull();
    expect((await store.forPath(spaceId, 'plan.html')).map(r => r.threadId)).toEqual([null, t.id, t.id]);
    await store.remove(t.id);
    expect(await store.forPath(spaceId, 'plan.html')).toEqual([]);
  });

  it('deletes a folder with a _ in its name and nothing that only matches it as a wildcard (Bugbot, Devin)', async () => {
    await add('draft_v1/plan.html');
    await add('draft-v1/plan.html');
    await add('100%/a.html');
    await add('1000/a.html');
    expect(await store.removeFor(spaceId, { prefix: 'draft_v1/' })).toBe(1);
    expect(await store.removeFor(spaceId, { prefix: '100%/' })).toBe(1);
    expect(await paths()).toEqual(['1000/a.html', 'draft-v1/plan.html']);
    await prisma.pageComment.deleteMany({ where: { spaceId } });
  });

  it('reads a reply through its thread, whatever path it was written with, and refuses one whose thread is gone', async () => {
    const t = await add('roadmap.html');
    await add('plan.html', t.id);
    expect((await store.forPath(spaceId, 'roadmap.html')).map(r => r.threadId)).toEqual([null, t.id]);
    expect(await store.forPath(spaceId, 'plan.html')).toEqual([]);
    await store.remove(t.id);
    const { ThreadGoneError } = await import('./pageCommentStore');
    await expect(add('roadmap.html', t.id)).rejects.toBeInstanceOf(ThreadGoneError);
  });

  it('removes threads by path, and a reply only with its thread, whatever path the reply says (Devin)', async () => {
    const t = await add('review/plan.html');
    await add('draft/plan.html', t.id);
    await add('draft/plan.html');
    expect(await store.removeFor(spaceId, { path: 'draft/plan.html' })).toBe(1);
    expect(await store.removeFor(spaceId, { prefix: 'draft/' })).toBe(0);
    expect((await store.threadRows(t.id)).map(r => r.threadId)).toEqual([null, t.id]);
    expect(await store.removeFor(spaceId, { prefix: 'review/' })).toBe(1);
    expect(await prisma.pageComment.count({ where: { spaceId } })).toBe(0);
  });

  it('goes with its space', async () => {
    const other = (await prisma.space.create({ data: { name: 'gone', createdById: 'u1' } })).id;
    await store.create({ spaceId: other, path: 'p.html', threadId: null, anchor: { v: 1, id: 'x' }, body: 'b', authorUserId: 'u1', actorInstanceId: null });
    await prisma.space.delete({ where: { id: other } });
    expect(await prisma.pageComment.count({ where: { spaceId: other } })).toBe(0);
  });
  it('marks only open threads at the path sent, and unsends only the sender\'s working batch', async () => {
    const open = await add('send/plan.html');
    const shut = await add('send/plan.html');
    const reply = await add('send/plan.html', open.id);
    const other = await add('send/other.html');
    await store.setResolved(shut.id, { userId: 'u1', at: new Date(), instanceId: null });
    const mark = { at: new Date(), byId: 'u1', batch: 'b1', projectId: 'p1', workstream: 'main', name: 'plan-writer' };
    expect(await store.markSent(spaceId, 'send/plan.html', [open.id, shut.id, reply.id, other.id], mark)).toEqual([open.id]);
    // Working on it: a second send skips it rather than taking it over (Devin, #2613).
    expect(await store.markSent(spaceId, 'send/plan.html', [open.id], { ...mark, batch: 'b2', byId: 'u2' })).toEqual([]);
    const row = await prisma.pageComment.findUniqueOrThrow({ where: { id: open.id } });
    expect(row).toMatchObject({ sentById: 'u1', sentBatch: 'b1', sentToProjectId: 'p1', sentToWorkstream: 'main', sentToName: 'plan-writer', sentState: 'working' });
    expect(await store.clearSent(spaceId, 'b1', 'someone-else')).toEqual([]);
    expect(await store.clearSent(spaceId, 'b1', 'u1')).toEqual([open.id]);
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: open.id } })).toMatchObject({ sentAt: null, sentBatch: null, sentState: null });
  });

  it('moves a sent thread\'s state only from the states given, and settles only its own send, by its sender, to its session', async () => {
    const a = await add('settle/plan.html');
    const b = await add('settle/plan.html');
    const unsent = await add('settle/plan.html');
    const mark = { at: new Date(), byId: 'u1', batch: 'b2', projectId: 'p1', workstream: 'main', name: 'plan-writer' };
    await store.markSent(spaceId, 'settle/plan.html', [a.id, b.id], mark);
    expect(await store.setSentState(a.id, ['working'], 'replied')).toBe(true);
    expect(await store.setSentState(a.id, ['working'], 'done')).toBe(false);
    expect(await store.setSentState(unsent.id, ['working', 'replied', 'done'], null)).toBe(false);
    const batch = { batch: 'b2', byId: 'u1', projectId: 'p1', workstream: 'main' };
    // Another send, another sender, another session: nothing (Cursor security, Devin, #2614).
    expect(await store.settleBatch({ ...batch, batch: 'b1' })).toEqual([]);
    expect(await store.settleBatch({ ...batch, byId: 'u2' })).toEqual([]);
    expect(await store.settleBatch({ ...batch, workstream: 'other' })).toEqual([]);
    // Its own: the one still working is unsent; the replied one stays.
    expect(await store.settleBatch(batch)).toEqual([{ id: b.id, spaceId, path: 'settle/plan.html' }]);
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ sentAt: null, sentState: null, sentToProjectId: null, sentBatch: null });
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ sentState: 'replied', sentBatch: 'b2' });
    expect(await store.setSentState(a.id, ['working', 'replied', 'done'], null)).toBe(true);
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ sentAt: null, sentBatch: null, sentState: null });
  });

  it('binds a send\'s own rows to the turn that took it, and settles only that turn\'s rows at its end', async () => {
    const a = await add('settle/turn.html');
    const b = await add('settle/turn.html');
    const other = await add('settle/turn.html');
    await store.markSent(spaceId, 'settle/turn.html', [a.id, b.id], { at: new Date(), byId: 'u1', batch: 'b4', projectId: 'p1', workstream: 'main', name: 'w' });
    await store.markSent(spaceId, 'settle/turn.html', [other.id], { at: new Date(), byId: 'u2', batch: 'b5', projectId: 'p1', workstream: 'main', name: 'w' });
    const batch = { batch: 'b4', byId: 'u1', projectId: 'p1', workstream: 'main' };
    // Another sender's claim to the batch binds nothing; its own binds both.
    expect(await store.bindTurn({ ...batch, byId: 'u2' }, 't1')).toBe(0);
    expect(await store.bindTurn(batch, 't1')).toBe(2);
    // Once bound to its turn, another bind (a repeated answer) doesn't move it.
    expect(await store.bindTurn(batch, 't9')).toBe(0);
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ sentTurnId: 't1' });
    expect(await store.setSentState(a.id, ['working'], 'replied', 'b4')).toBe(true);
    // Another turn, another session: nothing. Its own: the one still working, and none of the other batch.
    expect(await store.settleTurn('p1', 'main', 't2')).toEqual([]);
    expect(await store.settleTurn('p1', 'other', 't1')).toEqual([]);
    expect(await store.settleTurn('p1', 'main', 't1')).toEqual([{ id: b.id, spaceId, path: 'settle/turn.html' }]);
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ sentState: null, sentTurnId: null, sentBatch: null });
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ sentState: 'replied', sentTurnId: 't1' });
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ sentState: 'working', sentTurnId: null });
    // A new send of a thread starts with no turn.
    await store.setSentState(a.id, ['replied'], null);
    await store.markSent(spaceId, 'settle/turn.html', [a.id], { at: new Date(), byId: 'u1', batch: 'b6', projectId: 'p1', workstream: 'main', name: 'w' });
    expect(await prisma.pageComment.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ sentState: 'working', sentTurnId: null, sentBatch: 'b6' });
  });

  it('resolves a sent thread done and reopens it unsent, each in the one statement, and leaves an unsent one so (Bugbot, #2614)', async () => {
    const a = await add('settle/two.html');
    const plain = await add('settle/two.html');
    await store.markSent(spaceId, 'settle/two.html', [a.id], { at: new Date(), byId: 'u1', batch: 'b3', projectId: 'p1', workstream: 'main', name: 'w' });
    const by = { userId: 'u1', at: new Date(), instanceId: 'box-1' };
    expect(await store.setResolved(a.id, by)).toMatchObject({ resolvedById: 'u1', resolvedByInstanceId: 'box-1', sentState: 'done', sentBatch: 'b3' });
    expect(await store.setResolved(plain.id, by)).toMatchObject({ resolvedById: 'u1', sentState: null });
    expect(await store.setResolved(a.id, null)).toMatchObject({ resolvedAt: null, sentState: null, sentBatch: null, sentToProjectId: null });
  });
});
