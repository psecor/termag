import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { COPY_PAGE, PRESIGNS_PER_MINUTE, spaceCallerFromCli, spacesRouter, SINGLE_PUT_MAX_BYTES, type SpaceSessionMoves } from './spaces';
import { spaceFilesRouter } from './spaceFiles';
import { spaceFileLinkPath } from '../services/spaces/spaceLinks';
import { SpacesUnavailableError } from '../services/spaces/spaceConfig';
import { MemorySpaceObjects, MemorySpaceStore } from '../services/spaces/spacesTestkit';
import { sweepSpaces } from '../services/spaces/spaceSweeper';
import type { SpaceCaller } from '../services/spaces/spaceAccess';
import type { PresignerIdentity } from '../services/spaces/spaceObjects';
import { quotaRefusalHold, type QuotaRefusalHold } from '../services/spaces/quotaRefusalHold';

let store: MemorySpaceStore;
let objects: MemorySpaceObjects;
let unavailable = false;
let identities: PresignerIdentity[];
/** Live file changes the router sent (onFileChange), for the open views a change must reach. */
const fileChanges: Array<{ kind: string; path: string; etag?: string }> = [];
/** The memory each GET /:space/memory served (onMemoryServed), for a space orchestrator session's provenance. */
const memoryServed: Array<{ spaceId: string; caller: SpaceCaller; versions: Array<{ path: string; versionId: string | null }> }> = [];
/** What the router told files.saved and files.moved (onUploadSigned, onFileMoved). */
const uploadsSigned: Array<{ spaceId: string; path: string; chosen: string | null }> = [];
const filesMoved: Array<{ caller: SpaceCaller; fromSpaceId: string; toSpaceId: string; saved: { byBox: boolean; at: Date } | null }> = [];
/** The spaces that are a team project's Project files, by id (services/projectMembers.ts spaceManagedBy). */
const managedSpaces = new Map<string, { projectId: string; name: string }>();
/** The spaces that are some project's Project files (services/projectFiles.ts filesLocation): the decision guard's scope. */
const projectFilesSpaces = new Set<string>();
/** project-files-enabled, which files/move-to is behind. */
let moveToOn = true;
/** sessions/move-to's database side, replaced per test (a fake of services/projectSessionMove.ts). */
let sessionMoves: SpaceSessionMoves | null = null;
/** files/upload's held quota refusals, new for each test (the router is built once). */
let quotaHold: QuotaRefusalHold;
let clock = 0;
let server: Server;
let origin: string;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  const liveStore = new Proxy({}, { get: (_t, prop) => (store as unknown as Record<string | symbol, unknown>)[prop] && ((...args: unknown[]) => (store as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[prop](...args)) });
  app.use('/api/spaces', spacesRouter({
    store: liveStore as MemorySpaceStore,
    objects: async identity => {
      if (unavailable) throw new SpacesUnavailableError('no identity');
      identities.push(identity);
      return objects;
    },
    caller: r => {
      const user = r.get('x-user');
      if (!user) return null;
      const box = r.get('x-box');
      return (box ? { kind: 'box', userId: user, instanceId: box } : { kind: 'user', userId: user }) satisfies SpaceCaller;
    },
    fileLink: (space, path) => `https://ui.example${spaceFileLinkPath('/termag', space, path)}`,
    onFileChange: c => { fileChanges.push(c as never); },
    onMemoryServed: e => { memoryServed.push(e); },
    onUploadSigned: u => { uploadsSigned.push(u); },
    onFileMoved: m => { filesMoved.push(m); },
    moveToEnabled: async () => moveToOn,
    managedByProject: async id => managedSpaces.get(id) ?? null,
    projectFilesSpace: async id => projectFilesSpaces.has(id),
    quotaRefusals: { check: (...a) => quotaHold.check(...a), remember: (...a) => quotaHold.remember(...a), size: () => quotaHold.size() },
    sessionMoves: {
      project: (...a) => sessionMoves!.project(...a),
      count: (...a) => sessionMoves!.count(...a),
      move: (...a) => sessionMoves!.move(...a),
    },
  }));
  // The browser link, for a non-member's read of a file a box shared.
  app.use('/termag/files', spaceFilesRouter({
    store: liveStore as MemorySpaceStore,
    objects: async () => objects,
    userId: r => r.get('x-user') ?? null,
    viewerAllowed: () => true,
  }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${origin}/api/spaces`;
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

beforeEach(() => {
  store = new MemorySpaceStore();
  objects = new MemorySpaceObjects();
  unavailable = false;
  identities = [];
  projectFilesSpaces.clear();
  clock = 0;
  quotaHold = quotaRefusalHold(() => clock);
  store.addUser('alice');
  store.addUser('bob');
  store.addUser('carol');
  store.addBox('alicebox', 'alice', 'alice-box');
  store.addBox('bobbox', 'bob', 'bob-box');
});

async function call(method: string, path: string, opts: { as?: string; box?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.as) headers['x-user'] = opts.as;
  if (opts.box) headers['x-box'] = opts.box;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function createSpace(name = 'assets', as = 'alice') {
  const r = await call('POST', '/', { as, body: { name } });
  expect(r.status).toBe(201);
  return r.body.space as { id: string; name: string };
}

describe('authentication', () => {
  it('answers 401 with no caller', async () => {
    expect((await call('GET', '/')).status).toBe(401);
  });

  it('lists a box\'s spaces as its owner\'s', async () => {
    const s = await createSpace();
    await call('POST', `/${s.name}/boxes`, { as: 'alice', body: { box: 'alice-box' } });
    expect((await call('GET', '/', { as: 'alice', box: 'alicebox' })).body.spaces).toHaveLength(1);
  });

  it('answers 503 when the AWS identity cannot be read, without failing database routes', async () => {
    await createSpace();
    unavailable = true;
    expect((await call('GET', '/assets', { as: 'alice' })).status).toBe(200);
    const r = await call('GET', '/assets/tree', { as: 'alice' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('spaces_unavailable');
  });
});

describe('spaceCallerFromCli', () => {
  it('makes a box token a box, and a token bound to no box its user', () => {
    expect(spaceCallerFromCli({ user: { id: 'alice' }, credential: { kind: 'box', boxId: 'i-1' } })).toEqual({ kind: 'box', userId: 'alice', instanceId: 'i-1' });
    expect(spaceCallerFromCli({ user: { id: 'alice' }, credential: { kind: 'box', boxId: null } })).toEqual({ kind: 'user', userId: 'alice' });
    expect(spaceCallerFromCli({ user: { id: 'alice' }, credential: { kind: 'device' } })).toEqual({ kind: 'user', userId: 'alice' });
  });
});

describe('spaces', () => {
  it('creates a space with its creator as owner and lists it', async () => {
    await createSpace();
    const r = await call('GET', '/', { as: 'alice' });
    expect(r.body.spaces).toEqual([expect.objectContaining({ name: 'assets', role: 'owner', readOnly: false, quotaBytes: 107374182400 })]);
    expect((await call('GET', '/', { as: 'bob' })).body.spaces).toEqual([]);
  });

  it('lists each space with its member count, invites not counted', async () => {
    await createSpace();
    await createSpace('solo');
    expect((await call('GET', '/', { as: 'alice' })).body.spaces.map((s: { name: string; memberCount: number }) => [s.name, s.memberCount]))
      .toEqual([['assets', 1], ['solo', 1]]);
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'nobody@example.com', role: 'viewer' } });
    const counts = (await call('GET', '/', { as: 'bob' })).body.spaces.map((s: { name: string; memberCount: number }) => [s.name, s.memberCount]);
    expect(counts).toEqual([['assets', 2]]);
  });

  it('refuses a bad or taken name', async () => {
    await createSpace();
    expect((await call('POST', '/', { as: 'bob', body: { name: 'Bad Name' } })).status).toBe(400);
    expect((await call('POST', '/', { as: 'bob', body: { name: 'assets' } })).status).toBe(409);
  });

  it('hides a space from non-members with a 404', async () => {
    await createSpace();
    expect((await call('GET', '/assets', { as: 'bob' })).status).toBe(404);
    expect((await call('GET', '/assets/tree', { as: 'bob' })).status).toBe(404);
  });

  it('lets a box read files but never manage', async () => {
    await createSpace();
    expect((await call('POST', '/', { as: 'alice', box: 'alicebox', body: { name: 'x2' } })).body.code).toBe('box_credential');
    expect((await call('PATCH', '/assets', { as: 'alice', box: 'alicebox', body: { name: 'x3' } })).body.code).toBe('box_credential');
  });

  it('renames and deletes as owner only', async () => {
    const s = await createSpace();
    await call('POST', `/${s.name}/members`, { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    expect((await call('PATCH', '/assets', { as: 'bob', body: { name: 'renamed' } })).status).toBe(403);
    expect((await call('PATCH', '/assets', { as: 'alice', body: { name: 'renamed' } })).body.space.name).toBe('renamed');
    expect((await call('DELETE', '/renamed', { as: 'alice' })).status).toBe(200);
    expect((await call('GET', '/', { as: 'bob' })).body.spaces).toEqual([]);
    expect(store.spaces.get(s.id)!.name).toBe(`deleted:${s.id}`);
    expect(store.eventRows.map(e => e.action)).toEqual(expect.arrayContaining(['space.rename', 'space.delete']));
  });
});

describe('members', () => {
  it('drops a pending invite when the person is added as a member', async () => {
    await createSpace();
    store.inviteRows.push({ id: 'inv-old', spaceId: store.spaces.values().next().value!.id, email: 'bob@example.com', role: 'viewer', addedById: 'alice', createdAt: new Date() });
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    const r = await call('GET', '/assets/members', { as: 'alice' });
    expect(r.body.invites).toEqual([]);
    expect(r.body.members).toEqual(expect.arrayContaining([expect.objectContaining({ userId: 'bob', role: 'editor' })]));
  });

  it('adds a signed-in user at once and an unknown email as a pending invite', async () => {
    await createSpace();
    const added = await call('POST', '/assets/members', { as: 'alice', body: { email: 'BOB@example.com', role: 'viewer' } });
    expect(added.body.member).toMatchObject({ userId: 'bob', role: 'viewer' });
    expect((await call('GET', '/', { as: 'bob' })).body.spaces[0].role).toBe('viewer');

    const invited = await call('POST', '/assets/members', { as: 'alice', body: { email: 'dave@example.com', role: 'editor' } });
    expect(invited.body.invite).toMatchObject({ email: 'dave@example.com', role: 'editor' });
    store.addUser('dave');
    expect((await call('GET', '/', { as: 'dave' })).body.spaces[0]).toMatchObject({ name: 'assets', role: 'editor' });
    expect(store.inviteRows).toEqual([]);
  });

  it('claims an invite when a space is opened by name first', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'dave@example.com', role: 'viewer' } });
    store.addUser('dave');
    expect((await call('GET', '/assets', { as: 'dave' })).body.space.role).toBe('viewer');
  });

  it('refuses self-adds, bad roles, and non-owners', async () => {
    await createSpace();
    expect((await call('POST', '/assets/members', { as: 'alice', body: { email: 'alice@example.com', role: 'owner' } })).body.code).toBe('self');
    expect((await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'admin' } })).body.code).toBe('invalid_role');
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    expect((await call('POST', '/assets/members', { as: 'bob', body: { email: 'carol@example.com', role: 'viewer' } })).status).toBe(403);
  });

  it("refuses every change of a team project's files space members with 409 managed_by_project, and still lists them", async () => {
    const space = await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'nobody@example.com', role: 'viewer' } });
    managedSpaces.set(space.id, { projectId: 'up1', name: 'Termag' });
    try {
      const attempts = [
        await call('POST', '/assets/members', { as: 'alice', body: { email: 'carol@example.com', role: 'viewer' } }),
        await call('PATCH', '/assets/members/bob', { as: 'alice', body: { role: 'viewer' } }),
        await call('DELETE', '/assets/members/bob', { as: 'alice' }),
        // Leaving goes through the project (its Leave), where the checkouts are re-homed.
        await call('DELETE', '/assets/members/bob', { as: 'bob' }),
        await call('DELETE', '/assets/invites/anything', { as: 'alice' }),
      ];
      for (const r of attempts) expect(r).toMatchObject({ status: 409, body: { code: 'managed_by_project', error: expect.stringContaining('Termag') } });
      const listed = await call('GET', '/assets/members', { as: 'bob' });
      expect(listed.body.members.map((m: { userId: string; role: string }) => [m.userId, m.role])).toEqual(expect.arrayContaining([['alice', 'owner'], ['bob', 'editor']]));
      // The list says whose they are, so the Members tab can say so instead of offering changes.
      expect(listed.body.managedBy).toEqual({ projectId: 'up1', name: 'Termag' });
      // A non-member still gets the space's 404 first.
      expect((await call('POST', '/assets/members', { as: 'mallory', body: { email: 'x@example.com', role: 'viewer' } })).status).toBe(404);
    } finally {
      managedSpaces.clear();
    }
    expect((await call('PATCH', '/assets/members/bob', { as: 'alice', body: { role: 'viewer' } })).status).toBe(200);
  });

  it('never leaves a space without an owner', async () => {
    await createSpace();
    expect((await call('PATCH', '/assets/members/alice', { as: 'alice', body: { role: 'editor' } })).body.code).toBe('last_owner');
    expect((await call('DELETE', '/assets/members/alice', { as: 'alice' })).body.code).toBe('last_owner');
  });

  it('the store refuses the last owner even when the route check read a stale membership', async () => {
    const space = await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'owner' } });
    const stale = await store.memberRoles(space.id);
    vi.spyOn(store, 'memberRoles').mockResolvedValue(stale);
    expect((await call('DELETE', '/assets/members/bob', { as: 'alice' })).status).toBe(200);
    const r = await call('DELETE', '/assets/members/alice', { as: 'alice' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('last_owner');
    expect((await call('GET', '/assets/members', { as: 'alice' })).body.members.map((m: { email: string }) => m.email)).toEqual(['alice@example.com']);
  });

  it('lets a member leave a space whose owner is already gone', async () => {
    const space = await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    store.memberRows = store.memberRows.filter(m => !(m.spaceId === space.id && m.userId === 'alice'));
    expect((await call('DELETE', '/assets/members/bob', { as: 'bob' })).status).toBe(200);
  });

  it('removing a member removes their boxes too, so a re-add does not re-arm them', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', '/assets/boxes', { as: 'bob', body: { box: 'bob-box' } });
    expect((await call('GET', '/', { as: 'bob', box: 'bobbox' })).body.spaces).toHaveLength(1);
    const r = await call('DELETE', '/assets/members/bob', { as: 'alice' });
    expect(r.body.removedBoxes).toBe(1);
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    expect((await call('GET', '/', { as: 'bob', box: 'bobbox' })).body.spaces).toEqual([]);
  });

  it('lets a member leave', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'viewer' } });
    expect((await call('DELETE', '/assets/members/bob', { as: 'bob' })).status).toBe(200);
    expect((await call('GET', '/assets', { as: 'bob' })).status).toBe(404);
  });

  it('shows invites to owners only', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'viewer' } });
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'dave@example.com', role: 'viewer' } });
    expect((await call('GET', '/assets/members', { as: 'alice' })).body.invites).toHaveLength(1);
    expect((await call('GET', '/assets/members', { as: 'bob' })).body.invites).toEqual([]);
  });
});

describe('boxes', () => {
  it('adds only the caller\'s own box, as editor or owner', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'viewer' } });
    expect((await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'bob-box' } })).body.code).toBe('box_not_found');
    expect((await call('POST', '/assets/boxes', { as: 'bob', body: { box: 'bob-box' } })).status).toBe(403);
    expect((await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alice-box' } })).status).toBe(201);
    const list = await call('GET', '/assets/boxes', { as: 'alice' });
    expect(list.body.boxes).toEqual([expect.objectContaining({ id: 'alicebox', name: 'alice-box', mine: true, children: [] })]);
  });

  it('gives a box its owner\'s current role, and nothing once terminated', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', '/assets/boxes', { as: 'bob', body: { box: 'bob-box' } });
    const listed = await call('GET', '/', { as: 'bob', box: 'bobbox' });
    expect(listed.body.spaces[0]).toMatchObject({ role: 'editor', access: { kind: 'explicit' } });
    await call('PATCH', '/assets/members/bob', { as: 'alice', body: { role: 'viewer' } });
    expect((await call('POST', '/assets/files/upload', { as: 'bob', box: 'bobbox', body: { path: 'a', size: 1 } })).status).toBe(403);
    store.boxes.get('bobbox')!.status = 'terminated';
    expect((await call('GET', '/assets/tree', { as: 'bob', box: 'bobbox' })).status).toBe(404);
  });

  it('gives a child box its parent\'s spaces with the owner\'s full role', async () => {
    const s = await createSpace();
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alice-box' } });
    store.addBox('askbox', 'alice', 'ask-box', 'ready', 'alicebox');
    const listed = await call('GET', '/', { as: 'alice', box: 'askbox' });
    expect(listed.body.spaces).toEqual([expect.objectContaining({ name: 'assets', role: 'owner', access: { kind: 'inherited', via: 'alicebox' } })]);
    expect((await call('POST', '/assets/files/upload', { as: 'alice', box: 'askbox', body: { path: 'a', size: 1 } })).status).toBe(200);
    objects.put(`${s.id}/a`, 1);
    expect((await call('POST', '/assets/files/download', { as: 'alice', box: 'askbox', body: { path: 'a' } })).status).toBe(200);
    expect(store.eventRows.at(-1)).toMatchObject({ actorInstanceId: 'askbox', via: 'alicebox' });
    const boxes = await call('GET', '/assets/boxes', { as: 'alice' });
    expect(boxes.body.boxes[0].children).toEqual([{ id: 'askbox', name: 'ask-box', via: 'alicebox' }]);
  });

  it('gives a child nothing through a terminated parent or another owner\'s box', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alice-box' } });
    store.addBox('bobchild', 'bob', 'bob-child', 'ready', 'alicebox');
    expect((await call('GET', '/assets/tree', { as: 'bob', box: 'bobchild' })).status).toBe(404);
    expect((await call('GET', '/', { as: 'bob', box: 'bobchild' })).body.spaces).toEqual([]);
    store.addBox('askbox', 'alice', 'ask-box', 'ready', 'alicebox');
    expect((await call('GET', '/assets/tree', { as: 'alice', box: 'askbox' })).status).toBe(200);
    store.boxes.get('alicebox')!.status = 'terminated';
    expect((await call('GET', '/assets/tree', { as: 'alice', box: 'askbox' })).status).toBe(404);
  });

  it('never lets a child box manage the space', async () => {
    await createSpace();
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alice-box' } });
    store.addBox('askbox', 'alice', 'ask-box', 'ready', 'alicebox');
    const r = await call('POST', '/assets/boxes', { as: 'alice', box: 'askbox', body: { box: 'ask-box' } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('box_credential');
  });

  it('lets the box owner or a space owner remove a box', async () => {
    await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'carol@example.com', role: 'editor' } });
    await call('POST', '/assets/boxes', { as: 'bob', body: { box: 'bob-box' } });
    expect((await call('DELETE', '/assets/boxes/bobbox', { as: 'carol' })).status).toBe(403);
    expect((await call('DELETE', '/assets/boxes/bobbox', { as: 'alice' })).status).toBe(200);
  });
});

describe('listing outlives the box', () => {
  beforeEach(async () => {
    await createSpace();
    store.addProject('chat', 'alice', 'alicebox');
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alice-box' } });
  });

  it('lists a terminated box\'s project in the space, before and after the sweep prunes its grant', async () => {
    const assets = [...store.spaces.values()][0];
    expect(store.listedIn('chat')).toEqual([assets.id]);
    expect((await call('GET', '/assets/boxes', { as: 'alice' })).body.listed).toEqual([]);
    store.boxes.get('alicebox')!.status = 'terminated';
    const before = await call('GET', '/assets/boxes', { as: 'alice' });
    expect(before.body.boxes).toEqual([]);
    expect(before.body.listed).toEqual([{ id: 'alicebox' }]);
    await store.recordListings();
    expect(await store.pruneTerminatedGrants()).toBe(1);
    expect((await call('GET', '/assets/boxes', { as: 'alice' })).body.listed).toEqual([{ id: 'alicebox' }]);
    expect((await call('GET', '/assets/tree', { as: 'alice', box: 'alicebox' })).status).toBe(404);
  });

  it('keeps a child\'s inherited listing once its parent terminates', async () => {
    store.addBox('askbox', 'alice', 'ask-box', 'ready', 'alicebox');
    store.addProject('ask', 'alice', 'askbox');
    await store.recordListings();
    store.boxes.get('alicebox')!.status = 'terminated';
    store.boxes.get('askbox')!.status = 'terminated';
    await store.recordListings();
    await store.pruneTerminatedGrants();
    expect((await call('GET', '/assets/boxes', { as: 'alice' })).body.listed).toEqual([{ id: 'alicebox' }, { id: 'askbox' }]);
  });

  it('keeps a live child\'s inherited listing in the space once its parent terminates', async () => {
    store.addBox('askbox', 'alice', 'ask-box', 'ready', 'alicebox');
    store.addProject('ask', 'alice', 'askbox');
    await store.recordListings();
    const live = await call('GET', '/assets/boxes', { as: 'alice' });
    expect(live.body.boxes[0].children).toEqual([expect.objectContaining({ id: 'askbox' })]);
    expect(live.body.listed).toEqual([]);
    store.boxes.get('alicebox')!.status = 'terminated';
    await store.recordListings();
    await store.pruneTerminatedGrants();
    expect((await call('GET', '/assets/boxes', { as: 'alice' })).body.listed).toEqual([{ id: 'alicebox' }, { id: 'askbox' }]);
  });

  it('unlists a removed box\'s projects and its live children\'s', async () => {
    store.addBox('askbox', 'alice', 'ask-box', 'ready', 'alicebox');
    store.addProject('ask', 'alice', 'askbox');
    await store.recordListings();
    expect(store.listedIn('ask')).toHaveLength(1);
    expect((await call('DELETE', '/assets/boxes/alicebox', { as: 'alice' })).status).toBe(200);
    expect(store.listedIn('chat')).toEqual([]);
    expect(store.listedIn('ask')).toEqual([]);
  });

  it('keeps a listing another grant still reaches', async () => {
    store.addBox('askbox', 'alice', 'ask-box', 'ready', 'alicebox');
    store.addProject('ask', 'alice', 'askbox');
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'ask-box' } });
    await call('DELETE', '/assets/boxes/alicebox', { as: 'alice' });
    expect(store.listedIn('ask')).toHaveLength(1);
  });

  it('doesn\'t list a box a project moved to that the space never granted', async () => {
    store.addBox('newbox', 'alice', 'new-box', 'ready');
    store.projects.get('chat')!.instanceId = 'newbox';
    store.boxes.get('alicebox')!.status = 'terminated';
    await store.recordListings();
    await store.pruneTerminatedGrants();
    expect((await call('GET', '/assets/boxes', { as: 'alice' })).body.listed).toEqual([]);
  });

  it('moves the listing with a project that lands on another granted box', async () => {
    store.addBox('newbox', 'alice', 'new-box', 'ready');
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'new-box' } });
    store.projects.get('chat')!.instanceId = 'newbox';
    await store.recordListings();
    store.boxes.get('newbox')!.status = 'terminated';
    await store.recordListings();
    await store.pruneTerminatedGrants();
    expect((await call('GET', '/assets/boxes', { as: 'alice' })).body.listed).toEqual([{ id: 'newbox' }]);
  });

  it('unlists a member\'s projects when they leave', async () => {
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'owner' } });
    expect((await call('DELETE', '/assets/members/alice', { as: 'alice' })).status).toBe(200);
    expect(store.listedIn('chat')).toEqual([]);
  });
});

describe('files', () => {
  it('reaches S3 as the person, or as the box with its owner', async () => {
    const s = await createSpace();
    await call('POST', `/${s.name}/boxes`, { as: 'alice', body: { box: 'alice-box' } });
    objects.put(`${s.id}/a.txt`, 3);
    await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'a.txt' } });
    await call('POST', '/assets/files/download', { as: 'alice', box: 'alicebox', body: { path: 'a.txt' } });
    expect(identities).toEqual([
      { kind: 'user', userId: 'alice', email: 'alice@example.com' },
      { kind: 'box', instanceId: 'alicebox', name: 'alice-box', ownerUserId: 'alice', ownerEmail: 'alice@example.com' },
    ]);
  });

  it('lists one level at a time, only under the space\'s prefix', async () => {
    const s = await createSpace();
    objects.put(`${s.id}/a.txt`, 3);
    objects.put(`${s.id}/docs/b.md`, 4);
    objects.put(`${s.id}/docs/deep/c.json`, 5);
    objects.put('otherspace/secret.txt', 9);
    const root = await call('GET', '/assets/tree', { as: 'alice' });
    expect(root.body.dirs).toEqual([{ name: 'docs', path: 'docs/' }]);
    expect(root.body.files).toEqual([expect.objectContaining({ name: 'a.txt', path: 'a.txt', size: 3 })]);
    const docs = await call('GET', '/assets/tree?prefix=docs', { as: 'alice' });
    expect(docs.body.prefix).toBe('docs/');
    expect(docs.body.files.map((f: { path: string }) => f.path)).toEqual(['docs/b.md']);
    expect((await call('GET', '/assets/tree?prefix=../x', { as: 'alice' })).status).toBe(400);
  });

  it('presigns downloads, inline only where safe, and logs them', async () => {
    const s = await createSpace();
    objects.put(`${s.id}/cat.png`, 10, 'image/png');
    objects.put(`${s.id}/page.html`, 10, 'text/html');
    const img = await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'cat.png', inline: true } });
    expect(img.body).toMatchObject({ url: expect.stringContaining('/get/'), size: 10 });
    expect(objects.presigned.at(-1)!.extra).toMatchObject({ contentType: 'image/png', contentDisposition: expect.stringMatching(/^inline/) });
    await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'page.html', inline: true } });
    expect(objects.presigned.at(-1)!.extra).toMatchObject({ contentDisposition: expect.stringMatching(/^attachment/) });
    expect((await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'nope' } })).status).toBe(404);
    expect(store.eventRows.filter(e => e.action === 'file.get')).toHaveLength(2);
  });

  it('signs 30-minute inline viewer URLs, HTML and SVG as plain text, and says when there is no viewer', async () => {
    const s = await createSpace();
    objects.put(`${s.id}/r.pdf`, 10, 'application/octet-stream');
    objects.put(`${s.id}/page.html`, 10, 'text/html');
    objects.put(`${s.id}/logo.svg`, 10, 'image/svg+xml');
    objects.put(`${s.id}/deck.pptx`, 10, 'application/vnd.ms-powerpoint');
    const pdf = await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'r.pdf', view: true } });
    expect(pdf.body.view).toEqual({ contentType: 'application/pdf', render: 'frame' });
    expect(objects.presigned.at(-1)!.extra).toMatchObject({ contentType: 'application/pdf', contentDisposition: expect.stringMatching(/^inline/), ttlS: 30 * 60 });
    for (const [path, render] of [['page.html', 'html'], ['logo.svg', 'svg']]) {
      const r = await call('POST', '/assets/files/download', { as: 'alice', body: { path, view: true } });
      expect(r.body.view).toEqual({ contentType: 'text/plain; charset=utf-8', render });
      expect(objects.presigned.at(-1)!.extra).toMatchObject({ contentType: 'text/plain; charset=utf-8', ttlS: 30 * 60 });
      const raw = await call('POST', '/assets/files/download', { as: 'alice', body: { path, inline: true } });
      expect(raw.body).not.toHaveProperty('view');
      expect(objects.presigned.at(-1)!.extra).toEqual({ contentDisposition: expect.stringMatching(/^attachment/) });
    }
    const deck = await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'deck.pptx', view: true } });
    expect(deck.body.view).toBeNull();
    expect(objects.presigned.at(-1)!.extra).toMatchObject({ contentDisposition: expect.stringMatching(/^attachment/) });
    expect(objects.presigned.at(-1)!.extra).not.toHaveProperty('ttlS');
  });

  it('hands out a file\'s browser link to a viewer or a granted box, and 404s a missing file', async () => {
    const s = await createSpace();
    objects.put(`${s.id}/docs/My Report.pdf`, 12, 'application/pdf');
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'viewer' } });
    const link = await call('POST', '/assets/files/link', { as: 'bob', body: { path: 'docs/My Report.pdf' } });
    expect(link).toEqual({ status: 200, body: { url: 'https://ui.example/termag/files/assets/docs/My%20Report.pdf', path: 'docs/My Report.pdf', size: 12 } });
    expect((await call('POST', '/assets/files/link', { as: 'bob', body: { path: 'nope.pdf' } })).status).toBe(404);
    expect((await call('POST', '/assets/files/link', { as: 'carol', body: { path: 'docs/My Report.pdf' } })).status).toBe(404);
    expect((await call('POST', '/assets/files/link', { as: 'bob', body: { path: '../x' } })).status).toBe(400);
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alicebox' } });
    expect((await call('POST', '/assets/files/link', { as: 'alice', box: 'alicebox', body: { path: 'docs/My Report.pdf' } })).status).toBe(200);
    expect(objects.presigned).toHaveLength(0);
  });

  it('presigns a single PUT up to 64 MiB, charging it, then records the upload', async () => {
    const s = await createSpace();
    const up = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'a/b.txt', size: 5, contentType: 'text/plain' } });
    expect(up.body).toMatchObject({ kind: 'single', method: 'PUT', path: 'a/b.txt' });
    expect(objects.presigned.at(-1)).toEqual({ op: 'put', key: `${s.id}/a/b.txt`, extra: { size: 5, contentType: 'text/plain' } });
    expect(store.spaces.get(s.id)!.usedBytes).toBe(5n);
    expect(store.eventRows.at(-1)).toMatchObject({ action: 'file.put.signed', path: 'a/b.txt', bytes: 5, actorUserId: 'alice' });
    expect((await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a/b.txt' } })).status).toBe(409);
    objects.put(`${s.id}/a/b.txt`, 5);
    expect((await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a/b.txt' } })).body.size).toBe(5);
    expect(store.spaces.get(s.id)!.usedBytes).toBe(5n);
    expect(store.eventRows.at(-1)).toMatchObject({ action: 'file.put', path: 'a/b.txt', bytes: 5 });
  });

  it('lets only the owner write, move, or delete decision files in a project-files space', async () => {
    const s = await createSpace();
    projectFilesSpaces.add(s.id);
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    const path = 'decisions/example-org/termag/pr-765.md';
    objects.put(`${s.id}/${path}`, 20);
    objects.put(`${s.id}/note.md`, 4);

    const refused = [
      await call('POST', '/assets/files/upload', { as: 'bob', body: { path, size: 20 } }),
      await call('POST', '/assets/files/uploaded', { as: 'bob', body: { path } }),
      await call('POST', '/assets/files/move', { as: 'bob', body: { from: 'note.md', to: path } }),
      await call('POST', '/assets/files/move', { as: 'bob', body: { from: path, to: 'copy.md' } }),
      await call('DELETE', `/assets/files?path=${encodeURIComponent(path)}`, { as: 'bob' }),
      await call('DELETE', '/assets/files?path=decisions%2F&recursive=1', { as: 'bob' }),
    ];
    for (const r of refused) expect(r).toMatchObject({ status: 403, body: { code: 'decisions_owner_only' } });
    expect((await call('POST', '/assets/files/upload', { as: 'bob', body: { path: 'other.md', size: 4 } })).status).toBe(200);
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path, size: 20 } })).status).toBe(200);
  });

  it('refuses a client note that forges the reserved verdict marker on a decisions file', async () => {
    const s = await createSpace();
    const path = 'decisions/example-org/termag/pr-765.md';
    objects.put(`${s.id}/${path}`, 20);
    expect(await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path, note: 'termag verdict: approved' } }))
      .toMatchObject({ status: 400, body: { code: 'reserved_note' } });
    // Outside decisions/ the marker means nothing, so the note is kept.
    objects.put(`${s.id}/notes.md`, 3);
    expect((await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'notes.md', note: 'termag verdict: approved' } })).status).toBe(200);
  });

  it('leaves a standalone space\'s decisions folder to its editors (Devin review on #2631)', async () => {
    // A space that is no project's Project files can never supply a PR decision log, so its
    // decisions/ folder is the members' own, moves and deletes included.
    const s = await createSpace();
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    const path = 'decisions/meeting-notes.md';
    expect((await call('POST', '/assets/files/upload', { as: 'bob', body: { path, size: 12 } })).status).toBe(200);
    objects.put(`${s.id}/${path}`, 12);
    expect((await call('POST', '/assets/files/uploaded', { as: 'bob', body: { path } })).status).toBe(200);
    expect((await call('POST', '/assets/files/move', { as: 'bob', body: { from: path, to: 'decisions/meeting-notes-2.md' } })).status).toBe(200);
    expect((await call('DELETE', `/assets/files?path=${encodeURIComponent('decisions/meeting-notes-2.md')}`, { as: 'bob' })).status).toBe(200);
  });

  it('judges a folder move on every nested source and destination path, not the folder names (Cursor Bugbot on #2631)', async () => {
    const s = await createSpace();
    projectFilesSpaces.add(s.id);
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    objects.put(`${s.id}/proj/decisions/org/repo/pr-1.md`, 20);
    objects.put(`${s.id}/proj/readme.md`, 4);
    objects.put(`${s.id}/decisions/org/repo/pr-2.md`, 20);
    const decision = 'decisions/org/repo/pr-1.md';

    // A parent moved to the root would land its nested decision file at decisions/; one moved out
    // of a folder holding the decision log would carry it away. Both refused, the folders intact.
    const toRoot = await call('POST', '/assets/files/move', { as: 'bob', body: { from: 'proj/', to: '/' } });
    expect(toRoot).toMatchObject({ status: 403, body: { code: 'decisions_owner_only' } });
    expect(await objects.head(`${s.id}/proj/readme.md`)).toBeTruthy();
    const away = await call('POST', '/assets/files/move', { as: 'bob', body: { from: '/', to: 'archive/' } });
    // A space root cannot move at all (it is every folder's prefix, invalid_move), so its decision
    // files cannot be carried away either.
    expect(await objects.head(`${s.id}/decisions/org/repo/pr-2.md`)).toBeTruthy();
    // The destination side alone: a folder moved onto the decision log's path is refused too.
    expect(await call('POST', '/assets/files/move', { as: 'bob', body: { from: 'proj/', to: 'decisions/' } }))
      .toMatchObject({ status: 403, body: { code: 'decisions_owner_only' } });
    expect(await objects.head(`${s.id}/decisions/org/repo/pr-2.md`)).toBeTruthy();
    // An owner may move the parent onto the root, and an editor's move of an ordinary file stands.
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'proj/', to: '/' } })).status).toBe(200);
    expect(await objects.head(`${s.id}/${decision}`)).toBeTruthy();
    expect((await call('POST', '/assets/files/move', { as: 'bob', body: { from: 'readme.md', to: 'kept.md' } })).status).toBe(200);
  });

  it('skips a decision file in a copy into Project files instead of refusing the page (Devin review on #2631)', async () => {
    const target = await createSpace();
    projectFilesSpaces.add(target.id);
    const source = await createSpace('earlier');
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', '/earlier/members', { as: 'alice', body: { email: 'bob@example.com', role: 'viewer' } });
    objects.put(`${source.id}/readme.md`, 4);
    objects.put(`${source.id}/notes.md`, 2);
    objects.put(`${source.id}/decisions/org/repo/pr-1.md`, 20);

    // The dry run offers only what the copy can copy, so the preview and the result agree.
    const plan = await call('POST', '/earlier/files/copy-to', { as: 'bob', body: { toSpace: 'assets', dryRun: true } });
    expect(plan.body).toMatchObject({ files: 2, existing: 0 });
    const page = await call('POST', '/earlier/files/copy-to', { as: 'bob', body: { toSpace: 'assets' } });
    expect(page.body).toMatchObject({ copied: 2, skipped: [{ path: 'decisions/org/repo/pr-1.md', reason: 'decision' }] });
    expect(await objects.head(`${target.id}/readme.md`)).toBeTruthy();
    expect(await objects.head(`${target.id}/decisions/org/repo/pr-1.md`)).toBeNull();
    // The owner copies the decision log too, and the dry run then offers all three.
    const ownerPlan = await call('POST', '/earlier/files/copy-to', { as: 'alice', body: { toSpace: 'assets', dryRun: true } });
    expect(ownerPlan.body).toMatchObject({ files: 3, existing: 2 });
    const ownerPage = await call('POST', '/earlier/files/copy-to', { as: 'alice', body: { toSpace: 'assets' } });
    expect(ownerPage.body).toMatchObject({ copied: 1 });
    expect(ownerPage.body.skipped).toEqual(expect.arrayContaining([
      { path: 'readme.md', reason: 'exists' }, { path: 'notes.md', reason: 'exists' },
    ]));
    expect(await objects.head(`${target.id}/decisions/org/repo/pr-1.md`)).toBeTruthy();
  });

  it('switches to multipart above 64 MiB and completes it', async () => {
    const s = await createSpace();
    const size = SINGLE_PUT_MAX_BYTES + 1;
    const up = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'big.bin', size } });
    expect(up.body).toMatchObject({ kind: 'multipart', partCount: 2 });
    const parts = await call('POST', `/assets/uploads/${up.body.uploadId}/parts`, { as: 'alice', body: { path: 'big.bin', size, partNumbers: [1, 2] } });
    expect(parts.body.parts.map((p: { partNumber: number }) => p.partNumber)).toEqual([1, 2]);
    expect(objects.presigned.at(-1)).toEqual({ op: 'parts', key: `${s.id}/big.bin`, extra: [{ partNumber: 1, size: SINGLE_PUT_MAX_BYTES }, { partNumber: 2, size: 1 }] });
    expect(store.spaces.get(s.id)!.usedBytes).toBe(BigInt(size));
    const done = await call('POST', `/assets/uploads/${up.body.uploadId}/complete`, {
      as: 'alice', body: { path: 'big.bin', parts: [{ partNumber: 1, etag: 'a' }, { partNumber: 2, etag: 'b' }] },
    });
    expect(done.body).toMatchObject({ ok: true, size: 20 });
    expect(objects.files.has(`${s.id}/big.bin`)).toBe(true);
  });

  it('signs multipart parts only for the declared size, within the limits', async () => {
    await createSpace();
    const size = SINGLE_PUT_MAX_BYTES + 1;
    const up = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'big.bin', size } });
    const parts = (body: unknown) => call('POST', `/assets/uploads/${up.body.uploadId}/parts`, { as: 'alice', body });
    expect((await parts({ path: 'big.bin', partNumbers: [1] })).body.code).toBe('invalid_size');
    expect((await parts({ path: 'big.bin', size, partNumbers: [3] })).body.code).toBe('invalid_parts');
    expect((await parts({ path: 'big.bin', size: 6 * 1024 ** 3, partNumbers: [1] })).body.code).toBe('file_too_large');
  });

  it('records a confirmed upload once, and an overwrite again, without charging on confirm', async () => {
    const s = await createSpace();
    objects.put(`${s.id}/a.txt`, 5, 'text/plain', new Date(Date.now() - 60_000));
    for (let i = 0; i < 3; i++) expect((await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a.txt' } })).status).toBe(200);
    expect(store.eventRows.filter(e => e.action === 'file.put')).toHaveLength(1);
    objects.put(`${s.id}/a.txt`, 7, 'text/plain', new Date(Date.now() + 60_000));
    await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a.txt' } });
    expect(store.eventRows.filter(e => e.action === 'file.put')).toHaveLength(2);
    expect(store.spaces.get(s.id)!.usedBytes).toBe(0n);
  });

  it('counts signed URLs against the quota whether or not the upload is confirmed', async () => {
    const s = await createSpace();
    store.spaces.get(s.id)!.quotaBytes = 10n;
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'a', size: 6 } })).status).toBe(200);
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'b', size: 6 } })).body.code).toBe('quota_exceeded');
  });

  it('counts an upload once after the sweep, whether it was a single PUT or multipart', async () => {
    const s = await createSpace();
    const single = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'a.txt', size: 6 } });
    expect(single.body.kind).toBe('single');
    objects.put(`${s.id}/a.txt`, 6, 'text/plain', new Date(Date.now() + 1000));
    const size = SINGLE_PUT_MAX_BYTES + 1;
    const up = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'big.bin', size } });
    await call('POST', `/assets/uploads/${up.body.uploadId}/parts`, { as: 'alice', body: { path: 'big.bin', size, partNumbers: [1, 2] } });
    const done = await call('POST', `/assets/uploads/${up.body.uploadId}/complete`, { as: 'alice', body: { path: 'big.bin', parts: [{ partNumber: 1, etag: 'a' }, { partNumber: 2, etag: 'b' }] } });
    expect(done.status).toBe(200);
    expect(store.spaces.get(s.id)!.usedBytes).toBe(6n + BigInt(size));
    await sweepSpaces(store, async () => objects);
    expect(store.spaces.get(s.id)!.usedBytes).toBe(6n + 20n);
  });

  it('charges concurrent presigns atomically, so they cannot pass the quota together', async () => {
    const s = await createSpace();
    store.spaces.get(s.id)!.quotaBytes = 10n;
    const rs = await Promise.all(['a', 'b', 'c'].map(path => call('POST', '/assets/files/upload', { as: 'alice', body: { path, size: 4 } })));
    expect(rs.map(r => r.status).sort()).toEqual([200, 200, 413]);
    expect(store.spaces.get(s.id)!.usedBytes).toBe(8n);
  });

  it('charges multipart parts per signed batch, so a later batch is not refused for the whole file', async () => {
    const s = await createSpace();
    const size = SINGLE_PUT_MAX_BYTES * 2;
    store.spaces.get(s.id)!.quotaBytes = BigInt(size) + 1n;
    const up = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'big.bin', size } });
    const parts = (n: number) => call('POST', `/assets/uploads/${up.body.uploadId}/parts`, { as: 'alice', body: { path: 'big.bin', size, partNumbers: [n] } });
    expect((await parts(1)).status).toBe(200);
    expect((await parts(2)).status).toBe(200);
    expect(store.spaces.get(s.id)!.usedBytes).toBe(BigInt(size));
    expect((await parts(2)).body.code).toBe('quota_exceeded');
  });

  it('refuses uploads over 5 GiB, over quota, or from a viewer', async () => {
    const s = await createSpace();
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'x', size: 6 * 1024 ** 3 } })).body.code).toBe('file_too_large');
    store.spaces.get(s.id)!.usedBytes = store.spaces.get(s.id)!.quotaBytes;
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'x', size: 1 } })).body.code).toBe('quota_exceeded');
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'viewer' } });
    expect((await call('POST', '/assets/files/upload', { as: 'bob', body: { path: 'x', size: 1 } })).status).toBe(403);
  });

  it('refuses a missing or over-5 GiB size before any lookup', async () => {
    await createSpace();
    const findSpace = vi.spyOn(store, 'findSpace');
    const big = await call('POST', '/assets/files/upload', { as: 'alice', box: 'alicebox', body: { path: 'x', size: 6 * 1024 ** 3 } });
    expect([big.status, big.body.code]).toEqual([413, 'file_too_large']);
    const none = await call('POST', '/assets/files/upload', { as: 'alice', box: 'alicebox', body: { path: 'x' } });
    expect([none.status, none.body.code]).toEqual([400, 'invalid_size']);
    expect(findSpace).not.toHaveBeenCalled();
  });

  it('answers a repeated quota refusal from its hold, without the space lookups, and asks again after it', async () => {
    const s = await createSpace();
    store.spaces.get(s.id)!.quotaBytes = 10n;
    store.spaces.get(s.id)!.usedBytes = 6n;
    const first = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'x', size: 5 } });
    expect([first.status, first.body.code]).toEqual([413, 'quota_exceeded']);
    const findSpace = vi.spyOn(store, 'findSpace');
    const memberRoles = vi.spyOn(store, 'memberRoles');
    for (let i = 0; i < 20; i++) {
      const again = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'x', size: 5 } });
      expect(again).toEqual({ status: 413, body: first.body });
    }
    expect(findSpace).not.toHaveBeenCalled();
    expect(memberRoles).not.toHaveBeenCalled();
    // A smaller put may still fit, and is asked; so is another caller, who was never refused.
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'y', size: 4 } })).status).toBe(200);
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    findSpace.mockClear();
    expect((await call('POST', '/assets/files/upload', { as: 'bob', body: { path: 'x', size: 5 } })).body.code).toBe('quota_exceeded');
    expect(findSpace).toHaveBeenCalled();
    // The owner frees the space: once the hold runs out, the put goes through.
    store.spaces.get(s.id)!.usedBytes = 0n;
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'x', size: 5 } })).status).toBe(413);
    clock += 10_000;
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'x', size: 5 } })).status).toBe(200);
  });

  it('refuses an oversized body on its Content-Length, before the caller or the space is looked up', async () => {
    // As in index.ts: express.json()'s 100 kB limit is in front of every CLI and browser route.
    await createSpace();
    const findSpace = vi.spyOn(store, 'findSpace');
    const res = await fetch(`${base}/assets/files/upload`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-user': 'alice' },
      body: JSON.stringify({ path: 'x', size: 1, pad: 'x'.repeat(200 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(findSpace).not.toHaveBeenCalled();
  });

  it('holds nothing for a caller with no access, so a 404 stays a 404', async () => {
    const s = await createSpace();
    store.spaces.get(s.id)!.usedBytes = store.spaces.get(s.id)!.quotaBytes;
    for (let i = 0; i < 3; i++) expect((await call('POST', '/assets/files/upload', { as: 'carol', body: { path: 'x', size: 1 } })).status).toBe(404);
    expect(quotaHold.size()).toBe(0);
  });

  it('moves a file and a folder, and refuses a folder into itself', async () => {
    const s = await createSpace();
    objects.put(`${s.id}/a.txt`, 1);
    objects.put(`${s.id}/d/x.txt`, 2);
    objects.put(`${s.id}/d/e/y.txt`, 3);
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'a.txt', to: 'b.txt' } })).body.moved).toBe(1);
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'd/', to: 'z/' } })).body.moved).toBe(2);
    expect([...objects.files.keys()].sort()).toEqual([`${s.id}/b.txt`, `${s.id}/z/e/y.txt`, `${s.id}/z/x.txt`]);
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'z/', to: 'z/in/' } })).body.code).toBe('invalid_move');
    expect(store.eventRows.filter(e => e.action === 'file.mv')).toHaveLength(2);
  });

  it('deletes a file, or a folder with recursive', async () => {
    const s = await createSpace();
    objects.put(`${s.id}/a.txt`, 1);
    objects.put(`${s.id}/d/x.txt`, 2);
    objects.put(`${s.id}/d/y.txt`, 3);
    expect((await call('DELETE', '/assets/files?path=a.txt', { as: 'alice' })).body.deleted).toBe(1);
    expect((await call('DELETE', '/assets/files?path=d/&recursive=1', { as: 'alice' })).body.deleted).toBe(2);
    expect(objects.files.size).toBe(0);
    expect((await call('DELETE', '/assets/files?path=&recursive=1', { as: 'alice' })).status).toBe(400);
  });

  it('records the box an event came from', async () => {
    const s = await createSpace();
    await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alice-box' } });
    objects.put(`${s.id}/a.txt`, 1);
    await call('POST', '/assets/files/download', { as: 'alice', box: 'alicebox', body: { path: 'a.txt' } });
    // A box (the CLI) acts for itself, on no surface.
    expect(store.eventRows.at(-1)).toMatchObject({ action: 'file.get', actorUserId: 'alice', actorInstanceId: 'alicebox', via: null, surface: null, onBehalfOfUserId: null });
    // So does the web UI.
    await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'a.txt' } });
    expect(store.eventRows.at(-1)).toMatchObject({ action: 'file.get', actorInstanceId: null, surface: null, onBehalfOfUserId: null });
    const events = await call('GET', '/assets/events', { as: 'alice' });
    expect(events.body.events[1]).toMatchObject({ action: 'file.get', actorInstanceId: 'alicebox', surface: null, onBehalfOfUserId: null });
  });

  it('returns where an event came from and whom it was for, and null for older events', async () => {
    const s = await createSpace();
    // An event as every writer before spaces in Slack records it.
    await store.recordEvent({ spaceId: s.id, actorUserId: 'alice', action: 'space.rename' });
    await store.recordEvent({ spaceId: s.id, actorUserId: 'alice', action: 'slack.channel_link', surface: 'slack', onBehalfOfUserId: 'bob', note: 'linkedVia=slack_command' });
    const events = (await call('GET', '/assets/events', { as: 'alice' })).body.events;
    expect(events[0]).toMatchObject({ action: 'slack.channel_link', surface: 'slack', onBehalfOfUserId: 'bob', note: 'linkedVia=slack_command' });
    expect(events[1]).toMatchObject({ action: 'space.rename', surface: null, onBehalfOfUserId: null });
  });
});

describe('space memory', () => {
  async function memorySpace() {
    const s = await createSpace();
    await call('POST', `/${s.name}/members`, { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', `/${s.name}/members`, { as: 'alice', body: { email: 'carol@example.com', role: 'viewer' } });
    await call('POST', `/${s.name}/boxes`, { as: 'alice', body: { box: 'alice-box' } });
    return s;
  }
  async function put(as: string, path: string, opts: { box?: string; note?: string; body?: Record<string, unknown> } = {}) {
    const up = await call('POST', '/assets/files/upload', { as, box: opts.box, body: { path, size: 5, contentType: 'text/markdown', ...opts.body } });
    if (up.status !== 200) return up;
    objects.put(`${store.spaces.values().next().value!.id}/${path}`, 5, 'text/markdown');
    return call('POST', '/assets/files/uploaded', { as, box: opts.box, body: { path, ...(opts.note ? { note: opts.note } : {}) } });
  }

  it('still hides a space the caller has no role in', async () => {
    await memorySpace();
    store.addUser('dave');
    expect((await call('GET', '/assets/memory', { as: 'dave' })).body.code).toBe('not_found');
  });

  it('gives the role and the last writer of each memory file, not of tools or other paths', async () => {
    await memorySpace();
    expect((await put('alice', '.termag/memory/a.md', { box: 'alicebox', note: 'first fact' })).status).toBe(200);
    expect((await put('bob', '.termag/memory/a.md')).status).toBe(200);
    expect((await put('alice', '.termag/memory/b.md')).status).toBe(200);
    expect((await put('alice', '.termag/tools/t/data.json')).status).toBe(200);
    expect((await put('alice', 'notes.md')).status).toBe(200);
    await call('DELETE', '/assets/files?path=.termag/memory/b.md&note=stale', { as: 'alice' });

    const r = await call('GET', '/assets/memory', { as: 'alice', box: 'alicebox' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(expect.objectContaining({ space: 'assets', role: 'owner', readOnly: false, writable: true, me: 'alice' }));
    expect(Object.keys(r.body.writers)).toEqual(['.termag/memory/a.md']);
    expect(r.body.writers['.termag/memory/a.md']).toEqual(expect.objectContaining({ userId: 'bob', email: 'bob@example.com', box: null }));

    const viewer = await call('GET', '/assets/memory', { as: 'carol' });
    expect(viewer.body).toEqual(expect.objectContaining({ role: 'viewer', writable: false }));
  });

  it('tells onMemoryServed what it named, with the caller, so a space orchestrator session is judged on it', async () => {
    const s = await memorySpace();
    await put('bob', '.termag/memory/a.md');
    memoryServed.length = 0;
    await call('GET', '/assets/memory', { as: 'alice', box: 'alicebox' });
    expect(memoryServed).toEqual([{
      spaceId: s.id, caller: { kind: 'box', userId: 'alice', instanceId: 'alicebox' },
      versions: [{ path: '.termag/memory/a.md', versionId: expect.anything() }],
    }]);
  });

  it('logs memory changes with who, which box, the S3 version and the note', async () => {
    await memorySpace();
    await put('alice', '.termag/memory/a.md', { box: 'alicebox', note: '  why\n it changed ' });
    await call('DELETE', '/assets/files?path=.termag/memory/a.md&note=wrong', { as: 'bob' });
    await put('alice', 'other.md');
    const r = await call('GET', '/assets/memory/log?since=1d', { as: 'carol' });
    expect(r.status).toBe(200);
    expect(r.body.entries).toEqual([
      expect.objectContaining({ action: 'file.rm', path: '.termag/memory/a.md', note: 'wrong', userId: 'bob', box: null }),
      expect.objectContaining({ action: 'file.put', path: '.termag/memory/a.md', note: 'why it changed', userId: 'alice', box: 'alice-box', versionId: 'v1', bytes: 5 }),
    ]);
    expect((await call('GET', '/assets/memory/log?since=soon', { as: 'carol' })).body.code).toBe('invalid_since');
  });

  it('refuses a note that is too long or holds a secret, and records nothing for it', async () => {
    await memorySpace();
    const long = await put('alice', '.termag/memory/a.md', { note: 'x'.repeat(201) });
    expect(long.body.code).toBe('invalid_note');
    const secret = await put('alice', '.termag/memory/a.md', { note: `key AKIA${'Q'.repeat(16)}` });
    expect(secret).toEqual({ status: 400, body: expect.objectContaining({ code: 'note_secret' }) });
    expect(store.eventRows.filter(e => e.action === 'file.put')).toEqual([]);
  });

  it('signs a conditional write when asked, and says so', async () => {
    const sp = await memorySpace();
    objects.put(`${sp.id}/.termag/memory/a.md`, 5);
    const current = objects.etagOf(`${sp.id}/.termag/memory/a.md`)!;
    const edit = await call('POST', '/assets/files/upload', { as: 'alice', box: 'alicebox', body: { path: '.termag/memory/a.md', size: 5, contentType: 'text/markdown', ifMatch: current } });
    expect(edit.body).toEqual(expect.objectContaining({ kind: 'single', conditional: true, headers: expect.objectContaining({ 'if-match': current }) }));
    const add = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: '.termag/memory/b.md', size: 5, ifNoneMatch: '*' } });
    expect(add.body.headers['if-none-match']).toBe('*');
    const plain = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'c.md', size: 5 } });
    expect(plain.body.conditional).toBeUndefined();
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'd.md', size: 5, ifMatch: '"a"', ifNoneMatch: '*' } })).body.code).toBe('invalid_condition');
    expect((await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'd.md', size: 5, ifNoneMatch: 'x' } })).body.code).toBe('invalid_condition');
    // A multipart upload's condition goes again with its complete.
    const big = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'e.bin', size: SINGLE_PUT_MAX_BYTES + 1, ifNoneMatch: '*' } });
    expect(big.body).toEqual(expect.objectContaining({ kind: 'multipart', conditional: true }));
  });

  it('lets a viewer read memory but refuses their writes', async () => {
    await memorySpace();
    expect((await call('GET', '/assets/memory', { as: 'carol' })).status).toBe(200);
    expect((await call('POST', '/assets/files/upload', { as: 'carol', body: { path: '.termag/memory/x.md', size: 5, ifNoneMatch: '*' } })).status).toBe(403);
  });
});

describe('optimistic concurrency on every file write', () => {
  let sp: { id: string; name: string };
  const key = (p: string) => `${sp.id}/${p}`;
  beforeEach(async () => {
    sp = await createSpace();
    await call('POST', `/${sp.name}/members`, { as: 'alice', body: { email: 'bob@example.com', role: 'editor' } });
    await call('POST', `/${sp.name}/boxes`, { as: 'alice', body: { box: 'bob-box' } }).catch(() => null);
  });
  /** One whole write as a client does it: sign, the PUT lands, confirm; `cond` is what it read. */
  async function write(as: string, path: string, cond: Record<string, unknown> = {}, opts: { box?: string } = {}) {
    const up = await call('POST', '/assets/files/upload', { as, box: opts.box, body: { path, size: 5, ...cond } });
    if (up.status !== 200) return up;
    // The PUT as a client sends it: the headers the upload signed, its proof among them.
    objects.putSigned(key(path), 5, up.body.headers);
    return call('POST', '/assets/files/uploaded', { as, box: opts.box, body: { path, etag: objects.etagOf(key(path)), ...cond } });
  }

  it('a confirm can\'t name someone else\'s version as its own: 412, nothing copied, nothing recorded (Security Agent, #769)', async () => {
    await write('alice', 'a.md');
    const first = objects.etagOf(key('a.md'))!;
    expect((await write('bob', 'a.md', { ifMatch: first })).status).toBe(200);
    const bobs = objects.etagOf(key('a.md'))!;
    const versions = objects.history.get(key('a.md'))!.length;
    const puts = store.eventRows.filter(e => e.action.startsWith('file.put')).length;
    // Alice knows the current ETag and claims it as her write, with a condition it can't meet: no PUT of hers exists.
    for (const cond of [{ ifNoneMatch: '*' }, { ifMatch: '"0123456789abcdef0123456789abcdef"' }]) {
      const r = await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a.md', etag: bobs, ...cond } });
      expect(r.status).toBe(412);
      expect(r.body.code).toBe('changed');
    }
    expect(objects.etagOf(key('a.md')), 'Bob\'s version stays current').toBe(bobs);
    expect(objects.history.get(key('a.md'))!.length, 'no restore copied anything').toBe(versions);
    expect(store.eventRows.filter(e => e.action.startsWith('file.put')).length).toBe(puts);
    // Even signed for the path and the condition, someone else's version isn't hers: the proof names its signer.
    const signed = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'a.md', size: 5, ifMatch: first } });
    expect(signed.status).toBe(412);
  });

  it('a download says which version it served', async () => {
    objects.put(key('a.md'), 5);
    const r = await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'a.md' } });
    expect(r.body).toEqual(expect.objectContaining({ etag: objects.etagOf(key('a.md')), versionId: 'v1' }));
  });

  it('refuses before signing a write over a newer version: 412 changed, with who wrote it and when', async () => {
    expect((await write('alice', 'a.md')).status).toBe(200);
    const read = objects.etagOf(key('a.md'))!;
    expect((await write('bob', 'a.md', { ifMatch: read })).status).toBe(200);
    const signed = objects.presigned.length;
    const r = await write('alice', 'a.md', { ifMatch: read });
    expect(r.status).toBe(412);
    expect(r.body).toEqual(expect.objectContaining({ code: 'changed', path: 'a.md', yours: read, now: objects.etagOf(key('a.md')), by: 'bob@example.com' }));
    expect(r.body.error).toMatch(/^assets:a\.md changed since you read it \(yours "[^"]+", now "[^"]+" by bob@example\.com at \d{4}-/);
    expect(objects.presigned.length, 'nothing signed').toBe(signed);
  });

  it('refuses a new file that already exists, and a write over a file removed since', async () => {
    await write('alice', 'a.md');
    expect((await write('bob', 'a.md', { ifNoneMatch: '*' })).body).toEqual(expect.objectContaining({ code: 'changed', yours: 'new' }));
    const read = objects.etagOf(key('a.md'))!;
    await call('DELETE', '/assets/files?path=a.md', { as: 'bob' });
    const gone = await write('alice', 'a.md', { ifMatch: read });
    expect(gone.status).toBe(412);
    expect(gone.body.now).toBeNull();
    expect(gone.body.error).toContain('now gone');
  });

  it('where storage ignores the condition, the confirm puts the newer version back and answers 412', async () => {
    objects.enforceConditions = false;
    await write('alice', 'a.md');
    const read = objects.etagOf(key('a.md'))!;
    // Alice signs while the file is still the version she read; Bob writes in between; then her PUT lands.
    const signed = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'a.md', size: 5, ifMatch: read } });
    expect(signed.status).toBe(200);
    expect((await write('bob', 'a.md', { ifMatch: read })).status).toBe(200);
    const bobs = objects.etagOf(key('a.md'))!;
    const bobsVersion = objects.history.get(key('a.md'))!.at(-1)!.versionId;
    objects.putSigned(key('a.md'), 7, signed.body.headers);
    const putsBefore = store.eventRows.filter(e => e.action === 'file.put').length;
    const r = await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a.md', etag: objects.etagOf(key('a.md')), ifMatch: read } });
    expect(r.status).toBe(412);
    expect(r.body).toEqual(expect.objectContaining({ code: 'changed', yours: read, by: 'bob@example.com' }));
    // Bob's version is current again (a copy of it), and Alice's bytes stay in the history only.
    expect(objects.files.get(key('a.md'))!.size).toBe(5);
    const history = objects.history.get(key('a.md'))!;
    expect(history.at(-2)!.size).toBe(7);
    expect(history.find(v => v.versionId === bobsVersion)).toBeTruthy();
    expect(store.eventRows.filter(e => e.action === 'file.put').length, 'her write is not recorded').toBe(putsBefore);
    // The restore is: who wrote over whom, and that their version was put back.
    expect(store.eventRows.at(-1)).toEqual(expect.objectContaining({ action: 'file.put.reverted', path: 'a.md' }));
    // The 412 names the version that is current now, the restored copy, and open views hear of it (Bugbot, #769).
    const restored = objects.etagOf(key('a.md'))!;
    expect(restored).not.toBe(bobs);
    expect(r.body.now).toBe(restored);
    expect(fileChanges.at(-1)).toEqual(expect.objectContaining({ kind: 'put', path: 'a.md', etag: restored }));
  });

  it('a restore never clobbers a write that lands after the check: the copy is conditional on ours being current (Bugbot, #769)', async () => {
    objects.enforceConditions = false;
    await write('alice', 'a.md');
    const read = objects.etagOf(key('a.md'))!;
    const signed = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'a.md', size: 5, ifMatch: read } });
    expect((await write('bob', 'a.md', { ifMatch: read })).status).toBe(200);
    objects.putSigned(key('a.md'), 7, signed.body.headers);
    // Carol's write lands between the versions the confirm read and its copy.
    objects.beforeRestore = () => { objects.put(key('a.md'), 11); };
    const r = await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a.md', etag: objects.etagOf(key('a.md')), ifMatch: read } });
    objects.beforeRestore = null;
    expect(r.status).toBe(412);
    expect(objects.files.get(key('a.md'))!.size, 'Carol\'s write stays current').toBe(11);
    expect(r.body.now).toBe(objects.etagOf(key('a.md')));
    expect(store.eventRows.some(e => e.action === 'file.put.reverted')).toBe(false);
  });

  it('where storage ignores it, a new file that someone else created first is put back as theirs', async () => {
    objects.enforceConditions = false;
    const signed = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'n.md', size: 5, ifNoneMatch: '*' } });
    expect(signed.status).toBe(200);
    expect((await write('bob', 'n.md')).status).toBe(200);
    objects.putSigned(key('n.md'), 9, signed.body.headers);
    const r = await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'n.md', etag: objects.etagOf(key('n.md')), ifNoneMatch: '*' } });
    expect(r.status).toBe(412);
    expect(objects.files.get(key('n.md'))!.size).toBe(5);
  });

  it('on a store without version history, a confirmed write stays: the confirm never deletes the only version (Bugbot sweep 12)', async () => {
    objects.versioned = false;
    objects.enforceConditions = false;
    await write('alice', 'a.md');
    const read = objects.etagOf(key('a.md'))!;
    const r = await write('alice', 'a.md', { ifMatch: read });
    expect(r.status).toBe(200);
    expect(objects.files.has(key('a.md'))).toBe(true);
    const fresh = await write('alice', 'new.md', { ifNoneMatch: '*' });
    expect(fresh.status).toBe(200);
    expect(objects.files.has(key('new.md'))).toBe(true);
  });

  it('a confirm sent again (a retry) passes, and changes nothing', async () => {
    await write('alice', 'a.md');
    const read = objects.etagOf(key('a.md'))!;
    expect((await write('alice', 'a.md', { ifMatch: read })).status).toBe(200);
    const ours = objects.etagOf(key('a.md'))!;
    const again = await call('POST', '/assets/files/uploaded', { as: 'alice', body: { path: 'a.md', etag: ours, ifMatch: read } });
    expect(again.status).toBe(200);
    expect(objects.etagOf(key('a.md'))).toBe(ours);
  });

  it('confirms a write on the version it expected, and answers its new version', async () => {
    await write('alice', 'a.md');
    const read = objects.etagOf(key('a.md'))!;
    const r = await write('alice', 'a.md', { ifMatch: read });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(expect.objectContaining({ ok: true, etag: objects.etagOf(key('a.md')), versionId: 'v2' }));
  });

  it('checks a multipart upload at its complete', async () => {
    await write('alice', 'big.bin');
    const read = objects.etagOf(key('big.bin'))!;
    const up = await call('POST', '/assets/files/upload', { as: 'alice', body: { path: 'big.bin', size: SINGLE_PUT_MAX_BYTES + 1, ifMatch: read } });
    expect(up.body.conditional).toBe(true);
    await write('bob', 'big.bin');
    const r = await call('POST', `/assets/uploads/${up.body.uploadId}/complete`, { as: 'alice', body: { path: 'big.bin', parts: [{ partNumber: 1, etag: '"p1"' }], ifMatch: read } });
    expect(r.status).toBe(412);
    expect(r.body.code).toBe('changed');
  });

  it('checks a file move\'s source version and a new destination; a folder move checks none', async () => {
    await write('alice', 'a.md');
    const read = objects.etagOf(key('a.md'))!;
    await write('bob', 'a.md');
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'a.md', to: 'b.md', ifMatch: read } })).status).toBe(412);
    expect(objects.files.has(key('b.md'))).toBe(false);
    const now = objects.etagOf(key('a.md'))!;
    await write('alice', 'c.md');
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'a.md', to: 'c.md', ifMatch: now, ifNoneMatch: '*' } })).body.code).toBe('changed');
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'a.md', to: 'b.md', ifMatch: now } })).status).toBe(200);
    expect(objects.copies.at(-1)).toEqual({ from: key('a.md'), to: key('b.md'), sourceIfMatch: now });
    expect((await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'dir/', to: 'other/', ifMatch: now } })).body.code).toBe('invalid_condition');
  });

  it('checks a single file\'s delete; a folder delete checks none', async () => {
    await write('alice', 'a.md');
    const read = objects.etagOf(key('a.md'))!;
    await write('bob', 'a.md');
    const r = await call('DELETE', `/assets/files?path=a.md&ifMatch=${encodeURIComponent(read)}`, { as: 'alice' });
    expect(r.status).toBe(412);
    expect(objects.files.has(key('a.md'))).toBe(true);
    expect((await call('DELETE', `/assets/files?path=a.md&ifMatch=${encodeURIComponent(objects.etagOf(key('a.md'))!)}`, { as: 'alice' })).status).toBe(200);
    expect((await call('DELETE', `/assets/files?path=dir/&recursive=1&ifMatch=${encodeURIComponent(read)}`, { as: 'alice' })).body.code).toBe('invalid_condition');
  });

  it('a write with no condition is unconditional, as before', async () => {
    await write('alice', 'a.md');
    await write('bob', 'a.md');
    expect((await write('alice', 'a.md')).status).toBe(200);
  });
});

describe('sharing a file', () => {
  let s: { id: string; name: string };
  const share = (as: string, path = 'docs/a.md', box?: string) => call('PUT', '/assets/files/share', { as, box, body: { path } });
  const unshare = (as: string, path = 'docs/a.md', box?: string) => call('DELETE', `/assets/files/share?path=${encodeURIComponent(path)}`, { as, box });

  beforeEach(async () => {
    s = await createSpace();
    objects.put(`${s.id}/docs/a.md`, 1, 'text/markdown');
    objects.put(`${s.id}/docs/b.md`, 1, 'text/markdown');
    await call('POST', '/assets/members', { as: 'alice', body: { email: 'bob@example.com', role: 'viewer' } });
  });

  it('shares and unshares one file, once each in the audit, and shows it in the view and the tree', async () => {
    expect((await share('alice')).body).toMatchObject({ shared: true, sharedBy: { displayName: 'alice' } });
    expect((await share('alice')).status).toBe(200);
    const viewed = await call('POST', '/assets/files/download', { as: 'alice', body: { path: 'docs/a.md', view: true } });
    expect(viewed.body.share).toMatchObject({ shared: true, canShare: true });
    const tree = await call('GET', '/assets/tree?prefix=docs/', { as: 'alice' });
    expect(tree.body.files.map((f: { path: string; shared?: boolean }) => [f.path, f.shared ?? false])).toEqual([['docs/a.md', true], ['docs/b.md', false]]);
    expect((await unshare('alice')).body).toEqual({ shared: false });
    expect((await unshare('alice')).status).toBe(200);
    expect(store.eventRows.filter(e => e.action.startsWith('file.') && e.action.includes('share')).map(e => [e.action, e.path]))
      .toEqual([['file.share', 'docs/a.md'], ['file.unshare', 'docs/a.md']]);
  });

  it('refuses a viewer, a read-only space, a missing file and a folder', async () => {
    expect((await share('bob')).status).toBe(403);
    const viewed = await call('POST', '/assets/files/download', { as: 'bob', body: { path: 'docs/a.md', view: true } });
    expect(viewed.body.share).toEqual({ shared: false, canShare: false });
    expect((await share('alice', 'docs/nope.md')).body.code).toBe('file_not_found');
    expect((await share('alice', 'docs/')).status).toBe(400);
    store.spaces.get(s.id)!.readOnlyAt = new Date();
    expect((await share('alice')).body.code).toBe('read_only');
    expect(store.shareRows).toEqual([]);
  });

  describe('from a box', () => {
    beforeEach(async () => {
      await call('POST', '/assets/boxes', { as: 'alice', body: { box: 'alice-box' } });
      objects.put(`${s.id}/notes.md`, 1, 'text/markdown');
    });

    it('shares and unshares any file, as its owner, with the box in the audit', async () => {
      expect((await share('alice', 'docs/a.md', 'alicebox')).body).toMatchObject({ shared: true, sharedBy: { displayName: 'alice' } });
      expect((await share('alice', 'notes.md', 'alicebox')).status).toBe(200);
      expect(store.shareRows.map(r => [r.path, r.sharedById])).toEqual([['docs/a.md', 'alice'], ['notes.md', 'alice']]);
      expect((await unshare('alice', 'notes.md', 'alicebox')).body).toEqual({ shared: false });
      expect(store.shareRows.map(r => r.path)).toEqual(['docs/a.md']);
      expect(store.eventRows.filter(e => e.action.includes('share')).map(e => [e.action, e.path, e.actorUserId, e.actorInstanceId]))
        .toEqual([
          ['file.share', 'docs/a.md', 'alice', 'alicebox'],
          ['file.share', 'notes.md', 'alice', 'alicebox'],
          ['file.unshare', 'notes.md', 'alice', 'alicebox'],
        ]);
      const viewed = await call('POST', '/assets/files/download', { as: 'alice', box: 'alicebox', body: { path: 'docs/a.md', view: true } });
      expect(viewed.body.share).toMatchObject({ shared: true, canShare: true });
    });

    it('unshares a file a person shared, as a person can', async () => {
      await share('alice', 'notes.md');
      expect((await unshare('alice', 'notes.md', 'alicebox')).body).toEqual({ shared: false });
      expect(store.shareRows).toEqual([]);
    });

    it('keeps every other check: editor, a box with access, a read-only space, a missing file, the kill switch', async () => {
      await call('PATCH', '/assets/members/bob', { as: 'alice', body: { role: 'editor' } });
      expect((await call('POST', '/assets/boxes', { as: 'bob', body: { box: 'bob-box' } })).status).toBe(201);
      await call('PATCH', '/assets/members/bob', { as: 'alice', body: { role: 'viewer' } });
      expect((await call('GET', '/assets/tree', { as: 'bob', box: 'bobbox' })).status).toBe(200);
      expect((await share('bob', 'notes.md', 'bobbox')).body.code).toBe('forbidden');
      expect((await unshare('bob', 'notes.md', 'bobbox')).status).toBe(403);
      store.addBox('stray', 'alice', 'stray-box');
      expect((await share('alice', 'notes.md', 'stray')).status).toBe(404);
      expect((await share('alice', 'nope.md', 'alicebox')).body.code).toBe('file_not_found');
      process.env.SPACE_FILE_SHARING_DISABLED = '1';
      try {
        expect((await share('alice', 'notes.md', 'alicebox')).body.code).toBe('sharing_off');
      } finally {
        delete process.env.SPACE_FILE_SHARING_DISABLED;
      }
      store.spaces.get(s.id)!.readOnlyAt = new Date();
      expect((await share('alice', 'notes.md', 'alicebox')).body.code).toBe('read_only');
      expect(store.shareRows).toEqual([]);
    });

    it('lets a non-member open the file it shared through the link, until the box unshares it', async () => {
      const link = `${origin}/termag/files/assets/notes.md`;
      const open = () => fetch(link, { headers: { 'x-user': 'carol' }, redirect: 'manual' });
      expect((await open()).status).toBe(404);
      await share('alice', 'notes.md', 'alicebox');
      const r = await open();
      expect(r.status).toBe(302);
      expect(r.headers.get('location')).toBe(`https://s3.test/get/${s.id}/notes.md`);
      expect(store.eventRows.filter(e => e.action === 'file.get').at(-1)).toMatchObject({ actorUserId: 'carol', via: 'share', path: 'notes.md' });
      await unshare('alice', 'notes.md', 'alicebox');
      expect((await open()).status).toBe(404);
    });
  });

  it('refuses a new share with the kill switch on, but still lets a file be made private', async () => {
    await share('alice');
    process.env.SPACE_FILE_SHARING_DISABLED = '1';
    try {
      expect((await share('alice', 'docs/b.md')).body.code).toBe('sharing_off');
      expect((await unshare('alice')).body).toEqual({ shared: false });
    } finally {
      delete process.env.SPACE_FILE_SHARING_DISABLED;
    }
  });

  it('drops the share when the file is deleted or moved, so the new path starts private', async () => {
    objects.put(`${s.id}/c.md`, 1, 'text/markdown');
    await share('alice');
    await share('alice', 'docs/b.md');
    await share('alice', 'c.md');
    await call('POST', '/assets/files/move', { as: 'alice', body: { from: 'docs/', to: 'old/' } });
    expect([...await store.sharedPaths(s.id)]).toEqual(['c.md']);
    await call('DELETE', '/assets/files?path=c.md', { as: 'alice' });
    expect(store.shareRows).toEqual([]);
  });
});

