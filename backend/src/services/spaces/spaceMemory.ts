/**
 * A space's shared agent memory, `.termag/`: the pure
 * part of what the orchestrator adds for it. The orchestrator never reads the
 * files: the box's CLI syncs, scans and indexes them (`termag space memory`).
 * Here are only the history it serves (who changed what, and why) and the
 * conditional writes it signs, so two agents editing one memory can't
 * silently overwrite each other.
 *
 * `.termag/tools/` is not memory: space tools are rendered to people, not
 * loaded into agents, so it has no writers, no log and no longer retention.
 * Nor is `.termag/skills/`: v1 loads memories only (plan-outbox #50), and
 * skills live in a repo's `.claude/skills/`, reviewed through PRs. Nor is
 * `.termag/automations/`, where each automation keeps its notes, state and
 * run logs (automations/spaceFolder.ts): its runs write there every time
 * they run, so its events would bury the memory log and never be pruned.
 * Nor is `.termag/processes/`, where each agent process keeps its definition's
 * BPMN/DMN versions, roles and dashboard: a new
 * version for every approved change, never loaded into sessions.
 */
import { findSecretsInText } from '../askPublish';
import type { SpaceEventRecord } from './spaceStore';

export const MEMORY_ROOT = '.termag/';
export const TOOLS_ROOT = '.termag/tools/';
export const SKILLS_ROOT = '.termag/skills/';
/** automations/spaceFolder.ts AUTOMATIONS_SPACE_ROOT (spaceMemory.test.ts holds them equal). */
export const AUTOMATIONS_ROOT = '.termag/automations/';
/** Agent processes' folders: one per process, its documents. */
export const PROCESSES_ROOT = '.termag/processes/';
/** The folders under `.termag/` that are not memory. */
const NOT_MEMORY = [TOOLS_ROOT, SKILLS_ROOT, AUTOMATIONS_ROOT, PROCESSES_ROOT];
/**
 * `.termag/` history is kept indefinitely (the person's decision, 2026-10-27):
 * it is the memory's changelog. Other events go after 90 days
 * (spaceSweeper.ts EVENT_RETENTION_MS). S3 keeps every version too, and a
 * space's used bytes count them all.
 */
export const MEMORY_EVENT_RETENTION = 'keep' as const;
export const NOTE_MAX_CHARS = 200;
export const MEMORY_LOG_MAX = 500;
/** The events that change a file: the ones the log and the writers are made of. */
export const MEMORY_ACTIONS = ['file.put', 'file.put.signed', 'file.rm', 'file.mv'] as const;

/** Whether a space path is memory: under `.termag/`, and not a tool, a skill, an automation's or a process's folder. */
export function isMemoryPath(path: string): boolean {
  return path.startsWith(MEMORY_ROOT) && path !== MEMORY_ROOT && !NOT_MEMORY.some(r => path.startsWith(r));
}

/** What a session loads (cli/src/spaceMemory.ts kindOf): prompt.md, and memory/ files one level down. */
export const MEMORY_PROMPT = `${MEMORY_ROOT}prompt.md`;
export const MEMORY_FILES_ROOT = `${MEMORY_ROOT}memory/`;

/** A path segment the box's loader takes (cli/src/spaceMemory.ts REL_SEGMENT_RE): no spaces, no leading dot. */
const LOADER_SEGMENT_RE = /^[A-Za-z0-9_@+][A-Za-z0-9._@+-]*$/;

/**
 * Whether a path is memory a session loads, as the box's loader decides it
 * (cli/src/spaceMemory.ts kindOf): `.termag/prompt.md` or one
 * `.termag/memory/<name>.md` whose name the loader takes (Devin, #2061).
 */
export function isLoadedMemoryPath(path: string): boolean {
  if (path === MEMORY_PROMPT) return true;
  if (!path.startsWith(MEMORY_FILES_ROOT) || !path.endsWith('.md')) return false;
  const rest = path.slice(MEMORY_FILES_ROOT.length);
  return rest.length > '.md'.length && !rest.includes('/') && LOADER_SEGMENT_RE.test(rest);
}

/** The most a memory file may hold and still load (cli/src/spaceMemory.ts LIMITS.memoryBytes; a prompt may hold 16 KiB). */
export const MEMORY_LOAD_BYTES = 8 * 1024;

