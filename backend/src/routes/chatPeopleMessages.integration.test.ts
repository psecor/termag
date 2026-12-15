/**
 * People-only messages against a real Postgres: who may
 * post and read them, the members poll's marker, and handing them to the agent once.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it. Each run creates and
 * drops its own database. chat-multiplayer-enabled is read for the owner: on, unless a test turns it off.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_chat_people_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_chat_people_${process.pid}$1`); });

const flag = vi.hoisted(() => ({ offFor: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string, user: { id: string }) => key === 'chat-multiplayer-enabled' && !flag.offFor.has(user.id)),
}));
vi.mock('../services/chatMemberDrop', () => ({ dropGoneMemberOnBox: vi.fn(async () => null) }));

describe.skipIf(!adminUrl)('people-only messages against Postgres', () => {
  let routes: typeof import('./chatMembers');
  let people: typeof import('../services/chatPeopleMessages');
  let prisma: typeof import('../db').prisma;
  let projectId = '';
  let wsId = '';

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
    routes = await import('./chatMembers');
    people = await import('../services/chatPeopleMessages');
    for (const id of ['jo', 'sammy', 'priya', 'hal']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id === 'jo' ? 'Jo Avery' : id[0].toUpperCase() + id.slice(1) } });
    }
    const project = await prisma.project.create({ data: { name: 'shop', userId: 'jo' } });
    projectId = project.id;
    const ws = await prisma.workstream.create({ data: { projectId, name: 'checkout', branch: 'checkout' } });
    await prisma.workflow.create({ data: { projectId, workstreamId: ws.id, type: 'agent', provider: 'claude-chat' } });
    wsId = ws.id;
  }, 60_000);

  afterAll(async () => {
    if (!adminUrl) return;
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    flag.offFor.clear();
    await prisma.chatPeopleMessage.deleteMany();
    await prisma.chatMember.deleteMany();
    await prisma.projectShare.deleteMany();
  });

  const join_ = (userId: string, status = 'joined') => prisma.chatMember.create({
    data: { projectId, workstreamId: wsId, userId, invitedById: 'jo', status, answeredAt: status === 'joined' ? new Date() : null },
  });
  const post = (userId: string, body: Record<string, unknown>) => routes.chatPeoplePostFor(userId, projectId, { workstream: 'checkout', ...body });

  it('refuses a chat with nobody in it but its owner', async () => {
    expect(await post('jo', { text: 'hi' })).toMatchObject({ status: 409, body: { code: 'not-shared' } });
    expect(await prisma.chatPeopleMessage.count()).toBe(0);
  });

  it('posts for the owner and a joined member, never waking anything, and lists them oldest first', async () => {
    await join_('sammy');
    const a = await post('sammy', { text: '  Hmm, maybe we should scrap that and go with option 2?  ', sendId: 'send-0001' });
    expect(a).toMatchObject({ status: 201, body: { message: { from: { userId: 'sammy', name: 'Sammy' }, text: 'Hmm, maybe we should scrap that and go with option 2?', toAgentAt: null } } });
    const b = await post('jo', { text: "Yeah, let's go with option 2." });
    expect(b.status).toBe(201);
    const list = await routes.chatPeopleListFor('jo', projectId, { workstream: 'checkout' });
    expect((list.body as { messages: Array<{ text: string }> }).messages.map(m => m.text)).toEqual([
      'Hmm, maybe we should scrap that and go with option 2?', "Yeah, let's go with option 2.",
    ]);
    // The members poll carries the newest one's id.
    const members = await routes.chatMembersFor('sammy', projectId, { workstream: 'checkout' });
    expect((members.body as { peopleOnlyLatest: string }).peopleOnlyLatest).toBe((b.body as { message: { id: string } }).message.id);
  });

  it('answers the same send again with the row already there', async () => {
    await join_('sammy');
    const a = await post('sammy', { text: 'one', sendId: 'send-0002' });
    const again = await post('sammy', { text: 'one', sendId: 'send-0002' });
    expect((again.body as { message: { id: string } }).message.id).toBe((a.body as { message: { id: string } }).message.id);
    expect(await prisma.chatPeopleMessage.count()).toBe(1);
    // A retry racing the first (Devin, #2794): one row either way.
    const both = await Promise.all([post('sammy', { text: 'two', sendId: 'send-0003' }), post('sammy', { text: 'two', sendId: 'send-0003' })]);
    expect(new Set(both.map(r => (r.body as { message: { id: string } }).message.id)).size).toBe(1);
    expect(await prisma.chatPeopleMessage.count()).toBe(2);
  });

  it('takes a project share, refuses an invitee, an outsider, bad text and a chat whose owner has the flag off', async () => {
    await join_('priya', 'invited');
    await prisma.projectShare.create({ data: { projectId, userId: 'hal' } });
    expect((await post('hal', { text: 'from a share' })).status).toBe(201);
    expect((await post('priya', { text: 'not yet' })).status).toBe(404);
    expect((await routes.chatPeopleListFor('priya', projectId, { workstream: 'checkout' })).status).toBe(404);
    expect((await post('sammy', { text: 'who?' })).status).toBe(404);
    expect(await post('jo', { text: '   ' })).toMatchObject({ status: 400, body: { code: 'bad-text' } });
    expect((await post('jo', { text: 'x'.repeat(people.PEOPLE_TEXT_MAX + 1) })).status).toBe(400);
    flag.offFor.add('jo');
    expect((await post('jo', { text: 'off' })).status).toBe(404);
  });

  it('gives the agent each one once, with roles, oldest first', async () => {
    await join_('sammy');
    await post('sammy', { text: 'option 2?' });
    await post('jo', { text: 'yes' });
    const first = await people.pendingAsides({ projectId, workstreamId: wsId, workstream: 'checkout', ownerId: 'jo' });
    expect(first.ids).toHaveLength(2);
    expect(first.block).toContain('Sammy (member): option 2?\nJo Avery (owner): yes\n');
    await people.markAsidesGiven(first.ids);
    expect(await people.pendingAsides({ projectId, workstreamId: wsId, workstream: 'checkout', ownerId: 'jo' })).toEqual({ block: '', ids: [] });
    // A later one waits for the next send alone; the list still shows all three, the given ones with when.
    await post('sammy', { text: 'later' });
    expect((await people.pendingAsides({ projectId, workstreamId: wsId, workstream: 'checkout', ownerId: 'jo' })).block).toContain('Sammy (member): later\n');
    const list = (await routes.chatPeopleListFor('sammy', projectId, { workstream: 'checkout' })).body as { messages: Array<{ toAgentAt: string | null }> };
    expect(list.messages.map(m => m.toAgentAt != null)).toEqual([true, true, false]);
  });

  it("leaves out a member's words once they can't send to the agent (removed since), never marking them given", async () => {
    await join_('sammy');
    await post('sammy', { text: 'maybe option 2?' });
    await post('jo', { text: 'yes' });
    await prisma.chatMember.updateMany({ where: { userId: 'sammy' }, data: { status: 'removed' } });
    const r = await people.pendingAsides({ projectId, workstreamId: wsId, workstream: 'checkout', ownerId: 'jo' });
    expect(r.block).toContain('<termag-aside n="1">');
    expect(r.block).not.toContain('option 2');
    expect(r.ids).toHaveLength(1);
    await people.markAsidesGiven(r.ids);
    const list = (await routes.chatPeopleListFor('jo', projectId, { workstream: 'checkout' })).body as { messages: Array<{ text: string; toAgentAt: string | null }> };
    expect(list.messages.map(m => [m.text, m.toAgentAt != null])).toEqual([['maybe option 2?', false], ['yes', true]]);
  });

  it("gives the newest waiting ones the transcript shows, and counts older waiting ones as left out (#2800)", async () => {
    await join_('sammy');
    const t0 = Date.now() - 600_000;
    const row = (i: number, senderId: string, given: boolean) => ({ projectId, workstreamId: wsId, senderId, text: `m${i}`, audience: 'people', createdAt: new Date(t0 + i * 10), toAgentAt: given ? new Date(t0) : null });
    await prisma.chatPeopleMessage.createMany({ data: [
      ...Array.from({ length: 5 }, (_, i) => row(i, 'sammy', false)),
      ...Array.from({ length: 195 }, (_, i) => row(5 + i, 'jo', true)),
      ...Array.from({ length: 5 }, (_, i) => row(200 + i, 'sammy', false)),
    ] });
    const r = await people.pendingAsides({ projectId, workstreamId: wsId, workstream: 'checkout', ownerId: 'jo' });
    expect(r.ids).toHaveLength(5);
    expect(r.block).toContain('<termag-aside n="5">');
    expect(r.block).toContain('5 earlier people-only messages were left out; these are the newest.\nSammy (member): m200\n');
    expect(r.block).not.toContain('m4\n');
  });

  it("carries only those posted by the send's time (a held message's, when it was held)", async () => {
    await join_('sammy');
    await post('sammy', { text: 'before' });
    const heldAt = new Date();
    await new Promise(r => setTimeout(r, 5));
    await post('jo', { text: 'after' });
    const r = await people.pendingAsides({ projectId, workstreamId: wsId, workstream: 'checkout', ownerId: 'jo' }, 0, heldAt);
    expect(r.ids).toHaveLength(1);
    expect(r.block).toContain('Sammy (member): before\n');
    expect(r.block).not.toContain('(owner): after');
  });
});
