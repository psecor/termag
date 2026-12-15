import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { SCIM_ACTOR, mountScim, requestedActive, scimRouter, type ScimDeps, type ScimUser } from './scim';

const TOKEN = 'scim_test_bearer_0123456789'; // gitleaks:allow (test sentinel)
const at = new Date('2026-11-13T00:00:00Z');
let users: ScimUser[];
let purgeRunning = false;
let renameRefused = false;
const deps = {
  bearerToken: TOKEN,
  find: vi.fn(async (email: string) => users.find(u => u.googleEmail === email.toLowerCase()) ?? null),
  findById: vi.fn(async (id: string) => users.find(u => u.id === id) ?? null),
  list: vi.fn(async (skip: number, take: number) => ({ users: users.slice(skip, skip + take), total: users.length })),
  create: vi.fn(async (email: string, displayName: string) => {
    if (!email.endsWith('@example.com')) return null;
    const u = { id: `u-${email.split('@')[0]}`, googleEmail: email, displayName, suspendedAt: null, suspendedBy: null, suspendedReason: null, createdAt: at, googleId: `okta:scim:${email}` };
    users.push(u);
    return u;
  }),
  suspend: vi.fn(async (id: string, reason: string, actor: { googleEmail: string }) => {
    const u = users.find(x => x.id === id)!;
    if (!u.suspendedAt) Object.assign(u, { suspendedAt: at, suspendedBy: actor.googleEmail, suspendedReason: reason }); // suspendUser keeps the first suspension
  }),
  lift: vi.fn(async (id: string): Promise<{ refused?: string }> => {
    if (purgeRunning) return { refused: 'purge-in-progress' };
    Object.assign(users.find(u => u.id === id)!, { suspendedAt: null, suspendedBy: null });
    return {};
  }),
  rename: vi.fn(async (id: string, email: string) => {
    if (renameRefused) return false;
    Object.assign(users.find(u => u.id === id)!, { googleEmail: email, googleId: `okta:scim:${email}` });
    return true;
  }),
  linked: vi.fn(async (id: string) => users.filter(u => u.suspendedBy === 'okta-scim' && u.suspendedReason === `deprovisioned by Okta (SCIM); same person as ${id}`)),
  log: vi.fn(),
} satisfies ScimDeps;

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use('/termag/scim/v2', scimRouter(deps, '/termag'));
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/termag/scim/v2`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => {
  vi.clearAllMocks();
  purgeRunning = false;
  renameRefused = false;
  users = [{ id: 'u-riley', googleEmail: 'riley@example.com', displayName: 'Riley Smith', suspendedAt: null, suspendedBy: null, suspendedReason: null, createdAt: at, googleId: 'okta:00u-riley' }];
});

const call = (method: string, path: string, body?: unknown, token: string | null = TOKEN) => fetch(`${base}${path}`, {
  method,
  headers: { 'content-type': 'application/scim+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe('SCIM authentication', () => {
  it('refuses a missing or wrong bearer token on every route', async () => {
    for (const t of [null, 'wrong', `${TOKEN}x`]) {
      const r = await call('GET', '/Users', undefined, t);
      expect(r.status).toBe(401);
    }
    expect((await call('DELETE', '/Users/u-riley', undefined, 'wrong')).status).toBe(401);
    expect(deps.suspend).not.toHaveBeenCalled();
  });
});

describe('Okta lookups', () => {
  it('finds a user by userName filter, and answers an empty list for an unknown one', async () => {
    const hit = await (await call('GET', `/Users?filter=${encodeURIComponent('userName eq "Riley@Example.com"')}&startIndex=1&count=100`)).json();
    expect(hit).toMatchObject({ totalResults: 1, Resources: [{ id: 'u-riley', userName: 'riley@example.com', active: true, name: { givenName: 'Riley', familyName: 'Smith' } }] });
    const miss = await (await call('GET', `/Users?filter=${encodeURIComponent('userName eq "nobody@example.com"')}`)).json();
    expect(miss).toMatchObject({ totalResults: 0, Resources: [] });
  });
  it('refuses a filter it cannot evaluate, and lists with paging', async () => {
    expect((await call('GET', `/Users?filter=${encodeURIComponent('displayName co "R"')}`)).status).toBe(400);
    expect(await (await call('GET', '/Users?startIndex=1&count=10')).json()).toMatchObject({ totalResults: 1, itemsPerPage: 1 });
  });
  it('gets one user, 404s an unknown one, and answers the discovery endpoints', async () => {
    expect((await call('GET', '/Users/u-riley')).status).toBe(200);
    expect((await call('GET', '/Users/nope')).status).toBe(404);
    expect((await call('GET', '/ServiceProviderConfig')).status).toBe(200);
    expect(await (await call('GET', '/ResourceTypes')).json()).toMatchObject({ totalResults: 1 });
    expect(await (await call('GET', '/Schemas')).json()).toMatchObject({ totalResults: 0 });
    expect(await (await call('GET', '/Groups')).json()).toMatchObject({ totalResults: 0 });
  });
});

describe('Okta deprovisioning', () => {
  it('suspends on PATCH with active=false in Okta\'s operation shape, and on PUT, as okta-scim', async () => {
    const r = await call('PATCH', '/Users/u-riley', { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: false } }] });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ active: false });
    expect(deps.suspend).toHaveBeenCalledWith('u-riley', expect.stringContaining('Okta'), { googleEmail: SCIM_ACTOR });
    expect(users[0]).toMatchObject({ suspendedBy: 'okta-scim' });
    Object.assign(users[0], { suspendedAt: null, suspendedBy: null });
    await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', active: false });
    expect(deps.suspend).toHaveBeenCalledTimes(2);
  });
  it('suspends on DELETE and deletes nothing', async () => {
    expect((await call('DELETE', '/Users/u-riley')).status).toBe(204);
    expect(deps.suspend).toHaveBeenCalledWith('u-riley', expect.anything(), { googleEmail: 'okta-scim' });
    expect(users).toHaveLength(1);
    expect(users[0].suspendedBy).toBe('okta-scim');
    expect((await call('DELETE', '/Users/nope')).status).toBe(404);
  });
  it('finishes the suspension when a create with active=false is retried and the account is one SCIM created', async () => {
    Object.assign(users[0], { googleId: 'okta:scim:riley@example.com', suspendedAt: null });
    expect((await call('POST', '/Users', { userName: 'riley@example.com', active: false })).status).toBe(409);
    expect(deps.suspend).toHaveBeenCalledWith('u-riley', expect.anything(), expect.anything());
    expect(users[0].suspendedAt).not.toBeNull();
    // Still SCIM's own, half-suspended: a second retry runs the steps again.
    expect((await call('POST', '/Users', { userName: 'riley@example.com', active: false })).status).toBe(409);
    expect(deps.suspend).toHaveBeenCalledTimes(2);
  });
  it('does not suspend an account SCIM did not create when a duplicate create with active=false arrives', async () => {
    expect((await call('POST', '/Users', { userName: 'riley@example.com', active: false })).status).toBe(409);
    expect(deps.suspend).not.toHaveBeenCalled();
    expect(users[0].suspendedAt).toBeNull();
  });
  it('does not touch a SCIM-created account an admin suspended', async () => {
    Object.assign(users[0], { googleId: 'okta:scim:riley@example.com', suspendedAt: at, suspendedBy: 'admin@example.com' });
    await call('POST', '/Users', { userName: 'riley@example.com', active: false });
    expect(deps.suspend).not.toHaveBeenCalled();
  });
  it('suspends the account an email rename created at sign-in, as well as the one the id names', async () => {
    users.push({ id: 'u-riley2', googleEmail: 'riley.new@example.com', displayName: 'Riley Smith', suspendedAt: null, suspendedBy: null, suspendedReason: null, createdAt: at, googleId: 'okta:00u-new' });
    const r = await call('PUT', '/Users/u-riley', { userName: 'Riley.New@example.com', active: false });
    expect(r.status).toBe(200);
    expect(users.map(u => u.suspendedBy)).toEqual(['okta-scim', 'okta-scim']);
    // PATCH carries the new name in an operation's value.
    users.forEach(u => Object.assign(u, { suspendedAt: null, suspendedBy: null }));
    await call('PATCH', '/Users/u-riley', { Operations: [{ op: 'replace', value: { userName: 'riley.new@example.com', active: false } }] });
    expect(users.map(u => u.suspendedBy)).toEqual(['okta-scim', 'okta-scim']);
  });
  it('does not act on an account that only appears as a contact address in emails', async () => {
    users.push({ id: 'u-team', googleEmail: 'team@example.com', displayName: 'Team', suspendedAt: null, suspendedBy: null, suspendedReason: null, createdAt: at, googleId: 'okta:00u-team' });
    await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', emails: [{ value: 'riley@example.com', primary: true }, { value: 'team@example.com' }], active: false });
    expect(users[0].suspendedBy).toBe('okta-scim');
    expect(users[1].suspendedAt).toBeNull();
  });
  it('moves the login of a row that has never signed in, keeping its suspension', async () => {
    Object.assign(users[0], { googleId: 'okta:scim:riley@example.com', suspendedAt: at, suspendedBy: 'okta-scim', suspendedReason: 'deprovisioned by Okta (SCIM)' });
    await call('PUT', '/Users/u-riley', { userName: 'Riley.Renamed@example.com', displayName: 'Riley' });
    expect(deps.rename).toHaveBeenCalledWith('u-riley', 'riley.renamed@example.com');
    expect(users[0]).toMatchObject({ googleEmail: 'riley.renamed@example.com', googleId: 'okta:scim:riley.renamed@example.com', suspendedBy: 'okta-scim' });
  });
  it('leaves the login of a row that has signed in, and a login another account holds', async () => {
    await call('PUT', '/Users/u-riley', { userName: 'riley.renamed@example.com', displayName: 'Riley' });
    expect(deps.rename).not.toHaveBeenCalled();
    users.push({ id: 'u-o', googleEmail: 'o@example.com', displayName: 'O', suspendedAt: null, suspendedBy: null, suspendedReason: null, createdAt: at, googleId: 'okta:scim:o@example.com' });
    Object.assign(users[0], { googleId: 'okta:scim:riley@example.com' });
    await call('PUT', '/Users/u-riley', { userName: 'o@example.com', displayName: 'Riley' });
    expect(deps.rename).not.toHaveBeenCalled();
  });
  it('judges only the last login a PATCH names: an intermediate refused one does not block reactivation', async () => {
    Object.assign(users[0], { googleId: 'okta:scim:riley@example.com', suspendedAt: at, suspendedBy: 'okta-scim', suspendedReason: 'deprovisioned by Okta (SCIM)' });
    await call('PATCH', '/Users/u-riley', { Operations: [{ op: 'replace', path: 'userName', value: 'tmp@example.com' }, { op: 'replace', path: 'userName', value: 'final@example.com' }, { op: 'replace', path: 'active', value: true }] });
    expect(deps.rename).toHaveBeenCalledTimes(1);
    expect(deps.rename).toHaveBeenCalledWith('u-riley', 'final@example.com');
    expect(users[0].suspendedAt).toBeNull();
  });
  it('keeps the login when the rename is refused (not allowed to sign in, or the unix username is taken)', async () => {
    renameRefused = true;
    Object.assign(users[0], { googleId: 'okta:scim:riley@example.com' });
    await call('PUT', '/Users/u-riley', { userName: 'riley.renamed@example.com' });
    expect(users[0].googleEmail).toBe('riley@example.com');
  });
  it('does not reactivate when the request re-points the login to one the row does not hold', async () => {
    Object.assign(users[0], { suspendedAt: at, suspendedBy: 'okta-scim', suspendedReason: 'deprovisioned by Okta (SCIM)' });
    const r = await call('PUT', '/Users/u-riley', { userName: 'someone.else@example.com', active: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ active: false });
    expect(deps.lift).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('re-points'));
  });
  it('does not lift another account just because the request names its login', async () => {
    users.push({ id: 'u-riley2', googleEmail: 'riley.new@example.com', displayName: 'R', suspendedAt: at, suspendedBy: 'okta-scim', suspendedReason: 'deprovisioned by Okta (SCIM)', createdAt: at, googleId: 'okta:00u-new' });
    Object.assign(users[0], { suspendedAt: at, suspendedBy: 'okta-scim', suspendedReason: 'deprovisioned by Okta (SCIM)' });
    await call('PUT', '/Users/u-riley', { userName: 'riley.new@example.com', active: true });
    expect(deps.lift).not.toHaveBeenCalled();
    expect(users[1].suspendedAt).toEqual(at);
  });
  it('lifts the second account an earlier deprovisioning suspended, on a PATCH of active alone', async () => {
    users.push({ id: 'u-riley2', googleEmail: 'riley.new@example.com', displayName: 'R', suspendedAt: null, suspendedBy: null, suspendedReason: null, createdAt: at, googleId: 'okta:00u-new' });
    await call('PUT', '/Users/u-riley', { userName: 'riley.new@example.com', active: false });
    expect(users.map(u => u.suspendedBy)).toEqual(['okta-scim', 'okta-scim']);
    await call('PATCH', '/Users/u-riley', { Operations: [{ op: 'replace', value: { active: true } }] });
    expect(users.map(u => u.suspendedAt)).toEqual([null, null]);
  });
  it('suspends a user created with active=false', async () => {
    const r = await call('POST', '/Users', { userName: 'gone@example.com', active: false });
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ active: false });
    expect(deps.suspend).toHaveBeenCalledWith('u-gone', expect.anything(), expect.anything());
  });
  it('lifts on active=true a suspension SCIM set, and does nothing for an active user or a PUT without active', async () => {
    await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', active: true });
    expect(deps.lift).not.toHaveBeenCalled();
    Object.assign(users[0], { suspendedAt: at, suspendedBy: 'okta-scim' });
    const r = await call('PATCH', '/Users/u-riley', { Operations: [{ op: 'replace', path: 'active', value: 'True' }] });
    expect(await r.json()).toMatchObject({ active: true });
    expect(deps.lift).toHaveBeenCalledWith('u-riley', { googleEmail: 'okta-scim' });
    await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', displayName: 'New Name' });
    expect(deps.suspend).not.toHaveBeenCalled();
  });
  it('leaves a suspension an admin set by hand alone: active=true is ignored and the user stays inactive', async () => {
    Object.assign(users[0], { suspendedAt: at, suspendedBy: 'admin@example.com' });
    const r = await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', active: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ active: false });
    expect(deps.lift).not.toHaveBeenCalled();
    expect(users[0].suspendedBy).toBe('admin@example.com');
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('ignored'));
    // A suspension recorded before suspendedBy existed has no actor: also not SCIM's.
    users[0].suspendedBy = null;
    await call('PATCH', '/Users/u-riley', { Operations: [{ op: 'replace', value: { active: true } }] });
    expect(deps.lift).not.toHaveBeenCalled();
  });
  it('does not take an admin suspension over: deprovisioning an admin-suspended user keeps the admin as the actor', async () => {
    Object.assign(users[0], { suspendedAt: at, suspendedBy: 'admin@example.com' });
    await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', active: false });
    expect(users[0].suspendedBy).toBe('admin@example.com');
    await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', active: true });
    expect(deps.lift).not.toHaveBeenCalled();
  });
  it('ignores active=true when the write finds an admin suspended them since the read', async () => {
    Object.assign(users[0], { suspendedAt: at, suspendedBy: 'okta-scim' });
    // The admin's suspension lands after SCIM read the user: the lift refuses and the row is the admin's.
    deps.lift.mockImplementationOnce(async () => { Object.assign(users[0], { suspendedBy: 'admin@example.com' }); return { refused: 'not-owner' }; });
    const r = await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', active: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ active: false });
    expect(users[0].suspendedBy).toBe('admin@example.com');
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('ignored'));
  });
  it('answers 409 when a purge of the user is running and leaves the suspension', async () => {
    Object.assign(users[0], { suspendedAt: at, suspendedBy: 'okta-scim' });
    purgeRunning = true;
    expect((await call('PUT', '/Users/u-riley', { userName: 'riley@example.com', active: true })).status).toBe(409);
    expect(users[0].suspendedAt).toEqual(at);
  });
});

describe('unknown paths', () => {
  it('answers a SCIM 404 for a path the router does not serve, behind the bearer check', async () => {
    expect((await call('GET', '/Bogus')).status).toBe(404);
    expect((await call('GET', '/Bogus', undefined, null)).status).toBe(401);
  });
});

describe('mounting', () => {
  it('serves nothing without SCIM_BEARER_TOKEN, so the path 404s', async () => {
    const app = express();
    expect(mountScim(app, '/termag', undefined, () => deps)).toBe(false);
    expect(mountScim(app, '/termag', '  ', () => deps)).toBe(false);
    // The web app's catch-all, as in production: it must not answer the SCIM prefix.
    app.use((_req, res) => { res.status(200).type('html').send('<html>app</html>'); });
    const s = await new Promise<Server>(r => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    try {
      const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/termag/scim/v2/Users`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(r.status).toBe(404);
    } finally { await new Promise(r => s.close(r)); }
  });
  it('mounts at <BASE_PATH>/scim/v2 with a token', async () => {
    const app = express();
    expect(mountScim(app, '/termag', TOKEN, t => ({ ...deps, bearerToken: t }))).toBe(true);
    const s = await new Promise<Server>(r => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    try {
      const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/termag/scim/v2/Users`;
      expect((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
      expect((await fetch(url)).status).toBe(401);
    } finally { await new Promise(r => s.close(r)); }
  });
});

describe('Okta assignment', () => {
  it('creates the user on POST, 409s an existing one, and 403s an email ALLOWED_USERS refuses', async () => {
    const r = await call('POST', '/Users', { userName: 'New.Person@example.com', name: { givenName: 'New', familyName: 'Person' }, active: true });
    expect(r.status).toBe(201);
    expect(r.headers.get('location')).toBe('/termag/scim/v2/Users/u-new.person');
    expect(await r.json()).toMatchObject({ userName: 'new.person@example.com', displayName: 'New Person', active: true });
    expect((await call('POST', '/Users', { userName: 'riley@example.com' })).status).toBe(409);
    expect((await call('POST', '/Users', { userName: 'x@elsewhere.com' })).status).toBe(403);
    expect((await call('POST', '/Users', { userName: 'not-an-email' })).status).toBe(400);
  });
});

describe('requestedActive', () => {
  it('reads PUT bodies and both PATCH shapes', () => {
    expect(requestedActive({ active: false })).toBe(false);
    expect(requestedActive({ Operations: [{ op: 'replace', value: { active: true } }] })).toBe(true);
    expect(requestedActive({ Operations: [{ op: 'Replace', path: 'active', value: 'false' }] })).toBe(false);
    expect(requestedActive({ Operations: [{ op: 'replace', path: 'displayName', value: 'x' }] })).toBeUndefined();
    expect(requestedActive({})).toBeUndefined();
  });
});
