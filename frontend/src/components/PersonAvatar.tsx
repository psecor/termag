// <PersonAvatar>: how termag draws a person.
// Their Slack profile photo, read through the orchestrator
// (GET /api/users/:id/photo) under slack-photos-enabled, and their initials
// while it loads, when it fails, without a termag user id, and with the flag off.
// A place that knows someone only by their GitHub login (the review pages) passes
// `githubLogin` instead, read from GET /api/users/github/:login/photo: the photo
// of the termag user who connected that login, else initials.
//
// Two looks, each the one its place had before: `launchpad` is LaunchPad's
// InitialsAvatar (size small, medium or large) and, once a photo has loaded, an
// <img> with LaunchPad's avatar classes for the same size; `plain` is a span of
// the caller's own class (its CSS gives the size and shape), and the photo an
// <img> with that class, for the places that hand-roll theirs (LaunchPad's
// InitialsAvatar draws nothing behind the letters in termag's theme there).
// This doesn't use LaunchPad's Avatar for the photo: its initials fallback
// drops aria-hidden, which every avatar here carries beside the person's name,
// and its <img src> would send a request the edge-session gate can't hold
// (readPhoto below).
import { avatarStyles, InitialsAvatar } from '@launchpad-ui/components';
import { useEffect, useState } from 'react';
import { FLAGS, useFlag } from '../flags';
import { usersApi } from '../services/api';
import { isEdgeSignedOut, markEdgeSignedOut, onEdgeSessionChange } from '../utils/edgeSession';

/** A photo's local object URL once read, or none when the route says, in an answer it lets be kept, that the person has none. */
type Photo = { url: string } | 'none';

/**
 * What one read found: a photo or none (both remembered for the page), 'held' (signed out: asked
 * again once the tab signs in), or 'retry' (a failure that may clear: a network error, a 5xx or
 * 429, the flag still off on the server; initials now, asked again by the next avatar that mounts).
 */
type Read = Photo | 'held' | 'retry';

/** Photos read this page, so a remount neither flashes initials nor asks again. Bounded by the people on screen. */
const photos = new Map<string, Photo>();
const reading = new Map<string, Promise<Read>>();
/** The mounted avatars of each src, told when what's remembered for it changes: one that drew initials after a failed read gets a later read's photo. */
const watchers = new Map<string, Set<() => void>>();

function remember(src: string, photo: Photo): void {
  photos.set(src, photo);
  watchers.get(src)?.forEach(tell => tell());
}

function watch(src: string, tell: () => void): () => void {
  let set = watchers.get(src);
  if (!set) watchers.set(src, set = new Set());
  set.add(tell);
  return () => {
    set.delete(tell);
    if (!set.size) watchers.delete(src);
  };
}

/**
 * Read a photo the way the chat's stored images are read (chat/ChatImages.tsx), never with a
 * plain <img src>: signed out at the edge, nothing is sent (a request then would reset an Okta
 * login's nonce in another tab, the gotcha auth-okta-login-on-gesture), an expired session's 302
 * isn't followed but marks every tab signed out, as the connection probe does, so no other avatar
 * sends either, and the image is drawn from a local object URL, so the <img> sends nothing.
 */
async function readPhoto(src: string): Promise<Read> {
  if (isEdgeSignedOut()) return 'held';
  try {
    const res = await fetch(src, { credentials: 'same-origin', redirect: 'manual' });
    if (res.type === 'opaqueredirect') {
      markEdgeSignedOut();
      return 'held';
    }
    // A 401 may be termag's own session (requireAuth) rather than the edge's, which AuthContext
    // handles: no redirect, so no nonce reset, and not the edge mark's to set. Ask again later.
    if (res.status === 401) return 'retry';
    if (res.status === 404) {
      // Remembered only when the route lets it be kept, as the browser's own cache does: a
      // no_photo it sends with no-store (the image unreadable right now, or a dead CDN URL just
      // dropped so the next request looks the person up again) is asked again later.
      const body = await res.json().catch(() => null) as { code?: string } | null;
      const keep = !/no-store/i.test(res.headers.get('cache-control') ?? '');
      return body?.code === 'no_photo' && keep ? 'none' : 'retry';
    }
    if (!res.ok) return 'retry';
    // The route answers only image types, with nosniff (routes/users.ts).
    return { url: URL.createObjectURL(await res.blob()) };
  } catch {
    return 'retry';
  }
}

