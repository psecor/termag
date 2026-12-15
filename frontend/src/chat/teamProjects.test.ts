import { describe, expect, it } from 'vitest';
import type { TeamMember, TeamMembersView } from '../services/api';
import { addedLine, addedNote, mayChange, memberAbilities, whyNotChange, withTeamSection } from './teamProjects';

describe('mayChange', () => {
  it("follows the role table: owners rename, archive, pick a space and change members; editors the repositories and icon; viewers none", () => {
    for (const c of ['rename', 'archive', 'useSpace', 'members', 'repos', 'icon', 'makeFiles'] as const) expect(mayChange({ role: 'owner' }, c)).toBe(true);
    expect(['rename', 'archive', 'useSpace', 'members'].map(c => mayChange({ role: 'editor' }, c as 'rename'))).toEqual([false, false, false, false]);
    expect(['repos', 'icon', 'makeFiles'].map(c => mayChange({ role: 'editor' }, c as 'repos'))).toEqual([true, true, true]);
    expect(['repos', 'icon', 'rename'].map(c => mayChange({ role: 'viewer' }, c as 'repos'))).toEqual([false, false, false]);
  });

  it("reads a view with no role (an older backend, or the person's own project) as theirs", () => {
    expect(mayChange({}, 'archive')).toBe(true);
    expect(mayChange(undefined, 'rename')).toBe(true);
  });

  it('says who may, when the caller may not', () => {
    expect(whyNotChange({ role: 'editor' }, 'rename')).toBe('Only its owners can change this');
    expect(whyNotChange({ role: 'viewer' }, 'icon')).toBe('Only its editors and owners can change this');
    expect(whyNotChange({ role: 'editor' }, 'icon')).toBeNull();
  });
});

describe('addedLine', () => {
  it('names who added the person, and says nothing once they opened it', () => {
    expect(addedLine({ added: { by: 'Alice' } })).toBe('New: Alice added you');
    expect(addedLine({ added: { by: null } })).toBe('New: someone added you');
    expect(addedLine({})).toBeNull();
  });
});

describe('withTeamSection', () => {
  const g = (key: string, kind: string, userProjectId?: string) => ({ key, kind, userProjectId });
  const groups = [g('pinned', 'pinned'), g('a', 'project', 'up-a'), g('t1', 'project', 'up-t1'), g('b', 'project', 'up-b'), g('shared', 'shared'), g('auto', 'automations')];
  const teams = new Set(['up-t1']);

  it("moves team projects after the person's own, before Shared with me, with the head on the first", () => {
    const out = withTeamSection(groups, teams, true);
    expect(out.groups.map(x => x.key)).toEqual(['pinned', 'a', 'b', 't1', 'shared', 'auto']);
    expect(out.headBefore).toBe('t1');
  });

  it('leaves the list as it is with the flag off, or with no team project', () => {
    expect(withTeamSection(groups, teams, false)).toEqual({ groups, headBefore: null });
    expect(withTeamSection(groups, new Set(), true)).toEqual({ groups, headBefore: null });
  });

  it('keeps the place of the first team project when the person has no project of their own', () => {
    const only = [g('pinned', 'pinned'), g('t1', 'project', 'up-t1'), g('shared', 'shared')];
    expect(withTeamSection(only, teams, true).groups.map(x => x.key)).toEqual(['pinned', 't1', 'shared']);
  });
});

describe('memberAbilities', () => {
  const m = (userId: string, role: TeamMember['role'], creator = false): TeamMember => ({
    userId, email: `${userId}@x.test`, displayName: userId, role, name: 'P', renamed: false, addedAt: '', addedById: null, creator,
  });
  const view = (role: TeamMember['role'], members: TeamMember[], team = true): TeamMembersView => ({ team, role, members, invites: [], otherSpaceMembers: [] });

  it("lets owners add and manage everyone but themselves; others only read", () => {
    const v = view('owner', [m('me', 'owner', true), m('bob', 'editor')]);
    const a = memberAbilities(v, 'me');
    expect(a.add).toBe(true);
    expect(a.manage(v.members[1])).toBe(true);
    expect(a.manage(v.members[0])).toBe(false);
    const b = memberAbilities(view('editor', v.members), 'bob');
    expect(b.add).toBe(false);
    expect(b.manage(v.members[0])).toBe(false);
  });

  it('keeps the last owner from leaving while there are others, and points them at Make personal when alone', () => {
    expect(memberAbilities(view('owner', [m('me', 'owner', true), m('bob', 'editor')]), 'me').leave).toEqual({ ok: false, why: 'Make someone else an owner first' });
    expect(memberAbilities(view('owner', [m('me', 'owner', true)]), 'me').leave.ok).toBe(false);
    expect(memberAbilities(view('editor', [m('al', 'owner', true), m('me', 'editor')]), 'me').leave).toEqual({ ok: true });
    expect(memberAbilities(view('owner', [m('al', 'owner', true), m('me', 'owner')]), 'me').leave).toEqual({ ok: true });
  });

  it('makes it personal only for its creator, as its last member', () => {
    expect(memberAbilities(view('owner', [m('me', 'owner', true)]), 'me').makePersonal).toEqual({ ok: true });
    expect(memberAbilities(view('owner', [m('me', 'owner', true), m('bob', 'viewer')]), 'me').makePersonal.ok).toBe(false);
    expect(memberAbilities(view('owner', [m('me', 'owner')]), 'me').makePersonal).toEqual({ ok: false, why: 'Only the person who made it can make it personal' });
    expect(memberAbilities(view('editor', [m('al', 'owner', true), m('me', 'editor')]), 'me').makePersonal.ok).toBe(false);
  });
});

describe('addedNote', () => {
  it('says a team-project invite joins at first sign-in, and a member at once', () => {
    expect(addedNote('new@x.test', { invite: { email: 'new@x.test' } }, 'Termag')).toBe('new@x.test joins Termag when they first sign in to termag.');
    expect(addedNote('bob@x.test', { member: { name: 'Termag' } }, 'Termag')).toBe('bob@x.test is now a member of Termag.');
  });
});
