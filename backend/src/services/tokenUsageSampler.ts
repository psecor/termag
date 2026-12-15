/**
 * Token-usage sampler — persists per-project daily token totals.
 *
 * Every 5 minutes per user (staggered), asks EVERY connected agent of that user
 * (the legacy per-user agent and each box agent) for `usage-scan`, normalises
 * the response (schema 1 = user-wide per provider, schema 2 = per-directory
 * buckets with path hints), resolves buckets to (project, workstream) with
 * tokenUsageResolve, and upserts ABSOLUTE day totals into token_usage_days.
 * A rescan is authoritative for the days it reports, so the upsert is
 * idempotent; days no longer reported (pruned logs) keep their last row.
 *
 * Why server-side: the old GET /api/usage did the RPC inline against the
 * legacy agent only (boxes were invisible) and 503'd whenever that agent was
 * offline. Reading from the table instead serves last-known data with a
 * staleness marker and covers every host.
 *
 * Hour rows (user spend T12): an agent whose scan says `hoursSince` also
 * reports each model's tokens per UTC hour for the last 72 hours; they go to
 * token_usage_hours (persistHours), replaced per host on every scan, so the
 * spend summary can count "today" from the viewer's own midnight.
 *
 * normalizeScanResponse / resolveRows / buildUsageResponse are pure and
 * unit-tested; the scheduler and prisma writes wrap them.
 *
 * Load on the database (2026-11-13: this sweep held the 10-connection pool for
 * seconds at a time and every query in the orchestrator waited behind it):
 *  - a host's rows go in ONE multi-row INSERT … ON CONFLICT per table
 *    (dayUpsertSql / modelUpsertSql), not one Prisma upsert round trip per row,
 *    and a row whose values didn't change isn't rewritten (`WHERE … IS DISTINCT
 *    FROM`), so a rescan of 400 unchanged days writes nothing. Its scannedAt
 *    stays put too: the page's staleness comes from lastSuccessfulRun, falling
 *    back to the newest scannedAt after a restart (newestScanAt).
 *  - at most MAX_CONCURRENT_PERSISTS host scans write at once (the agent RPCs
 *    before them still run in parallel);
 *  - each user keeps a fixed slot in the 5-minute cycle (nextDueAt), so users
 *    whose scans end together don't start together again.
 */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { getConnectedAgents, projectAgentCapabilities, sendForProject } from './agentRegistry';
import { boolVariation } from './featureFlags';
import { mayReplace, largerSet, totalTokens, UNVERSIONED_SCANNER, type GuardSet } from './tokenUsageGuard';
import { getPollerUsage } from './tmuxPoller';
import { serverSideUsageProviderIds } from '../providers/registry';
import { askResolver, automationResolver, claudeSlug, encodeClaudeDir, usageResolver, type AskCandidate, type ProjectCandidate } from './tokenUsageResolve';
import { askCloneDir, resolveProjectRoot } from './projectPaths';
import { traceSweep } from './tracing/spans';

export const LEGACY_HOST = 'legacy';
const TICK_MS = 30_000;
const PER_USER_INTERVAL_MS = 5 * 60_000;
const STAGGER_WINDOW_MS = PER_USER_INTERVAL_MS;
const RPC_TIMEOUT_MS = 60_000;      // a cold parse of a big ~/.claude can exceed the 10 s default
const HISTORY_DAYS = 400;
const STALE_AFTER_MS = 15 * 60_000;
export const RESCAN_THROTTLE_MS = 30_000;
export const MAX_CONCURRENT_PERSISTS = 3;
const UPSERT_CHUNK = 1000;          // 18 parameters a row; Postgres allows 65535 per statement

// `reasoning` stays tagged separately (only pi reports it) so it can
// be broken out later; routes/usage.ts folds it into `output` for reporting.
// `cacheCreate1h` is the 1-hour-TTL part of `cacheCreate` (a subset of it), which a
// usage-scan-v2 agent reports for Claude; absent is 0, all 5-minute. Optional, so the
// readers that build days of their own (routes/usage.ts) keep their shape.
export interface UsageDay { input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h?: number; reasoning: number; calls: number }
export const emptyDay = (): UsageDay => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 0 });
export function addDay(t: UsageDay, d: UsageDay): void {
  t.input += d.input; t.output += d.output; t.cacheRead += d.cacheRead; t.cacheCreate += d.cacheCreate; t.reasoning += d.reasoning; t.calls += d.calls;
  if (d.cacheCreate1h) t.cacheCreate1h = (t.cacheCreate1h ?? 0) + d.cacheCreate1h;
}
const oneHourOf = (d: UsageDay): number => d.cacheCreate1h ?? 0;

export interface RowInput {
  provider: string;
  date: string;
  sourceKey: string;
  cwdHint: string | null;
  dir: string | null;
  /** A Codex automation's chat key (`<projectId>--<workstreamId>`), as the scanner reports it on the bucket (T15c). */
  chatKey?: string | null;
  agentSchema: 1 | 2;
  day: UsageDay;
  /** The day's file-set hash a usage-scan-v2 agent reports for a Claude bucket (fileSets); the T14 guard's proof. */
  filesHash?: string | null;
  /** How many session files that hash covers. */
  filesCount?: number | null;
}

/** One bucket's day split further by the model its log names (token_usage_model_days). */
export interface ModelRowInput extends RowInput { model: string; backend: string }

/** One model's tokens in one UTC hour (token_usage_hours); `date` is the hour's UTC day. */
export interface HourRowInput extends ModelRowInput { hour: string }

export interface NormalizedScan {
  schema: 1 | 2;
  /** The agent's SCANNER_VERSION (agent/usage-scanner.js); an agent that names none is UNVERSIONED_SCANNER. */
  scannerVersion: number;
  scannedAt: string | null;
  rows: RowInput[];
  /** Empty for an agent from before the model split (and for vibe, whose logs name none). */
  modelRows: ModelRowInput[];
  /** The first UTC hour (`YYYY-MM-DDTHH`) the scan reports hours from; null: the agent reports none (before T12). */
  hoursSince: string | null;
  /** Per model per UTC hour, from hoursSince on. */
  hourRows: HourRowInput[];
  /** Claude dirs the agent reported read errors for — leave their existing rows alone. */
  skippedDirs: Set<string>;
}

function toDay(v: unknown): UsageDay {
  const d = (v && typeof v === 'object' ? v : {}) as Partial<UsageDay>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const day: UsageDay = { input: n(d.input), output: n(d.output), cacheRead: n(d.cacheRead), cacheCreate: n(d.cacheCreate), reasoning: n(d.reasoning), calls: n(d.calls) };
  // Never more than the writes it is part of, never negative.
  const hour = Math.min(Math.max(0, n(d.cacheCreate1h)), day.cacheCreate);
  if (hour > 0) day.cacheCreate1h = hour;
  return day;
}
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isHour = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(s) && Number(s.slice(11)) < 24 && !Number.isNaN(Date.parse(`${s}:00:00Z`));
/** A scanner hour key's instant, `YYYY-MM-DDTHH` → its start in UTC. */
export const hourStart = (hour: string): Date => new Date(`${hour}:00:00.000Z`);