describe('moving a file to another space (files/move-to)', () => {
  let project: { id: string; name: string };
  let mine: { id: string; name: string };
  beforeEach(async () => {
    project = await createSpace('alice-site');
    mine = await createSpace('alice-my-files');
    uploadsSigned.length = 0;
    filesMoved.length = 0;
    moveToOn = true;
  });

  it('is behind project-files-enabled: off, a 404 that moves nothing', async () => {
    objects.put(`${project.id}/a.md`, 1);
    moveToOn = false;
    expect(await moveTo({ path: 'a.md', toSpace: 'alice-my-files' })).toMatchObject({ status: 404, body: { code: 'project_files_disabled' } });
    expect(objects.files.has(`${project.id}/a.md`)).toBe(true);
  });
  const moveTo = (body: Record<string, unknown>, as = 'alice', from = 'alice-site') => call('POST', `/${from}/files/move-to`, { as, body });

  it('copies it into the other space at the same path, deletes it here, and says where it went', async () => {
    objects.put(`${project.id}/shots/run.png`, 7);
    const r = await moveTo({ path: 'shots/run.png', toSpace: 'alice-my-files' });
    expect(r).toMatchObject({ status: 200, body: { ok: true, moved: 1, to: { space: 'alice-my-files', path: 'shots/run.png' } } });
    expect([...objects.files.keys()]).toEqual([`${mine.id}/shots/run.png`]);
    // A put there once it has landed, then a removal here once it's gone, for the history and the live views.
    expect(store.eventRows.slice(-2).map(e => [e.spaceId, e.action, e.path, e.note])).toEqual([
      [mine.id, 'file.put', 'shots/run.png', 'moved from alice-site:shots/run.png'],
      [project.id, 'file.rm', 'shots/run.png', 'moved to alice-my-files:shots/run.png'],
    ]);
    expect(filesMoved).toEqual([{ caller: { kind: 'user', userId: 'alice' }, fromSpaceId: project.id, toSpaceId: mine.id, saved: null }]);
    // To another path, if asked.
    objects.put(`${project.id}/a.md`, 1);
    expect((await moveTo({ path: 'a.md', toSpace: 'alice-my-files', toPath: 'notes/a.md' })).body.to).toEqual({ space: 'alice-my-files', path: 'notes/a.md' });
  });

  it('asks before overwriting: 409 exists, then force replaces it', async () => {
    objects.put(`${project.id}/shots/run.png`, 7);
    objects.put(`${mine.id}/shots/run.png`, 3);
    const r = await moveTo({ path: 'shots/run.png', toSpace: 'alice-my-files' });
    expect(r).toMatchObject({ status: 409, body: { code: 'exists', error: 'alice-my-files already has shots/run.png' } });
    expect(objects.files.has(`${project.id}/shots/run.png`)).toBe(true);
    expect((await moveTo({ path: 'shots/run.png', toSpace: 'alice-my-files', force: true })).status).toBe(200);
    expect(objects.files.has(`${project.id}/shots/run.png`)).toBe(false);
  });

  it('refuses a stale ifMatch with 412, and moves when it is current', async () => {
    objects.put(`${project.id}/a.md`, 1);
    const read = objects.etagOf(`${project.id}/a.md`)!;
    objects.put(`${project.id}/a.md`, 2);
    expect((await moveTo({ path: 'a.md', toSpace: 'alice-my-files', ifMatch: read })).status).toBe(412);
    expect(objects.files.has(`${mine.id}/a.md`)).toBe(false);
    const now = objects.etagOf(`${project.id}/a.md`)!;
    expect((await moveTo({ path: 'a.md', toSpace: 'alice-my-files', ifMatch: now })).status).toBe(200);
  });

  it('needs editor on both: a space the caller has no role in is a 404, a viewer\'s a 403', async () => {
    objects.put(`${project.id}/a.md`, 1);
    await createSpace('bob-space', 'bob');
    expect((await moveTo({ path: 'a.md', toSpace: 'bob-space' })).status).toBe(404);
    expect((await moveTo({ path: 'a.md', toSpace: 'nope' })).status).toBe(404);
    await call('POST', '/bob-space/members', { as: 'bob', body: { email: 'alice@example.com', role: 'viewer' } });
    expect((await moveTo({ path: 'a.md', toSpace: 'bob-space' })).status).toBe(403);
    // Bob can't move Alice's file anywhere: he has no role in her space.
    expect((await moveTo({ path: 'a.md', toSpace: 'bob-space' }, 'bob')).status).toBe(404);
    expect(objects.files.has(`${project.id}/a.md`)).toBe(true);
  });

  it('drops the old path\'s share link, as a move within a space does', async () => {
    objects.put(`${project.id}/a.png`, 1);
    expect((await call('PUT', '/alice-site/files/share', { as: 'alice', body: { path: 'a.png' } })).status).toBe(200);
    await moveTo({ path: 'a.png', toSpace: 'alice-my-files' });
    expect(await store.fileShare(project.id, 'a.png')).toBeNull();
    expect(await store.fileShare(mine.id, 'a.png')).toBeNull();
  });

  it('charges the target\'s quota, and refuses a move it can\'t hold', async () => {
    objects.put(`${project.id}/big.bin`, 50);
    store.spaces.get(mine.id)!.quotaBytes = 40n;
    const r = await moveTo({ path: 'big.bin', toSpace: 'alice-my-files' });
    expect(r.status).toBe(413);
    expect(objects.files.has(`${project.id}/big.bin`)).toBe(true);
    store.spaces.get(mine.id)!.quotaBytes = 1000n;
    expect((await moveTo({ path: 'big.bin', toSpace: 'alice-my-files' })).status).toBe(200);
    expect(store.spaces.get(mine.id)!.usedBytes).toBe(50n);
  });

  it('refuses the same space, a missing file, and a space\'s memory', async () => {
    objects.put(`${project.id}/.termag/memory/x.md`, 1);
    expect((await moveTo({ path: 'a.md', toSpace: 'alice-site' })).body.code).toBe('same_space');
    expect((await moveTo({ path: 'gone.md', toSpace: 'alice-my-files' })).status).toBe(404);
    expect((await moveTo({ path: '.termag/memory/x.md', toSpace: 'alice-my-files' })).body.code).toBe('memory_path');
    expect((await moveTo({ path: 'x.md', toSpace: 'alice-my-files', toPath: '.termag/x.md' })).body.code).toBe('memory_path');
    expect((await moveTo({ path: 'a.md' })).body.code).toBe('invalid_space');
  });

  it('refuses a destination that appeared after the check, as S3 does at the copy (Devin, #1832)', async () => {
    objects.put(`${project.id}/draft.md`, 1);
    objects.beforeCopyWrite = to => { objects.put(to, 9); };
    const r = await moveTo({ path: 'draft.md', toSpace: 'alice-my-files' });
    objects.beforeCopyWrite = null;
    expect(r).toMatchObject({ status: 409, body: { code: 'exists' } });
    expect(objects.files.has(`${project.id}/draft.md`)).toBe(true);
    expect(objects.files.get(`${mine.id}/draft.md`)!.size).toBe(9);
    expect(filesMoved).toEqual([]);
  });

  it('keeps a write that landed after the copy: 409 changed_while_moving, the newer version stays here (Devin, #1832)', async () => {
    objects.put(`${project.id}/a.md`, 1);
    objects.beforeConditionalDelete = key => { objects.put(key, 2); };
    const r = await moveTo({ path: 'a.md', toSpace: 'alice-my-files' });
    objects.beforeConditionalDelete = null;
    expect(r).toMatchObject({ status: 409, body: { code: 'changed_while_moving', to: { space: 'alice-my-files', path: 'a.md' } } });
    expect(objects.files.get(`${project.id}/a.md`)!.size).toBe(2);
    expect(objects.files.get(`${mine.id}/a.md`)!.size).toBe(1);
    expect(store.eventRows.some(e => e.spaceId === project.id && e.action === 'file.rm')).toBe(false);
    expect(filesMoved).toEqual([]);
  });

  it('says so when the source can\'t be removed: ok false, both copies there, nothing says it left (Devin, #1832)', async () => {
    objects.put(`${project.id}/r.pdf`, 1);
    expect((await call('PUT', '/alice-site/files/share', { as: 'alice', body: { path: 'r.pdf' } })).status).toBe(200);
    objects.deleteRefusal = 'failed';
    const r = await moveTo({ path: 'r.pdf', toSpace: 'alice-my-files' });
    objects.deleteRefusal = null;
    expect(r).toMatchObject({ status: 200, body: { ok: false, moved: 0, failed: ['r.pdf'] } });
    expect(objects.files.has(`${project.id}/r.pdf`)).toBe(true);
    expect(await store.fileShare(project.id, 'r.pdf')).not.toBeNull();
    expect(store.eventRows.some(e => e.spaceId === project.id && e.action === 'file.rm')).toBe(false);
    expect(filesMoved).toEqual([]);
  });

  it('won\'t force a file over a shared one: 409 destination_shared, the share and both files as they were (Devin, #1832)', async () => {
    objects.put(`${project.id}/p.png`, 1);
    objects.put(`${mine.id}/p.png`, 2);
    expect((await call('PUT', '/alice-my-files/files/share', { as: 'alice', body: { path: 'p.png' } })).status).toBe(200);
    const r = await moveTo({ path: 'p.png', toSpace: 'alice-my-files', force: true });
    expect(r).toMatchObject({ status: 409, body: { code: 'destination_shared', space: 'alice-my-files', path: 'p.png' } });
    // Refused before the charge: the target's quota holds nothing for it (Bugbot, #1832).
    expect(store.spaces.get(mine.id)!.usedBytes).toBe(0n);
    expect(objects.files.get(`${mine.id}/p.png`)!.size).toBe(2);
    expect(objects.files.has(`${project.id}/p.png`)).toBe(true);
    expect((await store.fileShare(mine.id, 'p.png'))?.sharedById).toBe('alice');
    // Made private, it can be replaced.
    await call('DELETE', '/alice-my-files/files/share?path=p.png', { as: 'alice' });
    expect((await moveTo({ path: 'p.png', toSpace: 'alice-my-files', force: true })).status).toBe(200);
  });

  it('tells files.moved who saved it last and when, from a box or a person', async () => {
    await call('POST', '/alice-site/boxes', { as: 'alice', body: { box: 'alice-box' } });
    const up = await call('POST', '/alice-site/files/upload', { as: 'alice', box: 'alicebox', body: { path: 'shot.png', size: 4, chosen: 'default' } });
    expect(up.status).toBe(200);
    expect(uploadsSigned.at(-1)).toMatchObject({ spaceId: project.id, path: 'shot.png', chosen: 'default' });
    objects.put(`${project.id}/shot.png`, 4);
    await call('POST', '/alice-site/files/uploaded', { as: 'alice', box: 'alicebox', body: { path: 'shot.png' } });
    await moveTo({ path: 'shot.png', toSpace: 'alice-my-files' });
    expect(filesMoved.at(-1)).toMatchObject({ fromSpaceId: project.id, toSpaceId: mine.id, saved: { byBox: true } });
    expect(filesMoved.at(-1)!.saved!.at).toBeInstanceOf(Date);
    // An upload that names no choice says so as null.
    await call('POST', '/alice-site/files/upload', { as: 'alice', body: { path: 'b.md', size: 1 } });
    expect(uploadsSigned.at(-1)).toMatchObject({ path: 'b.md', chosen: null });
  });
});


