// The side panel's Files under the sidebar redesign (pages/chat/FilesTool.tsx):
// its Open list, this browser's file tabs and
// new tabs (chat/openItems.ts) in the person's order, which the sidebar's Files
// group listed before; and whether that list is folded, kept per browser.
import { NO_SPACE_EXPLORER, type OpenItem } from './openItems';

export const FILES_TOOL_OPEN_FOLDED_KEY = 'termag.chat.filesTool.openFolded';

type ReadStorage = Pick<Storage, 'getItem'> | null | undefined;
type WriteStorage = Pick<Storage, 'setItem' | 'removeItem'> | null | undefined;

/** A file tab or a new tab. */
export type FileTab = Extract<OpenItem, { space: string }>;

/** The file tabs and new tabs, in the person's order; sessions are the sidebar's. */
export function filesToolOpenItems(items: readonly OpenItem[]): FileTab[] {
  return items.filter((i): i is FileTab => i.kind !== 'chat');
}

/** A row's name: a file's own name, "Agents" for the agents in no space (/chat/agents), else "New tab". */
export function openItemName(item: OpenItem): string {
  if (item.kind === 'file') return item.path.slice(item.path.lastIndexOf('/') + 1) || item.path;
  if (item.kind === 'explorer' && item.space === NO_SPACE_EXPLORER) return 'Agents';
  return 'New tab';
}

/** What a row says beside its name, muted: a file's folder (none at the top), a new tab's space (none for the agents in no space). */
export function openItemWhere(item: OpenItem): string | null {
  if (item.kind === 'file') return item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : null;
  if (item.kind === 'explorer') return item.space === NO_SPACE_EXPLORER ? null : item.space;
  return null;
}

/** A row's tooltip: a file's space:path, a new tab's "<space>'s recent files and agents". */
export function openItemTip(item: OpenItem): string {
  if (item.kind === 'file') return `${item.space}:${item.path}`;
  if (item.kind === 'explorer') return item.space === NO_SPACE_EXPLORER ? 'The agents in no space' : `${item.space}'s recent files and agents`;
  return '';
}

/** Other spaces is folded until the person unfolds it (project-files-enabled); this keeps that it's open. */
export const FILES_TOOL_OTHER_OPEN_KEY = 'termag.chat.filesTool.otherOpen';

/** A yes kept per browser under `key`: only a yes is written, so no is the default. */
export function readStoredYes(storage: ReadStorage, key: string): boolean {
  try { return storage?.getItem(key) === '1'; } catch { return false; }
}

export function writeStoredYes(storage: WriteStorage, key: string, yes: boolean): void {
  try {
    if (yes) storage?.setItem(key, '1');
    else storage?.removeItem(key);
  } catch { /* private mode: not remembered */ }
}

/** Folded only once the person folded it; unfolded is the default. */
export const readOpenFolded = (storage: ReadStorage): boolean => readStoredYes(storage, FILES_TOOL_OPEN_FOLDED_KEY);
export const writeOpenFolded = (storage: WriteStorage, folded: boolean): void => writeStoredYes(storage, FILES_TOOL_OPEN_FOLDED_KEY, folded);

// ---- Project files | My files (project-files-enabled, part B) ----

/** What the tool explores: the project's files, the person's My files, or another space they reach, by name. */
export type FilesChoice = { kind: 'project' } | { kind: 'mine' } | { kind: 'other'; space: string };

/** A project the person owns, as far as Files needs it: its id and its files' space, if it has one yet. */
export interface FilesProject { id: string; filesSpace: string | null }

/**
 * Whose Project files the tool shows: the open session's project (one of the person's own), else the project whose
 * files a file page is in, else (beside My files) the project last shown. Null where Files is as before: an
 * automation's run, a session shared with you, a space that is neither.
 */
