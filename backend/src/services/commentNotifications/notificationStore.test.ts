import { describe, expect, it } from 'vitest';
import { ACTORS_MAX, MemoryNotificationStore, mergeActors, parseActors } from './notificationStore';

const at = (m: number) => new Date(Date.parse('2026-12-11T12:00:00Z') + m * 60_000);

describe('mergeActors', () => {
  it('puts the newest first, keeps each once, and names at most three', () => {
    const maya = { userId: 'maya' };
    const agent = { userId: 'jo', instanceId: 'box1' };
    const jo = { userId: 'jo' };
    expect(mergeActors(maya, [agent, maya])).toEqual([maya, agent]);
    expect(mergeActors(jo, [agent])).toEqual([jo, agent]);
    expect(mergeActors({ userId: 'd' }, [{ userId: 'a' }, { userId: 'b' }, { userId: 'c' }])).toHaveLength(ACTORS_MAX);
  });

  it('reads back only well-formed actors', () => {
    expect(parseActors([{ userId: 'a' }, { userId: 'b', instanceId: 'x' }, { userId: '' }, null, 'c', { instanceId: 'y' }]))
      .toEqual([{ userId: 'a' }, { userId: 'b', instanceId: 'x' }]);
    expect(parseActors({})).toEqual([]);
  });
});

describe('the memory store, as the SQL behaves', () => {
  const up = (s: MemoryNotificationStore, commentId: string, actor: string, m: number, reason: 'reply' | 'new-thread' = 'reply') =>
    s.upsertComment({ userId: 'jo', spaceId: 'sp', threadId: 't1', commentId, reason, actor: { userId: actor }, at: at(m) });

  it('counts a burst on one row, keeps its first reason, and starts over once read', async () => {
    const s = new MemoryNotificationStore();
    await up(s, 'c1', 'sam', 0, 'new-thread');
    await up(s, 'c2', 'maya', 1);
    let [row] = await s.list('jo', 50);
    expect(row).toMatchObject({ unreadCount: 2, reason: 'new-thread', latestCommentId: 'c2', readAt: null });
    expect(row.actors).toEqual([{ userId: 'maya' }, { userId: 'sam' }]);
    expect(await s.markRead('jo', row.id, at(2))).toBe(true);
    expect(await s.markRead('jo', row.id, at(2))).toBe(false);
    await up(s, 'c3', 'olive', 3);
    [row] = await s.list('jo', 50);
    expect(row).toMatchObject({ unreadCount: 1, reason: 'reply', latestCommentId: 'c3', readAt: null, actors: [{ userId: 'olive' }] });
  });
});
