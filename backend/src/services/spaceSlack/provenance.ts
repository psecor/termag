/**
 * Who wrote what a space orchestrator's session loads ("Who gets which turn").
 *
 * A runner turn runs with tools (`auto`) only when nothing the session loaded was written by anyone else. That
 * is decided by **provenance** (the space's write events), never by who is a member today: text from a former
 * member, or an earlier version someone else wrote, still counts. It fails closed: a stored version with no
 * matching write event (written before auditing, or a raw upload never confirmed) counts as not the runner's.
 * A space with Slack on keeps its write events for good (spaceMemory.ts pruneEventsWhere), so an old file
 * still has its writer.
 *
 * Mixed is **sticky for the session**: once a session has loaded content not authored by the runner, its
 * thread is marked (`mixedAt`, `mixedReasons`) and every later turn of that session is `guest`, even after the
 * author leaves, the file is deleted or the memory rewritten. Only a fresh session (Clear, a new thread)
 * re-runs the check (`ThreadProvenanceStore.reset`).
 *
 * Everything here but `spaceAuthors` is pure. The thread state lives behind `ThreadProvenanceStore`: its
 * columns (`SlackAgentThread.mixedAt`, `mixedReasons`, `memoryVersions`) are migration 1 of the tech spec
 * (§3.3), which M2 owns, so the Prisma store lands with M2; `memoryProvenanceStore` serves tests until then.
 */
import { isMemoryPath, VERSION_WRITE_ACTIONS } from '../spaces/spaceMemory';

/** The write events that make a stored version (spaces.ts `recordPut`, the move route). */
export const WRITE_ACTIONS = VERSION_WRITE_ACTIONS;

/** One stored version of a space file: what a box's mirror or memory snapshot may hold. */
export interface StoredVersion {
  path: string;
  versionId: string | null;
  /** Its ETag, which is what a box knows a loaded file by (agent/chat-guest.js memoryLoadedOf); absent when unknown. */
  etag?: string | null;
  /** When it was stored (S3's LastModified), which ties a move's copy to its move; absent when unknown. */
  at?: Date | null;
}

/** The parts of a `SpaceEvent` provenance reads. */
export interface WriteEvent {
  actorUserId: string;
  action: string;
  path: string | null;
  versionId: string | null;
  /** When it was recorded (SpaceEvent.at); a move's copy is stored just before its event. */
  at?: Date | null;
}

/** How long before its `file.mv` event a move's copies may have been stored (a folder of many files copies one by one). */
export const MOVE_COPY_WINDOW_MS = 15 * 60_000;
/** And after it, for clock skew between S3 and the orchestrator. */
export const MOVE_COPY_SKEW_MS = 60_000;

/** Whether `path` is `target`, or under it when `target` is a folder (`a/`, as a folder move records it). */
function covers(target: string, path: string): boolean {
  return path === target || (target.endsWith('/') && path.startsWith(target));
}

/** Where a file at `path` came from, through a move `from -> to` that covers it (a file, or a folder's file). */
function sourceOf(at: { to: string; from: string }, path: string): string {
  return at.to.endsWith('/') && at.from.endsWith('/') && path.startsWith(at.to) ? at.from + path.slice(at.to.length) : at.from;
}

export interface Authorship {
  /** Every writer of these versions (and of every write event in scope), current and earlier. */
  authors: Set<string>;
  /** Versions no write event accounts for: counted as someone else's. */
  unattributed: StoredVersion[];
  /** The listing stopped at its cap: what wasn't seen counts as someone else's. */
  truncated: boolean;
}

const isWrite = (e: WriteEvent): boolean => (WRITE_ACTIONS as readonly string[]).includes(e.action);

/** The path a write event left a version at, and for a move the path its content came from. */
export function writePaths(e: Pick<WriteEvent, 'action' | 'path'>): { to: string; from: string | null } | null {
  if (!e.path) return null;
  if (e.action !== 'file.mv') return { to: e.path, from: null };
  const at = e.path.indexOf(' -> ');
  return at < 0 ? null : { to: e.path.slice(at + 4), from: e.path.slice(0, at) };
}