export function filesProjectOf(at: {
  /** The open session's project (Project.userProjectId), only on the person's own checkout. */
  sessionProject?: string | null;
  /** The space a file page or new tab is in. */
  space?: string | null;
  projects: readonly FilesProject[];
  myFiles: string | null;
  /** The project Files last showed Project files for, in this page. */
  lastProject?: string | null;
  /** A project's Project files before this browser switched it (Use as Project files), if any. */
  previousFiles?: (projectId: string) => string | null;
}): string | null {
  const { sessionProject, space, projects, myFiles, lastProject, previousFiles } = at;
  if (sessionProject) return projects.some(p => p.id === sessionProject) ? sessionProject : null;
  if (!space) return null;
  const owner = projects.find(p => p.filesSpace === space);
  if (owner) return owner.id;
  if (myFiles && space === myFiles) return lastProject && projects.some(p => p.id === lastProject) ? lastProject : null;
  // A file page in the Project files a switch replaced: still that project's, so Files offers the switch back (Devin,
  // #1946). Not once it's taken another role: My files is handled above, whatever it used to be (Bugbot, Devin, #1946).
  const former = previousFiles ? projects.find(p => previousFiles(p.id) === space) : undefined;
  if (former) return former.id;
  return null;
}

/** The choice a place opens on: a file page's own (My files or another space), else Project files. */
export function initialFilesChoice(space: string | null | undefined, project: FilesProject | null, myFiles: string | null): FilesChoice {
  if (space && myFiles && space === myFiles) return { kind: 'mine' };
  if (space && project?.filesSpace !== space && space !== myFiles) return { kind: 'other', space };
  return { kind: 'project' };
}

/**
 * Other spaces: the spaces the person reaches that are neither a project's files of theirs nor their My files, by
 * name (team spaces, spaces shared with them).
 */
export function otherSpaces(spaces: ReadonlyArray<{ name: string }>, projects: readonly FilesProject[], myFiles: string | null): string[] {
  const taken = new Set<string>(projects.flatMap(p => (p.filesSpace ? [p.filesSpace] : [])));
  if (myFiles) taken.add(myFiles);
  return spaces.map(s => s.name).filter(n => !taken.has(n)).sort((a, b) => a.localeCompare(b));
}

// ---- Earlier files: where a project's sessions from before its Project files keep theirs ----

/**
 * The spaces a project's sessions belong to (Workstream.spaceId) that are among Other spaces: neither any of the
 * person's projects' files nor their My files, and reached by them. Milestone 8 gave each project a new Project
 * files and moved nothing into it, so a session started before then kept its own space, and so did its files.
 * Project files names them, so they aren't taken for lost. The open session's own first, then by how many of the
 * project's sessions are in each, then by name.
 */
export function earlierFilesSpaces(
  sessions: ReadonlyArray<{ spaceId?: string | null; open: boolean }>,
  spaces: ReadonlyArray<{ id: string; name: string }>,
  others: readonly string[],
): string[] {
  const other = new Set(others);
  const nameOf = new Map(spaces.map(s => [s.id, s.name]));
  const tally = new Map<string, { n: number; open: boolean }>();
  for (const s of sessions) {
    const name = s.spaceId ? nameOf.get(s.spaceId) : undefined;
    if (!name || !other.has(name)) continue;
    const t = tally.get(name) ?? { n: 0, open: false };
    tally.set(name, { n: t.n + 1, open: t.open || s.open });
  }
  return [...tally]
    .sort(([a, x], [b, y]) => Number(y.open) - Number(x.open) || y.n - x.n || a.localeCompare(b))
    .map(([name]) => name);
}

// ---- Use as Project files: an earlier place becomes the project's Project files, and the way back ----

export const FILES_TOOL_PREVIOUS_KEY = 'termag.chat.filesTool.previousProjectFiles';

type ReadWriteStorage = Pick<Storage, 'getItem' | 'setItem'> | null | undefined;

function readPreviousMap(storage: ReadStorage): Record<string, string> {
  try {
    const all: unknown = JSON.parse(storage?.getItem(FILES_TOOL_PREVIOUS_KEY) ?? '{}');
    return all && typeof all === 'object' && !Array.isArray(all) ? all as Record<string, string> : {};
  } catch {
    return {};
  }
}

/** The Project files a project had before this browser switched it to another space, kept so Files can offer it back. */
export function readPreviousFiles(storage: ReadStorage, projectId: string): string | null {
  const v = readPreviousMap(storage)[projectId];
  return typeof v === 'string' && v ? v : null;
}

/** Keeps (or, with null, forgets) the Project files a project had before a switch. */
export function writePreviousFiles(storage: ReadWriteStorage, projectId: string, space: string | null): void {
  if (!storage) return;
  const all = readPreviousMap(storage);
  if (space) all[projectId] = space; else delete all[projectId];
  try { storage.setItem(FILES_TOOL_PREVIOUS_KEY, JSON.stringify(all)); } catch { /* a full or blocked store only loses the way back */ }
}

