// Team projects' member service without a database (services/projectMembers.ts): the names a person gets, the
// last owner, which writes share one transaction (a fault in the space's row reaches the caller from inside it),
// and where a leaver's checkouts and automations go. The integration test runs the same against Postgres.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    // syncCreatorMembers reads the stale creator rows first: none here.
    $queryRaw: vi.fn(async (): Promise<unknown[]> => []),
    userProject: { findUnique: vi.fn(async (): Promise<unknown> => null), findMany: vi.fn(async (): Promise<unknown[]> => []), create: vi.fn(async (): Promise<unknown> => ({})), update: vi.fn(async () => ({})) },
    userProjectMember: {
      create: vi.fn(async () => ({})), createMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => ({})), delete: vi.fn(async () => ({})),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    userProjectInvite: { upsert: vi.fn(async () => ({ id: 'inv1' })), deleteMany: vi.fn(async () => ({ count: 0 })) },
    spaceMember: { upsert: vi.fn(async () => ({})), deleteMany: vi.fn(async () => ({ count: 1 })) },
    spaceBox: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    projectSpace: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    spaceEvent: { create: vi.fn(async () => ({})) },
    project: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    automation: { updateMany: vi.fn(async () => ({ count: 0 })) },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    // Anything written outside the transaction would be a write that can't be undone with it.
    userProjectMember: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    spaceMember: { upsert: vi.fn(), deleteMany: vi.fn() },
  };
  return { tx, prisma };
});
vi.mock('../db', () => ({ prisma: db.prisma }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: vi.fn(async () => true) }));
const users = vi.hoisted(() => ({ findUserByEmail: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('./userByEmail', () => users);

const pm = await import('./projectMembers');

const SPACE = { id: 's1', name: 'alice-termag', deletedAt: null };
const member = (userId: string, role: string, name = 'Termag') => ({ userId, role, name, nameKey: name.toLowerCase(), renamedAt: null, addedById: 'alice', createdAt: new Date() });
const project = (over: Record<string, unknown> = {}) => ({
  id: 'p1', userId: 'alice', name: 'Termag', nameKey: 'termag', teamAt: new Date(), archivedAt: null, repoSetKey: 'example-org/termag',
  filesSpaceId: 's1', filesSpace: SPACE, members: [member('alice', 'owner'), member('bob', 'editor')], ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps implementations a test set: put back the ones tests replace.
  db.tx.$executeRaw.mockReset().mockResolvedValue(1);
  db.tx.userProjectMember.create.mockReset().mockResolvedValue({});
  db.tx.spaceMember.upsert.mockReset().mockResolvedValue({});
  db.tx.spaceMember.deleteMany.mockReset().mockResolvedValue({ count: 1 });
  db.tx.userProject.create.mockReset().mockResolvedValue({});
  db.tx.userProject.findUnique.mockResolvedValue(project());
  db.tx.userProject.findMany.mockResolvedValue([]);
  db.tx.userProjectMember.findMany.mockResolvedValue([]);
  db.tx.automation.updateMany.mockResolvedValue({ count: 0 });
  db.tx.project.findMany.mockResolvedValue([]);
  users.findUserByEmail.mockResolvedValue(null);
});

describe('memberNameFor', () => {
  const keys = (...names: string[]) => new Set(names.map(n => n.toLowerCase()));

  it("is the project's name unless the person has it, then adds (team), then a number", () => {
    expect(pm.memberNameFor('Termag', keys())).toBe('Termag');
    expect(pm.memberNameFor('Termag', keys('termag'))).toBe('Termag (team)');
    expect(pm.memberNameFor('Termag', keys('Termag', 'Termag (team)'))).toBe('Termag (team) 2');
    expect(pm.memberNameFor('Termag', keys('Termag', 'Termag (team)', 'Termag (team) 2'))).toBe('Termag (team) 3');
  });

  it('keeps the whole name, suffix included, within 60 characters', () => {
    const long = 'x'.repeat(60);
    const named = pm.memberNameFor(long, keys(long));
    expect(named.length).toBeLessThanOrEqual(60);
    expect(named.endsWith(' (team)')).toBe(true);
    expect(pm.memberNameFor(long, keys(long, named)).length).toBeLessThanOrEqual(60);
  });
});

describe('the last owner', () => {
  it('can neither lose the role nor leave, in the project or its space', async () => {
    db.tx.userProject.findUnique.mockResolvedValue(project({ members: [member('alice', 'owner'), member('bob', 'editor')] }));
    expect(await pm.setMemberRole('p1', 'alice', 'alice', 'viewer')).toMatchObject({ ok: false, status: 400, code: 'last_owner' });
    expect(await pm.removeMember('p1', 'alice', 'alice')).toMatchObject({ ok: false, status: 400, code: 'last_owner' });
    expect(db.tx.userProjectMember.update).not.toHaveBeenCalled();
    expect(db.tx.userProjectMember.delete).not.toHaveBeenCalled();
    expect(db.tx.spaceMember.upsert).not.toHaveBeenCalled();
    expect(db.tx.spaceMember.deleteMany).not.toHaveBeenCalled();
  });

  it('may go once another owner is there, and a viewer or editor may leave', async () => {
    db.tx.userProject.findUnique.mockResolvedValue(project({ members: [member('alice', 'owner'), member('bob', 'owner')] }));
    expect(await pm.removeMember('p1', 'alice', 'alice')).toMatchObject({ ok: true, left: true });
    db.tx.userProject.findUnique.mockResolvedValue(project());
    expect(await pm.removeMember('p1', 'bob', 'bob')).toMatchObject({ ok: true, left: true });
  });

  it('is not made of the only owner demoting themselves through an add', async () => {
    users.findUserByEmail.mockResolvedValue({ id: 'alice' });
    expect(await pm.addMember('p1', 'bob', { email: 'alice@example.com', role: 'viewer' })).toMatchObject({ ok: false, status: 403 });
  });
});

describe('write-through', () => {
  beforeEach(() => { users.findUserByEmail.mockResolvedValue({ id: 'carol' }); });

  it('writes the member row and the space row in the one transaction, the space row after the member row', async () => {
    const order: string[] = [];
    db.tx.userProjectMember.create.mockImplementation(async () => { order.push('member'); return {}; });
    db.tx.spaceMember.upsert.mockImplementation(async () => { order.push('space'); return {}; });
    expect(await pm.addMember('p1', 'alice', { email: 'carol@example.com', role: 'editor' })).toMatchObject({ ok: true, added: { kind: 'member', userId: 'carol' } });
    expect(order).toEqual(['member', 'space']);
    expect(db.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(db.prisma.userProjectMember.create).not.toHaveBeenCalled();
    expect(db.prisma.spaceMember.upsert).not.toHaveBeenCalled();
    expect(db.tx.spaceMember.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { spaceId: 's1', userId: 'carol', role: 'editor', addedById: 'alice' } }));
  });

  it('lets a fault writing the space row reach the caller from inside the transaction, so it rolls the member row back', async () => {
    db.tx.spaceMember.upsert.mockRejectedValue(new Error('injected fault'));
    await expect(pm.addMember('p1', 'alice', { email: 'carol@example.com', role: 'editor' })).rejects.toThrow('injected fault');
    // The member row was written inside the same transaction callback, which threw: Postgres undoes both.
    expect(db.tx.userProjectMember.create).toHaveBeenCalledTimes(1);
    expect(db.prisma.userProjectMember.create).not.toHaveBeenCalled();
    expect(db.tx.spaceEvent.create).not.toHaveBeenCalled();
  });

  it('does the same for a role change and a removal', async () => {
    db.tx.spaceMember.upsert.mockRejectedValue(new Error('injected fault'));
    await expect(pm.setMemberRole('p1', 'alice', 'bob', 'viewer')).rejects.toThrow('injected fault');
    db.tx.spaceMember.deleteMany.mockRejectedValue(new Error('injected fault'));
    await expect(pm.removeMember('p1', 'alice', 'bob')).rejects.toThrow('injected fault');
    expect(db.tx.automation.updateMany).not.toHaveBeenCalled();
    expect(db.prisma.userProjectMember.delete).not.toHaveBeenCalled();
  });

  it('writes no space row for a project that has no Project files yet, and an invite for an email it does not know', async () => {
    db.tx.userProject.findUnique.mockResolvedValue(project({ filesSpaceId: null, filesSpace: null }));
    await pm.addMember('p1', 'alice', { email: 'carol@example.com', role: 'viewer' });
    expect(db.tx.spaceMember.upsert).not.toHaveBeenCalled();
    users.findUserByEmail.mockResolvedValue(null);
    expect(await pm.addMember('p1', 'alice', { email: 'New@Example.com', role: 'viewer' })).toMatchObject({ ok: true, added: { kind: 'invite', email: 'new@example.com' } });
    expect(db.tx.userProjectInvite.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ email: 'new@example.com', invitedById: 'alice' }) }));
  });

  it('takes the project lock before the person locks', async () => {
    const locks: string[] = [];
    db.tx.$executeRaw.mockImplementation(async (...args: unknown[]) => { locks.push(String(args[1])); return 1; });
    await pm.addMember('p1', 'alice', { email: 'carol@example.com', role: 'editor' });
    expect(locks).toEqual(['user-projects:p:p1', 'user-projects:carol']);
  });
});