/** What a box's sync loads at most (cli/src/spaceMemory.ts LIMITS, planLoad): the server's copy, for sessions/move-to's count. */
export const MEMORY_LOAD_LIMITS = { promptBytes: 16 * 1024, memoryBytes: MEMORY_LOAD_BYTES, memories: 200, totalFiles: 300, totalBytes: 2 * 1024 * 1024 } as const;

/**
 * The memory a box's sync would load from these files, as planLoad decides it
 * (prompt.md first, then the newest memories, within each file's cap and the
 * totals). Skills don't count: they aren't memory.
 */
export function loadedMemory(files: ReadonlyArray<{ path: string; size: number; modifiedAt: string | null }>): Set<string> {
  const L = MEMORY_LOAD_LIMITS;
  const byNewest = files.filter(f => isLoadedMemoryPath(f.path)).sort((a, b) => Number(b.path === MEMORY_PROMPT) - Number(a.path === MEMORY_PROMPT)
    || (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '') || a.path.localeCompare(b.path));
  const out = new Set<string>();
  let bytes = 0;
  let memories = 0;
  for (const f of byNewest) {
    if (f.size > (f.path === MEMORY_PROMPT ? L.promptBytes : L.memoryBytes)) continue;
    if (f.path !== MEMORY_PROMPT && ++memories > L.memories) continue;
    if (out.size + 1 > L.totalFiles || bytes + f.size > L.totalBytes) continue;
    bytes += f.size;
    out.add(f.path);
  }
  return out;
}

/**
 * How many of a space's own memories would stop loading once `copies` land
 * there: each copy is the newest file, so near the caps it pushes the oldest
 * out (Devin, #2047).
 */
export function memoriesPushedOut(
  there: ReadonlyArray<{ path: string; size: number; modifiedAt: string | null }>,
  copies: ReadonlyArray<{ path: string; size: number }>,
  now: string,
): number {
  const before = loadedMemory(there);
  const after = loadedMemory([...there, ...copies.map(c => ({ ...c, modifiedAt: now }))]);
  let n = 0;
  for (const p of before) if (!after.has(p)) n++;
  return n;
}

/**
 * Where a memory copied from space `fromSpace` goes when the target already
 * has a different file at its path (sessions/move-to): beside it, as
 * `<name>-from-<space>.md`, so both load and neither is replaced; the `n`th
 * candidate (2 and up) has `-n` on it, for a path that one is taken too. A
 * prompt.md becomes a memory, `memory/prompt-from-<space>.md`, since a space
 * has one prompt.
 */
export function keptBothPath(path: string, fromSpace: string, n = 1): string {
  const tail = `-from-${fromSpace}${n > 1 ? `-${n}` : ''}.md`;
  if (path === MEMORY_PROMPT) return `${MEMORY_FILES_ROOT}prompt${tail}`;
  return `${path.slice(0, -'.md'.length)}${tail}`;
}

/** The note on a memory file's put in the target when sessions/move-to copies it: for people, never read back. */
export function memoryCopiedNote(fromSpace: string, path: string): string {
  return `copied from ${fromSpace}:${path}`;
}

/**
 * The server's own record of a memory sessions/move-to copied: an
 * event only that route writes (no route takes an action from a client), at
 * the destination path, so it is kept as memory history is and never shows
 * in the memory log (not a MEMORY_ACTIONS action). Its note says which
 * version of which space's file it was, and the version it made, so a later
 * move knows a copy that is still there unchanged, and nothing else.
 */
export const MEMORY_COPY_ACTION = 'memory.copy';

export interface MemoryCopy {
  fromSpaceId: string;
  fromPath: string;
  /** The source version copied. */
  fromEtag: string;
  /** Where it landed, and the version it made there. */
  path: string;
  etag: string;
}

export function memoryCopyNote(c: Omit<MemoryCopy, 'path'>): string {
  return JSON.stringify({ s: c.fromSpaceId, p: c.fromPath, e: c.fromEtag, d: c.etag });
}

/** A memory.copy event's record, or null for one that isn't well formed. */
export function parseMemoryCopy(path: string | null, note: string | null): MemoryCopy | null {
  if (!path || !note) return null;
  try {
    const v = JSON.parse(note) as Record<string, unknown>;
    if (typeof v.s !== 'string' || typeof v.p !== 'string' || typeof v.e !== 'string' || typeof v.d !== 'string') return null;
    return { fromSpaceId: v.s, fromPath: v.p, fromEtag: v.e, path, etag: v.d };
  } catch {
    return null;
  }
}