/** Pure: agent response (either schema) → row inputs. */
export function normalizeScanResponse(raw: unknown): NormalizedScan {
  const r = (raw ?? {}) as Record<string, any>;
  const skippedDirs = new Set<string>();
  const rows: RowInput[] = [];
  const modelRows: ModelRowInput[] = [];
  const hourRows: HourRowInput[] = [];
  const v2 = r.schema === 2 && r.sources && typeof r.sources === 'object';
  const hoursSince = v2 && typeof r.hoursSince === 'string' && isHour(r.hoursSince) ? r.hoursSince as string : null;
  if (v2) {
    for (const [provider, src] of Object.entries(r.sources as Record<string, any>)) {
      if (!src || !Array.isArray(src.buckets)) continue;
      for (const e of Array.isArray(src.errors) ? src.errors : []) if (e && typeof e.dir === 'string') skippedDirs.add(e.dir);
      for (const b of src.buckets) {
        if (!b || typeof b.days !== 'object') continue;
        const dir = typeof b.dir === 'string' ? b.dir : null;
        if (dir && skippedDirs.has(dir)) continue;
        const cwdHint = typeof b.cwdHint === 'string' && b.cwdHint ? b.cwdHint : null;
        const sourceKey = dir ?? cwdHint ?? '';
        const chatKey = typeof b.chatKey === 'string' && b.chatKey ? b.chatKey : null;
        const fileSets = b.fileSets && typeof b.fileSets === 'object' ? b.fileSets as Record<string, any> : {};
        for (const [date, d] of Object.entries(b.days)) {
          if (!isDate(date)) continue;
          const set = fileSets[date];
          const filesHash = typeof set?.hash === 'string' && set.hash ? set.hash as string : null;
          const filesCount = filesHash && Number.isInteger(set.count) && set.count >= 0 ? set.count as number : null;
          rows.push({ provider, date, sourceKey, cwdHint, dir, chatKey, agentSchema: 2, day: toDay(d), filesHash, filesCount });
        }
        for (const m of Array.isArray(b.models) ? b.models : []) {
          if (!m || typeof m.model !== 'string' || !m.days || typeof m.days !== 'object') continue;
          const backend = typeof m.backend === 'string' ? m.backend : '';
          for (const [date, d] of Object.entries(m.days)) {
            if (!isDate(date)) continue;
            modelRows.push({ provider, date, sourceKey, cwdHint, dir, chatKey, agentSchema: 2, model: m.model, backend, day: toDay(d) });
          }
          if (!hoursSince || !m.hours || typeof m.hours !== 'object') continue;
          for (const [hour, d] of Object.entries(m.hours)) {
            if (!isHour(hour) || hour < hoursSince) continue;
            hourRows.push({ provider, date: hour.slice(0, 10), hour, sourceKey, cwdHint, dir, agentSchema: 2, model: m.model, backend, day: toDay(d) });
          }
        }
      }
    }
    const scannerVersion = Number.isInteger(r.scannerVersion) && r.scannerVersion > 0 ? r.scannerVersion as number : UNVERSIONED_SCANNER;
    return { schema: 2, scannerVersion, scannedAt: typeof r.scannedAt === 'string' ? r.scannedAt : null, rows, modelRows, hoursSince, hourRows, skippedDirs };
  }
  // Schema 1: per provider per day, no attribution possible.
  const providers: Record<string, any> = r.providers && typeof r.providers === 'object'
    ? r.providers : (r.days ? { unknown: r.days } : {});
  for (const [provider, days] of Object.entries(providers)) {
    if (!days || typeof days !== 'object') continue;
    for (const [date, d] of Object.entries(days as Record<string, unknown>)) {
      if (!isDate(date)) continue;
      rows.push({ provider, date, sourceKey: '', cwdHint: null, dir: null, agentSchema: 1, day: toDay(d) });
    }
  }
  return { schema: 1, scannerVersion: UNVERSIONED_SCANNER, scannedAt: null, rows, modelRows: [], hoursSince: null, hourRows: [], skippedDirs };
}

export type Resolved<T extends RowInput> = T & { projectId: string | null; workstream: string | null };
export type ResolvedRow = Resolved<RowInput>;

/**
 * Pure: attach (projectId, workstream) to each row. `asks` (T3, under
 * usage-ledger-writes-enabled) are the scanned box's ask threads: a source in
 * one's clone resolves to its `ask-<thread>` workstream before the projects
 * are tried, since a clone is under none of them.
 */
export function resolveRows<T extends RowInput>(rows: T[], username: string, projects: ProjectCandidate[], instanceId?: string | null, asks: readonly AskCandidate[] = []): Array<Resolved<T>> {
  const resolve = sourceResolver(username, projects, asks);
  return rows.map(row => {
    const r = row.agentSchema === 2 ? resolve({ cwdHint: row.cwdHint, dir: row.dir, chatKey: row.chatKey, instanceId }) : null;
    return { ...row, projectId: r?.projectId ?? null, workstream: r?.workstream ?? null };
  });
}

/**
 * The automation rule (T15c: a Codex automation's chat key, exact), the ask rule, then the project rules
 * (tokenUsageResolve). An automation's workspace is under no project or clone, so the order only saves lookups.
 * Not flag-gated itself: only the flagged scan (codexChats) reads automation homes, so only its rows name one.
 */
function sourceResolver(username: string, projects: readonly ProjectCandidate[], asks: readonly AskCandidate[]): ReturnType<typeof usageResolver> {
  const byProject = usageResolver(username, projects);
  const byAutomation = automationResolver(projects);
  if (asks.length === 0) return hint => byAutomation(hint) ?? byProject(hint);
  const byAsk = askResolver(asks);
  return hint => byAutomation(hint) ?? byAsk(hint) ?? byProject(hint);
}

// ── Response building (shared by the route and tests) ─────────────────────

export interface UsageRowAgg {
  projectId: string | null;
  workstream: string | null;
  provider: string;
  date: string;
  estimated: boolean;
  day: UsageDay;
}
export interface ProjectMeta { id: string; name: string; color: string | null; kind: string }
export interface HostStatus {
  hostKey: string;
  instanceId: string | null;
  name: string;
  connected: boolean;
  lastScanAt: string | null;
  schema: 1 | 2 | null;
  error?: string;
}
export interface UsageResponseV2 {
  days: Record<string, UsageDay>;
  providers: Record<string, Record<string, UsageDay>>;
  projects: Array<{ projectId: string; name: string; color: string | null; kind: string; workstream: string; days: Record<string, UsageDay> }>;
  unattributed: Record<string, UsageDay>;
  hosts: HostStatus[];
  staleSince: string | null;
  generatedAt: string;
}

/**
 * Pure: aggregated rows + live poller estimates → the API payload.
 * Invariant: sum(projects) + unattributed == days − (estimated provider rows).
 */
export function buildUsageResponse(
  rows: UsageRowAgg[],
  projects: ProjectMeta[],
  poller: { providerIds: string[]; days: Record<string, UsageDay> },
  hosts: HostStatus[],
  newestScanAt: Date | null,
  now: number,
): UsageResponseV2 {
  const meta = new Map(projects.map(p => [p.id, p]));
  const days: Record<string, UsageDay> = {};
  const providers: Record<string, Record<string, UsageDay>> = {};
  const unattributed: Record<string, UsageDay> = {};
  const perProject = new Map<string, UsageResponseV2['projects'][number]>();
  const bump = (m: Record<string, UsageDay>, date: string, d: UsageDay) => { if (!m[date]) m[date] = emptyDay(); addDay(m[date], d); };

  for (const r of rows) {
    bump(days, r.date, r.day);
    if (!providers[r.provider]) providers[r.provider] = {};
    bump(providers[r.provider], r.date, r.day);
    if (r.estimated) continue; // estimates are provider-level only
    const pm = r.projectId ? meta.get(r.projectId) : undefined;
    if (!pm) { bump(unattributed, r.date, r.day); continue; }
    const ws = r.workstream ?? 'main';
    const key = `${pm.id} ${ws}`;
    let entry = perProject.get(key);
    if (!entry) { entry = { projectId: pm.id, name: pm.name, color: pm.color, kind: pm.kind, workstream: ws, days: {} }; perProject.set(key, entry); }
    bump(entry.days, r.date, r.day);
  }
  // Live poller estimates (not persisted): provider-level only, like before.
  if (Object.keys(poller.days).length) {
    for (const pid of poller.providerIds) {
      if (!providers[pid]) providers[pid] = {};
      for (const [date, d] of Object.entries(poller.days)) { bump(providers[pid], date, d); bump(days, date, d); }
    }
  }
  const stale = newestScanAt && now - newestScanAt.getTime() > STALE_AFTER_MS ? newestScanAt.toISOString() : null;
  return {
    days, providers,
    projects: [...perProject.values()].sort((a, b) => a.name.localeCompare(b.name) || a.workstream.localeCompare(b.workstream)),
    unattributed, hosts, staleSince: stale, generatedAt: new Date(now).toISOString(),
  };
}

// ── Scheduler + persistence ────────────────────────────────────────────────

interface HostRun { userId: string; instanceId: string | null; lastAttemptAt: number; lastScanAt: number | null; lastError: string | null; schema: 1 | 2 | null; durationMs: number; rows: number }
const hostRuns = new Map<string, HostRun>();          // hostKey → status (in-memory; cleared on restart)
const due = new Map<string, number>();                 // userId → next run epoch
const inFlight = new Map<string, Promise<void>>();     // userId → running scan
/** userId → a running usage-source move (a rename); a scan that starts meanwhile waits for it. */
const moving = new Map<string, Promise<unknown>>();
const lastSuccess = new Map<string, number>();         // userId → epoch of last run with ≥1 host ok
/**
 * `${userId}\n${hostKey}` → epoch of that host's last successful scan for that user. Its own map, not hostRuns', which
 * is keyed by host alone: every per-user agent shares the `legacy` key there (Devin, Bugbot on #2682).
 */
const userHostScans = new Map<string, number>();
const userHostKey = (userId: string, hostKey: string) => `${userId}\n${hostKey}`;
let tickTimer: NodeJS.Timeout | null = null;

