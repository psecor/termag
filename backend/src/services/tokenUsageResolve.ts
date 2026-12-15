/**
 * Map a token-usage source bucket back to (project, workstream).
 *
 * Agents don't know about projects; they return the best path hint they have —
 * for Claude the inline `cwd` of the session (already un-remapped to the
 * backend's /home/<user>/... layout) plus the encoded log-dir name. We rebuild
 * every legal directory from the user's projects with projectDir() (and under each
 * project's box home, Instance.hostHome: a warm-pool box keeps /home/termag) and match,
 * longest path first, with a '/' guard so `.../termag-dev` never lands in
 * `termag`. Encoded dirs are matched only exactly or via the `--worktrees-`
 * suffix — no generic dash-prefixing, which would be ambiguous.
 * Same reconstruct-don't-parse stance as sessionResolver / worktimeProjects.
 */
import { projectDir } from './tmux';
import { projectDirUnder } from './projectPaths';

export interface ProjectCandidate {
  id: string;
  name: string;
  workstreams: string[]; // names; 'main' is implied
  /** Project.dir: the static layout's checkout (~/code/<repo>, or ~/code), which a process there reports. */
  dir?: string | null;
  /** The project's box: two boxes made from one environment both have ~/code/<repo>. */
  instanceId?: string | null;
  /**
   * The box's home as its agent reports it (Instance.hostHome), the project path root wherever it is set
   * (projectPaths resolveProjectRoot). A warm-pool box keeps the baked `/home/termag`, so its
   * projects are under that, not under `/home/<unixUsername>`. Only a source on this same box matches the
   * project under it (offBox): every warm box has that home.
   */
  home?: string | null;
  /** Its workstreams' names by id: an automation's chat key names its workstream by id (automationResolver). */
  workstreamIds?: Readonly<Record<string, string>>;
}

/** A project's main directory in each spelling a source can report: its project directory, and its static checkout. */
function mainDirs(username: string, p: ProjectCandidate): string[] {
  const own = projectDir(username, p.name, 'main');
  // The box's own home, beside `/home/<user>`: a path-remapped agent reports the backend's spelling, the others the box's.
  const home = p.home && p.home.startsWith('/') ? projectDirUnder(p.home, p.name, 'main') : null;
  return [...new Set([own, ...(home ? [home] : []), ...(p.dir ? [p.dir] : [])])];
}

/**
 * Projects as a source on another box (or on no known box) may match them: without the box-home spelling.
 * Every warm-pool box has the same home, /home/termag, so that spelling names a project only on its own
 * box; across boxes it would hand a deleted project's leftover rows to a same-named project elsewhere
 * (Devin on #2589). The `/home/<user>` spelling and Project.dir keep matching across boxes, as before.
 */
function offBox(projects: readonly ProjectCandidate[]): ProjectCandidate[] {
  return projects.map(p => (p.home ? { ...p, home: null } : p));
}

/** A workstream's directory under a main directory, as projectDirUnder lays it out. */
const underMain = (main: string, ws: string): string => (ws === 'main' ? main : `${main}/.worktrees/${ws}`);

export interface UsageSourceHint {
  cwdHint: string | null;
  dir?: string | null; // Claude's encoded log-dir name
  /** The box the source was scanned on: of two projects at the same path, that box's wins. */
  instanceId?: string | null;
  /** The automation chat key (`<projectId>--<workstreamId>`) the scanner reports on a Codex automation's bucket. */
  chatKey?: string | null;
}

export const encodeClaudeDir = (p: string): string => p.replace(/[/.]/g, '-');

/**
 * The scanned box's own projects decide first, whatever path matches longest on
 * another box: two boxes made from environments can hold the same path for
 * different projects (a single-repo project's ~/code/web on one, a multi-repo
 * root ~/code on the other). Other boxes' projects are tried only when the
 * source isn't under any of this box's projects, for a project that moved
 * boxes; a source under one of them that none matches (an encoded log dir is
 * matched exactly, never by prefix) stays unattributed. With no box in the
 * hint, every project is one pool, first match on equal paths.
 */
