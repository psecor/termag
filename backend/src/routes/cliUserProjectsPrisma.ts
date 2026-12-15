/**
 * CliUserProjects over the browser routes' own handlers (routes/userProjects.ts,
 * routes/myFiles.ts), with the person's whole row as `req.user` would be, so
 * the flags, ownership and validation are theirs, word for word.
 */
import { prisma } from '../db';
import type { CliUser } from '../services/cliStore';
import type { CliUserProjects } from './cliUserProjects';
import { ensureMyFilesFor, myFilesFor, setMyFilesOnBoxesFor } from './myFiles';
import type { RouteResult } from './routeResult';
import {
  addUserProjectRepoFor, archivePlanRouteFor, createUserProjectFor, ensureProjectFilesFor, listUserProjectsFor, patchUserProjectRouteFor,
  removeUserProjectRepoFor, userProjectFor,
} from './userProjects';

async function as(user: CliUser, fn: (u: Express.User) => Promise<RouteResult>): Promise<RouteResult> {
  const row = await prisma.user.findUnique({ where: { id: user.id } });
  if (!row) return { status: 401, body: { error: 'Unknown user; run `termag login`', code: 'auth_required' } };
  return fn(row);
}

export const prismaCliUserProjects: CliUserProjects = {
  list: user => as(user, u => listUserProjectsFor(u)),
  one: (user, id) => as(user, u => userProjectFor(u, id)),
  create: (user, body) => as(user, u => createUserProjectFor(u, body)),
  patch: (user, id, body) => as(user, u => patchUserProjectRouteFor(u, id, body)),
  archivePlan: (user, id) => as(user, u => archivePlanRouteFor(u, id)),
  ensureFiles: (user, id) => as(user, u => ensureProjectFilesFor(u, id)),
  addRepo: (user, id, body) => as(user, u => addUserProjectRepoFor(u, id, body)),
  removeRepo: (user, id, repoKey) => as(user, u => removeUserProjectRepoFor(u, id, repoKey)),
  myFiles: user => as(user, u => myFilesFor(u)),
  ensureMyFiles: user => as(user, u => ensureMyFilesFor(u)),
  setMyFiles: (user, body) => as(user, u => setMyFilesOnBoxesFor(u, body)),
};