const hostKeyOf = (instanceId: string | null) => instanceId ?? LEGACY_HOST;
function hashStagger(userId: string): number {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return h % STAGGER_WINDOW_MS;
}
/**
 * Pure: the user's next scan, on its own fixed slot of the cycle: the first
 * time after `now` that sits `hashStagger(userId)` into a 5-minute period.
 * Anchored to the clock, not to when the last scan ended, so scans that
 * finished together (all waiting on the same database) still start apart.
 */
export function nextDueAt(userId: string, now: number, interval = PER_USER_INTERVAL_MS): number {
  const phase = hashStagger(userId) % interval;
  return phase + (Math.floor((now - phase) / interval) + 1) * interval;
}

/** Pure: a limiter that runs at most `max` of the functions it is given at once, the rest in arrival order. */
export function createLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  // A finishing call hands its slot straight to the next waiter and leaves
  // `active` alone. Decrementing first would free the slot for a caller that
  // arrives before the woken waiter resumes (resolving a promise does not run
  // its continuation synchronously), admitting both and exceeding `max`.
  const release = () => {
    const next = queue.shift();
    if (next) next(); else active--;
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    // A waiter's slot was reserved by the release that woke it, so only a
    // caller that claimed a genuinely free slot increments.
    if (active >= max) await new Promise<void>(resolve => queue.push(resolve));
    else active++;
    try { return await fn(); } finally { release(); }
  };
}

/** The database writes of host scans: MAX_CONCURRENT_PERSISTS at a time, whatever the number of users due. */
const persistSlot = createLimiter(MAX_CONCURRENT_PERSISTS);

function sinceDate(): string {
  return new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);
}

async function loadProjects(userId: string): Promise<ProjectCandidate[]> {
  const ps = await prisma.project.findMany({ where: { userId }, select: { id: true, name: true, dir: true, instanceId: true, instance: { select: { hostHome: true } }, workstreams: { select: { id: true, name: true } } } });
  return ps.map(p => ({
    id: p.id, name: p.name, dir: p.dir, instanceId: p.instanceId, home: p.instance?.hostHome ?? null, workstreams: p.workstreams.map(w => w.name),
    workstreamIds: Object.fromEntries(p.workstreams.map(w => [w.id, w.name])),
  }));
}

/**
 * Write one host's scan: its day rows and their model split. Exported for the
 * integration test. `guarded` (usage-ledger-writes-enabled) takes the T14 path,
 * persistHostGuarded; off, the writes are main's, unchanged.
 */
export async function persistHost(userId: string, hostKey: string, norm: NormalizedScan, resolved: ResolvedRow[], resolvedModels: Array<Resolved<ModelRowInput>>, scannedAt: Date, opts: { guarded?: boolean } = {}): Promise<void> {
  if (opts.guarded) { await persistHostGuarded(userId, hostKey, norm, resolved, resolvedModels, scannedAt); return; }
  const dates = [...new Set(resolved.map(r => r.date))];
  if (dates.length === 0) return;
  // Schema-flip guard: a host that changed shape would otherwise double count
  // (schema-1 rows have sourceKey '', schema-2 rows never do).
  const otherSchema = { userId, hostKey, date: { in: dates }, sourceKey: norm.schema === 2 ? '' : { not: '' } };
  const flipped = await prisma.tokenUsageDay.deleteMany({ where: { ...otherSchema, estimated: false } });
  // Model rows go with their day rows: modelTokenSourceSql takes a bucket's model
  // rows as its whole split, so a model row without its day row would count twice.
  await prisma.tokenUsageModelDay.deleteMany({ where: otherSchema });
  if (flipped.count) console.warn(`[TOKEN-USAGE] ${hostKey}: removed ${flipped.count} rows of the other schema for ${dates.length} dates`);

  for (const chunk of chunks(lastByKey(resolved, dayKey), UPSERT_CHUNK)) await prisma.$executeRaw(dayUpsertSql(userId, hostKey, chunk, scannedAt, undefined, norm.scannerVersion));

  // A rescan is authoritative for the model split of every bucket-day it reports:
  // delete the model rows it no longer names (a corrected or truncated log, an agent
  // without models[]). Buckets it skipped (read errors) keep theirs, as their day rows do.
  const reported = new Set(resolved.map(dayKey));
  const named = new Set(resolvedModels.map(modelKey));
  const existing = await prisma.tokenUsageModelDay.findMany({
    where: { userId, hostKey, date: { in: dates } },
    select: { id: true, provider: true, date: true, sourceKey: true, backend: true, model: true },
  });
  const stale = existing.filter(r => reported.has(dayKey(r)) && !named.has(modelKey(r))).map(r => r.id);
  for (let i = 0; i < stale.length; i += 500) await prisma.tokenUsageModelDay.deleteMany({ where: { id: { in: stale.slice(i, i + 500) } } });

  for (const chunk of chunks(lastByKey(resolvedModels, modelKey), UPSERT_CHUNK)) await prisma.$executeRaw(modelUpsertSql(userId, hostKey, chunk, scannedAt, undefined, norm.scannerVersion));
}

/**
 * Write one host's hour rows (T12). The scan is authoritative for every hour
 * from its `hoursSince` on: the rows it reports are upserted (an unchanged one
 * is not rewritten) and the host's other rows from then on are deleted, but a
 * Claude directory the agent couldn't read keeps its rows, as its day rows
 * are kept. Rows before `hoursSince` have left the window and go. An agent
 * that reports no hours (before T12, or schema 1) leaves the host none, so a
 * downgraded box falls back to its day rows rather than to hours that stopped.
 * Unflagged: nothing but the spend summary's today reads these rows, and a
 * wrong hour can only move tokens between days of the last three, never add
 * any. One transaction, so a failed write leaves the last scan's rows as they
 * were, never its rows beside this one's. It touches this host's rows only:
 * the person's other boxes write theirs in parallel, and a box's own
 * `hoursSince` (the agent's word) must not reach another box's rows. Rows of
 * a box never scanned again (terminated) go in expireHours. Answers how many
 * rows were written and deleted. Exported for the tests.
 */
export async function persistHours(userId: string, hostKey: string, norm: NormalizedScan, resolved: ReadonlyArray<Resolved<HourRowInput>>, scannedAt: Date): Promise<{ written: number; deleted: number }> {
  if (!norm.hoursSince) {
    const gone = await prisma.tokenUsageHour.deleteMany({ where: { userId, hostKey } });
    return { written: 0, deleted: gone.count };
  }
  const since = hourStart(norm.hoursSince);
  const rows = lastByKey(resolved, hourKey);
  return prisma.$transaction(async (tx) => {
    for (const chunk of chunks(rows, UPSERT_CHUNK)) await tx.$executeRaw(hourUpsertSql(userId, hostKey, chunk, scannedAt));
    const named = new Set(rows.map(hourKey));
    const existing = await tx.tokenUsageHour.findMany({
      where: { userId, hostKey },
      select: { id: true, provider: true, hour: true, sourceKey: true, backend: true, model: true },
    });
    const stale = existing.filter(r => r.hour < since
      || (!named.has(hourKey({ ...r, hour: r.hour.toISOString().slice(0, 13) })) && !(r.provider === 'claude' && norm.skippedDirs.has(r.sourceKey))))
      .map(r => r.id);
    for (let i = 0; i < stale.length; i += 500) await tx.tokenUsageHour.deleteMany({ where: { id: { in: stale.slice(i, i + 500) } } });
    return { written: rows.length, deleted: stale.length };
  }, { timeout: 60_000, maxWait: 30_000 });
}

/** How long hour rows are kept (agent/usage-scanner.js HOUR_WINDOW_HOURS); the spend summary's today never reads older. */
const HOUR_RETENTION_MS = 72 * 3_600_000;

/**
 * Deletes the person's hour rows older than the retention window, on every
 * host, by the server's clock (never an agent's): a terminated box is never
 * scanned again, so persistHours never expires its rows. Run once per user
 * scan, after the hosts' own writes, outside their transactions. An offline
 * box's rows inside the window stay. Exported for the tests.
 */
export async function expireHours(userId: string, now: Date): Promise<number> {
  const gone = await prisma.tokenUsageHour.deleteMany({ where: { userId, hour: { lt: new Date(now.getTime() - HOUR_RETENTION_MS) } } });
  return gone.count;
}

// ── T14: never lower what pricing reads (services/tokenUsageGuard.ts) ──────

