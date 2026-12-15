import { beforeEach, describe, expect, it } from 'vitest';
import { SpaceOpError } from './spaceFileOps';
import { spaceFileFeed, type FeedClient } from './spaceFileFeed';
import type { FileChange } from './spaceFileBus';
import type { PresignerIdentity } from './spaceObjects';
import { objectKey } from './spacePaths';
import type { SpaceRecord } from './spaceStore';
import { MemorySpaceObjects, MemorySpaceStore } from './spacesTestkit';
import { SYSTEM_ACTOR, systemSpaceWriter, type WriteSpaceFileAsSystem } from './systemWriter';

let store: MemorySpaceStore;
let objects: MemorySpaceObjects;
let identities: PresignerIdentity[];
let changes: FileChange[];
let write: WriteSpaceFileAsSystem;
let space: SpaceRecord;

const PATH = '.termag/processes/demo/dashboard.ui.json';
const body = (s: string) => Buffer.from(s, 'utf8');

async function refusal(p: Promise<unknown>): Promise<SpaceOpError> {
  try { await p; } catch (err) { expect(err).toBeInstanceOf(SpaceOpError); return err as SpaceOpError; }
  throw new Error('expected a refusal');
}

beforeEach(async () => {
  store = new MemorySpaceStore();
  objects = new MemorySpaceObjects();
  identities = [];
  changes = [];
  store.addUser('alice');
  store.addUser('carol');
  write = systemSpaceWriter({
    store,
    objects: async identity => { identities.push(identity); return objects; },
    onFileChange: c => { changes.push(c); },
  });
  space = await store.createSpace({ name: 'procs', description: null, userId: 'alice' });
});

describe('writeSpaceFileAsSystem', () => {
  it('writes the bytes, records file.put by system with the note and version, and sends the live change', async () => {
    const out = await write(space.id, PATH, body('{"v":1}'), { note: 'dashboard refresh', contentType: 'application/json' });
    const key = objectKey(space.id, PATH);
    expect(objects.bodies.get(key)?.toString()).toBe('{"v":1}');
    expect(objects.files.get(key)?.contentType).toBe('application/json');
    expect(out).toEqual({ path: PATH, size: 7, etag: objects.etagOf(key), versionId: 'v1' });
    expect(store.eventRows).toEqual([expect.objectContaining({
      spaceId: space.id, actorUserId: SYSTEM_ACTOR, actorInstanceId: null, action: 'file.put',
      path: PATH, bytes: 7, versionId: 'v1', note: 'dashboard refresh', surface: null, onBehalfOfUserId: null,
    })]);
    expect(changes).toEqual([{ spaceId: space.id, kind: 'put', path: PATH, etag: out.etag }]);
    expect(identities).toEqual([{ kind: 'system', task: 'space-writer' }]);
  });

  it("reaches an open view of the file: the change goes to the space's members only", async () => {
    const sent: Array<{ userId: string; frame: unknown }> = [];
    const client = (userId: string): FeedClient => ({ userId, send: f => sent.push({ userId, frame: JSON.parse(f) }) });
    const feed = spaceFileFeed({ store, clients: () => [client('alice'), client('carol')] });
    await write(space.id, PATH, body('{}'));
    expect(await feed.deliver(changes[0])).toBe(1);
    expect(sent).toEqual([{ userId: 'alice', frame: { type: 'space-file', space: 'procs', kind: 'put', path: PATH, etag: objects.etagOf(objectKey(space.id, PATH)) } }]);
  });

  it('charges the quota, and refuses (413) a write over it with nothing written', async () => {
    await write(space.id, PATH, body('12345'));
    expect(space.usedBytes).toBe(5n);
    expect(store.charges.at(-1)?.key).toBe(objectKey(space.id, PATH));
    space.quotaBytes = 8n;
    const err = await refusal(write(space.id, PATH, body('123456')));
    expect([err.status, err.code]).toEqual([413, 'quota_exceeded']);
    expect(objects.versions.get(objectKey(space.id, PATH))).toHaveLength(1);
  });

  it('writes over the version it was given, and refuses a stale ETag with 412 changed naming the last writer', async () => {
    const first = await write(space.id, PATH, body('a'), { condition: { ifNoneMatch: '*' } });
    const second = await write(space.id, PATH, body('b'), { condition: { ifMatch: first.etag! } });
    expect(second.etag).not.toBe(first.etag);
    const err = await refusal(write(space.id, PATH, body('c'), { condition: { ifMatch: first.etag! } }));
    expect([err.status, err.code]).toEqual([412, 'changed']);
    expect(err.extra).toMatchObject({ path: PATH, yours: first.etag, now: second.etag, by: 'termag (system)' });
    expect(objects.bodies.get(objectKey(space.id, PATH))?.toString()).toBe('b');
    expect(store.eventRows.filter(e => e.action === 'file.put')).toHaveLength(2);
  });

  it('refuses ifNoneMatch when the file exists', async () => {
    await write(space.id, PATH, body('a'));
    const err = await refusal(write(space.id, PATH, body('b'), { condition: { ifNoneMatch: '*' } }));
    expect([err.status, err.code]).toEqual([412, 'changed']);
  });

  it("is S3's 412 when a write lands between its check and its PUT", async () => {
    const first = await write(space.id, PATH, body('a'));
    objects.beforePutObject = key => objects.put(key, 1);
    const err = await refusal(write(space.id, PATH, body('b'), { condition: { ifMatch: first.etag! } }));
    expect([err.status, err.code]).toEqual([412, 'changed']);
    expect(store.eventRows.filter(e => e.action === 'file.put')).toHaveLength(1);
    expect(changes).toHaveLength(1);
  });

  it('puts the other writer back when the storage ignored the condition (checkLanded)', async () => {
    const first = await write(space.id, PATH, body('a'));
    objects.enforceConditions = false;
    objects.beforePutObject = key => objects.put(key, 1);
    const err = await refusal(write(space.id, PATH, body('b'), { condition: { ifMatch: first.etag! } }));
    expect(err.status).toBe(412);
    // v1 ours, v2 theirs, v3 our write that ignored the condition, v4 theirs put back.
    expect(objects.versions.get(objectKey(space.id, PATH))).toHaveLength(4);
    expect(store.eventRows.map(e => e.action)).toEqual(['file.put', 'file.put.reverted']);
  });

  it('records each of two writes within the same second', async () => {
    await write(space.id, PATH, body('a'));
    await write(space.id, PATH, body('b'));
    expect(store.eventRows.filter(e => e.action === 'file.put').map(e => e.versionId)).toEqual(['v1', 'v2']);
    expect(changes).toHaveLength(2);
  });

  it('refuses a read-only space, a deleted one, a space named instead of its id, and a bad path or note', async () => {
    expect((await refusal(write('procs', PATH, body('a')))).status).toBe(404);
    expect((await refusal(write(space.id, PATH, body('a'), { note: 'x'.repeat(201) }))).code).toBe('invalid_note');
    expect((await refusal(write(space.id, '../escape', body('a')))).code).toBe('invalid_path');
    space.readOnlyAt = new Date();
    expect((await refusal(write(space.id, PATH, body('a')))).code).toBe('read_only');
    space.readOnlyAt = null;
    space.deletedAt = new Date();
    expect((await refusal(write(space.id, PATH, body('a')))).status).toBe(404);
    expect(store.eventRows).toEqual([]);
  });
});
