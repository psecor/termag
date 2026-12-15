import { describe, expect, it, vi } from 'vitest';
import {
  FOUND_TTL_MS, IMAGE_CACHE_MAX, boundedBytes, MAX_IMAGE_BYTES, MISS_TTL_MS, RETRY_AFTER_ERROR_MS,
  isAllowedPhotoUrl, limiter, photoFromUserInfo, photoImages, photoLookupDue, photoLookups,
  type PhotoRow, type SlackUsersClient,
} from './slackPhotos';

const PHOTO = 'https://avatars.slack-edge.com/2024-01-01/123_abc_192.jpg';
const T0 = Date.UTC(2026, 11, 8, 12);

describe('photoLookupDue', () => {
  it('is never for a row not looked up, stale past a week with a photo or a day without', () => {
    expect(photoLookupDue({ slackPhotoUrl: null, slackPhotoAt: null }, T0)).toBe('never');
    expect(photoLookupDue({ slackPhotoUrl: PHOTO, slackPhotoAt: new Date(T0 - FOUND_TTL_MS + 1) }, T0)).toBe('fresh');
    expect(photoLookupDue({ slackPhotoUrl: PHOTO, slackPhotoAt: new Date(T0 - FOUND_TTL_MS) }, T0)).toBe('stale');
    expect(photoLookupDue({ slackPhotoUrl: null, slackPhotoAt: new Date(T0 - MISS_TTL_MS + 1) }, T0)).toBe('fresh');
    expect(photoLookupDue({ slackPhotoUrl: null, slackPhotoAt: new Date(T0 - MISS_TTL_MS) }, T0)).toBe('stale');
  });
});

describe('isAllowedPhotoUrl', () => {
  it('takes https on slack-edge.com only', () => {
    expect(isAllowedPhotoUrl(PHOTO)).toBe(true);
    expect(isAllowedPhotoUrl('https://ca.slack-edge.com/T1-U1-abc-192')).toBe(true);
    expect(isAllowedPhotoUrl('http://avatars.slack-edge.com/x.jpg')).toBe(false);
    expect(isAllowedPhotoUrl('https://slack-edge.com.evil.test/x.jpg')).toBe(false);
    expect(isAllowedPhotoUrl('https://evilslack-edge.com/x.jpg')).toBe(false);
    expect(isAllowedPhotoUrl('https://u:p@avatars.slack-edge.com/x.jpg')).toBe(false);
    expect(isAllowedPhotoUrl('https://avatars.slack-edge.com:8443/x.jpg')).toBe(false);
    expect(isAllowedPhotoUrl('https://secure.gravatar.com/avatar/x')).toBe(false);
    expect(isAllowedPhotoUrl('not a url')).toBe(false);
  });
});

describe('photoFromUserInfo', () => {
  it('is the 192 px custom image of an active account', () => {
    expect(photoFromUserInfo({ profile: { is_custom_image: true, image_192: PHOTO } })).toBe(PHOTO);
    expect(photoFromUserInfo({ profile: { is_custom_image: true, image_512: PHOTO } })).toBe(PHOTO);
  });
  it('is none for Slack\'s default, a deactivated account, or an image off the CDN', () => {
    expect(photoFromUserInfo({ profile: { is_custom_image: false, image_192: PHOTO } })).toBeNull();
    expect(photoFromUserInfo({ deleted: true, profile: { is_custom_image: true, image_192: PHOTO } })).toBeNull();
    expect(photoFromUserInfo({ profile: { is_custom_image: true, image_192: 'https://elsewhere.test/a.jpg' } })).toBeNull();
    expect(photoFromUserInfo(undefined)).toBeNull();
  });
});

describe('limiter', () => {
  it('runs at most n at once', async () => {
    const run = limiter(2);
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const job = () => run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>(r => releases.push(r));
      active--;
    });
    const all = Promise.all([job(), job(), job(), job()]);
    for (let i = 0; i < 4; i++) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()!();
    }
    await all;
    expect(peak).toBe(2);
  });

  it('hands a released slot to the oldest waiter, not to a caller arriving meanwhile', async () => {
    const run = limiter(1);
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const job = () => run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>(r => releases.push(r));
      active--;
    });
    const a = job();
    const b = job();
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases.shift()!();
    const c = job();
    for (let i = 0; i < 2; i++) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()!();
    }
    await Promise.all([a, b, c]);
    expect(peak).toBe(1);
  });
});

