/**
 * GET /api/user-projects and /:id ("Read
 * API"): the caller's projects, each with its repositories and its checkouts
 * on their boxes. POST /api/user-projects
 * (+ New project): make one, with no checkout yet. Behind user-projects-enabled:
 * off, each answers 404 `{ code: 'user_projects_disabled' }`. On, the caller's
 * checkouts without a project get one first (ensureUserProjects), as GET
 * /api/projects does, so a new project's name is checked against theirs too.
 * POST /api/user-projects/:id/repos adds one repository to a project.
 * An editor's or an owner's, with the same sign-ins as GET and POST /api/projects.
 *
 * PATCH /api/user-projects/:id and GET /:id/archive-plan:
 * rename, archive and
 * unarchive, and (milestone 8) `filesSpace`, in routes/userProjectWrites.ts.
 * An owner's, signed in.
 *
 * Who may do what is the caller's role in the project (services/projectAccess.ts):
 * reads are a member's, any role; a person who isn't a member gets 404.
 *
 * POST /api/user-projects/:id/files:
 * the project's Project files, made now if it has none, as its Files tab
 * opens; answers the project's view, whose `filesSpace` names it. Behind
 * project-files-enabled too (else 404 project_files_disabled).
 *
 * Project icons: GET /icons/:id, POST
 * /icons, GET /:id/icons and PUT /:id/icon, in routes/userProjectIcons.ts.
 *
 * A team project's members, Leave, make team and make personal: routes/userProjectMembers.ts.
 *
 * Each handler is a `…For(user, …)` that answers a RouteResult, so the
 * desktop's /api/cli/v1/user-projects (routes/cliUserProjects.ts) answers
 * word for word what the browser gets.
 */
import { Router, type RequestHandler } from 'express';
import { requireAuth, requireAuthOrAgentToken } from '../middleware/auth';
import { MULTI_REPO_MAX } from '../services/projectRepos';
import { multiRepoEnabled } from '../services/multiRepoFlag';
import { addUserProjectRepo, createPersonUserProject, ensureUserProjects, planNewUserProject, removeUserProjectRepo, userProjectsEnabled } from '../services/userProjects';
import { notifyWorkspaceChange } from '../services/workspaceEvents';
import { listUserProjectViews, userProjectViewFor } from '../services/userProjectViews';
import { archiveLeftCheckouts, archivePlanFor, patchUserProjectFor } from './userProjectWrites';
import { mountProjectIconRoutes } from './userProjectIcons';
import { mountMemberRoutes } from './userProjectMembers';
import { claimProjectInvites } from '../services/projectMembers';
import { ownedProject } from '../services/projectAccess';
import { refreshDueIconsInBackground } from '../services/projectIconRefresh';
import { ensureProjectFiles, projectFilesEnabled } from '../services/projectFiles';
import { sendResult, type RouteResult } from './routeResult';

export const USER_PROJECTS_DISABLED = 'user_projects_disabled';

async function ready(user: Express.User): Promise<boolean> {
  if (!await userProjectsEnabled(user)) return false;
  const backfill = await ensureUserProjects(user.id).catch(err => { console.warn(`[USER-PROJECTS] ${user.id}: backfill on read failed: ${(err as Error).message}`); return null; });
  // Its raw-SQL attach pushes nothing of itself: the person's other tabs re-read their project list.
  if (backfill && backfill.attached > 0) notifyWorkspaceChange(user.id, 'projects');
  return true;
}

const DISABLED: RouteResult = { status: 404, body: { error: 'Projects are not on for you', code: USER_PROJECTS_DISABLED } };
const NOT_FOUND: RouteResult = { status: 404, body: { error: 'No such project', code: 'user_project_not_found' } };
const failed = (error: string): RouteResult => ({ status: 500, body: { error } });

