/**
 * A project's members (T9 team projects; services/projectMembers.ts):
 *
 * - GET /api/user-projects/:id/members: any member's view of who is in it;
 * - POST …/members `{ email, role }`, PATCH …/members/:userId `{ role }`,
 *   DELETE …/members/:userId (removes, or leaves when it is the caller's own),
 *   PATCH …/members/me `{ name }`, POST …/members/me/seen, DELETE …/invites/:inviteId;
 * - POST …/make-team `{ keep? }` and POST …/make-personal.
 *
 * Changing members and converting are behind `agent-processes-enabled` for the
 * caller (404 `team_projects_disabled`); reading, leaving and naming it for
 * yourself never are, since access doesn't depend on the flag. All of it needs
 * a signed-in person (`requireAuth`): a box never changes who is a member.
 */
import { requireAuth } from '../middleware/auth';
import {
  addMember, makePersonal, makeTeam, markSeen, membersView, removeInvite, removeMember, renameForSelf, setMemberRole, teamProjectsEnabled,
  type MemberDeps, type Refusal,
} from '../services/projectMembers';
import { userProjectsEnabled } from '../services/userProjects';
import { notifyWorkspaceChange } from '../services/workspaceEvents';
import type { Router, RequestHandler } from 'express';
import { sendResult, type RouteResult } from './routeResult';

const DISABLED: RouteResult = { status: 404, body: { error: 'Projects are not on for you', code: 'user_projects_disabled' } };
const TEAM_DISABLED: RouteResult = { status: 404, body: { error: 'Team projects are not on for you', code: 'team_projects_disabled' } };
// Loaded on first use: the automations' space sync pulls in most of the backend.
const deps: MemberDeps = {
  memberChanged: async (spaceName, userId) => (await import('../services/automations/spaceSync')).recheckMirrorsForMember(spaceName, userId),
};

const refusal = (r: Refusal): RouteResult => {
  const { ok: _ok, status, ...body } = r;
  return { status, body };
};
const failed = (what: string, err: unknown): RouteResult => {
  console.warn(`[USER-PROJECTS] ${what}: ${(err as Error).message}`);
  return { status: 500, body: { error: `Failed to ${what}` } };
};

/** The person's projects, and everyone in `ids`' sidebars, read again. */
function changed(...ids: string[]): void {
  for (const id of new Set(ids)) notifyWorkspaceChange(id, 'projects');
}

/** Runs `fn` behind user-projects-enabled and, for a change of members, agent-processes-enabled. */
async function guarded(user: Express.User, what: string, gate: 'read' | 'team', fn: () => Promise<RouteResult>): Promise<RouteResult> {
  try {
    if (!await userProjectsEnabled(user)) return DISABLED;
    if (gate === 'team' && !await teamProjectsEnabled(user)) return TEAM_DISABLED;
    return await fn();
  } catch (err) {
    return failed(what, err);
  }
}

export function membersFor(user: Express.User, id: string): Promise<RouteResult> {
  return guarded(user, 'read the members', 'read', async () => {
    const out = await membersView(id, user.id);
    return out.ok ? { status: 200, body: out.view } : refusal(out);
  });
}

export function addMemberFor(user: Express.User, id: string, body: unknown): Promise<RouteResult> {
  const input = body && typeof body === 'object' ? body as { email?: unknown; role?: unknown } : {};
  return guarded(user, 'add the member', 'team', async () => {
    const out = await addMember(id, user.id, input, deps);
    if (!out.ok) return refusal(out);
    if (out.added.kind === 'member') changed(out.added.userId);
    return { status: 201, body: out.added.kind === 'member' ? { member: out.added } : { invite: out.added } };
  });
}

export function setMemberRoleFor(user: Express.User, id: string, userId: string, body: unknown): Promise<RouteResult> {
  const role = body && typeof body === 'object' ? (body as { role?: unknown }).role : undefined;
  return guarded(user, 'change the role', 'team', async () => {
    const out = await setMemberRole(id, user.id, userId, role, deps);
    if (!out.ok) return refusal(out);
    changed(userId);
    return { status: 200, body: { ok: true, role: out.role } };
  });
}

