/**
 * Page comments, mounted beside the spaces
 * router on both its mounts, so `:space` and the caller are the same:
 *
 *   /termag/api/spaces/:space/comments          browser, a person
 *   /termag/api/cli/v1/spaces/:space/comments   CLI: a device login as its person, a box token as its box
 *
 * Behind `page-comments-enabled`, read for the person behind the caller (a
 * box's owner): off, every route here is a 404 `comments_disabled`. Access is
 * the space's: anyone who can read it, a viewer included, may comment, reply,
 * resolve and reopen. That is the viewer role's only write, and it reaches
 * nothing but these rows. A read-only space (no owner left) takes no comments.
 * Removing is a person's own comment, or anyone's for an editor or owner.
 *
 * Every write is a SpaceEvent (`comment.add`, `comment.reply`,
 * `comment.resolve`, `comment.reopen`, `comment.rm`, `comment.send`,
 * `comment.unsend`), so the space's Activity tab and its audit log have them,
 * and goes out live (pageCommentFeed.ts).
 *
 * Sending threads to an agent
 * is a person's, in the browser, as an editor or owner (who has the file's
 * composer), to one of their own agent sessions, behind
 * `page-comments-send-enabled` as well. Only the browser's mount passes `send`;
 * without it, and with the flag off, those routes are a 404
 * `comments_send_disabled`.
 */
import { randomUUID } from 'crypto';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler } from '../middleware/errors';
import { takeToken, type Bucket } from '../middleware/rateLimit';
import {
  CommentInputError, parseAnchor, parseBody, parseSessionName, parseThreadIds, REPLIES_MAX, THREADS_MAX, threadViews,
  type Names, type PageCommentRecord,
} from '../services/pageComments/pageComments';
import type { CommentChange } from '../services/pageComments/pageCommentFeed';
import { MD_KINDS, batchMessage, type MdKind } from '../services/pageComments/sendMessage';
import { ThreadGoneError, type PageCommentStore } from '../services/pageComments/pageCommentStore';
import { roleAtLeast, type SpaceAccess, type SpaceCaller } from '../services/spaces/spaceAccess';
import { SpacesUnavailableError } from '../services/spaces/spaceConfig';
import { SpaceOpError, fail, spaceFileOps, type Loaded } from '../services/spaces/spaceFileOps';
import type { PresignerIdentity, SpaceObjects } from '../services/spaces/spaceObjects';
import { SpacePathError, normalizeFilePath, objectKey, viewResponseHeaders } from '../services/spaces/spacePaths';
import type { SpaceRecord, SpaceStore } from '../services/spaces/spaceStore';

/** Comment writes a caller may make a minute (a burst of this many, refilled at one a second). */
export const COMMENT_WRITES_PER_MINUTE = 60;

export interface PageCommentsRouterDeps {
  store: SpaceStore;
  comments: PageCommentStore;
  /** The S3 side, only to check that a commented file exists (a HEAD). */
  objects: (identity: PresignerIdentity) => Promise<SpaceObjects>;
  /** Who is calling, from whatever the mount authenticated; null is a 401. */
  caller: (req: Request, res: Response) => SpaceCaller | null;
  /** page-comments-enabled for the caller's person. */
  enabled: (caller: SpaceCaller) => Promise<boolean>;
  /** A comment was written; called after its event is recorded, never awaited. */
  onChange?: (change: CommentChange) => void;
  /**
   * A new thread or a reply was stored and recorded: its inbox rows. Called after
   * onChange, never awaited; it never fails the write.
   */
  onCommentWrite?: (comment: PageCommentRecord) => void;
  /** Sending threads to an agent session: the browser's mount only. */
  send?: {
    /** page-comments-send-enabled for the person. */
    enabled: (caller: SpaceCaller) => Promise<boolean>;
    /** Whether the person may message that session (their own, or one shared with them): the chat send's own check. */
    canMessage: (userId: string, projectId: string, workstream: string) => Promise<boolean>;
    /** The box whose agent last wrote the file (its newest file.put by a box token), or null: the composer's default. */
    writerBox?: (spaceId: string, path: string) => Promise<string | null>;
  };
  now?: () => number;
}

