/**
 * The outcome of one termag-box-update run, as the box posts it at the end
 * (deploy/termag-box-update, report_outcome): one outcome word and a token
 * per step. Written on the box row so the admin Fleet table shows whether a
 * box pulled, reconciled, installed and restarted, and logged as one journal
 * line in the orchestrator journal, which is where the result
 * of an auto-update was missing: the orchestrator logged that it asked and
 * the box kept the answer in its own journal.
 */
import { prisma } from '../db';
import { DISK_FULL_PCT, updateFailedAtFetch } from './boxDiskFull';

export const BOX_UPDATE_OUTCOMES = ['updated', 'deferred', 'failed', 'skipped', 'current'] as const;
export type BoxUpdateOutcome = typeof BOX_UPDATE_OUTCOMES[number];

export interface BoxUpdateReport {
  outcome: BoxUpdateOutcome;
  /** Step tokens from the script: pull, reconcile, deps, agent. */
  pull: string;
  reconcile: string;
  deps: string;
  agent: string;
  /** Step 2b, the Claude Code hooks (termag-hooks-update); null from a box whose script predates it. */
  hooks: string | null;
  /** The checkout's commit before and after the run; null from a checkout git cannot read. */
  from: string | null;
  to: string | null;
  /** When the box finished, by its clock, trusted ten minutes either way. */
  at: Date;
  /**
   * Step 0b, the low-disk path, when the run found the disk low (null otherwise, and from a box
   * whose script predates it): `trimmed` (the Bazel trim was enough), `reclaimed` (journald and
   * Docker's caches too, deploy/termag-disk-reclaim), `still-low` or `still-low:<why>`.
   */
  disk: DiskReport | null;
}

export interface DiskReport {
  step: string;
  /** Free MiB in the home before step 0b and after it; null when df could not say. */
  freeBeforeMiB: number | null;
  freeAfterMiB: number | null;
  /** The file system's use after step 0b, 0-100. */
  usedPctAfter: number | null;
}

// `pulled:3`, `refused:branch`, `deferred:runner`, `inactive:failed`: a word, an optional `:detail`.
const STEP = /^[a-z][a-z0-9-]{0,31}(?::[a-z0-9][a-z0-9_-]{0,31})?$/;
const SHA = /^[0-9a-f]{40}$/;
const CLOCK_TRUST_MS = 10 * 60 * 1000;

export function parseBoxUpdateReport(body: unknown, now: Date = new Date()): BoxUpdateReport | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  if (b.event !== 'box-update') return { error: "event must be 'box-update'" };
  if (typeof b.outcome !== 'string' || !(BOX_UPDATE_OUTCOMES as readonly string[]).includes(b.outcome)) return { error: `outcome must be one of ${BOX_UPDATE_OUTCOMES.join(', ')}` };
  const step = (k: string): string | { error: string } => (typeof b[k] === 'string' && STEP.test(b[k] as string) ? b[k] as string : { error: `${k} must be a short token` });
  const pull = step('pull'), reconcile = step('reconcile'), deps = step('deps'), agent = step('agent');
  for (const v of [pull, reconcile, deps, agent]) if (typeof v !== 'string') return v;
  const hooks = b.hooks === undefined || b.hooks === null ? null : step('hooks');
  if (hooks !== null && typeof hooks !== 'string') return hooks;
  const sha = (k: string): string | null | { error: string } => (b[k] === undefined || b[k] === null ? null : typeof b[k] === 'string' && SHA.test(b[k] as string) ? b[k] as string : { error: `${k} must be a full sha` });
  const from = sha('from'), to = sha('to');
  if (from !== null && typeof from !== 'string') return from;
  if (to !== null && typeof to !== 'string') return to;
  let at = now;
  if (b.at !== undefined && b.at !== null) {
    const t = typeof b.at === 'string' ? Date.parse(b.at) : NaN;
    if (Number.isNaN(t)) return { error: 'at must be an ISO-8601 timestamp' };
    if (Math.abs(t - now.getTime()) <= CLOCK_TRUST_MS) at = new Date(t);
  }
  const disk = b.disk === undefined || b.disk === null ? null : step('disk');
  if (disk !== null && typeof disk !== 'string') return disk;
  // The numbers are best effort: a malformed one is dropped, never a reason to refuse the report.
  const whole = (k: string, max: number): number | null => {
    const v = b[k];
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null;
  };
  return {
    outcome: b.outcome as BoxUpdateOutcome, pull: pull as string, reconcile: reconcile as string, deps: deps as string, agent: agent as string, hooks, from, to, at,
    disk: disk === null ? null : {
      step: disk,
      freeBeforeMiB: whole('diskFreeBeforeMiB', 64 * 1024 * 1024),
      freeAfterMiB: whole('diskFreeAfterMiB', 64 * 1024 * 1024),
      usedPctAfter: whole('diskUsedPct', 100),
    },
  };
}