/** DELETE …/members/:userId: an owner removes a member; a member's own id leaves (not behind the flag: nobody is kept in). */
export function removeMemberFor(user: Express.User, id: string, userId: string): Promise<RouteResult> {
  const leaving = userId === user.id;
  return guarded(user, leaving ? 'leave the project' : 'remove the member', leaving ? 'read' : 'team', async () => {
    const out = await removeMember(id, user.id, userId, deps);
    if (!out.ok) return refusal(out);
    changed(userId, user.id);
    return { status: 200, body: { ok: true, left: out.left, rehomed: out.rehomed } };
  });
}

/** PATCH …/members/me: your own name for the project. */
export function renameForSelfFor(user: Express.User, id: string, body: unknown): Promise<RouteResult> {
  const name = body && typeof body === 'object' ? (body as { name?: unknown }).name : undefined;
  return guarded(user, 'rename the project for you', 'read', async () => {
    const out = await renameForSelf(id, user.id, name);
    if (!out.ok) return refusal(out);
    changed(user.id);
    return { status: 200, body: { ok: true, name: out.name } };
  });
}

/** POST …/members/me/seen: a project someone added you to is no longer new to you. */
export function markSeenFor(user: Express.User, id: string): Promise<RouteResult> {
  return guarded(user, 'mark the project seen', 'read', async () => {
    const out = await markSeen(id, user.id);
    if (!out.ok) return refusal(out);
    changed(user.id);
    return { status: 200, body: { ok: true } };
  });
}

export function removeInviteFor(user: Express.User, id: string, inviteId: string): Promise<RouteResult> {
  return guarded(user, 'withdraw the invite', 'team', async () => {
    const out = await removeInvite(id, user.id, inviteId);
    return out.ok ? { status: 200, body: { ok: true } } : refusal(out);
  });
}

export function makeTeamFor(user: Express.User, id: string, body: unknown): Promise<RouteResult> {
  const keep = body && typeof body === 'object' ? (body as { keep?: unknown }).keep : undefined;
  return guarded(user, 'make the project a team project', 'team', async () => {
    const out = await makeTeam(id, user.id, keep, deps);
    if (!out.ok) return refusal(out);
    // The space's people it brought in are members now: their sidebars gain the project, as an added member's do.
    changed(user.id, ...out.joined);
    return { status: 200, body: { ok: true, members: out.members, invited: out.invited, removed: out.removed } };
  });
}

export function makePersonalFor(user: Express.User, id: string): Promise<RouteResult> {
  return guarded(user, 'make the project personal', 'team', async () => {
    const out = await makePersonal(id, user.id);
    if (!out.ok) return refusal(out);
    changed(user.id);
    return { status: 200, body: { ok: true, invitesWithdrawn: out.invitesWithdrawn } };
  });
}

/** The member routes, under /api/user-projects. `me` is matched before a user id. */
export function mountMemberRoutes(router: Router): void {
  const handle = (fn: (user: Express.User, req: Parameters<RequestHandler>[0]) => Promise<RouteResult>): RequestHandler =>
    async (req, res) => { sendResult(res, await fn(req.user!, req)); };
  const id = (req: Parameters<RequestHandler>[0]) => String(req.params.id);
  router.get('/:id/members', requireAuth, handle((user, req) => membersFor(user, id(req))));
  router.post('/:id/members', requireAuth, handle((user, req) => addMemberFor(user, id(req), req.body)));
  router.post('/:id/members/me/seen', requireAuth, handle((user, req) => markSeenFor(user, id(req))));
  router.patch('/:id/members/me', requireAuth, handle((user, req) => renameForSelfFor(user, id(req), req.body)));
  router.patch('/:id/members/:userId', requireAuth, handle((user, req) => setMemberRoleFor(user, id(req), String(req.params.userId), req.body)));
  router.delete('/:id/members/:userId', requireAuth, handle((user, req) => removeMemberFor(user, id(req), String(req.params.userId))));
  router.delete('/:id/invites/:inviteId', requireAuth, handle((user, req) => removeInviteFor(user, id(req), String(req.params.inviteId))));
  router.post('/:id/make-team', requireAuth, handle((user, req) => makeTeamFor(user, id(req), req.body)));
  router.post('/:id/make-personal', requireAuth, handle((user, req) => makePersonalFor(user, id(req))));
}