export function resolveUsageSource(
  hint: UsageSourceHint,
  username: string,
  projects: readonly ProjectCandidate[],
): { projectId: string; workstream: string } | null {
  if (hint.instanceId === undefined) return resolveAmong(hint, username, offBox(projects));
  const onHost = (p: ProjectCandidate) => p.instanceId !== undefined && p.instanceId === hint.instanceId;
  const mine = projects.filter(onHost);
  const hit = resolveAmong(hint, username, mine);
  if (hit || underAny(hint, username, mine)) return hit;
  return resolveAmong(hint, username, offBox(projects.filter(p => !onHost(p))));
}

/**
 * resolveUsageSource for many hints against one user's projects: the same answers, from an index built once.
 *
 * A scan returns a row per source per day (HISTORY_DAYS of them) and again per model, so each distinct hint's
 * answer is remembered. That alone is not enough: resolveUsageSource compares a hint with every directory of
 * every project and workstream, rebuilding and re-encoding them as it goes, so a user with hundreds of projects and
 * thousands of workstream directories pays that for each of thousands of distinct sources. That held the event
 * loop for about a second every five minutes. Here each pool (all projects, or the box's own and the others') is
 * indexed once by path and by encoded log dir, and a hint is looked up by its own prefixes: the work per hint is
 * its length, not the number of directories. Only for one batch: the projects must not change while it is in use.
 */
export function usageResolver(
  username: string,
  projects: readonly ProjectCandidate[],
): (hint: UsageSourceHint) => { projectId: string; workstream: string } | null {
  const seen = new Map<string, { projectId: string; workstream: string } | null>();
  let all: PoolIndex | null = null;
  const byHost = new Map<string | null, { mine: PoolIndex; others: PoolIndex }>();
  const pools = (instanceId: string | null) => {
    let got = byHost.get(instanceId);
    if (!got) {
      const onHost = (p: ProjectCandidate) => p.instanceId !== undefined && p.instanceId === instanceId;
      got = { mine: new PoolIndex(username, projects.filter(onHost)), others: new PoolIndex(username, offBox(projects.filter(p => !onHost(p)))) };
      byHost.set(instanceId, got);
    }
    return got;
  };
  return hint => {
    // \0 can't appear in a path, and undefined, null and a string stay distinct.
    const key = [hint.cwdHint, hint.dir, hint.instanceId].map(v => (v === undefined ? '\0u' : v === null ? '\0n' : v)).join('\0');
    if (seen.has(key)) return seen.get(key)!;
    let hit: { projectId: string; workstream: string } | null;
    if (hint.instanceId === undefined) {
      hit = (all ??= new PoolIndex(username, offBox(projects))).resolve(hint);
    } else {
      const { mine, others } = pools(hint.instanceId);
      hit = mine.resolve(hint);
      if (!hit && !mine.underAny(hint)) hit = others.resolve(hint);
    }
    seen.set(key, hit);
    return hit;
  };
}

const WORKTREES = '--worktrees-';

/** The ends of every prefix of `s` that stops just before a `sep`, longest first, then `s` itself first of all. */
function* prefixesAt(s: string, sep: string): Generator<string> {
  yield s;
  for (let i = s.lastIndexOf(sep); i >= 0; i = i === 0 ? -1 : s.lastIndexOf(sep, i - 1)) yield s.slice(0, i);
}

/**
 * One pool's directories, indexed so that a lookup gives what resolveAmong and underAny give over the same list: on
 * equal paths the first project (then directory, then workstream) in list order wins, as their loops do.
 */
