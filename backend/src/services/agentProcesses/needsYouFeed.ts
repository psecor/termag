/**
 * Needs-you's live updates (Q14): a
 * person's browsers re-read their Needs-you (the page and the sidebar's badge)
 * when it changes, told by a push on their status sockets, `{type: 'workspace',
 * what: 'needs-you'}` (services/workspaceEvents.ts), never by polling from the
 * browser. A change is seen two ways:
 *
 * - Through termag: an answer, a delegation or a forward (userTasks.ts
 *   `changed`). The project's people are told at once.
 * - In the engine, where termag doesn't see it happen: a deadline took the
 *   default, a step opened a question or raised an incident, an incident was
 *   resolved, a process was suspended or resumed, its creator left or came
 *   back (creator.ts `creatorProblem`). Every WATCH_MS, while anyone
 *   is connected to this process's status sockets, the feed reads a small
 *   fingerprint of each project's open items (its open user tasks' ids,
 *   assignees and priorities, its routing variables (forwards and an incident's delegation), its incidents' ids, its suspended processes and
 *   those whose creator can't run them) in a
 *   few engine queries for every project at once, and tells the people of each
 *   project whose fingerprint moved.
 *
 * Only the fact of a change goes out, and only to the project's editors and
 * owners connected here (each orchestrator process tells its own sockets, as
 * workspace changes do). The browser's re-read is GET /needs-you, which checks
 * the person's role, the flag and every item again.
 */
import { createHash } from 'node:crypto';
import type { OperatonClient } from './engine';
import { ROUTING_VAR } from './userTasks';
import { chunked, definitionKeyOf, INCIDENT_QUERY_PROCESSES } from './incidents';

/** How often the engine is looked at while anyone is connected. */
export const WATCH_MS = 10_000;
/** Projects named in one task query (their tenants are in the URL). */
const TASK_QUERY_TENANTS = 10;
const PAGE = 200;
/** What a push is about: one files space of one project. Its items are read by those who can read that space. */
export interface Unit { projectId: string; spaceId: string }
const SEP = '\u0000';
const keyOf = (u: Unit) => `${u.projectId}${SEP}${u.spaceId}`;
const unitOfKey = (k: string): Unit => { const [projectId, spaceId] = k.split(SEP); return { projectId: projectId!, spaceId: spaceId! }; };

/** A project's tasks or incidents beyond this many pages aren't fingerprinted (they still list; they just don't push). */
const PAGES_MAX = 10;

export interface FeedProcess {
  id: string; engineKey: string; tenantId: string;
  /** The files space its files live in: who can read it decides who hears of its items. */
  spaceId: string;
  suspended: boolean;
  /**
   * Why it can't run as its creator now (creator.ts `creatorProblem`: `left_project`, `flag_off`), or null. Its
   * owners see `creator_unavailable` while it's set, and `suspended` with Resume once it clears, so a change pushes.
   * `undefined` is "couldn't be read" (the flag service gave no answer): the feed keeps the process's last known state.
   */
  creatorProblem: string | null | undefined;
}

export interface NeedsYouFeedDeps {
  engine: () => Pick<OperatonClient, 'listTasks' | 'listIncidents' | 'listVariableInstances'> | null;
  /** Every process termag has: its engine key, its project (the engine's tenant) and whether it is suspended. */
  processes: () => Promise<FeedProcess[]>;
  /** Who sees each project's Needs-you: its editors and owners. */
  peopleOf: (projectIds: string[]) => Promise<Map<string, string[]>>;
  /**
   * Whether a person can read a files space, as the Needs-you list does for the processes in it. A project member who
   * can't gets no push for that space's items: the list withholds them.
   */
  reads?: (userId: string, spaceId: string) => Promise<boolean>;
  /**
   * The spaces a person can read now (the list's own read). Each look compares it with the last, so a space they gain is
   * known, and one they lose clears their page once, whichever process served their list.
   */
  readable?: (userId: string) => Promise<Unit[]>;
  /** The people with a status socket open on this process now. */
  connected: () => ReadonlySet<string>;
  /** Tell a person's browsers to re-read their Needs-you. */
  notify: (userId: string) => void;
  log?: (line: string) => void;
}