/** GET /: every project of the person's, archived ones included. */
export async function listUserProjectsFor(user: Express.User): Promise<RouteResult> {
  try {
    if (!await ready(user)) return DISABLED;
    // A team project someone added this email to joins them now, as a space invite does (services/projectMembers.ts).
    const joined = await claimProjectInvites(user.id).catch(err => { console.warn(`[USER-PROJECTS] ${user.id}: claiming invites failed: ${(err as Error).message}`); return []; });
    if (joined.length > 0) notifyWorkspaceChange(user.id, 'projects');
    const projects = await listUserProjectViews(user.id);
    // A team project an owner archived takes this member's checkouts of it now, off the request (routes/userProjectWrites.ts).
    void archiveLeftCheckouts(user)
      .then(n => { if (n > 0) notifyWorkspaceChange(user.id, 'projects'); })
      .catch(err => console.warn(`[USER-PROJECTS] ${user.id}: archiving checkouts of archived team projects failed: ${(err as Error).message}`));
      // Their repositories' icons, looked for again when due; a change pushes `projects`.
    void refreshDueIconsInBackground(user.id);
    return { status: 200, body: { projects } };
  } catch (err) {
    console.warn(`[USER-PROJECTS] list: ${(err as Error).message}`);
    return failed('Failed to list projects');
  }
}

/** GET /:id: one of the person's projects. */
export async function userProjectFor(user: Express.User, id: string): Promise<RouteResult> {
  try {
    if (!await ready(user)) return DISABLED;
    const view = await userProjectViewFor(user.id, id);
    return view ? { status: 200, body: view } : NOT_FOUND;
  } catch (err) {
    console.warn(`[USER-PROJECTS] ${id}: ${(err as Error).message}`);
    return failed('Failed to read the project');
  }
}

/** POST /: a new project, with no checkout yet. */
export async function createUserProjectFor(user: Express.User, body: unknown): Promise<RouteResult> {
  try {
    if (!await userProjectsEnabled(user)) return DISABLED;
    // Unlike a read, a create waits for the backfill: a name it takes first would send a checkout's project to "termag 2".
    try {
      await ensureUserProjects(user.id);
    } catch (err) {
      console.warn(`[USER-PROJECTS] ${user.id}: backfill before create failed: ${(err as Error).message}`);
      return { status: 503, body: { error: 'Could not read your projects; try again', code: 'user_projects_unavailable' } };
    }
    const plan = planNewUserProject(body, await multiRepoEnabled(user) ? MULTI_REPO_MAX : 1);
    if (!plan.ok) {
      const { ok: _ok, ...why } = plan;
      return { status: 400, body: { ...why, code: 'user_project_invalid' } };
    }
    const made = await createPersonUserProject(user.id, plan.project);
    if (!made.ok) {
      const { id, name, archived } = made.taken;
      return { status: 409, body: { error: `You already have a project called ${name}`, code: 'user_project_name_taken', field: 'name', projectId: id, archived } };
    }
    const view = await userProjectViewFor(user.id, made.id);
    if (!view) throw new Error(`project ${made.id} vanished after its create`);
    // The sidebar lists a project with no session yet (Unify UX 7): it reads them again.
    notifyWorkspaceChange(user.id, 'projects');
    // Its repositories' icons now: New project's picker just looked, so this is usually that look, reused.
    void refreshDueIconsInBackground(user.id, {}, { force: true });
    return { status: 201, body: view };
  } catch (err) {
    console.warn(`[USER-PROJECTS] create: ${(err as Error).message}`);
    return failed('Failed to make the project');
  }
}

/** PATCH /:id: rename, archive and unarchive, `filesSpace` (routes/userProjectWrites.ts). */
export async function patchUserProjectRouteFor(user: Express.User, id: string, body: unknown): Promise<RouteResult> {
  try {
    if (!await ready(user)) return DISABLED;
    return await patchUserProjectFor(user, id, body);
  } catch (err) {
    console.warn(`[USER-PROJECTS] patch ${id}: ${(err as Error).message}`);
    return failed('Failed to change the project');
  }
}

/** GET /:id/archive-plan: what archiving it would do, box by box. */
export async function archivePlanRouteFor(user: Express.User, id: string): Promise<RouteResult> {
  try {
    if (!await ready(user)) return DISABLED;
    return await archivePlanFor(user, id);
  } catch (err) {
    console.warn(`[USER-PROJECTS] archive plan ${id}: ${(err as Error).message}`);
    return failed('Failed to read what archiving would do');
  }
}

