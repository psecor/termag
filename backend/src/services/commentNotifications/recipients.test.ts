import { describe, expect, it } from 'vitest';
import { commentRecipients } from './recipients';

describe('commentRecipients', () => {
  it('tells everyone in the thread about a reply, but not the person who typed it', () => {
    expect(commentRecipients({
      reason: 'reply', authorUserId: 'maya', actorInstanceId: null, threadWriters: ['jo', 'maya', 'sam'], spaceOwners: ['jo', 'olive'],
    }).sort()).toEqual(['jo', 'sam']);
  });

  it("tells an agent's owner about their own agent's reply", () => {
    expect(commentRecipients({
      reason: 'reply', authorUserId: 'jo', actorInstanceId: 'box1', threadWriters: ['jo', 'maya'], spaceOwners: [],
    }).sort()).toEqual(['jo', 'maya']);
  });

  it("tells the space's owners about a new thread, not a reply's owners outside the thread", () => {
    expect(commentRecipients({
      reason: 'new-thread', authorUserId: 'sam', actorInstanceId: null, threadWriters: [], spaceOwners: ['jo', 'olive'],
    }).sort()).toEqual(['jo', 'olive']);
    expect(commentRecipients({
      reason: 'reply', authorUserId: 'sam', actorInstanceId: null, threadWriters: ['sam', 'maya'], spaceOwners: ['jo'],
    })).toEqual(['maya']);
  });

  it('never tells an owner who typed the new thread, but does when their agent wrote it', () => {
    expect(commentRecipients({ reason: 'new-thread', authorUserId: 'jo', actorInstanceId: null, threadWriters: [], spaceOwners: ['jo'] })).toEqual([]);
    expect(commentRecipients({ reason: 'new-thread', authorUserId: 'jo', actorInstanceId: 'box1', threadWriters: [], spaceOwners: ['jo'] })).toEqual(['jo']);
  });
});
