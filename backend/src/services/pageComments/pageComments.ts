/**
 * Page comments: what a comment and its anchor may
 * hold, checked before anything is stored, and how a page's comments are
 * shown to a caller. Pure; the routes are routes/pageComments.ts and the
 * rows services/pageComments/pageCommentStore.ts.
 *
 * Everything here comes from a client (the browser's comment layer or
 * `termag comment`), and the anchor in particular from a page termag doesn't
 * trust, so each field has a type, a size and a shape, and anything else in
 * the object is dropped.
 */

/** A comment's longest body, in characters. */
export const BODY_MAX = 4000;
/** The most an anchor may weigh once checked, as JSON. */
export const ANCHOR_MAX_BYTES = 4096;
/** A thread's most replies; past it, a reply is refused (409 thread_full). */
export const REPLIES_MAX = 200;
/** The most threads on one page; past it, a new thread is refused (409 page_full). */
export const THREADS_MAX = 500;

/** The ways a thread's element is found again. */
export interface PageAnchor {
  v: 1;
  /** The element's own id, when it had a unique one. */
  id?: string;
  /** A structural path from <body>: `tag` or `tag:n` (the nth of that tag among its siblings, from 1) joined by `>`. */
  path?: string;
  /** The text commented on (a selection, or the element's own text), with what came just before and after it. */
  quote?: { exact: string; prefix?: string; suffix?: string };
  /** The quote's words as a person reads them (a table row's cells apart): the thread's name in the list. */
  label?: string;
  /** What the element looked like: its tag, classes, the start of its text and its number of child elements. */
  fp?: { tag: string; cls?: string[]; text?: string; kids?: number };
  /** Where in the element the pin sits, as fractions of its width and height. */
  at?: { x: number; y: number };
  /** On a Markdown file: the slug of the heading before the commented block, its section (frontend mdAnchor.ts). */
  under?: string;
}

export class CommentInputError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

function bad(message: string, code = 'invalid_comment'): never {
  throw new CommentInputError(message, code);
}

/** Control characters other than tab and newline: never kept in a body or an anchor's text. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;

/** A body as it is stored: trimmed, line endings made `\n`, control characters dropped; refused when empty or too long. */
export function parseBody(v: unknown): string {
  if (typeof v !== 'string') bad('body must be text');
  const body = v.replace(/\r\n?/g, '\n').replace(CONTROL, '').trim();
  if (!body) bad('A comment needs some text', 'empty_comment');
  if (body.length > BODY_MAX) bad(`A comment is at most ${BODY_MAX} characters`, 'comment_too_long');
  return body;
}

function text(v: unknown, max: number, field: string, { keepEdges = false } = {}): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') bad(`anchor.${field} must be text`, 'invalid_anchor');
  const s = v.replace(CONTROL, '');
  const out = keepEdges ? s : s.trim();
  if (out.length > max) bad(`anchor.${field} is at most ${max} characters`, 'invalid_anchor');
  return out || undefined;
}

const TAG = /^[a-z][a-z0-9-]{0,31}$/;
const PATH_STEP = /^[a-z][a-z0-9-]{0,31}(:[1-9][0-9]{0,4})?$/;
/** A heading's slug, as GitHub makes it: letters, digits, `-` and `_`. */
const SLUG = /^[\p{L}\p{N}_-]{1,200}$/u;

function fraction(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) bad(`anchor.at.${field} must be between 0 and 1`, 'invalid_anchor');
  return Math.round(v * 10000) / 10000;
}

/**
 * The anchor as it is stored, from what a client sent: known fields only,
 * each checked, at least one way to find the element (id, path or quote),
 * and at most ANCHOR_MAX_BYTES as JSON.
 */
