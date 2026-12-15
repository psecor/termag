/**
 * A session's agents, for its context card and side panel:
 * the asks it sent and the sessions it spawned, newest first, one
 * list. Under chat-agents-panel-enabled the sidebar no longer lists them
 * (frontend/src/chat/agentsOutOfSidebar.ts), so this is where they're found.
 *
 * Both kinds are the caller's own: asks by AgentThread.originUserId (asks are
 * owner-only, gotcha ask-owner-only), spawns by AgentSpawn.userId. Each
 * carries its dollars, Workstream.costUsd of the chat its turns ran in (an
 * ask's `ask-<thread>` chat, a spawn's child workstream), or null before its
 * first counted turn.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { paneLockKey, withPaneLock } from './agentRuntime';
import * as tmux from './tmux';
import { ACTIVE_STATES } from './agentMessages';
import { SPAWN_CLAIM_WINDOW_MS } from './spawnLimits';

export const CHAT_AGENTS_PANEL_FLAG = 'chat-agents-panel-enabled';
export const DEFAULT_AGENTS_PAGE = 50;
export const MAX_AGENTS_PAGE = 200;
/** How many spawned children of one session the list and counts read; past it they undercount. */
export const MAX_SPAWNS_COUNTED = 500;

export type AgentState = 'queued' | 'starting' | 'working' | 'done' | 'blocked' | 'needs_input' | 'failed' | 'canceled';

export interface ChatAgent {
  kind: 'ask' | 'session';
  id: string;
  title: string | null;
  /**
   * Where its chat is: the ask's `ask-<thread>` chat, the spawn's child session. Null for a spawn whose
   * create never returned, or whose child's name now belongs to another workstream (childOf).
   */
  chat: { projectId: string; workstream: string } | null;
  state: AgentState;
  /** The model an ask's latest turn ran on, or null when there is none to name: the box's default (also a turn that couldn't take the one asked for), or an inherited model not settled yet, so null alone doesn't say "the default". A spawn's is null (its agent is `provider`). */
  model: string | null;
  provider: string | null;
  costUsd: number | null;
  /** Beside costUsd: what its engine-unpriced turns are estimated to have cost (a Fireworks Auto chat's), labeled estimated wherever it shows. Never summed into costUsd. */
  costEstimatedUsd: number | null;
  /** Its owner kept it as a session of its own (Workstream.keptAsSessionAt, "Keep as a session"): the sidebar lists it again. */
  kept: boolean;
  /** Whether Keep as a session can take it: its chat is there, and neither it nor its project is archived (keepAgentAsSession answers 404 for those). */
  keepable: boolean;
  createdAt: string;
  endedAt: string | null;
}

export interface ChatAgentsPage {
  agents: ChatAgent[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  next: string | null;
  counts: { total: number; active: number; costUsd: number; costEstimatedUsd: number };
}

export interface Cursor { at: Date; id: string }

/** `<ms>.<id>`, the last agent of a page. */
export function encodeCursor(a: { createdAt: string; id: string }): string {
  return `${new Date(a.createdAt).getTime()}.${a.id}`;
}

export function parseCursor(raw: unknown): Cursor | null | 'bad' {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return 'bad';
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{1,64})$/.exec(raw);
  if (!m) return 'bad';
  return { at: new Date(Number(m[1])), id: m[2] };
}

/** Rows older than the cursor, in (createdAt desc, id desc) order. */
function before(c: Cursor | null) {
  return c ? { OR: [{ createdAt: { lt: c.at } }, { createdAt: c.at, id: { lt: c.id } }] } : {};
}

/** The same test as `before`, on rows already read. */
const isBefore = (c: Cursor | null) => (r: { createdAt: Date; id: string }) =>
  !c || r.createdAt.getTime() < c.at.getTime() || (r.createdAt.getTime() === c.at.getTime() && r.id < c.id);

const ORDER = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

const ASK_SELECT = {
  id: true, title: true, createdAt: true,
  chatWorkstream: { select: { projectId: true, name: true, costUsd: true, costEstimatedUsd: true, keptAsSessionAt: true, archived: true, project: { select: { archived: true } } } },
  messages: { select: { status: true, queuedPrompt: true, model: true, modelIgnored: true, modelFallback: true, modelInheritancePending: true, completedAt: true }, orderBy: { createdAt: 'desc' }, take: 1 },
} satisfies Prisma.AgentThreadSelect;

