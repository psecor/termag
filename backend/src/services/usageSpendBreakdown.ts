/**
 * The person's own spend broken down (Routes,
 * T5): by model, by backend, or by project → workstream → asks, per UTC day.
 * The same ledger rows as the summary (services/usageSpendSummary.ts), in one
 * grouped query on modelTokenSourceSql narrowed to the user, priced on read
 * through `priceRow`; nothing is priced in SQL.
 *
 * - Window: the month to date (`monthWindow`, UTC) by default, so the total is
 *   the summary's `month.usd`; or the last `days` UTC days, today included.
 * - Poller estimates have no dollars: they are left out of every row and
 *   counted in `estimatedTokens`, as buildUsageResponse keeps them out of its
 *   projects. As in the summary, they are the tmux poller's in-memory
 *   estimates (getPollerUsage) plus any ledger row marked `estimated`.
 * - Invariant: the rows' `usd` (plus `unattributed`, by project) sum to
 *   `total.usd`, and each day's cells to `total.days[day]`.
 * - Unpriced models (fallback-rate policy) count $0, their tokens in
 *   each node's `unpricedTokens`.
 * - Asks (T3) are attributed to `(AgentThread.projectId, ask-<thread>)`. By
 *   project they are shown under the chat that sent them (display, not
 *   attribution): the thread's `parentProjectId`/`parentWorkstream`, followed
 *   up to the first chat that is not itself an ask, when that chat's project is
 *   known. An ask with no known parent stays a workstream of its own project.
 *   Every node's figures include the nodes under it.
 * - `?compare=1`: every node also carries `alt`, its
 *   figure on each model in `compare` (the person's picker's), an estimate that
 *   never prices a row above what it cost.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { modelTokenSourceSql } from './admin/tokenSource';
import { getPollerUsage } from './tmuxPoller';
import { monthWindow } from './usagePace';
import type { CompareTarget } from './spendCompare';
import { priceRow, priceRowAs, rowTokens, SYNTHETIC_MODEL, type PricedTokens } from './usageSpend';
import type { PollerDays } from './usageSpendSummary';

export const BREAKDOWN_BY = ['model', 'backend', 'project'] as const;
export type BreakdownBy = typeof BREAKDOWN_BY[number];
/** The longest `days` window, the ledger's history (routes/usage.ts HISTORY_DAYS). */
export const MAX_BREAKDOWN_DAYS = 400;

/** One grouped ledger row of the user's: a (provider, day, model, backend, project, workstream). */
export interface BreakdownRow extends PricedTokens {
  provider: string;
  backend: string;
  date: string;
  estimated: boolean;
  projectId: string | null;
  /** The ledger's workstream; null is the project's main. */
  workstream: string | null;
}

export interface SpendCell { usd: number; unpricedTokens: number }
export interface SpendSeries extends SpendCell {
  days: Record<string, SpendCell>;
  /** With `?compare=1`: the node's figure on each of `compare`'s models, by model id, an estimate. */
  alt?: Record<string, number>;
}
export interface ModelSpend extends SpendSeries { provider: string; model: string; backend: string }
export interface BackendSpend extends SpendSeries { backend: string }
export interface AskSpend extends SpendSeries {
  threadId: string;
  /** Where the ask ran and its spend is attributed: the thread's target project and its `ask-<thread>` workstream. */
  projectId: string;
  workstream: string;
  title: string | null;
  /** The chat that sent it directly; another ask when it was sent from one. */
  parent: { projectId: string; workstream: string };
}
export interface WorkstreamSpend extends SpendSeries { workstream: string; asks: AskSpend[] }
export interface ProjectSpend extends SpendSeries { projectId: string; name: string; color: string | null; kind: string; workstreams: WorkstreamSpend[] }

export interface SpendBreakdown {
  by: BreakdownBy;
  from: string;
  to: string;
  total: SpendSeries;
  rows: ModelSpend[] | BackendSpend[] | ProjectSpend[];
  /** By project: rows with no project (or one that no longer exists); null otherwise. */
  unattributed: SpendSeries | null;
  /** Poller estimates' tokens over the window: no dollars. */
  estimatedTokens: number;
  /** With `?compare=1`: the models every node's `alt` prices on, the person's picker's, in its order. */
  compare?: CompareTarget[];
}