/** Who else is in a space, for Use as Project files' confirm: up to three names, then how many more; null for no one. */
export function othersWhoSee(members: ReadonlyArray<{ userId: string; displayName: string; email: string }>, me: string | null | undefined): string | null {
  const others = members.filter(m => m.userId !== me).map(m => m.displayName || m.email);
  if (others.length === 0) return null;
  const named = others.slice(0, 3);
  const more = others.length - named.length;
  if (more > 0) return `${named.join(', ')} and ${more} ${more === 1 ? 'other' : 'others'}`;
  return named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
}

// ---- Copy into Project files (spacesApi.copyPlan / copyTo, POST /api/spaces/:space/files/copy-to) ----

const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
const some = (paths: readonly string[]) => (paths.length <= 2 ? paths.join(' and ') : `${paths.slice(0, 2).join(', ')} and ${paths.length - 2} more`);

/** The copy's confirm, from its dry run: what it copies, what it skips and why, and that the source stays as it is. */
export function copyPlanText(plan: { files: number; bytes: number; existing: number | null; memory: number }, from: string, project: string, bytes: (n: number) => string): {
  toCopy: number; lines: string[];
} {
  // Not counted (Project files too big to list): the copy checks each one.
  const toCopy = Math.max(0, plan.files - (plan.existing ?? 0));
  const lines: string[] = [];
  if (plan.files === 0) lines.push(`${from} has no files to copy.`);
  else {
    lines.push(`${from} has ${files(plan.files)} (${bytes(plan.bytes)}). They go into ${project}'s Project files at the same paths, and nothing in ${from} changes: they're copied, not moved.`);
    if (plan.existing === null) lines.push('Any already at the same path in Project files are skipped, not replaced.');
    else if (toCopy === 0) lines.push('Every one is already in Project files, so there is nothing new to copy.');
    else if (plan.existing > 0) lines.push(`${files(plan.existing)} already at the same path in Project files ${plan.existing === 1 ? 'is' : 'are'} skipped, not replaced.`);
  }
  if (plan.memory > 0) lines.push(`Agents' memory (.termag/) stays in ${from}.`);
  return { toCopy, lines };
}

const sessionsOf = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`;
const memoriesOf = (n: number) => `${n} ${n === 1 ? 'memory' : 'memories'}`;

/**
 * The option to move a project's sessions with the files (sessions/move-to's dry run): its label, then what
 * stays and why, and what its memory copy does. Null when there's nothing of the project's to move.
 */
export function sessionMoveText(plan: {
  sessions: number;
  stay: { otherProjects: number; automationRuns: number; otherPeople: number };
  memory: { files: number; copy: number; keptBoth: number; same: number; notLoaded?: number; pushedOut?: number; skipped?: ReadonlyArray<{ path: string; reason: string }> };
}, from: string, project: string): { label: string; notes: string[] } | null {
  if (plan.sessions === 0) return null;
  const their = plan.sessions === 1 ? 'its' : 'their';
  const label = `Also move ${project}'s ${sessionsOf(plan.sessions)} in ${from} to Project files, with ${their} memory`;
  const notes: string[] = [];
  const stays: string[] = [];
  if (plan.stay.otherProjects > 0) stays.push(`${sessionsOf(plan.stay.otherProjects)} ${plan.stay.otherProjects === 1 ? 'belongs' : 'belong'} to other projects`);
  if (plan.stay.automationRuns > 0) stays.push(`${plan.stay.automationRuns} ${plan.stay.automationRuns === 1 ? 'is an automation\'s run' : 'are automations\' runs'}`);
  if (plan.stay.otherPeople > 0) stays.push(`${plan.stay.otherPeople} ${plan.stay.otherPeople === 1 ? 'is' : 'are'} other people's`);
  const staying = plan.stay.otherProjects + plan.stay.automationRuns + plan.stay.otherPeople;
  const joined = stays.length > 1 ? `${stays.slice(0, -1).join(', ')} and ${stays[stays.length - 1]}` : stays[0];
  if (stays.length) notes.push(`${joined}, so ${staying === 1 ? 'it stays' : 'they stay'} in ${from}.`);
  const m = plan.memory;
  if (m.files === 0) notes.push(`${from} has no agent memory to copy.`);
  else {
    const parts: string[] = [];
    if (m.copy > 0) parts.push(`${memoriesOf(m.copy)} copied`);
    if (m.keptBoth > 0) parts.push(`${m.keptBoth} kept beside Project files' own, as …-from-${from}.md`);
    if (m.same > 0) parts.push(`${m.same} already there`);
    // Every memory left out (too large, no free name): no "comes too" with nothing after it; the skipped line says why (Bugbot, #2061).
    if (parts.length > 0) notes.push(`${plan.sessions === 1 ? 'Its' : 'Their'} memory comes too: ${parts.join(', ')}. Nothing in Project files is replaced, and ${from} doesn't change.`);
    // Kept beside Project files' own prompt, it's a memory, and a memory over 8 KiB doesn't load (bytes never pass the server, so it can't merge them).
    if ((m.notLoaded ?? 0) > 0) notes.push(`${from}'s prompt is too long to load as a memory beside Project files' own: fold it into Project files' prompt.md by hand.`);
    // Each copy is the newest file there, so near the loader's caps the oldest of Project files' own stop loading (#2047).
    const out = m.pushedOut ?? 0;
    if (out > 0) notes.push(`${out} of Project files' own oldest ${out === 1 ? 'memory stops' : 'memories stop'} loading: sessions load only the newest 200 memories.`);
    const left = m.skipped?.length ?? 0;
    if (left > 0) notes.push(`${memoriesOf(left)} won't be copied (too large, or no free name).`);
  }
  notes.push('A session already open keeps what it loaded until you clear it.');
  return { label, notes };
}

