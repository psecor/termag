import { describe, expect, it } from 'vitest';
import { anchorQuote, inboxItems, ITEM_BODY_MAX, type InboxComment } from './inboxView';
import type { NotificationRow } from './notificationStore';

const t = new Date('2026-12-11T12:00:00Z');

function row(o: Partial<NotificationRow> = {}): NotificationRow {
  return {
    id: 'n1', userId: 'jo', kind: 'comment', groupKey: 'comment-thread:t1', reason: 'reply', spaceId: 'sp', threadId: 't1',
    latestCommentId: 'c3', actors: [{ userId: 'maya' }, { userId: 'jo', instanceId: 'box1' }], unreadCount: 3, lastEventAt: t,
    readAt: null, ...o,
  };
}

const comment = (o: Partial<InboxComment> & { id: string }): InboxComment => ({
  path: 'plan.html', anchor: null, body: 'hi', authorUserId: 'jo', actorInstanceId: null, resolvedAt: null, ...o,
});

const facts = (comments: InboxComment[]) => ({
  viewer: 'jo',
  comments: new Map(comments.map(c => [c.id, c])),
  spaceNames: new Map([['sp', 'checkout-v2']]),
  person: (id: string) => ({ jo: 'Jo', maya: 'Maya Chen', hal: 'Hal' } as Record<string, string>)[id] ?? 'A former member',
  box: (id: string) => ({ box1: 'termag-12', box7: 'termag-7' } as Record<string, string>)[id] ?? null,
});

describe('inboxItems', () => {
  it('reads the thread and the newest comment, and names your agent as yours', () => {
    const [item] = inboxItems([row()], facts([
      comment({ id: 't1', path: 'plans/plan.html', anchor: { quote: { exact: ' Phase 1: 5% of EU traffic ' } } }),
      comment({ id: 'c3', authorUserId: 'maya', body: 'Looks right.' }),
    ]));
    expect(item).toMatchObject({
      unread: true, count: 3, space: 'checkout-v2', path: 'plans/plan.html', thread: 't1', yourThread: true, startedBy: { userId: 'jo', name: 'Jo' },
      quote: 'Phase 1: 5% of EU traffic', body: 'Looks right.', bodyBy: { name: 'Maya Chen' },
    });
    expect(item.actors).toEqual([{ userId: 'maya', name: 'Maya Chen' }, { userId: 'jo', name: 'Jo', agent: { mine: true, box: 'termag-12' } }]);
  });

  it("names someone else's agent by its owner and box, and falls back to the thread when the newest comment is gone", () => {
    const [item] = inboxItems([row({ actors: [{ userId: 'hal', instanceId: 'box7' }], readAt: t, latestCommentId: 'gone' })],
      facts([comment({ id: 't1', authorUserId: 'hal', body: 'x'.repeat(400) })]));
    expect(item.actors).toEqual([{ userId: 'hal', name: 'Hal', agent: { mine: false, box: 'termag-7' } }]);
    expect(item).toMatchObject({ unread: false, count: 0, yourThread: false });
    expect(item.body).toHaveLength(ITEM_BODY_MAX);
    expect(item.body.endsWith('…')).toBe(true);
  });

  it('leaves out a row whose thread or space it cannot read back', () => {
    expect(inboxItems([row({ threadId: 'missing' }), row({ spaceId: 'other' })], facts([comment({ id: 't1' })]))).toEqual([]);
  });

  it('takes a quote only from an anchor that has one', () => {
    expect(anchorQuote(null)).toBeNull();
    expect(anchorQuote({ path: [1, 2] })).toBeNull();
    expect(anchorQuote({ quote: { exact: '   ' } })).toBeNull();
    expect(anchorQuote({ quote: { exact: 'x' } })).toBe('x');
  });
});
