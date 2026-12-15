/**
 * A person's My files, as
 * RouteResults the browser's /auth/me/my-files (routes/auth.ts) and the
 * desktop's /api/cli/v1/me/my-files (routes/cliUserProjects.ts) both answer.
 * Behind project-files-enabled: off, 404 project_files_disabled.
 */
import { prisma } from '../db';
import { ensureMyFiles, grantMyFilesEverywhere, myFilesSpaceName, projectFilesEnabled, removeMyFilesGrants } from '../services/projectFiles';
import type { RouteResult } from './routeResult';

export const MY_FILES_DISABLED: RouteResult = { status: 404, body: { error: 'My files is not on for you', code: 'project_files_disabled' } };

/** Its space's name (null until it's made or chosen) and Settings' "Put My files on my boxes", as GET /auth/me says them. */
export async function myFilesFor(user: Express.User): Promise<RouteResult> {
  if (!await projectFilesEnabled(user)) return MY_FILES_DISABLED;
  return { status: 200, body: { myFilesSpace: await myFilesSpaceName(user.id), myFilesOnBoxes: user.myFilesOnBoxes ?? true } };
}

/**
 * The person's My files, made now if they have none (the Files tab's My files, as it opens), and granted to every
 * capable box they own while "Put My files on my boxes" is on: on every call, not only the one that made it, so a
 * retry after a grant pass that failed still reaches the connected boxes. `user.myFilesSpaceId` is updated in place.
 */
export async function ensureMyFilesFor(user: Express.User): Promise<RouteResult> {
  if (!await projectFilesEnabled(user)) return MY_FILES_DISABLED;
  try {
    const mine = await ensureMyFiles(user.id);
    if (!mine) return { status: 404, body: { error: 'No such user' } };
    if (user.myFilesOnBoxes !== false) await grantMyFilesEverywhere(user);
    user.myFilesSpaceId = mine.space.id;
    return { status: 200, body: { myFilesSpace: mine.space.name, myFilesOnBoxes: user.myFilesOnBoxes ?? true } };
  } catch (err) {
    console.warn(`[PROJECT-FILES] ${user.id}: My files: ${(err as Error).message}`);
    return { status: 500, body: { error: 'Failed to set up My files' } };
  }
}

/**
 * Settings' "Put My files on my boxes" ({ myFilesOnBoxes }), as the browser's PUT /auth/me/preferences sets it
 * (routes/auth.ts): off takes My files off every box they own, on puts it on every capable one; the files stay
 * either way. Answers as GET does. `user.myFilesOnBoxes` is updated in place.
 */
export async function setMyFilesOnBoxesFor(user: Express.User, body: unknown): Promise<RouteResult> {
  if (!await projectFilesEnabled(user)) return MY_FILES_DISABLED;
  const on = body && typeof body === 'object' ? (body as { myFilesOnBoxes?: unknown }).myFilesOnBoxes : undefined;
  if (typeof on !== 'boolean') return { status: 400, body: { error: 'myFilesOnBoxes must be a boolean', field: 'myFilesOnBoxes' } };
  const saved = await prisma.user.update({ where: { id: user.id }, data: { myFilesOnBoxes: on } });
  if (on) await grantMyFilesEverywhere(saved);
  else await removeMyFilesGrants(user.id);
  user.myFilesOnBoxes = on;
  return { status: 200, body: { myFilesSpace: await myFilesSpaceName(user.id), myFilesOnBoxes: on } };
}