type AskRow = Prisma.AgentThreadGetPayload<{ select: typeof ASK_SELECT }>;

const ENDED = new Set(['completed', 'failed', 'canceled', 'superseded']);

/** A chat Keep as a session can't take: archived, or in an archived project, which the sidebar doesn't list. */
const archivedChat = (w: { archived?: boolean; project?: { archived?: boolean } | null }) => w.archived === true || w.project?.archived === true;

/** An ask's state is its latest message's. */
export function askState(m: { status: string; queuedPrompt: string | null } | undefined): AgentState {
  if (!m) return 'starting';
  switch (m.status) {
    case 'submitted': return m.queuedPrompt != null ? 'queued' : 'starting';
    case 'working': return 'working';
    case 'failed': return 'failed';
    case 'canceled': return 'canceled';
    default: return 'done'; // completed; superseded settled into a follow-up
  }
}

/** A spawn's state: `running` reads as working, the rest as it recorded. */
export function spawnState(state: string): AgentState {
  if (state === 'running') return 'working';
  if (state === 'done' || state === 'blocked' || state === 'needs_input' || state === 'failed' || state === 'starting') return state;
  return 'starting';
}

function askView(t: AskRow): ChatAgent {
  const m = t.messages[0];
  const ws = t.chatWorkstream;
  return {
    kind: 'ask', id: t.id, title: t.title,
    chat: ws ? { projectId: ws.projectId, workstream: ws.name } : null,
    // As the ask's own view has it (agentMessages.ts): with modelIgnored set, `model` is the tier it asked for and its
    // turn ran on the box's default, unless an inherited preference fell back to `model` (modelFallback), which it ran
    // on; one whose inherited model isn't settled yet says none.
    state: askState(m), model: m && !m.modelInheritancePending && !(m.modelIgnored && !m.modelFallback) ? m.model : null, provider: null,
    costUsd: ws?.costUsd ?? null,
    costEstimatedUsd: ws?.costEstimatedUsd ?? null,
    kept: ws?.keptAsSessionAt != null,
    keepable: ws != null && !archivedChat(ws),
    createdAt: t.createdAt.toISOString(),
    endedAt: m && ENDED.has(m.status) && m.completedAt ? m.completedAt.toISOString() : null,
  };
}

const SPAWN_SELECT = {
  id: true, title: true, createdAt: true, state: true, provider: true, endedAt: true, launchedAt: true,
  childProjectId: true, childWorkstream: true, childWorkstreamId: true,
} satisfies Prisma.AgentSpawnSelect;

type SpawnRow = Prisma.AgentSpawnGetPayload<{ select: typeof SPAWN_SELECT }>;

const SPAWN_GOING = new Set(['starting', 'running', 'blocked', 'needs_input']);

const childKey = (s: { childProjectId: string | null; childWorkstream: string }) => `${s.childProjectId}|${s.childWorkstream}`;

interface ChildWorkstream { id?: string; projectId?: string; name?: string; costUsd: number | null; costEstimatedUsd: number | null; createdAt: Date; keptAsSessionAt: Date | null; archived?: boolean; project?: { archived: boolean } }

/** The child workstreams, by `projectId|name` and by id: their dollars, when each was made, and whether it was kept as a session. */
interface Children { byName: Map<string, ChildWorkstream>; byId: Map<string, ChildWorkstream> }

/**
 * The spawns' child workstreams: by id for a spawn that recorded one (AgentSpawn.childWorkstreamId), by project and
 * name for an older one.
 */
async function childWorkstreams(spawns: readonly SpawnRow[]): Promise<Children> {
  const pairs = spawns.filter(s => s.childProjectId && !s.childWorkstreamId).map(s => ({ projectId: s.childProjectId!, name: s.childWorkstream }));
  const ids = spawns.flatMap(s => (s.childWorkstreamId ? [s.childWorkstreamId] : []));
  const where = [...pairs, ...(ids.length ? [{ id: { in: ids } }] : [])];
  if (!where.length) return { byName: new Map(), byId: new Map() };
  const rows = await prisma.workstream.findMany({ where: { OR: where }, select: { id: true, projectId: true, name: true, costUsd: true, costEstimatedUsd: true, createdAt: true, keptAsSessionAt: true, archived: true, project: { select: { archived: true } } } });
  return { byName: new Map(rows.map(w => [`${w.projectId}|${w.name}`, w])), byId: new Map(rows.map(w => [w.id, w])) };
}

