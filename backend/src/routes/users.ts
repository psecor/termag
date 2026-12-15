/**
 * People, for the person picker in the share and space dialogs, and their photos:
 *
 *   GET /api/users/search?q=<text>   up to 8 { email, displayName }, best first
 *       &for=chat-invite             only people chat-multiplayer-enabled is on for (a chat's Invite dialog)
 *   GET /api/users/search?for=chat-invite&emails=<a>,<b>
 *                                    of the browser's recent people, those that may be invited, in that order
 *   GET /api/users/:id/photo         the person's Slack profile photo, or 404
 *   GET /api/users/github/:login/photo   the same, for the termag user whose
 *                                    connected GitHub account is that login
 *
 * A signed-in user only (the session; agent tokens never reach it), and
 * rate-limited per user. Search never returns the caller, and fewer than 2
 * characters answer []; services/userSearch.ts says what matches. The desktop
 * app's share dialog asks the same through its CLI mirror
 * (routes/cliPreviewShares.ts), a device sign-in's only.
 *
 * The photo (services/slackPhotos.ts) is the image
 * itself, read from Slack's CDN by the orchestrator, so the page never calls
 * Slack. Under slack-photos-enabled for the caller; off, 404
 * slack_photos_disabled. A person with no photo is 404 no_photo, which the
 * browser keeps an hour; a photo, a day. Anyone signed in may read anyone's
 * photo, as anyone in the Slack workspace can.
 *
 * The GitHub form is for the review pages, which know people only by their
 * GitHub login. The login is matched, ignoring case, to a connected
 * GitHub credential's label ('@login', set from the token's own user when it
 * was connected), as PR receipts match their author; a login no one connected
 * (a bot, someone outside termag) is 404 no_photo. It never calls GitHub.
 */
import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { asyncHandler } from '../middleware/errors';
import { KNOWN_PEOPLE_MAX, PEOPLE_MAX_QUERY, knownPeople, searchPeople, type KeepPerson, type Person } from '../services/userSearch';
import { chatMultiplayerOn } from '../services/chatMembers';
import { boolVariation } from '../services/featureFlags';
import { prisma } from '../db';
import { getSlackApp } from '../slack/app';
import { photoImages, photoLookups, type PhotoImage, type PhotoStore, type SlackUsersClient } from '../services/slackPhotos';
import { slackNotifier } from '../services/slackInteractionsFlag';
import { sendResult, type RouteResult } from './routeResult';

export const SLACK_PHOTOS_FLAG = 'slack-photos-enabled';
export const SLACK_PHOTOS_DISABLED = { error: 'Slack photos are off', code: 'slack_photos_disabled' };
export const NO_PHOTO = { error: 'No photo', code: 'no_photo' };
/** How long a browser keeps a photo, and a "no photo". */
export const PHOTO_MAX_AGE_S = 24 * 60 * 60;
export const NO_PHOTO_MAX_AGE_S = 60 * 60;
/** A user id as Prisma's cuid() makes them; anything else has no photo. */
const USER_ID = /^[a-z0-9]{8,40}$/i;
/** A GitHub user login: letters, digits and single inner hyphens, at most 39. A bot's `name[bot]` is no one's. */
const GITHUB_LOGIN = /^[a-z0-9](?:-?[a-z0-9]){0,38}$/i;

export interface PhotoRouteDeps {
  enabled(user: Express.User): Promise<boolean>;
  photoUrlFor(userId: string): Promise<string | null>;
  image(url: string): Promise<PhotoImage | 'gone' | null>;
  forget(userId: string): Promise<void>;
  /** The termag user whose connected GitHub account is `login`, compared ignoring case; null for no one. */
  userForGithubLogin(login: string): Promise<string | null>;
}

/** Who a search is for: `chat-invite` offers only people multiplayer chat is on for. */
export type PeopleAudience = 'chat-invite';
const AUDIENCES: readonly PeopleAudience[] = ['chat-invite'];

export interface UsersRouteDeps {
  search(query: string, selfId: string, audience?: PeopleAudience): Promise<Person[]>;
  /** Of these addresses, the people the audience may be offered (services/userSearch.ts knownPeople). */
  known?(emails: string[], selfId: string, audience: PeopleAudience): Promise<Person[]>;
  photos?: PhotoRouteDeps;
}

/** The emails of `emails=a,b`, trimmed, each a plausible address; null when the list is malformed or too long. */
function emailListOf(raw: unknown): string[] | null {
  if (typeof raw !== 'string') return null;
  const list = raw.split(',').map(e => e.trim()).filter(Boolean);
  if (list.length > KNOWN_PEOPLE_MAX || list.some(e => e.length > 320 || !e.includes('@'))) return null;
  return list;
}

export async function searchPeopleFor(deps: UsersRouteDeps, selfId: string, rawQuery: unknown, rawFor?: unknown, rawEmails?: unknown): Promise<RouteResult> {
  const q = typeof rawQuery === 'string' ? rawQuery : '';
  if (q.length > PEOPLE_MAX_QUERY) return { status: 400, body: { error: `q is at most ${PEOPLE_MAX_QUERY} characters` } };
  if (rawFor !== undefined && !AUDIENCES.includes(rawFor as PeopleAudience)) return { status: 400, body: { error: 'for is chat-invite or absent' } };
  const audience = rawFor as PeopleAudience | undefined;
  if (rawEmails !== undefined) {
    const emails = emailListOf(rawEmails);
    if (!audience || !emails || !deps.known) return { status: 400, body: { error: `emails takes for=chat-invite and at most ${KNOWN_PEOPLE_MAX} addresses` } };
    return { status: 200, body: { people: await deps.known(emails, selfId, audience) } };
  }
  return { status: 200, body: { people: await (audience ? deps.search(q, selfId, audience) : deps.search(q, selfId)) } };
}

