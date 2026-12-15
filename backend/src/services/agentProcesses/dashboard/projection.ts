/**
 * The data views a dashboard file binds,
 * computed from what the engine says about one or more processes:
 * `(definitions, instances, history, open user tasks, incidents) → views`.
 * Pure: dashboard/source.ts reads the engine, dashboard/data.ts puts the views
 * into the file's `state` at the paths it declares.
 *
 * The views, each a plain value the file's elements read with `$state`:
 *   - kpis: running, waiting on a person (an open user task, or a
 *     `needs_person` incident), incidents (real failures only) and done in
 *     the last 7 days, each with a caption;
 *   - board: `lanes`, a list for one repeat: a lane per step an instance can
 *     stand at (definition order, per process), then Done;
 *   - attention: the questions (with their text), user tasks and incidents;
 *   - timeline: the recent events (steps done, timers fired, outcomes taken, incidents);
 *   - instances: running, then done or ended in the window.
 * Several processes add up: KPIs are summed, lanes are listed process by
 * process (titled with the process when there is more than one), and the
 * lists are merged in their own order. Every row and lane has a stable `id`.
 * Each table holds at most `rowCap` rows (DASHBOARD_MAX_ROWS), the rest counted
 * in its summary. Nothing in it reads the clock but `now` (the Done window).
 */
import { parseIncidentMessage } from '../incidents';
import type { FlowNode } from './definition';
import { DASHBOARD_LIMITS } from './limits';

export const DASHBOARD_MAX_ROWS = DASHBOARD_LIMITS.maxRowsPerTable;
export const DASHBOARD_MAX_EVENTS = DASHBOARD_LIMITS.maxTimelineEvents;
/** The most lanes on a board: a repeat draws at most 100 items, and Done is one. */
export const DASHBOARD_MAX_LANES = DASHBOARD_LIMITS.maxRepeatItems - 1;
/** The most step lanes one process adds. */
export const DASHBOARD_MAX_COLUMNS = 40;
/** A done state's end event id starts with this (the checker's rule R-9, checker/rules.ts doneRule). */
export const DONE_END_PREFIX = 'end_done';
/** The longest title the Timeline component draws: one longer refuses the whole list. */
const TIMELINE_TITLE_MAX = 200;
/** "Done" counts instances that reached a done state within this window. */
export const DONE_WINDOW_MS = 7 * 24 * 3600_000;

/** `version` is termag's number for it (SourceProcess.versions), null for one termag didn't deploy. */
export interface DashboardDefinition { id: string; version: number | null; nodes: FlowNode[] }
export interface DashboardInstance {
  id: string;
  businessKey: string | null;
  definitionId: string;
  startTime: string;
  endTime: string | null;
  state: 'ACTIVE' | 'SUSPENDED' | 'COMPLETED' | 'EXTERNALLY_TERMINATED' | 'INTERNALLY_TERMINATED';
}
export interface DashboardActivity {
  id: string;
  activityId: string;
  activityName: string | null;
  activityType: string;
  processInstanceId: string;
  startTime: string;
  endTime: string | null;
  canceled: boolean;
}
export interface DashboardUserTask { id: string; name: string | null; taskDefinitionKey: string; processInstanceId: string; created: string }
export interface DashboardIncident { id: string; processInstanceId: string; activityId: string; incidentTimestamp: string; incidentMessage: string | null }

/** One process as the engine has it. */
export interface ProcessSource {
  /** `label` names it in a row: `<space>:<slug>`. */
  process: { id: string; slug: string; label: string };
  /** Every deployed version the instances run on, newest first; the lanes follow the first. */
  definitions: DashboardDefinition[];
  /** Running instances, and those that ended within DONE_WINDOW_MS. */
  instances: DashboardInstance[];
  /** Open activity instances: where each running instance stands now. */
  open: DashboardActivity[];
  /** Finished activity instances, the recent ones (any order). */
  recent: DashboardActivity[];
  /** The end event each ended instance reached, by instance id, where it was read. */
  ends: Record<string, string>;
  userTasks: DashboardUserTask[];
  incidents: DashboardIncident[];
}

export interface ViewOptions {
  now: Date;
  /** The most rows a table shows, and timeline events (at most DASHBOARD_MAX_ROWS and DASHBOARD_MAX_EVENTS). */
  rowCap?: number;
}

