/**
 * Team projects T9-2 against a real Postgres (services/projectMembers.ts): make
 * team, add (a person, an email termag doesn't know, claimed on first list),
 * change a role, leave, remove, make personal. Checkouts, automations and
 * Project files survive each step, the files space's members are the
 * project's after each (`reconcile` finds no drift), a leaver's checkouts go to
 * their own project and their automations pause, a name a person has already
 * gets the "(team)" suffix, and a failure writing the space's row undoes the
 * member's (a trigger on `space_members` stands in for the fault).
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_team_projects_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_team_projects_${process.pid}$1`); });

const TERMAG = 'https://github.com/example-org/termag.git';

describe.skipIf(!adminUrl)('team projects against Postgres', () => {
  let prisma: typeof import('../db').prisma;
  let pm: typeof import('./projectMembers');
  let up: typeof import('./userProjects');
  let seq = 0;

  async function user(id: string) {
    await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
  }

  /** alice's project with a repo, Project files (alice the owner), a checkout and an automation. */
  async function aliceProject(name = 'Termag') {
    const made = await up.createPersonUserProject('alice', { name, repoSetKey: 'example-org/termag', repos: [{ repoKey: 'example-org/termag', name: 'termag', url: TERMAG, defaultBranch: null }] });
    if (!made.ok) throw new Error('create failed');
    const space = await prisma.space.create({ data: { name: `alice-${++seq}-files`, createdById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: space.id, userId: 'alice', role: 'owner', addedById: 'alice' } });
    await prisma.userProject.update({ where: { id: made.id }, data: { filesSpaceId: space.id } });
    return { id: made.id, spaceId: space.id, spaceName: space.name };
  }

  async function checkout(userId: string, userProjectId: string, repoUrl = TERMAG) {
    const n = ++seq;
    return prisma.project.create({ data: { userId, name: `c${n}`, kind: 'normal', layout: 'repo', repoUrl, userProjectId } });
  }

  async function automation(userId: string, userProjectId: string) {
    const n = ++seq;
    const p = await prisma.project.create({ data: { userId, name: `a${n}`, kind: 'automation' } });
    return prisma.automation.create({ data: { projectId: p.id, userId, prompt: 'x', schedule: null, userProjectId } });
  }

  const spaceRoles = async (spaceId: string) => Object.fromEntries((await prisma.spaceMember.findMany({ where: { spaceId } })).map(m => [m.userId, m.role]));
  const memberRoles = async (id: string) => Object.fromEntries((await prisma.userProjectMember.findMany({ where: { userProjectId: id } })).map(m => [m.userId, m.role]));

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../db'));
    pm = await import('./projectMembers');
    up = await import('./userProjects');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS t92_fail ON space_members');
    await prisma.automation.deleteMany();
    await prisma.userProjectMember.deleteMany();
    await prisma.project.deleteMany();
    await prisma.userProject.deleteMany();
    await prisma.space.deleteMany();
    await prisma.user.deleteMany();
    for (const id of ['alice', 'bob', 'carol', 'dave']) await user(id);
  });

  it('makes team, adds, claims an invite, changes a role, leaves, removes and makes personal, keeping checkouts, automations and Project files', async () => {
    const p = await aliceProject();
    const aliceCheckout = await checkout('alice', p.id);
    const aliceAutomation = await automation('alice', p.id);
    // bob has a project of his own with the same name already.
    await up.createPersonUserProject('bob', { name: 'Termag', repoSetKey: '', repos: [] });

    // Make team: the space's current members are the project's.
    expect(await pm.makeTeam(p.id, 'alice')).toMatchObject({ ok: true, members: 1, invited: 0, removed: 0 });
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: p.id } })).teamAt).not.toBeNull();
    expect(await pm.makeTeam(p.id, 'alice')).toMatchObject({ ok: false, code: 'already_team' });

    // Add: bob (known) and carol (an email termag doesn't know yet).
    const bob = await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'editor' });
    expect(bob).toMatchObject({ ok: true, added: { kind: 'member', userId: 'bob', role: 'editor', name: 'Termag (team)' } });
    const invite = await pm.addMember(p.id, 'alice', { email: 'Newbie@Example.com', role: 'viewer' });
    expect(invite).toMatchObject({ ok: true, added: { kind: 'invite', email: 'newbie@example.com', role: 'viewer' } });
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner', bob: 'editor' });
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner', bob: 'editor' });
    expect(await pm.reconcile()).toEqual([]);

    // The invite is claimed when that person first lists their projects.
    await prisma.user.create({ data: { id: 'newbie', googleId: 'g-newbie', googleEmail: 'newbie@example.com', unixUsername: 'newbie', displayName: 'newbie' } });
    expect(await pm.claimProjectInvites('newbie')).toEqual([{ projectId: p.id, name: 'Termag', addedById: 'alice' }]);
    expect(await pm.claimProjectInvites('newbie')).toEqual([]);
    expect(await prisma.userProjectInvite.count()).toBe(0);
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner', bob: 'editor', newbie: 'viewer' });

    // Roles: the last owner stays.
    expect(await pm.setMemberRole(p.id, 'alice', 'alice', 'editor')).toMatchObject({ ok: false, code: 'last_owner' });
    expect(await pm.setMemberRole(p.id, 'bob', 'newbie', 'editor')).toMatchObject({ ok: false, status: 403 });
    expect(await pm.setMemberRole(p.id, 'alice', 'bob', 'owner')).toMatchObject({ ok: true });
    expect(await pm.setMemberRole(p.id, 'alice', 'alice', 'editor')).toMatchObject({ ok: true });
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'editor', bob: 'owner', newbie: 'viewer' });
    expect(await pm.setMemberRole(p.id, 'bob', 'alice', 'owner')).toMatchObject({ ok: true });

    // bob has a checkout of it, an automation of it and a session's worth of his own; he leaves.
    const bobCheckout = await checkout('bob', p.id);
    const bobAutomation = await automation('bob', p.id);
    const left = await pm.removeMember(p.id, 'bob', 'bob');
    expect(left).toMatchObject({ ok: true, left: true, rehomed: { moved: 1, made: 1, paused: 1 } });
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner', newbie: 'viewer' });
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner', newbie: 'viewer' });
    // His checkout is his own project's now, named as he knew it, and the team's checkout and automation are alice's still.
    const moved = await prisma.project.findUniqueOrThrow({ where: { id: bobCheckout.id }, include: { userProject: { include: { members: true } } } });
    expect(moved.userProject).toMatchObject({ userId: 'bob', teamAt: null, name: 'Termag (team)' });
    expect(moved.userProject?.members.map(m => m.userId)).toEqual(['bob']);
    expect((await prisma.automation.findUniqueOrThrow({ where: { id: bobAutomation.id } })).pausedReason).toBe('runner_left');
    expect((await prisma.automation.findUniqueOrThrow({ where: { id: bobAutomation.id } })).userProjectId).toBe(p.id);
    expect((await prisma.automation.findUniqueOrThrow({ where: { id: aliceAutomation.id } })).pausedReason).toBeNull();
    expect((await prisma.project.findUniqueOrThrow({ where: { id: aliceCheckout.id } })).userProjectId).toBe(p.id);

    // alice removes newbie; a member can't, and the sole owner can't leave.
    expect(await pm.removeMember(p.id, 'newbie', 'alice')).toMatchObject({ ok: false, status: 403 });
    expect(await pm.removeMember(p.id, 'alice', 'alice')).toMatchObject({ ok: false, code: 'last_owner' });
    expect(await pm.makePersonal(p.id, 'alice')).toMatchObject({ ok: false, code: 'team_has_members' });
    expect(await pm.removeMember(p.id, 'alice', 'newbie')).toMatchObject({ ok: true, left: false });
    expect(await pm.removeMember(p.id, 'alice', 'newbie')).toMatchObject({ ok: false, code: 'member_not_found' });
    expect(await pm.reconcile()).toEqual([]);

    // Make personal: the last member is the creator. Everything stays.
    await pm.addMember(p.id, 'alice', { email: 'later@example.com', role: 'viewer' });
    expect(await pm.makePersonal(p.id, 'alice')).toEqual({ ok: true, invitesWithdrawn: 1 });
    expect(await pm.makePersonal(p.id, 'alice')).toMatchObject({ ok: false, code: 'not_team_project' });
    const after = await prisma.userProject.findUniqueOrThrow({ where: { id: p.id }, include: { checkouts: true, automations: true } });
    expect(after).toMatchObject({ teamAt: null, filesSpaceId: p.spaceId, userId: 'alice' });
    expect(after.checkouts.map(c => c.id)).toEqual([aliceCheckout.id]);
    // Bob's automation stays on the project too, paused until someone takes it over.
    expect(after.automations.map(a => a.id).sort()).toEqual([aliceAutomation.id, bobAutomation.id].sort());
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner' });
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner' });
    expect(await pm.reconcile()).toEqual([]);
  });

  it('brings a Project files space\'s other members into the project when it is made a team one, or sends the unticked ones away', async () => {
    const p = await aliceProject();
    await prisma.spaceMember.createMany({ data: [
      { spaceId: p.spaceId, userId: 'bob', role: 'editor', addedById: 'alice' },
      { spaceId: p.spaceId, userId: 'carol', role: 'viewer', addedById: 'alice' },
    ] });
    await prisma.spaceInvite.create({ data: { spaceId: p.spaceId, email: 'later@example.com', role: 'viewer', addedById: 'alice' } });
    const before = await pm.membersView(p.id, 'alice');
    expect(before).toMatchObject({ ok: true, view: { team: false, otherSpaceMembers: [{ userId: 'bob' }, { userId: 'carol' }] } });

    // bob joined (his sidebar is told, routes/userProjectMembers.ts); carol, unticked, left the space.
    expect(await pm.makeTeam(p.id, 'alice', ['bob'])).toMatchObject({ ok: true, members: 2, invited: 1, removed: 1, joined: ['bob'] });
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner', bob: 'editor' });
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner', bob: 'editor' });
    expect(await prisma.spaceInvite.count()).toBe(0);
    expect(await prisma.userProjectInvite.findMany()).toMatchObject([{ email: 'later@example.com', role: 'viewer' }]);
    expect(await pm.reconcile()).toEqual([]);
  });

  it('shows a personal project\'s other space members only to a current owner of its Project files', async () => {
    const p = await aliceProject();
    await prisma.spaceMember.createMany({ data: [
      { spaceId: p.spaceId, userId: 'bob', role: 'owner', addedById: 'alice' },
      { spaceId: p.spaceId, userId: 'carol', role: 'viewer', addedById: 'bob' },
    ] });
    expect(await pm.membersView(p.id, 'alice')).toMatchObject({ ok: true, view: { otherSpaceMembers: [{ userId: 'bob' }, { userId: 'carol' }] } });
    // Bob, another owner of the space, makes alice a viewer: she no longer reads its roster through the project.
    await prisma.spaceMember.update({ where: { spaceId_userId: { spaceId: p.spaceId, userId: 'alice' } }, data: { role: 'viewer' } });
    expect(await pm.membersView(p.id, 'alice')).toMatchObject({ ok: true, view: { otherSpaceMembers: [] } });
    // Or takes her off it altogether.
    await prisma.spaceMember.delete({ where: { spaceId_userId: { spaceId: p.spaceId, userId: 'alice' } } });
    await prisma.spaceMember.create({ data: { spaceId: p.spaceId, userId: 'dave', role: 'editor', addedById: 'bob' } });
    expect(await pm.membersView(p.id, 'alice')).toMatchObject({ ok: true, view: { otherSpaceMembers: [] } });
  });

  it('refuses Scratch, an archived project, and anyone but an owner', async () => {
    const scratch = await up.createPersonUserProject('alice', { name: 'Scratch', repoSetKey: '', repos: [] });
    if (!scratch.ok) throw new Error('create failed');
    expect(await pm.makeTeam(scratch.id, 'alice')).toMatchObject({ ok: false, code: 'scratch_project' });
    // The members view says so from the project's own name, which the dialog reads instead of the person's (Devin).
    expect(await pm.membersView(scratch.id, 'alice')).toMatchObject({ ok: true, view: { scratch: true } });
    // Bob's Notes, which he calls Scratch himself: still not Scratch.
    const notes = await up.createPersonUserProject('bob', { name: 'Notes', repoSetKey: '', repos: [] });
    if (!notes.ok) throw new Error('create failed');
    await prisma.userProjectMember.upsert({
      where: { userProjectId_userId: { userProjectId: notes.id, userId: 'bob' } },
      update: { name: 'Scratch', nameKey: 'scratch', renamedAt: new Date() },
      create: { userProjectId: notes.id, userId: 'bob', role: 'owner', name: 'Scratch', nameKey: 'scratch', renamedAt: new Date(), addedById: 'bob' },
    });
    expect(await pm.membersView(notes.id, 'bob')).toMatchObject({ ok: true, view: { scratch: false } });
    const p = await aliceProject('Docs');
    expect(await pm.makeTeam(p.id, 'bob')).toMatchObject({ ok: false, status: 404 });
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'editor' });
    expect(await pm.makeTeam(p.id, 'bob')).toMatchObject({ ok: false, status: 403 });
    expect(await pm.makeTeam(p.id, 'alice')).toMatchObject({ ok: false, code: 'already_team' });
    expect(await pm.addMember(p.id, 'bob', { email: 'carol@example.com', role: 'viewer' })).toMatchObject({ ok: false, status: 403 });
    expect(await pm.addMember(p.id, 'alice', { email: 'carol@example.com', role: 'boss' })).toMatchObject({ ok: false, code: 'invalid_role' });
    expect(await pm.addMember(p.id, 'alice', { email: 'nope', role: 'viewer' })).toMatchObject({ ok: false, code: 'invalid_email' });
    expect(await pm.addMember(p.id, 'alice', { email: 'alice@example.com', role: 'viewer' })).toMatchObject({ ok: false, code: 'self' });
    const personal = await aliceProject('Notes');
    expect(await pm.addMember(personal.id, 'alice', { email: 'bob@example.com', role: 'viewer' })).toMatchObject({ ok: false, code: 'not_team_project' });
  });

  it('undoes the member row when writing the space\'s row fails', async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t92_fail() RETURNS trigger AS $$ BEGIN
      IF NEW."userId" = 'dave' THEN RAISE EXCEPTION 'injected fault'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe('CREATE TRIGGER t92_fail BEFORE INSERT OR UPDATE ON space_members FOR EACH ROW EXECUTE FUNCTION t92_fail()');

    await expect(pm.addMember(p.id, 'alice', { email: 'dave@example.com', role: 'editor' })).rejects.toThrow(/injected fault/);
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner' });
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner' });
    // A claim fails the same way and leaves the invite to be claimed again.
    await prisma.userProjectInvite.create({ data: { userProjectId: p.id, email: 'dave@example.com', role: 'viewer', invitedById: 'alice' } });
    await expect(pm.claimProjectInvites('dave')).rejects.toThrow(/injected fault/);
    expect(await prisma.userProjectInvite.count()).toBe(1);
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner' });
    // A role change on a member whose space row can't be written is undone too.
    await prisma.$executeRawUnsafe('DROP TRIGGER t92_fail ON space_members');
    await pm.addMember(p.id, 'alice', { email: 'dave@example.com', role: 'viewer' });
    await prisma.$executeRawUnsafe('CREATE TRIGGER t92_fail BEFORE INSERT OR UPDATE ON space_members FOR EACH ROW EXECUTE FUNCTION t92_fail()');
    await expect(pm.setMemberRole(p.id, 'alice', 'dave', 'editor')).rejects.toThrow(/injected fault/);
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner', dave: 'viewer' });
    expect(await pm.reconcile()).toEqual([]);
  });

  it('reports a raw write that went around the service, and only logs it', async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await prisma.spaceMember.create({ data: { spaceId: p.spaceId, userId: 'bob', role: 'editor', addedById: 'alice' } });
    await prisma.userProjectMember.create({ data: { userProjectId: p.id, userId: 'carol', role: 'viewer', name: 'T', nameKey: 't', addedById: 'alice' } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await pm.reconcile()).toEqual([{ userProjectId: p.id, spaceId: p.spaceId, missing: ['carol'], extra: ['bob'], roles: [] }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('differs from its members'));
    } finally {
      warn.mockRestore();
    }
    expect(await memberRoles(p.id)).toEqual({ alice: 'owner', carol: 'viewer' });
  });

  it('names: a person\'s own names and their names for team projects share one list, and renames follow members who haven\'t renamed', async () => {
    const p = await aliceProject('Termag');
    await pm.makeTeam(p.id, 'alice');
    await up.createPersonUserProject('bob', { name: 'Termag', repoSetKey: '', repos: [] });
    await up.createPersonUserProject('carol', { name: 'Termag', repoSetKey: '', repos: [] });
    await up.createPersonUserProject('carol', { name: 'Termag (team)', repoSetKey: '', repos: [] });
    await up.createPersonUserProject('dave', { name: 'Notes', repoSetKey: '', repos: [] });
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'editor' });
    await pm.addMember(p.id, 'alice', { email: 'carol@example.com', role: 'viewer' });
    await pm.addMember(p.id, 'alice', { email: 'dave@example.com', role: 'viewer' });
    const names = async () => Object.fromEntries((await prisma.userProjectMember.findMany({ where: { userProjectId: p.id } })).map(m => [m.userId, m.name]));
    expect(await names()).toEqual({ alice: 'Termag', bob: 'Termag (team)', carol: 'Termag (team) 2', dave: 'Termag' });

    // A name a member holds in a team project is taken for new projects, and for the person's own renames.
    expect(await up.createPersonUserProject('bob', { name: 'termag (TEAM)', repoSetKey: '', repos: [] })).toMatchObject({ ok: false, taken: { id: p.id, name: 'Termag (team)' } });
    expect(await pm.renameForSelf(p.id, 'dave', 'notes')).toMatchObject({ ok: false, status: 409, code: 'user_project_name_taken' });
    expect(await pm.renameForSelf(p.id, 'dave', 'Mine')).toEqual({ ok: true, name: 'Mine' });
    expect(await pm.renameForSelf(p.id, 'zed', 'x')).toMatchObject({ ok: false, status: 404 });

    // The owner renames: everyone who hasn't renamed follows, with the suffix where the name is theirs already.
    await up.createPersonUserProject('carol', { name: 'Platform', repoSetKey: '', repos: [] });
    expect(await pm.renameProject(p.id, { name: 'Platform', nameKey: 'platform' })).toEqual({ ok: true });
    expect(await names()).toEqual({ alice: 'Platform', bob: 'Platform', carol: 'Platform (team)', dave: 'Mine' });
    expect(await prisma.userProject.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ name: 'Platform', nameKey: 'platform' });
    // Back to the project's own name: dave follows renames again.
    expect(await pm.renameForSelf(p.id, 'dave', 'Platform')).toEqual({ ok: true, name: 'Platform' });
    expect((await prisma.userProjectMember.findFirstOrThrow({ where: { userProjectId: p.id, userId: 'dave' } })).renamedAt).toBeNull();
    // The creator's own list: a name another of her projects has is refused, with that project named.
    await aliceProject('Docs');
    expect(await pm.renameProject(p.id, { name: 'docs', nameKey: 'docs' })).toMatchObject({ ok: false, taken: { name: 'Docs' } });
    expect(await names()).toMatchObject({ alice: 'Platform' });
  });

  it('puts every member into a space made for a team project, and refuses a swapped-in space with other people', async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'editor' });
    // The space is gone (deleted); ensureProjectFiles makes another, with both of them in it.
    await prisma.space.update({ where: { id: p.spaceId }, data: { deletedAt: new Date() } });
    const files = await import('./projectFiles');
    const made = await files.ensureProjectFiles(p.id, 'alice');
    expect(made).not.toBeNull();
    expect(made!.id).not.toBe(p.spaceId);
    expect(await spaceRoles(made!.id)).toEqual({ alice: 'owner', bob: 'editor' });
    expect(await pm.reconcile()).toEqual([]);

    // useExistingSpace: alice's own space, with a person who isn't a member, is refused; with members only, rewritten to the project's.
    const other = await prisma.space.create({ data: { name: 'alice-other', createdById: 'alice' } });
    await prisma.spaceMember.createMany({ data: [
      { spaceId: other.id, userId: 'alice', role: 'owner', addedById: 'alice' },
      { spaceId: other.id, userId: 'carol', role: 'editor', addedById: 'alice' },
    ] });
    const ld = await import('./featureFlags');
    vi.spyOn(ld, 'boolVariation').mockResolvedValue(true);
    const alice = { id: 'alice', googleEmail: 'alice@example.com', displayName: 'alice', unixUsername: 'alice', defaultAgentProvider: 'claude' } as never;
    expect(await files.useExistingSpace(alice, { kind: 'project', userProjectId: p.id }, 'alice-other')).toMatchObject({ ok: false, status: 409, code: 'space_has_other_members' });
    await prisma.spaceMember.delete({ where: { spaceId_userId: { spaceId: other.id, userId: 'carol' } } });
    await prisma.spaceMember.create({ data: { spaceId: other.id, userId: 'bob', role: 'viewer', addedById: 'alice' } });
    expect(await files.useExistingSpace(alice, { kind: 'project', userProjectId: p.id }, 'alice-other')).toMatchObject({ ok: true });
    expect(await spaceRoles(other.id)).toEqual({ alice: 'owner', bob: 'editor' });
    expect(await pm.reconcile()).toEqual([]);
    expect(await pm.spaceManagedBy(other.id)).toEqual({ projectId: p.id, name: 'Termag' });
    expect(await pm.spaceManagedBy(made!.id)).toBeNull();
    vi.restoreAllMocks();
  });

  it('finds a creator who leaves a project the name they hold for it, and a project with no member rows yet as theirs', async () => {
    const p = await aliceProject();
    const checkoutA = await checkout('alice', p.id);
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'owner' });
    expect(await pm.removeMember(p.id, 'alice', 'alice')).toMatchObject({ ok: true, rehomed: { moved: 1, made: 1 } });
    const home = await prisma.project.findUniqueOrThrow({ where: { id: checkoutA.id }, include: { userProject: true } });
    // alice still holds "Termag" as the project's creator, so her own project is "Termag 2".
    expect(home.userProject).toMatchObject({ userId: 'alice', name: 'Termag 2', teamAt: null });
    // bob, now the only member, can't make it personal: its creator is alice.
    expect(await pm.makePersonal(p.id, 'bob')).toMatchObject({ ok: false, code: 'creator_left' });

    // A project from before the backfill has no member row: a write starts from its creator's.
    const q = await up.createPersonUserProject('carol', { name: 'Old', repoSetKey: '', repos: [] });
    if (!q.ok) throw new Error('create failed');
    await prisma.userProjectMember.deleteMany({ where: { userProjectId: q.id } });
    expect(await pm.makeTeam(q.id, 'carol')).toMatchObject({ ok: true, members: 1 });
    expect(await memberRoles(q.id)).toEqual({ carol: 'owner' });
  });

  it("gives a creator who left a team project no way back onto its Project files", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'owner' });
    expect(await pm.removeMember(p.id, 'alice', 'alice')).toMatchObject({ ok: true });
    expect(await spaceRoles(p.spaceId)).toEqual({ bob: 'owner' });
    const files = await import('./projectFiles');
    // Its space as it is, or made again after a delete: neither is the leaver's.
    expect(await files.ensureProjectFiles(p.id, 'alice')).toBeNull();
    await prisma.space.update({ where: { id: p.spaceId }, data: { deletedAt: new Date() } });
    expect(await files.ensureProjectFiles(p.id, 'alice')).toBeNull();
    expect(await prisma.space.count({ where: { deletedAt: null, members: { some: { userId: 'alice' } } } })).toBe(0);
    // Nor a space of theirs swapped in.
    const theirs = await prisma.space.create({ data: { name: 'alice-other', createdById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: theirs.id, userId: 'alice', role: 'owner', addedById: 'alice' } });
    const ld = await import('./featureFlags');
    vi.spyOn(ld, 'boolVariation').mockResolvedValue(true);
    const alice = { id: 'alice', googleEmail: 'alice@example.com', displayName: 'alice', unixUsername: 'alice', defaultAgentProvider: 'claude' } as never;
    expect(await files.useExistingSpace(alice, { kind: 'project', userProjectId: p.id }, 'alice-other')).toMatchObject({ ok: false, status: 404 });
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: p.id } })).filesSpaceId).toBe(p.spaceId);
    vi.restoreAllMocks();
  });

  it("marks a team project new for the person someone added, with who, until they open it", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'editor' });
    const { listUserProjectViews } = await import('./userProjectViews');
    const bobs = async () => (await listUserProjectViews('bob')).find(v => v.id === p.id);
    expect(await bobs()).toMatchObject({ team: true, role: 'editor', added: { by: 'alice' } });
    // Never for the person who added themselves (the creator's own row).
    expect((await listUserProjectViews('alice')).find(v => v.id === p.id)?.added).toBeUndefined();
    expect(await pm.markSeen(p.id, 'bob')).toEqual({ ok: true });
    expect((await bobs())?.added).toBeUndefined();
    expect(await pm.markSeen(p.id, 'bob')).toEqual({ ok: true });
    expect(await pm.markSeen(p.id, 'carol')).toMatchObject({ ok: false, status: 404 });
  });

  it("takes a team project's members off its previous Project files when an owner swaps in another space, so a later removal revokes everything (Bugbot)", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'owner' });
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner', bob: 'owner' });
    const next = await prisma.space.create({ data: { name: 'alice-next', createdById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: next.id, userId: 'alice', role: 'owner', addedById: 'alice' } });
    const ld = await import('./featureFlags');
    vi.spyOn(ld, 'boolVariation').mockResolvedValue(true);
    const sync = await import('./automations/spaceSync');
    const recheck = vi.spyOn(sync, 'recheckMirrorsForMember').mockResolvedValue(undefined);
    const files = await import('./projectFiles');
    const alice = { id: 'alice', googleEmail: 'alice@example.com', displayName: 'alice', unixUsername: 'alice', defaultAgentProvider: 'claude' } as never;
    expect(await files.useExistingSpace(alice, { kind: 'project', userProjectId: p.id }, 'alice-next')).toMatchObject({ ok: true });
    // An automation mirroring notes to the old space and shared with bob is rechecked for him, as a removal would (Bugbot, Devin).
    const old = await prisma.space.findUniqueOrThrow({ where: { id: p.spaceId } });
    expect(recheck).toHaveBeenCalledWith(old.name, 'bob');
    vi.restoreAllMocks();
    expect(await spaceRoles(next.id)).toEqual({ alice: 'owner', bob: 'owner' });
    // The previous space is the actor's alone now, no longer the project's.
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner' });
    expect(await pm.removeMember(p.id, 'alice', 'bob')).toMatchObject({ ok: true });
    expect(await prisma.spaceMember.count({ where: { userId: 'bob' } })).toBe(0);
  });

  it("lets only a project owner swap a team project's Project files, so a creator made an editor can't take the old space (Devin)", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'owner' });
    expect(await pm.setMemberRole(p.id, 'bob', 'alice', 'editor')).toMatchObject({ ok: true });
    const next = await prisma.space.create({ data: { name: 'alice-next', createdById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: next.id, userId: 'alice', role: 'owner', addedById: 'alice' } });
    const ld = await import('./featureFlags');
    vi.spyOn(ld, 'boolVariation').mockResolvedValue(true);
    const files = await import('./projectFiles');
    const alice = { id: 'alice', googleEmail: 'alice@example.com', displayName: 'alice', unixUsername: 'alice', defaultAgentProvider: 'claude' } as never;
    expect(await files.useExistingSpace(alice, { kind: 'project', userProjectId: p.id }, 'alice-next')).toMatchObject({ ok: false, status: 403, code: 'user_project_forbidden' });
    vi.restoreAllMocks();
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: p.id } })).filesSpaceId).toBe(p.spaceId);
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'editor', bob: 'owner' });
  });

  it("swaps a team project's Project files under the spaces' row locks, so a member write on the space in flight decides first (Bugbot)", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    const next = await prisma.space.create({ data: { name: 'alice-next', createdById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: next.id, userId: 'alice', role: 'owner', addedById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: next.id, userId: 'bob', role: 'owner', addedById: 'alice' } });
    const ld = await import('./featureFlags');
    vi.spyOn(ld, 'boolVariation').mockResolvedValue(true);
    const files = await import('./projectFiles');
    const alice = { id: 'alice', googleEmail: 'alice@example.com', displayName: 'alice', unixUsername: 'alice', defaultAgentProvider: 'claude' } as never;
    // bob, an owner of alice-next, demotes alice there under the space's row lock (the space store's member write).
    const holder = new Client({ connectionString: dbUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM spaces WHERE id = $1 FOR UPDATE', [next.id]);
      let settled = false;
      const swap = files.useExistingSpace(alice, { kind: 'project', userProjectId: p.id }, 'alice-next').finally(() => { settled = true; });
      await new Promise(r => setTimeout(r, 500));
      expect(settled).toBe(false);
      await holder.query(`UPDATE space_members SET role = 'editor' WHERE "spaceId" = $1 AND "userId" = 'alice'`, [next.id]);
      await holder.query('COMMIT');
      expect(await swap).toMatchObject({ ok: false, status: 403, code: 'space_not_owned' });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      vi.restoreAllMocks();
    }
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: p.id } })).filesSpaceId).toBe(p.spaceId);
  });

  it("doesn't wait on a listing's foreign-key lock on the spaces, so a swap and the space sweep can't deadlock (Devin)", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    const next = await prisma.space.create({ data: { name: 'alice-next', createdById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: next.id, userId: 'alice', role: 'owner', addedById: 'alice' } });
    const ld = await import('./featureFlags');
    vi.spyOn(ld, 'boolVariation').mockResolvedValue(true);
    const files = await import('./projectFiles');
    const alice = { id: 'alice', googleEmail: 'alice@example.com', displayName: 'alice', unixUsername: 'alice', defaultAgentProvider: 'claude' } as never;
    // What inserting a listing for both spaces holds until it commits: a key-share lock on each.
    const holder = new Client({ connectionString: dbUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM spaces WHERE id = ANY($1) FOR KEY SHARE', [[next.id, p.spaceId]]);
      const swap = files.useExistingSpace(alice, { kind: 'project', userProjectId: p.id }, 'alice-next');
      const first = await Promise.race([swap, new Promise(r => setTimeout(() => r('waiting'), 1500))]);
      expect(first).toMatchObject({ ok: true });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      vi.restoreAllMocks();
    }
  });

  it("never brings back a creator removed from their team project: the backfill skips team projects (Devin)", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await pm.addMember(p.id, 'alice', { email: 'bob@example.com', role: 'owner' });
    expect(await pm.removeMember(p.id, 'bob', 'alice')).toMatchObject({ ok: true });
    // The next leader start.
    expect(await pm.backfillOwnerMembers()).toMatchObject({ created: 0 });
    expect(await memberRoles(p.id)).toEqual({ bob: 'owner' });
    expect(await pm.projectRole(p.id, 'alice')).toBeNull();
    // A personal project made before T9-1 still gets its creator's row.
    const old = await prisma.userProject.create({ data: { userId: 'carol', name: 'Old', nameKey: 'old', repoSetKey: '' } });
    expect(await pm.backfillOwnerMembers()).toMatchObject({ created: 1 });
    expect(await memberRoles(old.id)).toEqual({ carol: 'owner' });
  });

  it("refuses make team to a project owner who no longer owns its Project files, leaving the space's people as they are (Devin)", async () => {
    const p = await aliceProject();
    await prisma.spaceMember.create({ data: { spaceId: p.spaceId, userId: 'bob', role: 'owner', addedById: 'alice' } });
    await prisma.spaceMember.create({ data: { spaceId: p.spaceId, userId: 'carol', role: 'viewer', addedById: 'bob' } });
    // bob, another owner of the space, took alice off it.
    await prisma.spaceMember.delete({ where: { spaceId_userId: { spaceId: p.spaceId, userId: 'alice' } } });
    expect(await pm.makeTeam(p.id, 'alice', ['bob'])).toMatchObject({ ok: false, status: 403, code: 'files_space_forbidden' });
    expect(await spaceRoles(p.spaceId)).toEqual({ bob: 'owner', carol: 'viewer' });
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: p.id } })).teamAt).toBeNull();
    // As a viewer of it, the same.
    await prisma.spaceMember.create({ data: { spaceId: p.spaceId, userId: 'alice', role: 'viewer', addedById: 'bob' } });
    expect(await pm.makeTeam(p.id, 'alice')).toMatchObject({ ok: false, status: 403, code: 'files_space_forbidden' });
  });

  it("refuses a space member write that passed the route's check before the project became a team one, under the space's lock (Devin)", async () => {
    const p = await aliceProject();
    const { prismaSpaceStore: store } = await import('./spaces/spaceStorePrisma');
    const { ManagedSpaceError } = await import('./spaces/spaceStore');
    // The route's notManaged ran here, then make team committed.
    expect(await pm.makeTeam(p.id, 'alice')).toMatchObject({ ok: true });
    await expect(store.addMember({ spaceId: p.spaceId, email: 'carol@example.com', role: 'editor', addedById: 'alice' })).rejects.toBeInstanceOf(ManagedSpaceError);
    await expect(store.addMember({ spaceId: p.spaceId, email: 'stranger@example.com', role: 'editor', addedById: 'alice' })).rejects.toBeInstanceOf(ManagedSpaceError);
    await expect(store.setMemberRole(p.spaceId, 'alice', 'viewer')).rejects.toBeInstanceOf(ManagedSpaceError);
    await expect(store.removeMember(p.spaceId, 'alice')).rejects.toBeInstanceOf(ManagedSpaceError);
    expect(await spaceRoles(p.spaceId)).toEqual({ alice: 'owner' });
    expect(await prisma.spaceInvite.count({ where: { spaceId: p.spaceId } })).toBe(0);
    // A personal project's space is the space's own to change.
    const q = await aliceProject('Other');
    expect(await store.addMember({ spaceId: q.spaceId, email: 'carol@example.com', role: 'editor', addedById: 'alice' })).toMatchObject({ kind: 'member' });
  });

  it("claims a space invite under the space's lock first, the order make team and the member writes take, so the two can't deadlock (Devin)", async () => {
    const p = await aliceProject();
    await prisma.user.create({ data: { id: 'erin', googleId: 'g-erin', googleEmail: 'erin@example.com', unixUsername: 'erin', displayName: 'erin' } });
    const inv = await prisma.spaceInvite.create({ data: { spaceId: p.spaceId, email: 'erin@example.com', role: 'viewer', addedById: 'alice' } });
    const { prismaSpaceStore: store } = await import('./spaces/spaceStorePrisma');
    // Make team's lock on the space row, held.
    const holder = new Client({ connectionString: dbUrl });
    const prober = new Client({ connectionString: dbUrl });
    await holder.connect();
    await prober.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM spaces WHERE id = $1 FOR UPDATE', [p.spaceId]);
      const claim = store.claimInvites('erin');
      await new Promise(r => setTimeout(r, 400));
      // The claim waits on the space, not holding the invite: make team can still take it.
      await prober.query('BEGIN');
      await expect(prober.query('SELECT id FROM space_invites WHERE id = $1 FOR UPDATE NOWAIT', [inv.id])).resolves.toBeTruthy();
      await prober.query('ROLLBACK');
      await holder.query('ROLLBACK');
      expect(await claim).toBe(1);
    } finally {
      await holder.end();
      await prober.end();
    }
  });

  it("writes the creator's owner row under a free name when theirs is taken, so make team never leaves a team project without its creator", async () => {
    // A project made before T9-1 whose name alice already has as a member of bob's project: the backfill skipped it.
    const mine = await prisma.userProject.create({ data: { userId: 'alice', name: 'Termag', nameKey: 'termag', repoSetKey: 'example-org/termag' } });
    const bobs = await prisma.userProject.create({ data: { userId: 'bob', name: 'Shared', nameKey: 'shared', repoSetKey: '', teamAt: new Date() } });
    await prisma.userProjectMember.create({ data: { userProjectId: bobs.id, userId: 'bob', role: 'owner', name: 'Shared', nameKey: 'shared', addedById: 'bob' } });
    await prisma.userProjectMember.create({ data: { userProjectId: bobs.id, userId: 'alice', role: 'editor', name: 'Termag', nameKey: 'termag', addedById: 'bob' } });
    expect(await pm.makeTeam(mine.id, 'alice')).toMatchObject({ ok: true });
    expect(await pm.addMember(mine.id, 'alice', { email: 'carol@example.com', role: 'viewer' })).toMatchObject({ ok: true });
    const rows = await prisma.userProjectMember.findMany({ where: { userProjectId: mine.id }, orderBy: { userId: 'asc' } });
    expect(rows.map(r => [r.userId, r.role, r.name])).toEqual([['alice', 'owner', 'Termag (team)'], ['carol', 'viewer', 'Termag']]);
    expect(await pm.projectRole(mine.id, 'alice')).toBe('owner');
  });

  it("leaves an invite to an archived project pending, and claims it once the project is back", async () => {
    const p = await aliceProject();
    await pm.makeTeam(p.id, 'alice');
    await prisma.user.delete({ where: { id: 'dave' } });
    expect(await pm.addMember(p.id, 'alice', { email: 'dave@example.com', role: 'viewer' })).toMatchObject({ ok: true, added: { kind: 'invite' } });
    await user('dave');
    await prisma.userProject.update({ where: { id: p.id }, data: { archivedAt: new Date() } });
    expect(await pm.claimProjectInvites('dave')).toEqual([]);
    expect(await prisma.userProjectInvite.count({ where: { userProjectId: p.id } })).toBe(1);
    expect(await prisma.userProjectMember.count({ where: { userProjectId: p.id, userId: 'dave' } })).toBe(0);
    await prisma.userProject.update({ where: { id: p.id }, data: { archivedAt: null } });
    expect(await pm.claimProjectInvites('dave')).toEqual([expect.objectContaining({ projectId: p.id })]);
    expect(await pm.reconcile()).toEqual([]);
  });

  it("makes a team project's Project files and swaps in a space under the project's lock, so a member change can't land between", async () => {
    const made = await up.createPersonUserProject('alice', { name: 'Docs', repoSetKey: '', repos: [] });
    if (!made.ok) throw new Error('create failed');
    const id = made.id;
    await pm.makeTeam(id, 'alice');
    const { ensureProjectFiles } = await import('./projectFiles');
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>(r => { locked = r; });
    // A member change as services/projectMembers.ts makes one: the project's lock first.
    const change = prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-projects:p:${id}`}))`;
      locked();
      await held;
    });
    await lockTaken;
    let done = false;
    const files = ensureProjectFiles(id, 'alice').then(s => { done = true; return s; });
    await new Promise(r => setTimeout(r, 500));
    expect(done).toBe(false);
    release();
    await change;
    expect(await files).toMatchObject({ name: expect.any(String) });
  });
});