/** What an audience keeps of the people found: for a chat invite, those chat-multiplayer-enabled is on for. */
function keepFor(audience: PeopleAudience): KeepPerson {
  switch (audience) {
    case 'chat-invite': return row => chatMultiplayerOn({ ...row, defaultAgentProvider: row.defaultAgentProvider ?? 'claude' });
  }
}

export const defaultUsersDeps: UsersRouteDeps = {
  search: (q, selfId, audience) => searchPeople(q, selfId, undefined, audience && keepFor(audience)),
  known: (emails, selfId, audience) => knownPeople(emails, selfId, keepFor(audience)),
};

export type PhotoAnswer =
  | { status: 200; image: PhotoImage; maxAge: number }
  | { status: 404; body: typeof SLACK_PHOTOS_DISABLED | typeof NO_PHOTO; maxAge: number };

/** What GET /api/users/:id/photo answers the caller. */
export async function photoFor(deps: PhotoRouteDeps, caller: Express.User, rawId: string): Promise<PhotoAnswer> {
  if (!(await deps.enabled(caller))) return { status: 404, body: SLACK_PHOTOS_DISABLED, maxAge: 0 };
  const none = { status: 404 as const, body: NO_PHOTO, maxAge: NO_PHOTO_MAX_AGE_S };
  if (!USER_ID.test(rawId)) return none;
  const url = await deps.photoUrlFor(rawId);
  if (!url) return none;
  const image = await deps.image(url);
  if (image === 'gone') {
    await deps.forget(rawId);
    return { ...none, maxAge: 0 };
  }
  if (!image) return { ...none, maxAge: 0 };
  return { status: 200, image, maxAge: PHOTO_MAX_AGE_S };
}

/** What GET /api/users/github/:login/photo answers: that login's termag user's photo, as photoFor answers it. */
export async function githubPhotoFor(deps: PhotoRouteDeps, caller: Express.User, rawLogin: string): Promise<PhotoAnswer> {
  if (!(await deps.enabled(caller))) return { status: 404, body: SLACK_PHOTOS_DISABLED, maxAge: 0 };
  const none = { status: 404 as const, body: NO_PHOTO, maxAge: NO_PHOTO_MAX_AGE_S };
  if (!GITHUB_LOGIN.test(rawLogin)) return none;
  const userId = await deps.userForGithubLogin(rawLogin);
  return userId ? photoFor(deps, caller, userId) : none;
}

async function userForGithubLogin(login: string): Promise<string | null> {
  const row = await prisma.userCredential.findFirst({
    where: { provider: 'github', label: { equals: `@${login}`, mode: 'insensitive' } },
    select: { userId: true },
  });
  return row?.userId ?? null;
}

const prismaPhotoStore: PhotoStore = {
  load: id => prisma.user.findUnique({ where: { id }, select: { id: true, googleEmail: true, slackUserId: true, slackPhotoUrl: true, slackPhotoAt: true } }),
  save: async (id, data) => {
    await prisma.user.update({ where: { id }, data }).catch(err => console.warn(`[SLACK-PHOTO] save for ${id} failed:`, (err as Error).message));
  },
};

function defaultPhotoDeps(): PhotoRouteDeps {
  const lookups = photoLookups({
    // The notification path (services/slackInteractionsFlag.ts): with Slack's
    // interactions off, lookups still go while slack-notifications-enabled is on.
    client: () => slackNotifier(getSlackApp()?.client) as SlackUsersClient | null,
    store: prismaPhotoStore,
    now: Date.now,
  });
  const images = photoImages((url, init) => fetch(url, init));
  return {
    enabled: user => boolVariation(SLACK_PHOTOS_FLAG, user, false),
    photoUrlFor: lookups.photoUrlFor,
    image: images.get,
    forget: lookups.forget,
    userForGithubLogin,
  };
}

export function usersRouter(deps: UsersRouteDeps = defaultUsersDeps): Router {
  const router = Router();
  const limit = rateLimit({ capacity: 30, perMinute: 60, keyOf: req => req.user?.id ?? req.ip ?? 'anon' });
  router.get('/search', requireAuth, limit, asyncHandler(async (req: Request, res: Response) => {
    sendResult(res, await searchPeopleFor(deps, req.user!.id, req.query.q, req.query.for, req.query.emails));
  }));

  // A page draws a few dozen people at most, each kept by the browser a day.
  const photoLimit = rateLimit({ capacity: 120, perMinute: 240, keyOf: req => req.user?.id ?? req.ip ?? 'anon' });
  let photos = deps.photos;
  const sendPhoto = (res: Response, answer: PhotoAnswer) => {
    res.setHeader('Cache-Control', answer.maxAge > 0 ? `private, max-age=${answer.maxAge}` : 'no-store');
    if (answer.status === 404) {
      res.status(404).json(answer.body);
      return;
    }
    res.setHeader('Content-Type', answer.image.type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.status(200).end(answer.image.body);
  };
  router.get('/:id/photo', requireAuth, photoLimit, asyncHandler(async (req: Request, res: Response) => {
    photos ??= defaultPhotoDeps();
    sendPhoto(res, await photoFor(photos, req.user!, req.params.id));
  }));
  router.get('/github/:login/photo', requireAuth, photoLimit, asyncHandler(async (req: Request, res: Response) => {
    photos ??= defaultPhotoDeps();
    sendPhoto(res, await githubPhotoFor(photos, req.user!, req.params.login));
  }));
  return router;
}
