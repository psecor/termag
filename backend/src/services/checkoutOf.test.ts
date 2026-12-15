import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows = new Map<string, { id: string; name: string; handoffFromWorkstreamId: string | null }>();
const findUnique = vi.fn(async ({ where }: { where: { id?: string; projectId_name?: { name: string } } }) => {
  const byName = where.projectId_name?.name;
  return [...rows.values()].find(r => (byName ? r.name === byName : r.id === where.id)) ?? null;
});
vi.mock('../db', () => ({ prisma: { workstream: { findUnique: (a: never) => findUnique(a) } } }));

const { checkoutNameOf } = await import('./checkoutOf');

describe('checkoutNameOf (Hand off with Restart; Bugbot, #2339)', () => {
  beforeEach(() => {
    rows.clear();
    findUnique.mockClear();
    for (const r of [
      { id: 'w1', name: 'fix-login', handoffFromWorkstreamId: null },
      { id: 'w2', name: 'fix-login-2', handoffFromWorkstreamId: 'w1' },
      { id: 'w3', name: 'fix-login-2-2', handoffFromWorkstreamId: 'w2' },
      { id: 'w4', name: 'loop-a', handoffFromWorkstreamId: 'w5' },
      { id: 'w5', name: 'loop-b', handoffFromWorkstreamId: 'w4' },
    ]) rows.set(r.id, r);
  });

  it('is a session\'s own checkout, or main for main and a thread chat, with no read for those', async () => {
    expect(await checkoutNameOf('p1', 'fix-login')).toBe('fix-login');
    findUnique.mockClear();
    expect(await checkoutNameOf('p1', 'main')).toBe('main');
    expect(await checkoutNameOf('p1', 'thread-0123456789abcdef')).toBe('main');
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('follows a continuation up its chain to the checkout it runs in', async () => {
    expect(await checkoutNameOf('p1', 'fix-login-2')).toBe('fix-login');
    expect(await checkoutNameOf('p1', 'fix-login-2-2')).toBe('fix-login');
  });

  it('follows a long chain all the way to its root (Devin, #2339)', async () => {
    let prev = 'w1';
    for (let i = 2; i <= 18; i++) { rows.set(`c${i}`, { id: `c${i}`, name: `fix-login-c${i}`, handoffFromWorkstreamId: prev }); prev = `c${i}`; }
    expect(await checkoutNameOf('p1', 'fix-login-c18')).toBe('fix-login');
    const { checkoutRootOf } = await import('./checkoutOf');
    expect(await checkoutRootOf('fix-login-c18', 'c17')).toBe('fix-login');
  });

  it('ends on bad data: a loop, or a source gone', async () => {
    expect(['loop-a', 'loop-b']).toContain(await checkoutNameOf('p1', 'loop-a'));
    rows.delete('w1');
    expect(await checkoutNameOf('p1', 'fix-login-2')).toBe('fix-login-2');
  });
});
