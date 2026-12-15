/**
 * GET /api/cli/v1/boxes/placement: Runs on: Auto for the termag desktop's
 * start draft. The body is GET /api/boxes/placement's (routes/boxPlacement.ts
 * boxPlacementFor), for the same `?repos=`, `?size=` and `?userProjectId=`,
 * evaluated for the signed-in person: their own boxes, their own placement
 * setting, box-placement-enabled for them (off, 404 box_placement_disabled).
 * Read-only, like /boxes, so a box's own credential may ask too.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { CliUser } from '../services/cliStore';
import type { CliAuth } from './cliApi';
import { sendResult, type RouteResult } from './routeResult';

export interface CliBoxPlacement {
  /** `repos`: the raw `?repos=` (routes/boxPlacement.ts reposQuery reads it), so this file stays clear of the box reads' imports. */
  placement(user: CliUser, repos: unknown, size: string | null, userProjectId: string | null): Promise<RouteResult>;
}

const trimmed = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function mountCliBoxPlacementRoutes(router: Router, deps: CliBoxPlacement, bearer: RequestHandler): void {
  router.get('/boxes/placement', bearer, asyncHandler(async (req, res: Response) => {
    const { user } = res.locals.cliAuth as CliAuth;
    sendResult(res, await deps.placement(user, req.query.repos, trimmed(req.query.size), trimmed(req.query.userProjectId)));
  }));
}