export interface ProjectMeta { id: string; name: string; color: string | null; kind: string }
/** An ask thread, as the breakdown nests it. */
export interface AskThread {
  id: string;
  projectId: string;
  /** Its chat's workstream name: `ask-<thread>`. */
  workstream: string;
  title: string | null;
  parentProjectId: string | null;
  parentWorkstream: string | null;
}

const ASK_PREFIX = 'ask-';
const DAY_MS = 86_400_000;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
/** Floating-point noise off a sum of many small products; a millionth of a dollar. */
const round = (v: number) => Math.round(v * 1e6) / 1e6;
const linkKey = (projectId: string, workstream: string) => `${projectId}\n${workstream}`;

/** The window: the month to date for `days` null, else the last `days` UTC days ending today. */
export function breakdownWindow(now: Date, days: number | null): { from: string; to: string } {
  const to = dayKey(now);
  if (days === null) return { from: dayKey(monthWindow(now).start), to };
  return { from: dayKey(new Date(Date.parse(`${to}T00:00:00Z`) - (days - 1) * DAY_MS)), to };
}

/** The thread id a ledger workstream names, when it is an ask's chat. */
export function askThreadId(workstream: string | null): string | null {
  return workstream && workstream.startsWith(ASK_PREFIX) && workstream.length > ASK_PREFIX.length ? workstream.slice(ASK_PREFIX.length) : null;
}

interface Acc { usd: number; unpricedTokens: number; days: Map<string, SpendCell>; alt?: number[] }
const acc = (): Acc => ({ usd: 0, unpricedTokens: 0, days: new Map() });
function add(a: Acc, date: string, usd: number, unpriced: number, alt?: readonly number[]): void {
  a.usd += usd;
  a.unpricedTokens += unpriced;
  if (alt) {
    a.alt ??= alt.map(() => 0);
    alt.forEach((v, i) => { a.alt![i] += v; });
  }
  const c = a.days.get(date) ?? { usd: 0, unpricedTokens: 0 };
  c.usd += usd;
  c.unpricedTokens += unpriced;
  a.days.set(date, c);
}
function series(a: Acc, models?: readonly CompareTarget[]): SpendSeries {
  const days: Record<string, SpendCell> = {};
  for (const d of [...a.days.keys()].sort()) { const c = a.days.get(d)!; days[d] = { usd: round(c.usd), unpricedTokens: c.unpricedTokens }; }
  const out: SpendSeries = { usd: round(a.usd), unpricedTokens: a.unpricedTokens, days };
  if (models) out.alt = Object.fromEntries(models.map((m, i) => [m.model, round(a.alt?.[i] ?? 0)]));
  return out;
}
const bySpend = <T extends SpendCell>(a: T, b: T) => b.usd - a.usd || b.unpricedTokens - a.unpricedTokens;

/**
 * The chat an ask is shown under: its parent, followed while the parent is
 * itself a known ask, to the first chat that is not one. A loop, or a chain
 * that leaves the known threads on an ask, ends at the last chat reached.
 */
function rootChat(thread: AskThread, threads: ReadonlyMap<string, AskThread>): { projectId: string; workstream: string } | null {
  if (!thread.parentProjectId || !thread.parentWorkstream) return null;
  let at = { projectId: thread.parentProjectId, workstream: thread.parentWorkstream };
  const seen = new Set([thread.id]);
  for (;;) {
    const id = askThreadId(at.workstream);
    const up = id ? threads.get(id) : undefined;
    if (!up || up.projectId !== at.projectId || seen.has(up.id) || !up.parentProjectId || !up.parentWorkstream) return at;
    seen.add(up.id);
    at = { projectId: up.parentProjectId, workstream: up.parentWorkstream };
  }
}

