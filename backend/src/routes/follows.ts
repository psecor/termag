/**
 * The Following chip's API,
 * behind session-follow-enabled: a session's follows, following one of its
 * PRs by hand, its instruction, and unfollowing. Owner only: an update starts
 * the session's box, which is the owner's alone, so only the owner's sessions
 * follow. Off, every route answers 404 follow_disabled and the browser shows
 * no chip.
 *
 *   GET    /api/follows?projectId=&workstream=  → { canFollow, follows }
 *   PUT    /api/follows   { projectId, workstream, repo, number, instruction? }  follow
 *   PATCH  /api/follows   { projectId, workstream, repo, number, instruction }   its instruction
 *   DELETE /api/follows   { projectId, workstream, repo, number }                unfollow
 */

import { Prisma } from '@prisma/client';
import { Router, type Request } from 'express';
import { prisma } from '../db';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import { isFollowInstruction, readPending, type FollowInstruction, type FollowSource } from '../services/prFollow';
import { PrInputError } from '../services/prReview';
import { parsePrIdent } from '../services/workstreamPrs';

export interface FollowView {
  repo: string;
  number: number;
  instruction: FollowInstruction;
  source: FollowSource;
  since: string;
  checkedAt: string | null;
  deliveredAt: string | null;
  /** Changes seen and not yet sent. */
  waiting: number;
}

export interface FollowsStore {
  /** The session's workstream, when the caller owns its project and both are live. */
  session: (userId: string, projectId: string, workstream: string) => Promise<{ workstreamId: string } | null>;
  list: (workstreamId: string) => Promise<FollowView[]>;
  /** Follow by hand: a new follow, or one that ended started again from now; a live one keeps going. */
  follow: (userId: string, workstreamId: string, pr: { repo: string; number: number }, instruction: FollowInstruction | null) => Promise<void>;
  setInstruction: (workstreamId: string, pr: { repo: string; number: number }, instruction: FollowInstruction) => Promise<boolean>;
  unfollow: (workstreamId: string, pr: { repo: string; number: number }, at: Date) => Promise<boolean>;
}

export interface FollowsRouterDeps {
  enabled: (req: Request) => Promise<boolean>;
  store: FollowsStore;
  now?: () => Date;
}

type Body = Record<string, unknown>;

function sessionOf(raw: Body): { projectId: string; workstream: string } {
  if (typeof raw.projectId !== 'string' || !raw.projectId) throw new PrInputError('projectId required');
  const workstream = typeof raw.workstream === 'string' && raw.workstream ? raw.workstream : 'main';
  return { projectId: raw.projectId, workstream };
}

function instructionOf(raw: unknown, required: boolean): FollowInstruction | null {
  if (raw === undefined && !required) return null;
  if (!isFollowInstruction(raw)) throw new PrInputError('instruction must be act or tell');
  return raw;
}

export function followsRouter(deps: FollowsRouterDeps): Router {
  const router = Router();
  router.use(rateLimit({ capacity: 30, perMinute: 60 }));
  const now = () => deps.now?.() ?? new Date();

  // The flag and the input, then the session, as the caller's own.
  async function resolve(req: Request, raw: Body): Promise<{ workstreamId: string } | { status: number; body: unknown } | null> {
    if (!(await deps.enabled(req))) return { status: 404, body: { error: 'Not found', code: 'follow_disabled' } };
    const s = sessionOf(raw);
    return deps.store.session((req.user as { id: string }).id, s.projectId, s.workstream);
  }
  const refused = (r: unknown): r is { status: number; body: unknown } => !!r && typeof r === 'object' && 'status' in r;

  const wrap = (fn: (req: Request, raw: Body) => Promise<{ status: number; body: unknown }>) => asyncHandler(async (req, res) => {
    try {
      const out = await fn(req, (req.method === 'GET' ? req.query : req.body ?? {}) as Body);
      res.status(out.status).json(out.body);
    } catch (err) {
      if (err instanceof PrInputError) { res.status(400).json({ error: err.message }); return; }
      throw err;
    }
  });

  router.get('/', wrap(async (req, raw) => {
    const s = await resolve(req, raw);
    if (refused(s)) return s;
    // Someone else's session (a share): no follows, and nothing to follow with.
    if (!s) return { status: 200, body: { canFollow: false, follows: [] } };
    return { status: 200, body: { canFollow: true, follows: await deps.store.list(s.workstreamId) } };
  }));

  router.put('/', wrap(async (req, raw) => {
    const s = await resolve(req, raw);
    if (refused(s)) return s;
    const pr = parsePrIdent(raw);
    const instruction = instructionOf(raw.instruction, false);
    if (!s) return { status: 404, body: { error: 'Not your session', code: 'not_owner' } };
    await deps.store.follow((req.user as { id: string }).id, s.workstreamId, pr, instruction);
    return { status: 200, body: { follows: await deps.store.list(s.workstreamId) } };
  }));

  router.patch('/', wrap(async (req, raw) => {
    const s = await resolve(req, raw);
    if (refused(s)) return s;
    const pr = parsePrIdent(raw);
    const instruction = instructionOf(raw.instruction, true)!;
    if (!s || !await deps.store.setInstruction(s.workstreamId, pr, instruction)) return { status: 404, body: { error: 'Not following that PR', code: 'not_following' } };
    return { status: 200, body: { follows: await deps.store.list(s.workstreamId) } };
  }));

  router.delete('/', wrap(async (req, raw) => {
    const s = await resolve(req, raw);
    if (refused(s)) return s;
    const pr = parsePrIdent(raw);
    if (!s || !await deps.store.unfollow(s.workstreamId, pr, now())) return { status: 404, body: { error: 'Not following that PR', code: 'not_following' } };
    return { status: 200, body: { follows: await deps.store.list(s.workstreamId) } };
  }));

  return router;
}

