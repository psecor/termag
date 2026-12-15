/**
 * The project record and Project files
 * and My files under
 * /api/cli/v1, for the desktop app's projects:
 *
 *   GET   /user-projects                  the person's projects, archived ones included
 *   GET   /user-projects/:id              one of them
 *   POST  /user-projects                  New project: make one, with no checkout yet
 *   PATCH /user-projects/:id              rename, archive or unarchive it
 *   GET   /user-projects/:id/archive-plan what archiving it would do, box by box
 *   POST  /user-projects/:id/files        its Project files, made now if it has none; answers the project
 *   POST  /user-projects/:id/repos        Project settings: add a repository ({ url, defaultBranch? }); answers the project
 *   DELETE /user-projects/:id/repos/:owner/:name  Project settings: remove one; answers the project
 *   GET   /me/my-files                    { myFilesSpace, myFilesOnBoxes }: My files' space (null until made)
 *   POST  /me/my-files                    My files, made now if they have none, as GET answers it
 *   PATCH /me/my-files                    Settings' "Put My files on my boxes" ({ myFilesOnBoxes }), as GET answers it
 *
 * Each answers what the browser's /api/user-projects and /auth/me/my-files
 * answer (routes/userProjects.ts, routes/myFiles.ts), behind the same
 * user-projects-enabled and project-files-enabled. A project's files are a
 * space, so its tree, downloads and Move to are the CLI's /spaces routes.
 *
 * A device sign-in's only: a box's own token gets 403, as /chats does, since
 * anything on the box could read or change every project.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { CliUser } from '../services/cliStore';
import type { CliAuth } from './cliApi';
import type { RouteResult } from './routeResult';

export interface CliUserProjects {
  list(user: CliUser): Promise<RouteResult>;
  one(user: CliUser, id: string): Promise<RouteResult>;
  create(user: CliUser, body: unknown): Promise<RouteResult>;
  patch(user: CliUser, id: string, body: unknown): Promise<RouteResult>;
  archivePlan(user: CliUser, id: string): Promise<RouteResult>;
  ensureFiles(user: CliUser, id: string): Promise<RouteResult>;
  addRepo(user: CliUser, id: string, body: unknown): Promise<RouteResult>;
  removeRepo(user: CliUser, id: string, repoKey: string): Promise<RouteResult>;
  myFiles(user: CliUser): Promise<RouteResult>;
  ensureMyFiles(user: CliUser): Promise<RouteResult>;
  setMyFiles(user: CliUser, body: unknown): Promise<RouteResult>;
}

export const DEVICE_ONLY = {
  error: "A box's own credentials cannot read or change your projects; run this on your laptop after `termag login`",
  code: 'box_credential',
};

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

export function mountCliUserProjectRoutes(router: Router, deps: CliUserProjects, bearer: RequestHandler): void {
  const device: RequestHandler = (_req, res, next) => {
    if (cliAuth(res).credential.kind !== 'device') { res.status(403).json(DEVICE_ONLY); return; }
    next();
  };
  const send = (fn: (user: CliUser, req: Parameters<RequestHandler>[0]) => Promise<RouteResult>): RequestHandler =>
    asyncHandler(async (req, res) => {
      const out = await fn(cliAuth(res).user, req);
      res.status(out.status).json(out.body);
    });
  const id = (req: Parameters<RequestHandler>[0]) => String(req.params.id);

  router.get('/user-projects', bearer, device, send(user => deps.list(user)));
  router.post('/user-projects', bearer, device, send((user, req) => deps.create(user, req.body)));
  router.get('/user-projects/:id', bearer, device, send((user, req) => deps.one(user, id(req))));
  router.patch('/user-projects/:id', bearer, device, send((user, req) => deps.patch(user, id(req), req.body)));
  router.get('/user-projects/:id/archive-plan', bearer, device, send((user, req) => deps.archivePlan(user, id(req))));
  router.post('/user-projects/:id/files', bearer, device, send((user, req) => deps.ensureFiles(user, id(req))));
  router.get('/me/my-files', bearer, device, send(user => deps.myFiles(user)));
  router.post('/user-projects/:id/repos', bearer, device, send((user, req) => deps.addRepo(user, id(req), req.body)));
  router.delete('/user-projects/:id/repos/:owner/:name', bearer, device,
    send((user, req) => deps.removeRepo(user, id(req), `${String(req.params.owner)}/${String(req.params.name)}`)));
  router.post('/me/my-files', bearer, device, send(user => deps.ensureMyFiles(user)));
  router.patch('/me/my-files', bearer, device, send((user, req) => deps.setMyFiles(user, req.body)));
}