/** Pure: the breakdown of the user's grouped rows over `[from, to]`. */
export function buildBreakdown(
  rows: readonly BreakdownRow[],
  by: BreakdownBy,
  window: { from: string; to: string },
  projects: readonly ProjectMeta[] = [],
  asks: readonly AskThread[] = [],
  poller: PollerDays = {},
  models?: readonly CompareTarget[],
): SpendBreakdown {
  const ser = (a: Acc) => series(a, models);
  const total = acc();
  let estimatedTokens = 0;
  for (const [date, d] of Object.entries(poller)) {
    if (date >= window.from && date <= window.to) estimatedTokens += d.input + d.output + d.reasoning + d.cacheRead + d.cacheCreate;
  }
  const groups = new Map<string, { key: unknown; a: Acc }>();
  const meta = new Map(projects.map(p => [p.id, p]));
  const threads = new Map(asks.map(t => [t.id, t]));
  const unattributed = acc();
  const tree = new Map<string, { meta: ProjectMeta; a: Acc; ws: Map<string, { a: Acc; asks: Map<string, { ask: Omit<AskSpend, keyof SpendSeries>; a: Acc }> }> }>();
  const node = (projectId: string, workstream: string) => {
    let p = tree.get(projectId);
    if (!p) { p = { meta: meta.get(projectId)!, a: acc(), ws: new Map() }; tree.set(projectId, p); }
    let w = p.ws.get(workstream);
    if (!w) { w = { a: acc(), asks: new Map() }; p.ws.set(workstream, w); }
    return { p, w };
  };

  for (const r of rows) {
    if (r.date < window.from || r.date > window.to) continue;
    // Claude Code's own messages (usageSpend.ts SYNTHETIC_MODEL) cost nothing: no $0 row of them, no empty node.
    if (r.model === SYNTHETIC_MODEL) continue;
    const tokens = rowTokens(r);
    if (r.estimated) { estimatedTokens += tokens; continue; }
    const priced = priceRow(r, r.date);
    const usd = priced ?? 0;
    const unpriced = priced === null ? tokens : 0;
    // The row on each comparison model (never above its own price; nothing for an unpriced row).
    const alt = models?.map(m => (priced === null ? 0 : priceRowAs(r, m.model, r.date) ?? 0));
    add(total, r.date, usd, unpriced, alt);
    if (by !== 'project') {
      const key = by === 'model' ? { provider: r.provider, model: r.model, backend: r.backend } : { backend: r.backend };
      const k = JSON.stringify(key);
      let g = groups.get(k);
      if (!g) { g = { key, a: acc() }; groups.set(k, g); }
      add(g.a, r.date, usd, unpriced, alt);
      continue;
    }
    if (!r.projectId || !meta.has(r.projectId)) { add(unattributed, r.date, usd, unpriced, alt); continue; }
    const ws = r.workstream ?? 'main';
    const id = askThreadId(ws);
    const thread = id ? threads.get(id) : undefined;
    const root = thread && thread.projectId === r.projectId ? rootChat(thread, threads) : null;
    if (thread && root && meta.has(root.projectId) && linkKey(root.projectId, root.workstream) !== linkKey(r.projectId, ws)) {
      const { p, w } = node(root.projectId, root.workstream);
      let a = w.asks.get(thread.id);
      if (!a) {
        a = { ask: { threadId: thread.id, projectId: r.projectId, workstream: ws, title: thread.title, parent: { projectId: thread.parentProjectId!, workstream: thread.parentWorkstream! } }, a: acc() };
        w.asks.set(thread.id, a);
      }
      for (const x of [p.a, w.a, a.a]) add(x, r.date, usd, unpriced, alt);
      continue;
    }
    const { p, w } = node(r.projectId, ws);
    for (const x of [p.a, w.a]) add(x, r.date, usd, unpriced, alt);
  }

  let out: SpendBreakdown['rows'];
  if (by === 'project') {
    out = [...tree.values()].map(p => ({
      projectId: p.meta.id, name: p.meta.name, color: p.meta.color, kind: p.meta.kind, ...ser(p.a),
      workstreams: [...p.ws.entries()].map(([workstream, w]) => ({
        workstream, ...ser(w.a),
        asks: [...w.asks.values()].map(a => ({ ...a.ask, ...ser(a.a) })).sort((x, y) => bySpend(x, y) || x.threadId.localeCompare(y.threadId)),
      })).sort((x, y) => bySpend(x, y) || x.workstream.localeCompare(y.workstream)),
    })).sort((x, y) => bySpend(x, y) || x.name.localeCompare(y.name));
  } else {
    out = [...groups.values()].map(g => ({ ...(g.key as object), ...ser(g.a) }))
      .sort((x, y) => bySpend(x, y) || JSON.stringify(x).localeCompare(JSON.stringify(y))) as ModelSpend[] | BackendSpend[];
  }
  return {
    by, from: window.from, to: window.to, total: ser(total), rows: out,
    unattributed: by === 'project' ? ser(unattributed) : null,
    estimatedTokens,
    ...(models ? { compare: [...models] } : {}),
  };
}

