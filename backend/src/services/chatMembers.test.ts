import { describe, expect, it } from 'vitest';
import { CHAT_MEMBER_DEFAULTS, CHAT_MEMBER_STATUSES, chatMayDo, isChatMemberLive, isChatMemberStatus, nextChatMemberStatus } from './chatMembers';

describe('nextChatMemberStatus', () => {
  it('invites a person with no row, and reopens every ended row', () => {
    for (const from of [null, 'declined', 'withdrawn', 'removed', 'left'] as const) {
      expect(nextChatMemberStatus(from, 'invite', 'owner'), String(from)).toEqual({ ok: true, status: 'invited' });
    }
  });

  it("won't invite someone already invited or in, so a second click keeps their switches", () => {
    expect(nextChatMemberStatus('invited', 'invite', 'owner')).toEqual({ ok: false, code: 'already-invited' });
    expect(nextChatMemberStatus('joined', 'invite', 'owner')).toEqual({ ok: false, code: 'already-member' });
  });

  it('takes an answer only to a pending invite', () => {
    expect(nextChatMemberStatus('invited', 'accept', 'self')).toEqual({ ok: true, status: 'joined' });
    expect(nextChatMemberStatus('invited', 'decline', 'self')).toEqual({ ok: true, status: 'declined' });
    for (const from of [null, 'joined', 'declined', 'withdrawn', 'removed', 'left'] as const) {
      expect(nextChatMemberStatus(from, 'accept', 'self').ok, String(from)).toBe(false);
    }
  });

  it('lets the owner withdraw an invite and remove a member, and a member leave', () => {
    expect(nextChatMemberStatus('invited', 'withdraw', 'owner')).toEqual({ ok: true, status: 'withdrawn' });
    expect(nextChatMemberStatus('joined', 'remove', 'owner')).toEqual({ ok: true, status: 'removed' });
    expect(nextChatMemberStatus('joined', 'leave', 'self')).toEqual({ ok: true, status: 'left' });
    expect(nextChatMemberStatus('invited', 'remove', 'owner')).toEqual({ ok: false, code: 'not-member' });
    expect(nextChatMemberStatus('joined', 'withdraw', 'owner')).toEqual({ ok: false, code: 'not-invited' });
  });

  it('refuses an action from the wrong side', () => {
    expect(nextChatMemberStatus(null, 'invite', 'self')).toEqual({ ok: false, code: 'not-allowed' });
    expect(nextChatMemberStatus('invited', 'accept', 'owner')).toEqual({ ok: false, code: 'not-allowed' });
    expect(nextChatMemberStatus('joined', 'remove', 'self')).toEqual({ ok: false, code: 'not-allowed' });
    expect(nextChatMemberStatus('joined', 'leave', 'owner')).toEqual({ ok: false, code: 'not-allowed' });
  });
});

describe('chatMayDo', () => {
  const member = (status: Parameters<typeof nextChatMemberStatus>[0], switches = CHAT_MEMBER_DEFAULTS) => ({ owner: false as const, status, switches });

  it('lets the owner do everything', () => {
    for (const a of ['read', 'send', 'stop', 'approve', 'wake', 'settings', 'manage-members'] as const) expect(chatMayDo({ owner: true }, a)).toBe(true);
  });

  it('lets a joined member read, send and stop, but never change settings or members', () => {
    for (const a of ['read', 'send', 'stop'] as const) expect(chatMayDo(member('joined'), a), a).toBe(true);
    for (const a of ['settings', 'manage-members'] as const) expect(chatMayDo(member('joined', { canApprove: true }), a), a).toBe(false);
  });

  it('gates approvals on Can approve, off by default; a joined member always wakes the box (no Can wake)', () => {
    expect(chatMayDo(member('joined'), 'approve')).toBe(false);
    expect(chatMayDo(member('joined'), 'wake')).toBe(true);
    expect(chatMayDo(member('joined', { canApprove: true }), 'approve')).toBe(true);
    expect(chatMayDo(member('joined', { canApprove: true }), 'wake')).toBe(true);
  });

  it('gives anyone not joined nothing at all', () => {
    for (const status of [null, 'invited', 'declined', 'withdrawn', 'removed', 'left'] as const) {
      for (const a of ['read', 'send', 'stop', 'approve', 'wake'] as const) {
        expect(chatMayDo(member(status, { canApprove: true }), a), `${status} ${a}`).toBe(false);
      }
    }
  });
});

describe('statuses', () => {
  it('knows its statuses, and which still hold a place in People', () => {
    expect(CHAT_MEMBER_STATUSES.every(isChatMemberStatus)).toBe(true);
    expect(isChatMemberStatus('pending')).toBe(false);
    expect(CHAT_MEMBER_STATUSES.filter(isChatMemberLive)).toEqual(['invited', 'joined']);
  });
});
