/**
 * People's Slack profile photos.
 *
 * A person's photo is the `profile.image_192` Slack's users.info gives for the
 * Slack account under their termag email (users.lookupByEmail, kept in
 * User.slackUserId). Its URL is kept in User.slackPhotoUrl, with when it was
 * looked up in slackPhotoAt, found or not. It is looked up the first time
 * someone's avatar is asked for, and again a week after a photo was found or a
 * day after none was. A stale photo is served while that runs; a stale miss is
 * looked up while the request waits. Only a photo
 * the person set counts (`is_custom_image`): Slack's generated default isn't one.
 *
 * Lookups are one at a time per person and LOOKUP_CONCURRENCY at a time
 * overall, so a page of new faces can't burst Slack's rate limits; Bolt's
 * client retries a 429 itself. A failed call (not "no such user") writes
 * nothing and isn't tried again for that person for RETRY_AFTER_ERROR_MS.
 *
 * The image itself is read from Slack's CDN by the orchestrator and kept in
 * memory (photoImage), so the page never calls Slack and the CSP doesn't
 * change. Only an https URL on slack-edge.com is fetched, without following
 * redirects, at most MAX_IMAGE_BYTES and only as an image type.
 */

export const FOUND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MISS_TTL_MS = 24 * 60 * 60 * 1000;
export const RETRY_AFTER_ERROR_MS = 10 * 60 * 1000;
export const LOOKUP_CONCURRENCY = 3;
export const IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
export const IMAGE_CACHE_MAX = 500;
export const MAX_IMAGE_BYTES = 256 * 1024;
export const IMAGE_TIMEOUT_MS = 5000;

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/** The columns a lookup reads. */
export interface PhotoRow {
  id: string;
  googleEmail: string;
  slackUserId: string | null;
  slackPhotoUrl: string | null;
  slackPhotoAt: Date | null;
}

/** The two Web API calls a lookup makes, as Bolt's client has them. */
export interface SlackUsersClient {
  users: {
    lookupByEmail(args: { email: string }): Promise<{ user?: { id?: string } }>;
    info(args: { user: string }): Promise<{ user?: SlackUserInfo }>;
  };
}

export interface SlackUserInfo {
  deleted?: boolean;
  profile?: { is_custom_image?: boolean; image_192?: string; image_512?: string; image_72?: string };
}

export interface PhotoStore {
  load(userId: string): Promise<PhotoRow | null>;
  /** Record a lookup's answer, and the Slack id it found when the row had none. */
  save(userId: string, data: { slackPhotoUrl: string | null; slackPhotoAt: Date | null; slackUserId?: string }): Promise<void>;
}

export interface PhotoDeps {
  client(): SlackUsersClient | null;
  store: PhotoStore;
  now(): number;
}

/** Whether a row's photo needs looking up: never looked up, past its time, or still good. */
export function photoLookupDue(row: Pick<PhotoRow, 'slackPhotoUrl' | 'slackPhotoAt'>, now: number): 'never' | 'stale' | 'fresh' {
  if (!row.slackPhotoAt) return 'never';
  const ttl = row.slackPhotoUrl ? FOUND_TTL_MS : MISS_TTL_MS;
  return now - row.slackPhotoAt.getTime() >= ttl ? 'stale' : 'fresh';
}

/** Only an https URL on Slack's CDN is fetched, with no credentials or port in it. */
export function isAllowedPhotoUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  return host === 'slack-edge.com' || host.endsWith('.slack-edge.com');
}

/** The photo in a users.info answer: a custom image on an active account, on Slack's CDN; else none. */
export function photoFromUserInfo(user: SlackUserInfo | undefined): string | null {
  if (!user || user.deleted) return null;
  const p = user.profile;
  if (!p?.is_custom_image) return null;
  const url = p.image_192 || p.image_512 || p.image_72;
  return url && isAllowedPhotoUrl(url) ? url : null;
}

const slackErrorCode = (err: unknown): string | undefined => (err as { data?: { error?: string } })?.data?.error;

