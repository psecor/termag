import { describe, expect, it, vi } from 'vitest';

const findMany = vi.hoisted(() => vi.fn(async () => [{ createdAt: new Date('2026-12-01T00:00:00Z') }]));
vi.mock('../../db', () => ({ prisma: { user: { findMany } } }));

const { userGrowth } = await import('./userGrowth');

describe('userGrowth', () => {
  it('leaves out an account SCIM made that has not signed in yet, so provisioning does not count as a first sign-in', async () => {
    await userGrowth('week');
    expect(findMany).toHaveBeenCalledWith({ where: { NOT: { googleId: { startsWith: 'okta:scim:' } } }, select: { createdAt: true } });
  });
});