class PoolIndex {
  /** Each workstream directory, by its path: the first project and workstream with it. */
  private readonly paths = new Map<string, { project: ProjectCandidate; workstream: string }>();
  /** Each main directory, by its path. */
  private readonly mains = new Set<string>();
  /** Each main directory, by its encoding: the first project with it, and its place in resolveDir's loop order. */
  private readonly encoded = new Map<string, { project: ProjectCandidate; order: number }>();

  constructor(private readonly username: string, private readonly projects: readonly ProjectCandidate[]) {
    let order = 0;
    for (const p of projects) {
      const wsNames = ['main', ...p.workstreams.filter(w => w !== 'main')];
      for (const main of mainDirs(username, p)) {
        this.mains.add(main);
        const enc = encodeClaudeDir(main);
        if (!this.encoded.has(enc)) this.encoded.set(enc, { project: p, order });
        order++;
        for (const ws of wsNames) {
          const path = underMain(main, ws);
          if (!this.paths.has(path)) this.paths.set(path, { project: p, workstream: ws });
        }
      }
    }
  }

  /** resolveAmong over this pool. */
  resolve(hint: UsageSourceHint): { projectId: string; workstream: string } | null {
    const cwd = hint.cwdHint;
    if (cwd) {
      for (const path of prefixesAt(cwd, '/')) {
        const best = this.paths.get(path);
        if (!best) continue;
        if (best.workstream === 'main') {
          const m = cwd.slice(path.length).match(/^\/\.worktrees\/([^/]+)/);
          if (m) {
            const project = this.projects.find(p => p.id === best.project.id);
            const byDir = project ? resolveDir(hint.dir, this.username, [project]) : null;
            if (byDir && project!.workstreams.includes(byDir.workstream)) return byDir;
            return { projectId: best.project.id, workstream: m[1] };
          }
        }
        return { projectId: best.project.id, workstream: best.workstream };
      }
    }
    return this.resolveDir(hint.dir);
  }

  /** resolveDir over this pool: the main directory first in loop order that the dir is, or has worktrees under. */
  private resolveDir(dir: string | null | undefined): { projectId: string; workstream: string } | null {
    if (!dir) return null;
    let best: { project: ProjectCandidate; order: number; tail: string | null } | null = null;
    const exact = this.encoded.get(dir);
    if (exact) best = { ...exact, tail: null };
    for (let i = dir.indexOf(WORKTREES); i >= 0; i = dir.indexOf(WORKTREES, i + 1)) {
      const hit = this.encoded.get(dir.slice(0, i));
      if (hit && (!best || hit.order < best.order)) best = { ...hit, tail: dir.slice(i + WORKTREES.length) };
    }
    if (!best) return null;
    if (best.tail === null) return { projectId: best.project.id, workstream: 'main' };
    const tail = best.tail;
    return { projectId: best.project.id, workstream: best.project.workstreams.find(w => encodeClaudeDir(w) === tail) ?? tail };
  }

  /** underAny over this pool. */
  underAny(hint: UsageSourceHint): boolean {
    const cwd = hint.cwdHint;
    if (cwd) {
      for (const path of prefixesAt(cwd, '/')) if (this.mains.has(path)) return true;
      return false;
    }
    const dir = hint.dir;
    if (!dir) return false;
    for (const enc of prefixesAt(dir, '-')) if (this.encoded.has(enc)) return true;
    return false;
  }
}

/**
 * Whether the source is inside one of these projects' directories, whether or not it resolves to one. By its cwd
 * when it has one, which is exact. Only without one by its encoded log dir, which can't tell `web/api` from a
 * sibling `web-api`: any continuation of a project's encoding counts as inside, so such a source stays unattributed
 * rather than going to another box.
 */
function underAny(hint: UsageSourceHint, username: string, projects: readonly ProjectCandidate[]): boolean {
  const cwd = hint.cwdHint;
  if (cwd) return projects.some(p => mainDirs(username, p).some(d => cwd === d || cwd.startsWith(d + '/')));
  const dir = hint.dir;
  if (!dir) return false;
  return projects.some(p => mainDirs(username, p).some(d => dir === encodeClaudeDir(d) || dir.startsWith(encodeClaudeDir(d) + '-')));
}