/**
 * The spawn's child, or undefined when it's gone or its name now belongs to
 * someone else's workstream. A spawn whose create recorded the child's id
 * (AgentSpawn.childWorkstreamId) has that row as its child, or none
 * once it's removed, whatever later took the name.
 *
 * An older spawn names its child by project and name only, and a Lab delete
 * left it unretired, so a workstream of that name made after the spawn ended
 * can be a later one, with its own chat and dollars. It is the spawn's own all
 * the same when the spawn's first launch came after it was made (a launch only
 * goes into a workstream that exists, so the brief went into this one), or,
 * never launched, when it was made while the brief was still claimable (its
 * first launch would type the brief). Both happen when the end sweep samples
 * the spawn while its create is still making the checkout: the workstream row
 * is not there yet, the sweep stamps endedAt ('removed'), and the launch that
 * follows leaves the stamp.
 */
function childOf(s: SpawnRow, children: Children): ChildWorkstream | undefined {
  if (s.childWorkstreamId) return children.byId.get(s.childWorkstreamId);
  const w = children.byName.get(childKey(s));
  if (!w || !s.endedAt || w.createdAt <= s.endedAt) return w;
  const own = s.launchedAt
    ? w.createdAt <= s.launchedAt
    : w.createdAt.getTime() < s.createdAt.getTime() + SPAWN_CLAIM_WINDOW_MS;
  return own ? w : undefined;
}

function spawnView(s: SpawnRow, children: Children): ChatAgent {
  const w = childOf(s, children);
  // Its name now names another workstream, or (recorded by id) its own row is gone: either way it has no chat to open.
  const replaced = s.childWorkstreamId ? !w : !!children.byName.get(childKey(s)) && !w;
  return {
    kind: 'session', id: s.id, title: s.title,
    chat: s.childProjectId && !replaced ? { projectId: s.childProjectId, workstream: w?.name ?? s.childWorkstream } : null,
    state: spawnState(s.state), model: null, provider: s.provider,
    costUsd: w?.costUsd ?? null,
    costEstimatedUsd: w?.costEstimatedUsd ?? null,
    kept: w?.keptAsSessionAt != null,
    keepable: w != null && !replaced && !archivedChat(w),
    createdAt: s.createdAt.toISOString(),
    endedAt: s.endedAt?.toISOString() ?? null,
  };
}

const byNewest = (a: ChatAgent, b: ChatAgent) =>
  b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * The agents of `userId`'s session (projectId, workstream), one page of them
 * past `cursor`, and counts over all of them. Asks and spawns are paged
 * together: asks read up to `limit` + 1 past the cursor, and the merge keeps
 * the newest `limit`. Spawns are read once for the whole session, the newest
 * per child (a child respawned in the same session is listed once, by its
 * newest spawn), and the cursor is applied to those: applied before the
 * newest-per-child pick, a later page would bring back the older spawn of a
 * child the first page listed.
 */
export async function chatAgentsOf(userId: string, projectId: string, workstream: string, cursor: Cursor | null, limit: number): Promise<ChatAgentsPage> {
  const askWhere = { originUserId: userId, parentProjectId: projectId, parentWorkstream: workstream };
  const spawnWhere = { userId, parentProjectId: projectId, parentWorkstream: workstream, retiredAt: null };
  const [asks, askTotal, askActive, askCost, spawns] = await Promise.all([
    prisma.agentThread.findMany({ where: { ...askWhere, ...before(cursor) }, select: ASK_SELECT, orderBy: ORDER, take: limit + 1 }),
    prisma.agentThread.count({ where: askWhere }),
    prisma.agentThread.count({ where: { ...askWhere, messages: { some: { status: { in: ACTIVE_STATES } } } } }),
    prisma.workstream.aggregate({ where: { askThread: { is: askWhere } }, _sum: { costUsd: true, costEstimatedUsd: true } }),
    prisma.agentSpawn.findMany({ where: spawnWhere, select: SPAWN_SELECT, orderBy: ORDER, take: MAX_SPAWNS_COUNTED, distinct: ['childProjectId', 'childWorkstream'] }),
  ]);
  const children = await childWorkstreams(spawns);
  const pastCursor = spawns.filter(isBefore(cursor)).slice(0, limit + 1);
  const merged = [...asks.map(askView), ...pastCursor.map(s => spawnView(s, children))].sort(byNewest);
  const page = merged.slice(0, limit);
  const spawnCost = spawns.reduce((sum, s) => sum + (childOf(s, children)?.costUsd ?? 0), 0);
  const spawnEstimate = spawns.reduce((sum, s) => sum + (childOf(s, children)?.costEstimatedUsd ?? 0), 0);
  return {
    agents: page,
    next: merged.length > limit ? encodeCursor(page[page.length - 1]) : null,
    counts: {
      total: askTotal + spawns.length,
      // Still going: not ended (the end sweep stamps endedAt and leaves the state), and
      // starting, running or waiting on someone (blocked, needs_input), as a queued ask counts.
      active: askActive + spawns.filter(s => !s.endedAt && SPAWN_GOING.has(s.state)).length,
      costUsd: (askCost._sum.costUsd ?? 0) + spawnCost,
      costEstimatedUsd: (askCost._sum.costEstimatedUsd ?? 0) + spawnEstimate,
    },
  };
}