export const VIEW_NAMES = ['kpis', 'board', 'attention', 'timeline', 'instances'] as const;
export type ViewName = typeof VIEW_NAMES[number];

export interface DashboardViews {
  kpis: {
    running: number; runningCaption: string;
    waiting: number; waitingCaption: string; waitingTone: 'default' | 'warning';
    incidents: number; incidentsCaption: string; incidentsTone: 'default' | 'danger';
    done: number; doneCaption: string;
  };
  board: { lanes: Lane[]; summary: string };
  attention: { rows: AttentionRow[]; count: number; summary: string };
  timeline: { events: TimelineEvent[]; count: number };
  instances: { rows: InstanceRow[]; summary: string };
}
export interface Lane { id: string; title: string; summary: string; rows: Array<{ id: string; instance: string; since: string }> }
export interface AttentionRow { id: string; kind: string; process: string; instance: string; step: string; detail: string; since: string }
export interface TimelineEvent { id: string; time: string; title: string; detail?: string; tone?: 'info' | 'success' | 'warning' | 'danger' }
export interface InstanceRow { id: string; process: string; instance: string; version: string; status: Status; step: string; started: string }

// ── Small pure helpers ───────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/** "Dec 8, 14:05 UTC": a fixed reading of the engine's own time, never relative to now. */
export function when(iso: string | null | undefined): string {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "Dec 8, 09:07": the lanes' short form, UTC, for a narrow table. Fixed, never "3 min ago". */
export function whenShort(iso: string | null | undefined): string {
  return when(iso).replace(/ UTC$/, '');
}

const ms = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() || 0 : 0);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** How an instance is named in a row: its business key and the head of its id (unique enough to tell two apart). */
export function instanceLabel(i: Pick<DashboardInstance, 'id' | 'businessKey'>): string {
  const head = i.id.slice(0, 8);
  return i.businessKey ? clip(`${i.businessKey} · ${head}`, 100) : head;
}

type Status = 'running' | 'waiting' | 'failed' | 'suspended' | 'done' | 'ended';

function capped<T>(rows: T[], cap: number, which: string, noun = 'instance'): { rows: T[]; summary: string } {
  const shown = rows.slice(0, cap);
  const summary = rows.length > shown.length ? `${plural(rows.length, noun)}, the ${shown.length} ${which} shown` : plural(rows.length, noun);
  return { rows: shown, summary };
}

function isColumnType(activityType: string): boolean {
  return /Task$|^task$|^callActivity$|^intermediate|^eventBasedGateway$/.test(activityType) && activityType !== 'intermediateThrowEvent' && activityType !== 'intermediateNoneThrowEvent';
}

// ── One process ──────────────────────────────────────────────────────────────

interface Part {
  running: DashboardInstance[];
  suspended: number;
  waiting: number;
  asks: number;
  tasks: number;
  failures: number;
  failedInstances: number;
  done: Array<{ id: string; instance: string; since: string; _at: number }>;
  lanes: Array<{ id: string; title: string; rows: Array<{ id: string; instance: string; since: string; _at: number }> }>;
  attention: Array<AttentionRow & { _kind: number; _at: number }>;
  events: Array<TimelineEvent & { _at: number; _start: number }>;
  listed: Array<InstanceRow & { _running: boolean; _at: number }>;
}