function handler(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return asyncHandler(async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof SpaceOpError) { res.status(err.status).json({ error: err.message, code: err.code, ...err.extra }); return; }
      if (err instanceof SpacePathError) { res.status(400).json({ error: err.message, code: err.code }); return; }
      if (err instanceof CommentInputError) { res.status(400).json({ error: err.message, code: err.code }); return; }
      if (err instanceof ThreadGoneError) { res.status(404).json({ error: err.message, code: 'comment_not_found' }); return; }
      if (err instanceof SpacesUnavailableError) { res.status(503).json({ error: 'Spaces storage is unavailable right now', code: err.code }); return; }
      throw err;
    }
  });
}

/** The headings a send names, by thread id: page text, one line, at most 200 characters; anything else dropped. */
function headingsOf(v: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [id, h] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
    if (typeof h === 'string' && h.trim() && h.length <= 200) out.set(id, h);
  }
  return out;
}

/** The source lines a send names for a Markdown file's threads, by thread id: `first-last` from 1; anything else dropped. */
function linesOf(v: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [id, l] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
    const m = typeof l === 'string' ? /^([1-9][0-9]{0,6})-([1-9][0-9]{0,6})$/.exec(l) : null;
    if (m && Number(m[1]) <= Number(m[2])) out.set(id, l as string);
  }
  return out;
}

/** The kind a send names for a Markdown file's threads, by thread id, as the sender's file view drew it: one of MD_KINDS. */
function kindsOf(v: unknown): Map<string, MdKind> {
  const out = new Map<string, MdKind>();
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [id, k] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
    if (typeof k === 'string' && (MD_KINDS as readonly string[]).includes(k)) out.set(id, k as MdKind);
  }
  return out;
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
}

