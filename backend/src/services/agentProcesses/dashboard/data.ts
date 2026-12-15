/**
 * A dashboard file's data at view time.
 * A `*.ui.json` file in a space declares `sources`: the processes it shows and
 * which views (projection.ts) go into which of its `state` paths. The space
 * file view asks GET /api/agent-processes/dashboard-data?space=&path= while
 * the file is open, every few seconds, and draws the answer's values at those
 * paths (frontend SpaceDashboard.tsx), so the file itself is never rewritten.
 *
 *   {
 *     "sources": {
 *       "processes": ["software-factory", "factory:triage", "<process id>"],
 *       "views": { "kpis": "/kpi", "board": "/board", "attention": "/attention",
 *                  "timeline": "/timeline", "instances": "/instances" }
 *     },
 *     "root": …, "elements": …, "state": …
 *   }
 *
 * A process is named by id, `<space>:<slug>`, or a bare slug in the file's own
 * space. The caller must be able to read the file, and each process is shown
 * only if they can read its space (the processes API's own `read` check). One
 * they can't, or that doesn't exist, is left out with `not_found`, so the
 * answer never says which; one with nothing deployed yet is `not_deployed`;
 * one whose engine read failed is `engine_failed`. With none left, the answer
 * has no values and the viewer keeps what it drew.
 *
 * Each process's engine read (source.ts) is kept for `ttlMs`, shared by every
 * viewer and dashboard that names it, and a read in flight is shared too. The
 * file with its values in must stay within the viewer's 64 KB: the row cap
 * goes down (50, 25, 10, 5, 1) until it fits.
 */
import type { RouteResult } from '../../../routes/routeResult';
import type { ProcessCaller } from '../model';
import { DASHBOARD_LIMITS } from './limits';
import { projectViews, VIEW_NAMES, type DashboardViews, type ProcessSource, type ViewName } from './projection';

/** The processes a dashboard may name. */
export const MAX_SOURCES = 20;
/** How long one process's engine read is shared. The viewer asks every DASHBOARD_REFRESH_MS. */
export const SOURCE_TTL_MS = 4_000;
export const ROW_CAPS = [DASHBOARD_LIMITS.maxRowsPerTable, 25, 10, 5, 1];
/**
 * A dashboard file read for its declaration. The viewer's limit counts characters (UTF-16 code units),
 * and one takes up to 3 bytes of UTF-8, so the read allows that many; the text is then held to the viewer's limit.
 */
const FILE_MAX_BYTES = 3 * DASHBOARD_LIMITS.maxChars;