export function needsYouFeed(deps: NeedsYouFeedDeps) {
  const log = deps.log ?? ((line: string) => console.log(`[AGENT-PROCESSES] ${line}`));
  /** Each project's fingerprint at the last look; null before the first. */
  let last: Map<string, string> | null = null;
  /** Each process's last known creator problem (null for none), kept while a read can't answer. */
  const creatorKnown = new Map<string, string | null>();
  /** Who has each space's items in front of them (told because they could read it, or served them by the list): the one push they get when they can't read it any more. */
  const audience = new Map<string, Set<string>>();
  /** For a person whose readable spaces are being read: the spaces they joined meanwhile, which that read may not show yet. */
  const joinedDuringRead = new Map<string, Set<string>>();
  const join = (key: string, userId: string) => {
    const members = audience.get(key) ?? new Set<string>();
    audience.set(key, members);
    if (!members.has(userId)) joinedDuringRead.get(userId)?.add(key);
    members.add(userId);
  };
  let looking = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tell(units: Unit[]): Promise<void> {
    const connected = deps.connected();
    if (!connected.size || !units.length) return;
    const people = await deps.peopleOf([...new Set(units.map((u) => u.projectId))]);
    const told = new Set<string>();
    for (const unit of units) {
      const key = keyOf(unit);
      for (const userId of people.get(unit.projectId) ?? []) {
        if (!connected.has(userId)) continue;
        let clearing = false;
        if (deps.reads) {
          const members = audience.get(key) ?? new Set<string>();
          audience.set(key, members);
          if (await deps.reads(userId, unit.spaceId)) join(key, userId);
          // Their open page may still show items they lost: one push makes it re-read (and find nothing). Then none.
          else if (!(clearing = members.delete(userId))) continue;
        }
        if (told.has(userId)) continue;
        told.add(userId);
        deps.notify(userId);
      }
    }
  }

  /** Settle the spaces each connected person can read: a space they could read and can't now clears their page once. */
  async function settle(): Promise<void> {
    if (!deps.readable) return;
    const clear = new Set<string>();
    for (const userId of deps.connected()) {
      try {
        const joined = new Set<string>();
        joinedDuringRead.set(userId, joined);
        let now: Set<string>;
        try { now = new Set((await deps.readable(userId)).map(keyOf)); } finally { joinedDuringRead.delete(userId); }
        // A space they joined while the read ran may not show in it yet: it stays until the next look.
        for (const [key, members] of audience) if (members.has(userId) && !now.has(key) && !joined.has(key) && members.delete(userId)) clear.add(userId);
        for (const key of now) join(key, userId);
      } catch (err) {
        log(`needs-you readable spaces of ${userId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const userId of clear) deps.notify(userId);
  }

  async function pages<T>(read: (firstResult: number) => Promise<T[]>): Promise<T[]> {
    const all: T[] = [];
    for (let i = 0; i < PAGES_MAX; i++) {
      const page = await read(all.length);
      all.push(...page);
      if (page.length < PAGE) break;
    }
    return all;
  }

  /** Each space's open items, as one string per project and space (only those with something open, or a suspension). */
  async function fingerprints(engine: NonNullable<ReturnType<NeedsYouFeedDeps['engine']>>, processes: FeedProcess[]): Promise<Map<string, string>> {
    const parts = new Map<string, string[]>();
    const add = (unit: string, part: string) => { const list = parts.get(unit); if (list) list.push(part); else parts.set(unit, [part]); };
    const unitOf = new Map(processes.map((p) => [p.engineKey, { tenantId: p.tenantId, unit: keyOf({ projectId: p.tenantId, spaceId: p.spaceId }) }]));
    for (const p of processes) {
      const unit = keyOf({ projectId: p.tenantId, spaceId: p.spaceId });
      if (p.suspended) add(unit, `s:${p.id}`);
      if (p.creatorProblem !== undefined) creatorKnown.set(p.id, p.creatorProblem);
      const problem = creatorKnown.get(p.id);
      if (problem) add(unit, `c:${p.id}:${problem}`);
    }
    const ids = new Set(processes.map((p) => p.id));
    for (const id of creatorKnown.keys()) if (!ids.has(id)) creatorKnown.delete(id);
    const tenants = [...new Set(processes.map((p) => p.tenantId))];
    const [tasks, incidents, routing] = await Promise.all([
      Promise.all(chunked(tenants, TASK_QUERY_TENANTS).map((chunk) => pages((firstResult) => engine.listTasks({
        tenantIdIn: chunk, sortBy: 'created', sortOrder: 'asc', firstResult, maxResults: PAGE,
      })))),
      Promise.all(chunked(processes, INCIDENT_QUERY_PROCESSES).map((chunk) => pages((firstResult) => engine.listIncidents({
        processDefinitionKeyIn: [...new Set(chunk.map((p) => p.engineKey))], tenantIdIn: [...new Set(chunk.map((p) => p.tenantId))],
        sortBy: 'incidentTimestamp', sortOrder: 'asc', firstResult, maxResults: PAGE,
      })))),
      // A forward, or an incident's delegation, changes only the step's `termagRouting` variable.
      Promise.all(chunked(tenants, TASK_QUERY_TENANTS).map((chunk) => pages((firstResult) => engine.listVariableInstances({
        variableName: ROUTING_VAR, tenantIdIn: chunk, firstResult, maxResults: PAGE,
      })))),
    ]);
    const mine = (tenantId: string | null, processDefinitionId: string) => {
      const u = unitOf.get(definitionKeyOf(processDefinitionId));
      return tenantId && u && u.tenantId === tenantId ? u.unit : null;
    };
    // A routing variable has no definition: its space is its process instance's, as a task or incident of it says.
    const unitOfInstance = new Map<string, string>();
    for (const t of tasks.flat()) { const u = mine(t.tenantId ?? null, t.processDefinitionId); if (u) { unitOfInstance.set(t.processInstanceId, u); add(u, `t:${t.id}:${t.assignee ?? ''}:${t.priority}`); } }
    for (const i of incidents.flat()) { const u = mine(i.tenantId ?? null, i.processDefinitionId); if (u) { unitOfInstance.set(i.processInstanceId, u); add(u, `i:${i.id}`); } }
    for (const v of routing.flat()) {
      const u = v.processInstanceId ? unitOfInstance.get(v.processInstanceId) : undefined;
      if (u) add(u, `r:${v.id}:${createHash('sha1').update(JSON.stringify(v.value ?? null)).digest('hex').slice(0, 12)}`);
    }
    return new Map([...parts].map(([unit, list]) => [unit, list.sort().join('|')]));
  }

  /** One look at the engine: tell the people of every project whose open items moved since the last look. */
  async function look(): Promise<void> {
    if (looking) return;
    const engine = deps.engine();
    // Nobody to tell: no look. The first look after someone connects compares with the last one, which is at worst a
    // push too many.
    if (!engine || !deps.connected().size) return;
    looking = true;
    try {
      const known = await deps.processes();
      const now = await fingerprints(engine, known);
      const before = last;
      // The first look has nothing to compare with, and what closed since a browser read its list (a deadline's default)
      // can't be seen: it tells every project's people, once. Later looks tell only the projects whose items moved.
      const moved = before
        ? [...new Set([...before.keys(), ...now.keys()])].filter((id) => before.get(id) !== now.get(id))
        : [...new Set(known.map((p) => keyOf({ projectId: p.tenantId, spaceId: p.spaceId })))];
      // Kept only once its people are told: a failed telling leaves the last look as it was, so the next look
      // sees the same change and tells them then.
      await tell(moved.map(unitOfKey));
      last = now;
      await settle();
    } catch (err) {
      // The engine is down or slow: the next look tries again, and compares with the last good one.
      log(`needs-you feed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      looking = false;
    }
  }

  return {
    /** The list served this person items of these spaces: they are in each space's audience. */
    saw(userId: string, units: Unit[]) {
      for (const u of units) join(keyOf(u), userId);
    },
    look,
    /** A space's Needs-you changed through termag (userTasks.ts `changed`): tell its people now. */
    changed(projectId: string, spaceId: string): void {
      tell([{ projectId, spaceId }]).catch((err) => log(`needs-you push for ${projectId}: ${err instanceof Error ? err.message : String(err)}`));
    },
    start(ms = WATCH_MS): void {
      if (timer) return;
      timer = setInterval(() => { void look(); }, ms);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export type NeedsYouFeed = ReturnType<typeof needsYouFeed>;
