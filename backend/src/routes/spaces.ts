/**
 * The spaces API: one router, mounted twice by
 * index.ts:
 *
 *   /termag/api/spaces          browser, behind requireAuth (a user)
 *   /termag/api/cli/v1/spaces   CLI, behind cliBearer: a device login acts as
 *                               the user, a box's tmag_ token as the box
 *
 * A space the caller has no
 * role in is also a 404, so names don't leak. Bytes never pass through here:
 * reads and writes are presigned S3 URLs (services/spaces/spaceObjects.ts).
 *
 * A box can read and write files but never manage: creating, renaming or
 * deleting a space and changing members or boxes need a person (a browser
 * session or a device login). A box may share a file with termag, as an
 * editor or owner can (sharedFiles.ts).
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler } from '../middleware/errors';
import { takeToken, type Bucket } from '../middleware/rateLimit';
import {
  canAddBox, canManage, canRemoveBox, isSpaceRole, roleAtLeast, wouldRemoveLastOwner,
  type SpaceAccess, type SpaceCaller, type SpaceRole,
} from '../services/spaces/spaceAccess';
import { SpacesUnavailableError } from '../services/spaces/spaceConfig';
import { ancestorsOf, childBoxesOf } from '../services/spaces/spaceInheritance';
import { PART_TTL_S, PUT_TTL_S, VIEW_TTL_S, type PresignerIdentity, type SpaceObjects } from '../services/spaces/spaceObjects';
import {
  SpacePathError, downloadResponseHeaders, movedPath, normalizeFilePath, normalizePrefix, objectKey, pathOfKey, spacePrefix,
  uploadContentType, validateSpaceName, viewResponseHeaders,
} from '../services/spaces/spacePaths';
import {
  MEMORY_FILES_ROOT, MEMORY_LOAD_BYTES, MEMORY_LOG_MAX, MEMORY_PROMPT, MemoryRequestError, isLoadedMemoryPath, keptBothPath, lastWriters, logEntries,
  MEMORY_COPY_ACTION, memoriesPushedOut, memoryCopiedNote, memoryCopyNote, noteOf, parseMemoryCopy, putConditionOf, sinceOf, type MemoryActor,
} from '../services/spaces/spaceMemory';
import type { SessionMoveCount } from '../services/projectSessionMove';
import { uploadProof } from '../services/spaces/spaceVersions';
import { quotaRefusalHold, type QuotaRefusalHold } from '../services/spaces/quotaRefusalHold';
import {
  LastOwnerError, ManagedSpaceError, SpaceNameTakenError, type FileShareRecord, type SpaceEventRecord, type SpaceRecord, type SpaceStore,
} from '../services/spaces/spaceStore';
import { canShareFiles, sharingDisabled } from '../services/spaces/sharedFiles';
import type { FileChange } from '../services/spaces/spaceFileBus';
import type { CommentTarget, PageCommentStore } from '../services/pageComments/pageCommentStore';
import {
  MAX_FILE_BYTES, SpaceOpError, declaredSize, fail, notFound, preconditionFailed, proofCaller, spaceFileOps,
  type EventExtra, type Loaded, type SpaceOpContext,
} from '../services/spaces/spaceFileOps';
import { VERDICT_NOTE_PREFIX } from '../services/decisionsPath';

export const SINGLE_PUT_MAX_BYTES = 64 * 1024 * 1024;
export const PART_BYTES = 64 * 1024 * 1024;
export { MAX_FILE_BYTES };
export const MAX_MOVE_OBJECTS = 1000;
/** The most files a files/copy-to reads in a space (and its target), for its count and its copy. */
export const MAX_COPY_FILES = 10_000;
/** How many files one files/copy-to request copies; the caller sends `after` back for the next. */
export const COPY_PAGE = 100;
export const PRESIGNS_PER_MINUTE = 600;
const MAX_PARTS_PER_BATCH = 100;
/** A move's copies finish inside the request; this only covers a recount listing S3 while they run. */
const MOVE_CHARGE_S = 5 * 60;

/**
 * Decision prose feeds the owner's ask, so a shared-files editor cannot write
 * it — in a space that may supply PR decision logs (a project's Project
 * files, routes/decisions.ts; `guarded`). A standalone space's decisions/
 * folder is its members' own, and one adopted as Project files later is
 * guarded from then on, existing files included: the owner can rewrite or
 * remove them, and until they do the space reads as it did.
 */
function refuseSharedDecisionWrite(access: SpaceAccess, path: string, guarded: boolean): void {
  if (guarded && path.startsWith('decisions/') && !roleAtLeast(access.role, 'owner')) {
    fail(403, 'Only the project owner can write decision files', 'decisions_owner_only');
  }
}

/**
 * Who a /api/cli/v1 credential is to spaces. A box's tmag_ token acts as that
 * box; one bound to no box (the orchestrator's per-user agent) acts as its
 * user, as it does on the rest of the CLI API.
 */
export function spaceCallerFromCli(auth: { user: { id: string }; credential: { kind: string; boxId?: string | null } }): SpaceCaller {
  return auth.credential.kind === 'box' && auth.credential.boxId
    ? { kind: 'box', userId: auth.user.id, instanceId: auth.credential.boxId }
    : { kind: 'user', userId: auth.user.id };
}

export interface SpacesRouterDeps {
  store: SpaceStore;
  /**
   * The S3 side, over a presigner session named for who acts (CloudTrail
   * records it); rejects with SpacesUnavailableError when the AWS identity
   * can't be read.
   */
  objects: (identity: PresignerIdentity) => Promise<SpaceObjects>;
  /**
   * A file was put, moved or removed (spaceFileBus.ts sends it to every
   * process); called after the change's event is recorded, never awaited.
   */
  onFileChange?: (change: FileChange) => void;
  /**
   * The team project whose Project files a space is, if any (services/projectMembers.ts spaceManagedBy): its members
   * are the project's, so the member routes refuse with 409 `managed_by_project` and say where to change them.
   */
  managedByProject?: (spaceId: string) => Promise<{ projectId: string; name: string } | null>;
  /** A member's role was lowered or they left (services/automations/spaceSync.ts recheckMirrorsForMember). */
  onMemberChanged?: (spaceName: string, userId: string) => Promise<void>;
  /** Who is calling, from whatever the mount authenticated; null is a 401. */
  caller: (req: Request, res: Response) => SpaceCaller | null;
  /**
   * GET /:space/memory answered: the `(path, versionId)` of each memory file it named a writer for. A space
   * orchestrator's session is judged on the memory its first turn was served (services/spaceSlack/memoryServed.ts).
   * Never awaited; a throw is logged.
   */
  onMemoryServed?: (served: { spaceId: string; caller: SpaceCaller; versions: Array<{ path: string; versionId: string | null }> }) => void;
  /** The absolute browser link to a file (routes/spaceFiles.ts); unset, `files/link` answers 404. */
  fileLink?: (space: string, path: string) => string;
  /** The secret a conditional PUT's proof is made with (spaceVersions.ts uploadProof); defaults to SESSION_SECRET. */
  uploadSecret?: () => string;
  /** The file-sharing kill switch (services/spaces/sharedFiles.ts); defaults to SPACE_FILE_SHARING_DISABLED. */
  sharingDisabled?: () => boolean;
  /**
   * An upload was signed (services/projectFiles.ts recordFilesSaved, the `files.saved` event): who, which space,
   * the path (for its extension only; never sent on), and whether the CLI named the space or defaulted it.
   * Called after the answer is ready, never awaited.
   */
  onUploadSigned?: (upload: { caller: SpaceCaller; spaceId: string; path: string; chosen: 'default' | 'explicit' | null }) => void;
  /**
   * Whether this space is some project's Project files (services/projectFiles.ts filesLocation), which may
   * supply PR decision logs (routes/decisions.ts). Unset, every space is treated as one: the conservative
   * side, so a router that cannot say still keeps shared editors out of decisions/.
   */
  projectFilesSpace?: (spaceId: string) => Promise<boolean>;
  /**
   * A file moved to another space (`files/move-to`; services/projectFiles.ts recordFilesMoved, the `files.moved`
   * event): who moved it, from and to which space, and the newest write of it before the move (who saved it, when).
   * Called after the answer is ready, never awaited.
   */
  onFileMoved?: (move: { caller: SpaceCaller; fromSpaceId: string; toSpaceId: string; saved: { byBox: boolean; at: Date } | null }) => void;
  /** project-files-enabled for the caller (services/projectFiles.ts), which `files/move-to` is behind; unset, it's off. */
  moveToEnabled?: (caller: SpaceCaller) => Promise<boolean>;
  /**
   * Page comments on the files: they move with a file or a folder moved within the space,
   * and go with one deleted or moved to another space, as a file share does. A failure is logged, never the move's.
   */
  pageComments?: Pick<PageCommentStore, 'move' | 'removeFor'>;
  /**
   * The database side of `sessions/move-to` (services/projectSessionMove.ts): the caller's project, the count, the
   * move (with its grants). Only the browser's mount has it; unset, the route is a 404.
   */
  sessionMoves?: SpaceSessionMoves;
  now?: () => number;
  /** The held quota refusals of `files/upload` (services/spaces/quotaRefusalHold.ts); one per router by default. */
  quotaRefusals?: QuotaRefusalHold;
}