/** "pull=pulled:3 reconcile=clean deps=installed agent=restarted hooks=updated disk=reclaimed": the detail the Fleet table shows on hover. */
export function reportDetail(r: Pick<BoxUpdateReport, 'pull' | 'reconcile' | 'deps' | 'agent'> & { hooks?: string | null; disk?: DiskReport | null }): string {
  return `pull=${r.pull} reconcile=${r.reconcile} deps=${r.deps} agent=${r.agent}${r.hooks ? ` hooks=${r.hooks}` : ''}${r.disk ? ` disk=${r.disk.step}` : ''}`;
}

/**
 * `box.disk.low`'s detail: what step 0b did and what it freed. `step` is the word before any
 * `:why`, `why` the rest, so a query groups on a short enum. Metadata only, like every event.
 */
export function diskLowDetail(r: Pick<BoxUpdateReport, 'outcome' | 'pull' | 'disk'>): Record<string, string | number | boolean | null> | null {
  if (!r.disk) return null;
  const [step, why] = r.disk.step.split(':', 2);
  const { freeBeforeMiB: before, freeAfterMiB: after } = r.disk;
  return {
    step,
    why: why ?? null,
    stillLow: step === 'still-low',
    freeBeforeMiB: before,
    freeAfterMiB: after,
    freedMiB: before !== null && after !== null ? Math.max(0, after - before) : null,
    usedPctAfter: r.disk.usedPctAfter,
    // Whether the pull still failed: on a full root git can't write its objects.
    pull: r.pull,
    outcome: r.outcome,
  };
}

export interface RecordedReport {
  boxName: string;
  owner: string | null;
  /** The box's last host sample of its home's disk (agent/host-sample.js); null before one. */
  diskUsedPct: number | null;
  ownerId: string | null;
}

/**
 * What the report's journal line adds about the disk: a fetch that failed on a
 * box whose disk is full is the disk-full state an older box can't leave by
 * itself (boxDiskFull.ts), so it says so, which a log search can find. The
 * report carries only step tokens, never the box's text, so the disk reading
 * is the orchestrator's own (the host sample).
 */
export function reportDiskNote(r: Pick<BoxUpdateReport, 'outcome' | 'pull' | 'reconcile' | 'deps' | 'agent'> & { hooks?: string | null }, diskUsedPct: number | null): string {
  if (diskUsedPct === null) return '';
  const full = diskUsedPct >= DISK_FULL_PCT && updateFailedAtFetch(r.outcome, reportDetail(r));
  return ` diskUsed=${diskUsedPct}%${full ? ' disk-full: the fetch failed on a full disk; the owner frees space by hand' : ''}`;
}

/** Writes the report on the box row. Null when the box is unknown. */
export async function recordBoxUpdateReport(instanceId: string, r: BoxUpdateReport): Promise<RecordedReport | null> {
  const box = await prisma.instance.findUnique({ where: { id: instanceId }, select: { name: true, diskUsedPct: true, user: { select: { id: true, unixUsername: true } } } });
  if (!box) return null;
  await prisma.instance.update({
    where: { id: instanceId },
    // The report ends the lifecycle sweep's hold on a pushed update. Cleared
    // here, on the orchestrator's receipt, rather than compared against
    // lastUpdateAt, which is the box's own clock (Devin on #617).
    // A deferred run (a live cloud session held the agent restart back) keeps
    // the owner's ask open (boxUpdatePolicy.ts ownerUpdateOpensPolicy), so the
    // owner's next ask, or the sweep once the target moves, runs it again;
    // every other outcome ends the ask.
    data: {
      lastUpdateAt: r.at, lastUpdateOutcome: r.outcome, lastUpdateDetail: reportDetail(r), lastUpdateCommit: r.to ?? r.from, updatePushedAt: null,
      ownerUpdateRequestedAt: r.outcome === 'deferred' ? undefined : null,
    },
  });
  return { boxName: box.name, owner: box.user?.unixUsername ?? null, diskUsedPct: box.diskUsedPct ?? null, ownerId: box.user?.id ?? null };
}

/** The last report as the admin reads it. */
export interface LastBoxUpdate { at: string; outcome: string; detail: string | null; commit: string | null }

export function lastBoxUpdateOf(r: { lastUpdateAt: Date | null; lastUpdateOutcome: string | null; lastUpdateDetail: string | null; lastUpdateCommit: string | null }): LastBoxUpdate | null {
  if (!r.lastUpdateAt || !r.lastUpdateOutcome) return null;
  return { at: r.lastUpdateAt.toISOString(), outcome: r.lastUpdateOutcome, detail: r.lastUpdateDetail, commit: r.lastUpdateCommit };
}