export function parseAnchor(v: unknown): PageAnchor {
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad('anchor must be an object', 'invalid_anchor');
  const o = v as Record<string, unknown>;
  const out: PageAnchor = { v: 1 };
  const id = text(o.id, 200, 'id');
  if (id) out.id = id;
  const path = text(o.path, 1000, 'path');
  if (path) {
    const steps = path.split('>');
    if (steps.length > 64 || !steps.every(s => PATH_STEP.test(s))) bad('anchor.path must be tag[:n] steps joined by >', 'invalid_anchor');
    out.path = path;
  }
  if (o.quote !== undefined && o.quote !== null) {
    if (typeof o.quote !== 'object' || Array.isArray(o.quote)) bad('anchor.quote must be an object', 'invalid_anchor');
    const q = o.quote as Record<string, unknown>;
    const exact = text(q.exact, 500, 'quote.exact');
    if (exact) {
      out.quote = { exact };
      const prefix = text(q.prefix, 64, 'quote.prefix', { keepEdges: true });
      const suffix = text(q.suffix, 64, 'quote.suffix', { keepEdges: true });
      if (prefix) out.quote.prefix = prefix;
      if (suffix) out.quote.suffix = suffix;
      // Only the quote as a person reads it: the same characters once spaces and ' · ' are out of both. Any other
      // label is dropped, so a thread is never named with words other than the quote it keeps (security review, #2613;
      // frontend pageComments/frameProtocol.ts labelFits).
      const label = text(o.label, 600, 'label');
      const key = (s: string) => s.replace(/[\s\u00b7]+/g, '');
      if (label && key(label) === key(exact)) out.label = label;
    }
  }
  if (o.fp !== undefined && o.fp !== null) {
    if (typeof o.fp !== 'object' || Array.isArray(o.fp)) bad('anchor.fp must be an object', 'invalid_anchor');
    const f = o.fp as Record<string, unknown>;
    if (typeof f.tag !== 'string' || !TAG.test(f.tag)) bad('anchor.fp.tag must be a tag name', 'invalid_anchor');
    out.fp = { tag: f.tag };
    if (f.cls !== undefined) {
      if (!Array.isArray(f.cls) || f.cls.length > 16) bad('anchor.fp.cls is at most 16 class names', 'invalid_anchor');
      const cls = f.cls.map((c, i) => text(c, 64, `fp.cls[${i}]`)).filter((c): c is string => !!c);
      if (cls.length) out.fp.cls = cls;
    }
    const t = text(f.text, 160, 'fp.text');
    if (t) out.fp.text = t;
    if (f.kids !== undefined) {
      if (!Number.isSafeInteger(f.kids) || (f.kids as number) < 0 || (f.kids as number) > 100000) bad('anchor.fp.kids must be a count', 'invalid_anchor');
      out.fp.kids = f.kids as number;
    }
  }
  if (o.at !== undefined && o.at !== null) {
    if (typeof o.at !== 'object' || Array.isArray(o.at)) bad('anchor.at must be an object', 'invalid_anchor');
    const a = o.at as Record<string, unknown>;
    out.at = { x: fraction(a.x, 'x'), y: fraction(a.y, 'y') };
  }
  if (o.under !== undefined && o.under !== null) {
    if (typeof o.under !== 'string' || !SLUG.test(o.under)) bad('anchor.under must be a heading slug, at most 200 characters', 'invalid_anchor');
    out.under = o.under;
  }
  if (!out.id && !out.path && !out.quote) bad('An anchor needs an id, a path or a quote', 'invalid_anchor');
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > ANCHOR_MAX_BYTES) bad(`An anchor is at most ${ANCHOR_MAX_BYTES} bytes`, 'invalid_anchor');
  return out;
}

/** A stored comment, thread or reply (PageComment). */
export interface PageCommentRecord {
  id: string;
  spaceId: string;
  targetKind: string;
  path: string;
  threadId: string | null;
  anchor: unknown;
  body: string;
  authorUserId: string;
  actorInstanceId: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedById: string | null;
  /** The box whose agent resolved it, when a box token did. */
  resolvedByInstanceId: string | null;
  sentAt: Date | null;
  sentById: string | null;
  sentBatch: string | null;
  sentToProjectId: string | null;
  sentToWorkstream: string | null;
  sentToName: string | null;
  sentState: string | null;
  /** The chat turn that took its batch, once the box's answer named it: that turn's end settles it (sentSettle.ts). */
  sentTurnId: string | null;
}

/** How a thread sent to an agent stands: being worked on, answered with a reply and left open, or resolved. */
export type SentState = 'working' | 'replied' | 'done';
export const SENT_STATES: readonly SentState[] = ['working', 'replied', 'done'];

/** The most threads one send takes. */
export const SEND_MAX = 50;
/** The longest session name a send records. */
export const SESSION_NAME_MAX = 120;

/** Who wrote something, as a viewer sees it. `box` names the box whose agent wrote it, with its owner's role. */
export interface AuthorView {
  userId: string;
  name: string;
  box?: string;
}

export interface CommentView {
  id: string;
  author: AuthorView;
  body: string;
  createdAt: string;
  /** Whether the caller may remove it: their own, or any for an editor or owner; nothing in a read-only space. */
  canRemove: boolean;
}