const ROW_SELECT = { id: true, provider: true, date: true, sourceKey: true, input: true, output: true, cacheRead: true, cacheCreate: true, cacheCreate1h: true, reasoning: true, scannerVersion: true } as const;
const DAY_SELECT = { ...ROW_SELECT, agentSchema: true, filesHash: true, filesCount: true } as const;
const MODEL_SELECT = { ...ROW_SELECT, backend: true, model: true } as const;
type StoredRow = { id: string; provider: string; date: string; sourceKey: string; input: bigint; output: bigint; cacheRead: bigint; cacheCreate: bigint; cacheCreate1h: bigint; reasoning: bigint; scannerVersion: number };
type StoredDay = StoredRow & { agentSchema: number; filesHash: string | null; filesCount: number | null };
type StoredModel = StoredRow & { backend: string; model: string };
type Tokenish = { input: bigint | number; output: bigint | number; cacheRead: bigint | number; cacheCreate: bigint | number; cacheCreate1h?: bigint | number; reasoning: bigint | number };
const tokensOf = (r: Tokenish) =>
  ({ input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead), cacheCreate: Number(r.cacheCreate), cacheCreate1h: Number(r.cacheCreate1h ?? 0), reasoning: Number(r.reasoning) });
/**
 * A stored bucket-day as the guard sees it: its tokens, the scanner version that
 * wrote it (rows from before T2 are backfilled to 1) and the day row's file set.
 */
function storedSet(day: StoredDay | undefined, models: readonly StoredModel[]): GuardSet {
  return {
    day: day ? tokensOf(day) : null,
    models: models.map(m => ({ model: m.model, backend: m.backend, day: tokensOf(m) })),
    scannerVersion: day?.scannerVersion ?? models[0]?.scannerVersion ?? UNVERSIONED_SCANNER,
    filesHash: day?.filesHash ?? null,
    filesCount: day?.filesCount ?? null,
  };
}
function groupBy<T>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) { const k = key(r); const list = out.get(k); if (list) list.push(r); else out.set(k, [r]); }
  return out;
}
const providerDate = (r: { provider: string; date: string }) => `${r.provider}\n${r.date}`;
// A day row's schema is its agentSchema column, not its sourceKey: a schema-2
// Codex, pi or vibe bucket with no cwd has sourceKey '' too. Model rows come
// only from schema-2 scans (schema 1 has no model split).
const MODEL_ROW_SCHEMA = 2;

/** What a guarded write decided, for its log line and the tests. */
export interface GuardedWriteResult { written: number; kept: number; flipKept: number; flipReplaced: number }

/**
 * persistHost under usage-ledger-writes-enabled (tech spec fix 4). In one
 * transaction:
 *  - Schema flip: per (provider, date) exactly one schema survives. The new
 *    schema's rows win when they carry at least as many tokens; otherwise
 *    they are not written and the old rows stay.
 *  - Per bucket-day: the day row and its whole model set are replaced
 *    together only when mayReplace allows it; otherwise both stay as stored.
 */
export async function persistHostGuarded(userId: string, hostKey: string, norm: NormalizedScan, resolved: ResolvedRow[], resolvedModels: Array<Resolved<ModelRowInput>>, scannedAt: Date): Promise<GuardedWriteResult> {
  const result: GuardedWriteResult = { written: 0, kept: 0, flipKept: 0, flipReplaced: 0 };
  const dates = [...new Set(resolved.map(r => r.date))];
  if (dates.length === 0) return result;
  const days = lastByKey(resolved, dayKey);
  const models = lastByKey(resolvedModels, modelKey);
  await prisma.$transaction(async (tx) => {
    const where = { userId, hostKey, date: { in: dates } };
    const storedDays: StoredDay[] = await tx.tokenUsageDay.findMany({ where: { ...where, estimated: false }, select: DAY_SELECT });
    const storedModels: StoredModel[] = await tx.tokenUsageModelDay.findMany({ where, select: MODEL_SELECT });

    // Schema flip, per (provider, date).
    const blocked = new Set<string>(); // providerDate keys whose new rows are not written
    const dropIds = { days: [] as string[], models: [] as string[] };
    const otherDays = groupBy(storedDays.filter(r => r.agentSchema !== norm.schema), providerDate);
    const otherModels = groupBy(norm.schema === MODEL_ROW_SCHEMA ? [] : storedModels, providerDate);
    const newByPd = groupBy(days, providerDate);
    for (const [pd, olds] of otherDays) {
      const incoming = newByPd.get(pd);
      if (!incoming) continue;
      const was = olds.reduce((a, r) => a + totalTokens(tokensOf(r)), 0);
      const now = incoming.reduce((a, r) => a + totalTokens(tokensOf(r.day)), 0);
      if (now >= was) {
        dropIds.days.push(...olds.map(r => r.id));
        dropIds.models.push(...(otherModels.get(pd) ?? []).map(r => r.id));
        result.flipReplaced++;
      } else {
        blocked.add(pd);
        result.flipKept++;
      }
    }

    // Per bucket-day, against the same schema's stored rows.
    const sameDays = new Map(storedDays.filter(r => r.agentSchema === norm.schema).map(r => [dayKey(r), r]));
    const sameModels = groupBy(norm.schema === MODEL_ROW_SCHEMA ? storedModels : [], dayKey);
    const newModels = groupBy(models, dayKey);
    const writeDays: ResolvedRow[] = [];
    const writeModels: Array<Resolved<ModelRowInput>> = [];
    for (const row of days) {
      if (blocked.has(providerDate(row))) continue;
      const k = dayKey(row);
      const mine = newModels.get(k) ?? [];
      const next: GuardSet = { day: tokensOf(row.day), models: mine.map(m => ({ model: m.model, backend: m.backend, day: tokensOf(m.day) })), scannerVersion: norm.scannerVersion, filesHash: row.filesHash ?? null, filesCount: row.filesCount ?? null };
      const stored = sameModels.get(k) ?? [];
      const decision = mayReplace(row.provider, storedSet(sameDays.get(k), stored), next, row.date);
      if (!decision.replace) { result.kept++; continue; }
      result.written++;
      writeDays.push(row);
      writeModels.push(...mine);
      // The set is replaced whole: the stored model rows it no longer names go.
      const named = new Set(mine.map(modelKey));
      dropIds.models.push(...stored.filter(r => !named.has(modelKey(r))).map(r => r.id));
    }

    for (let i = 0; i < dropIds.days.length; i += 500) await tx.tokenUsageDay.deleteMany({ where: { id: { in: dropIds.days.slice(i, i + 500) } } });
    for (let i = 0; i < dropIds.models.length; i += 500) await tx.tokenUsageModelDay.deleteMany({ where: { id: { in: dropIds.models.slice(i, i + 500) } } });
    for (const chunk of chunks(writeDays, UPSERT_CHUNK)) await tx.$executeRaw(dayUpsertSql(userId, hostKey, chunk, scannedAt, undefined, norm.scannerVersion));
    for (const chunk of chunks(writeModels, UPSERT_CHUNK)) await tx.$executeRaw(modelUpsertSql(userId, hostKey, chunk, scannedAt, undefined, norm.scannerVersion));
  }, { timeout: 60_000, maxWait: 30_000 });
  if (result.kept || result.flipKept) {
    console.log(`[TOKEN-USAGE] ${hostKey}: kept ${result.kept} stored bucket-days a scan would have lowered${result.flipKept ? `, and ${result.flipKept} dates of the other schema` : ''}`);
  }
  return result;
}

const LEDGER_WRITES_FLAG = 'usage-ledger-writes-enabled';
const LD_USER_SELECT = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;
/** The capability of an agent that folds subagent logs in on `subagents: true` (agent/usage-scanner.js). */
export const USAGE_SCAN_V2 = 'usage-scan-v2';

/**
 * usage-ledger-writes-enabled for the box owner, read per scan (feature-flags
 * rule 10): on, the sampler asks usage-scan-v2 agents for subagent logs and
 * writes through the T14 guard. A failed read is the fallback, off.
 */
export async function ledgerWritesEnabled(userId: string): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT });
    return user ? await boolVariation(LEDGER_WRITES_FLAG, user, false) : false;
  } catch {
    return false;
  }
}

/** The capability of an agent that reads each Codex chat's own CODEX_HOME on `codexChats: true` (T15). */
export const USAGE_SCAN_CODEX_CHATS = 'usage-scan-codex-chats';

/**
 * Pure: the usage-scan request for one host. `subagents` and `codexChats` each
 * only for an agent that says it can, under the flag; both only add tokens, so
 * the guard writes them, and turning the flag off again lowers nothing.
 */
export function scanRequest(since: string, ledgerWrites: boolean, capabilities: readonly string[]): Record<string, unknown> {
  return {
    schema: 2, since,
    ...(ledgerWrites && capabilities.includes(USAGE_SCAN_V2) ? { subagents: true } : {}),
    ...(ledgerWrites && capabilities.includes(USAGE_SCAN_CODEX_CHATS) ? { codexChats: true } : {}),
  };
}