export type KeepResult = { ok: true; keptAsSessionAt: string | null } | { ok: false; status: 404 | 409; error: string };

/**
 * Keep `userId`'s agent (the chat at projectId, workstream: an ask's
 * `ask-<thread>` chat or a spawned session) as a session of its own, or fold it
 * back under its session (`kept` false). It sets Workstream.keptAsSessionAt,
 * which the sidebar reads (frontend/src/chat/agentsOutOfSidebar.ts withoutKept);
 * nothing on the box changes. Owner only, as the asks are (gotcha ask-owner-only):
 * an ask of the caller's, or a session the caller spawned, on a project of the
 * caller's. Any other session is no agent to keep (409). An archived project's
 * isn't in the sidebar to keep (404); keeping one archived from its space's
 * Files unarchives it there (explorerArchivedAt), as the sidebar hides those.
 *
 * A spawned session's keep runs under its pane's lock, which the sweep's retire
 * (spawnActions.ts retireSpawn) holds while it reads keptAsSessionAt and removes
 * the workstream: a keep lands either before that read, and the sweep leaves
 * it, or after the remove, and finds it gone (404).
 */
export async function keepAgentAsSession(userId: string, projectId: string, workstream: string, kept: boolean): Promise<KeepResult> {
  const ws = await prisma.workstream.findFirst({
    where: { projectId, name: workstream, archived: false, project: { userId, archived: false } },
    select: {
      id: true, name: true, askThread: { select: { originUserId: true } },
      project: { select: { name: true, instanceId: true, user: { select: { unixUsername: true } } } },
    },
  });
  if (!ws) return { ok: false, status: 404, error: 'Workstream not found' };
  const notAgent = { ok: false, status: 409, error: 'Not an agent of yours: only an ask or a spawned session is kept' } as const;
  const write = async (): Promise<KeepResult> => {
    try {
      const row = await prisma.workstream.update({
        // Still there: a retire that removed it (or archived its project) since the read above leaves nothing to keep.
        where: { id: ws.id, archived: false, project: { archived: false } },
        data: kept ? { keptAsSessionAt: new Date(), explorerArchivedAt: null } : { keptAsSessionAt: null },
        // id and projectId let the workspace notifier (services/workspaceWrites.ts) push the move to every tab.
        select: { id: true, projectId: true, keptAsSessionAt: true },
      });
      return { ok: true, keptAsSessionAt: row.keptAsSessionAt?.toISOString() ?? null };
    } catch (err) {
      if ((err as { code?: string }).code === 'P2025') return { ok: false, status: 404, error: 'Workstream not found' };
      throw err;
    }
  };
  if (ws.askThread) return ws.askThread.originUserId === userId ? write() : notAgent;
  const session = tmux.sessionName(ws.project.user.unixUsername, ws.project.name, 'agent', ws.name);
  return withPaneLock(paneLockKey(ws.project.instanceId, session), async () => {
    // By the child's id where the spawn recorded one: an older spawn of a removed workstream of this name isn't this one's.
    const spawn = { userId, childProjectId: projectId, OR: [{ childWorkstreamId: ws.id }, { childWorkstreamId: null, childWorkstream: workstream }] };
    if (await prisma.agentSpawn.count({ where: { ...spawn, retiredAt: null } })) return write();
    // One the sweep retired while the keep waited: its workstream is removed, or about to be, so it is not found, as
    // one the remove got to first is. A session nobody spawned is no agent to keep.
    return (await prisma.agentSpawn.count({ where: spawn })) ? { ok: false, status: 404, error: 'Workstream not found' } : notAgent;
  });
}
