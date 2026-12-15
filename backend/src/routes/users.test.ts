import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import type { Request, RequestHandler, Response } from 'express';
vi.mock('../db', () => ({ prisma: {} }));
vi.mock('../services/admin/adminAccess', () => ({ touchLastSeen: vi.fn() }));
import { NO_PHOTO, NO_PHOTO_MAX_AGE_S, PHOTO_MAX_AGE_S, SLACK_PHOTOS_DISABLED, githubPhotoFor, photoFor, usersRouter, type PhotoRouteDeps } from './users';

interface RouteLayer { route?: { path: string; stack: { handle: RequestHandler }[] } }

/** Runs GET /search through the router's real middleware and resolves once it has answered. */
async function search(router: ReturnType<typeof usersRouter>, req: Partial<Request>) {
  const layer = (router.stack as RouteLayer[]).find(l => l.route?.path === '/search')!;
  let answered!: () => void;
  const done = new Promise<void>(r => { answered = r; });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    body: undefined as unknown,
    setHeader: vi.fn(),
    status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
    json: vi.fn(function (this: { body: unknown }, body: unknown) { this.body = body; answered(); return this; }),
  });
  for (const { handle } of layer.route!.stack) {
    let advanced = false;
    await handle({ headers: {}, query: {}, ip: '10.0.0.1', ...req } as Request, res as unknown as Response, () => { advanced = true; });
    if (!advanced) break;
  }
  await done;
  return res;
}

const ada = { id: 'u1', googleEmail: 'ada@x.test' } as Express.User;

