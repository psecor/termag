import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ user: { updateMany: vi.fn(), update: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() } }));
vi.mock('../db', () => ({ prisma: db }));
vi.mock('../routes/auth', () => ({ upsertAllowlistedUser: vi.fn() }));
vi.mock('./suspension', () => ({ suspendUser: vi.fn(), liftSuspension: vi.fn() }));
vi.mock('./userByEmail', () => ({ findUserByEmail: vi.fn() }));

const { prismaScimDeps } = await import('./scimUsers');

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ALLOWED_USERS', '@example.com');
  vi.stubEnv('ADMIN_USERS', '');
});

describe('linked', () => {
  it('finds the second accounts by the link in the reason, also after an admin appended to it', async () => {
    db.user.findMany.mockResolvedValue([]);
    await prismaScimDeps('t').linked('u1');
    expect(db.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [
      { suspendedReason: 'deprovisioned by Okta (SCIM); same person as u1' },
      { suspendedReason: { startsWith: 'deprovisioned by Okta (SCIM); same person as u1; ' } },
    ] } }));
  });
});

describe('rename', () => {
  it('writes only while the row still holds the synthetic provider id, is not an admin and owns no box, in the one update', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'member', adminSource: null });
    db.user.updateMany.mockResolvedValue({ count: 1 });
    expect(await prismaScimDeps('t').rename('u1', 'new.name@example.com')).toBe(true);
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', googleId: { startsWith: 'okta:scim:' }, role: { not: 'admin' }, instances: { none: {} } },
      data: { googleEmail: 'new.name@example.com', googleId: 'okta:scim:new.name@example.com', unixUsername: 'new.name' },
    });
  });
  it('refuses a row that owns a box: the write matches none, so the first sign-in under the new address cannot inherit it', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'member', adminSource: null });
    db.user.updateMany.mockResolvedValue({ count: 0 });
    expect(await prismaScimDeps('t').rename('u1', 'new.name@example.com')).toBe(false);
  });
  it('never moves an ADMIN_USERS row, before or after the startup sync stores its role: a fresh account at the old admin address would be an admin', async () => {
    vi.stubEnv('ADMIN_USERS', 'old@example.com');
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'member', adminSource: null });
    expect(await prismaScimDeps('t').rename('u1', 'new.name@example.com')).toBe(false);
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'admin', adminSource: 'env' });
    expect(await prismaScimDeps('t').rename('u1', 'new.name@example.com')).toBe(false);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });
  it('never moves a row holding a manual admin grant, before the write', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'admin', adminSource: 'grant' });
    expect(await prismaScimDeps('t').rename('u1', 'new.name@example.com')).toBe(false);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });
  it('is false when the destination is an ADMIN_USERS address, which would make the moved row an admin', async () => {
    vi.stubEnv('ADMIN_USERS', 'boss@example.com');
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'member', adminSource: null });
    expect(await prismaScimDeps('t').rename('u1', 'Boss@example.com')).toBe(false);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });
  it('is false when the row signed in meanwhile, or holds an admin grant (the write matched nothing)', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'member', adminSource: null });
    db.user.updateMany.mockResolvedValue({ count: 0 });
    expect(await prismaScimDeps('t').rename('u1', 'new.name@example.com')).toBe(false);
  });
  it('is false for an address ALLOWED_USERS refuses, and when the unix username is taken', async () => {
    expect(await prismaScimDeps('t').rename('u1', 'x@elsewhere.com')).toBe(false);
    expect(db.user.updateMany).not.toHaveBeenCalled();
    db.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'old@example.com', role: 'member', adminSource: null });
    db.user.updateMany.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    expect(await prismaScimDeps('t').rename('u1', 'new.name@example.com')).toBe(false);
  });
});
