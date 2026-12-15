/** Multiplayer chat's Slack DMs (services/chatMemberSlack.ts). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  posts: [] as Array<{ channel: string; text: string; blocks: unknown[] }>,
  updates: [] as Array<{ text: string }>,
  actions: new Map<string, (a: unknown) => Promise<void>>(),
  app: true,
  member: null as null | Record<string, unknown>,
  user: null as null | { id: string },
  starts: [] as Array<{ by: string; box: string }>,
  startStatus: 202,
  boxAfter: 'starting',
}));
const client = {
  chat: {
    postMessage: vi.fn(async (m: { channel: string; text: string; blocks: unknown[] }) => { h.posts.push(m); return { ok: true }; }),
    update: vi.fn(async (m: { text: string }) => { h.updates.push(m); return { ok: true }; }),
  },
};
vi.mock('../slack/app', () => ({ getSlackApp: () => (h.app ? { client } : null) }));
vi.mock('../slack/userMapping', () => ({ resolveTermagUser: vi.fn(async () => h.user) }));
vi.mock('./briefing/slack', async () => {
  const chatSessionLink = (base: string | null, projectId: string | null, workstream: string | null) =>
    base && projectId ? `${base}/p/${encodeURIComponent(projectId)}${workstream && workstream !== 'main' ? `?ws=${encodeURIComponent(workstream)}` : ''}` : null;
  return {
    chatSessionLink,
    slackEscape: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    slackIdFor: vi.fn(async (_c: unknown, u: { slackUserId: string | null }) => u.slackUserId),
    webBase: () => 'https://t.example/termag',
  };
});
vi.mock('../db', () => ({
  prisma: {
    chatMember: { findUnique: vi.fn(async () => h.member) },
    user: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, slackUserId: `S-${where.id}`, googleEmail: `${where.id}@x`, displayName: where.id === 'sammy' ? 'Sammy <Lee>' : 'Jo' })) },
    workstream: { findUnique: vi.fn(async () => ({ name: 'checkout', sessionTitle: 'Price changes', sessionTitleSource: 'claude', project: { name: 'shop' } })) },
    instance: { findUnique: vi.fn(async () => ({ status: h.boxAfter })) },
  },
}));
vi.mock('../routes/instances', () => ({ powerOwnedBox: vi.fn(async (u: { id: string }, box: string) => { h.starts.push({ by: u.id, box }); return { status: h.startStatus, body: h.startStatus >= 400 ? { error: 'Not your box' } : { ok: true } }; }) }));

import { dmChatInvite, dmOwnerOfWake, inviteLink, registerChatMemberSlackActions } from './chatMemberSlack';

const chat = { instanceId: 'box1', boxName: 'termag-12', projectId: 'p1', workstreamId: 'ws1', workstream: 'checkout', ownerId: 'jo', userId: 'sammy' };
const textOf = (blocks: unknown[]) => JSON.stringify(blocks);

beforeEach(() => {
  vi.clearAllMocks();
  h.posts = []; h.updates = []; h.app = true; h.starts = []; h.startStatus = 202; h.boxAfter = 'starting'; h.user = null;
  h.member = {
    id: 'm1', status: 'invited', projectId: 'p1', user: { id: 'sammy', slackUserId: 'S-sammy', googleEmail: 's@x', displayName: 'Sammy' },
    workstream: { name: 'checkout', sessionTitle: 'Price changes', sessionTitleSource: 'claude', project: { name: 'shop' } }, project: { user: { displayName: 'Jo' } },
  };
});

describe("multiplayer chat's Slack DMs", () => {
  it('DMs an invitee their invite, with Join and Decline opening it in termag', async () => {
    await dmChatInvite('m1');
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toMatchObject({ channel: 'S-sammy', text: 'Jo invited you to their termag chat "Price changes"' });
    expect(textOf(h.posts[0].blocks)).toContain('https://t.example/termag/p/p1?ws=checkout&invite=m1');
    expect(inviteLink('https://t', 'p1', 'main', 'm1')).toBe('https://t/p/p1?invite=m1');
    // An untitled main chat is called by its project's name, as termag calls it.
    h.posts = [];
    h.member = { ...h.member!, workstream: { name: 'main', sessionTitle: null, sessionTitleSource: null, project: { name: 'shop' } } };
    await dmChatInvite('m1');
    expect(h.posts[0].text).toBe('Jo invited you to their termag chat "shop"');
  });

  it('sends nothing for an invite already answered, or with no Slack app', async () => {
    h.member = { ...h.member!, status: 'joined' };
    await dmChatInvite('m1');
    h.member = { ...h.member!, status: 'invited' };
    h.app = false;
    await dmChatInvite('m1');
    expect(h.posts).toEqual([]);
  });

  it("tells the owner who woke their box, names escaped, with Open chat and nothing that starts a box", async () => {
    await dmOwnerOfWake(chat);
    expect(h.posts.map(p => [p.channel, p.text])).toEqual([['S-jo', 'Sammy <Lee> woke termag-12']]);
    expect(textOf(h.posts[0].blocks)).toContain('*Sammy &lt;Lee&gt;* woke *termag-12*');
    expect(textOf(h.posts[0].blocks)).toContain('"action_id":"chat_member_open"');
    expect(textOf(h.posts[0].blocks)).not.toContain('chat_member_start_box');
  });

  it('acknowledges the URL buttons, so Slack shows no error (Devin, #2693)', async () => {
    h.actions.clear();
    const app = { action: (id: string, fn: (a: unknown) => Promise<void>) => h.actions.set(id, fn) };
    registerChatMemberSlackActions(app);
    // The wait DM's Start is gone with Can wake (2026-12-08): only the URL buttons are registered.
    expect([...h.actions.keys()].sort()).toEqual(['chat_member_decline', 'chat_member_join', 'chat_member_open']);
    for (const id of ['chat_member_join', 'chat_member_decline', 'chat_member_open']) {
      const ack = vi.fn(async () => {});
      await h.actions.get(id)!({ ack });
      expect(ack).toHaveBeenCalled();
    }
    await dmChatInvite('m1');
    expect(textOf(h.posts.at(-1)!.blocks)).toContain('"action_id":"chat_member_join"');
  });
});