const PROCESS_REF = /^(?:[A-Za-z0-9_-]{1,80}:)?[a-z0-9][a-z0-9-]{0,39}$|^[A-Za-z0-9_-]{1,80}$/;
const STATE_PATH = /^(?:\/[A-Za-z0-9_-]{1,40}){1,4}$/;
/** Keys that reach an object's prototype rather than a value of its own. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const statePath = (path: unknown): path is string => typeof path === 'string' && STATE_PATH.test(path) && !path.split('/').some((k) => UNSAFE_KEYS.has(k));
const DASHBOARD_PATH = /\.ui\.json$/i;

export interface Declaration { processes: string[]; views: Partial<Record<ViewName, string>> }

const plainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function readDeclaration(spec: unknown): { ok: true; declaration: Declaration } | { ok: false; problem: string; missing?: true } {
  if (!plainObject(spec)) return { ok: false, problem: 'not a JSON object' };
  if (spec.sources === undefined) return { ok: false, problem: 'no "sources"', missing: true };
  const s = spec.sources;
  if (!plainObject(s)) return { ok: false, problem: '"sources" is not an object' };
  const { processes, views } = s;
  if (!Array.isArray(processes) || !processes.length) return { ok: false, problem: '"sources.processes" lists no process' };
  if (processes.length > MAX_SOURCES) return { ok: false, problem: `"sources.processes" lists more than ${MAX_SOURCES} processes` };
  for (const ref of processes) {
    if (typeof ref !== 'string' || !PROCESS_REF.test(ref)) return { ok: false, problem: `${JSON.stringify(ref)} is not a process id, <space>:<slug> or a slug` };
  }
  if (!plainObject(views) || !Object.keys(views).length) return { ok: false, problem: '"sources.views" binds no view' };
  const bound: Array<[ViewName, string]> = [];
  for (const [name, path] of Object.entries(views)) {
    if (!(VIEW_NAMES as readonly string[]).includes(name)) return { ok: false, problem: `"${name}" is not a view (${VIEW_NAMES.join(', ')})` };
    if (!statePath(path)) return { ok: false, problem: `"${name}" is bound to ${JSON.stringify(path)}, not a state path like /${name === 'kpis' ? 'kpi' : name}` };
    for (const [other, at] of bound) {
      if (at === path || path.startsWith(`${at}/`)) return { ok: false, problem: `"${name}" is bound inside "${other}" (${at})` };
      if (at.startsWith(`${path}/`)) return { ok: false, problem: `"${other}" is bound inside "${name}" (${path})` };
    }
    bound.push([name as ViewName, path]);
  }
  return { ok: true, declaration: { processes: [...new Set(processes as string[])], views: Object.fromEntries(bound) } };
}

/** A process the caller may see, as the engine read needs it. */
export interface SourceProcess {
  id: string;
  slug: string;
  /** `<space>:<slug>`, how a row names it. */
  label: string;
  engineKey: string;
  tenantId: string;
  /** Whether a version is deployed: with none, there is nothing in the engine to read. */
  deployed: boolean;
  /**
   * termag's version number of each engine definition it deployed, by definition id: what a row
   * names. termag's numbers count failed proposals, so they run ahead of the engine's.
   */
  versions: Record<string, number>;
}

/** What the processes service checks (processes.ts `dashboardAccess`). */
export interface DashboardAccess {
  /** The flag gate: a refusal when agent processes are off for the caller (or there is no engine). */
  gate(caller: ProcessCaller): Promise<RouteResult | null>;
  /** The file's text, if the caller can read the space; null for none (no space, no role, no file). */
  file(caller: ProcessCaller, space: string, path: string, maxBytes: number): Promise<{ spaceId: string; text: string } | null>;
  /** The process `ref` names (a bare slug: in `homeSpaceId`), if the caller can read it; else null. */
  process(caller: ProcessCaller, ref: string, homeSpaceId: string): Promise<SourceProcess | null>;
}

export interface DashboardDataDeps {
  access: DashboardAccess;
  /** One process's engine read (source.ts readSource). */
  read: (p: SourceProcess, now: Date) => Promise<ProcessSource>;
  now?: () => Date;
  ttlMs?: number;
  log?: (line: string) => void;
}

export type SourceStatus =
  | { ref: string; shown: true; process: string }
  | { ref: string; shown: false; reason: 'not_found' | 'not_deployed' | 'engine_failed' };

const NOT_FOUND: RouteResult = { status: 404, body: { error: 'No such dashboard file', code: 'not_found' } };