function part(s: ProcessSource, now: number, several: boolean): Part {
  const byId = new Map(s.instances.map((i) => [i.id, i]));
  const running = s.instances.filter((i) => !i.endTime);
  // Done is reaching a done state (the checker's: an end event `end_done…`), not only ending: an
  // instance that took a Skipped end completed in the engine too. One whose end step wasn't read is ended.
  // Operaton reports a run ended at a terminate end event as COMPLETED; INTERNALLY_TERMINATED is taken too, as the
  // state the API names for that. One cancelled from outside (EXTERNALLY_TERMINATED) never reached an end.
  const reachedDone = (i: DashboardInstance) => (i.state === 'COMPLETED' || i.state === 'INTERNALLY_TERMINATED') && (s.ends[i.id] ?? '').startsWith(DONE_END_PREFIX);
  const doneRecently = s.instances.filter((i) => i.endTime && reachedDone(i) && now - ms(i.endTime) <= DONE_WINDOW_MS);

  // Incidents: a `needs_person` is a person's question, not a failure.
  const asks = s.incidents.filter((i) => parseIncidentMessage(i.incidentMessage).kind === 'needs_person');
  const failures = s.incidents.filter((i) => parseIncidentMessage(i.incidentMessage).kind !== 'needs_person');
  const waitingIds = new Set([...asks.map((i) => i.processInstanceId), ...s.userTasks.map((t) => t.processInstanceId)]);
  const failedIds = new Set(failures.map((i) => i.processInstanceId));
  const statusOf = (i: DashboardInstance): Status => {
    if (i.endTime) return reachedDone(i) ? 'done' : 'ended';
    if (failedIds.has(i.id)) return 'failed';
    if (waitingIds.has(i.id)) return 'waiting';
    return i.state === 'SUSPENDED' ? 'suspended' : 'running';
  };
  const label = (pid: string) => { const i = byId.get(pid); return i ? instanceLabel(i) : pid.slice(0, 8); };

  // Each version's own steps, for its own instances: a newer version may reuse an id for another kind of step.
  const nodesBy = new Map(s.definitions.map((d) => [d.id, new Map(d.nodes.map((n) => [n.id, n]))]));
  const newest = new Map<string, FlowNode>();
  for (const d of [...s.definitions].reverse()) for (const n of d.nodes) newest.set(n.id, n); // newest wins
  const nodeOf = (activityId: string, pid?: string): FlowNode | undefined => {
    const def = pid ? byId.get(pid)?.definitionId : undefined;
    return (def ? nodesBy.get(def)?.get(activityId) : undefined) ?? newest.get(activityId);
  };
  const labelOf = (activityId: string, fallback?: string | null, pid?: string) => nodeOf(activityId, pid)?.label ?? (fallback?.trim() || activityId);
  // A lane is named by the newest version where an instance can stand at that step.
  const laneLabel = (activityId: string) => s.definitions.map((d) => nodesBy.get(d.id)?.get(activityId)).find((n) => n?.column)?.label ?? labelOf(activityId);
  // Where each running instance stands: open activities of the kinds a lane holds.
  const current = s.open.filter((a) => byId.has(a.processInstanceId) && !byId.get(a.processInstanceId)!.endTime && (nodeOf(a.activityId, a.processInstanceId)?.column ?? isColumnType(a.activityType)));

  // Lanes: the newest definition's steps, then any older version's step an instance still stands at.
  const columnIds: string[] = [];
  const seen = new Set<string>();
  for (const n of s.definitions[0]?.nodes ?? []) if (n.column && !seen.has(n.id)) { seen.add(n.id); columnIds.push(n.id); }
  for (const a of [...current].sort((x, y) => x.activityId.localeCompare(y.activityId))) {
    if (!seen.has(a.activityId)) { seen.add(a.activityId); columnIds.push(a.activityId); }
  }
  const lanes = columnIds.slice(0, DASHBOARD_MAX_COLUMNS).map((activityId) => ({
    id: `${s.process.id}.${activityId}`,
    title: clip(several ? `${s.process.label} · ${laneLabel(activityId)}` : laneLabel(activityId), 200),
    // An instance is in a lane once, from its earliest token there (a multi-instance step has several).
    rows: [...current.filter((a) => a.activityId === activityId)
      .sort((x, y) => ms(x.startTime) - ms(y.startTime) || x.id.localeCompare(y.id))
      .reduce((m, a) => (m.has(a.processInstanceId) ? m : m.set(a.processInstanceId, a)), new Map<string, DashboardActivity>()).values()]
      .map((a) => ({ id: a.processInstanceId, instance: label(a.processInstanceId), since: whenShort(a.startTime), _at: ms(a.startTime) }))
      .sort((x, y) => x._at - y._at || x.id.localeCompare(y.id)),
  }));

  const kindOrder: Record<string, number> = { 'needs a person': 0, 'user task': 1, incident: 2 };
  const attention = [
    ...asks.map((i) => ({ id: `incident-${i.id}`, kind: 'needs a person', at: i.incidentTimestamp, pid: i.processInstanceId, step: i.activityId, detail: parseIncidentMessage(i.incidentMessage).summary })),
    ...s.userTasks.map((t) => ({ id: `task-${t.id}`, kind: 'user task', at: t.created, pid: t.processInstanceId, step: t.taskDefinitionKey, detail: t.name ?? '' })),
    ...failures.map((i) => ({ id: `incident-${i.id}`, kind: 'incident', at: i.incidentTimestamp, pid: i.processInstanceId, step: i.activityId, detail: parseIncidentMessage(i.incidentMessage).summary })),
  ].map((a) => ({
    id: a.id, kind: a.kind, process: s.process.label, instance: label(a.pid), step: labelOf(a.step, null, a.pid),
    detail: clip(a.detail.replace(/\s+/g, ' ').trim(), 500), since: when(a.at), _kind: kindOrder[a.kind], _at: ms(a.at),
  }));

  const versionOf = new Map(s.definitions.map((d) => [d.id, d.version]));
  const listed = s.instances.map((i) => ({
    id: i.id, process: s.process.label, instance: instanceLabel(i),
    version: versionOf.get(i.definitionId) != null ? `v${versionOf.get(i.definitionId)}` : '',
    status: statusOf(i),
    // Where it stands, or for one that ended, the end it reached.
    step: i.endTime ? (s.ends[i.id] ? clip(labelOf(s.ends[i.id], null, i.id), 500) : '')
      : clip([...new Set(current.filter((a) => a.processInstanceId === i.id).map((a) => labelOf(a.activityId, a.activityName, i.id)))].join(', '), 500),
    started: when(i.startTime),
    _running: !i.endTime, _at: i.endTime ? ms(i.endTime) : ms(i.startTime),
  }));

  return {
    running,
    suspended: running.filter((i) => i.state === 'SUSPENDED').length,
    waiting: running.filter((i) => waitingIds.has(i.id)).length,
    asks: asks.length,
    tasks: s.userTasks.length,
    failures: failures.length,
    failedInstances: failedIds.size,
    done: doneRecently.map((i) => ({ id: i.id, instance: instanceLabel(i), since: whenShort(i.endTime), _at: ms(i.endTime) })),
    lanes,
    attention,
    events: events(s, labelOf, label, several).map((e) => ({ ...e, title: clip(e.title, TIMELINE_TITLE_MAX) })),
    listed,
  };
}

