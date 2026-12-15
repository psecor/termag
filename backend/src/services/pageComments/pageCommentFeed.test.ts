import { describe, expect, it } from 'vitest';
import { commentChangePayload, pageCommentFeed, parseCommentChange } from './pageCommentFeed';
import { MemorySpaceStore } from '../spaces/spacesTestkit';

describe('the payload', () => {
  it('round-trips a change and refuses anything malformed', () => {
    const c = { spaceId: 's1', path: 'plan.html', kind: 'resolve' as const, thread: 't1' };
    expect(parseCommentChange(commentChangePayload(c)!)).toEqual(c);
    expect(parseCommentChange('{"s":"s1","p":"plan.html","k":"edit","t":"t1"}')).toBeNull();
    expect(parseCommentChange('{"s":"s1","k":"add","t":"t1"}')).toBeNull();
    expect(parseCommentChange('not json')).toBeNull();
  });

  it('drops a change too big to notify rather than cutting it', () => {
    expect(commentChangePayload({ spaceId: 's', path: 'x'.repeat(9000), kind: 'add', thread: 't' })).toBeNull();
  });
});

describe('pageCommentFeed', () => {
  async function setup() {
    const store = new MemorySpaceStore();
    for (const u of ['alice', 'bob', 'carol']) store.addUser(u);
    const space = await store.createSpace({ name: 'plans', description: null, userId: 'alice' });
    await store.addMember({ spaceId: space.id, email: 'bob@example.com', role: 'viewer', addedById: 'alice' });
    const got: Array<{ who: string; frame: unknown }> = [];
    const clients = ['alice', 'bob', 'bob', 'carol'].map(who => ({ userId: who, send: (f: string) => { got.push({ who, frame: JSON.parse(f) }); } }));
    return { store, space, got, feed: pageCommentFeed({ store, clients: () => clients }) };
  }

  it('tells every socket of each person who can read the space, and nobody else', async () => {
    const { space, got, feed } = await setup();
    expect(await feed.deliver({ spaceId: space.id, path: 'plan.html', kind: 'add', thread: 't1' })).toBe(3);
    expect(got.map(g => g.who).sort()).toEqual(['alice', 'bob', 'bob']);
    expect(got[0].frame).toEqual({ type: 'page-comment', space: 'plans', path: 'plan.html', kind: 'add', thread: 't1' });
  });

  it('sends nothing for a space that is gone or named instead of by id', async () => {
    const { store, space, got, feed } = await setup();
    expect(await feed.deliver({ spaceId: 'plans', path: 'p', kind: 'add', thread: 't' })).toBe(0);
    await store.markDeleted(space.id);
    expect(await feed.deliver({ spaceId: space.id, path: 'p', kind: 'add', thread: 't' })).toBe(0);
    expect(got).toEqual([]);
  });

  it('resyncs every socket, naming nothing', async () => {
    const { got, feed } = await setup();
    expect(await feed.resync()).toBe(4);
    expect(new Set(got.map(g => JSON.stringify(g.frame)))).toEqual(new Set(['{"type":"page-comment","resync":true}']));
  });
});