/**
 * The writers of `versions`, matched to write events by `(path, versionId)`, plus every writer of a write
 * event in `events` (which the caller has already scoped, e.g. to memory), so a version since deleted or
 * overwritten still counts. A move's content is its source's: the writers of the source path count for the
 * destination too. A version with no `versionId`, or none that matches, is unattributed.
 */
export function authorsOfVersions(versions: readonly StoredVersion[], events: readonly WriteEvent[], truncated = false): Authorship {
  const writes = events.filter(isWrite);
  const byVersion = new Map<string, string>();
  for (const e of writes) {
    const at = writePaths(e);
    if (e.versionId && at) byVersion.set(`${at.to}\0${e.versionId}`, e.actorUserId);
  }
  const authors = new Set(writes.map(e => e.actorUserId));
  const unattributed: StoredVersion[] = [];
  // A move records no version id for what it copied: its copy is a version at a destination it covers, stored
  // in the minutes before its event. Its writers are the mover and the source's, both already among `authors`
  // (eventsFor follows a move back to its source). A version at that path from any other time is not the copy.
  // Only a copy whose source has a write event from before the move: one with none (written before events were kept,
  // or never recorded) has no known writer, and moving it doesn't make it the mover's (review 4590625515).
  const moves = writes.flatMap((e, i) => {
    const at = e.action === 'file.mv' ? writePaths(e) : null;
    return at?.from && e.at ? [{ to: at.to, from: at.from, at: e.at.getTime(), i }] : [];
  });
  // Whether `src` has a write before position `bound` in `writes` (oldest first), and at or before the move at
  // that position. A write, not a move: a move into the source only carries what its own source had, so it counts
  // only when that was written before it, back to a put (review 4590853945: a file never put, moved twice, is still
  // nobody's). Each step back takes an earlier position, so the walk ends, and its answer for (path, position) is
  // the same from every branch: memoised, it costs paths x positions, not one walk per chain of moves (moving a
  // file back and forth forty times once took 2^28 calls, review 4591059946).
  const memo = new Map<string, boolean>();
  const sourceWritten = (src: string, bound: number): boolean => {
    const key = `${src}\0${bound}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const before = writes[bound]?.at?.getTime() ?? Infinity;
    let found = false;
    for (let j = 0; j < bound && !found; j++) {
      const e = writes[j];
      const w = writePaths(e);
      if (!w || !covers(w.to, src) || (e.at && e.at.getTime() > before)) continue;
      found = !w.from || sourceWritten(sourceOf(w as { to: string; from: string }, src), j);
    }
    memo.set(key, found);
    return found;
  };
  const isMoveCopy = (v: StoredVersion) => !!v.at && moves.some(m =>
    covers(m.to, v.path) && v.at!.getTime() >= m.at - MOVE_COPY_WINDOW_MS && v.at!.getTime() <= m.at + MOVE_COPY_SKEW_MS
    && sourceWritten(sourceOf(m, v.path), m.i));
  for (const v of versions) {
    const author = v.versionId ? byVersion.get(`${v.path}\0${v.versionId}`) : undefined;
    if (author) authors.add(author);
    else if (!isMoveCopy(v)) unattributed.push(v);
  }
  return { authors, unattributed, truncated };
}

/**
 * The write events that bear on `paths`: their own writes, and a move's source's writes, transitively (a
 * file moved twice still carries its first writer). `inScope` picks the destinations to start from. A folder
 * move (`a/ -> b/`) covers every file under it, both ways: a file under `b/` came from under `a/`, and every
 * write under `a/` is that file's history.
 *
 * `events` are oldest first. History runs backward in time: a path reached through a move is wanted only up to
 * that move (its later writes aren't the moved content's), and only earlier moves are followed from it. So a
 * move never reapplies to the ancestry it produced, and the walk ends (moves `a/sub/ -> b/` then `b/ -> a/` once
 * looped forever, review 4590624598).
 */
export function eventsFor(events: readonly WriteEvent[], inScope: (path: string) => boolean, seeds: readonly string[] = []): WriteEvent[] {
  const writes = events.filter(isWrite);
  // Each wanted path, with the position its history runs up to (exclusive): Infinity for what the scope names.
  const bound = new Map<string, number>();
  const want = (p: string, until: number) => {
    const was = bound.get(p);
    if (was !== undefined && was >= until) return false;
    bound.set(p, until);
    return true;
  };
  // `seeds`: the exact files a snapshot holds, which a folder move covers though no predicate names its folder.
  for (const p of seeds) want(p, Infinity);
  for (const e of writes) { const at = writePaths(e); if (at && inScope(at.to)) want(at.to, Infinity); }
  const wantedAt = (i: number) => [...bound].filter(([, until]) => until > i).map(([w]) => w);
  // Follow moves back to their sources until nothing new is added. Every source gets a bound below the one it
  // came from, so this ends within one pass per move.
  for (let grew = true; grew;) {
    grew = false;
    writes.forEach((e, i) => {
      const at = writePaths(e);
      if (!at?.from) return;
      const move = at as { to: string; from: string };
      const live = wantedAt(i);
      // The whole source when the destination itself is wanted (a file move, a folder the scope takes whole, or a
      // destination inside a wanted folder); otherwise each wanted file under a moved folder maps to its own file
      // in the source, and an unrelated file there stays out (review 4497259878).
      const whole = inScope(move.to) || live.some(w => w === move.to || covers(w, move.to));
      const sources = [
        ...(whole ? [move.from] : []),
        ...live.filter(w => w !== move.to && covers(move.to, w)).map(w => sourceOf(move, w)),
      ];
      for (const src of sources) if (want(src, i)) grew = true;
    });
  }
  return writes.filter((e, i) => {
    const at = writePaths(e);
    return !!at && wantedAt(i).some(w => w === at.to || covers(w, at.to) || covers(at.to, w));
  });
}

/** Whether anyone but the runner wrote any of it, failing closed on what can't be attributed. */
export function writtenByOthers(runnerUserId: string, a: Authorship | null): boolean {
  if (!a) return false;
  if (a.truncated || a.unattributed.length > 0) return true;
  for (const id of a.authors) if (id !== runnerUserId) return true;
  return false;
}

/** The other writers, by user id, for the context summary ("last written by <name>"). */
export function otherAuthors(runnerUserId: string, a: Authorship | null): string[] {
  return a ? [...a.authors].filter(id => id !== runnerUserId).sort() : [];
}

/** Why a session is mixed; kept on the thread (`mixedReasons`) and shown when the runner elevates. */
export type MixedReason =
  | { kind: 'memory'; authors: string[]; unattributed: number }
  | { kind: 'files'; authors: string[]; unattributed: number; truncated: boolean }
  /** Another person's message in the thread or the session's transcript; null is a Slack user termag can't map. */
  | { kind: 'messages'; authors: Array<string | null> }
  /** The turn was routed with a note built from someone else's request (§5.5). */
  | { kind: 'router-note' };

export interface ContextFacts {
  runnerUserId: string;
  /** The session's memory snapshot's authorship, or null when the session loads no memory. */
  memory: Authorship | null;
  /** The space's files' authorship (any version of any file a mirror may expose), or null when none reach the box. */
  files: Authorship | null;
  /** The termag user of each message in the thread and transcript, null for an unmapped Slack user. */
  messageAuthors: ReadonlyArray<string | null>;
  routerNote: boolean;
}

/** What, in this turn's context, someone other than the runner wrote. Empty: the context is not mixed. */
export function mixedReasonsFor(f: ContextFacts): MixedReason[] {
  const reasons: MixedReason[] = [];
  if (writtenByOthers(f.runnerUserId, f.memory)) {
    reasons.push({ kind: 'memory', authors: otherAuthors(f.runnerUserId, f.memory), unattributed: f.memory!.unattributed.length });
  }
  if (writtenByOthers(f.runnerUserId, f.files)) {
    reasons.push({
      kind: 'files', authors: otherAuthors(f.runnerUserId, f.files), unattributed: f.files!.unattributed.length, truncated: f.files!.truncated,
    });
  }
  const others = [...new Set(f.messageAuthors.filter(a => a !== f.runnerUserId))];
  if (others.length) reasons.push({ kind: 'messages', authors: others });
  if (f.routerNote) reasons.push({ kind: 'router-note' });
  return reasons;
}

/** Two reason lists as one, each kind once, its authors unioned: a session only ever gains reasons. */
export function mergeReasons(a: readonly MixedReason[], b: readonly MixedReason[]): MixedReason[] {
  const out = new Map<MixedReason['kind'], MixedReason>();
  for (const r of [...a, ...b]) {
    const had = out.get(r.kind);
    if (!had) { out.set(r.kind, structuredClone(r)); continue; }
    if (had.kind === 'router-note' || r.kind === 'router-note') continue;
    if (had.kind === 'messages' && r.kind === 'messages') {
      had.authors = [...new Set([...had.authors, ...r.authors])];
    } else if ((had.kind === 'memory' || had.kind === 'files') && (r.kind === 'memory' || r.kind === 'files')) {
      had.authors = [...new Set([...had.authors, ...r.authors])].sort();
      had.unattributed = Math.max(had.unattributed, r.unattributed);
      if (had.kind === 'files' && r.kind === 'files') had.truncated = had.truncated || r.truncated;
    }
  }
  return [...out.values()];
}

// ── The session's sticky state ─────────────────────────────────────────────

export interface ThreadProvenance {
  mixedAt: Date | null;
  mixedReasons: MixedReason[] | null;
  /** The `(path, versionId)` list the session's first turn was served (GET /spaces/:space/memory). */
  memoryVersions: StoredVersion[] | null;
}

/** The thread's provenance state, keyed by its session key (`<channel>:<threadTs>`). */
export interface ThreadProvenanceStore {
  get(key: string): Promise<ThreadProvenance | null>;
  /** Sets mixedAt once (the first time) and merges the reasons; never clears either. */
  markMixed(key: string, reasons: MixedReason[], at: Date): Promise<void>;
  /** The session's memory snapshot: written at its first turn only. */
  setMemoryVersions(key: string, versions: StoredVersion[]): Promise<void>;
  /** A fresh session (Clear, or the thread's session reset): forget everything, so the next turn checks again. */
  reset(key: string): Promise<void>;
}

/** An in-process store, for tests and until M2's columns exist. */
export function memoryProvenanceStore(): ThreadProvenanceStore & { rows: Map<string, ThreadProvenance> } {
  const rows = new Map<string, ThreadProvenance>();
  const row = (key: string) => rows.get(key) ?? { mixedAt: null, mixedReasons: null, memoryVersions: null };
  return {
    rows,
    async get(key) { const r = rows.get(key); return r ? structuredClone(r) : null; },
    async markMixed(key, reasons, at) {
      const r = row(key);
      rows.set(key, { ...r, mixedAt: r.mixedAt ?? at, mixedReasons: mergeReasons(r.mixedReasons ?? [], reasons) });
    },
    async setMemoryVersions(key, versions) {
      const r = row(key);
      if (r.memoryVersions === null) rows.set(key, { ...r, memoryVersions: [...versions] });
    },
    async reset(key) { rows.delete(key); },
  };
}

export interface SessionMix {
  mixed: boolean;
  /** Every reason the session has gathered, this turn's included. */
  reasons: MixedReason[];
  /** When the session first became mixed. */
  mixedAt: Date | null;
}

/**
 * This turn's context against the session's sticky state: mixed if it was before or is now, and recorded when
 * it newly is. Call it before every turn, with the facts as the turn will load them.
 */
export async function settleSessionMix(store: ThreadProvenanceStore, key: string, now: ReadonlyArray<MixedReason>, at = new Date()): Promise<SessionMix> {
  const before = await store.get(key);
  if (now.length) await store.markMixed(key, [...now], at);
  const reasons = mergeReasons(before?.mixedReasons ?? [], now);
  const mixedAt = before?.mixedAt ?? (now.length ? at : null);
  return { mixed: mixedAt !== null, reasons, mixedAt };
}

/**
 * The memory versions a session is judged on: the ones it was served at its first turn when known, and the
 * space's current ones otherwise. Both, when the serving was seen: a write between the check and the box's
 * fetch then counts too, which can only make the turn more confined.
 */
export function sessionMemoryVersions(snapshot: StoredVersion[] | null, served: StoredVersion[] | null, current: StoredVersion[]): StoredVersion[] {
  const all = [...(snapshot ?? current), ...(served ?? [])];
  const seen = new Set<string>();
  return all.filter(v => {
    const k = `${v.path}\0${v.versionId ?? ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── Reading a space's authorship ───────────────────────────────────────────

/** How many stored versions a check lists before it stops and fails closed. */
export const MAX_VERSIONS_CHECKED = 5000;
/**
 * How many write events a check reads before it stops and fails closed: a linked space keeps its events for good,
 * so a turn never walks an unbounded history (review 4623154444).
 */
export const MAX_EVENTS_CHECKED = 20_000;

export interface AuthorsDeps {
  /**
   * The space's write events (file.put, file.put.signed, file.mv), up to `max`; `truncated` past it (the check then
   * fails closed, as a truncated version list does). Oldest first (by `at`): eventsFor walks moves back in this order.
   */
  writeEvents(spaceId: string, max: number): Promise<{ events: WriteEvent[]; truncated: boolean }>;
  /** Every stored version under the space (current and noncurrent), up to `max`; `truncated` past it. */
  versions(spaceId: string, max: number): Promise<{ versions: StoredVersion[]; truncated: boolean }>;
}

/**
 * `spaceAuthors(spaceId, { paths? })`: the writers of every version of the space's files (or of `paths`
 * only, e.g. a session's memory snapshot), and what can't be attributed. `scope: 'memory'` reads only the
 * memory paths (`isMemoryPath`); `scope: 'files'` reads every path, since the box's mirror holds them all.
 *
 * When the events alone already show another writer the versions aren't listed: that is enough to be mixed.
 */
export async function spaceAuthors(
  spaceId: string,
  opts: { scope: 'memory' | 'files'; paths?: readonly StoredVersion[] },
  deps: AuthorsDeps,
  runnerUserId: string | null = null,
): Promise<Authorship> {
  const inScope = opts.scope === 'memory' ? isMemoryPath : () => true;
  const { events: all, truncated: eventsTruncated } = await deps.writeEvents(spaceId, MAX_EVENTS_CHECKED);
  if (opts.paths) {
    // A snapshot: exactly these versions, and every writer of their paths (earlier versions, moves in) too.
    const paths = new Set(opts.paths.map(v => v.path));
    return authorsOfVersions(opts.paths, eventsFor(all, p => paths.has(p), [...paths]), eventsTruncated);
  }
  const events = eventsFor(all, inScope);
  // Events past the cap may name another writer: mixed, without listing the versions.
  const early = authorsOfVersions([], events, eventsTruncated);
  if (eventsTruncated || (runnerUserId && writtenByOthers(runnerUserId, early))) return early;
  const listed = await deps.versions(spaceId, MAX_VERSIONS_CHECKED);
  return authorsOfVersions(listed.versions.filter(v => inScope(v.path)), events, listed.truncated);
}