const dayKey = (r: { provider: string; date: string; sourceKey: string }) => `${r.provider}\n${r.date}\n${r.sourceKey}`;
const modelKey = (r: { provider: string; date: string; sourceKey: string; backend: string; model: string }) => `${dayKey(r)}\n${r.backend}\n${r.model}`;
const hourKey = (r: { provider: string; hour: string; sourceKey: string; backend: string; model: string }) => `${r.provider}\n${r.hour}\n${r.sourceKey}\n${r.backend}\n${r.model}`;

/**
 * Pure: one row per key, the last one reported, as the per-row upserts used to
 * leave it. One INSERT … ON CONFLICT can't touch the same row twice.
 */
export function lastByKey<T>(rows: readonly T[], key: (r: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const r of rows) { const k = key(r); byKey.delete(k); byKey.set(k, r); }
  return [...byKey.values()];
}

function chunks<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

// Timestamps as Prisma stores them: UTC wall time in a `timestamp(3)` column,
// whatever the session's TimeZone.
const utc = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
const NOW_UTC = Prisma.sql`(now() AT TIME ZONE 'UTC')`;

/**
 * Pure: the day rows' upsert. `id` and `updatedAt` are Prisma-side defaults
 * (`cuid()`, `@updatedAt`), so the statement supplies both. Rows already there
 * with the same values are left alone: no new tuple, no WAL, scannedAt kept.
 */
export function dayUpsertSql(userId: string, hostKey: string, rows: readonly ResolvedRow[], scannedAt: Date, newId: () => string = randomUUID, scannerVersion: number = UNVERSIONED_SCANNER): Prisma.Sql {
  const values = rows.map(r => Prisma.sql`(${newId()}, ${userId}, ${hostKey}, ${r.provider}, ${r.date}, ${r.sourceKey}, ${r.cwdHint}, ${r.projectId}, ${r.workstream},
    ${BigInt(r.day.input)}, ${BigInt(r.day.output)}, ${BigInt(r.day.cacheRead)}, ${BigInt(r.day.cacheCreate)}, ${BigInt(oneHourOf(r.day))}, ${BigInt(r.day.reasoning)},
    ${r.day.calls}::int, ${r.agentSchema}::int, ${scannerVersion}::int, ${r.filesHash ?? null}, ${r.filesCount ?? null}::int, ${utc(scannedAt)}, ${NOW_UTC})`);
  return Prisma.sql`
    INSERT INTO "token_usage_days" AS t ("id", "userId", "hostKey", "provider", "date", "sourceKey", "cwdHint", "projectId", "workstream",
      "input", "output", "cacheRead", "cacheCreate", "cacheCreate1h", "reasoning", "calls", "agentSchema", "scannerVersion", "filesHash", "filesCount", "scannedAt", "updatedAt")
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("userId", "hostKey", "provider", "date", "sourceKey") DO UPDATE SET
      "cwdHint" = EXCLUDED."cwdHint", "projectId" = EXCLUDED."projectId", "workstream" = EXCLUDED."workstream",
      "input" = EXCLUDED."input", "output" = EXCLUDED."output", "cacheRead" = EXCLUDED."cacheRead", "cacheCreate" = EXCLUDED."cacheCreate",
      "cacheCreate1h" = EXCLUDED."cacheCreate1h", "reasoning" = EXCLUDED."reasoning", "calls" = EXCLUDED."calls", "agentSchema" = EXCLUDED."agentSchema",
      "scannerVersion" = EXCLUDED."scannerVersion", "filesHash" = EXCLUDED."filesHash", "filesCount" = EXCLUDED."filesCount",
      "scannedAt" = EXCLUDED."scannedAt", "updatedAt" = EXCLUDED."updatedAt"
    WHERE (t."cwdHint", t."projectId", t."workstream", t."input", t."output", t."cacheRead", t."cacheCreate", t."cacheCreate1h", t."reasoning", t."calls", t."agentSchema",
        t."scannerVersion", t."filesHash", t."filesCount")
      IS DISTINCT FROM (EXCLUDED."cwdHint", EXCLUDED."projectId", EXCLUDED."workstream", EXCLUDED."input", EXCLUDED."output",
        EXCLUDED."cacheRead", EXCLUDED."cacheCreate", EXCLUDED."cacheCreate1h", EXCLUDED."reasoning", EXCLUDED."calls", EXCLUDED."agentSchema",
        EXCLUDED."scannerVersion", EXCLUDED."filesHash", EXCLUDED."filesCount")`;
}

/** Pure: the model rows' upsert, the same way. */
export function modelUpsertSql(userId: string, hostKey: string, rows: ReadonlyArray<Resolved<ModelRowInput>>, scannedAt: Date, newId: () => string = randomUUID, scannerVersion: number = UNVERSIONED_SCANNER): Prisma.Sql {
  const values = rows.map(r => Prisma.sql`(${newId()}, ${userId}, ${hostKey}, ${r.provider}, ${r.date}, ${r.sourceKey}, ${r.backend}, ${r.model}, ${r.projectId}, ${r.workstream},
    ${BigInt(r.day.input)}, ${BigInt(r.day.output)}, ${BigInt(r.day.cacheRead)}, ${BigInt(r.day.cacheCreate)}, ${BigInt(oneHourOf(r.day))}, ${BigInt(r.day.reasoning)},
    ${r.day.calls}::int, ${scannerVersion}::int, ${utc(scannedAt)}, ${NOW_UTC})`);
  return Prisma.sql`
    INSERT INTO "token_usage_model_days" AS t ("id", "userId", "hostKey", "provider", "date", "sourceKey", "backend", "model", "projectId", "workstream",
      "input", "output", "cacheRead", "cacheCreate", "cacheCreate1h", "reasoning", "calls", "scannerVersion", "scannedAt", "updatedAt")
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("userId", "hostKey", "provider", "date", "sourceKey", "backend", "model") DO UPDATE SET
      "projectId" = EXCLUDED."projectId", "workstream" = EXCLUDED."workstream",
      "input" = EXCLUDED."input", "output" = EXCLUDED."output", "cacheRead" = EXCLUDED."cacheRead", "cacheCreate" = EXCLUDED."cacheCreate",
      "cacheCreate1h" = EXCLUDED."cacheCreate1h", "reasoning" = EXCLUDED."reasoning", "calls" = EXCLUDED."calls", "scannerVersion" = EXCLUDED."scannerVersion",
      "scannedAt" = EXCLUDED."scannedAt", "updatedAt" = EXCLUDED."updatedAt"
    WHERE (t."projectId", t."workstream", t."input", t."output", t."cacheRead", t."cacheCreate", t."cacheCreate1h", t."reasoning", t."calls", t."scannerVersion")
      IS DISTINCT FROM (EXCLUDED."projectId", EXCLUDED."workstream", EXCLUDED."input", EXCLUDED."output",
        EXCLUDED."cacheRead", EXCLUDED."cacheCreate", EXCLUDED."cacheCreate1h", EXCLUDED."reasoning", EXCLUDED."calls", EXCLUDED."scannerVersion")`;
}

/** Pure: the hour rows' upsert, the same way (token_usage_hours, T12). */
export function hourUpsertSql(userId: string, hostKey: string, rows: ReadonlyArray<Resolved<HourRowInput>>, scannedAt: Date, newId: () => string = randomUUID): Prisma.Sql {
  const values = rows.map(r => Prisma.sql`(${newId()}, ${userId}, ${hostKey}, ${r.provider}, ${utc(hourStart(r.hour))}, ${r.sourceKey}, ${r.backend}, ${r.model}, ${r.projectId}, ${r.workstream},
    ${BigInt(r.day.input)}, ${BigInt(r.day.output)}, ${BigInt(r.day.cacheRead)}, ${BigInt(r.day.cacheCreate)}, ${BigInt(oneHourOf(r.day))}, ${BigInt(r.day.reasoning)},
    ${r.day.calls}::int, ${utc(scannedAt)}, ${NOW_UTC})`);
  return Prisma.sql`
    INSERT INTO "token_usage_hours" AS t ("id", "userId", "hostKey", "provider", "hour", "sourceKey", "backend", "model", "projectId", "workstream",
      "input", "output", "cacheRead", "cacheCreate", "cacheCreate1h", "reasoning", "calls", "scannedAt", "updatedAt")
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("userId", "hostKey", "provider", "hour", "sourceKey", "backend", "model") DO UPDATE SET
      "projectId" = EXCLUDED."projectId", "workstream" = EXCLUDED."workstream",
      "input" = EXCLUDED."input", "output" = EXCLUDED."output", "cacheRead" = EXCLUDED."cacheRead", "cacheCreate" = EXCLUDED."cacheCreate",
      "cacheCreate1h" = EXCLUDED."cacheCreate1h", "reasoning" = EXCLUDED."reasoning", "calls" = EXCLUDED."calls",
      "scannedAt" = EXCLUDED."scannedAt", "updatedAt" = EXCLUDED."updatedAt"
    WHERE (t."projectId", t."workstream", t."input", t."output", t."cacheRead", t."cacheCreate", t."cacheCreate1h", t."reasoning", t."calls")
      IS DISTINCT FROM (EXCLUDED."projectId", EXCLUDED."workstream", EXCLUDED."input", EXCLUDED."output",
        EXCLUDED."cacheRead", EXCLUDED."cacheCreate", EXCLUDED."cacheCreate1h", EXCLUDED."reasoning", EXCLUDED."calls")`;
}