/**
 * Whether an event path (one side of a move) touches memory: a memory path,
 * or `.termag/` itself, whose delete or move takes every memory with it
 * (memoryPathWhere matches it too). Never a writer's path (isMemoryPath).
 */
function touchesMemory(path: string): boolean {
  return path === MEMORY_ROOT || isMemoryPath(path);
}

/** Whether an event's path is about memory; a move's is `from -> to`, either side counts. */
export function isMemoryEvent(e: Pick<SpaceEventRecord, 'action' | 'path'>): boolean {
  if (!e.path || !(MEMORY_ACTIONS as readonly string[]).includes(e.action)) return false;
  return e.action === 'file.mv' ? e.path.split(' -> ').some(touchesMemory) : touchesMemory(e.path);
}

/**
 * The paths of memory events, as a Prisma `where`: under `.termag/` but not
 * a tool or a skill, or a move into `.termag/` (not into those). In the
 * database, so a `take` counts memory events only, however often a tool
 * rewrites its data.
 */
export function memoryPathWhere() {
  return {
    OR: [
      { AND: [{ path: { startsWith: MEMORY_ROOT } }, ...NOT_MEMORY.map(r => ({ NOT: { path: { startsWith: r } } }))] },
      { AND: [{ path: { contains: ` -> ${MEMORY_ROOT}` } }, ...NOT_MEMORY.map(r => ({ NOT: { path: { contains: ` -> ${r}` } } }))] },
    ],
  };
}

/** findMany args for memory events (spaceStorePrisma memoryEvents); isMemoryEvent still checks each row. */
export function memoryEventsQuery(spaceId: string, since: Date, limit: number) {
  return {
    where: { spaceId, at: { gte: since }, action: { in: [...MEMORY_ACTIONS] }, ...memoryPathWhere() },
    orderBy: { at: 'desc' as const },
    take: limit,
  };
}

/**
 * The events that make a stored version: what a space orchestrator's provenance reads
 * (services/spaceSlack/provenance.ts), kept for good in a space with Slack on.
 */
export const VERSION_WRITE_ACTIONS = ['file.put', 'file.put.signed', 'file.mv'] as const;

/**
 * The deleteMany where of the event prune: everything before `before` but memory events (moves in included),
 * decisions `file.put` provenance (askService's sticky authorship reads it for as long as the object lives),
 * and, in the spaces of `keepWritesIn` (those with Slack on), the write events
 * (VERSION_WRITE_ACTIONS), so a space orchestrator's provenance never fails closed on an old file for want of
 * its writer.
 */
export function pruneEventsWhere(before: Date, keepWritesIn: readonly string[] = []) {
  // A null path is not memory: NOT (…) over NULL alone would keep those rows forever.
  const notMemory = { OR: [{ path: null }, { NOT: memoryPathWhere() }] };
  const and: Array<Record<string, unknown>> = [{ at: { lt: before } }, notMemory];
  and.push({ OR: [{ action: { not: 'file.put' } }, { path: null }, { NOT: { path: { startsWith: 'decisions/' } } }] });
  // Not a write event of a Slack space. notIn [] would be read differently by Prisma, so only when there are some.
  if (keepWritesIn.length) and.push({ OR: [{ spaceId: { notIn: [...keepWritesIn] } }, { action: { notIn: [...VERSION_WRITE_ACTIONS] } }] });
  return { AND: and };
}

/** Whether an event path is memory's (a move's either side), as memoryPathWhere decides it in the database. */
export function isMemoryEventPath(path: string | null | undefined): boolean {
  return !!path && path.split(' -> ').some(touchesMemory);
}

export class MemoryRequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export interface PutCondition { ifMatch?: string; ifNoneMatch?: '*' }

const ETAG_RE = /^(?:W\/)?"?([A-Za-z0-9-]{1,100})"?$/;

/**
 * The condition an upload asks for: `ifMatch` an ETag the caller read (the
 * write fails with 412 if anyone wrote since), or `ifNoneMatch: '*'` (it fails
 * if the file exists). Null when it asks for none; both at once is refused.
 */