export function pageCommentsRouter(deps: PageCommentsRouterDeps): Router {
  const router = Router();
  const { store, comments } = deps;
  const now = deps.now ?? Date.now;
  const ops = spaceFileOps({ store, objects: deps.objects });
  const writeBuckets = new Map<string, Bucket>();

  function callerOf(res: Response): SpaceCaller {
    return res.locals.pageCommentCaller as SpaceCaller;
  }

  // Only this router's own paths: the spaces router mounted after it answers the rest.
  router.use('/:space/comments', asyncHandler(async (req, res, next) => {
    const caller = deps.caller(req, res);
    if (!caller) { res.status(401).json({ error: 'Unauthorized', code: 'auth_required' }); return; }
    if (!await deps.enabled(caller)) { res.status(404).json({ error: 'Page comments are not on for you', code: 'comments_disabled' }); return; }
    res.locals.pageCommentCaller = caller;
    next();
  }));

  function load(req: Request, res: Response): Promise<Loaded> {
    return ops.load(callerOf(res), String(req.params.space ?? ''), 'viewer');
  }

  /** A write: refused in a read-only space, and past the caller's rate. */
  function writable(res: Response, { space, access }: Loaded): void {
    if (access.readOnly) fail(403, `${space.name} is read-only: it has no owner`, 'read_only');
    const caller = callerOf(res);
    const key = caller.kind === 'box' ? `box:${caller.instanceId}` : `user:${caller.userId}`;
    if (!takeToken(writeBuckets, key, COMMENT_WRITES_PER_MINUTE, COMMENT_WRITES_PER_MINUTE / 60, now())) {
      fail(429, 'Too many comments; slow down', 'rate_limited');
    }
  }

  function moderator(access: SpaceAccess): boolean {
    return roleAtLeast(access.role, 'editor');
  }

  /** Whether the caller may send this space's threads to an agent: a person, an editor or owner, the flag on for them. */
  async function maySend(res: Response, access: SpaceAccess): Promise<boolean> {
    const caller = callerOf(res);
    if (!deps.send || caller.kind !== 'user' || access.readOnly || !roleAtLeast(access.role, 'editor')) return false;
    return deps.send.enabled(caller).catch(() => false);
  }

  /** The send routes' gate: off (or a mount without send), a 404; a box, or a viewer, a 403. */
  async function sender(res: Response, loaded: Loaded): Promise<void> {
    const caller = callerOf(res);
    if (!deps.send || !await deps.send.enabled(caller).catch(() => false)) fail(404, 'Sending comments to an agent is not on for you', 'comments_send_disabled');
    if (caller.kind !== 'user') fail(403, 'Only a person sends comments to an agent', 'people_only');
    if (!roleAtLeast(loaded.access.role, 'editor')) fail(403, `Only an editor or owner of ${loaded.space.name} sends its comments to an agent`, 'forbidden');
  }

  /** Who is looking, for each comment's canRemove: nobody removes anything in a read-only space. A box is never the sender. */
  function viewerOf(res: Response, access: SpaceAccess) {
    const caller = callerOf(res);
    return { userId: caller.userId, moderator: moderator(access), canWrite: !access.readOnly, person: caller.kind === 'user' };
  }

  async function namesFor(space: SpaceRecord, rows: PageCommentRecord[]): Promise<Names> {
    const people = new Map((await store.members(space.id)).map(m => [m.userId, m.user.displayName || m.user.email]));
    const missing = [...new Set(rows.flatMap(r => [r.authorUserId, r.resolvedById, r.sentById].filter((id): id is string => !!id)))].filter(id => !people.has(id));
    for (const id of missing) {
      const u = await store.ldUser(id);
      people.set(id, u?.displayName || u?.googleEmail || 'A former member');
    }
    const boxIds = [...new Set(rows.flatMap(r => [r.actorInstanceId, r.resolvedByInstanceId].filter((id): id is string => !!id)))];
    const boxes = new Map(await Promise.all(boxIds.map(async id => [id, (await store.box(id))?.name ?? null] as const)));
    return { person: id => people.get(id) ?? 'A former member', box: id => boxes.get(id) ?? null };
  }

  async function threadOf(space: SpaceRecord, access: SpaceAccess, res: Response, threadId: string) {
    // By the thread, not its path: a move between the write and this read would leave a path read empty.
    const rows = (await comments.threadRows(threadId)).filter(r => r.spaceId === space.id);
    const [view] = threadViews(rows, await namesFor(space, rows), viewerOf(res, access));
    if (!view) fail(404, 'No such comment', 'comment_not_found');
    return view;
  }

  /** The comment `id` in this space, or a 404 (one in another space is as missing as one that never was). */
  async function commentIn(space: SpaceRecord, id: string): Promise<PageCommentRecord> {
    const c = await comments.get(id);
    if (!c || c.spaceId !== space.id) fail(404, 'No such comment', 'comment_not_found');
    return c;
  }

  async function record(res: Response, loaded: Loaded, action: string, c: Pick<PageCommentRecord, 'path'>, thread: string) {
    await ops.event({ caller: callerOf(res) }, loaded.space, loaded.access, action, { path: c.path, note: `thread ${thread}` });
    deps.onChange?.({ spaceId: loaded.space.id, path: c.path, kind: action.slice('comment.'.length) as CommentChange['kind'], thread });
  }

  // GET /:space/comments?path= → { threads, canModerate }: every thread on the file, replies included.
  router.get('/:space/comments', handler(async (req, res) => {
    const { space, access } = await load(req, res);
    const path = normalizeFilePath(req.query.path);
    const rows = await comments.forPath(space.id, path);
    const canSend = await maySend(res, access);
    res.json({
      threads: threadViews(rows, await namesFor(space, rows), viewerOf(res, access)),
      canComment: !access.readOnly,
      canModerate: moderator(access),
      canSend,
      // Only to someone who may send: where a batch goes by default (the session that wrote the page, if it's still there).
      ...(canSend ? { writerBox: await deps.send?.writerBox?.(space.id, path).catch(() => null) ?? null } : {}),
    });
  }));

  // POST /:space/comments { path, anchor, body } → 201 { thread }: a new thread on a file that exists.
  router.post('/:space/comments', handler(async (req, res) => {
    const loaded = await load(req, res);
    writable(res, loaded);
    const { space } = loaded;
    const b = bodyOf(req);
    const path = normalizeFilePath(b.path);
    const anchor = parseAnchor(b.anchor);
    const body = parseBody(b.body);
    const objects = await ops.objectsFor(callerOf(res));
    const exists = async () => !!await objects.head(objectKey(space.id, path));
    if (!await exists()) fail(404, `No file ${path} in ${space.name}`, 'file_not_found');
    if (await comments.threadCount(space.id, path) >= THREADS_MAX) fail(409, `${path} has ${THREADS_MAX} threads, the most a page takes`, 'page_full');
    const caller = callerOf(res);
    const c = await comments.create({
      spaceId: space.id, path, threadId: null, anchor, body,
      authorUserId: caller.userId, actorInstanceId: caller.kind === 'box' ? caller.instanceId : null,
    });
    // A delete or a move of the file may have finished since the check, cleaning up the comments it found then:
    // it removes the S3 object before its comments, so a second look sees it, and the thread doesn't stay behind.
    // A second look that fails (S3 unreachable) can't tell, and the thread is already stored: it stays, as written.
    // A thread a move took with it (its path changed) stays too: it followed the file.
    let gone = false;
    try { gone = !await exists(); } catch { gone = false; }
    // The file is gone from the path: drop the thread only if it is still there, in one statement, so a move that
    // took it along (its path changed) keeps it. Otherwise a delete took it already, or a move did: the row says which.
    if (gone && await comments.removeIfAt(c.id, path)) fail(404, `${path} was moved or deleted from ${space.name}`, 'file_not_found');
    // A read that fails can't tell: the row as it was written stands, and the write completes.
    const now = await comments.get(c.id).catch(() => c);
    if (!now) fail(404, `${path} was moved or deleted from ${space.name}`, 'file_not_found');
    // Recorded, and sent live, at the path it has now, where the file's readers look.
    await record(res, loaded, 'comment.add', now, now.id);
    deps.onCommentWrite?.(now);
    res.status(201).json({ thread: await threadOf(space, loaded.access, res, c.id) });
  }));

  // POST /:space/comments/:id/replies { body } → 201 { thread }: a reply in the thread `id` (a reply's id names its thread).
  router.post('/:space/comments/:id/replies', handler(async (req, res) => {
    const loaded = await load(req, res);
    writable(res, loaded);
    const { space } = loaded;
    const target = await commentIn(space, String(req.params.id));
    const threadId = target.threadId ?? target.id;
    // The thread's path, not the reply's: a reply's own path may be stale after a move.
    const thread = target.threadId ? await commentIn(space, threadId) : target;
    const body = parseBody(bodyOf(req).body);
    if (await comments.replyCount(threadId) >= REPLIES_MAX) fail(409, `This thread has ${REPLIES_MAX} replies, the most it takes`, 'thread_full');
    const caller = callerOf(res);
    const c = await comments.create({
      spaceId: space.id, path: thread.path, threadId, anchor: null, body,
      authorUserId: caller.userId, actorInstanceId: caller.kind === 'box' ? caller.instanceId : null,
    });
    // An agent's reply in a thread sent to an agent answers it: "replied", waiting on a person.
    // Only the send that was read: one that landed since isn't answered by this reply (Bugbot, #2614).
    if (caller.kind === 'box' && thread.sentState === 'working' && thread.sentBatch) await comments.setSentState(threadId, ['working'], 'replied', thread.sentBatch);
    await record(res, loaded, 'comment.reply', c, threadId);
    deps.onCommentWrite?.(c);
    res.status(201).json({ thread: await threadOf(space, loaded.access, res, threadId) });
  }));

  // POST /:space/comments/:id/resolve and /reopen → { thread }. Either on a resolved (or open) thread changes nothing.
  for (const action of ['resolve', 'reopen'] as const) {
    router.post(`/:space/comments/:id/${action}`, handler(async (req, res) => {
      const loaded = await load(req, res);
      writable(res, loaded);
      const { space } = loaded;
      const target = await commentIn(space, String(req.params.id));
      const threadId = target.threadId ?? target.id;
      const thread = target.threadId ? await commentIn(space, threadId) : target;
      const resolved = thread.resolvedAt !== null;
      if (action === 'resolve' ? !resolved : resolved) {
        const caller = callerOf(res);
        const c = await comments.setResolved(threadId, action === 'resolve'
          ? { userId: caller.userId, at: new Date(now()), instanceId: caller.kind === 'box' ? caller.instanceId : null }
          : null);
        // A sent thread resolved is done with; reopened, it is unsent again, and the next Send counts it: setResolved
        // changes the sent state in the same statement (Bugbot, #2614).
        await record(res, loaded, `comment.${action}`, c, threadId);
      }
      res.json({ thread: await threadOf(space, loaded.access, res, threadId) });
    }));
  }

  // POST /:space/comments/send { path, threads, to: { projectId, workstream, name }, headings?, lines?, kinds? } → { batch, threads,
  // skipped, message }: the open threads among `threads` on the file, marked sent to that session, `working`, and the
  // message for it (services/pageComments/sendMessage.ts). The browser then sends the session that message; a send
  // that doesn't reach it is undone with /unsend. `headings` is the heading each thread's element is under, as the
  // sender's page read it: page text, quoted as such. On a Markdown file, `lines` is each thread's block's source lines
  // (`first-last`) and `kinds` its kind (one of MD_KINDS), both as the sender's file view drew it when they sent; the
  // message names the block by its kind and lines rather than an element of a page.
  router.post('/:space/comments/send', handler(async (req, res) => {
    const loaded = await load(req, res);
    await sender(res, loaded);
    writable(res, loaded);
    const { space, access } = loaded;
    const b = bodyOf(req);
    const path = normalizeFilePath(b.path);
    const ids = parseThreadIds(b.threads);
    const to = b.to && typeof b.to === 'object' && !Array.isArray(b.to) ? b.to as Record<string, unknown> : {};
    const projectId = typeof to.projectId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(to.projectId) ? to.projectId : null;
    const workstream = typeof to.workstream === 'string' && to.workstream.length > 0 && to.workstream.length <= 200 ? to.workstream : null;
    if (!projectId || !workstream) fail(400, 'to needs a projectId and a workstream', 'invalid_send');
    const name = parseSessionName(to.name);
    const caller = callerOf(res);
    if (!await deps.send!.canMessage(caller.userId, projectId, workstream).catch(() => false)) fail(404, 'No such agent session', 'session_not_found');
    const batch = randomUUID();
    const marked = await comments.markSent(space.id, path, ids, { at: new Date(now()), byId: caller.userId, batch, projectId, workstream, name });
    if (!marked.length) fail(409, 'None of those threads is open on the page any more', 'nothing_to_send');
    // All or none: a message carries every thread asked for, so a note written for them all never goes with some. One
    // taken meanwhile (sent, resolved, removed) takes this send's marks back here, in the same request, and is named, so
    // the browser leaves it out and sends again (Devin, Bugbot, #2613).
    if (marked.length < ids.length) {
      await comments.clearSent(space.id, batch, caller.userId).catch(() => {});
      fail(409, 'Some of those threads were sent, resolved or removed meanwhile', 'partly_taken', { skipped: ids.filter(id => !marked.includes(id)) });
    }
    // Each read back by the thread, not the path: a move of the file since the mark took them along (Devin, #2601). A
    // thread removed since the mark is skipped (its marks went with it). Nothing is announced until every thread is
    // read: a failure takes the batch's marks back and fails the send, so the browser never sends a message without
    // them, nor leaves threads marked that aren't in one (Bugbot, #2601).
    // Only the threads the clear changed are announced unsent: one it didn't (the clear failed, or a newer send took the
    // thread into its own batch) is still sent, and says so (Bugbot, #2601).
    const undo = async (announced: readonly Awaited<ReturnType<typeof threadOf>>[]) => {
      const back = new Set(await comments.clearSent(space.id, batch, caller.userId).catch(() => [] as string[]));
      for (const v of announced) if (back.has(v.id)) await record(res, loaded, 'comment.unsend', v, v.id).catch(() => {});
    };
    const views: Awaited<ReturnType<typeof threadOf>>[] = [];
    let message: string;
    try {
      for (const id of marked) {
        const view = await threadOf(space, access, res, id).catch(err => {
          if (err instanceof SpaceOpError && err.code === 'comment_not_found') return null;
          throw err;
        });
        if (view) views.push(view);
      }
      if (!views.length) fail(409, 'None of those threads is open on the page any more', 'nothing_to_send');
      if (views.length < marked.length) {
        fail(409, 'Some of those threads were removed meanwhile', 'partly_taken', { skipped: marked.filter(id => !views.some(v => v.id === id)) });
      }
      // Oldest first, as the list shows them (Devin, #2602).
      views.sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id));
      // The page where its threads are now (a move since the mark took them along), at the version it has. A failure
      // reading the version (S3, or the client behind it) costs only the version, never the answer (Devin, #2602).
      const at = views[0].path;
      const head = await ops.objectsFor(caller).then(objects => objects.head(objectKey(space.id, at))).catch(() => null);
      const headings = headingsOf(b.headings);
      const markdown = viewResponseHeaders(at)?.render === 'markdown';
      const lines = markdown ? linesOf(b.lines) : new Map<string, string>();
      const kinds = markdown ? kindsOf(b.kinds) : new Map<string, MdKind>();
      message = batchMessage({
        space: space.name, path: at, markdown,
        version: head ? { at: head.lastModified, id: head.versionId || head.etag || null } : null,
        sender: (await namesFor(space, [])).person(caller.userId),
        threads: views.map(t => ({
          id: t.id, anchor: t.anchor, heading: headings.get(t.id) ?? null, lines: lines.get(t.id) ?? null, kind: kinds.get(t.id) ?? null,
          comments: [t, ...t.replies].map(c => ({ who: c.author.name, box: c.author.box ?? null, body: c.body })),
        })),
      });
    } catch (err) {
      await undo([]);
      throw err;
    }
    // Announced at the path each has now. One that fails takes back the send, and the ones announced before it are
    // announced unsent, in the activity and live, at the same path (Bugbot, #2601).
    const announced: typeof views = [];
    try {
      for (const v of views) { await record(res, loaded, 'comment.send', v, v.id); announced.push(v); }
    } catch (err) {
      await undo(announced);
      throw err;
    }
    res.json({ batch, threads: views, skipped: ids.filter(id => !views.some(v => v.id === id)), message });
  }));

  // POST /:space/comments/unsend { batch } → { threads }: a send the session didn't take. Its threads that the caller
  // sent and are still `working` are unsent again.
  router.post('/:space/comments/unsend', handler(async (req, res) => {
    const loaded = await load(req, res);
    await sender(res, loaded);
    writable(res, loaded);
    const { space, access } = loaded;
    const batch = bodyOf(req).batch;
    if (typeof batch !== 'string' || !/^[0-9a-f-]{36}$/.test(batch)) fail(400, 'batch must be a send\'s batch', 'invalid_send');
    const caller = callerOf(res);
    const cleared = await comments.clearSent(space.id, batch, caller.userId);
    const views: Awaited<ReturnType<typeof threadOf>>[] = [];
    for (const id of cleared) {
      const view = await threadOf(space, access, res, id).catch(() => null);
      if (!view) continue;
      await record(res, loaded, 'comment.unsend', view, id);
      views.push(view);
    }
    res.json({ threads: views });
  }));

  // DELETE /:space/comments/:id → { ok, removed }: the caller's own, or anyone's for an editor or owner. A thread's first comment takes its replies.
  router.delete('/:space/comments/:id', handler(async (req, res) => {
    const loaded = await load(req, res);
    writable(res, loaded);
    const { space, access } = loaded;
    const c = await commentIn(space, String(req.params.id));
    if (c.authorUserId !== callerOf(res).userId && !moderator(access)) fail(403, 'Only its author, an editor or an owner can remove a comment', 'forbidden');
    const replies = c.threadId === null ? await comments.replyCount(c.id) : 0;
    await comments.remove(c.id);
    await record(res, loaded, 'comment.rm', c, c.threadId ?? c.id);
    res.json({ ok: true, removed: 1 + replies });
  }));

  return router;
}
