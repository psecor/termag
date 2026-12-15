// Retiring a run's worktree against Keep in project. Removing a worktree is box I/O that takes seconds, and
// a keep landing during it would be confirmed and then lost with the worktree (Devin, #2354). So whoever retires a run
// first claims it, by stamping retiredAt while keptAt is null, and Keep in project only writes keptAt while no live
// claim holds it: Postgres serializes the two conditional updates on the row, so exactly one of them wins. A claim
// whose removal failed is released, by its own stamp only; one a crash left behind lapses after CLAIM_LAPSE_MS, and
// then the sweep or a keep may take the row again.
import { prisma } from '../../db';

export const CLAIM_LAPSE_MS = 15 * 60_000;

/**
 * The keepRuns sweep's failed removals of one run's worktree before it stops asking (retireBeyondKeep). git's refusal
 * of a worktree (uncommitted changes, a lock) doesn't go away by itself, and the sweep ticks every minute: without a
 * bound three boxes' worktrees were asked about ~2.2k times a week, forever (Dec 2026). The owner's Retire still
 * removes one; a box that isn't connected doesn't count (the sweep skips it).
 */
export const MAX_RETIRE_FAILURES = 5;
/** retireError's length: git's last lines, not a whole stderr. */
export const RETIRE_ERROR_MAX = 500;

/**
 * Whether a removal failure is one the next sweep should simply ask again for, uncounted: the box or agent was away or
 * did not answer (a 5xx, or a transport failure the route could name), or something that may let go by itself still
 * holds the checkout (a Restart's continuation, a chat turn that would not stop). Only git's own refusal of the worktree
 * (uncommitted work, a lock) doesn't clear by itself, so only it counts toward MAX_RETIRE_FAILURES: a timeout comes back
 * from removeWorkstreamFor as a 409, and counting it used to stop the run's retirement for good after five ticks
 * (Bugbot, #2622).
 */
export function transientRetireFailure(result: { status: number; transient?: boolean }): boolean {
  return result.status >= 500 || result.transient === true;
}

/** A run no live claim holds: unclaimed, or claimed by a removal that never finished. */
export function retirableClaim(now: Date) {
  return { OR: [{ retiredAt: null }, { retiredAt: { lt: new Date(now.getTime() - CLAIM_LAPSE_MS) } }] };
}

/**
 * Claim a run's worktree for removal, stamped `now` (the claim's own mark, which release and finish match). False when
 * it's kept in its project, or a live claim holds it. `evenKept`: a person's own Retire with the rework off, where a
 * keep means nothing; the keep stays on the row until the removal finishes, so a failed one leaves it kept.
 */
export async function claimRunRetire(runId: string, now: Date, opts: { evenKept?: boolean } = {}): Promise<boolean> {
  const { count } = await prisma.automationRun.updateMany({
    where: { id: runId, workstreamId: { not: null }, ...(opts.evenKept ? {} : { keptAt: null }), ...retirableClaim(now) },
    data: { retiredAt: now },
  });
  return count === 1;
}

/** Give back this claim (and only this one: a later claim has its own stamp) after its removal failed. */
export async function releaseRunRetire(runId: string, claimedAt: Date): Promise<void> {
  await prisma.automationRun.updateMany({ where: { id: runId, retiredAt: claimedAt, workstreamId: { not: null } }, data: { retiredAt: null } });
}

/**
 * Give back this claim after a removal that failed for the run's own reason (git refused it), counting the failure and
 * keeping its error. Resolves the failures in a row now, or null when the claim no longer held the row.
 */
export async function failRunRetire(runId: string, claimedAt: Date, error: string): Promise<number | null> {
  const { count } = await prisma.automationRun.updateMany({
    where: { id: runId, retiredAt: claimedAt, workstreamId: { not: null } },
    data: { retiredAt: null, retireFailures: { increment: 1 }, retireError: error.slice(0, RETIRE_ERROR_MAX) },
  });
  if (count === 0) return null;
  const row = await prisma.automationRun.findUnique({ where: { id: runId }, select: { retireFailures: true } });
  return row?.retireFailures ?? null;
}

/**
 * The removal finished: the run keeps its row and the claim's retiredAt, and drops its worktree. Its keep goes only while
 * this claim still holds the row (the claim's own stamp, as release matches it): a keep that took the row over after a
 * lapse is never cleared by the removal it outlived (Bugbot, #2354). A removal is a few agent calls of 10 s each, so
 * a claim stamped as it's made doesn't come near CLAIM_LAPSE_MS while its removal runs.
 */
export async function finishRunRetire(runId: string, claimedAt: Date): Promise<void> {
  const { count } = await prisma.automationRun.updateMany({ where: { id: runId, retiredAt: claimedAt }, data: { workstreamId: null, keptAt: null, retireFailures: 0, retireError: null } });
  if (count === 0) {
    // The worktree is gone all the same, so the keep goes with it rather than mark a run there's nothing left of.
    console.error(`[AUTOMATION] run ${runId}: a keep took over a lapsed retire claim before its removal finished`);
    await prisma.automationRun.update({ where: { id: runId }, data: { workstreamId: null, keptAt: null, retireFailures: 0, retireError: null } });
  }
}

/** Keep a run in its project, unless a live claim holds it (a lapsed one is taken over). False: it's being retired. */
export async function keepRun(runId: string, now: Date): Promise<boolean> {
  const { count } = await prisma.automationRun.updateMany({
    where: { id: runId, workstreamId: { not: null }, ...retirableClaim(now) },
    data: { keptAt: now, retiredAt: null },
  });
  return count === 1;
}