function setup(row: Partial<PhotoRow> | null, client: Partial<SlackUsersClient['users']> | null = {}) {
  const now = { t: T0 };
  const rows = new Map<string, PhotoRow>();
  if (row) rows.set('u1', { id: 'u1', googleEmail: 'ada@x.test', slackUserId: null, slackPhotoUrl: null, slackPhotoAt: null, ...row });
  const save = vi.fn(async (id: string, data: Partial<PhotoRow>) => { rows.set(id, { ...rows.get(id)!, ...data }); });
  const users = {
    lookupByEmail: vi.fn(async () => ({ user: { id: 'U1' } })),
    info: vi.fn(async () => ({ user: { profile: { is_custom_image: true, image_192: PHOTO } } })),
    ...client,
  };
  const lookups = photoLookups({
    client: () => (client === null ? null : { users } as SlackUsersClient),
    store: { load: async id => rows.get(id) ?? null, save },
    now: () => now.t,
  });
  return { lookups, users, save, rows, now };
}

const slackError = (error: string) => Object.assign(new Error(`An API error occurred: ${error}`), { data: { ok: false, error } });

describe('photoLookups', () => {
  it('looks a new person up by email, then users.info, and records the Slack id and photo', async () => {
    const { lookups, users, save } = setup({});
    expect(await lookups.photoUrlFor('u1')).toBe(PHOTO);
    expect(users.lookupByEmail).toHaveBeenCalledWith({ email: 'ada@x.test' });
    expect(users.info).toHaveBeenCalledWith({ user: 'U1' });
    expect(save).toHaveBeenCalledWith('u1', { slackPhotoUrl: PHOTO, slackPhotoAt: new Date(T0), slackUserId: 'U1' });
  });

  it('uses a known Slack id without asking by email, and answers from the row until it goes stale', async () => {
    const { lookups, users, now } = setup({ slackUserId: 'U9' });
    expect(await lookups.photoUrlFor('u1')).toBe(PHOTO);
    expect(users.lookupByEmail).not.toHaveBeenCalled();
    now.t += FOUND_TTL_MS - 1;
    expect(await lookups.photoUrlFor('u1')).toBe(PHOTO);
    expect(users.info).toHaveBeenCalledTimes(1);
  });

  it('serves a stale photo while it is looked up again', async () => {
    const NEW = 'https://avatars.slack-edge.com/new_192.jpg';
    const { lookups, users, rows } = setup({ slackUserId: 'U1', slackPhotoUrl: PHOTO, slackPhotoAt: new Date(T0 - FOUND_TTL_MS) }, {
      info: vi.fn(async () => ({ user: { profile: { is_custom_image: true, image_192: NEW } } })),
    });
    expect(await lookups.photoUrlFor('u1')).toBe(PHOTO);
    await vi.waitFor(() => expect(rows.get('u1')!.slackPhotoUrl).toBe(NEW));
    expect(users.info).toHaveBeenCalledTimes(1);
  });

  it('records a miss for someone with no Slack account, and asks again a day later', async () => {
    const lookupByEmail = vi.fn(async (): Promise<{ user?: { id?: string } }> => { throw slackError('users_not_found'); });
    const { lookups, users, save, now } = setup({}, { lookupByEmail });
    expect(await lookups.photoUrlFor('u1')).toBeNull();
    expect(save).toHaveBeenCalledWith('u1', { slackPhotoUrl: null, slackPhotoAt: new Date(T0) });
    expect(await lookups.photoUrlFor('u1')).toBeNull();
    expect(users.lookupByEmail).toHaveBeenCalledTimes(1);
    // They joined Slack since: the expired miss is looked up while the request waits, so it answers the photo.
    lookupByEmail.mockResolvedValue({ user: { id: 'U1' } });
    now.t += MISS_TTL_MS;
    expect(await lookups.photoUrlFor('u1')).toBe(PHOTO);
    expect(users.lookupByEmail).toHaveBeenCalledTimes(2);
  });

  it('records nothing when Slack fails, and holds off that person for a while', async () => {
    const { lookups, users, save, now } = setup({ slackUserId: 'U1' }, { info: vi.fn(async () => { throw slackError('ratelimited'); }) });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await lookups.photoUrlFor('u1')).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(await lookups.photoUrlFor('u1')).toBeNull();
    expect(users.info).toHaveBeenCalledTimes(1);
    now.t += RETRY_AFTER_ERROR_MS;
    await lookups.photoUrlFor('u1');
    expect(users.info).toHaveBeenCalledTimes(2);
  });

  it('shares one lookup between requests that arrive together', async () => {
    const { lookups, users } = setup({ slackUserId: 'U1' });
    const [a, b] = await Promise.all([lookups.photoUrlFor('u1'), lookups.photoUrlFor('u1')]);
    expect([a, b]).toEqual([PHOTO, PHOTO]);
    expect(users.info).toHaveBeenCalledTimes(1);
  });

  it('has no photo without a Slack app, and records nothing', async () => {
    const { lookups, save } = setup({}, null);
    expect(await lookups.photoUrlFor('u1')).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('has no photo for an unknown person', async () => {
    const { lookups, users } = setup(null);
    expect(await lookups.photoUrlFor('nobody')).toBeNull();
    expect(users.info).not.toHaveBeenCalled();
  });

  it('forget makes the next request look them up again', async () => {
    const { lookups, users } = setup({ slackUserId: 'U1', slackPhotoUrl: PHOTO, slackPhotoAt: new Date(T0) });
    await lookups.forget('u1');
    expect(await lookups.photoUrlFor('u1')).toBe(PHOTO);
    expect(users.info).toHaveBeenCalledTimes(1);
  });
});

const imageResponse = (body: Uint8Array, type = 'image/jpeg', status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 200 ? body : null, { status, headers: { 'content-type': type, ...headers } });

describe('photoImages', () => {
  it('reads an image without following redirects, and keeps it for a day', async () => {
    let t = T0;
    const fetchImpl = vi.fn(async () => imageResponse(new Uint8Array([1, 2, 3])));
    const images = photoImages(fetchImpl, () => t);
    expect(await images.get(PHOTO)).toEqual({ body: Buffer.from([1, 2, 3]), type: 'image/jpeg' });
    expect(fetchImpl).toHaveBeenCalledWith(PHOTO, expect.objectContaining({ redirect: 'error' }));
    await images.get(PHOTO);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    t += 24 * 60 * 60 * 1000;
    await images.get(PHOTO);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never fetches a URL off Slack\'s CDN', async () => {
    const fetchImpl = vi.fn();
    expect(await photoImages(fetchImpl).get('https://169.254.169.254/latest')).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses what isn\'t an image, or is too large', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await photoImages(async () => imageResponse(new Uint8Array([1]), 'text/html')).get(PHOTO)).toBeNull();
    expect(await photoImages(async () => imageResponse(new Uint8Array([1]), 'image/svg+xml')).get(PHOTO)).toBeNull();
    expect(await photoImages(async () => imageResponse(new Uint8Array(MAX_IMAGE_BYTES + 1))).get(PHOTO)).toBeNull();
    expect(await photoImages(async () => { throw new Error('timeout'); }).get(PHOTO)).toBeNull();
  });

  it('stops reading a body with no Content-Length once it passes the cap, and cancels it', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { pulled++; c.enqueue(chunk); },
      cancel() { cancelled = true; },
    });
    const res = new Response(stream, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    expect(res.headers.get('content-length')).toBeNull();
    expect(await photoImages(async () => res).get(PHOTO)).toBeNull();
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(MAX_IMAGE_BYTES / chunk.length + 2);
  });

  it('boundedBytes reads a body within the cap whole', async () => {
    const res = new Response(new Uint8Array([1, 2, 3]));
    expect(await boundedBytes(res, 3)).toEqual(Buffer.from([1, 2, 3]));
    expect(await boundedBytes(new Response(new Uint8Array(4)), 3)).toBeNull();
  });

  it('says gone when the CDN no longer has it', async () => {
    expect(await photoImages(async () => imageResponse(new Uint8Array(), 'text/plain', 404)).get(PHOTO)).toBe('gone');
    expect(await photoImages(async () => imageResponse(new Uint8Array(), 'text/plain', 500)).get(PHOTO)).toBeNull();
  });

  it('drops the least recently used past its size', async () => {
    const fetchImpl = vi.fn(async () => imageResponse(new Uint8Array([1])));
    const images = photoImages(fetchImpl);
    const url = (i: number) => `https://avatars.slack-edge.com/${i}.jpg`;
    for (let i = 0; i <= IMAGE_CACHE_MAX; i++) await images.get(url(i));
    expect(fetchImpl).toHaveBeenCalledTimes(IMAGE_CACHE_MAX + 1);
    await images.get(url(IMAGE_CACHE_MAX));
    expect(fetchImpl).toHaveBeenCalledTimes(IMAGE_CACHE_MAX + 1);
    await images.get(url(0));
    expect(fetchImpl).toHaveBeenCalledTimes(IMAGE_CACHE_MAX + 2);
  });
});