describe('GET /api/users/search', () => {
  it('answers the signed-in caller, passing their id so they are left out', async () => {
    const found = [{ email: 'gus@x.test', displayName: 'Gus' }];
    const search_ = vi.fn(async () => found);
    const res = await search(usersRouter({ search: search_ }), { user: ada, query: { q: 'gu' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ people: found });
    expect(search_).toHaveBeenCalledWith('gu', 'u1');
  });

  it('refuses anyone without a session; an agent token is not one', async () => {
    const search_ = vi.fn(async () => []);
    const res = await search(usersRouter({ search: search_ }), { query: { q: 'gu' }, headers: { authorization: 'Bearer agent-token' } });
    expect(res.statusCode).toBe(401);
    expect(search_).not.toHaveBeenCalled();
  });

  it('refuses a query over 100 characters, and treats a missing or repeated q as empty', async () => {
    const search_ = vi.fn(async () => []);
    const router = usersRouter({ search: search_ });
    expect((await search(router, { user: ada, query: { q: 'a'.repeat(101) } })).statusCode).toBe(400);
    await search(router, { user: ada, query: {} });
    await search(router, { user: ada, query: { q: ['a', 'b'] } as never });
    expect(search_.mock.calls).toEqual([['', 'u1'], ['', 'u1']]);
  });

  it('passes for=chat-invite on, and refuses any other audience', async () => {
    const search_ = vi.fn(async () => []);
    const router = usersRouter({ search: search_ });
    expect((await search(router, { user: ada, query: { q: 'gu', for: 'chat-invite' } })).statusCode).toBe(200);
    expect(search_).toHaveBeenCalledWith('gu', 'u1', 'chat-invite');
    expect((await search(router, { user: ada, query: { q: 'gu', for: 'everyone' } })).statusCode).toBe(400);
    expect((await search(router, { user: ada, query: { q: 'gu', for: ['chat-invite', 'x'] } as never })).statusCode).toBe(400);
  });

  it('answers which of the recent people may be invited, only for an audience', async () => {
    const kept = [{ email: 'gus@x.test', displayName: 'Gus' }];
    const known = vi.fn(async () => kept);
    const search_ = vi.fn(async () => []);
    const router = usersRouter({ search: search_, known });
    const res = await search(router, { user: ada, query: { for: 'chat-invite', emails: 'gus@x.test, off@x.test' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ people: kept });
    expect(known).toHaveBeenCalledWith(['gus@x.test', 'off@x.test'], 'u1', 'chat-invite');
    expect((await search(router, { user: ada, query: { emails: 'gus@x.test' } })).statusCode).toBe(400);
    expect((await search(router, { user: ada, query: { for: 'chat-invite', emails: 'not-an-email' } })).statusCode).toBe(400);
    const many = Array.from({ length: 21 }, (_, i) => `p${i}@x.test`).join(',');
    expect((await search(router, { user: ada, query: { for: 'chat-invite', emails: many } })).statusCode).toBe(400);
    expect(search_).not.toHaveBeenCalled();
  });

  it('rate-limits each caller: 30 at once, then 429', async () => {
    const router = usersRouter({ search: vi.fn(async () => []) });
    for (let i = 0; i < 30; i++) expect((await search(router, { user: ada, query: { q: 'gu' } })).statusCode).toBe(200);
    expect((await search(router, { user: ada, query: { q: 'gu' } })).statusCode).toBe(429);
    expect((await search(router, { user: { ...ada, id: 'u2' }, query: { q: 'gu' } })).statusCode).toBe(200);
  });
});

describe('GET /api/users/:id/photo', () => {
  const image = { body: Buffer.from([1, 2]), type: 'image/png' };
  const URL_ = 'https://avatars.slack-edge.com/a_192.png';
  const deps = (o: Partial<PhotoRouteDeps> = {}): PhotoRouteDeps => ({
    enabled: vi.fn(async () => true),
    photoUrlFor: vi.fn(async () => URL_),
    image: vi.fn(async () => image),
    forget: vi.fn(async () => {}),
    userForGithubLogin: vi.fn(async () => null),
    ...o,
  });
  const ID = 'cmabc12345xyz';

  it('answers the photo, kept a day', async () => {
    const d = deps();
    expect(await photoFor(d, ada, ID)).toEqual({ status: 200, image, maxAge: PHOTO_MAX_AGE_S });
    expect(d.photoUrlFor).toHaveBeenCalledWith(ID);
    expect(d.enabled).toHaveBeenCalledWith(ada);
  });

  it('is 404 slack_photos_disabled with the flag off, and asks Slack nothing', async () => {
    const d = deps({ enabled: vi.fn(async () => false) });
    expect(await photoFor(d, ada, ID)).toEqual({ status: 404, body: SLACK_PHOTOS_DISABLED, maxAge: 0 });
    expect(d.photoUrlFor).not.toHaveBeenCalled();
  });

  it('is 404 no_photo, kept an hour, for someone without one or an id that isn\'t one', async () => {
    expect(await photoFor(deps({ photoUrlFor: vi.fn(async () => null) }), ada, ID)).toEqual({ status: 404, body: NO_PHOTO, maxAge: NO_PHOTO_MAX_AGE_S });
    const d = deps();
    expect((await photoFor(d, ada, '../etc')).status).toBe(404);
    expect(d.photoUrlFor).not.toHaveBeenCalled();
  });

  it('forgets a photo the CDN no longer has, so the next request looks them up again', async () => {
    const d = deps({ image: vi.fn(async () => 'gone' as const) });
    expect(await photoFor(d, ada, ID)).toEqual({ status: 404, body: NO_PHOTO, maxAge: 0 });
    expect(d.forget).toHaveBeenCalledWith(ID);
  });

  it('is not kept when the image can\'t be read now', async () => {
    expect(await photoFor(deps({ image: vi.fn(async () => null) }), ada, ID)).toEqual({ status: 404, body: NO_PHOTO, maxAge: 0 });
  });
});

describe('GET /api/users/github/:login/photo', () => {
  const image = { body: Buffer.from([1, 2]), type: 'image/png' };
  const ID = 'cmabc12345xyz';
  const deps = (o: Partial<PhotoRouteDeps> = {}): PhotoRouteDeps => ({
    enabled: vi.fn(async () => true),
    photoUrlFor: vi.fn(async () => 'https://avatars.slack-edge.com/a_192.png'),
    image: vi.fn(async () => image),
    forget: vi.fn(async () => {}),
    userForGithubLogin: vi.fn(async (login: string) => (login.toLowerCase() === 'ada-lovelace' ? ID : null)),
    ...o,
  });

  it("answers the photo of the termag user who connected that GitHub login, whatever its case", async () => {
    const d = deps();
    expect(await githubPhotoFor(d, ada, 'Ada-Lovelace')).toEqual({ status: 200, image, maxAge: PHOTO_MAX_AGE_S });
    expect(d.userForGithubLogin).toHaveBeenCalledWith('Ada-Lovelace');
    expect(d.photoUrlFor).toHaveBeenCalledWith(ID);
  });

  it('is 404 no_photo, kept an hour, for a login no one connected', async () => {
    const d = deps();
    expect(await githubPhotoFor(d, ada, 'octocat')).toEqual({ status: 404, body: NO_PHOTO, maxAge: NO_PHOTO_MAX_AGE_S });
    expect(d.photoUrlFor).not.toHaveBeenCalled();
  });

  it("looks up nothing for what isn't a user login: a bot, a path, too long", async () => {
    const d = deps();
    for (const login of ['cursor[bot]', '../etc', '-lead', 'trail-', 'a--b', 'a'.repeat(40), '']) {
      expect((await githubPhotoFor(d, ada, login)).status).toBe(404);
    }
    expect(d.userForGithubLogin).not.toHaveBeenCalled();
  });

  it('is 404 slack_photos_disabled with the flag off, and looks no one up', async () => {
    const d = deps({ enabled: vi.fn(async () => false) });
    expect(await githubPhotoFor(d, ada, 'ada-lovelace')).toEqual({ status: 404, body: SLACK_PHOTOS_DISABLED, maxAge: 0 });
    expect(d.userForGithubLogin).not.toHaveBeenCalled();
  });
});
