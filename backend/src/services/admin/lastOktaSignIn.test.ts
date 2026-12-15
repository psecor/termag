import { afterEach, describe, expect, it, vi } from 'vitest';

const update = vi.hoisted(() => vi.fn());
vi.mock('../../db', () => ({ prisma: { user: { update } } }));

import { touchLastOktaSignIn } from './adminAccess';

afterEach(() => { vi.useRealTimers(); update.mockReset(); });

describe('touchLastOktaSignIn', () => {
  it('writes the time once per user per five minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    update.mockResolvedValue({});
    touchLastOktaSignIn('u-a');
    touchLastOktaSignIn('u-a');
    touchLastOktaSignIn('u-b');
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledWith({ where: { id: 'u-a' }, data: { lastOktaSignInAt: new Date('2026-12-03T10:00:00Z') } });
    vi.setSystemTime(new Date('2026-12-03T10:05:01Z'));
    touchLastOktaSignIn('u-a');
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('tries again at the next request when the write failed', async () => {
    update.mockRejectedValueOnce(new Error('db down')).mockResolvedValue({});
    touchLastOktaSignIn('u-c');
    await Promise.resolve(); await Promise.resolve();
    touchLastOktaSignIn('u-c');
    expect(update).toHaveBeenCalledTimes(2);
  });
});