describe('a leaver\'s checkouts and automations', () => {
  const checkout = (id: string, repoUrl: string, minute: number) => ({
    id, kind: 'normal', layout: 'repo', repoUrl, repoDefaultBranch: null, lastActiveAt: new Date(2026, 0, 1, 0, minute), createdAt: new Date(2026, 0, 1, 0, minute), repos: [],
  });
  const personal = (id: string, name: string, repoSetKey: string) => ({
    id, name, nameKey: name.toLowerCase(), repoSetKey, formerRepoSetKeys: [], archivedAt: null, createdAt: new Date(2026, 0, 1), teamAt: null,
  });
  const TERMAG = 'https://github.com/example-org/termag.git';
  const WEBAPP = 'https://github.com/example-org/webapp.git';

  it("moves them to the person's own project for the same repo set, and makes one, named as they knew it, where they have none", async () => {
    db.tx.project.findMany.mockResolvedValue([checkout('c1', TERMAG, 1), checkout('c2', TERMAG, 2), checkout('c3', WEBAPP, 3)]);
    db.tx.userProject.findMany.mockResolvedValue([personal('mine', 'termag', 'example-org/termag'), personal('team', 'Termag (team)', 'example-org/termag')]);
    db.tx.userProjectMember.findMany.mockResolvedValue([{ nameKey: 'termag' }]);
    db.tx.userProject.create.mockResolvedValue({ id: 'new', name: 'Platform 2', nameKey: 'platform 2', repoSetKey: 'example-org/webapp', formerRepoSetKeys: [], archivedAt: null, createdAt: new Date() });
    db.tx.automation.updateMany.mockResolvedValue({ count: 2 });
    const moves: Array<[string, string[]]> = [];
    db.tx.$executeRaw.mockImplementation(async (...args: unknown[]) => {
      if (Array.isArray(args[2])) moves.push([String(args[1]), args[2] as string[]]);
      return 1;
    });
    // The team project is `team`, so it isn't among their own; `mine` has the set, webapp has none.
    expect(await pm.rehomeLeaver(db.tx as never, 'bob', { id: 'team', name: 'Platform' })).toEqual({ moved: 2, made: 1, paused: 2 });
    expect(db.tx.userProject.create).toHaveBeenCalledTimes(1);
    expect(db.tx.userProject.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ userId: 'bob', name: 'Platform', repoSetKey: 'example-org/webapp', origin: 'checkout' }) }));
    expect(db.tx.automation.updateMany).toHaveBeenCalledWith({ where: { userId: 'bob', userProjectId: 'team', pausedReason: null }, data: { pausedReason: 'runner_left' } });
    // The termag checkouts (newest first) went to `mine`, the webapp one to the new project.
    expect(moves).toEqual([['mine', ['c2', 'c1']], ['new', ['c3']]]);
  });

  it("gives a new project of theirs a free name when the project's own is taken in their list, a creator's included", async () => {
    db.tx.project.findMany.mockResolvedValue([checkout('c1', TERMAG, 1)]);
    // alice made `team` (named Termag) and leaves: her own `user_projects` row still holds the name.
    db.tx.userProject.findMany.mockResolvedValue([personal('team', 'Termag', 'example-org/termag')].map(p => ({ ...p, teamAt: new Date() })));
    db.tx.userProject.create.mockResolvedValue({ id: 'new', name: 'Termag 2', nameKey: 'termag 2', repoSetKey: 'example-org/termag', formerRepoSetKeys: [], archivedAt: null, createdAt: new Date() });
    await pm.rehomeLeaver(db.tx as never, 'alice', { id: 'team', name: 'Termag' });
    expect(db.tx.userProject.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ name: 'Termag 2' }) }));
  });

  it('does nothing to checkouts it does not have, and still pauses their automations', async () => {
    db.tx.automation.updateMany.mockResolvedValue({ count: 1 });
    expect(await pm.rehomeLeaver(db.tx as never, 'bob', { id: 'team', name: 'Termag' })).toEqual({ moved: 0, made: 0, paused: 1 });
    expect(db.tx.userProject.create).not.toHaveBeenCalled();
  });
});

describe('gating', () => {
  it('is agent-processes-enabled for the person', async () => {
    const ld = await import('./featureFlags');
    await pm.teamProjectsEnabled({ id: 'u1' } as never);
    expect(ld.boolVariation).toHaveBeenCalledWith('agent-processes-enabled', { id: 'u1' }, false);
  });
});
