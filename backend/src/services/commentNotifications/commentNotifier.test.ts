import { describe, expect, it, vi } from 'vitest';
import { commentNotifier, type CommentNotifierDeps, type WrittenComment } from './commentNotifier';
import { MemoryNotificationStore } from './notificationStore';
import type { SpaceRole } from '../spaces/spaceAccess';

const at = new Date('2026-12-11T12:00:00Z');

function setup(over: Partial<CommentNotifierDeps> = {}) {
  const store = new MemoryNotificationStore();
  const published: string[] = [];
  const members = new Map<string, SpaceRole>([['jo', 'owner'], ['maya', 'editor'], ['sam', 'viewer']]);
  const notify = commentNotifier({
    store,
    threadWriters: async () => ['jo', 'maya', 'gone'],
    members: async () => members,
    wants: async () => true,
    publish: u => { published.push(u); },
    ...over,
  });
  return { store, published, members, notify };
}

const reply = (o: Partial<WrittenComment> = {}): WrittenComment => ({
  id: 'r1', spaceId: 'sp', threadId: 't1', authorUserId: 'sam', actorInstanceId: null, createdAt: at, ...o,
});

describe('commentNotifier', () => {
  it("writes a row and a frame for each person in the thread who can still read the space", async () => {
    const { store, published, notify } = setup();
    expect((await notify(reply())).sort()).toEqual(['jo', 'maya']);
    expect(published.sort()).toEqual(['jo', 'maya']);
    const [row] = await store.list('jo', 50);
    expect(row).toMatchObject({ reason: 'reply', threadId: 't1', latestCommentId: 'r1', unreadCount: 1, actors: [{ userId: 'sam' }] });
  });

  it("tells a new thread's space owners, with the thread as its own group", async () => {
    const { store, notify } = setup();
    expect(await notify(reply({ id: 't9', threadId: null }))).toEqual(['jo']);
    expect((await store.list('jo', 50))[0]).toMatchObject({ reason: 'new-thread', threadId: 't9', groupKey: 'comment-thread:t9' });
  });

  it("counts an agent's reply for its own owner", async () => {
    const { store, notify } = setup();
    await notify(reply({ authorUserId: 'jo', actorInstanceId: 'box1' }));
    expect((await store.list('jo', 50))[0].actors).toEqual([{ userId: 'jo', instanceId: 'box1' }]);
  });

  it('skips people with the flag or every switch off, and a space that is gone', async () => {
    const { notify } = setup({ wants: async u => u !== 'maya' });
    expect(await notify(reply())).toEqual(['jo']);
    const gone = setup({ members: async () => null });
    expect(await gone.notify(reply())).toEqual([]);
  });

  it("goes on past one person's failed row", async () => {
    const { store, notify } = setup();
    const real = store.upsertComment.bind(store);
    vi.spyOn(store, 'upsertComment').mockImplementation(async u => { if (u.userId === 'jo') throw new Error('boom'); return real(u); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await notify(reply())).toEqual(['maya']);
    warn.mockRestore();
  });
});