export function putConditionOf(body: Record<string, unknown>): PutCondition | null {
  const { ifMatch, ifNoneMatch } = body;
  if (ifMatch === undefined && ifNoneMatch === undefined) return null;
  if (ifMatch !== undefined && ifNoneMatch !== undefined) {
    throw new MemoryRequestError('invalid_condition', 'Give ifMatch or ifNoneMatch, not both');
  }
  if (ifNoneMatch !== undefined) {
    if (ifNoneMatch !== '*') throw new MemoryRequestError('invalid_condition', 'ifNoneMatch must be "*"');
    return { ifNoneMatch: '*' };
  }
  const m = typeof ifMatch === 'string' ? ETAG_RE.exec(ifMatch.trim()) : null;
  if (!m) throw new MemoryRequestError('invalid_condition', 'ifMatch must be an ETag, as the tree listing gives it');
  return { ifMatch: `"${m[1]}"` };
}

/** A writer's note: trimmed, at most NOTE_MAX_CHARS, one line, and never a secret. Null when there is none. */
export function noteOf(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new MemoryRequestError('invalid_note', 'note must be text');
  const note = raw.replace(/\s+/g, ' ').trim();
  if (!note) return null;
  if (note.length > NOTE_MAX_CHARS) throw new MemoryRequestError('invalid_note', `A note is at most ${NOTE_MAX_CHARS} characters`);
  const secrets = findSecretsInText(note);
  if (secrets.length) throw new MemoryRequestError('note_secret', `The note looks like it holds a secret (${secrets.join(', ')}); it was not recorded`);
  return note;
}

export interface MemoryActor { userId: string; email: string | null; name: string | null; box: string | null }
export interface MemoryWriter extends MemoryActor { at: string; versionId: string | null; note: string | null }

/**
 * The last writer of each memory path, from events newest first: the newest
 * put (confirmed or only signed) of a path that no later rm or mv removed.
 */
export function lastWriters(events: SpaceEventRecord[], actor: (e: SpaceEventRecord) => MemoryActor): Record<string, MemoryWriter> {
  const out: Record<string, MemoryWriter> = {};
  // Paths, and folders (ending in /), whose older events no longer say who wrote what is there now.
  const gone = new Set<string>();
  const goneDirs: string[] = [];
  const settled = (p: string) => gone.has(p) || goneDirs.some(d => p.startsWith(d));
  for (const e of events) {
    if (!e.path || !isMemoryEvent(e)) continue;
    if (e.action === 'file.rm') { if (e.path.endsWith('/')) goneDirs.push(e.path); else gone.add(e.path); continue; }
    if (e.action === 'file.mv') {
      const [from, to] = e.path.split(' -> ');
      if (from.endsWith('/')) {
        // A folder move: its files' writers aren't known here, on either side.
        goneDirs.push(from, to);
        continue;
      }
      // The destination is the moved file now: the move is its last write, unless a later write already is.
      if (to && !out[to] && !settled(to) && isMemoryPath(to)) out[to] = { ...actor(e), at: e.at.toISOString(), versionId: null, note: e.note ?? null };
      gone.add(from);
      if (to) gone.add(to);
      continue;
    }
    if (out[e.path] || settled(e.path) || !isMemoryPath(e.path)) continue;
    // A signed PUT without its confirm can be newer than the confirm of the write before it; either names the writer.
    out[e.path] = { ...actor(e), at: e.at.toISOString(), versionId: e.versionId ?? null, note: e.note ?? null };
  }
  return out;
}

/** `7d`, `12h`, `30m` or an ISO date, as a Date; null when absent, an error when unreadable. */
export function sinceOf(raw: unknown, now: number): Date | null {
  if (raw === undefined || raw === '') return null;
  const s = String(raw);
  const m = /^(\d{1,4})([dhm])$/.exec(s);
  if (m) return new Date(now - Number(m[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as 'd' | 'h' | 'm']);
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new MemoryRequestError('invalid_since', 'since is 7d, 12h, 30m or a date');
  return new Date(t);
}

/** One line of `termag space memory log`: a confirmed change, not the signing that preceded it. */
export function logEntries(events: SpaceEventRecord[], actor: (e: SpaceEventRecord) => MemoryActor) {
  return events
    .filter(e => isMemoryEvent(e) && e.action !== 'file.put.signed')
    .map(e => ({
      at: e.at.toISOString(), action: e.action, path: e.path!, bytes: e.bytes === null || e.bytes === undefined ? null : Number(e.bytes),
      versionId: e.versionId ?? null, note: e.note ?? null, ...actor(e),
    }));
}