/**
 * The ask threads on the user's boxes, as the resolver's candidates (T3): each
 * thread's clone on its box's home, attributed to (AgentThread.projectId, its
 * chat workstream, `ask-<thread>`). A box's rows are its owner's (runUserScan),
 * so these are the threads that ran on the owner's boxes, whoever sent them.
 */
export async function loadAskCandidates(userId: string, username: string): Promise<AskCandidate[]> {
  const boxes = await prisma.instance.findMany({ where: { userId }, select: { id: true, hostHome: true } });
  if (boxes.length === 0) return [];
  const home = new Map(boxes.map(b => [b.id, resolveProjectRoot({ ownerUnixUser: username, hostHome: b.hostHome })]));
  const threads = await prisma.agentThread.findMany({
    where: { instanceId: { in: boxes.map(b => b.id) } },
    select: { id: true, projectId: true, instanceId: true, chatWorkstream: { select: { name: true } } },
  });
  const out: AskCandidate[] = [];
  for (const t of threads) {
    const cloneDir = askCloneDir(home.get(t.instanceId)!, t.id);
    if (cloneDir) out.push({ threadId: t.id, projectId: t.projectId, instanceId: t.instanceId, workstream: t.chatWorkstream?.name ?? `ask-${t.id}`, cloneDir });
  }
  return out;
}

const SWEEP_PAGE = 500;
/** Per user, where the ordered re-resolution sweep stopped: the last row it read. In memory; a restart starts over. */
const sweepCursor = new Map<string, { date: string; id: string }>();
/** Users whose one-off ask backfill has run in this process. */
const askBackfilled = new Set<string>();
/** Tests only: forget a user's in-memory sampler state (backfill done, last success, schedule, sweep cursor), as a restart would. */
export function resetUserStateForTests(userId: string): void {
  askBackfilled.delete(userId);
  lastSuccess.delete(userId);
  for (const k of [...userHostScans.keys()]) if (k.startsWith(`${userId}\n`)) userHostScans.delete(k);
  due.delete(userId);
  sweepCursor.delete(userId);
}

/**
 * Re-resolution under usage-ledger-writes-enabled (T3): the unresolved rows
 * newest day first, then by id, a page per scan after the last one read, so
 * every row is visited however many there are (the unflagged sweep takes 500
 * in no order, and a user with more unresolvable rows than that sees the same
 * 500 forever). Wraps to the start after the last page. Asks resolve too.
 */
export async function reResolveOrdered(userId: string, username: string, projects: ProjectCandidate[], asks: readonly AskCandidate[]): Promise<{ read: number; resolved: number }> {
  const after = sweepCursor.get(userId);
  const rows = await prisma.tokenUsageDay.findMany({
    where: {
      userId, projectId: null, agentSchema: 2, OR: [{ cwdHint: { not: null } }, { sourceKey: { not: '' } }],
      ...(after ? { AND: [{ OR: [{ date: { lt: after.date } }, { date: after.date, id: { gt: after.id } }] }] } : {}),
    },
    select: { id: true, hostKey: true, cwdHint: true, sourceKey: true, provider: true, date: true },
    orderBy: [{ date: 'desc' }, { id: 'asc' }],
    take: SWEEP_PAGE,
  });
  if (rows.length < SWEEP_PAGE) sweepCursor.delete(userId);
  else sweepCursor.set(userId, { date: rows[rows.length - 1].date, id: rows[rows.length - 1].id });
  const resolve = sourceResolver(username, projects, asks);
  let resolved = 0;
  for (const r of rows) {
    const instanceId = r.hostKey === LEGACY_HOST ? null : r.hostKey;
    const hit = resolve({ cwdHint: r.cwdHint, dir: r.provider === 'claude' ? r.sourceKey : null, instanceId });
    if (!hit) continue;
    const data = { projectId: hit.projectId, workstream: hit.workstream };
    await prisma.tokenUsageDay.update({ where: { id: r.id }, data });
    await prisma.tokenUsageModelDay.updateMany({ where: { userId, hostKey: r.hostKey, provider: r.provider, date: r.date, sourceKey: r.sourceKey, projectId: null }, data });
    resolved++;
  }
  return { read: rows.length, resolved };
}

/**
 * The one-off ask backfill (T3): every stored row, attributed or not, whose
 * sourceKey is an ask clone's (Claude's encoded dir, or another harness's cwd)
 * goes to that ask's (project, `ask-<thread>`), all days at once. Once per user
 * per process, and idempotent, so a restart running it again changes nothing.
 * Answers how many day rows moved.
 */
export async function backfillAskSources(userId: string, asks: readonly AskCandidate[]): Promise<number> {
  if (asks.length === 0) return 0;
  // The user's distinct sources that could be a clone, so only those threads cost a query.
  const sources = await prisma.tokenUsageDay.findMany({
    where: { userId, OR: [{ sourceKey: { contains: '-termag-subagent-threads-' } }, { sourceKey: { contains: '/.termag/subagent/threads/' } }] },
    select: { hostKey: true, sourceKey: true },
    distinct: ['hostKey', 'sourceKey'],
  });
  const present = new Set(sources.map(s => `${s.hostKey}\0${s.sourceKey}`));
  let moved = 0;
  for (const a of asks) {
    // Claude's folder (its own slug, or encodeClaudeDir's spelling where the two agree) or another harness's cwd.
    const keys = [...new Set([claudeSlug(a.cloneDir), encodeClaudeDir(a.cloneDir), a.cloneDir])].filter(k => present.has(`${a.instanceId}\0${k}`));
    if (keys.length === 0) continue;
    // Not already this ask's. Spelled out with the nulls: SQL's NOT (a = x AND b = y) is null, so false, for the
    // unattributed rows (projectId null) this backfill is for, and Prisma's `not` leaves nulls out too.
    const differs = [{ projectId: null }, { workstream: null }, { projectId: { not: a.projectId } }, { workstream: { not: a.workstream } }];
    const where = { userId, hostKey: a.instanceId, sourceKey: { in: keys }, OR: differs };
    const data = { projectId: a.projectId, workstream: a.workstream };
    const [days] = await prisma.$transaction([
      prisma.tokenUsageDay.updateMany({ where, data }),
      prisma.tokenUsageModelDay.updateMany({ where, data }),
    ]);
    moved += days.count;
  }
  return moved;
}

/** The one-off ask backfill for a user, unless it has run in this process; a failure leaves it for the next scan. */
async function backfillOnce(userId: string, username: string, asks: readonly AskCandidate[]): Promise<void> {
  if (askBackfilled.has(userId)) return;
  const moved = await backfillAskSources(userId, asks).catch((err) => { console.warn(`[TOKEN-USAGE] ${username}: ask backfill failed: ${err instanceof Error ? err.message : err}`); return null; });
  if (moved === null) return;
  askBackfilled.add(userId);
  if (moved) console.log(`[TOKEN-USAGE] ${username}: attributed ${moved} stored day rows to their ask's workstream`);
}

/**
 * The backfill and the ordered sweep need only the database, so a scan of a
 * user whose boxes are all offline (a manual rescan, say, or every scheduled
 * scan while a box is parked or stopped) still runs both under the flag, with
 * the user's own unixUsername for the clone paths. The backfill stays once per
 * process; the sweep runs every time, a page per scan, so a parked box's rows
 * get tied to a project created after they were written. Nothing is scanned.
 */
