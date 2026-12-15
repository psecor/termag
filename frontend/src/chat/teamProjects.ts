// Team projects in the simple UI (T9, docs/agents/data-and-schema.md "team projects"): who may change what, as the
// backend's routes decide it (services/projectAccess.ts ownedProject's minimum roles), and the words for it. The
// backend stays the authority: these only grey out what it would refuse, and say why.
//
// Three kinds of invite, never called by each other's names: a box-sharing invite (someone else's box), a chat
// invite (a session someone shared or invited you into, Shared with me) and a team-project invite (an email
// that joins this project when that person first signs in to termag). Only the last is this file's.
import type { TeamMember, TeamMembersView, UserProjectView } from '../services/api';
import { roleAtLeast, type SpaceRole } from '../utils/spaces';

/** What a project's settings change, by the least role that may (the table in #2674, routes/userProjects.ts). */
export const TEAM_MIN_ROLE = {
  rename: 'owner',
  archive: 'owner',
  /** "Use a space you already have" for its Project files. */
  useSpace: 'owner',
  members: 'owner',
  repos: 'editor',
  icon: 'editor',
  /** Making its Project files when it has none. */
  makeFiles: 'editor',
} as const satisfies Record<string, SpaceRole>;

export type TeamChange = keyof typeof TEAM_MIN_ROLE;

/** The caller's role in a project: a personal project, or a view from an older backend, is the caller's own. */
export const roleIn = (view: Pick<UserProjectView, 'role'> | undefined): SpaceRole => view?.role ?? 'owner';

/** Whether the caller may make `change` to the project. */
export function mayChange(view: Pick<UserProjectView, 'role'> | undefined, change: TeamChange): boolean {
  return roleAtLeast(roleIn(view), TEAM_MIN_ROLE[change]);
}

/** Why a change is off for the caller, said on its row; null when it's theirs to make. */
export function whyNotChange(view: Pick<UserProjectView, 'role'> | undefined, change: TeamChange): string | null {
  if (mayChange(view, change)) return null;
  return TEAM_MIN_ROLE[change] === 'owner' ? 'Only its owners can change this' : 'Only its editors and owners can change this';
}

/** The role's words, as the members list and its picker say them. */
export const TEAM_ROLE_LABEL: Record<SpaceRole, string> = { owner: 'Owner', editor: 'Can edit', viewer: 'Can view' };
export const TEAM_ROLE_HINT: Record<SpaceRole, string> = {
  owner: 'Renames and archives it, and changes its members',
  editor: 'Changes its repositories and icon, and starts sessions in it',
  viewer: 'Sees it and starts sessions in it',
};

/** The sidebar's "new" mark: someone else added the caller, and they haven't opened it since. */
export function addedLine(view: Pick<UserProjectView, 'added'> | undefined): string | null {
  if (!view?.added) return null;
  return view.added.by ? `New: ${view.added.by} added you` : 'New: someone added you';
}

/**
 * The sidebar's list with Team projects as a section of its own (ProjectsList.tsx): the team projects' groups come
 * out of their places and follow the person's own projects, and `headBefore` is the first of them, where the list
 * draws the section's head. Shared with me (chats someone shared or invited you into) and the rest stay where they
 * were. A member without agent-processes-enabled sees a team project as a plain project, in its place.
 */
export function withTeamSection<T extends { key: string; kind: string; userProjectId?: string | null }>(
  groups: readonly T[], teamIds: ReadonlySet<string>, enabled: boolean,
): { groups: T[]; headBefore: string | null } {
  const isTeam = (g: T) => !!g.userProjectId && teamIds.has(g.userProjectId);
  const team = enabled ? groups.filter(isTeam) : [];
  if (team.length === 0) return { groups: [...groups], headBefore: null };
  const rest = groups.filter(g => !isTeam(g));
  // After the last of the person's own projects; with none, where the first team project was.
  let where = -1;
  rest.forEach((g, i) => { if (g.kind === 'project') where = i + 1; });
  if (where < 0) {
    const first = groups.indexOf(team[0]);
    where = rest.filter(g => groups.indexOf(g) < first).length;
  }
  return { groups: [...rest.slice(0, where), ...team, ...rest.slice(where)], headBefore: team[0].key };
}

/** Who may do what in the Members dialog, as routes/userProjectMembers.ts decides it. */
export interface MemberAbilities {
  /** Add people and withdraw team-project invites. */
  add: boolean;
  /** Change this member's role, or remove them. */
  manage: (m: TeamMember) => boolean;
  /** Leave: anyone but the last owner. */
  leave: { ok: true } | { ok: false; why: string };
  /** Make it personal: the creator, as its last member. */
  makePersonal: { ok: true } | { ok: false; why: string };
}

export function memberAbilities(view: TeamMembersView, me: string | undefined): MemberAbilities {
  const owner = view.role === 'owner';
  const owners = view.members.filter(m => m.role === 'owner');
  const self = view.members.find(m => m.userId === me);
  const lastOwner = self?.role === 'owner' && owners.length === 1;
  const others = view.members.filter(m => m.userId !== me).length;
  return {
    add: owner && view.team,
    manage: m => owner && view.team && m.userId !== me,
    leave: !view.team ? { ok: false, why: 'A personal project has no one to leave to' }
      : lastOwner && others > 0 ? { ok: false, why: 'Make someone else an owner first' }
      : lastOwner ? { ok: false, why: 'You are its last member: make it personal instead' }
      : { ok: true },
    makePersonal: !owner ? { ok: false, why: 'Only its owners can make it personal' }
      : others > 0 ? { ok: false, why: 'Remove the other members first: a project is made personal by its last member' }
      : !self?.creator ? { ok: false, why: 'Only the person who made it can make it personal' }
      : { ok: true },
  };
}

/** Said after adding someone: a member at once, or a team-project invite for someone not signed in to termag yet. */
export function addedNote(email: string, out: { member?: { name: string }; invite?: unknown }, project: string): string {
  return out.invite
    ? `${email} joins ${project} when they first sign in to termag.`
    : `${email} is now a member of ${project}.`;
}
