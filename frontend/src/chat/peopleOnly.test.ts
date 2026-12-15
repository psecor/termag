// @vitest-environment jsdom
// People-only messages in a shared chat (chat/peopleOnly.ts).
import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatPeopleAnswer, PeopleOnlyMessage } from '../services/api';
import type { ChatItem } from './sdkChat';
import { alsoReadLine, namesList, peopleOnlyPlaceholder, readRecipient, recipientKey, withPeopleOnly, withPosted } from './peopleOnly';

const people = {
  you: { role: 'owner' }, owner: { id: 'jo', name: 'Jo Avery', here: true, typing: false },
  members: [{ memberId: 'm1', userId: 'sammy', name: 'Sammy Lee', status: 'joined', invitedAt: '', joinedAt: '', here: true, typing: false }],
  shares: [{ userId: 'hal', name: 'Hal Brook', via: 'project-share', here: false, typing: false }], fullAccess: false,
} as unknown as ChatPeopleAnswer;

const msg = (id: string, at: string, userId = 'sammy'): PeopleOnlyMessage => ({ id, from: { userId, name: userId }, text: id, at, toAgentAt: null });
const user = (key: string, at?: string, pending?: boolean): ChatItem => ({ kind: 'user', key, text: key, ...(at ? { at } : {}), ...(pending ? { pending } : {}) });
const reply = (key: string): ChatItem => ({ kind: 'text', key, text: key, streaming: false });

describe('withPeopleOnly', () => {
  it('changes nothing with no people-only messages', () => {
    const items = [user('a', '2026-12-10T18:00:00Z')];
    expect(withPeopleOnly(items, [], people)).toBe(items);
  });

  it("puts each before the first message to the agent sent after it, after the agent's reply", () => {
    const items = [user('a', '2026-12-10T18:00:00Z'), reply('r1'), user('do it', '2026-12-10T18:05:00Z'), reply('r2')];
    const out = withPeopleOnly(items, [msg('p2', '2026-12-10T18:03:00Z', 'jo'), msg('p1', '2026-12-10T18:02:00Z')], people);
    expect(out.map(i => i.key)).toEqual(['a', 'r1', 'people:p1', 'people:p2', 'do it', 'r2']);
    expect(out[2]).toMatchObject({ kind: 'user', peopleOnly: true, text: 'p1', from: { id: 'sammy', role: 'member' } });
    expect(out[3]).toMatchObject({ from: { id: 'jo', role: 'owner' } });
  });

  it('puts the newest at the end, and older ones before a message still on its way', () => {
    const items = [user('a', '2026-12-10T18:00:00Z'), reply('r1'), user('sending', undefined, true)];
    expect(withPeopleOnly(items, [msg('p1', '2026-12-10T18:02:00Z', 'hal')], people).map(i => i.key)).toEqual(['a', 'r1', 'people:p1', 'sending']);
    expect(withPeopleOnly([user('a', '2026-12-10T18:00:00Z')], [msg('p1', '2026-12-10T18:02:00Z', 'hal')], people)[1])
      .toMatchObject({ key: 'people:p1', from: { role: 'share' } });
  });
});

describe('withPosted', () => {
  it("keeps a read's list, and adds this viewer's posts it left out, in time order (Bugbot, #2800)", () => {
    const read = [msg('p1', '2026-12-10T18:01:00Z'), msg('p3', '2026-12-10T18:03:00Z')];
    expect(withPosted(read, [msg('p3', '2026-12-10T18:03:00Z')]).map(m => m.id)).toEqual(['p1', 'p3']);
    expect(withPosted(read, [msg('p2', '2026-12-10T18:02:00Z', 'jo')]).map(m => m.id)).toEqual(['p1', 'p2', 'p3']);
    expect(withPosted([], [])).toEqual([]);
  });
});

describe('the pick', () => {
  beforeEach(() => localStorage.clear());

  it("is the person's own, per chat, the agent until they choose People only", () => {
    const key = recipientKey('sammy', 'p1', 'main');
    expect(key).toBe('termag:chat-to:sammy:p1/main');
    expect(readRecipient(key)).toBe('agent');
    localStorage.setItem(key, 'people');
    expect(readRecipient(key)).toBe('people');
    expect(readRecipient(recipientKey('jo', 'p1', 'main'))).toBe('agent');
    expect(readRecipient(recipientKey('sammy', 'p1', 'other'))).toBe('agent');
    expect(readRecipient(null)).toBe('agent');
  });
});

describe('the words', () => {
  it('names the others in the placeholder, and the agent', () => {
    expect(peopleOnlyPlaceholder({ others: ['Jo', 'Priya'], agentName: 'Claude' })).toBe("Message Jo and Priya. Claude won't answer.");
    expect(namesList(['A', 'B', 'C'])).toBe('A, B and C');
    expect(namesList([])).toBe('the people here');
  });

  it('says how many the agent read', () => {
    expect(alsoReadLine('Claude', 2)).toBe('Claude also read the 2 people-only messages above');
    expect(alsoReadLine('Codex', 1)).toBe('Codex also read the people-only message above');
  });
});