describe('copying a space\'s files into another (files/copy-to)', () => {
  let team: { id: string; name: string };
  let files: { id: string; name: string };
  beforeEach(async () => {
    team = await createSpace('termag-general', 'bob');
    files = await createSpace('alice-termag');
    await call('POST', '/termag-general/members', { as: 'bob', body: { email: 'alice@example.com', role: 'viewer' } });
    moveToOn = true;
  });
  const copyTo = (body: Record<string, unknown>, as = 'alice', from = 'termag-general', box?: string) =>
    call('POST', `/${from}/files/copy-to`, { as, body, ...(box ? { box } : {}) });
  const keysIn = (id: string) => [...objects.files.keys()].filter(k => k.startsWith(`${id}/`)).map(k => k.slice(id.length + 1)).sort();

  it('is behind project-files-enabled, for a person only: off a 404, from a box a 403, nothing copied', async () => {
    objects.put(`${team.id}/a.md`, 1);
    moveToOn = false;
    expect(await copyTo({ toSpace: 'alice-termag' })).toMatchObject({ status: 404, body: { code: 'project_files_disabled' } });
    moveToOn = true;
    expect(await copyTo({ toSpace: 'alice-termag' }, 'alice', 'termag-general', 'alicebox')).toMatchObject({ status: 403, body: { code: 'box_credential' } });
    expect(keysIn(files.id)).toEqual([]);
  });

  it('counts first: the files, their bytes, how many are already there, and the memory it leaves', async () => {
    objects.put(`${team.id}/plans/a.md`, 3);
    objects.put(`${team.id}/b.png`, 5);
    objects.put(`${team.id}/.termag/memory/x.md`, 1);
    objects.put(`${files.id}/b.png`, 9);
    expect(await copyTo({ toSpace: 'alice-termag', dryRun: true })).toMatchObject({ status: 200, body: { files: 2, bytes: 8, existing: 1, memory: 1 } });
    expect(keysIn(files.id)).toEqual(['b.png']);
  });

  it('copies to the same paths, skips one already there without replacing it, and leaves the source as it was', async () => {
    objects.put(`${team.id}/plans/a.md`, 3);
    objects.put(`${team.id}/b.png`, 5);
    objects.put(`${team.id}/.termag/memory/x.md`, 1);
    objects.put(`${files.id}/b.png`, 9);
    const r = await copyTo({ toSpace: 'alice-termag' });
    expect(r).toMatchObject({ status: 200, body: { copied: 1, skipped: [{ path: 'b.png', reason: 'exists' }], total: 2, done: true, after: 'plans/a.md' } });
    expect(keysIn(files.id)).toEqual(['b.png', 'plans/a.md']);
    expect(objects.files.get(`${files.id}/b.png`)!.size).toBe(9);
    expect(keysIn(team.id)).toEqual(['.termag/memory/x.md', 'b.png', 'plans/a.md']);
    expect(store.eventRows.filter(e => e.spaceId === files.id).map(e => [e.action, e.path, e.note])).toEqual([
      ['file.put', 'plans/a.md', 'copied from termag-general:plans/a.md'],
    ]);
    expect(store.eventRows.some(e => e.spaceId === team.id && e.action !== 'space.create' && e.action !== 'member.add')).toBe(false);
  });

  it('is safe to run twice: the second copies nothing and skips everything', async () => {
    objects.put(`${team.id}/a.md`, 1);
    objects.put(`${team.id}/b.md`, 1);
    expect((await copyTo({ toSpace: 'alice-termag' })).body).toMatchObject({ copied: 2, done: true });
    const again = await copyTo({ toSpace: 'alice-termag' });
    expect(again.body).toMatchObject({ copied: 0, done: true });
    expect(again.body.skipped.map((s: { reason: string }) => s.reason)).toEqual(['exists', 'exists']);
    expect(keysIn(files.id)).toEqual(['a.md', 'b.md']);
  });

  it(`goes ${COPY_PAGE} files a request in path order, resuming after the last one`, async () => {
    for (let i = 0; i < COPY_PAGE + 5; i++) objects.put(`${team.id}/f${String(i).padStart(3, '0')}.md`, 1);
    const first = await copyTo({ toSpace: 'alice-termag' });
    expect(first.body).toMatchObject({ copied: COPY_PAGE, total: COPY_PAGE + 5, done: false, after: `f${String(COPY_PAGE - 1).padStart(3, '0')}.md` });
    const second = await copyTo({ toSpace: 'alice-termag', after: first.body.after });
    expect(second.body).toMatchObject({ copied: 5, done: true });
    expect(keysIn(files.id)).toHaveLength(COPY_PAGE + 5);
  });

  it('skips a file written there during the copy (S3 If-None-Match), keeping the one written', async () => {
    objects.put(`${team.id}/a.md`, 1);
    objects.beforeCopyWrite = to => { objects.put(to, 7); };
    const r = await copyTo({ toSpace: 'alice-termag' });
    objects.beforeCopyWrite = null;
    expect(r.body).toMatchObject({ copied: 0, skipped: [{ path: 'a.md', reason: 'exists' }] });
    expect(objects.files.get(`${files.id}/a.md`)!.size).toBe(7);
  });

  it('copies only the version it listed and charged: one replaced meanwhile is skipped as changed, then taken next run (Devin, #1945)', async () => {
    objects.put(`${team.id}/report.bin`, 1);
    const copy = objects.copy.bind(objects);
    let replaced = false;
    objects.copy = async (from, to, o) => {
      if (!replaced && from === `${team.id}/report.bin`) { replaced = true; objects.put(from, 50); }
      return copy(from, to, o);
    };
    const r = await copyTo({ toSpace: 'alice-termag' });
    expect(r.body).toMatchObject({ copied: 0, skipped: [{ path: 'report.bin', reason: 'changed' }] });
    expect(keysIn(files.id)).toEqual([]);
    const again = await copyTo({ toSpace: 'alice-termag' });
    objects.copy = copy;
    expect(again.body).toMatchObject({ copied: 1, skipped: [] });
    expect(objects.files.get(`${files.id}/report.bin`)!.size).toBe(50);
    // Charged at the size it copied: the first run's 1 byte is a hold that lapses, never what landed.
    expect(store.eventRows.filter(e => e.spaceId === files.id).map(e => [e.path, e.bytes])).toEqual([['report.bin', 50]]);
  });

  it('never lists the target during a copy, so filling it past the cap can\'t stop one (Bugbot, #1945)', async () => {
    objects.put(`${team.id}/a.md`, 1);
    const list = objects.list.bind(objects);
    const listed: string[] = [];
    objects.list = async (prefix, o) => { listed.push(prefix); return list(prefix, o); };
    expect((await copyTo({ toSpace: 'alice-termag' })).body).toMatchObject({ copied: 1 });
    objects.list = list;
    expect(listed.every(p => p.startsWith(`${team.id}/`))).toBe(true);
  });

  it('counts the files already there as not known when the target is too big to list', async () => {
    objects.put(`${team.id}/a.md`, 1);
    for (let i = 0; i <= 10_000; i++) objects.put(`${files.id}/n/${i}.md`, 0);
    expect((await copyTo({ toSpace: 'alice-termag', dryRun: true })).body).toEqual({ files: 1, bytes: 1, existing: null, memory: 0 });
  });

  it('charges the target for what it copies, and a page it can\'t hold copies nothing', async () => {
    objects.put(`${team.id}/big.bin`, 50);
    store.spaces.get(files.id)!.quotaBytes = 40n;
    expect((await copyTo({ toSpace: 'alice-termag' })).status).toBe(413);
    expect(keysIn(files.id)).toEqual([]);
    store.spaces.get(files.id)!.quotaBytes = 1000n;
    expect((await copyTo({ toSpace: 'alice-termag' })).body).toMatchObject({ copied: 1 });
    expect(store.spaces.get(files.id)!.usedBytes).toBe(50n);
  });

  it('needs read here and editor there: no role is a 404, a viewer target a 403, the same space a 400', async () => {
    objects.put(`${team.id}/a.md`, 1);
    await createSpace('carol-notes', 'carol');
    expect((await copyTo({ toSpace: 'alice-termag' }, 'alice', 'carol-notes')).status).toBe(404);
    expect((await copyTo({ toSpace: 'carol-notes' })).status).toBe(404);
    // Alice only views termag-general: she can copy out of it, never into it.
    expect((await copyTo({ toSpace: 'termag-general' }, 'alice', 'alice-termag')).status).toBe(403);
    expect((await copyTo({ toSpace: 'alice-termag' }, 'alice', 'alice-termag')).body.code).toBe('same_space');
    expect((await copyTo({})).body.code).toBe('invalid_space');
    expect((await copyTo({ toSpace: 'alice-termag', after: 7 })).body.code).toBe('invalid_after');
    expect(keysIn(files.id)).toEqual([]);
  });
});