/**
 * A thread someone sent to one of their agent sessions, as anyone in the space sees it: when, by whom, the session's
 * name and how it stands. The sender alone also sees which session (`projectId`, `workstream`) and the batch.
 */
export interface SentView {
  at: string;
  by: AuthorView;
  to: { name: string; projectId?: string; workstream?: string };
  state: SentState;
  batch?: string;
}

export interface ThreadView extends CommentView {
  path: string;
  anchor: PageAnchor | null;
  resolved: { at: string; by: AuthorView } | null;
  sent: SentView | null;
  replies: CommentView[];
}

export interface Names {
  person: (userId: string) => string;
  box: (instanceId: string) => string | null;
}

/** A stored anchor read back, or null when it no longer passes the checks (it never should). */
export function storedAnchor(v: unknown): PageAnchor | null {
  try { return parseAnchor(v); } catch { return null; }
}

function author(c: Pick<PageCommentRecord, 'authorUserId' | 'actorInstanceId'>, names: Names): AuthorView {
  const box = c.actorInstanceId ? names.box(c.actorInstanceId) : null;
  return { userId: c.authorUserId, name: names.person(c.authorUserId), ...(box ? { box } : {}) };
}

function sentView(c: PageCommentRecord, names: Names, viewer: string | null): SentView | null {
  if (!c.sentAt || !c.sentById || !c.sentState || !(SENT_STATES as readonly string[]).includes(c.sentState)) return null;
  const mine = c.sentById === viewer;
  return {
    at: c.sentAt.toISOString(),
    by: author({ authorUserId: c.sentById, actorInstanceId: null }, names),
    to: {
      name: c.sentToName || 'an agent',
      ...(mine && c.sentToProjectId && c.sentToWorkstream ? { projectId: c.sentToProjectId, workstream: c.sentToWorkstream } : {}),
    },
    state: c.sentState as SentState,
    ...(mine && c.sentBatch ? { batch: c.sentBatch } : {}),
  };
}

/** A session's name as a send records it: one line, control characters dropped, at most SESSION_NAME_MAX characters. */
export function parseSessionName(v: unknown): string {
  if (typeof v !== 'string') bad('to.name must be text', 'invalid_send');
  const name = v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (!name) bad('to.name is empty', 'invalid_send');
  return name.length > SESSION_NAME_MAX ? `${name.slice(0, SESSION_NAME_MAX - 1)}…` : name;
}

/** The thread ids a send names: 1 to SEND_MAX of them, each a comment id, without repeats. */
export function parseThreadIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0) bad('threads must list at least one thread', 'invalid_send');
  if (v.length > SEND_MAX) bad(`A send takes at most ${SEND_MAX} threads`, 'invalid_send');
  const ids = v.map(x => (typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x) ? x : bad('threads must be comment ids', 'invalid_send')));
  return [...new Set(ids)];
}

/**
 * A page's comments as threads, oldest first, each with its replies oldest
 * first. A reply whose thread isn't among `rows` is left out.
 */
export function threadViews(rows: PageCommentRecord[], names: Names, caller: { userId: string; moderator: boolean; canWrite?: boolean; person?: boolean }): ThreadView[] {
  const view = (c: PageCommentRecord): CommentView => ({
    id: c.id, author: author(c, names), body: c.body, createdAt: c.createdAt.toISOString(),
    canRemove: caller.canWrite !== false && (caller.moderator || c.authorUserId === caller.userId),
  });
  const sorted = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const threads = new Map<string, ThreadView>();
  for (const c of sorted) {
    if (c.threadId !== null) continue;
    threads.set(c.id, {
      ...view(c), path: c.path, anchor: storedAnchor(c.anchor),
      resolved: c.resolvedAt && c.resolvedById
        ? { at: c.resolvedAt.toISOString(), by: author({ authorUserId: c.resolvedById, actorInstanceId: c.resolvedByInstanceId }, names) }
        : null,
      // Only the sender, as a person (not a box with their role), sees which session and the batch (Devin, #2601).
      sent: sentView(c, names, caller.person === false ? null : caller.userId),
      replies: [],
    });
  }
  for (const c of sorted) {
    if (c.threadId === null) continue;
    threads.get(c.threadId)?.replies.push(view(c));
  }
  return [...threads.values()];
}

/**
 * A comment's path after its file moved: `from` is a file path, or a folder
 * ending in `/` whose files all moved under `to`. Null when it didn't move.
 */
export function movedCommentPath(path: string, from: string, to: string): string | null {
  if (from.endsWith('/')) return path.startsWith(from) ? to + path.slice(from.length) : null;
  return path === from ? to : null;
}