function resolveAmong(
  hint: UsageSourceHint,
  username: string,
  projects: readonly ProjectCandidate[],
): { projectId: string; workstream: string } | null {
  if (hint.cwdHint) {
    let best: { projectId: string; workstream: string; path: string } | null = null;
    for (const p of projects) {      const wsNames = ['main', ...p.workstreams.filter(w => w !== 'main')];
      for (const main of mainDirs(username, p)) {
        for (const ws of wsNames) {
          const path = underMain(main, ws);
          if (hint.cwdHint === path || hint.cwdHint.startsWith(path + '/')) {
            if (!best || path.length > best.path.length) best = { projectId: p.id, workstream: ws, path };
          }
        }
      }
    }
    if (best) {
      // Known project, unknown worktree (workstream row deleted, or created by hand):
      // keep the project, preserve the worktree name.
      if (best.workstream === 'main') {
        const rest = hint.cwdHint.slice(best.path.length);
        const m = rest.match(/^\/\.worktrees\/([^/]+)/);
        if (m) {
          // A renamed workstream's logs keep the old cwd inside them, but their folder moved with the
          // rename (agent/conversation-move.js): a folder naming one of the project's workstreams wins.
          const project = projects.find(p => p.id === best!.projectId);
          const byDir = project ? resolveDir(hint.dir, username, [project]) : null;
          if (byDir && project!.workstreams.includes(byDir.workstream)) return byDir;
          return { projectId: best.projectId, workstream: m[1] };
        }
      }
      return { projectId: best.projectId, workstream: best.workstream };
    }
  }
  return resolveDir(hint.dir, username, projects);
}

/** A source by its encoded log dir alone: a project's main dir exactly, or one of its worktrees. */
function resolveDir(
  dir: string | null | undefined,
  username: string,
  projects: readonly ProjectCandidate[],
): { projectId: string; workstream: string } | null {
  if (!dir) return null;
  for (const p of projects) {
    for (const d of mainDirs(username, p)) {
      const main = encodeClaudeDir(d);
      if (dir === main) return { projectId: p.id, workstream: 'main' };
      const prefix = main + '--worktrees-';
      if (dir.startsWith(prefix)) {
        const tail = dir.slice(prefix.length);
        // Encoded names lose '/' vs '.', so prefer a known workstream whose
        // encoding matches; otherwise keep the raw tail.
        const ws = p.workstreams.find(w => encodeClaudeDir(w) === tail) ?? tail;
        return { projectId: p.id, workstream: ws };
      }
    }
  }
  return null;
}

/**
 * An ask's clone on a box (user spend T3).
 * Asks are AgentThread rows: `projectId` is the target project, and the
 * thread's chat is the `ask-<thread>` workstream there. Its turns run in the
 * thread's clone, `askCloneDir(home, thread)`, which is under no project, so
 * without this rule every ask's tokens are unattributed. Not
 * AgentSpawn.childWorkstreamId, which is spawned agents'.
 */
export interface AskCandidate {
  threadId: string;
  /** AgentThread.projectId, the project the ask was sent to. */
  projectId: string;
  /** The thread's chat workstream's name: `ask-<thread>`. */
  workstream: string;
  /** AgentThread.instanceId: the box whose scan carries the clone's logs. */
  instanceId: string;
  /** askCloneDir on that box's home, in the backend's /home/… form the scanner's hints use. */
  cloneDir: string;
}

/**
 * Pure: a hint → its ask, by the clone it ran in: the encoded log dir exactly
 * (Claude), or a cwd at or under the clone (any harness). Only on the thread's
 * own box: another box's identical path is another clone. Null for anything
 * else, which the project rules then resolve as before (an unknown directory
 * stays unattributed: no fallback).
 */