describe('moving a project\'s sessions with the space\'s memory (sessions/move-to)', () => {
  let old: { id: string; name: string };
  let files: { id: string; name: string };
  /** The sessions by space, as the fake database holds them: the project's own in `old` until they move. */
  let inSpace: Map<string, number>;
  let moveCalls: Array<[string, string, string, string]>;
  beforeEach(async () => {
    old = await createSpace('jo-space');
    files = await createSpace('alice-termag');
    moveToOn = true;
    inSpace = new Map([[old.id, 3]]);
    moveCalls = [];
    sessionMoves = {
      project: async (userId, id) => (userId === 'alice' && id === 'up1' ? { id: 'up1', name: 'termag', filesSpaceId: files.id } : null),
      count: async (_u, _p, from) => ({ sessions: inSpace.get(from) ?? 0, stay: { otherProjects: 2, automationRuns: 1, otherPeople: 0 } }),
      move: async (userId, p, from, to) => {
        moveCalls.push([userId, p, from, to]);
        const n = inSpace.get(from) ?? 0;
        inSpace.set(from, 0);
        inSpace.set(to, (inSpace.get(to) ?? 0) + n);
        return n;
      },
    };
  });
  const moveTo = (body: Record<string, unknown>, as = 'alice', from = 'jo-space', box?: string) =>
    call('POST', `/${from}/sessions/move-to`, { as, body: { userProject: 'up1', toSpace: 'alice-termag', ...body }, ...(box ? { box } : {}) });
  const keysIn = (id: string) => [...objects.files.keys()].filter(k => k.startsWith(`${id}/`)).map(k => k.slice(id.length + 1)).sort();

  it('is behind project-files-enabled, for a person only: off a 404, from a box a 403, nothing moved', async () => {
    moveToOn = false;
    expect(await moveTo({})).toMatchObject({ status: 404, body: { code: 'project_files_disabled' } });
    moveToOn = true;
    expect(await moveTo({}, 'alice', 'jo-space', 'alicebox')).toMatchObject({ status: 403, body: { code: 'box_credential' } });
    expect(moveCalls).toEqual([]);
  });

  it('needs the caller to own both spaces: an editor of either is refused, someone with no role gets a 404', async () => {
    const team = await createSpace('team-space', 'bob');
    await call('POST', '/team-space/members', { as: 'bob', body: { email: 'alice@example.com', role: 'editor' } });
    expect((await moveTo({}, 'alice', 'team-space')).status).toBe(403);
    expect((await moveTo({ toSpace: 'team-space' })).status).toBe(403);
    expect((await moveTo({}, 'carol')).status).toBe(404);
    expect(moveCalls).toEqual([]);
    void team;
  });

  it("lets a team project's editor move their sessions into its Project files, where they're an editor, and nowhere else they don't own (Devin)", async () => {
    const teamFiles = await createSpace('bob-termag', 'bob');
    await call('POST', '/bob-termag/members', { as: 'bob', body: { email: 'alice@example.com', role: 'editor' } });
    const other = await createSpace('bob-other', 'bob');
    await call('POST', '/bob-other/members', { as: 'bob', body: { email: 'alice@example.com', role: 'editor' } });
    sessionMoves!.project = async (userId, id) => (userId === 'alice' && id === 'up1' ? { id: 'up1', name: 'termag', filesSpaceId: teamFiles.id } : null);
    expect(await moveTo({ toSpace: 'bob-termag', dryRun: true })).toMatchObject({ status: 200, body: { sessions: 3 } });
    expect(await moveTo({ toSpace: 'bob-termag' })).toMatchObject({ status: 200, body: { moved: 3 } });
    expect(moveCalls).toEqual([['alice', 'up1', old.id, teamFiles.id]]);
    // A dry run for a space they only edit, which isn't the project's files: still an owner's.
    expect(await moveTo({ toSpace: 'bob-other', dryRun: true })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    // A viewer of the Project files can't.
    await call('PATCH', `/bob-termag/members/alice`, { as: 'bob', body: { role: 'viewer' } });
    expect((await moveTo({ toSpace: 'bob-termag' })).status).toBe(403);
    void other;
  });

  it('moves only into the project\'s own Project files, and only a project of the caller\'s', async () => {
    await createSpace('elsewhere');
    expect(await moveTo({ toSpace: 'elsewhere' })).toMatchObject({ status: 409, body: { code: 'not_project_files' } });
    expect(await moveTo({ userProject: 'up2' })).toMatchObject({ status: 404, body: { code: 'user_project_not_found' } });
    expect(await moveTo({ toSpace: 'jo-space' })).toMatchObject({ status: 400, body: { code: 'same_space' } });
    expect(moveCalls).toEqual([]);
  });

  it('counts first: the sessions it moves, those that stay and why, and what the memory copy would do, changing nothing', async () => {
    objects.put(`${old.id}/.termag/prompt.md`, 4);
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.put(`${old.id}/.termag/memory/b.md`, 1);
    objects.put(`${old.id}/.termag/skills/x/SKILL.md`, 1);
    objects.put(`${old.id}/.termag/automations/r/log.md`, 1);
    objects.put(`${old.id}/notes.md`, 1);
    objects.put(`${files.id}/.termag/memory/b.md`, 2);
    // A dry run may name the space Use as Project files is about to make the project's files.
    await createSpace('next-files');
    expect((await moveTo({ dryRun: true, toSpace: 'next-files' })).status).toBe(200);
    expect(await moveTo({ dryRun: true })).toMatchObject({
      status: 200,
      body: { sessions: 3, stay: { otherProjects: 2, automationRuns: 1, otherPeople: 0 }, memory: { files: 3, copy: 2, keptBoth: 1, same: 0 } },
    });
    expect(keysIn(files.id)).toEqual(['.termag/memory/b.md']);
    expect(moveCalls).toEqual([]);
  });

  it('copies the memory without replacing any, keeps both on a clash, moves the sessions, and leaves the source as it was', async () => {
    objects.put(`${old.id}/.termag/prompt.md`, 4);
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.put(`${old.id}/.termag/memory/b.md`, 1);
    objects.put(`${old.id}/.termag/skills/x/SKILL.md`, 1);
    objects.put(`${files.id}/.termag/prompt.md`, 9);
    objects.put(`${files.id}/.termag/memory/b.md`, 2);
    const before = keysIn(old.id);
    const r = await moveTo({});
    expect(r).toMatchObject({ status: 200, body: { moved: 3, memory: { copied: 1, keptBoth: 2, same: 0, skipped: [] } } });
    expect(keysIn(files.id)).toEqual([
      '.termag/memory/a.md', '.termag/memory/b-from-jo-space.md', '.termag/memory/b.md', '.termag/memory/prompt-from-jo-space.md', '.termag/prompt.md',
    ]);
    expect(objects.files.get(`${files.id}/.termag/prompt.md`)!.size).toBe(9);
    expect(objects.files.get(`${files.id}/.termag/memory/b.md`)!.size).toBe(2);
    expect(keysIn(old.id)).toEqual(before);
    expect(moveCalls).toEqual([['alice', 'up1', old.id, files.id]]);
    const copyRecord = (path: string, from: string) => JSON.stringify({ s: old.id, p: from, e: objects.etagOf(`${old.id}/${from}`), d: objects.etagOf(`${files.id}/${path}`) });
    expect(store.eventRows.filter(e => e.spaceId === files.id && e.action !== 'space.create').map(e => [e.action, e.path, e.note])).toEqual([
      ['file.put', '.termag/memory/a.md', 'copied from jo-space:.termag/memory/a.md'],
      ['memory.copy', '.termag/memory/a.md', copyRecord('.termag/memory/a.md', '.termag/memory/a.md')],
      ['file.put', '.termag/memory/b-from-jo-space.md', 'copied from jo-space:.termag/memory/b.md'],
      ['memory.copy', '.termag/memory/b-from-jo-space.md', copyRecord('.termag/memory/b-from-jo-space.md', '.termag/memory/b.md')],
      ['file.put', '.termag/memory/prompt-from-jo-space.md', 'copied from jo-space:.termag/prompt.md'],
      ['memory.copy', '.termag/memory/prompt-from-jo-space.md', copyRecord('.termag/memory/prompt-from-jo-space.md', '.termag/prompt.md')],
      ['session.move', 'jo-space -> alice-termag', '3 sessions of termag'],
    ]);
    expect(store.eventRows.filter(e => e.spaceId === old.id && e.action === 'session.move')).toHaveLength(1);
    expect(store.eventRows.some(e => e.spaceId === old.id && e.action.startsWith('file.'))).toBe(false);
  });

  it('is safe to run again: nothing copied or moved twice', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.put(`${old.id}/.termag/memory/b.md`, 1);
    objects.put(`${files.id}/.termag/memory/b.md`, 2);
    expect((await moveTo({})).body).toMatchObject({ moved: 3, memory: { copied: 1, keptBoth: 1 } });
    const files1 = keysIn(files.id);
    expect((await moveTo({ dryRun: true })).body).toMatchObject({ sessions: 0, memory: { files: 2, copy: 0, keptBoth: 0, same: 2 } });
    expect((await moveTo({})).body).toMatchObject({ moved: 0, memory: { copied: 0, keptBoth: 0, same: 2, skipped: [] } });
    expect(keysIn(files.id)).toEqual(files1);
    expect(store.eventRows.filter(e => e.action === 'session.move')).toHaveLength(2);
  });

  it('counts a copy as there only while it is unchanged: one edited there since keeps both, one deleted comes back (Devin, Bugbot, #2047)', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    await moveTo({});
    objects.put(`${files.id}/.termag/memory/a.md`, 5);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ copy: 0, keptBoth: 1, same: 0 });
    objects.files.delete(`${files.id}/.termag/memory/a.md`);
    expect((await moveTo({})).body.memory).toMatchObject({ copied: 1, keptBoth: 0, same: 0 });
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ copy: 0, keptBoth: 0, same: 1 });
  });

  it('never takes a person\'s note as proof of a copy: an upload noted "copied from" is no memory.copy (security review, #2047)', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    await store.recordEvent({ spaceId: files.id, actorUserId: 'bob', action: 'file.put', path: '.termag/memory/x.md', note: 'copied from jo-space:.termag/memory/a.md' });
    expect((await moveTo({})).body.memory).toMatchObject({ copied: 1, same: 0 });
    expect(keysIn(files.id)).toEqual(['.termag/memory/a.md']);
  });

  it('never lands two memories on one path: a clashing prompt.md and memory/prompt.md, and a taken beside path, each get their own (Bugbot, Devin, #2047)', async () => {
    objects.put(`${old.id}/.termag/prompt.md`, 4);
    objects.put(`${old.id}/.termag/memory/prompt.md`, 3);
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.put(`${files.id}/.termag/prompt.md`, 9);
    objects.put(`${files.id}/.termag/memory/prompt.md`, 8);
    objects.put(`${files.id}/.termag/memory/a.md`, 2);
    // Someone's own memory already at the first beside path: kept, and the copy takes the next.
    objects.put(`${files.id}/.termag/memory/a-from-jo-space.md`, 6);
    expect((await moveTo({ dryRun: true })).body.memory).toEqual({ files: 3, copy: 0, keptBoth: 3, same: 0, notLoaded: 0, pushedOut: 0, skipped: [] });
    expect((await moveTo({})).body.memory).toMatchObject({ copied: 0, keptBoth: 3, skipped: [] });
    expect(keysIn(files.id)).toEqual([
      '.termag/memory/a-from-jo-space-2.md', '.termag/memory/a-from-jo-space.md', '.termag/memory/a.md',
      '.termag/memory/prompt-from-jo-space-2.md', '.termag/memory/prompt-from-jo-space.md', '.termag/memory/prompt.md', '.termag/prompt.md',
    ]);
    expect(objects.files.get(`${files.id}/.termag/memory/a-from-jo-space.md`)!.size).toBe(6);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ copy: 0, keptBoth: 0, same: 3 });
  });

  it('knows its copies over the whole history, past the memory log\'s window (Bugbot, Devin, #2047)', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    await moveTo({});
    for (let i = 0; i < 2100; i++) await store.recordEvent({ spaceId: files.id, actorUserId: 'alice', action: 'file.put', path: `.termag/memory/n${i}.md` });
    expect((await moveTo({})).body.memory).toMatchObject({ copied: 0, keptBoth: 0, same: 1 });
    expect(keysIn(files.id)).toEqual(['.termag/memory/a.md']);
  });

  it('says when a clashing prompt is too big to load as a memory (Devin, #2047)', async () => {
    objects.put(`${old.id}/.termag/prompt.md`, 12 * 1024);
    objects.put(`${files.id}/.termag/prompt.md`, 9);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ keptBoth: 1, notLoaded: 1 });
    objects.put(`${old.id}/.termag/prompt.md`, 4 * 1024);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ keptBoth: 1, notLoaded: 0 });
  });

  it('never copies back a memory the source got from the target while both are unchanged, and does once the original is gone (Devin, Bugbot, #2047)', async () => {
    objects.put(`${files.id}/.termag/memory/a.md`, 1);
    // An earlier move the other way: alice-termag's a.md into jo-space, as Use as Project files and back would.
    sessionMoves = { ...sessionMoves!, project: async () => ({ id: 'up1', name: 'termag', filesSpaceId: old.id }) };
    await call('POST', '/alice-termag/sessions/move-to', { as: 'alice', body: { userProject: 'up1', toSpace: 'jo-space' } });
    expect(keysIn(old.id)).toEqual(['.termag/memory/a.md']);
    sessionMoves = { ...sessionMoves!, project: async () => ({ id: 'up1', name: 'termag', filesSpaceId: files.id }) };
    objects.put(`${old.id}/.termag/memory/b.md`, 1);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ copy: 1, keptBoth: 0, same: 1 });
    // The original deleted from alice-termag: jo-space's copy is the only one, so it goes back.
    objects.files.delete(`${files.id}/.termag/memory/a.md`);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ copy: 2, keptBoth: 0, same: 0 });
  });

  it('records the version its copy made, so an edit landing right after it is not taken for the copy (Devin, #2047)', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.afterCopyWrite = to => { objects.put(to, 9); };
    await moveTo({});
    objects.afterCopyWrite = null;
    expect(objects.files.get(`${files.id}/.termag/memory/a.md`)!.size).toBe(9);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ copy: 0, keptBoth: 1, same: 0 });
  });

  it('counts the target\'s own memories the copies would push out of what loads (Devin, #2047)', async () => {
    const old_ = new Date('2026-01-01T00:00:00Z');
    for (let i = 0; i < 199; i++) objects.put(`${files.id}/.termag/memory/own${String(i).padStart(3, '0')}.md`, 1, 'text/markdown', old_);
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.put(`${old.id}/.termag/memory/b.md`, 1);
    objects.put(`${old.id}/.termag/memory/c.md`, 1);
    // 199 + 3 copies is over the loader's 200: the two oldest of the target's own stop loading.
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ copy: 3, pushedOut: 2 });
    expect((await moveTo({})).body.memory).toMatchObject({ copied: 3, pushedOut: 2 });
  });

  it('lists only loadable memory, so a target with a big folder under memory/ still takes a move (Devin, #2047)', async () => {
    for (let i = 0; i < 1100; i++) objects.put(`${files.id}/.termag/memory/archive/n${i}.md`, 1);
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.put(`${old.id}/.termag/memory/notes/deep.md`, 1);
    expect((await moveTo({ dryRun: true })).body.memory).toMatchObject({ files: 1, copy: 1 });
  });

  it('dry runs count what a run copies, and list what it would leave out (Devin, #2047)', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.put(`${old.id}/.termag/memory/huge.md`, 6 * 1024 * 1024 * 1024);
    const dry = (await moveTo({ dryRun: true })).body.memory;
    expect(dry).toMatchObject({ copy: 1, skipped: [{ path: '.termag/memory/huge.md', reason: 'too_large' }] });
  });

  it('refuses a real run for a project with no Project files yet, as Use as would before its save', async () => {
    sessionMoves = { ...sessionMoves!, project: async () => ({ id: 'up1', name: 'termag', filesSpaceId: null }) };
    expect(await moveTo({})).toMatchObject({ status: 409, body: { code: 'not_project_files' } });
    expect(moveCalls).toEqual([]);
  });

  it('checks the target is still the Project files just before the move, after the copies (Devin, #2047)', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    let reads = 0;
    const first = sessionMoves!;
    sessionMoves = { ...first, project: async (...a) => (++reads === 1 ? first.project(...a) : { id: 'up1', name: 'termag', filesSpaceId: 'another' }) };
    expect(await moveTo({})).toMatchObject({ status: 409, body: { code: 'not_project_files' } });
    expect(moveCalls).toEqual([]);
    // The copies stay, and a re-run (Project files back as they were) finishes the move.
    sessionMoves = first;
    expect((await moveTo({})).body).toMatchObject({ moved: 3, memory: { copied: 0, same: 1 } });
  });

  it('skips a memory written there during the copy (S3 If-None-Match), keeping the one written', async () => {
    objects.put(`${old.id}/.termag/memory/a.md`, 1);
    objects.beforeCopyWrite = to => { objects.put(to, 7); };
    const r = await moveTo({});
    objects.beforeCopyWrite = null;
    expect(r.body).toMatchObject({ moved: 3, memory: { copied: 0, skipped: [{ path: '.termag/memory/a.md', reason: 'exists' }] } });
    expect(objects.files.get(`${files.id}/.termag/memory/a.md`)!.size).toBe(7);
  });
});

