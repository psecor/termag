import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { dropUserSockets, trackUserSocket } from './userSockets';

function fakeSocket() {
  const ws = Object.assign(new EventEmitter(), { close: vi.fn(), terminate: vi.fn() });
  return ws;
}

describe('userSockets', () => {
  it('closes every socket a user holds, and only theirs', () => {
    const a = fakeSocket(); const b = fakeSocket(); const other = fakeSocket();
    trackUserSocket('u-riley', a as any);
    trackUserSocket('u-riley', b as any);
    trackUserSocket('u-sam', other as any);
    expect(dropUserSockets('u-riley', 'owner suspended')).toBe(2);
    expect(a.close).toHaveBeenCalledWith(1008, 'owner suspended');
    expect(b.close).toHaveBeenCalledWith(1008, 'owner suspended');
    expect(other.close).not.toHaveBeenCalled();
  });

  it('forgets a socket that closed', () => {
    const a = fakeSocket();
    trackUserSocket('u-ada', a as any);
    a.emit('close');
    expect(dropUserSockets('u-ada', 'owner suspended')).toBe(0);
  });
});