/** A small counting semaphore, so at most `n` lookups talk to Slack at once. */
export function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async fn => {
    // A released slot passes straight to the oldest waiter, so a caller arriving
    // between the release and that waiter resuming can't take it as well.
    if (active >= n) await new Promise<void>(resolve => waiting.push(resolve));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** One person's photo lookups: shared while one runs, and held off after an error. */
export function photoLookups(deps: PhotoDeps) {
  const inFlight = new Map<string, Promise<string | null>>();
  const heldUntil = new Map<string, number>();
  const run = limiter(LOOKUP_CONCURRENCY);

  /** Look the row's photo up in Slack and record it. Null when there is none, or the lookup failed (nothing recorded). */
  async function lookUp(row: PhotoRow): Promise<string | null> {
    const client = deps.client();
    if (!client) return row.slackPhotoUrl;
    try {
      let slackId = row.slackUserId;
      let found: string | undefined;
      if (!slackId) {
        try {
          slackId = (await client.users.lookupByEmail({ email: row.googleEmail })).user?.id ?? null;
        } catch (err) {
          if (slackErrorCode(err) !== 'users_not_found') throw err;
          slackId = null;
        }
        if (slackId) found = slackId;
      }
      let url: string | null = null;
      if (slackId) {
        try {
          url = photoFromUserInfo((await client.users.info({ user: slackId })).user);
        } catch (err) {
          if (slackErrorCode(err) !== 'user_not_found') throw err;
        }
      }
      await deps.store.save(row.id, { slackPhotoUrl: url, slackPhotoAt: new Date(deps.now()), ...(found ? { slackUserId: found } : {}) });
      return url;
    } catch (err) {
      heldUntil.set(row.id, deps.now() + RETRY_AFTER_ERROR_MS);
      console.warn(`[SLACK-PHOTO] lookup for ${row.id} failed:`, slackErrorCode(err) ?? (err as Error).message);
      return row.slackPhotoUrl;
    }
  }

  function refresh(row: PhotoRow): Promise<string | null> {
    const held = heldUntil.get(row.id);
    if (held !== undefined && held > deps.now()) return Promise.resolve(row.slackPhotoUrl);
    heldUntil.delete(row.id);
    let p = inFlight.get(row.id);
    if (!p) {
      p = run(() => lookUp(row)).finally(() => inFlight.delete(row.id));
      inFlight.set(row.id, p);
    }
    return p;
  }

  return {
    /**
     * The person's photo URL, or null for none. A first lookup is waited for;
     * a stale one is started and the photo on record answered meanwhile.
     */
    async photoUrlFor(userId: string): Promise<string | null> {
      const row = await deps.store.load(userId);
      if (!row) return null;
      const due = photoLookupDue(row, deps.now());
      // A miss past its day is looked up while the caller waits: answering the old
      // miss would have the browser keep "no photo" another hour.
      if (due === 'never' || (due === 'stale' && !row.slackPhotoUrl)) return refresh(row);
      if (due === 'stale') void refresh(row);
      return row.slackPhotoUrl && isAllowedPhotoUrl(row.slackPhotoUrl) ? row.slackPhotoUrl : null;
    },
    /** Look the person up again next time: their photo's URL stopped answering (they changed it). */
    async forget(userId: string): Promise<void> {
      await deps.store.save(userId, { slackPhotoUrl: null, slackPhotoAt: null });
    },
  };
}

/**
 * A response's body, or null past `max` bytes: read chunk by chunk and cancelled once over, so a
 * body with no Content-Length (or a wrong one) is never buffered whole (as projectIconDetect.ts).
 */
export async function boundedBytes(res: Response, max: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (declared > max) { await res.body?.cancel().catch(() => undefined); return null; }
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export interface PhotoImage { body: Buffer; type: string }

export type ImageFetch = (url: string, init: { redirect: 'error'; signal: AbortSignal }) => Promise<Response>;

/** Reading an image from Slack's CDN, kept in memory for IMAGE_TTL_MS, the least recently used dropped past IMAGE_CACHE_MAX. */
export function photoImages(fetchImpl: ImageFetch, now: () => number = Date.now) {
  const cache = new Map<string, { image: PhotoImage; at: number }>();
  const inFlight = new Map<string, Promise<PhotoImage | 'gone' | null>>();

  async function fetchImage(url: string): Promise<PhotoImage | 'gone' | null> {
    if (!isAllowedPhotoUrl(url)) return null;
    try {
      const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
      const drop = async () => { await res.body?.cancel().catch(() => undefined); };
      if (res.status === 403 || res.status === 404 || res.status === 410) { await drop(); return 'gone'; }
      if (!res.ok) { await drop(); return null; }
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      if (!IMAGE_TYPES.has(type)) { await drop(); return null; }
      const body = await boundedBytes(res, MAX_IMAGE_BYTES);
      if (!body || body.length === 0) return null;
      return { body, type };
    } catch (err) {
      console.warn('[SLACK-PHOTO] image fetch failed:', (err as Error).message);
      return null;
    }
  }

  return {
    /** The image at a photo URL; 'gone' when Slack says it no longer exists, null when it can't be read now. */
    async get(url: string): Promise<PhotoImage | 'gone' | null> {
      const hit = cache.get(url);
      if (hit && now() - hit.at < IMAGE_TTL_MS) {
        cache.delete(url);
        cache.set(url, hit);
        return hit.image;
      }
      let p = inFlight.get(url);
      if (!p) {
        p = fetchImage(url).finally(() => inFlight.delete(url));
        inFlight.set(url, p);
      }
      const got = await p;
      if (got && got !== 'gone') {
        cache.delete(url);
        cache.set(url, { image: got, at: now() });
        while (cache.size > IMAGE_CACHE_MAX) cache.delete(cache.keys().next().value as string);
      } else {
        cache.delete(url);
      }
      return got;
    },
  };
}