describe('the presign rate limit on an over-quota space (the space put storm, F4)', () => {
  // A router of its own with a stopped clock, so the bucket only refills when the test says so
  // and the shared router's callers keep their full rate.
  let limited: Server;
  let limitedBase: string;
  let clock = 0;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    const liveStore = new Proxy({}, { get: (_t, prop) => (store as unknown as Record<string | symbol, unknown>)[prop] && ((...args: unknown[]) => (store as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[prop](...args)) });
    app.use('/api/spaces', spacesRouter({
      store: liveStore as MemorySpaceStore,
      objects: async () => objects,
      caller: r => {
        const user = r.get('x-user');
        if (!user) return null;
        const box = r.get('x-box');
        return (box ? { kind: 'box', userId: user, instanceId: box } : { kind: 'user', userId: user }) satisfies SpaceCaller;
      },
      now: () => clock,
    }));
    await new Promise<void>(resolve => { limited = app.listen(0, '127.0.0.1', () => resolve()); });
    limitedBase = `http://127.0.0.1:${(limited.address() as AddressInfo).port}/api/spaces`;
  });

  afterAll(() => new Promise<void>(resolve => limited.close(() => resolve())));

  async function upload(box: string, path: string) {
    const res = await fetch(`${limitedBase}/assets/files/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': 'alice', 'x-box': box },
      body: JSON.stringify({ path, size: 1 }),
    });
    return { status: res.status, body: await res.json(), retryAfter: res.headers.get('retry-after') };
  }

  async function fullSpace() {
    const s = await createSpace();
    await call('POST', `/${s.name}/boxes`, { as: 'alice', body: { box: 'alice-box' } });
    store.spaces.get(s.id)!.usedBytes = store.spaces.get(s.id)!.quotaBytes;
    return s;
  }

  it('answers 413 quota_exceeded to an over-quota caller under the limit, and charges nothing', async () => {
    const s = await fullSpace();
    clock += 3_600_000;
    const r = await upload('alicebox', 'a.txt');
    expect(r).toMatchObject({ status: 413, body: { code: 'quota_exceeded', error: expect.stringMatching(/over its quota/) } });
    expect(store.spaces.get(s.id)!.usedBytes).toBe(store.spaces.get(s.id)!.quotaBytes);
  });

  it('answers 429 rate_limited to an over-quota caller past the limit, then 413 again once it refills', async () => {
    await fullSpace();
    clock += 3_600_000;
    const statuses: number[] = [];
    for (let i = 0; i < PRESIGNS_PER_MINUTE; i++) statuses.push((await upload('alicebox', `f${i}`)).status);
    expect(new Set(statuses)).toEqual(new Set([413]));
    // With when to come back: the bucket refills PRESIGNS_PER_MINUTE / 60 a second.
    expect(await upload('alicebox', 'one-more')).toMatchObject({ status: 429, body: { code: 'rate_limited' }, retryAfter: '1' });
    clock += 1000;
    expect((await upload('alicebox', 'after-a-second')).status).toBe(413);
  });

  it('advertises a wait that covers a whole multipart batch, not just its missing tokens', async () => {
    const s = await createSpace();
    await call('POST', `/${s.name}/boxes`, { as: 'alice', body: { box: 'alice-box' } });
    clock += 3_600_000;
    // 5 GiB is 80 parts of 64 MiB, the most one request can ask for (the file limit).
    const size = SINGLE_PUT_MAX_BYTES * 80;
    const parts = (n: number) => fetch(`${limitedBase}/${s.name}/uploads/up-x/parts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': 'alice', 'x-box': 'alicebox' },
      body: JSON.stringify({ path: 'big.bin', size, partNumbers: Array.from({ length: n }, (_, i) => i + 1) }),
    }).then(async res => ({ status: res.status, retryAfter: res.headers.get('retry-after') }));
    // Spend 590 of the 600 tokens in batches, leaving 10.
    for (let i = 0; i < 7; i++) expect((await parts(80)).status).toBe(200);
    expect((await parts(30)).status).toBe(200);
    // A 16-part batch takes the 10 left and is refused. The retry asks for all 16 and only 10 refill in
    // a second, so the wait must be two: one second would earn the same 429 with no competing caller.
    expect(await parts(16)).toMatchObject({ status: 429, retryAfter: '2' });
    clock += 2000;
    expect((await parts(16)).status).toBe(200);
  });
});