function events(s: ProcessSource, labelOf: (id: string, fallback: string | null | undefined, pid: string) => string, who: (pid: string) => string, several: boolean): Array<TimelineEvent & { _at: number; _start: number }> {
  const out: Array<TimelineEvent & { _at: number; _start: number }> = [];
  const detail = (pid: string) => (several ? `${s.process.label} · ${who(pid)}` : who(pid));
  const all = [...s.recent, ...s.open];
  for (const a of s.recent) {
    if (!a.endTime) continue;
    const name = labelOf(a.activityId, a.activityName, a.processInstanceId);
    const base = { id: a.id, time: when(a.endTime), detail: detail(a.processInstanceId), _at: ms(a.endTime), _start: ms(a.startTime) };
    if (a.canceled) { out.push({ ...base, title: `${name}: interrupted`, tone: 'warning' }); continue; }
    if (/Timer$/.test(a.activityType) || a.activityType === 'boundaryTimer') { out.push({ ...base, title: `Timer fired: ${name}`, tone: 'info' }); continue; }
    if (/Gateway$/.test(a.activityType)) {
      // The outcome taken: the step the instance went to next.
      const next = all
        .filter((b) => b.processInstanceId === a.processInstanceId && b.id !== a.id && ms(b.startTime) >= ms(a.endTime) && !/Gateway$/.test(b.activityType))
        .sort((x, y) => ms(x.startTime) - ms(y.startTime) || x.id.localeCompare(y.id))[0];
      if (next) out.push({ ...base, title: `Took the path to ${labelOf(next.activityId, next.activityName, next.processInstanceId)}`, tone: 'info' });
      continue;
    }
    if (a.activityType === 'noneEndEvent' || /EndEvent$/.test(a.activityType)) { out.push({ ...base, title: `Ended: ${name}`, tone: 'success' }); continue; }
    if (/StartEvent$/.test(a.activityType) || a.activityType === 'startEvent') { out.push({ ...base, title: 'Started', tone: 'info' }); continue; }
    if (isColumnType(a.activityType)) out.push({ ...base, title: `${name}: done`, tone: 'success' });
  }
  for (const i of s.incidents) {
    const { kind, summary } = parseIncidentMessage(i.incidentMessage);
    const ask = kind === 'needs_person';
    out.push({
      id: `incident-${i.id}`, time: when(i.incidentTimestamp), _at: ms(i.incidentTimestamp), _start: ms(i.incidentTimestamp),
      title: `${ask ? 'Asked a person' : 'Incident'} at ${labelOf(i.activityId, null, i.processInstanceId)}: ${summary.replace(/\s+/g, ' ').trim()}`,
      detail: detail(i.processInstanceId), tone: ask ? 'warning' : 'danger',
    });
  }
  return out;
}

