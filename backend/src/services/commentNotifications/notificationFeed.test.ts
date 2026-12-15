import { describe, expect, it } from 'vitest';
import { notificationFeed, notificationPayload, parseNotificationPayload } from './notificationFeed';

describe('the notification feed', () => {
  it('round-trips a user id and refuses anything else', () => {
    expect(parseNotificationPayload(notificationPayload('u1'))).toBe('u1');
    for (const bad of ['', 'nope', '{}', '{"u":""}', '{"u":3}', 'null']) expect(parseNotificationPayload(bad)).toBeNull();
  });

  it("sends the frame to that person's sockets only, and names nothing", () => {
    const got: Array<[string, string]> = [];
    const clients = ['u1', 'u2', 'u1'].map(userId => ({ userId, send: (f: string) => { got.push([userId, f]); } }));
    const feed = notificationFeed(() => clients);
    expect(feed.deliver('u1')).toBe(2);
    expect(got).toEqual([['u1', '{"type":"notification"}'], ['u1', '{"type":"notification"}']]);
    got.length = 0;
    expect(feed.resync()).toBe(3);
    expect(got.every(([, f]) => f === '{"type":"notification","resync":true}')).toBe(true);
  });
});