type MoveTally = { moved: number; memory: { copied: number; keptBoth: number; same: number; notLoaded?: number; skipped: ReadonlyArray<{ path: string; reason: 'exists' | 'changed' | 'too_large' | 'gone' }> } };

/**
 * Two session moves as one (a retry after the first left memories out): the sessions and memories each moved, and
 * what the latest still left out. The first's sessions stay moved whatever the retry does (Bugbot, #2050).
 */
export function addSessionMoves<T extends MoveTally>(prev: T | null, next: T): T {
  if (!prev) return next;
  return {
    ...next,
    moved: prev.moved + next.moved,
    memory: { ...next.memory, copied: prev.memory.copied + next.memory.copied, keptBoth: prev.memory.keptBoth + next.memory.keptBoth },
  };
}

/** Whether a move did anything: sessions moved or memory landed. */
export function sessionMoveDidSome(r: MoveTally | null): boolean {
  return !!r && (r.moved > 0 || r.memory.copied + r.memory.keptBoth > 0);
}

/** A move's failure: the sessions didn't move, or (once they had) the memory left out didn't finish copying. */
export function sessionMoveFailureText(before: MoveTally | null, reason: string): string {
  return before && before.moved > 0
    ? `The sessions moved, but the memory left out didn't copy: ${reason}`
    : `The sessions didn't move: ${reason}`;
}

