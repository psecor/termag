import { describe, expect, it } from 'vitest';
import { inviteErrorText, inviteLine, withoutInvite } from './shareInvites';

const invite = (over: Partial<{ id: string; projectName: string; inviterName: string; inviterUsername: string }> = {}) => ({
  id: 'i1', projectName: 'peer-reviews', inviterName: 'Mitchell Suzuki', inviterUsername: 'msuzuki', createdAt: '2026-11-18T22:44:30Z', ...over,
});

describe('inviteLine', () => {
  it('names the inviter and the project', () => {
    expect(inviteLine(invite())).toBe('Mitchell Suzuki shared peer-reviews with you');
  });
  it('falls back to the username, then to someone', () => {
    expect(inviteLine(invite({ inviterName: '' }))).toBe('msuzuki shared peer-reviews with you');
    expect(inviteLine(invite({ inviterName: ' ', inviterUsername: '' }))).toBe('Someone shared peer-reviews with you');
  });
});

describe('inviteErrorText', () => {
  const err = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });
  it('says sharing is off for the invitee on sharing_disabled', () => {
    expect(inviteErrorText(err(403, { code: 'sharing_disabled', error: 'Sharing projects is turned off' }), 'accept'))
      .toBe("Sharing isn't on for you yet, so this invite can't be accepted.");
  });
  it('says the invite is gone on a 404', () => {
    expect(inviteErrorText(err(404, { error: 'Invite not found' }), 'decline')).toBe('That invite is gone: it was answered or withdrawn.');
  });
  it("uses the backend's words, else a fallback per action", () => {
    expect(inviteErrorText(err(500, { error: 'boom' }), 'accept')).toBe('boom');
    expect(inviteErrorText(new Error('offline'), 'accept')).toBe("Couldn't accept the invite");
    expect(inviteErrorText(undefined, 'decline')).toBe("Couldn't decline the invite");
  });
});

describe('withoutInvite', () => {
  it('drops only the answered one', () => {
    expect(withoutInvite([invite(), invite({ id: 'i2' })], 'i1').map(i => i.id)).toEqual(['i2']);
  });
});