function photoFor(src: string): Promise<Read> {
  let p = reading.get(src);
  if (!p) {
    p = readPhoto(src).then(got => {
      if (got !== 'held' && got !== 'retry') remember(src, got);
      return got;
    }).finally(() => reading.delete(src));
    reading.set(src, p);
  }
  return p;
}

/**
 * The object URL of the photo at `src` once it has loaded (null while loading, without one, or
 * for a null src), and what to call when the browser can't draw it: the bytes arrived but don't
 * decode, so the person is remembered as having none and gets their initials back.
 */
export function usePhoto(src: string | null): [string | null, () => void] {
  const [url, setUrl] = useState<string | null>(() => {
    const known = src ? photos.get(src) : undefined;
    return known && known !== 'none' ? known.url : null;
  });
  useEffect(() => {
    if (!src) { setUrl(null); return; }
    let live = true;
    let off: (() => void) | null = null;
    const load = () => {
      const known = photos.get(src);
      if (known) { setUrl(known === 'none' ? null : known.url); return; }
      setUrl(null);
      void photoFor(src).then(got => {
        if (!live) return;
        if (got === 'held') {
          // Try again once this tab's view of the edge session changes (a sign-in).
          off ??= onEdgeSessionChange(() => { if (!isEdgeSignedOut()) { off?.(); off = null; load(); } });
          return;
        }
        setUrl(got === 'none' || got === 'retry' ? null : got.url);
      });
    };
    const unwatch = watch(src, () => {
      const known = photos.get(src);
      if (live && known) setUrl(known === 'none' ? null : known.url);
    });
    load();
    return () => { live = false; off?.(); unwatch(); };
  }, [src]);
  const broken = () => {
    if (!src) return;
    const known = photos.get(src);
    if (known && known !== 'none') URL.revokeObjectURL(known.url);
    remember(src, 'none');
    setUrl(null);
  };
  return [url, broken];
}

/** Forget what was read, for tests. */
export function resetPhotos(): void {
  photos.clear();
  reading.clear();
  watchers.clear();
}

/** A GitHub user login, as GitHub allows them; a bot's `name[bot]` is never anyone in termag, so isn't asked. */
const GITHUB_LOGIN = /^[a-z0-9](?:-?[a-z0-9]){0,38}$/i;

export interface PersonAvatarProps {
  /** The person's termag user id; without one or a GitHub login (an invitee), only initials. */
  userId?: string | null;
  /** Their GitHub login, where that's all the place knows (`userId` wins when both are given). */
  githubLogin?: string | null;
  /** What to draw without a photo, as the place computed it before. */
  initials: string;
  look?: 'launchpad' | 'plain';
  /** LaunchPad's size, for the `launchpad` look. */
  size?: 'small' | 'medium' | 'large';
  className?: string;
}

export function PersonAvatar({ userId, githubLogin, initials, look = 'launchpad', size = 'medium', className }: PersonAvatarProps) {
  const photosOn = useFlag(FLAGS.slackPhotos, false);
  const src = !photosOn ? null
    : userId ? usersApi.photoUrl(userId)
    : githubLogin && GITHUB_LOGIN.test(githubLogin) ? usersApi.githubPhotoUrl(githubLogin)
    : null;
  const [photo, broken] = usePhoto(src);
  if (photo) {
    const cls = look === 'launchpad' ? avatarStyles({ size, className }) : className;
    return <img src={photo} alt="" aria-hidden="true" className={cls ? `${cls} person-avatar-photo` : 'person-avatar-photo'} data-person-photo="" onError={broken} />;
  }
  if (look === 'plain') return <span className={className} aria-hidden="true">{initials}</span>;
  return <InitialsAvatar size={size} className={className} aria-hidden="true">{initials}</InitialsAvatar>;
}
