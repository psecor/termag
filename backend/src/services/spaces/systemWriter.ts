/**
 * The orchestrator's own writes to a space file (agent processes):
 * `dashboard.ui.json` and the laid-out BPMN of each
 * approved version. Nothing on a box or in a browser asks for these; the
 * orchestrator writes the bytes itself, as `system`.
 *
 * It is a user write without the presigned round trip, through the same
 * spaceFileOps steps (routes/spaces.ts `files/upload` and `files/uploaded`):
 *   1. the condition (`ifMatch` an ETag, or `ifNoneMatch: '*'`) is checked
 *      against the current version, and a write it refuses is 412 `changed`
 *      naming who wrote the file last (spaceVersions.ts changedBody);
 *   2. the bytes are charged against the space's quota (413 `quota_exceeded`);
 *   3. one PutObject carries the condition, so S3 refuses a write that lost a
 *      race since step 1 (412 again);
 *   4. checkLanded, trusting S3's answer (no proof: the orchestrator made the
 *      write), for storage that ignored the condition;
 *   5. `file.put` is recorded with actorUserId `system` (as spaceSlack's
 *      reconcile records its events) and goes out as the live change, so the
 *      NOTIFY reaches every open view of the file (spaceFileFeed.ts), the
 *      `*.ui.json` dashboard renderer included.
 * Every write is a new S3 version, kept in the space's history and counted
 * in its quota, like any other.
 *
 * Every refusal is a SpaceOpError, as spaceFileOps' are (a bad path or note
 * is a 400).
 *
 * Unlike a person's write, it needs no role: the caller (agent-processes
 * code) decides who may cause it. It refuses a deleted space (404) and a
 * read-only one (403 `read_only`, as a person's write would be).
 */
import type { SpaceAccess } from './spaceAccess';
import { isReadOnly } from './spaceAccess';
import { SYSTEM_ACTOR, fail, notFound, spaceFileOps, preconditionFailed, type Loaded, type SpaceFileOpsDeps, type SpaceOpContext } from './spaceFileOps';
import { MemoryRequestError, noteOf, type PutCondition } from './spaceMemory';
import type { PresignerIdentity } from './spaceObjects';
import { normalizeFilePath, objectKey, SpacePathError, uploadContentType } from './spacePaths';

/** One PutObject from memory: the orchestrator's files are small (a dashboard spec is at most 64 KB). */
export const SYSTEM_WRITE_MAX_BYTES = 8 * 1024 * 1024;

/** How long the quota charge is kept through a recount; the write lands within the call. */
export const SYSTEM_WRITE_CHARGE_S = 5 * 60;

export interface SystemWriteOptions {
  /** The event's note (spaceMemory.ts noteOf: one line, at most 200 characters, never a secret). */
  note?: string | null;
  /** Defaults to application/octet-stream. */
  contentType?: string | null;
  /** Write only over this version, or only when there is no file; else 412 `changed`. */
  condition?: PutCondition | null;
  /** Names the presigner session (`system-<task>` in CloudTrail); defaults to `space-writer`. */
  task?: string;
}

export interface SystemWriteResult { path: string; size: number; etag: string | null; versionId: string | null }

export type SystemWriterDeps = Pick<SpaceFileOpsDeps, 'store' | 'objects' | 'onFileChange'>;

/** The role a system write acts with, for the spaceFileOps steps that take one; nothing reads it as a membership. */
const SYSTEM_ACCESS: SpaceAccess = { role: 'owner', memberRole: 'owner', readOnly: false };

export function systemSpaceWriter(deps: SystemWriterDeps) {
  const ops = spaceFileOps({ store: deps.store, objects: deps.objects, onFileChange: deps.onFileChange });
  const ctx: SpaceOpContext = { caller: { kind: 'user', userId: SYSTEM_ACTOR } };

  return async function writeSpaceFileAsSystem(spaceId: string, rawPath: string, bytes: Buffer, opts: SystemWriteOptions = {}): Promise<SystemWriteResult> {
    let path: string;
    let note: string | null;
    try {
      path = normalizeFilePath(rawPath);
      note = noteOf(opts.note);
    } catch (err) {
      // A bad path or note is the caller's bug; it is refused as the spaces API would refuse it (400).
      if (err instanceof SpacePathError || err instanceof MemoryRequestError) fail(400, err.message, err.code);
      throw err;
    }
    if (bytes.length > SYSTEM_WRITE_MAX_BYTES) fail(413, `A system write is at most ${SYSTEM_WRITE_MAX_BYTES} bytes`, 'file_too_large');
    const space = await deps.store.findSpace(spaceId);
    // findSpace also matches a name; only the space with this id counts.
    if (!space || space.id !== spaceId || space.deletedAt) notFound();
    if (isReadOnly(space, await deps.store.memberRoles(space.id))) fail(403, `${space.name} is read-only: it has no owner`, 'read_only');
    const loaded: Loaded = { space, access: SYSTEM_ACCESS };
    const condition = opts.condition ?? null;
    const identity: PresignerIdentity = { kind: 'system', task: opts.task ?? 'space-writer' };
    const objects = await deps.objects(identity);
    const key = objectKey(space.id, path);

    if (condition) await ops.refuseIfChanged(loaded, path, condition, await objects.head(key));
    await ops.charge(space, bytes.length, SYSTEM_WRITE_CHARGE_S, { key });
    let put: { etag: string | null; versionId: string | null };
    try {
      put = await objects.putObject(key, bytes, uploadContentType(opts.contentType), condition);
    } catch (err) {
      if (condition && preconditionFailed(err)) await ops.failChanged(loaded, path, condition, (await objects.head(key))?.etag ?? null);
      throw err;
    }
    await ops.checkLanded(ctx, loaded, path, objects, condition, put.etag, true);
    // Recorded from S3's answer, not a HEAD as recordPut does: that dedupes a client's repeated
    // confirm by Last-Modified, whose one-second grain would drop a second write within the second.
    await ops.event(ctx, space, null, 'file.put', { path, bytes: bytes.length, etag: put.etag, versionId: put.versionId, note });
    return { path, size: bytes.length, etag: put.etag, versionId: put.versionId };
  };
}

export { SYSTEM_ACTOR };

export type WriteSpaceFileAsSystem = ReturnType<typeof systemSpaceWriter>;