// ── The views ────────────────────────────────────────────────────────────────

/** A row without its sort keys (`_at` and the like). */
const strip = <T extends object>(row: T): Omit<T, `_${string}`> =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('_'))) as Omit<T, `_${string}`>;

export function projectViews(sources: ProcessSource[], opts: ViewOptions): DashboardViews {
  const now = opts.now.getTime();
  const cap = Math.max(1, Math.min(opts.rowCap ?? DASHBOARD_MAX_ROWS, DASHBOARD_MAX_ROWS));
  const several = sources.length > 1;
  const parts = sources.map((s) => part(s, now, several));
  const sum = (f: (p: Part) => number) => parts.reduce((n, p) => n + f(p), 0);

  const running = sum((p) => p.running.length);
  const suspended = sum((p) => p.suspended);
  const waiting = sum((p) => p.waiting);
  const asks = sum((p) => p.asks);
  const tasks = sum((p) => p.tasks);
  const failures = sum((p) => p.failures);
  const failedInstances = sum((p) => p.failedInstances);
  const done = parts.flatMap((p) => p.done).sort((a, b) => b._at - a._at || a.id.localeCompare(b.id));

  // ── Board: each process's lanes in turn, then Done.
  const allLanes = parts.flatMap((p) => p.lanes);
  const stepLanes = allLanes.slice(0, DASHBOARD_MAX_LANES).map((l) => ({ id: l.id, title: l.title, ...capped(l.rows.map(strip), cap, 'waiting longest') }));
  const doneLane = { id: 'done', title: 'Done', ...capped(done.map(strip), cap, 'latest') };
  const lanesLeftOut = allLanes.length - stepLanes.length;

  // ── Needs attention: questions first, then user tasks, then failures; each oldest first.
  const attention = parts.flatMap((p) => p.attention).sort((a, b) => a._kind - b._kind || a._at - b._at || a.id.localeCompare(b.id));
  const attentionRows = attention.slice(0, cap).map(strip);

  // ── Timeline: newest first; of two at the same moment, the one that started later happened later.
  const timeline = parts.flatMap((p) => p.events)
    .sort((a, b) => b._at - a._at || b._start - a._start || b.id.localeCompare(a.id))
    .slice(0, Math.min(cap, DASHBOARD_MAX_EVENTS))
    .map(strip);

  // ── Instances: running (newest first), then the ones done or ended in the window (latest first).
  const listed = parts.flatMap((p) => p.listed).sort((a, b) => Number(b._running) - Number(a._running) || b._at - a._at || a.id.localeCompare(b.id));

  return {
    kpis: {
      running,
      runningCaption: suspended ? `${suspended} suspended` : 'instances in progress',
      waiting,
      waitingCaption: asks ? plural(asks, 'question') + (tasks ? `, ${plural(tasks, 'task')}` : '') : tasks ? plural(tasks, 'task') : 'nothing to answer',
      waitingTone: waiting ? 'warning' : 'default',
      incidents: failures,
      incidentsCaption: failures ? `in ${plural(failedInstances, 'instance')}` : 'no failures',
      incidentsTone: failures ? 'danger' : 'default',
      done: done.length,
      doneCaption: 'in the last 7 days',
    },
    board: { lanes: [...stepLanes, doneLane], summary: lanesLeftOut ? `${plural(lanesLeftOut, 'more step')} not shown` : plural(stepLanes.length, 'step') },
    attention: { rows: attentionRows, count: attention.length, summary: attention.length > attentionRows.length ? `${attention.length} items, the first ${attentionRows.length} shown` : plural(attention.length, 'item') },
    timeline: { events: timeline, count: timeline.length },
    instances: { rows: listed.slice(0, cap).map(strip), summary: capped(listed, cap, 'newest').summary },
  };
}
