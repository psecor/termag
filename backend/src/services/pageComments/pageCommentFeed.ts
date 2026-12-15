/**
 * Page comments arriving live. The process
 * that writes a comment sends what changed as a Postgres NOTIFY on
 * PAGE_COMMENT_CHANNEL; every process hears it over its one LISTEN connection
 * (services/pgListener.ts) and sends a `page-comment` frame to the status
 * sockets of the people who can read the space right now, decided as
 * spaceFileFeed.ts decides a file change. The frame names the space, the
 * file and the thread, never a comment's text: the browser reads the page's
 * comments again through the routes, which check access themselves.
 */
import { NOTIFY_PAYLOAD_MAX } from '../askReplyBus';
import { resolveSpaceAccess } from '../spaces/spaceAccess';
import type { FeedClient } from '../spaces/spaceFileFeed';
import type { SpaceStore } from '../spaces/spaceStore';

export const PAGE_COMMENT_CHANNEL = 'termag_page_comment';

export type CommentChangeKind = 'add' | 'reply' | 'resolve' | 'reopen' | 'rm' | 'send' | 'unsend';
const KINDS = new Set<CommentChangeKind>(['add', 'reply', 'resolve', 'reopen', 'rm', 'send', 'unsend']);

export interface CommentChange {
  spaceId: string;
  path: string;
  kind: CommentChangeKind;
  /** The thread it happened in. */
  thread: string;
}

export function commentChangePayload(c: CommentChange): string | null {
  const payload = JSON.stringify({ s: c.spaceId, p: c.path, k: c.kind, t: c.thread });
  // A path is at most 1024 bytes (spacePaths.ts), so this fits; a payload that doesn't is dropped, not cut.
  return Buffer.byteLength(payload, 'utf8') <= NOTIFY_PAYLOAD_MAX ? payload : null;
}

export function parseCommentChange(payload: string): CommentChange | null {
  let v: unknown;
  try { v = JSON.parse(payload); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.s !== 'string' || !o.s || typeof o.p !== 'string' || !o.p || typeof o.t !== 'string' || !o.t) return null;
  if (!KINDS.has(o.k as CommentChangeKind)) return null;
  return { spaceId: o.s, path: o.p, kind: o.k as CommentChangeKind, thread: o.t };
}

export interface PageCommentFrame {
  type: 'page-comment';
  space?: string;
  path?: string;
  kind?: CommentChangeKind;
  thread?: string;
  resync?: true;
}

export function pageCommentFeed(deps: { store: Pick<SpaceStore, 'findSpace' | 'memberRoles'>; clients: () => Iterable<FeedClient> }) {
  async function sendTo(admit: (userId: string) => Promise<boolean>, frame: PageCommentFrame): Promise<number> {
    const byUser = new Map<string, FeedClient[]>();
    for (const c of deps.clients()) {
      const list = byUser.get(c.userId);
      if (list) list.push(c); else byUser.set(c.userId, [c]);
    }
    const body = JSON.stringify(frame);
    let sent = 0;
    await Promise.all([...byUser].map(async ([userId, list]) => {
      if (!await admit(userId).catch(() => false)) return;
      for (const c of list) { c.send(body); sent++; }
    }));
    return sent;
  }

  return {
    async deliver(change: CommentChange): Promise<number> {
      const space = await deps.store.findSpace(change.spaceId);
      // findSpace also matches a name; only the space with this id counts.
      if (!space || space.id !== change.spaceId) return 0;
      const members = await deps.store.memberRoles(space.id);
      const grantedBoxIds = new Set<string>();
      return sendTo(async userId => resolveSpaceAccess({ kind: 'user', userId }, { space, members, grantedBoxIds }) !== null, {
        type: 'page-comment', space: space.name, path: change.path, kind: change.kind, thread: change.thread,
      });
    },

    /** After this process's LISTEN connection came back: comments may have gone by unheard. Names nothing. */
    resync(): Promise<number> {
      return sendTo(async () => true, { type: 'page-comment', resync: true });
    },
  };
}