/** Sets `value` at `path` (`/a/b`) in `state`, making the objects on the way. */
function setAt(state: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('/').slice(1);
  let cur = state;
  if (keys.some((k) => UNSAFE_KEYS.has(k))) return;
  for (const k of keys.slice(0, -1)) {
    if (!Object.prototype.hasOwnProperty.call(cur, k) || !plainObject(cur[k])) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

/** The file as the viewer draws it with these values in: what must fit DASHBOARD_LIMITS.maxChars. */
export function withValues(spec: Record<string, unknown>, values: Record<string, unknown>): Record<string, unknown> {
  const state = structuredClone(plainObject(spec.state) ? spec.state : {});
  for (const [path, value] of Object.entries(values)) setAt(state, path, value);
  return { ...spec, state };
}

export function createDashboardData(deps: DashboardDataDeps) {
  const now = deps.now ?? (() => new Date());
  const ttl = deps.ttlMs ?? SOURCE_TTL_MS;
  const log = deps.log ?? ((line: string) => console.log(`[AGENT-PROCESSES] ${line}`));
  const cache = new Map<string, { at: number; read: Promise<ProcessSource> }>();

  function cached(p: SourceProcess): Promise<ProcessSource> {
    const t = now().getTime();
    for (const [id, e] of cache) if (t - e.at > ttl) cache.delete(id);
    const hit = cache.get(p.id);
    if (hit) return hit.read;
    const read = deps.read(p, now());
    cache.set(p.id, { at: t, read });
    // A failed read isn't kept: the next viewer tries again.
    read.catch(() => { if (cache.get(p.id)?.read === read) cache.delete(p.id); });
    return read;
  }

  async function data(caller: ProcessCaller, query: { space?: string; path?: string }): Promise<RouteResult> {
    const off = await deps.access.gate(caller);
    if (off) return off;
    const { space, path } = query;
    if (!space || !path) return { status: 400, body: { error: 'Say which file: ?space=&path=', code: 'bad_query' } };
    if (!DASHBOARD_PATH.test(path)) return NOT_FOUND;
    const file = await deps.access.file(caller, space, path, FILE_MAX_BYTES);
    if (!file) return NOT_FOUND;
    if (file.text.length > DASHBOARD_LIMITS.maxChars) return { status: 422, body: { error: `This file is over the viewer's ${DASHBOARD_LIMITS.maxChars / 1024}K characters`, code: 'too_large' } };
    let spec: unknown;
    try { spec = JSON.parse(file.text); } catch { spec = null; }
    const read = readDeclaration(spec);
    if (!read.ok) {
      return read.missing
        ? { status: 400, body: { error: 'This file declares no sources', code: 'no_sources' } }
        : { status: 400, body: { error: read.problem, code: 'bad_sources' } };
    }
    const { processes, views } = read.declaration;

    const statuses: SourceStatus[] = [];
    const shown: ProcessSource[] = [];
    // Two refs can name one process (its slug and its <space>:<slug>): each says it's shown, but it counts once.
    const counted = new Set<string>();
    const resolved = await Promise.all(processes.map((ref) => deps.access.process(caller, ref, file.spaceId)));
    await Promise.all(processes.map(async (ref, n) => {
      const p = resolved[n];
      if (!p) { statuses[n] = { ref, shown: false, reason: 'not_found' }; return; }
      if (!p.deployed) { statuses[n] = { ref, shown: false, reason: 'not_deployed' }; return; }
      const first = resolved.findIndex((q) => q?.id === p.id) === n;
      try {
        const source = await cached(p);
        if (first && !counted.has(p.id)) { counted.add(p.id); shown[n] = source; }
        statuses[n] = { ref, shown: true, process: p.label };
      } catch (err) {
        if (first) log(`dashboard ${space}/${path}: ${p.label} could not be read: ${(err as Error).message}`);
        statuses[n] = { ref, shown: false, reason: 'engine_failed' };
      }
    }));
    const sources = shown.filter(Boolean);
    if (!sources.length) return { status: 200, body: { values: {}, sources: statuses, rowCap: ROW_CAPS[0] } };

    // The largest row cap at which the file, with its values in, fits the viewer's limit.
    for (const rowCap of ROW_CAPS) {
      const v = projectViews(sources, { now: now(), rowCap });
      const values: Record<string, DashboardViews[ViewName]> = {};
      for (const [name, at] of Object.entries(views) as Array<[ViewName, string]>) values[at] = v[name];
      if (JSON.stringify(withValues(spec as Record<string, unknown>, values)).length <= DASHBOARD_LIMITS.maxChars) {
        return { status: 200, body: { values, sources: statuses, rowCap } };
      }
    }
    return { status: 422, body: { error: `With its data in, this file is over ${DASHBOARD_LIMITS.maxChars / 1024} KB even at one row a table`, code: 'too_large' } };
  }

  return { data };
}

export type DashboardData = ReturnType<typeof createDashboardData>;