/** What `sessions/move-to` asks of the database, always as the calling person (`userId`). */
export interface SpaceSessionMoves {
  /** The caller's project and its live Project files' id; null when it isn't theirs. */
  project(userId: string, userProjectId: string): Promise<{ id: string; name: string; filesSpaceId: string | null } | null>;
  count(userId: string, userProjectId: string, fromSpaceId: string): Promise<SessionMoveCount>;
  /** Moves them and grants the target to their boxes; how many moved. */
  move(userId: string, userProjectId: string, fromSpaceId: string, toSpaceId: string): Promise<number>;
}

function handler(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return asyncHandler(async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof SpaceOpError) {
        if (err.retryAfterS !== undefined) res.set('Retry-After', String(err.retryAfterS));
        res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
        return;
      }
      if (err instanceof SpacePathError) { res.status(400).json({ error: err.message, code: err.code }); return; }
      if (err instanceof SpaceNameTakenError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      if (err instanceof LastOwnerError) { res.status(400).json({ error: err.message, code: err.code }); return; }
      if (err instanceof ManagedSpaceError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      if (err instanceof MemoryRequestError) { res.status(400).json({ error: err.message, code: err.code }); return; }
      if (err instanceof SpacesUnavailableError) {
        res.status(503).json({ error: 'Spaces storage is unavailable right now', code: err.code });
        return;
      }
      throw err;
    }
  });
}

function spaceView(space: SpaceRecord, access: SpaceAccess | null) {
  return {
    id: space.id,
    name: space.name,
    description: space.description,
    createdAt: space.createdAt.toISOString(),
    usedBytes: Number(space.usedBytes),
    quotaBytes: Number(space.quotaBytes),
    ...(access ? {
      role: access.role,
      readOnly: access.readOnly,
      ...(access.boxAccess ? { access: access.boxAccess } : {}),
    } : {}),
  };
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
}

/** A file's sharing state for the file view's Share button. */
export function shareView(share: FileShareRecord | null) {
  return share
    ? { shared: true, sharedAt: share.createdAt.toISOString(), sharedBy: share.sharedBy ? { displayName: share.sharedBy.displayName, email: share.sharedBy.email } : null }
    : { shared: false };
}

function baseName(path: string): string {
  const bare = path.endsWith('/') ? path.slice(0, -1) : path;
  return bare.slice(bare.lastIndexOf('/') + 1);
}

