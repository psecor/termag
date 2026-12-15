// Multiplayer chat's people as the browser reads them (chatPeople.ts).
import { describe, expect, it } from 'vitest';
import type { ChatPeopleAnswer } from '../services/api';
import {
  answersApprovals, chatHasOthers, chatPeopleIn, facepileLabel, inviteButtonLabel, inviteRefusalText, memberSub, peopleHead, personHue,
  personInitials, sameEmail, senderPairs, typedInvitees, typingLine, typingOthers, watchedApprovalStatus,
} from './chatPeople';

const answer = (over: Partial<ChatPeopleAnswer> = {}): ChatPeopleAnswer => ({
  you: { role: 'owner' },
  owner: { id: 'u1', name: 'Jo Avery', here: true, typing: false },
  members: [
    { memberId: 'm1', userId: 'u2', name: 'Sammy Lee', status: 'joined', canApprove: true, invitedAt: '2026-12-08T15:00:00Z', joinedAt: '2026-12-08T15:05:00Z', here: true, typing: false },
    { memberId: 'm2', userId: 'u3', name: 'Harsh Patel', status: 'joined', canApprove: false, invitedAt: '2026-12-08T15:00:00Z', joinedAt: '2026-12-08T15:06:00Z', here: true, typing: true },
    { memberId: 'm3', userId: 'u4', name: 'Priya Raman', status: 'invited', canApprove: false, invitedAt: '2026-12-08T15:20:00Z', joinedAt: null, here: false, typing: false },
  ],
  shares: [{ userId: 'u5', name: 'Hal Brook', via: 'project-share', here: false, typing: false }],
  fullAccess: false,
  ...over,
});

