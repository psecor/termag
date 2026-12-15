/**
 * Multiplayer chat's people routes against a real Postgres: invite, answer,
 * the switches, remove and leave, and what each leaves a member able to reach (services/chatMemberAccess.ts).
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it. Each run creates
 * and drops its own database. chat-multiplayer-enabled is read for the owner: on, unless a test turns it off.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_chat_members_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_chat_members_${process.pid}$1`); });

const flag = vi.hoisted(() => ({ offFor: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string, user: { id: string }) => key === 'chat-multiplayer-enabled' && !flag.offFor.has(user.id)),
}));

// The box's side of a removal (services/chatMemberDrop.ts): which chats and people it was asked to drop.
const boxDrops = vi.hoisted(() => [] as unknown[][]);
vi.mock('../services/chatMemberDrop', () => ({
  dropGoneMemberOnBox: vi.fn(async (...args: unknown[]) => { boxDrops.push(args); return null; }),
}));

describe.skipIf(!adminUrl)('chat members against Postgres', () => {
  let routes: typeof import('./chatMembers');
  let presence: typeof import('../services/chatPresence');
  let access: typeof import('../services/chatMemberAccess');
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
    presence = await import('../services/chatPresence');
    access = await import('../services/chatMemberAccess');
    for (const id of ['jo', 'sammy', 'priya', 'hal', 'carol']) {
      // Priya's address keeps her provider's casing, as stored emails do.
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: id === 'priya' ? 'Priya@Example.com' : `${id}@example.com`, unixUsername: id, displayName: id[0].toUpperCase() + id.slice(1) } });
    }
    const project = await prisma.project.create({ data: { name: 'shop', userId: 'jo' } });
    projectId = project.id;
    for (const name of ['main', 'checkout']) {
      const ws = await prisma.workstream.create({ data: { projectId, name, branch: name, sessionTitle: name === 'checkout' ? 'Price changes at checkout' : null } });
      await prisma.workflow.create({ data: { projectId, workstreamId: ws.id, type: 'agent', provider: 'claude-chat' } });
      if (name === 'checkout') wsId = ws.id;
    }
    await prisma.projectShare.create({ data: { projectId, userId: 'hal' } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    flag.offFor.clear();
    await prisma.chatMember.deleteMany({});
    await prisma.chatHeldMessage.deleteMany({});
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: null, archived: false, instanceId: null } });
    await prisma.instance.deleteMany({});
    presence.resetPresence();
  });

  const invite = (who: string, emails: string[], extra: Record<string, unknown> = {}) =>
    routes.chatInviteFor(who, projectId, { workstream: 'checkout', emails, ...extra });
  const memberIdOf = async (userId: string) => (await prisma.chatMember.findFirstOrThrow({ where: { userId, workstreamId: wsId } })).id;
  const reaches = async (userId: string, ws = 'checkout') => {
    try { return (await access.chatSessionAccess(userId, projectId))('agent', ws); } catch { return null; }
  };

  it('invites by email, says why each other address is refused, and lets the invitee in only once they accept', async () => {
    const r = await invite('jo', ['Sammy@example.com ', 'nobody@example.com', 'jo@example.com', 'hal@example.com']);
    expect(r.status).toBe(200);
    const body = r.body as { invited: Array<Record<string, unknown>>; refused: unknown[] };
    expect(body.invited).toEqual([expect.objectContaining({ userId: 'sammy', name: 'Sammy', email: 'sammy@example.com', status: 'invited', canApprove: false })]);
    expect(body.refused).toEqual([
      { email: 'nobody@example.com', code: 'unknown-user' },
      { email: 'jo@example.com', code: 'self' },
      { email: 'hal@example.com', code: 'shared' },
    ]);
    expect((await invite('jo', ['sammy@example.com'])).body).toMatchObject({ invited: [], refused: [{ code: 'already-invited' }] });

    // Invited is not in.
    expect(await reaches('sammy')).toBeNull();
    expect((await routes.chatMembersFor('sammy', projectId, { workstream: 'checkout' })).status).toBe(404);
    expect((await routes.chatInvitesFor('sammy')).body).toEqual({ invites: [expect.objectContaining({
      projectId, workstream: 'checkout', title: 'Price changes at checkout', owner: { id: 'jo', name: 'Jo' }, fullAccess: false,
    })] });

    const memberId = await memberIdOf('sammy');
    expect((await routes.chatInviteAnswerFor('priya', memberId, 'accept')).status).toBe(404);
    expect((await routes.chatInviteAnswerFor('sammy', memberId, 'accept')).body).toEqual({ projectId, workstream: 'checkout' });
    expect((await routes.chatInviteAnswerFor('sammy', memberId, 'accept')).status).toBe(409);
    expect(await reaches('sammy')).toMatchObject({ isOwner: false, chatMember: { memberId, workstreamId: wsId, canApprove: false } });
    // That chat only.
    expect(await reaches('sammy', 'main')).toBeNull();
    expect((await routes.chatMembershipsFor('sammy')).body).toEqual({ chats: [expect.objectContaining({ memberId, projectId, workstream: 'checkout', projectName: 'shop' })], ended: [] });
    expect((await routes.chatInvitesFor('sammy')).body).toEqual({ invites: [] });
  });

  it('shows the owner emails and every switch, and a member only names, states and their own switches', async () => {
    await invite('jo', ['sammy@example.com', 'priya@example.com']);
    await routes.chatInviteAnswerFor('sammy', await memberIdOf('sammy'), 'accept');
    const owner = (await routes.chatMembersFor('jo', projectId, { workstream: 'checkout' })).body as Record<string, any>;
    expect(owner.you).toEqual({ role: 'owner' });
    // Found whatever the casing (Bugbot, #2672).
    expect(owner.members.map((m: any) => [m.userId, m.status, m.email])).toEqual([['sammy', 'joined', 'sammy@example.com'], ['priya', 'invited', 'Priya@Example.com']]);
    expect(owner.owner).toMatchObject({ id: 'jo', name: 'Jo', boxName: null, boxStatus: null });
    expect(owner.shares).toEqual([expect.objectContaining({ userId: 'hal', via: 'project-share' })]);
    const member = (await routes.chatMembersFor('sammy', projectId, { workstream: 'checkout' })).body as Record<string, any>;
    expect(member.you).toEqual({ role: 'member', memberId: expect.any(String), canApprove: false });
    expect(member.members.find((m: any) => m.userId === 'priya')).not.toHaveProperty('email');
    expect(member.members.find((m: any) => m.userId === 'priya')).not.toHaveProperty('canApprove');
    expect((await routes.chatMembersFor('hal', projectId, { workstream: 'checkout' })).body).toMatchObject({ you: { role: 'share' } });
    expect((await routes.chatMembersFor('carol', projectId, { workstream: 'checkout' })).status).toBe(404);
  });

  it('invites the exact account when two differ only by casing, and nobody when neither is exact (Devin, #2672)', async () => {
    await prisma.user.create({ data: { id: 'priya2', googleId: 'g-priya2', googleEmail: 'priya@example.com', unixUsername: 'priya2', displayName: 'Priya Two' } });
    const r = await routes.chatInviteFor('jo', projectId, { workstream: 'checkout', emails: ['PRIYA@example.com', 'priya@example.com'] });
    expect(r.body).toMatchObject({ refused: [{ email: 'PRIYA@example.com', code: 'unknown-user' }] });
    expect((await prisma.chatMember.findMany({ where: { workstreamId: wsId }, select: { userId: true } })).map(m => m.userId)).toEqual([]);
    await routes.chatInviteFor('jo', projectId, { workstream: 'checkout', emails: ['Priya@Example.com'] });
    expect((await prisma.chatMember.findMany({ where: { workstreamId: wsId }, select: { userId: true } })).map(m => m.userId)).toEqual(['priya']);
    await prisma.chatMember.deleteMany({ where: { workstreamId: wsId } });
    await prisma.user.delete({ where: { id: 'priya2' } });
  });

  it('lets only the owner set the switches, and a member reaches with them at once', async () => {
    await invite('jo', ['sammy@example.com']);
    const memberId = await memberIdOf('sammy');
    await routes.chatInviteAnswerFor('sammy', memberId, 'accept');
    expect((await routes.chatMemberPatchFor('sammy', projectId, memberId, { canApprove: true })).status).toBe(404);
    expect((await routes.chatMemberPatchFor('jo', projectId, memberId, { canApprove: 'yes' })).status).toBe(400);
    expect((await routes.chatMemberPatchFor('jo', projectId, memberId, {})).status).toBe(400);
    // There is no Can wake (2026-12-08): naming it alone is no switch.
    expect((await routes.chatMemberPatchFor('jo', projectId, memberId, { canWake: false })).status).toBe(400);
    const set = (await routes.chatMemberPatchFor('jo', projectId, memberId, { canApprove: true })).body;
    expect(set).toMatchObject({ canApprove: true });
    expect(set).not.toHaveProperty('canWake');
    expect(await reaches('sammy')).toMatchObject({ chatMember: { canApprove: true } });
  });

  it('removes a member with what they still had waiting, and a re-invite starts from the defaults', async () => {
    await invite('jo', ['sammy@example.com']);
    const memberId = await memberIdOf('sammy');
    await routes.chatInviteAnswerFor('sammy', memberId, 'accept');
    await routes.chatMemberPatchFor('jo', projectId, memberId, { canApprove: true });
    await prisma.chatHeldMessage.create({ data: { projectId, workstreamId: wsId, senderId: 'sammy', text: 'later' } });
    await prisma.chatHeldMessage.create({ data: { projectId, workstreamId: wsId, senderId: 'jo', text: 'mine' } });

    expect((await routes.chatMemberDeleteFor('priya', projectId, memberId)).status).toBe(404);
    boxDrops.length = 0;
    expect((await routes.chatMemberDeleteFor('jo', projectId, memberId)).body).toEqual({ status: 'removed' });
    expect(await reaches('sammy')).toBeNull();
    expect((await prisma.chatHeldMessage.findMany({ where: { workstreamId: wsId } })).map(m => m.senderId)).toEqual(['jo']);
    // What they had queued on the owner's box goes too.
    expect(boxDrops).toEqual([[expect.objectContaining({ userId: 'jo' }), projectId, wsId, 'sammy']]);
    expect((await routes.chatMemberDeleteFor('jo', projectId, memberId)).status).toBe(409);

    expect((await invite('jo', ['sammy@example.com'])).body).toMatchObject({ invited: [{ memberId, status: 'invited', canApprove: false }] });
    const row = await prisma.chatMember.findUniqueOrThrow({ where: { id: memberId } });
    expect(row).toMatchObject({ endedAt: null, endedById: null, answeredAt: null, invitedById: 'jo' });
  });

  it('lets a member leave and an invitee decline, and the owner withdraw an invite', async () => {
    await invite('jo', ['sammy@example.com', 'priya@example.com', 'carol@example.com']);
    const sammy = await memberIdOf('sammy');
    await routes.chatInviteAnswerFor('sammy', sammy, 'accept');
    boxDrops.length = 0;
    expect((await routes.chatMemberDeleteFor('sammy', projectId, sammy)).body).toEqual({ status: 'left' });
    expect(await reaches('sammy')).toBeNull();
    expect(boxDrops.map(d => d[3])).toEqual(['sammy']);
    expect((await routes.chatInviteAnswerFor('priya', await memberIdOf('priya'), 'decline')).body).toEqual({ status: 'declined' });
    const carol = await memberIdOf('carol');
    // An invitee says no with decline, not by leaving.
    expect((await routes.chatMemberDeleteFor('carol', projectId, carol)).status).toBe(409);
    expect((await routes.chatMemberDeleteFor('jo', projectId, carol)).body).toEqual({ status: 'withdrawn' });
    expect(boxDrops.map(d => d[3]), 'a withdrawn invite had nothing to send').toEqual(['sammy']);
    expect((await routes.chatInviteAnswerFor('carol', carol, 'accept')).status).toBe(409);
  });

  it('needs the owner to confirm inviting into a Full access chat, and records it', async () => {
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: new Date() } });
    expect((await invite('jo', ['sammy@example.com'])).body).toMatchObject({ code: 'full-access-ack' });
    expect(await prisma.chatMember.count()).toBe(0);
    expect((await invite('jo', ['sammy@example.com'], { fullAccessAck: true })).status).toBe(200);
    expect((await prisma.chatMember.findFirstOrThrow()).fullAccessAckAt).toBeInstanceOf(Date);
    expect((await routes.chatInvitesFor('sammy')).body).toMatchObject({ invites: [{ fullAccess: true }] });
  });

  it('lets nobody into a chat that went to Full access after they were invited or joined, until the owner confirms them', async () => {
    await invite('jo', ['sammy@example.com', 'priya@example.com']);
    const sammy = await memberIdOf('sammy');
    await routes.chatInviteAnswerFor('sammy', sammy, 'accept');
    expect(await reaches('sammy')).not.toBeNull();
    // The project's tick, without a confirm for them (the trust route clears any older one).
    const at = new Date();
    const { chatMemberStillJoined } = await import('../services/chatMemberAccess');
    expect(await chatMemberStillJoined(sammy)).toBe(true);
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: at } });
    expect(await reaches('sammy')).toBeNull();
    // A send already on its way is stopped at its last check too (Devin, #2672).
    expect(await chatMemberStillJoined(sammy)).toBe(false);
    expect((await routes.chatInviteAnswerFor('priya', await memberIdOf('priya'), 'accept')).body).toMatchObject({ code: 'full-access-ack' });
    // Confirmed at or after the tick (the trust route with fullAccessAck stamps them): in again, and the invite takes.
    await prisma.chatMember.updateMany({ where: { workstreamId: wsId }, data: { fullAccessAckAt: new Date(at.getTime() + 1) } });
    expect(await reaches('sammy')).not.toBeNull();
    expect((await routes.chatInviteAnswerFor('priya', await memberIdOf('priya'), 'accept')).status).toBe(200);
    // A later tick needs a later confirm.
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: new Date(at.getTime() + 60_000) } });
    expect(await reaches('sammy')).toBeNull();
  });

  it('names the chat\'s agent on a membership and an invite', async () => {
    await invite('jo', ['sammy@example.com']);
    expect((await routes.chatInvitesFor('sammy')).body).toMatchObject({ invites: [{ provider: 'claude-chat' }] });
    await routes.chatInviteAnswerFor('sammy', await memberIdOf('sammy'), 'accept');
    expect((await routes.chatMembershipsFor('sammy')).body).toMatchObject({ chats: [{ provider: 'claude-chat' }] });
  });

  it("answers 404 everywhere with the owner's flag off, and lets nobody in", async () => {
    await invite('jo', ['sammy@example.com']);
    const memberId = await memberIdOf('sammy');
    await routes.chatInviteAnswerFor('sammy', memberId, 'accept');
    flag.offFor.add('jo');
    expect((await invite('jo', ['priya@example.com'])).status).toBe(404);
    expect((await routes.chatMembersFor('jo', projectId, { workstream: 'checkout' })).status).toBe(404);
    expect((await routes.chatMembershipsFor('sammy')).body).toEqual({ chats: [], ended: [] });
    expect(await reaches('sammy')).toBeNull();
  });

  it("never invites someone multiplayer is off for, and an invite sent before can't be accepted until it is on", async () => {
    await invite('jo', ['carol@example.com']);
    flag.offFor.add('sammy');
    flag.offFor.add('carol');
    expect((await invite('jo', ['sammy@example.com', 'priya@example.com'])).body).toMatchObject({
      invited: [expect.objectContaining({ userId: 'priya' })],
      refused: [{ email: 'sammy@example.com', code: 'not-enabled' }],
    });
    expect(await prisma.chatMember.count({ where: { userId: 'sammy' } })).toBe(0);

    // Carol's invite went out while it was on for her: hidden, and refused on accept, but still pending.
    const carol = await memberIdOf('carol');
    expect((await routes.chatInvitesFor('carol')).body).toEqual({ invites: [] });
    expect((await routes.chatInviteAnswerFor('carol', carol, 'accept'))).toMatchObject({ status: 409, body: { code: 'not-enabled' } });
    expect((await prisma.chatMember.findUniqueOrThrow({ where: { id: carol } })).status).toBe('invited');
    expect(await reaches('carol')).toBeNull();
    flag.offFor.delete('carol');
    expect((await routes.chatInviteAnswerFor('carol', carol, 'accept')).body).toEqual({ projectId, workstream: 'checkout' });
  });

  it('lets someone multiplayer is off for still decline an invite', async () => {
    await invite('jo', ['carol@example.com']);
    flag.offFor.add('carol');
    expect((await routes.chatInviteAnswerFor('carol', await memberIdOf('carol'), 'decline')).body).toEqual({ status: 'declined' });
  });

  it('refuses invites from anyone but the owner, and into an archived project', async () => {
    expect((await invite('hal', ['sammy@example.com'])).status).toBe(404);
    expect((await invite('jo', [])).status).toBe(400);
    expect((await invite('jo', Array.from({ length: 21 }, (_, i) => `p${i}@example.com`))).status).toBe(400);
    await prisma.project.update({ where: { id: projectId }, data: { archived: true } });
    expect((await invite('jo', ['sammy@example.com'])).body).toMatchObject({ code: 'not-shareable' });
  });

  // PR 7: presence and typing, and ended[].
  it("says who is here and typing, from people reads and presence posts, and a member's removal ends theirs", async () => {
    await invite('jo', ['sammy@example.com', 'priya@example.com']);
    await routes.chatInviteAnswerFor('sammy', await memberIdOf('sammy'), 'accept');
    expect((await routes.chatPresenceFor('sammy', projectId, { workstream: 'checkout', typing: true })).body).toEqual({ ok: true });
    // An invitee, and someone the chat isn't theirs to see, can't post it.
    expect((await routes.chatPresenceFor('priya', projectId, { workstream: 'checkout', typing: true })).status).toBe(404);
    expect((await routes.chatPresenceFor('carol', projectId, { workstream: 'checkout', typing: true })).status).toBe(404);
    expect((await routes.chatPresenceFor('hal', projectId, { workstream: 'checkout', typing: false })).status).toBe(200);
    expect((await routes.chatPresenceFor('sammy', projectId, { workstream: 'checkout', typing: 'yes' })).status).toBe(400);
    const people = (await routes.chatMembersFor('jo', projectId, { workstream: 'checkout' })).body as {
      owner: { here: boolean; typing: boolean }; members: Array<{ userId: string; here: boolean; typing: boolean }>; shares: Array<{ here: boolean; typing: boolean }>;
    };
    expect(people.owner).toMatchObject({ here: true, typing: false });
    expect(people.members.find(m => m.userId === 'sammy')).toMatchObject({ here: true, typing: true });
    expect(people.members.find(m => m.userId === 'priya')).toMatchObject({ here: false, typing: false });
    expect(people.shares[0]).toMatchObject({ here: true, typing: false });
    await routes.chatPresenceFor('sammy', projectId, { workstream: 'checkout', typing: false });
    expect((await routes.chatMembersFor('jo', projectId, { workstream: 'checkout' })).body).toMatchObject({ members: expect.arrayContaining([expect.objectContaining({ userId: 'sammy', here: true, typing: false })]) });
    await routes.chatMemberDeleteFor('jo', projectId, await memberIdOf('sammy'));
    expect((await routes.chatPresenceFor('sammy', projectId, { workstream: 'checkout', typing: true })).status).toBe(404);
  });

  it("gets a joined member their chat's live frames, and stops them on removal or an unconfirmed raise", async () => {
    const { memberChatKeys } = await import('../services/chatMemberAccess');
    await invite('jo', ['sammy@example.com']);
    expect([...await memberChatKeys('sammy')]).toEqual([]);
    await routes.chatInviteAnswerFor('sammy', await memberIdOf('sammy'), 'accept');
    expect([...await memberChatKeys('sammy')]).toEqual([`${projectId}\n${wsId}`]);
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: new Date() } });
    expect([...await memberChatKeys('sammy')]).toEqual([]);
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: null } });
    await routes.chatMemberDeleteFor('jo', projectId, await memberIdOf('sammy'));
    expect([...await memberChatKeys('sammy')]).toEqual([]);
  });

  it("gives a member the owner hasn't confirmed on a Full access chat no people or presence (Devin, #2690)", async () => {
    await invite('jo', ['sammy@example.com']);
    await routes.chatInviteAnswerFor('sammy', await memberIdOf('sammy'), 'accept');
    await prisma.project.update({ where: { id: projectId }, data: { chatTrustedAt: new Date() } });
    expect((await routes.chatPresenceFor('sammy', projectId, { workstream: 'checkout', typing: true })).status).toBe(404);
    expect((await routes.chatMembersFor('sammy', projectId, { workstream: 'checkout' })).status).toBe(404);
    await prisma.chatMember.update({ where: { id: await memberIdOf('sammy') }, data: { fullAccessAckAt: new Date(Date.now() + 1000) } });
    expect((await routes.chatPresenceFor('sammy', projectId, { workstream: 'checkout', typing: true })).status).toBe(200);
  });

  it('lists a chat the caller was removed from or left, for 7 days, with who ended it', async () => {
    await invite('jo', ['sammy@example.com']);
    const memberId = await memberIdOf('sammy');
    await routes.chatInviteAnswerFor('sammy', memberId, 'accept');
    await routes.chatMemberDeleteFor('jo', projectId, memberId);
    expect((await routes.chatMembershipsFor('sammy')).body).toEqual({
      chats: [],
      ended: [{ memberId, projectId, workstream: 'checkout', owner: { id: 'jo', name: 'Jo' }, status: 'removed', endedAt: expect.any(String) }],
    });
    // Still said after the owner archives the chat (Devin, #2690), and never its title, which a rename would change.
    await prisma.workstream.update({ where: { id: wsId }, data: { archived: true } });
    expect((await routes.chatMembershipsFor('sammy')).body).toMatchObject({ ended: [{ memberId, status: 'removed' }] });
    expect(JSON.stringify((await routes.chatMembershipsFor('sammy')).body)).not.toContain('Price changes');
    await prisma.workstream.update({ where: { id: wsId }, data: { archived: false } });
    expect((await routes.chatMembershipsFor('sammy', Date.now() + routes.ENDED_SHOWN_MS + 1000)).body).toEqual({ chats: [], ended: [] });
    // A withdrawn or declined invite was never a membership: not listed.
    await invite('jo', ['priya@example.com']);
    await routes.chatInviteAnswerFor('priya', await memberIdOf('priya'), 'decline');
    expect((await routes.chatMembershipsFor('priya')).body).toEqual({ chats: [], ended: [] });
  });

  it("a member can tell the owner's box is asleep before sending", async () => {
    const box = await prisma.instance.create({ data: { name: 'termag-12', userId: 'jo', status: 'stopped' } });
    await prisma.project.update({ where: { id: projectId }, data: { instanceId: box.id } });
    await invite('jo', ['sammy@example.com']);
    await routes.chatInviteAnswerFor('sammy', await memberIdOf('sammy'), 'accept');
    // The header's "· asleep".
    expect(((await routes.chatMembersFor('sammy', projectId, { workstream: 'checkout' })).body as any).owner).toMatchObject({ boxName: 'termag-12', boxStatus: 'stopped' });
  });
});