async function backfillOffline(userId: string): Promise<void> {
  if (!(await ledgerWritesEnabled(userId))) return;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { unixUsername: true } }).catch(() => null);
  if (!user) return;
  const [projects, asks] = await Promise.all([
    loadProjects(userId).catch(() => null),
    loadAskCandidates(userId, user.unixUsername).catch(() => null),
  ]);
  if (asks) await backfillOnce(userId, user.unixUsername, asks);
  // Without the projects the sweep would resolve nothing and still move its cursor past the page.
  if (projects) await reResolveOrdered(userId, user.unixUsername, projects, asks ?? []).catch(() => {});
}

/** Rows that couldn't be attributed when written may resolve now (project created later). */
async function reResolveUnattributed(userId: string, username: string, projects: ProjectCandidate[]): Promise<void> {
  const rows = await prisma.tokenUsageDay.findMany({
    where: { userId, projectId: null, agentSchema: 2, OR: [{ cwdHint: { not: null } }, { sourceKey: { not: '' } }] },
    select: { id: true, hostKey: true, cwdHint: true, sourceKey: true, provider: true, date: true },
    take: 500,
  });
  const resolve = usageResolver(username, projects);
  for (const r of rows) {
    const instanceId = r.hostKey === LEGACY_HOST ? null : r.hostKey;
    const hit = resolve({ cwdHint: r.cwdHint, dir: r.provider === 'claude' ? r.sourceKey : null, instanceId });
    if (!hit) continue;
    const data = { projectId: hit.projectId, workstream: hit.workstream };
    await prisma.tokenUsageDay.update({ where: { id: r.id }, data });
    await prisma.tokenUsageModelDay.updateMany({ where: { userId, hostKey: r.hostKey, provider: r.provider, date: r.date, sourceKey: r.sourceKey, projectId: null }, data });
  }
}

async function scanHost(userId: string, username: string, instanceId: string | null, projects: ProjectCandidate[], ledgerWrites: boolean, asks: readonly AskCandidate[]): Promise<void> {
  const hostKey = hostKeyOf(instanceId);
  const started = Date.now();
  const run: HostRun = hostRuns.get(hostKey) ?? { userId, instanceId, lastAttemptAt: 0, lastScanAt: null, lastError: null, schema: null, durationMs: 0, rows: 0 };
  run.lastAttemptAt = started;
  hostRuns.set(hostKey, run);
  try {
    const host = { userId, instanceId };
    const raw = await sendForProject(host, 'usage-scan', scanRequest(sinceDate(), ledgerWrites, projectAgentCapabilities(host)), RPC_TIMEOUT_MS);
    const norm = normalizeScanResponse(raw);
    const resolved = resolveRows(norm.rows, username, projects, instanceId, asks);
    const resolvedModels = resolveRows(norm.modelRows, username, projects, instanceId, asks);
    const resolvedHours = resolveRows(norm.hourRows, username, projects, instanceId, asks);
    const parsed = norm.scannedAt ? new Date(norm.scannedAt) : new Date();
    const scannedAt = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
    await persistSlot(async () => {
      await persistHost(userId, hostKey, norm, resolved, resolvedModels, scannedAt, { guarded: ledgerWrites });
      // The day rows are what the ledger counts; a failed hour write only leaves today on the last hours written.
      await persistHours(userId, hostKey, norm, resolvedHours, scannedAt)
        .catch((err) => { console.warn(`[TOKEN-USAGE] ${username}/${hostKey}: hour rows not written: ${err instanceof Error ? err.message : err}`); });
    });
    run.lastScanAt = Date.now(); run.lastError = null; run.schema = norm.schema; run.rows = resolved.length;
    lastSuccess.set(userId, Date.now());
    userHostScans.set(userHostKey(userId, hostKey), run.lastScanAt);
  } catch (err) {
    run.lastError = err instanceof Error ? err.message : String(err);
    console.warn(`[TOKEN-USAGE] ${username}/${hostKey}: ${run.lastError}`);
  } finally {
    run.durationMs = Date.now() - started;
  }
}

/** Scan every connected host of one user. Joins an in-flight run if there is one. */
export function runUserScan(userId: string): Promise<void> {
  const existing = inFlight.get(userId);
  if (existing) return existing;
  // Read now, before the first await: a move that starts after this scan waits for it instead.
  const move = moving.get(userId);
  const p = (async () => {
    // A rename's re-key reads the new folder's rows and then writes them; a scan writing between the two
    // would collide with it (a duplicate under both names), so the scan waits for the move.
    await move?.catch(() => {});
    const hosts = getConnectedAgents().filter(a => a.userId === userId);
    if (hosts.length === 0) { await backfillOffline(userId); return; }
    const username = hosts[0].unixUsername;
    const [projects, ledgerWrites] = await Promise.all([loadProjects(userId), ledgerWritesEnabled(userId)]);
    // Ask clones (T3) resolve only under the flag; off, the resolver is main's.
    const asks = ledgerWrites ? await loadAskCandidates(userId, username).catch(() => null) : [];
    await Promise.allSettled(hosts.map(h => scanHost(userId, username, h.instanceId, projects, ledgerWrites, asks ?? [])));
    // A delete like the host writes, so it waits for a write slot too.
    await persistSlot(() => expireHours(userId, new Date())).catch((err) => { console.warn(`[TOKEN-USAGE] ${username}: expired hour rows not deleted: ${err instanceof Error ? err.message : err}`); });
    if (ledgerWrites) {
      // Without the threads (their load failed) the backfill would find nothing and count as done; it waits a scan.
      if (asks) await backfillOnce(userId, username, asks);
      await reResolveOrdered(userId, username, projects, asks ?? []).catch(() => {});
    } else {
      await reResolveUnattributed(userId, username, projects).catch(() => {});
    }
  })().finally(() => { inFlight.delete(userId); due.set(userId, nextDueAt(userId, Date.now())); });
  inFlight.set(userId, p);
  return p;
}

export interface UsageSourceMove { from: string; to: string }

/**
 * A rename moved these Claude log folders on a box (agent/conversation-move.js,
 * services/renameConversations.ts): their files scan under the new folder's
 * name from now on, and a day no longer reported keeps its last row, so the
 * rows under the old name would count the same days twice. A scan already
 * under way may have read the old folders, so it lands first. Then, per
 * folder: the days a scan reports (from sinceDate on) go under the old name,
 * and the fresh scan started here writes them under the new one; older days,
 * which no scan reports again, keep their rows under the new name, except a
 * day the new name already has, which keeps the old row as it was. Day and
 * model rows move together. Answers how many day rows went and moved.
 */
export async function moveUsageSources(userId: string, instanceId: string, moves: readonly UsageSourceMove[], opts: { guarded?: boolean } = {}): Promise<{ dropped: number; rekeyed: number }> {
  const byFrom = new Map<string, string>();
  for (const m of moves) {
    if (m && typeof m.from === 'string' && typeof m.to === 'string' && m.from && m.to && m.from !== m.to && !byFrom.has(m.from)) byFrom.set(m.from, m.to);
  }
  if (byFrom.size === 0) return { dropped: 0, rekeyed: 0 };
  // One move at a time per user, and no scan while one runs (runUserScan waits on `moving`):
  // a scan already under way lands first, one started now waits until the rows have moved.
  const before = [moving.get(userId), inFlight.get(userId)];
  const run = (async () => {
    for (const p of before) await p?.catch(() => {});
    return moveUsageSourcesNow(userId, instanceId, byFrom, opts);
  })();
  const held = run.catch(() => {});
  moving.set(userId, held);
  try { return await run; } finally {
    if (moving.get(userId) === held) moving.delete(userId);
    void runUserScan(userId).catch(() => {});
  }
}

async function moveUsageSourcesNow(userId: string, instanceId: string, byFrom: ReadonlyMap<string, string>, opts: { guarded?: boolean }): Promise<{ dropped: number; rekeyed: number }> {
  const scope = { userId, hostKey: hostKeyOf(instanceId), provider: 'claude' };
  if (opts.guarded ?? await ledgerWritesEnabled(userId)) return rekeyUsageSources(scope, byFrom, await moveResolver(userId, instanceId));
  const since = sinceDate();
  let dropped = 0;
  let rekeyed = 0;
  for (const [from, to] of byFrom) {
    const recent = { ...scope, sourceKey: from, date: { gte: since } };
    const taken = (await prisma.tokenUsageDay.findMany({ where: { ...scope, sourceKey: to, date: { lt: since } }, select: { date: true } })).map(r => r.date);
    const older = { ...scope, sourceKey: from, date: { lt: since, notIn: taken } };
    const [days, , moved] = await prisma.$transaction([
      prisma.tokenUsageDay.deleteMany({ where: recent }),
      prisma.tokenUsageModelDay.deleteMany({ where: recent }),
      prisma.tokenUsageDay.updateMany({ where: older, data: { sourceKey: to } }),
      prisma.tokenUsageModelDay.updateMany({ where: older, data: { sourceKey: to } }),
    ]);
    dropped += days.count;
    rekeyed += moved.count;
  }
  return { dropped, rekeyed };
}

