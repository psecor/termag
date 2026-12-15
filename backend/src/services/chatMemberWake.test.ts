/** A chat member's wake and wait, and the owner's notice. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  wakes: [] as Array<Record<string, unknown>>,
  pushes: [] as Array<{ userId: string; title: string; navigate: string }>,
  held: { createdAt: new Date('2026-12-08T20:00:00Z') } as { createdAt: Date } | null,
  before: 0,
  countWhere: null as unknown,
  latest: null as null | { userId: string; at: Date },
  latestWhere: null as unknown,
}));
vi.mock('../db', () => ({
  prisma: {
    chatBoxWake: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { h.wakes.push(data); return data; }),
      findFirst: vi.fn(async (q: unknown) => { h.latestWhere = q; return h.latest; }),
    },
    chatHeldMessage: {
      findUnique: vi.fn(async () => h.held),
      count: vi.fn(async (q: unknown) => { h.countWhere = q; return h.before; }),
    },
    user: { findUnique: vi.fn(async () => ({ displayName: 'Sammy Lee', unixUsername: 'sammy' })) },
  },
}));
vi.mock('./webPush', () => ({
  appBaseUrl: () => 'https://t.example/termag',
  sendToUser: vi.fn(async (userId: string, p: { notification: { title: string; navigate: string } }) => {
    h.pushes.push({ userId, title: p.notification.title, navigate: p.notification.navigate });
    return { sent: 1, failed: 0, removed: 0 };
  }),
}));

const slack = vi.hoisted(() => ({ dms: [] as string[] }));
vi.mock('./chatMemberSlack', () => ({ dmOwnerOfWake: vi.fn(async () => { slack.dms.push('woke'); }) }));

import { WAKE_SHOWN_MS, latestMemberWake, memberWakePayload, noteMemberWake } from './chatMemberWake';

const chat = { instanceId: 'box1', boxName: 'termag-12', projectId: 'p1', workstreamId: 'ws1', workstream: 'feature', ownerId: 'owner', userId: 'u2' };

beforeEach(() => {
  h.wakes = []; h.pushes = []; h.before = 0; h.latest = null; slack.dms = [];
  h.held = { createdAt: new Date('2026-12-08T20:00:00Z') };
});

describe('chat member wake', () => {
  it('a wake is recorded and the owner told who woke which box, opening the chat', async () => {
    await noteMemberWake(chat);
    expect(h.wakes).toEqual([{ instanceId: 'box1', projectId: 'p1', workstreamId: 'ws1', userId: 'u2', ownerId: 'owner' }]);
    expect(h.pushes).toEqual([{ userId: 'owner', title: 'Sammy Lee woke termag-12', navigate: 'https://t.example/termag/p/p1?ws=feature' }]);
    expect(slack.dms).toEqual(['woke']);
  });

  it('the chat says who woke its box, only for a recent wake', async () => {
    const now = Date.parse('2026-12-08T20:10:00Z');
    expect(await latestMemberWake('ws1', now)).toBeNull();
    h.latest = { userId: 'u2', at: new Date('2026-12-08T20:05:00Z') };
    expect(await latestMemberWake('ws1', now)).toEqual({ by: { userId: 'u2', name: 'Sammy Lee' }, at: '2026-12-08T20:05:00.000Z' });
    expect(h.latestWhere).toMatchObject({ where: { workstreamId: 'ws1', at: { gte: new Date(now - WAKE_SHOWN_MS) } } });
  });

  it('the main chat opens without a workstream', () => {
    expect(memberWakePayload('Sammy', { ...chat, workstream: 'main' }, 'https://t').notification.navigate).toBe('https://t/p/p1');
  });
});