describe('chatPeople', () => {
  it('puts the owner first, then joined members, then shares, and leaves invitees out of the facepile', () => {
    expect(chatPeopleIn(answer()).map(p => [p.name, p.role])).toEqual([
      ['Jo Avery', 'owner'], ['Sammy Lee', 'member'], ['Harsh Patel', 'member'], ['Hal Brook', 'share'],
    ]);
    expect(facepileLabel(chatPeopleIn(answer()))).toBe('Jo, Sammy, Harsh, Hal');
  });

  it('lists someone who is both a member and a share once, as the member', () => {
    const both = answer({ shares: [{ userId: 'u2', name: 'Sammy Lee', via: 'project-share', here: true, typing: false }] });
    expect(chatPeopleIn(both).map(p => [p.userId, p.role])).toEqual([['u1', 'owner'], ['u2', 'member'], ['u3', 'member']]);
    expect(peopleHead(both).count).toBe(4);
  });

  it('counts invitees in People and who has it open', () => {
    expect(peopleHead(answer())).toEqual({ count: 5, here: 3 });
  });

  it('counts an invitee who is also a project share once (Bugbot, #2705)', () => {
    const both = answer({ shares: [{ userId: 'u4', name: 'Priya Raman', via: 'project-share', here: false, typing: false }] });
    expect(peopleHead(both).count).toBe(4);
  });

  it('keeps typed addresses as typed, and matches an answer in either casing (Devin, #2705)', () => {
    expect(typedInvitees('Bob@X.test, sam@x.test bob@x.test')).toEqual(['Bob@X.test', 'sam@x.test']);
    expect(typedInvitees('Bob')).toBeNull();
    expect(sameEmail('Bob@X.test', 'bob@x.test')).toBe(true);
  });

  it('polls fast only once someone else is in it or invited', () => {
    expect(chatHasOthers(null)).toBe(false);
    expect(chatHasOthers(answer({ members: [], shares: [] }))).toBe(false);
    expect(chatHasOthers(answer({ shares: [] }))).toBe(true);
  });

  it('says who is typing, never the viewer', () => {
    const a = answer();
    expect(typingLine(typingOthers(a, 'u1'))).toBe('Harsh is typing');
    expect(typingOthers(a, 'u3')).toEqual([]);
    const two = answer({ owner: { ...a.owner, typing: true } });
    expect(typingLine(typingOthers(two, 'u2'))).toBe('Jo and Harsh are typing');
    expect(typingLine([...typingOthers(two, 'u9'), ...typingOthers(two, 'u9')])).toBe('4 people are typing');
  });

  it('draws initials and a steady hue', () => {
    expect(personInitials('Sammy Lee')).toBe('SL');
    expect(personInitials('priya@example.com')).toBe('P');
    expect(personInitials('')).toBe('?');
    expect(personHue('u2')).toBe(personHue('u2'));
    expect(personHue('u2')).toBeGreaterThanOrEqual(0);
    expect(personHue('u2')).toBeLessThan(360);
  });

  it("says each person's state under their name", () => {
    const now = new Date('2026-12-08T16:00:00Z');
    const [sammy, harsh, priya] = answer().members;
    expect(memberSub(sammy, now)).toBe('Here now');
    expect(memberSub(harsh, now)).toBe('Typing');
    expect(memberSub({ ...sammy, here: false }, now)).toMatch(/^Joined \d/);
    expect(memberSub(priya, now)).toMatch(/^Invited \d.* · hasn't joined$/);
    expect(memberSub({ ...priya, invitedAt: 'nope' }, now)).toBe("Invited · hasn't joined");
  });

  it('words each refusal and the button', () => {
    expect(inviteRefusalText('a@x.com', 'unknown-user')).toContain("hasn't signed in to termag");
    expect(inviteRefusalText('a@x.com', 'shared')).toContain('Project settings');
    expect(inviteRefusalText('a@x.com', 'what')).toBe("Couldn't invite a@x.com.");
    expect(inviteButtonLabel(0)).toBe('Invite');
    expect(inviteButtonLabel(1)).toBe('Invite');
    expect(inviteButtonLabel(2)).toBe('Invite 2 people');
  });
});

describe('approvals in a multiplayer chat', () => {
  const member = (canApprove: boolean) => ({ role: 'member' as const, memberId: 'm1', canApprove });
  it("follows a member's Can approve from People, which is fresher than the history's word", () => {
    expect(answersApprovals('watch', member(true), false)).toBe(true);
    expect(answersApprovals('answer', member(false), false)).toBe(false);
    expect(answersApprovals('answer', undefined, false)).toBe(true);
  });
  it("lets nobody but the owner answer when the orchestrator doesn't say approvalsYou", () => {
    expect(answersApprovals(undefined, member(true), false)).toBe(false);
    expect(answersApprovals(undefined, { role: 'owner' }, true)).toBe(true);
  });
  it('says a watcher waits on the owner, not "Needs you"', () => {
    const asks = { tone: 'approval' as const, text: 'Needs you · allow or deny: Open a draft PR' };
    expect(watchedApprovalStatus(asks, false, 'Jo Avery')).toEqual({ tone: 'working', text: 'Working · waiting for Jo to allow or deny' });
    expect(watchedApprovalStatus(asks, true, 'Jo Avery')).toBe(asks);
    const idle = { tone: 'idle' as const, text: 'Idle · your turn' };
    expect(watchedApprovalStatus(idle, false, 'Jo Avery')).toBe(idle);
    // A Codex question is the owner's to answer, whoever else answers approvals (Devin, #2687).
    const question = { tone: 'approval' as const, needs: 'question' as const, text: 'Needs you · answer: Which branch?' };
    expect(watchedApprovalStatus(question, true, 'Jo Avery')).toEqual({ tone: 'working', text: 'Working · waiting for Jo to answer' });
  });
});

describe('senderPairs', () => {
  const solo = answer({ members: [], shares: [] });
  it('names no one in a chat of one, until the transcript holds someone else\'s message (all since removed or left)', () => {
    expect(senderPairs(solo)).toBeNull();
    expect(senderPairs(solo, true)).toEqual([['u1', 'Jo Avery']]);
    expect(senderPairs(answer())?.map(([id]) => id)).toEqual(['u1', 'u2', 'u3', 'u5']);
    expect(senderPairs(null, true)).toBeNull();
  });
});