/** POST /:id/repos. */
export async function addUserProjectRepoFor(user: Express.User, id: string, body: unknown): Promise<RouteResult> {
  try {
    if (!await userProjectsEnabled(user)) return DISABLED;
    const added = await addUserProjectRepo(user.id, id, body, await multiRepoEnabled(user) ? MULTI_REPO_MAX : 1);
    if (!added.ok) return { status: added.status, body: { error: added.error, code: added.code } };
    const view = await userProjectViewFor(user.id, id);
    if (!view) throw new Error(`project ${id} vanished after a repository was added`);
    notifyWorkspaceChange(user.id, 'projects');
    void refreshDueIconsInBackground(user.id, {}, { force: true });
    return { status: 200, body: view };
  } catch (err) {
    console.warn(`[USER-PROJECTS] ${id}: add repository: ${(err as Error).message}`);
    return failed('Failed to add the repository');
  }
}

/** DELETE /:id/repos/:owner/:name (Project settings): new sessions stop cloning it. */
export async function removeUserProjectRepoFor(user: Express.User, id: string, repoKey: string): Promise<RouteResult> {
  try {
    if (!await userProjectsEnabled(user)) return DISABLED;
    const removed = await removeUserProjectRepo(user.id, id, repoKey);
    if (!removed.ok) return { status: removed.status, body: { error: removed.error, code: removed.code } };
    const view = await userProjectViewFor(user.id, id);
    if (!view) throw new Error(`project ${id} vanished after a repository was removed`);
    notifyWorkspaceChange(user.id, 'projects');
    return { status: 200, body: view };
  } catch (err) {
    console.warn(`[USER-PROJECTS] ${id}: remove repository: ${(err as Error).message}`);
    return failed('Failed to remove the repository');
  }
}

/** POST /:id/files: Project files for a project that has none yet, made as its Files open. */
export async function ensureProjectFilesFor(user: Express.User, id: string): Promise<RouteResult> {
  try {
    if (!await ready(user)) return DISABLED;
    if (!await projectFilesEnabled(user)) return { status: 404, body: { error: 'Project files are not on for you', code: 'project_files_disabled' } };
    const space = await ensureProjectFiles(id, user.id);
    if (!space) {
      // A viewer gets the space a project has, and can't make one (services/projectFiles.ts).
      const reach = await ownedProject(user.id, id, 'editor');
      return reach.ok ? NOT_FOUND : { status: reach.status, body: { error: reach.error, code: reach.code } };
    }
    const view = await userProjectViewFor(user.id, id);
    if (!view) return NOT_FOUND;
    notifyWorkspaceChange(user.id, 'projects');
    return { status: 200, body: view };
  } catch (err) {
    console.warn(`[USER-PROJECTS] ${id}: Project files: ${(err as Error).message}`);
    return failed('Failed to set up Project files');
  }
}

export function userProjectsRouter(): Router {
  const router = Router();
  const handle = (fn: (user: Express.User, req: Parameters<RequestHandler>[0]) => Promise<RouteResult>): RequestHandler =>
    async (req, res) => { sendResult(res, await fn(req.user!, req)); };
  const id = (req: Parameters<RequestHandler>[0]) => String(req.params.id);

  // Project icons: their images, an upload, a project's picker and its choice.
  mountProjectIconRoutes(router);
  // A team project's members (T9; routes/userProjectMembers.ts), before the `/:id` reads.
  mountMemberRoutes(router);
  router.get('/', requireAuthOrAgentToken, handle(user => listUserProjectsFor(user)));
  router.post('/', requireAuth, handle((user, req) => createUserProjectFor(user, req.body)));
  router.post('/:id/repos', requireAuth, handle((user, req) => addUserProjectRepoFor(user, id(req), req.body)));
  router.delete('/:id/repos/:owner/:name', requireAuth,
    handle((user, req) => removeUserProjectRepoFor(user, id(req), `${String(req.params.owner)}/${String(req.params.name)}`)));
  router.post('/:id/files', requireAuth, handle((user, req) => ensureProjectFilesFor(user, id(req))));
  router.get('/:id', requireAuthOrAgentToken, handle((user, req) => userProjectFor(user, id(req))));
  router.get('/:id/archive-plan', requireAuth, handle((user, req) => archivePlanRouteFor(user, id(req))));
  router.patch('/:id', requireAuth, handle((user, req) => patchUserProjectRouteFor(user, id(req), req.body)));
  return router;
}