const prWhere = (workstreamId: string, pr: { repo: string; number: number }) =>
  ({ workstreamId_repo_number: { workstreamId, repo: pr.repo.toLowerCase(), number: pr.number } });

export const prismaFollowsStore: FollowsStore = {
  async session(userId, projectId, workstream) {
    const ws = await prisma.workstream.findFirst({
      where: { name: workstream, archived: false, project: { id: projectId, userId, archived: false } },
      select: { id: true },
    });
    return ws ? { workstreamId: ws.id } : null;
  },
  async list(workstreamId) {
    const rows = await prisma.prFollow.findMany({
      where: { workstreamId, endedAt: null },
      select: { repo: true, number: true, instruction: true, source: true, createdAt: true, checkedAt: true, deliveredAt: true, pending: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(r => ({
      repo: r.repo,
      number: r.number,
      instruction: r.instruction === 'tell' ? 'tell' : 'act',
      source: r.source === 'opened' ? 'opened' : 'manual',
      since: r.createdAt.toISOString(),
      checkedAt: r.checkedAt?.toISOString() ?? null,
      deliveredAt: r.deliveredAt?.toISOString() ?? null,
      waiting: readPending(r.pending)?.changes.length ?? 0,
    }));
  },
  async follow(userId, workstreamId, pr, instruction) {
    const where = prWhere(workstreamId, pr);
    const found = await prisma.prFollow.findUnique({ where, select: { id: true, endedAt: true, deliveredAt: true } });
    if (found && !found.endedAt) {
      if (instruction) await prisma.prFollow.update({ where, data: { instruction } });
      return;
    }
    const data = { userId, workstreamId, repo: pr.repo.toLowerCase(), number: pr.number, instruction: instruction ?? 'act', source: 'manual' };
    if (!found) {
      // Two presses racing: the second finds the first's row and is a no-op.
      await prisma.prFollow.createMany({ data: [data], skipDuplicates: true });
      return;
    }
    // A follow that ended starts again as a new row, from a fresh snapshot, so nothing from before is sent: a
    // watcher tick still holding the old row writes to an id that's gone (its saves and its live check go by
    // id), never onto this one. deliveredAt carries over: the session's gap still counts its last update.
    await prisma.$transaction([
      prisma.prFollow.deleteMany({ where: { id: found.id, endedAt: { not: null } } }),
      prisma.prFollow.createMany({ data: [{ ...data, deliveredAt: found.deliveredAt }], skipDuplicates: true }),
    ]);
  },
  async setInstruction(workstreamId, pr, instruction) {
    const r = await prisma.prFollow.updateMany({ where: { workstreamId, repo: pr.repo.toLowerCase(), number: pr.number, endedAt: null }, data: { instruction } });
    return r.count > 0;
  },
  async unfollow(workstreamId, pr, at) {
    const r = await prisma.prFollow.updateMany({
      where: { workstreamId, repo: pr.repo.toLowerCase(), number: pr.number, endedAt: null },
      data: { endedAt: at, endReason: 'unfollowed', pending: Prisma.DbNull, pendingSince: null },
    });
    return r.count > 0;
  },
};