type Raw = { provider: string; date: string; model: string; backend: string; estimated: boolean; projectId: string | null; workstream: string | null; input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number; reasoning: number };

/** The user's ledger rows over `[from, to]`, grouped for buildBreakdown: one query. */
export async function loadBreakdownRows(userId: string, from: string, to: string): Promise<BreakdownRow[]> {
  const rows = await prisma.$queryRaw<Raw[]>(Prisma.sql`
    SELECT t."provider", t."date", t."model", t."backend", t."estimated", t."projectId", t."workstream",
           SUM(t."input")::float8 AS "input", SUM(t."output")::float8 AS "output",
           SUM(t."cacheRead")::float8 AS "cacheRead", SUM(t."cacheCreate")::float8 AS "cacheCreate",
           SUM(t."cacheCreate1h")::float8 AS "cacheCreate1h", SUM(t."reasoning")::float8 AS "reasoning"
    FROM ${modelTokenSourceSql(from, to, userId)} t
    GROUP BY 1, 2, 3, 4, 5, 6, 7`);
  return rows.map(r => ({
    provider: r.provider, date: r.date, model: r.model ?? '', backend: r.backend ?? '', estimated: !!r.estimated,
    projectId: r.projectId ?? null, workstream: r.workstream ?? null,
    input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead), cacheCreate: Number(r.cacheCreate),
    cacheCreate1h: Number(r.cacheCreate1h), reasoning: Number(r.reasoning),
  }));
}

/** How far up a chain of asks sent from asks the breakdown looks for the chat that started it. */
const MAX_ASK_DEPTH = 8;

/** The ask threads the rows name, and their parent asks up the chain. */
export async function loadAskThreads(rows: readonly BreakdownRow[]): Promise<AskThread[]> {
  const found = new Map<string, AskThread>();
  let want = [...new Set(rows.map(r => askThreadId(r.workstream)).filter((id): id is string => id !== null))];
  for (let depth = 0; want.length > 0 && depth < MAX_ASK_DEPTH; depth++) {
    const got = await prisma.agentThread.findMany({
      where: { id: { in: want } },
      select: { id: true, projectId: true, title: true, parentProjectId: true, parentWorkstream: true },
    });
    for (const t of got) found.set(t.id, { ...t, workstream: `${ASK_PREFIX}${t.id}` });
    want = [...new Set(got.map(t => askThreadId(t.parentWorkstream)).filter((id): id is string => id !== null && !found.has(id)))];
  }
  return [...found.values()];
}

/** GET /api/usage/spend/breakdown's answer for the user at `now`: the ledger, plus the poller's live estimates (tokens only). */
export async function spendBreakdown(
  user: { id: string; unixUsername: string },
  now: Date,
  by: BreakdownBy,
  days: number | null,
  load = loadBreakdownRows,
  pollerOf: (unixUsername: string) => PollerDays = getPollerUsage,
  models?: readonly CompareTarget[],
): Promise<SpendBreakdown> {
  const userId = user.id;
  const window = breakdownWindow(now, days);
  const rows = await load(userId, window.from, window.to);
  const poller = pollerOf(user.unixUsername);
  if (by !== 'project') return buildBreakdown(rows, by, window, [], [], poller, models);
  const ids = [...new Set(rows.map(r => r.projectId).filter((id): id is string => id !== null))];
  const [projects, asks] = await Promise.all([
    ids.length ? prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, color: true, kind: true } }) : Promise.resolve([]),
    loadAskThreads(rows),
  ]);
  // A parent chat in a project the rows don't name still needs its name to nest under.
  const known = new Set(projects.map(p => p.id));
  const parents = [...new Set(asks.map(a => a.parentProjectId).filter((id): id is string => !!id && !known.has(id)))];
  const more = parents.length
    ? await prisma.project.findMany({ where: { id: { in: parents }, userId }, select: { id: true, name: true, color: true, kind: true } })
    : [];
  return buildBreakdown(rows, by, window, [...projects, ...more].map(p => ({ ...p, color: p.color ?? null })), asks, poller, models);
}