export function spacesRouter(deps: SpacesRouterDeps): Router {
  const router = Router();
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const presignBuckets = new Map<string, Bucket>();
  // The space file operations (services/spaces/spaceFileOps.ts); this router is the HTTP layer over them.
  const ops = spaceFileOps({ store, objects: deps.objects, onFileChange: deps.onFileChange, uploadSecret: deps.uploadSecret });
  const { accessFor, checkDeclaredSize, charge, refuseIfChanged, failChanged, proofSecret } = ops;
  /** Whether this space's decisions/ paths are guarded (a project's Project files may supply PR decision logs). */
  const decisionGuard = (spaceId: string): Promise<boolean> => deps.projectFilesSpace?.(spaceId) ?? Promise.resolve(true);

  function callerOf(res: Response): SpaceCaller {
    return res.locals.spaceCaller as SpaceCaller;
  }

  /** The web UI and the CLI: the caller acts for themselves, on no other surface. */
  function ctxOf(res: Response): SpaceOpContext {
    return { caller: callerOf(res) };
  }

  router.use(asyncHandler(async (req, res, next) => {
    const caller = deps.caller(req, res);
    if (!caller) { res.status(401).json({ error: 'Unauthorized', code: 'auth_required' }); return; }
    res.locals.spaceCaller = caller;
    next();
  }));

  function objectsFor(res: Response): Promise<SpaceObjects> {
    return ops.objectsFor(callerOf(res));
  }

  function personOnly(caller: SpaceCaller): void {
    if (caller.kind === 'box') {
      fail(403, 'A box cannot manage spaces; run this from your laptop after `termag login`, or in the termag UI', 'box_credential');
    }
  }

  function throttle(caller: SpaceCaller, count = 1): void {
    const key = caller.kind === 'box' ? `box:${caller.instanceId}` : `user:${caller.userId}`;
    for (let i = 0; i < count; i++) {
      if (!takeToken(presignBuckets, key, PRESIGNS_PER_MINUTE, PRESIGNS_PER_MINUTE / 60, now())) {
        // The bucket refills PRESIGNS_PER_MINUTE / 60 a second. The tokens this attempt already took
        // stay spent, and a retry asks for the whole batch again, so the wait covers `count`, not just
        // the tokens still missing.
        const err = new SpaceOpError(429, 'Too many requests; slow down', 'rate_limited');
        err.retryAfterS = Math.max(1, Math.ceil(count / (PRESIGNS_PER_MINUTE / 60)));
        throw err;
      }
    }
  }

  /**
   * An upload's permanent refusals, answered before `load` where they can be
   * (services/spaces/quotaRefusalHold.ts): a declared size that is missing or
   * over 5 GiB needs no lookup at all, and a quota refusal this caller got for
   * this space a moment ago is answered again without the space's lookups. A
   * fresh quota refusal from `handle` is remembered for the next one.
   *
   * The token is taken here, before the held-quota answer, so a caller looping
   * on a refused upload is rate-limited even when every answer is served from
   * the hold: a hold that short-circuited ahead of `throttle` would let it
   * retry forever without ever emptying the per-caller bucket.
   */
  const quotaRefusals = deps.quotaRefusals ?? quotaRefusalHold(now);
  function refusingEarly(handle: (req: Request, res: Response) => Promise<void>) {
    return async (req: Request, res: Response): Promise<void> => {
      const caller = callerOf(res);
      throttle(caller);
      const size = declaredSize(bodyOf(req).size);
      const key = `${caller.kind === 'box' ? `box:${caller.instanceId}` : `user:${caller.userId}`}\0${String(req.params.space ?? '')}`;
      const held = quotaRefusals.check(key, size);
      if (held !== null) fail(413, held, 'quota_exceeded');
      try {
        await handle(req, res);
      } catch (err) {
        if (err instanceof SpaceOpError && err.code === 'quota_exceeded') quotaRefusals.remember(key, size, err.message);
        throw err;
      }
    };
  }

  function load(req: Request, res: Response, needed: SpaceRole): Promise<Loaded> {
    return ops.load(callerOf(res), String(req.params.space ?? ''), needed);
  }

  function event(res: Response, space: SpaceRecord, access: SpaceAccess | null, action: string, extra?: EventExtra) {
    return ops.event(ctxOf(res), space, access, action, extra);
  }

  /** A file's or a folder's page comments follow its move, or go with it (pageComments above). */
  async function commentsMoved(spaceId: string, from: string, to: string): Promise<void> {
    try { await deps.pageComments?.move(spaceId, from, to); } catch (err) { console.warn(`[COMMENTS] move ${from} -> ${to} failed: ${(err as Error).message}`); }
  }
  async function commentsRemoved(spaceId: string, target: CommentTarget): Promise<void> {
    try { await deps.pageComments?.removeFor(spaceId, target); } catch (err) { console.warn(`[COMMENTS] remove failed: ${(err as Error).message}`); }
  }

  // ---- spaces ----

  router.get('/', handler(async (_req, res) => {
    const caller = callerOf(res);
    if (caller.kind === 'user') {
      await store.claimInvites(caller.userId);
      const rows = await store.spacesOfUser(caller.userId);
      const spaces = await Promise.all(rows.map(async r => ({ ...spaceView(r.space, await accessFor(caller, r.space)), memberCount: r.memberCount })));
      res.json({ spaces });
      return;
    }
    const box = await store.box(caller.instanceId);
    if (!box) { res.json({ spaces: [] }); return; }
    const ancestors = await ancestorsOf(box, id => store.box(id));
    const granted = await store.spacesGrantedTo([box.id, ...ancestors.map(a => a.id)]);
    const seen = new Set<string>();
    const spaces = [];
    for (const { space } of granted) {
      if (seen.has(space.id)) continue;
      seen.add(space.id);
      const access = await accessFor(caller, space);
      if (access) spaces.push(spaceView(space, access));
    }
    spaces.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ spaces });
  }));

  router.post('/', handler(async (req, res) => {
    const caller = callerOf(res);
    personOnly(caller);
    const body = bodyOf(req);
    const name = validateSpaceName(body.name);
    const description = typeof body.description === 'string' && body.description.trim() ? body.description.trim().slice(0, 500) : null;
    const space = await store.createSpace({ name, description, userId: caller.userId });
    res.status(201).json({
      space: spaceView(space, { role: 'owner', memberRole: 'owner', readOnly: false }),
    });
  }));

  router.get('/:space', handler(async (req, res) => {
    const { space, access } = await load(req, res, 'viewer');
    res.json({ space: spaceView(space, access) });
  }));

  router.patch('/:space', handler(async (req, res) => {
    personOnly(callerOf(res));
    const { space, access } = await load(req, res, 'owner');
    const body = bodyOf(req);
    const patch: { name?: string; description?: string | null } = {};
    if (body.name !== undefined) patch.name = validateSpaceName(body.name);
    if (body.description !== undefined) {
      patch.description = typeof body.description === 'string' && body.description.trim() ? body.description.trim().slice(0, 500) : null;
    }
    const oldName = space.name;
    const updated = await store.updateSpace(space.id, patch);
    if (patch.name && patch.name !== oldName) await event(res, space, access, 'space.rename', { path: `${oldName} -> ${patch.name}` });
    res.json({ space: spaceView(updated, access) });
  }));

  router.delete('/:space', handler(async (req, res) => {
    personOnly(callerOf(res));
    const { space, access } = await load(req, res, 'owner');
    await store.markDeleted(space.id);
    await event(res, space, access, 'space.delete', { path: space.name });
    res.json({ ok: true });
  }));

  // ---- members ----

  /** A team project's Project files: its members are written by the project, never here (409 managed_by_project). */
  async function notManaged(space: { id: string }): Promise<void> {
    const project = await deps.managedByProject?.(space.id);
    if (project) fail(409, `Members are managed by the project ${project.name}: change them in its Project settings`, 'managed_by_project');
  }

  router.get('/:space/members', handler(async (req, res) => {
    const { space, access } = await load(req, res, 'viewer');
    const [members, invites, managedBy] = await Promise.all([
      store.members(space.id), canManage(access) ? store.invites(space.id) : [], deps.managedByProject?.(space.id) ?? null,
    ]);
    res.json({
      members: members.map(m => ({
        userId: m.userId, email: m.user.email, displayName: m.user.displayName, role: m.role, addedAt: m.createdAt.toISOString(),
      })),
      invites: invites.map(i => ({ id: i.id, email: i.email, role: i.role, addedAt: i.createdAt.toISOString() })),
      // A team project's Project files: its members are the project's, read-only here (the writes answer 409 managed_by_project).
      managedBy: managedBy ? { projectId: managedBy.projectId, name: managedBy.name } : null,
    });
  }));

  router.post('/:space/members', handler(async (req, res) => {
    const caller = callerOf(res);
    personOnly(caller);
    const { space, access } = await load(req, res, 'owner');
    await notManaged(space);
    const body = bodyOf(req);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) fail(400, 'An email address is required', 'invalid_email');
    if (!isSpaceRole(body.role)) fail(400, 'role must be owner, editor or viewer', 'invalid_role');
    const self = await store.userByEmail(email);
    if (self?.id === caller.userId) fail(400, 'You are already a member', 'self');
    if (self) {
      const roles = await store.memberRoles(space.id);
      if (wouldRemoveLastOwner(roles, self.id, body.role)) fail(400, 'A space needs at least one owner', 'last_owner');
    }
    const result = await store.addMember({ spaceId: space.id, email, role: body.role, addedById: caller.userId });
    await event(res, space, access, result.kind === 'member' ? 'member.add' : 'invite.add', { path: `${email} ${body.role}` });
    res.status(201).json(result.kind === 'member'
      ? { member: { userId: result.member.userId, email: result.member.user.email, displayName: result.member.user.displayName, role: result.member.role } }
      : { invite: { id: result.invite.id, email: result.invite.email, role: result.invite.role } });
  }));

  router.patch('/:space/members/:userId', handler(async (req, res) => {
    personOnly(callerOf(res));
    const { space, access } = await load(req, res, 'owner');
    await notManaged(space);
    const role = bodyOf(req).role;
    if (!isSpaceRole(role)) fail(400, 'role must be owner, editor or viewer', 'invalid_role');
    const roles = await store.memberRoles(space.id);
    const userId = String(req.params.userId);
    if (!roles.has(userId)) notFound();
    if (wouldRemoveLastOwner(roles, userId, role)) fail(400, 'A space needs at least one owner', 'last_owner');
    await store.setMemberRole(space.id, userId, role);
    await event(res, space, access, 'member.role', { path: `${userId} ${role}` });
    await deps.onMemberChanged?.(space.name, userId).catch(() => {});
    res.json({ ok: true });
  }));

  router.delete('/:space/members/:userId', handler(async (req, res) => {
    const caller = callerOf(res);
    personOnly(caller);
    const userId = String(req.params.userId);
    const leaving = userId === caller.userId;
    const { space, access } = await load(req, res, leaving ? 'viewer' : 'owner');
    await notManaged(space);
    const roles = await store.memberRoles(space.id);
    if (!roles.has(userId)) notFound();
    if (wouldRemoveLastOwner(roles, userId, null)) fail(400, 'A space needs at least one owner; make someone else an owner first', 'last_owner');
    const { removedBoxes } = await store.removeMember(space.id, userId);
    await event(res, space, access, leaving ? 'member.leave' : 'member.remove', { path: userId });
    await deps.onMemberChanged?.(space.name, userId).catch(() => {});
    res.json({ ok: true, removedBoxes });
  }));

  router.delete('/:space/invites/:inviteId', handler(async (req, res) => {
    personOnly(callerOf(res));
    const { space, access } = await load(req, res, 'owner');
    await notManaged(space);
    if (!await store.removeInvite(space.id, String(req.params.inviteId))) notFound();
    await event(res, space, access, 'invite.remove', { path: String(req.params.inviteId) });
    res.json({ ok: true });
  }));

  // ---- boxes ----

  router.get('/:space/boxes', handler(async (req, res) => {
    const caller = callerOf(res);
    const { space } = await load(req, res, 'viewer');
    const all = await store.grants(space.id);
    const grants = all.filter(g => g.box.status !== 'terminated');
    const candidates = caller.kind === 'user' ? await store.boxesOwnedBy(caller.userId) : [];
    const boxes = grants.map(g => ({
      id: g.box.id, name: g.box.name, kind: g.box.kind, status: g.box.status, ownerEmail: g.box.ownerEmail,
      mine: g.box.userId === caller.userId,
      children: childBoxesOf(g.box.id, candidates).map(c => ({ id: c.id, name: c.name, via: g.box.id })),
    }));
    // Boxes whose projects stay listed here though no live grant reaches them:
    // terminated ones (recorded, or whose grants the sweep hasn't recorded and
    // pruned yet), and live children of a terminated parent.
    const reached = new Set(boxes.flatMap(b => [b.id, ...b.children.map(c => c.id)]));
    const gone = all.filter(g => g.box.status === 'terminated').map(g => g.box.id);
    const listed = [...new Set([...gone, ...await store.listedBoxes(space.id)])]
      .filter(id => !reached.has(id)).sort().map(id => ({ id }));
    res.json({ boxes, listed });
  }));

  router.post('/:space/boxes', handler(async (req, res) => {
    const caller = callerOf(res);
    personOnly(caller);
    const { space, access } = await load(req, res, 'editor');
    if (!canAddBox(access)) fail(403, 'Adding a box needs editor', 'forbidden');
    const ref = bodyOf(req).box;
    if (typeof ref !== 'string' || !ref) fail(400, 'box (an id or name) is required', 'invalid_box');
    const mine = await store.boxesOwnedBy(caller.userId);
    const box = mine.find(b => b.id === ref) ?? mine.find(b => b.name === ref);
    if (!box) fail(404, `You have no box ${JSON.stringify(ref)}`, 'box_not_found');
    await store.addGrant(space.id, box.id, caller.userId);
    await event(res, space, access, 'box.add', { path: box.name });
    res.status(201).json({ box: { id: box.id, name: box.name } });
  }));

  router.delete('/:space/boxes/:instanceId', handler(async (req, res) => {
    const caller = callerOf(res);
    personOnly(caller);
    const { space, access } = await load(req, res, 'viewer');
    const box = await store.box(String(req.params.instanceId));
    if (!box) notFound();
    if (!canRemoveBox(access, caller.userId, box.userId)) fail(403, 'Only the box\'s owner or a space owner can remove it', 'forbidden');
    if (!await store.removeGrant(space.id, box.id)) notFound();
    await event(res, space, access, 'box.remove', { path: box.name });
    res.json({ ok: true });
  }));

  // ---- files ----

  router.get('/:space/tree', handler(async (req, res) => {
    const { space } = await load(req, res, 'viewer');
    const prefix = normalizePrefix(req.query.prefix);
    const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : null;
    const recursive = req.query.recursive === '1' || req.query.recursive === 'true';
    const objects = await objectsFor(res);
    const [listed, shared] = await Promise.all([
      objects.list(objectKey(space.id, prefix), { cursor, delimiter: !recursive }),
      store.sharedPaths(space.id),
    ]);
    res.json({
      prefix,
      dirs: listed.prefixes.map(k => pathOfKey(space.id, k)).filter((p): p is string => p !== null)
        .map(path => ({ name: baseName(path), path })),
      files: listed.files.flatMap(f => {
        const path = pathOfKey(space.id, f.key);
        return path === null || path.endsWith('/') ? [] : [{
          name: baseName(path), path, size: f.size, modifiedAt: f.modifiedAt, etag: f.etag, ...(shared.has(path) ? { shared: true } : {}),
        }];
      }),
      nextCursor: listed.nextCursor,
    });
  }));

  router.post('/:space/files/download', handler(async (req, res) => {
    const caller = callerOf(res);
    const { space, access } = await load(req, res, 'viewer');
    const body = bodyOf(req);
    const path = normalizeFilePath(body.path);
    throttle(caller);
    const objects = await objectsFor(res);
    const key = objectKey(space.id, path);
    const head = await objects.head(key);
    if (!head) fail(404, `No file ${path} in ${space.name}`, 'file_not_found');
    const view = body.view === true ? viewResponseHeaders(path) : null;
    const url = view
      ? await objects.presignGet(key, view, VIEW_TTL_S)
      : await objects.presignGet(key, downloadResponseHeaders(path, body.inline === true));
    await event(res, space, access, 'file.get', { path, bytes: head.size });
    res.json({
      ...url, size: head.size, contentType: head.contentType,
      // The version served, so a later write can say it read this one.
      ...(head.etag ? { etag: head.etag } : {}), ...(head.versionId ? { versionId: head.versionId } : {}),
      ...(body.view === true ? {
        view: view ? { contentType: view.contentType, render: view.render } : null,
        share: { ...shareView(await store.fileShare(space.id, path)), canShare: canShareFiles(access) },
      } : {}),
    });
  }));

  // Sharing one file read-only with anyone signed in to termag (services/spaces/sharedFiles.ts).
  // A box may share too; the row names its owner, the event the box.
  router.put('/:space/files/share', handler(async (req, res) => {
    const caller = callerOf(res);
    const { space, access } = await load(req, res, 'editor');
    if (!canShareFiles(access)) fail(403, `You can't share files in ${space.name}`, 'forbidden');
    if ((deps.sharingDisabled ?? sharingDisabled)()) fail(403, 'Sharing files is turned off on this termag', 'sharing_off');
    const path = normalizeFilePath(bodyOf(req).path);
    if (!await (await objectsFor(res)).head(objectKey(space.id, path))) fail(404, `No file ${path} in ${space.name}`, 'file_not_found');
    const before = await store.fileShare(space.id, path);
    const share = before ?? await store.addFileShare(space.id, path, caller.userId);
    if (!before) await event(res, space, access, 'file.share', { path });
    res.json(shareView(share));
  }));

  router.delete('/:space/files/share', handler(async (req, res) => {
    const { space, access } = await load(req, res, 'editor');
    if (!canShareFiles(access)) fail(403, `You can't change sharing in ${space.name}`, 'forbidden');
    const path = normalizeFilePath(req.query.path);
    if (await store.removeFileShares(space.id, { path }) > 0) await event(res, space, access, 'file.unshare', { path });
    res.json(shareView(null));
  }));

  router.post('/:space/files/link', handler(async (req, res) => {
    if (!deps.fileLink) notFound();
    const { space } = await load(req, res, 'viewer');
    const path = normalizeFilePath(bodyOf(req).path);
    const head = await (await objectsFor(res)).head(objectKey(space.id, path));
    if (!head) fail(404, `No file ${path} in ${space.name}`, 'file_not_found');
    res.json({ url: deps.fileLink(space.name, path), path, size: head.size });
  }));

  router.post('/:space/files/upload', handler(refusingEarly(async (req, res) => {
    const caller = callerOf(res);
    const { space, access } = await load(req, res, 'editor');
    // The rate-limit token was already taken in refusingEarly, ahead of the held-quota answer, so this
    // attempt is not charged twice (after the routes table).
    const body = bodyOf(req);
    const path = normalizeFilePath(body.path);
    refuseSharedDecisionWrite(access, path, await decisionGuard(space.id));
    const size = checkDeclaredSize(space, body.size);
    const contentType = uploadContentType(body.contentType);
    // The version the writer read: checked here, signed into the PUT, and checked again on the confirm.
    const condition = putConditionOf(body);
    // `termag space put`'s `chosen` (cli/src/space.ts resolveSpace): the space was named, or defaulted to Project files or the only one.
    const chosen = body.chosen === 'default' || body.chosen === 'explicit' ? body.chosen : null;
    const signed = () => { try { deps.onUploadSigned?.({ caller, spaceId: space.id, path, chosen }); } catch { /* telemetry never fails an upload */ } };
    const key = objectKey(space.id, path);
    const objects = await objectsFor(res);
    if (condition) await refuseIfChanged({ space, access }, path, condition, await objects.head(key));
    if (size <= SINGLE_PUT_MAX_BYTES) {
      await charge(space, size, PUT_TTL_S, { key });
      const proof = condition ? uploadProof(proofSecret(), { spaceId: space.id, path, caller: proofCaller(caller), condition }) : null;
      const put = await objects.presignPut(key, size, contentType, condition, proof);
      // A client may PUT and never call /uploaded, so the signing is the event that is always there.
      await event(res, space, access, 'file.put.signed', { path, bytes: size });
      // `conditional` tells the CLI this orchestrator signed the condition; an older one ignores it and writes blind.
      res.json({ kind: 'single', path, ...put, ...(condition ? { conditional: true } : {}) });
      signed();
      return;
    }
    const uploadId = await objects.createMultipart(key, contentType);
    // A multipart upload's condition goes again with its complete, where S3 assembles the object.
    res.json({ kind: 'multipart', path, uploadId, partBytes: PART_BYTES, partCount: Math.ceil(size / PART_BYTES), ...(condition ? { conditional: true } : {}) });
    signed();
  })));

  router.post('/:space/files/uploaded', handler(async (req, res) => {
    const loaded = await load(req, res, 'editor');
    throttle(callerOf(res));
    const body = bodyOf(req);
    const path = normalizeFilePath(body.path);
    refuseSharedDecisionWrite(loaded.access, path, await decisionGuard(loaded.space.id));
    const note = noteOf(body.note);
    // The verdict marker says "status-only rewrite, not authorship" (services/decisionsPath); a
    // client-set one would hide its own write from that check.
    if (path.startsWith('decisions/') && note?.startsWith(VERDICT_NOTE_PREFIX)) {
      fail(400, 'A note on a decisions file cannot start with the reserved verdict marker', 'reserved_note');
    }
    const condition = putConditionOf(body);
    const objects = await objectsFor(res);
    // `etag`: what the PUT answered, which finds this write among the versions.
    await ops.checkLanded(ctxOf(res), loaded, path, objects, condition, typeof body.etag === 'string' && body.etag.length <= 200 ? body.etag : null);
    const head = await ops.recordPut(ctxOf(res), loaded, path, objects, note);
    res.json({ ok: true, path, size: head.size, ...(head.etag ? { etag: head.etag } : {}), ...(head.versionId ? { versionId: head.versionId } : {}) });
  }));

  /**
   * The file's current version, for the file view's one-off checks:
   * once when it opens, and once each time
   * frames may have been missed (a reconnect, a resync). `ETag` is S3's, and
   * an `If-None-Match` that still matches is a 304 with no body. Nothing
   * polls it. No presign, so no rate limit.
   */
  router.get('/:space/files/head', handler(async (req, res) => {
    const { space } = await load(req, res, 'viewer');
    const path = normalizeFilePath(req.query.path);
    const head = await (await objectsFor(res)).head(objectKey(space.id, path));
    if (!head) fail(404, `No file ${path} in ${space.name}`, 'file_not_found');
    res.set('Cache-Control', 'no-store');
    if (head.etag) {
      res.set('ETag', head.etag);
      const sent = req.get('If-None-Match');
      if (sent && sent.split(',').map(t => t.trim()).includes(head.etag)) { res.status(304).end(); return; }
    }
    res.json({ path, size: head.size, modifiedAt: head.lastModified?.toISOString() ?? null, etag: head.etag ?? null });
  }));

  router.post('/:space/uploads/:uploadId/parts', handler(async (req, res) => {
    const caller = callerOf(res);
    const { space, access } = await load(req, res, 'editor');
    const body = bodyOf(req);
    const path = normalizeFilePath(body.path);
    refuseSharedDecisionWrite(access, path, await decisionGuard(space.id));
    const size = declaredSize(body.size);
    const partCount = Math.max(1, Math.ceil(size / PART_BYTES));
    const numbers = body.partNumbers;
    if (!Array.isArray(numbers) || numbers.length === 0 || numbers.length > MAX_PARTS_PER_BATCH
      || !numbers.every(n => Number.isInteger(n) && n >= 1 && n <= partCount)) {
      fail(400, `partNumbers must be 1-${MAX_PARTS_PER_BATCH} integers between 1 and ${partCount}`, 'invalid_parts');
    }
    throttle(caller, numbers.length);
    const sized = (numbers as number[]).map(n => ({ partNumber: n, size: Math.min(PART_BYTES, size - (n - 1) * PART_BYTES) }));
    const batch = sized.reduce((t, p) => t + p.size, 0);
    await charge(space, batch, PART_TTL_S, { key: objectKey(space.id, path), uploadId: String(req.params.uploadId), partNumbers: numbers as number[] });
    const parts = await (await objectsFor(res)).presignParts(objectKey(space.id, path), String(req.params.uploadId), sized);
    res.json({ parts });
  }));

  router.post('/:space/uploads/:uploadId/complete', handler(async (req, res) => {
    const loaded = await load(req, res, 'editor');
    const body = bodyOf(req);
    const path = normalizeFilePath(body.path);
    refuseSharedDecisionWrite(loaded.access, path, await decisionGuard(loaded.space.id));
    const parts = body.parts;
    if (!Array.isArray(parts) || parts.length === 0 || !parts.every(p =>
      p && typeof p === 'object' && Number.isInteger((p as { partNumber?: unknown }).partNumber)
      && typeof (p as { etag?: unknown }).etag === 'string')) {
      fail(400, 'parts must be [{partNumber, etag}]', 'invalid_parts');
    }
    const objects = await objectsFor(res);
    const condition = putConditionOf(body);
    const key = objectKey(loaded.space.id, path);
    if (condition) await refuseIfChanged(loaded, path, condition, await objects.head(key));
    let ours: string | null = null;
    try {
      ours = (await objects.completeMultipart(key, String(req.params.uploadId), parts as Array<{ partNumber: number; etag: string }>, condition)).etag;
    } catch (err) {
      if (condition && preconditionFailed(err)) await failChanged(loaded, path, condition, (await objects.head(key))?.etag ?? null);
      throw err;
    }
    await ops.checkLanded(ctxOf(res), loaded, path, objects, condition, ours, true);
    const head = await ops.recordPut(ctxOf(res), loaded, path, objects);
    res.json({ ok: true, path, size: head.size, ...(head.etag ? { etag: head.etag } : {}), ...(head.versionId ? { versionId: head.versionId } : {}) });
  }));

  router.delete('/:space/uploads/:uploadId', handler(async (req, res) => {
    const { space } = await load(req, res, 'editor');
    const path = normalizeFilePath(req.query.path);
    await (await objectsFor(res)).abortMultipart(objectKey(space.id, path), String(req.params.uploadId));
    res.json({ ok: true });
  }));

  async function keysUnder(objects: SpaceObjects, prefixKey: string, limit: number): Promise<{ keys: Array<{ key: string; size: number; etag: string | null }>; more: boolean }> {
    const keys: Array<{ key: string; size: number; etag: string | null }> = [];
    let cursor: string | null = null;
    do {
      const page = await objects.list(prefixKey, { cursor, delimiter: false });
      for (const f of page.files) keys.push({ key: f.key, size: f.size, etag: f.etag });
      cursor = page.nextCursor;
      if (keys.length > limit) return { keys, more: true };
    } while (cursor);
    return { keys, more: false };
  }

  router.post('/:space/files/move', handler(async (req, res) => {
    const { space, access } = await load(req, res, 'editor');
    const body = bodyOf(req);
    const isDir = typeof body.from === 'string' && body.from.endsWith('/');
    const from = isDir ? normalizePrefix(body.from) : normalizeFilePath(body.from);
    const to = isDir ? normalizePrefix(body.to) : normalizeFilePath(body.to);
    const guarded = await decisionGuard(space.id);
    refuseSharedDecisionWrite(access, from, guarded);
    refuseSharedDecisionWrite(access, to, guarded);
    if (from === to) fail(400, 'from and to are the same', 'same_path');
    if (isDir && to.startsWith(from)) fail(400, 'Cannot move a folder into itself', 'invalid_move');
    // A file's move can name the version it read (`ifMatch`) and that the destination must be new (`ifNoneMatch`); a folder's can't.
    const condition = putConditionOf({ ifMatch: body.ifMatch });
    const destNew = body.ifNoneMatch === '*';
    if (isDir && (condition || destNew)) fail(400, 'A folder move checks no versions; move its files one by one to check them', 'invalid_condition');
    const objects = await objectsFor(res);

    let sources: Array<{ key: string; size: number }>;
    if (isDir) {
      const found = await keysUnder(objects, objectKey(space.id, from), MAX_MOVE_OBJECTS);
      if (found.more) fail(413, `Moving a folder is limited to ${MAX_MOVE_OBJECTS} files`, 'move_too_large');
      sources = found.keys;
    } else {
      const head = await objects.head(objectKey(space.id, from));
      if (condition) await refuseIfChanged({ space, access }, from, condition, head);
      if (destNew) await refuseIfChanged({ space, access }, to, { ifNoneMatch: '*' }, await objects.head(objectKey(space.id, to)));
      sources = head ? [{ key: objectKey(space.id, from), size: head.size }] : [];
    }
    if (sources.length === 0) fail(404, `Nothing at ${from} in ${space.name}`, 'file_not_found');
    // A folder move rewrites every nested path (movedPath), so a shared editor is judged on each
    // source and destination, not just the folder names: a parent moved to the root would land a
    // nested file at decisions/, and one moved out would carry an existing decision log away
    // (Cursor Bugbot on #2631).
    if (isDir && guarded) {
      for (const s of sources) {
        const path = pathOfKey(space.id, s.key);
        if (path === null) continue;
        refuseSharedDecisionWrite(access, path, guarded);
        refuseSharedDecisionWrite(access, movedPath(from, to, path), guarded);
      }
    }
    if (sources.some(s => s.size > MAX_FILE_BYTES)) fail(413, 'Moving files over 5 GiB is not supported yet', 'move_too_large');
    const total = sources.reduce((n, s) => n + s.size, 0);
    await charge(space, total, MOVE_CHARGE_S, null);

    const moved: string[] = [];
    for (const s of sources) {
      const path = pathOfKey(space.id, s.key);
      if (path === null) continue;
      const dest = objectKey(space.id, movedPath(from, to, path));
      try {
        await objects.copy(s.key, dest, { sourceIfMatch: condition?.ifMatch ?? null });
      } catch (err) {
        if (condition && preconditionFailed(err)) await failChanged({ space, access }, from, condition, (await objects.head(s.key))?.etag ?? null);
        throw err;
      }
      moved.push(s.key);
    }
    const failed = await objects.deleteKeys(moved);
    // A share is of a path; the file at its new path starts private.
    await store.removeFileShares(space.id, isDir ? { prefix: from } : { path: from });
    // Comments are on what the file says, not where it sits: they go with it. Only when every copy landed.
    if (failed.length === 0) await commentsMoved(space.id, from, to);
    await event(res, space, access, 'file.mv', { path: `${from} -> ${to}`, bytes: total });
    res.json({ ok: failed.length === 0, moved: moved.length, failed: failed.map(k => pathOfKey(space.id, k)) });
  }));

  // POST /:space/files/move-to {path, toSpace, toPath?, ifMatch?, force?} → {ok, moved, to: {space, path}}
  // (Move to My files / Move to Project files), behind
  // project-files-enabled (404 project_files_disabled): one file into
  // another space, at the same path unless `toPath` says otherwise: a copy within the bucket, then the delete.
  // Editor on both (a space the caller has no role in is a 404, as everywhere); 409 `exists` when the target
  // has the path and `force` isn't set, checked again by S3 as it copies; 412 `changed` when `ifMatch` is
  // stale. Only the version that was copied is deleted: one written meanwhile stays, and the answer is 409
  // `changed_while_moving`; a delete S3 refuses answers `ok: false` with both copies there. Charged to the
  // target's quota, as an upload is. The old path's share link goes, as a move within a space drops it; a forced
  // replace of a shared file is refused (409 `destination_shared`).
  router.post('/:space/files/move-to', handler(async (req, res) => {
    const caller = callerOf(res);
    if (!await deps.moveToEnabled?.(caller)) fail(404, 'Moving files between spaces is not on for you', 'project_files_disabled');
    const { space, access } = await load(req, res, 'editor');
    const body = bodyOf(req);
    const path = normalizeFilePath(body.path);
    if (typeof body.toSpace !== 'string' || !body.toSpace) fail(400, 'toSpace (a space name) is required', 'invalid_space');
    const target = await ops.load(caller, body.toSpace, 'editor');
    if (target.space.id === space.id) fail(400, 'That is the same space; move it with files/move', 'same_space');
    const toPath = body.toPath === undefined || body.toPath === null ? path : normalizeFilePath(body.toPath);
    refuseSharedDecisionWrite(access, path, await decisionGuard(space.id));
    refuseSharedDecisionWrite(target.access, toPath, await decisionGuard(target.space.id));
    // A space's .termag/ is its agents' shared memory, which the CLI checks for secrets before a put: nothing
    // crosses into (or out of) another space's that way.
    if (path.startsWith('.termag/') || toPath.startsWith('.termag/')) fail(400, 'A space\'s memory (.termag/) isn\'t moved between spaces', 'memory_path');
    const condition = putConditionOf({ ifMatch: body.ifMatch });
    throttle(caller);
    const objects = await objectsFor(res);
    const fromKey = objectKey(space.id, path);
    const toKey = objectKey(target.space.id, toPath);
    const head = await objects.head(fromKey);
    if (!head) fail(404, `No file ${path} in ${space.name}`, 'file_not_found');
    if (condition) await refuseIfChanged({ space, access }, path, condition, head);
    const force = body.force === true;
    const exists = () => fail(409, `${target.space.name} already has ${toPath}`, 'exists', { space: target.space.name, path: toPath });
    if (!force && await objects.head(toKey)) exists();
    if (head.size > MAX_FILE_BYTES) fail(413, 'Moving files over 5 GiB is not supported yet', 'move_too_large');
    // A share is of a path and shows whatever is saved there, so a forced move onto a shared file would publish
    // the moved one: refused, with the share left as it is (no unshare-and-restore to race an unshare or a copy).
    // Every refusal comes before the charge, so a refused move never holds the target's quota.
    if (force && await store.fileShare(target.space.id, toPath)) {
      fail(409, `${target.space.name}:${toPath} is shared with everyone on termag; make it private before replacing it`, 'destination_shared', { space: target.space.name, path: toPath });
    }
    // Exactly the version checked above is what moves: the copy is of it, and the delete only of it.
    const moving = condition?.ifMatch ?? head.etag ?? null;
    // Who saved it, and when, before the move's own events: files.moved's savedBy and ageHours.
    const saved = await store.lastWrite(space.id, path);
    await charge(target.space, head.size, MOVE_CHARGE_S, null);
    try {
      // Without force, S3 refuses the copy if the destination appeared since the check (If-None-Match: *).
      await objects.copy(fromKey, toKey, { sourceIfMatch: moving, destNew: !force });
    } catch (err) {
      if (!preconditionFailed(err)) throw err;
      if (!force && await objects.head(toKey)) exists();
      await failChanged({ space, access }, path, condition ?? { ifMatch: moving ?? '' }, (await objects.head(fromKey))?.etag ?? null);
    }
    await event(res, target.space, target.access, 'file.put', { path: toPath, bytes: head.size, note: `moved from ${space.name}:${path}` });
    // The source goes only while it's still the version that was copied: a write that landed since stays.
    const removed = moving ? await objects.deleteIfMatch(fromKey, moving) : (await objects.deleteKeys([fromKey])).length === 0 ? 'deleted' : 'failed';
    const to = { space: target.space.name, path: toPath };
    if (removed === 'changed') {
      fail(409, `${path} changed while it moved: the version you moved is in ${target.space.name}:${toPath}, and the newer one stayed in ${space.name}`, 'changed_while_moving', { to });
    }
    if (removed === 'failed') {
      // Copied but not removed: both spaces hold it, and nothing says it left this one.
      res.json({ ok: false, moved: 0, to, failed: [path] });
      return;
    }
    await store.removeFileShares(space.id, { path });
    // Comments stay with this space's people: another space's members never see them.
    await commentsRemoved(space.id, { path });
    // It left one space and arrived in the other: a removal here, after the put there, for the history and the live views.
    await event(res, space, access, 'file.rm', { path, bytes: head.size, note: `moved to ${target.space.name}:${toPath}` });
    res.json({ ok: true, moved: 1, to });
    try {
      deps.onFileMoved?.({ caller, fromSpaceId: space.id, toSpaceId: target.space.id, saved: saved ? { byBox: !!saved.actorInstanceId, at: saved.at } : null });
    } catch { /* telemetry never fails a move */ }
  }));

  // POST /:space/files/copy-to {toSpace, dryRun?, after?} ("Earlier
  // files"), behind project-files-enabled (404 project_files_disabled): copies this space's files into
  // another at the same paths, so a project's earlier files can join its Project files. It never replaces a file
  // (one already at the path is skipped, `exists`, and S3 refuses one that appears meanwhile: If-None-Match) and
  // never changes this space, which may be a team's. A person only (403 box_credential); a viewer here and an editor
  // there (a space with no role is a 404, as everywhere). A space's .termag/ (its agents' memory) stays, as with
  // move-to. `dryRun` says what a copy would do, {files, bytes, existing, memory}, for its confirm (`existing` null
  // when the target is too big to list). A copy goes COPY_PAGE files a request, in path order: {copied, skipped:
  // [{path, reason}], total, done, after}; the caller sends `after` back until `done`, so a big copy shows progress,
  // and a re-run copies nothing twice. Each page checks its own paths in the target (a HEAD each), so the target
  // growing as it fills never stops a copy. Each page is charged to the target's quota, as an upload is, for the
  // files not already there, and copies exactly the version it listed and charged (S3 If-Match on the source): one
  // replaced meanwhile is skipped, `changed`, for the next run to take at its new size. Each copy is a file.put
  // there ("copied from <space>:<path>").
  router.post('/:space/files/copy-to', handler(async (req, res) => {
    const caller = callerOf(res);
    if (!await deps.moveToEnabled?.(caller)) fail(404, 'Copying files between spaces is not on for you', 'project_files_disabled');
    personOnly(caller);
    const { space } = await load(req, res, 'viewer');
    const body = bodyOf(req);
    if (typeof body.toSpace !== 'string' || !body.toSpace) fail(400, 'toSpace (a space name) is required', 'invalid_space');
    const target = await ops.load(caller, body.toSpace, 'editor');
    if (target.space.id === space.id) fail(400, 'That is the same space', 'same_space');
    if (body.after !== undefined && body.after !== null && (typeof body.after !== 'string' || body.after.length > 4096)) fail(400, 'after is a path', 'invalid_after');
    const after = typeof body.after === 'string' ? body.after : null;
    throttle(caller);
    const objects = await objectsFor(res);
    const found = await keysUnder(objects, spacePrefix(space.id), MAX_COPY_FILES);
    if (found.more) fail(413, `Copying is limited to spaces of ${MAX_COPY_FILES} files`, 'copy_too_large');
    const all = found.keys.flatMap(k => { const path = pathOfKey(space.id, k.key); return path ? [{ path, size: k.size, etag: k.etag }] : []; })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const memory = all.filter(f => f.path.startsWith('.termag/')).length;
    const files = all.filter(f => !f.path.startsWith('.termag/'));
    // A decisions file in Project files feeds the owner's ask (refuseSharedDecisionWrite), so a shared
    // editor's import skips one instead of refusing the page: the ordinary files around it still copy
    // (Devin review on #2631). The dry run counts the same way, so the preview and the copy agree.
    const decisionsGuarded = await decisionGuard(target.space.id) && !roleAtLeast(target.access.role, 'owner');
    const copyable = decisionsGuarded ? files.filter(f => !f.path.startsWith('decisions/')) : files;
    if (body.dryRun === true) {
      // How many are there already, from one listing of the target; past the cap, not known (the copy itself checks each).
      const inTarget = await keysUnder(objects, spacePrefix(target.space.id), MAX_COPY_FILES);
      const there = inTarget.more ? null : new Set(inTarget.keys.map(k => pathOfKey(target.space.id, k.key)));
      res.json({
        files: copyable.length, bytes: copyable.reduce((n, f) => n + f.size, 0),
        existing: there ? copyable.filter(f => there.has(f.path)).length : null, memory,
      });
      return;
    }
    const pending = after === null ? files : files.filter(f => f.path > after);
    const page = pending.slice(0, COPY_PAGE);
    // The page's own paths in the target, so its size never limits a copy that fills it.
    const there = new Set<string>();
    for (let i = 0; i < page.length; i += 25) {
      const heads = await Promise.all(page.slice(i, i + 25).map(f => objects.head(objectKey(target.space.id, f.path))));
      heads.forEach((h, j) => { if (h) there.add(page[i + j].path); });
    }
    const skipped: Array<{ path: string; reason: 'exists' | 'too_large' | 'gone' | 'changed' | 'decision' }> = [];
    const copying = page.filter(f => {
      if (there.has(f.path)) { skipped.push({ path: f.path, reason: 'exists' }); return false; }
      if (f.size > MAX_FILE_BYTES) { skipped.push({ path: f.path, reason: 'too_large' }); return false; }
      if (decisionsGuarded && f.path.startsWith('decisions/')) { skipped.push({ path: f.path, reason: 'decision' }); return false; }
      return true;
    });
    // Charged before any copy, for the files not already there; a page the target can't hold copies nothing.
    if (copying.length) await charge(target.space, copying.reduce((n, f) => n + f.size, 0), MOVE_CHARGE_S, null);
    let copied = 0;
    for (const f of copying) {
      const from = objectKey(space.id, f.path);
      const to = objectKey(target.space.id, f.path);
      try {
        // Exactly the version listed and charged (If-Match), and only onto a path still free (If-None-Match: *).
        await objects.copy(from, to, { sourceIfMatch: f.etag, destNew: true });
      } catch (err) {
        if (preconditionFailed(err)) {
          // Which condition failed: the path was written there meanwhile, or this file was replaced (or removed) here.
          if (await objects.head(to)) skipped.push({ path: f.path, reason: 'exists' });
          else skipped.push({ path: f.path, reason: await objects.head(from) ? 'changed' : 'gone' });
          continue;
        }
        // Removed from this space since the listing.
        if (!await objects.head(from)) { skipped.push({ path: f.path, reason: 'gone' }); continue; }
        throw err;
      }
      copied++;
      await event(res, target.space, target.access, 'file.put', { path: f.path, bytes: f.size, note: `copied from ${space.name}:${f.path}` });
    }
    const last = page.length ? page[page.length - 1].path : after;
    res.json({ copied, skipped, total: files.length, done: pending.length <= COPY_PAGE, after: last });
  }));

  // POST /:space/sessions/move-to {toSpace, userProject, dryRun?} (
  // "Earlier files"): a project's sessions in this space move to its Project files, with this space's memory, the
  // option on Copy into Project files and Use as Project files. Behind project-files-enabled (404
  // project_files_disabled), on the browser's mount only (no `sessionMoves`, a 404), for a person (403
  // box_credential) who owns this space and owns, or for the project's own Project files edits, the target (`owner`
  // as Use as Project files asks; a team project's editors are its files' editors). It moves only the caller's own
  // sessions whose checkout is `userProject`'s, never another project's or another person's, and never an
  // automation's runs (services/projectSessionMove.ts); and only into that project's live Project files (409
  // not_project_files), so it can't put sessions in any other space. `dryRun` counts for the confirm: {sessions,
  // stay: {otherProjects, automationRuns, otherPeople}, memory: {files, copy, keptBoth, same, notLoaded}}; a dry run may name
  // the space Use as Project files is about to make the project's files.
  //
  // Memory is what a session loads, prompt.md and memory/<name>.md (isLoadedMemoryPath), copied within the bucket
  // before the sessions move. It never replaces a file there: one at a free path is copied to it; one whose path
  // the target has (or this run already gave another), with other contents, goes beside it as
  // `<name>-from-<space>.md`, `-2` and up when that's taken too (a prompt.md as memory/prompt-from-<space>.md, which
  // loads only up to a memory's 8 KiB: `notLoaded` counts one over it), so both load. One already there is left:
  // the same ETag at its path, or by the server's own memory.copy records (never a client's note), a copy an
  // earlier move made of this very version that still sits there unchanged, or a file this space got from the
  // target whose original is still there unchanged. A copy deleted or changed there since isn't "there", so a
  // re-run brings it back (to a free path) or keeps both. Each copy is exactly the version listed (If-Match) onto
  // a path still free (If-None-Match), charged first, recorded as a file.put for people and a memory.copy for the
  // next move. This space is never changed. So a re-run copies and moves nothing twice. The copies and the move are
  // two steps on purpose: a move that fails after its copies leaves memory in Project files and the sessions where
  // they were, and a re-run finishes it (memory.copy knows the copies); never roll the copies back. `pushedOut` counts
  // the target's own memories its loader would stop loading once the copies land (it keeps the newest 200, within 300
  // files and 2 MB), and a dry run lists `skipped` too: what a run would leave out (too large, no free name). → {moved, memory: {copied, keptBoth, same, notLoaded, skipped}}.
  router.post('/:space/sessions/move-to', handler(async (req, res) => {
    const caller = callerOf(res);
    if (!deps.sessionMoves || !await deps.moveToEnabled?.(caller)) fail(404, 'Moving sessions between spaces is not on for you', 'project_files_disabled');
    const moves = deps.sessionMoves;
    personOnly(caller);
    const { space, access } = await load(req, res, 'owner');
    const body = bodyOf(req);
    if (typeof body.toSpace !== 'string' || !body.toSpace) fail(400, 'toSpace (a space name) is required', 'invalid_space');
    if (typeof body.userProject !== 'string' || !body.userProject) fail(400, 'userProject (a project id) is required', 'invalid_project');
    const project = await moves.project(caller.userId, body.userProject);
    if (!project) fail(404, 'No such project', 'user_project_not_found');
    // Its own live Project files take an editor of them: a team project's editors are its files' editors
    // (projectMembers.ts writeMembersToSpace), and the project's editor check is moves.project's. Any other space (a
    // dry run for one Use as Project files is about to swap in) is still an owner's.
    const target = await ops.load(caller, body.toSpace, 'editor');
    if (target.space.id !== project.filesSpaceId && !roleAtLeast(target.access.role, 'owner')) {
      fail(403, `You are a ${target.access.role} of ${target.space.name}; this needs owner`, 'forbidden');
    }
    if (target.space.id === space.id) fail(400, 'That is the same space', 'same_space');
    const dryRun = body.dryRun === true;
    if (!dryRun && project.filesSpaceId !== target.space.id) fail(409, `${target.space.name} isn't ${project.name}'s Project files`, 'not_project_files');
    throttle(caller);
    const objects = await objectsFor(res);
    // Only what can load: prompt.md and memory/'s own files, one level down (a listing with the delimiter, so a folder
    // of anything under memory/ never counts). The source is capped; the target only lists (Devin, #2047).
    const memoryIn = async (spaceId: string, cap: number | null) => {
      const files: Array<{ path: string; size: number; etag: string | null; modifiedAt: string | null }> = [];
      let cursor: string | null = null;
      do {
        const page = await objects.list(objectKey(spaceId, MEMORY_FILES_ROOT), { cursor, delimiter: true });
        for (const f of page.files) {
          const path = pathOfKey(spaceId, f.key);
          if (path && isLoadedMemoryPath(path)) files.push({ path, size: f.size, etag: f.etag, modifiedAt: f.modifiedAt });
        }
        if (cap !== null && files.length > cap) fail(413, `Copying memory is limited to ${cap} files`, 'memory_too_large');
        cursor = page.nextCursor;
      } while (cursor);
      const prompt = await objects.head(objectKey(spaceId, MEMORY_PROMPT));
      if (prompt) files.push({ path: MEMORY_PROMPT, size: prompt.size, etag: prompt.etag ?? null, modifiedAt: prompt.lastModified ? prompt.lastModified.toISOString() : null });
      return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    };
    const source = await memoryIn(space.id, MAX_MOVE_OBJECTS);
    const there = new Map((await memoryIn(target.space.id, null)).map(f => [f.path, f]));
    // The server's records of earlier copies (memory.copy, kept as memory history is): into the target from here, and
    // into here from the target. Each counts only while the copy it made is still there, unchanged.
    const copiesOf = async (spaceId: string) => (await store.eventsOfAction(spaceId, MEMORY_COPY_ACTION)).flatMap(e => { const c = parseMemoryCopy(e.path, e.note); return c ? [c] : []; });
    const intoTarget = (await copiesOf(target.space.id)).filter(c => c.fromSpaceId === space.id && there.get(c.path)?.etag === c.etag);
    const fromTarget = (await copiesOf(space.id)).filter(c => c.fromSpaceId === target.space.id && there.get(c.fromPath)?.etag === c.fromEtag);
    const alreadyThere = (f: { path: string; etag: string | null }) => !!f.etag && (
      intoTarget.some(c => c.fromPath === f.path && c.fromEtag === f.etag)
      || fromTarget.some(c => c.path === f.path && c.etag === f.etag));
    type Step = { path: string; size: number; etag: string | null; to: string; keptBoth: boolean };
    const steps: Step[] = [];
    const skipped: Array<{ path: string; reason: 'exists' | 'too_large' | 'gone' | 'changed' }> = [];
    // Every destination the target has or this run takes: two of this space's memories never land on one path.
    const taken = new Set(there.keys());
    let same = 0;
    for (const f of source) {
      if (alreadyThere(f)) { same++; continue; }
      if (!taken.has(f.path)) { taken.add(f.path); steps.push({ ...f, to: f.path, keptBoth: false }); continue; }
      const have = there.get(f.path);
      if (have?.etag && have.etag === f.etag) { same++; continue; }
      let beside: string | null = null;
      for (let n = 1; n <= 50 && !beside; n++) { const p = keptBothPath(f.path, space.name, n); if (!taken.has(p)) beside = p; }
      if (!beside) { skipped.push({ path: f.path, reason: 'exists' }); continue; }
      taken.add(beside);
      steps.push({ ...f, to: beside, keptBoth: true });
    }
    // What a run copies, so a dry run counts exactly that (Devin, #2047).
    const copying = steps.filter(s => {
      if (s.size > MAX_FILE_BYTES) { skipped.push({ path: s.path, reason: 'too_large' }); return false; }
      return true;
    });
    // A prompt kept beside the target's own becomes a memory, which loads only up to a memory's size.
    const notLoaded = copying.filter(s => s.keptBoth && s.path === MEMORY_PROMPT && s.size > MEMORY_LOAD_BYTES).length;
    const pushedOut = memoriesPushedOut([...there.values()], copying.map(s => ({ path: s.to, size: s.size })), new Date(now()).toISOString());
    if (dryRun) {
      const count = await moves.count(caller.userId, project.id, space.id);
      res.json({ ...count, memory: { files: source.length, copy: copying.filter(s => !s.keptBoth).length, keptBoth: copying.filter(s => s.keptBoth).length, same, notLoaded, pushedOut, skipped } });
      return;
    }
    if (copying.length) await charge(target.space, copying.reduce((n, s) => n + s.size, 0), MOVE_CHARGE_S, null);
    let copied = 0;
    let keptBoth = 0;
    for (const s of copying) {
      const from = objectKey(space.id, s.path);
      const to = objectKey(target.space.id, s.to);
      let made: string | null = null;
      try {
        // The version this copy made, from the copy itself: a read after it could see a write that landed since (Devin, #2047).
        made = (await objects.copy(from, to, { sourceIfMatch: s.etag, destNew: true }))?.etag ?? null;
      } catch (err) {
        if (preconditionFailed(err)) {
          if (await objects.head(to)) skipped.push({ path: s.path, reason: 'exists' });
          else skipped.push({ path: s.path, reason: await objects.head(from) ? 'changed' : 'gone' });
          continue;
        }
        if (!await objects.head(from)) { skipped.push({ path: s.path, reason: 'gone' }); continue; }
        throw err;
      }
      if (s.keptBoth) keptBoth++; else copied++;
      await event(res, target.space, target.access, 'file.put', { path: s.to, bytes: s.size, note: memoryCopiedNote(space.name, s.path) });
      if (s.etag && made) {
        await event(res, target.space, target.access, MEMORY_COPY_ACTION, { path: s.to, note: memoryCopyNote({ fromSpaceId: space.id, fromPath: s.path, fromEtag: s.etag, etag: made }) });
      }
    }
    // Still this project's Project files, read again just before the move (another Use as may have landed since the
    // check above); the move's own write checks it once more (Devin, #2047).
    if ((await moves.project(caller.userId, project.id))?.filesSpaceId !== target.space.id) {
      fail(409, `${target.space.name} isn't ${project.name}'s Project files any more`, 'not_project_files');
    }
    const moved = await moves.move(caller.userId, project.id, space.id, target.space.id);
    if (moved > 0) {
      const note = `${moved} ${moved === 1 ? 'session' : 'sessions'} of ${project.name}`.slice(0, 200);
      await event(res, space, access, 'session.move', { path: `${space.name} -> ${target.space.name}`, note });
      await event(res, target.space, target.access, 'session.move', { path: `${space.name} -> ${target.space.name}`, note });
    }
    res.json({ moved, memory: { copied, keptBoth, same, notLoaded, pushedOut, skipped } });
  }));

  router.delete('/:space/files', handler(async (req, res) => {
    const { space, access } = await load(req, res, 'editor');
    const recursive = req.query.recursive === '1' || req.query.recursive === 'true';
    const note = noteOf(req.query.note);
    // A file's delete can name the version it read; checked by HEAD just before (a recursive one checks none).
    const condition = putConditionOf({ ifMatch: req.query.ifMatch });
    if (recursive && condition) fail(400, 'A folder delete checks no versions', 'invalid_condition');
    const objects = await objectsFor(res);
    let keys: string[];
    let label: string;
    if (recursive) {
      const prefix = normalizePrefix(req.query.path);
      if (!prefix) fail(400, 'Deleting the whole space is DELETE /spaces/:space', 'invalid_path');
      keys = (await keysUnder(objects, objectKey(space.id, prefix), Number.POSITIVE_INFINITY)).keys.map(k => k.key);
      label = prefix;
    } else {
      const path = normalizeFilePath(req.query.path);
      const head = await objects.head(objectKey(space.id, path));
      if (!head) fail(404, `No file ${path} in ${space.name}`, 'file_not_found');
      if (condition) await refuseIfChanged({ space, access }, path, condition, head);
      keys = [objectKey(space.id, path)];
      label = path;
    }
    refuseSharedDecisionWrite(access, label, await decisionGuard(space.id));
    const failed = keys.length ? await objects.deleteKeys(keys) : [];
    await store.removeFileShares(space.id, recursive ? { prefix: label } : { path: label });
    if (failed.length === 0) await commentsRemoved(space.id, recursive ? { prefix: label } : { path: label });
    await event(res, space, access, 'file.rm', { path: label, note });
    res.json({ ok: failed.length === 0, deleted: keys.length - failed.length, failed: failed.map(k => pathOfKey(space.id, k)) });
  }));

  // ---- space memory ----

  /** The names behind events: members by user id, boxes by id (looked up once each). */
  async function memoryActors(space: SpaceRecord, events: SpaceEventRecord[]) {
    const members = new Map((await store.members(space.id)).map(m => [m.userId, m.user]));
    const boxIds = [...new Set(events.flatMap(e => (e.actorInstanceId ? [e.actorInstanceId] : [])))];
    const boxes = new Map(await Promise.all(boxIds.map(async id => [id, (await store.box(id))?.name ?? null] as const)));
    return (e: SpaceEventRecord): MemoryActor => {
      const user = members.get(e.actorUserId);
      return { userId: e.actorUserId, email: user?.email ?? null, name: user?.displayName ?? null, box: e.actorInstanceId ? boxes.get(e.actorInstanceId) ?? null : null };
    };
  }

  // What the box's sync needs beside the files: the caller's role, and the last writer of each memory file.
  router.get('/:space/memory', handler(async (req, res) => {
    const { space, access } = await load(req, res, 'viewer');
    // The whole history: .termag/ events are never pruned.
    const since = new Date(0);
    const events = await store.memoryEvents(space.id, { since, limit: MEMORY_LOG_MAX * 4 });
    const writers = lastWriters(events, await memoryActors(space, events));
    if (deps.onMemoryServed) {
      try {
        deps.onMemoryServed({ spaceId: space.id, caller: callerOf(res), versions: Object.entries(writers).map(([path, w]) => ({ path, versionId: w.versionId })) });
      } catch (err) {
        console.warn(`[SPACES] ${space.name}: memory-served hook: ${(err as Error).message}`);
      }
    }
    res.json({
      space: space.name, role: access.role, readOnly: access.readOnly,
      writable: roleAtLeast(access.role, 'editor') && !access.readOnly,
      me: callerOf(res).userId, writers,
    });
  }));

  // `termag space memory log`: every member may read the history of the memory their agents load.
  router.get('/:space/memory/log', handler(async (req, res) => {
    const { space } = await load(req, res, 'viewer');
    const since = sinceOf(req.query.since, now()) ?? new Date(now() - 7 * 24 * 60 * 60 * 1000);
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), MEMORY_LOG_MAX);
    const events = await store.memoryEvents(space.id, { since, limit: limit * 2 });
    res.json({ space: space.name, since: since.toISOString(), entries: logEntries(events, await memoryActors(space, events)).slice(0, limit) });
  }));

  // ---- audit ----

  router.get('/:space/events', handler(async (req, res) => {
    const { space } = await load(req, res, 'owner');
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const before = typeof req.query.before === 'string' && !Number.isNaN(Date.parse(req.query.before)) ? new Date(req.query.before) : null;
    const events = await store.events(space.id, { limit, before });
    res.json({
      events: events.map(e => ({
        id: e.id, at: e.at.toISOString(), action: e.action, path: e.path ?? null,
        bytes: e.bytes === null || e.bytes === undefined ? null : Number(e.bytes),
        actorUserId: e.actorUserId, actorInstanceId: e.actorInstanceId ?? null, via: e.via ?? null,
        // Spaces in Slack: 'slack' and the member the runner acted for; null on every other event.
        surface: e.surface ?? null, onBehalfOfUserId: e.onBehalfOfUserId ?? null,
        ...(e.versionId ? { versionId: e.versionId } : {}), ...(e.note ? { note: e.note } : {}),
      })),
    });
  }));

  router.use(handler(async () => notFound()));

  return router;
}