/**
 * Where a moved folder's rows belong now. A workstream rename renames the
 * workstream before it moves the folder (routes/workstreams.ts), so the new
 * folder resolves to the new name; rows the next scan can't rebuild (their logs
 * are gone) would otherwise keep crediting the old one.
 */
async function moveResolver(userId: string, instanceId: string): Promise<(dir: string) => { projectId: string; workstream: string } | null> {
  const [user, projects] = await Promise.all([prisma.user.findUnique({ where: { id: userId }, select: { unixUsername: true } }), loadProjects(userId)]);
  if (!user) return () => null;
  const resolve = usageResolver(user.unixUsername, projects);
  return dir => resolve({ cwdHint: null, dir, instanceId: instanceId === LEGACY_HOST ? null : instanceId });
}

/**
 * moveUsageSources under usage-ledger-writes-enabled (T14): a rename re-keys
 * the old folder's rows, every date of them, instead of deleting the recent
 * ones for a rescan that can only bring back what is still on disk. On a date
 * the new name already has, the larger set (largerSet: dollars, then tokens)
 * stays and the other goes. Day and model rows move together, one transaction
 * per folder. `dropped` counts the old folder's day rows that lost.
 */
async function rekeyUsageSources(scope: { userId: string; hostKey: string; provider: string }, byFrom: ReadonlyMap<string, string>, resolveDir: (dir: string) => { projectId: string; workstream: string } | null = () => null): Promise<{ dropped: number; rekeyed: number }> {
  let dropped = 0;
  let rekeyed = 0;
  for (const [from, to] of byFrom) {
    // The new folder's attribution goes with the key; one that resolves to nothing keeps what the rows had.
    const owner = resolveDir(to);
    const data = owner ? { sourceKey: to, projectId: owner.projectId, workstream: owner.workstream } : { sourceKey: to };
    await prisma.$transaction(async (tx) => {
      const fromDays: StoredDay[] = await tx.tokenUsageDay.findMany({ where: { ...scope, sourceKey: from }, select: DAY_SELECT });
      if (fromDays.length === 0) return;
      const dates = fromDays.map(r => r.date);
      const fromModels = groupBy<StoredModel>(await tx.tokenUsageModelDay.findMany({ where: { ...scope, sourceKey: from }, select: MODEL_SELECT }), r => r.date);
      const toDays = new Map((await tx.tokenUsageDay.findMany({ where: { ...scope, sourceKey: to, date: { in: dates } }, select: DAY_SELECT })).map(r => [r.date, r]));
      const toModels = groupBy<StoredModel>(await tx.tokenUsageModelDay.findMany({ where: { ...scope, sourceKey: to, date: { in: dates } }, select: MODEL_SELECT }), r => r.date);
      const move: string[] = [];
      const clear: string[] = []; // dates whose `to` rows give way
      const drop: string[] = []; // dates whose `from` rows give way
      for (const d of fromDays) {
        const there = toDays.get(d.date);
        if (!there && !toModels.has(d.date)) { move.push(d.date); continue; }
        if (largerSet(storedSet(d, fromModels.get(d.date) ?? []), storedSet(there, toModels.get(d.date) ?? []), d.date, scope.provider)) { clear.push(d.date); move.push(d.date); } else drop.push(d.date);
      }
      if (clear.length) {
        await tx.tokenUsageDay.deleteMany({ where: { ...scope, sourceKey: to, date: { in: clear } } });
        await tx.tokenUsageModelDay.deleteMany({ where: { ...scope, sourceKey: to, date: { in: clear } } });
      }
      if (drop.length) {
        const gone = await tx.tokenUsageDay.deleteMany({ where: { ...scope, sourceKey: from, date: { in: drop } } });
        await tx.tokenUsageModelDay.deleteMany({ where: { ...scope, sourceKey: from, date: { in: drop } } });
        dropped += gone.count;
      }
      if (move.length) {
        const moved = await tx.tokenUsageDay.updateMany({ where: { ...scope, sourceKey: from, date: { in: move } }, data });
        await tx.tokenUsageModelDay.updateMany({ where: { ...scope, sourceKey: from, date: { in: move } }, data });
        rekeyed += moved.count;
      }
    }, { timeout: 60_000, maxWait: 30_000 });
  }
  return { dropped, rekeyed };
}

export function lastSuccessfulRun(userId: string): number | null { return lastSuccess.get(userId) ?? null; }

/**
 * When one box (its instance id, null for the per-user agent) last scanned for this user, epoch ms, from this
 * process's memory; null when it hasn't since the last restart. A chat's spend says how fresh it is by its own box's
 * scan, not the user's newest on any box (usageSpendSessions withFreshness; Devin on #2682).
 */
export function lastHostScan(userId: string, instanceId: string | null): number | null {
  return userHostScans.get(userHostKey(userId, hostKeyOf(instanceId))) ?? null;
}

/**
 * Pure: when the user's usage was last scanned, for the page's staleness. An
 * unchanged row keeps its old scannedAt (dayUpsertSql), so the newest one in
 * the table only says when something last changed; this process's last
 * successful run says when a scan last worked. After a restart there is none
 * yet, and the table's newest scannedAt is the best there is.
 */
export function newestScanAt(lastRunMs: number | null, newestRow: Date | null): Date | null {
  if (lastRunMs === null) return newestRow;
  return newestRow && newestRow.getTime() > lastRunMs ? newestRow : new Date(lastRunMs);
}

/** Host statuses for the route: every connected agent + every host we've heard from. */
export function hostStatuses(userId: string, instanceNames: Map<string, string>): HostStatus[] {
  const connected = new Set(getConnectedAgents().filter(a => a.userId === userId).map(a => hostKeyOf(a.instanceId)));
  const keys = new Set<string>([...connected, ...[...hostRuns.entries()].filter(([, r]) => r.userId === userId).map(([k]) => k)]);
  return [...keys].sort().map(hostKey => {
    const r = hostRuns.get(hostKey);
    const instanceId = hostKey === LEGACY_HOST ? null : hostKey;
    return {
      hostKey, instanceId,
      name: instanceId ? instanceNames.get(instanceId) ?? instanceId : 'orchestrator',
      connected: connected.has(hostKey),
      lastScanAt: r?.lastScanAt ? new Date(r.lastScanAt).toISOString() : null,
      schema: r?.schema ?? null,
      ...(r?.lastError ? { error: r.lastError } : {}),
    };
  });
}

/**
 * Every host's scan health, org-wide (admin fleet view). hostRuns is in-memory,
 * so a host nobody has scanned since the last backend restart is simply absent.
 */
export function allHostStatuses(): Array<HostStatus & { userId: string; durationMs: number; rows: number }> {
  const connected = new Set(getConnectedAgents().map(a => `${a.userId}:${hostKeyOf(a.instanceId)}`));
  const out: Array<HostStatus & { userId: string; durationMs: number; rows: number }> = [];
  for (const [hostKey, r] of hostRuns) {
    const instanceId = hostKey === LEGACY_HOST ? null : hostKey;
    out.push({
      hostKey, instanceId, userId: r.userId, name: instanceId ?? 'orchestrator',
      connected: connected.has(`${r.userId}:${hostKey}`),
      lastScanAt: r.lastScanAt ? new Date(r.lastScanAt).toISOString() : null,
      schema: r.schema, durationMs: r.durationMs, rows: r.rows,
      ...(r.lastError ? { error: r.lastError } : {}),
    });
  }
  return out;
}

/** Live (un-persisted) poller estimates for the response. */
export function pollerEstimates(unixUsername: string): { providerIds: string[]; days: Record<string, UsageDay> } {
  return { providerIds: serverSideUsageProviderIds(), days: getPollerUsage(unixUsername) };
}

function tick(): void {
  const now = Date.now();
  const users = new Set(getConnectedAgents().map(a => a.userId));
  for (const userId of users) {
    if (inFlight.has(userId)) continue;
    const next = due.get(userId) ?? nextDueAt(userId, now);
    if (!due.has(userId)) due.set(userId, next);
    if (now >= next) void runUserScan(userId);
  }
}

export function startTokenUsageSampler(): void {
  if (tickTimer) return;
  // The tick only starts each due user's scan; the scans' RPCs end under it later.
  tickTimer = setInterval(traceSweep('token-usage', tick), TICK_MS);
  tick();
  console.log('[TOKEN-USAGE] Sampler started');
}

export async function stopTokenUsageSampler(): Promise<void> {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  await Promise.allSettled([...inFlight.values()]);
}