/** The memories a session move left out (changed or written meanwhile, or too large), and how to take them; null for none. */
export function sessionMoveSkippedText(r: { memory: { skipped?: ReadonlyArray<{ path: string; reason: string }> } }, from: string): string | null {
  const skipped = r.memory.skipped ?? [];
  if (skipped.length === 0) return null;
  const names = skipped.slice(0, 3).map(s => s.path.replace(/^\.termag\//, '')).join(', ');
  const more = skipped.length > 3 ? ` and ${skipped.length - 3} more` : '';
  return `${memoriesOf(skipped.length)} from ${from} ${skipped.length === 1 ? "wasn't" : "weren't"} copied (changed while moving): ${names}${more}. Move again to take ${skipped.length === 1 ? 'it' : 'them'}; nothing is copied twice.`;
}

/** What a session move did, for the result. */
export function sessionMoveResultText(r: { moved: number; memory: { copied: number; keptBoth: number; same: number } }, from: string): string {
  if (r.moved === 0 && r.memory.copied + r.memory.keptBoth === 0) return `No sessions left to move from ${from}.`;
  const memory = r.memory.copied + r.memory.keptBoth;
  const head = r.moved > 0 ? `Moved ${sessionsOf(r.moved)} to Project files` : 'No sessions left to move';
  return `${head}${memory > 0 ? `, and copied ${memoriesOf(memory)} from ${from}${r.memory.keptBoth > 0 ? ` (${r.memory.keptBoth} beside Project files' own)` : ''}` : ''}.`;
}

/** What a copy did, run to the end or stopped: copied, and each kind of skip with a few of its paths. */
export function copyResultText(t: { copied: number; skipped: ReadonlyArray<{ path: string; reason: 'exists' | 'changed' | 'too_large' | 'gone' | 'decision' }> }, from: string): string[] {
  const of = (reason: string) => t.skipped.filter(s => s.reason === reason).map(s => s.path);
  const exists = of('exists');
  const large = of('too_large');
  const gone = of('gone');
  const changed = of('changed');
  const decision = of('decision');
  const lines = [t.copied === 0 ? 'Nothing new was copied.' : `Copied ${files(t.copied)} into Project files.`];
  if (exists.length) lines.push(`Skipped ${files(exists.length)} already there, not replaced: ${some(exists)}.`);
  if (changed.length) lines.push(`Skipped ${files(changed.length)} changed in ${from} while copying: ${some(changed)}. Copy again to take ${changed.length === 1 ? 'it' : 'them'}.`);
  if (large.length) lines.push(`Skipped ${files(large.length)} over 5 GiB: ${some(large)}.`);
  if (gone.length) lines.push(`${files(gone.length)} left ${from} while copying: ${some(gone)}.`);
  if (decision.length) lines.push(`Skipped ${files(decision.length)} under decisions/, which only a project owner can write: ${some(decision)}.`);
  return lines;
}

// ---- Move to My files / Move to Project files (spacesApi.moveTo, POST /api/spaces/:space/files/move-to) ----

export type FilesPlace = 'Project files' | 'My files';

/** What a refused move says, by the route's code; the file stays where it was. `exists` asks first instead (FilesTool). */
export function moveFailureText(err: { code?: string; error?: string } | null | undefined, o: { name: string; path: string; from: FilesPlace; to: FilesPlace }): string {
  const { name, path, from, to } = o;
  switch (err?.code) {
    case 'exists': return `${to} already has ${path}.`;
    // Both places end in "files", so the possessive is a bare apostrophe.
    case 'destination_shared': return `${to}' ${path} is shared with everyone on termag. Make it private first, then move ${name} again.`;
    case 'changed_while_moving': return `${name} changed while it moved, so the newer version stayed in ${from}; ${to} has the one you moved.`;
    case 'changed': return `${name} changed since this list was read. Refresh, then move it again.`;
    case 'memory_path': return `Agents' memory (.termag/) stays where it is.`;
    case 'same_space': return `${name} is already in ${to}.`;
    case 'file_not_found': return `${name} isn't in ${from} any more.`;
    case 'move_too_large': return `Files over 5 GiB can't be moved yet.`;
    default: return err?.error ? `Couldn't move ${name}: ${err.error}` : `Couldn't move ${name}.`;
  }
}

/** A move that copied but couldn't remove the original (`ok: false`): it's in both. */
export function moveHalfDoneText(o: { name: string; from: FilesPlace; to: FilesPlace }): string {
  return `${o.name} is in ${o.to} now, but couldn't be removed from ${o.from}, so it's in both.`;
}

// ---- Use an existing space (Settings → My files; a project's menu: Use an existing space for files…) ----

/**
 * The spaces one can choose: their own, neither the one in that role now nor one already in a role (`taken`: their
 * projects' files and their My files), by name. The server refuses one in a role anyway (409 space_in_use).
 */
export function usableSpaces(spaces: ReadonlyArray<{ name: string; role: string }>, current: string | null, taken: readonly string[] = []): string[] {
  const out = new Set<string>(taken);
  if (current) out.add(current);
  return spaces.filter(s => s.role === 'owner' && !out.has(s.name)).map(s => s.name).sort((a, b) => a.localeCompare(b));
}

/** Why a choice was refused, by the route's code (409 space_in_use, 403 space_not_owned, 404 space_not_found). */
export function useSpaceErrorText(err: { code?: string; error?: string } | null | undefined): string {
  switch (err?.code) {
    case 'space_in_use': return "That one is already a project's files or your My files. Pick another.";
    case 'space_not_owned': return 'Only one you own can be used. Pick another.';
    case 'space_not_found': return "That one doesn't exist any more. Pick another.";
    default: return err?.error ?? "Couldn't save that. Try again.";
  }
}