/**
 * Claude Code's own name for a cwd's log folder: every character that is not a
 * letter or digit becomes '-' (agent/chat-runner.js slugForCwd). encodeClaudeDir
 * turns only '/' and '.', so the two differ on a home with '_' or '-' runs; the
 * ask rule compares both sides through this, which also maps an older
 * encodeClaudeDir spelling onto Claude's.
 */
export const claudeSlug = (p: string): string => p.replace(/[^A-Za-z0-9]/g, '-');

export function askResolver(asks: readonly AskCandidate[]): (hint: UsageSourceHint) => { projectId: string; workstream: string } | null {
  const byDir = new Map<string, AskCandidate>();
  const byClone = new Map<string, AskCandidate>();
  for (const a of asks) {
    byDir.set(`${a.instanceId}\0${claudeSlug(a.cloneDir)}`, a);
    byClone.set(`${a.instanceId}\0${a.cloneDir}`, a);
  }
  return hint => {
    if (!hint.instanceId || byDir.size === 0) return null;
    const hit = (hint.dir ? byDir.get(`${hint.instanceId}\0${claudeSlug(hint.dir)}`) : undefined)
      ?? (hint.cwdHint ? cloneOf(hint.cwdHint, hint.instanceId, byClone) : undefined);
    return hit ? { projectId: hit.projectId, workstream: hit.workstream } : null;
  };
}

/** The clone a cwd is at or under: `<home>/.termag/subagent/threads/<id>/repo`, the prefix up to its `/repo`. */
function cloneOf(cwd: string, instanceId: string, byClone: ReadonlyMap<string, AskCandidate>): AskCandidate | undefined {
  const m = /^(.*\/\.termag\/subagent\/threads\/[^/]+\/repo)(?:\/|$)/.exec(cwd);
  return m ? byClone.get(`${instanceId}\0${m[1]}`) : undefined;
}

/**
 * An automation's Codex thread (T15c): it runs in its chat home's workspace,
 * `<home>/.termag/chats/automations/codex/<chatKey>/home/workspace`
 * (agent/chat-runner.js codexChatPrepare), which is under no project, so the
 * project rules leave it unattributed. Its chat key is `<projectId>--<workstreamId>`
 * (chatRunner.ts chatKeyFor), which names both exactly. The scanner reports the
 * key on the bucket; a row stored without it (written before the scanner did)
 * still has the workspace as its cwd, and the key is read from there.
 */
const AUTOMATION_WORKSPACE = /\/\.termag\/chats\/automations\/codex\/([^/]+)\/home\/workspace(?:\/|$)/;

/** The automation chat key a hint names: the scanner's, or the one in an automation workspace cwd. */
export function automationChatKeyOf(hint: UsageSourceHint): string | null {
  if (hint.chatKey) return hint.chatKey;
  const m = hint.cwdHint ? AUTOMATION_WORKSPACE.exec(hint.cwdHint) : null;
  return m ? m[1] : null;
}

/**
 * Pure: a hint → the (project, workstream) its automation chat key names, among
 * the user's own projects. A key whose workstream is gone (deleted) keeps the
 * project and the raw id, as an unknown worktree keeps its name. Null for a
 * hint with no key, or a key naming no project of the user's: the other rules
 * decide those.
 */
export function automationResolver(projects: readonly ProjectCandidate[]): (hint: UsageSourceHint) => { projectId: string; workstream: string } | null {
  const byId = new Map(projects.map(p => [p.id, p]));
  return hint => {
    const key = automationChatKeyOf(hint);
    if (!key) return null;
    // Ids are cuids, with no '--' in them, but split at each '--' rather than assume which one ends the project id.
    for (let i = key.indexOf('--'); i > 0; i = key.indexOf('--', i + 1)) {
      const p = byId.get(key.slice(0, i));
      const wsId = key.slice(i + 2);
      if (!p || !wsId) continue;
      return { projectId: p.id, workstream: p.workstreamIds?.[wsId] ?? wsId };
    }
    return null;
  };
}
