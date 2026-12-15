/**
 * One token-usage scan of a box just before it stops or hibernates, so the
 * last few minutes of its sessions reach the ledger now instead of on its
 * next start (the sampler scans each user every 5 minutes, and only boxes
 * whose agent is connected).
 *
 * It runs while the box is still `ready`, before anything marks it going
 * down, so the box's activity rule and the power sweep's stop timeout are
 * untouched by it (Devin on #2590):
 * - An owner's stop (routes/instances.ts powerBoxRow) runs it before its
 *   cloud-session check, so that check still comes right before the stop is
 *   claimed, and a session placed on the box during the scan is refused as busy.
 * - The lifecycle sweep's idle park (./boxLifecycle.ts considerBox) runs it
 *   before its last idle and busy recheck.
 * - Both tell requestPower not to scan again (`stopScanDone`). Any other stop
 *   (the 60-day refresh's) is scanned by requestPower (./boxPower.ts) before
 *   its guarded status write. A resize's own stop isn't scanned: its callers
 *   checked for cloud sessions first, and the box is back within minutes.
 * In every case a box that changed during the scan (a keystroke on an idle
 * park, a terminate) turns into PowerRequestConflict as before, and the
 * power sweep's timeout clock starts at the write, never during a scan.
 *
 * Behind box-stop-usage-scan-enabled (backend/src/flags.ts), off by default.
 * The flag is read for the owner's and the box's keys only, with no database
 * lookup, so off costs one in-memory evaluation. A box whose agent isn't
 * connected as its owner's isn't even that: preStopScan answers null at once
 * and the caller awaits nothing.
 *
 * Best effort and bounded: the flag read and the scan share one deadline,
 * PRE_STOP_SCAN_TIMEOUT_MS. The scan is the sampler's own run for the owner
 * (runUserScan: the same RPC, resolver and guarded ledger write as the
 * schedule's, over each of the owner's connected boxes, this one included; a
 * run already in flight is joined rather than doubled). A box that doesn't
 * answer in time stops anyway, with a warning; past the deadline no scan is
 * started, and one already running carries on in the background and writes
 * if the agent answers before EC2 takes the box down. It never rejects, so
 * it can never fail a stop.
 */
import type { Instance } from '@prisma/client';
import { getConnectedAgents } from './agentRegistry';
import { boolVariationForContext } from './featureFlags';

/** The release flag over the whole pre-stop scan, read for the owner and the box; off, a stop is as before. */
export const STOP_SCAN_FLAG = 'box-stop-usage-scan-enabled';

/**
 * How long a stop waits for its box's flag read and scan together. A warm
 * scan answers in a few seconds; the sampler gives a cold parse of a big
 * ~/.claude up to 60 s (RPC_TIMEOUT_MS), which is too long to hold an
 * owner's `box stop` or Stop button. 30 s catches the usual case and keeps
 * the request well inside the ALB's 60 s idle timeout.
 */
export const PRE_STOP_SCAN_TIMEOUT_MS = 30_000;

export type PreStopScanOutcome = 'scanned' | 'timeout' | 'failed' | 'off';

type BoxRef = Pick<Instance, 'id' | 'name' | 'userId' | 'kind'>;

/** Whether the box's own agent is connected, as its owner's: the only case a stop may scan. */
export function scansBeforeStop(box: BoxRef): boolean {
  if (!box.userId) return false;
  try {
    return getConnectedAgents().some(a => a.instanceId === box.id && a.userId === box.userId);
  } catch {
    return false;
  }
}

/**
 * The pre-stop step for a box, or null (synchronously) when there is none to
 * take: no owner, or its agent isn't connected as the owner's.
 */
export function preStopScan(box: BoxRef, timeoutMs = PRE_STOP_SCAN_TIMEOUT_MS): Promise<PreStopScanOutcome> | null {
  if (!scansBeforeStop(box)) return null;
  return scanBeforeStop(box, timeoutMs);
}

async function scanBeforeStop(box: BoxRef, timeoutMs: number): Promise<PreStopScanOutcome> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let expired = false;
  const step = (async (): Promise<PreStopScanOutcome> => {
    const context = { kind: 'multi', key: `${box.userId}:${box.id}`, user: box.userId!, box: box.id };
    if (!(await boolVariationForContext(STOP_SCAN_FLAG, context, false))) return 'off';
    // A flag read that answered after the deadline starts nothing: the stop has gone on without it.
    if (expired) return 'timeout';
    // Imported on use: the sampler pulls in the resolver and the ledger, which the power path doesn't otherwise need.
    const { runUserScan } = await import('./tokenUsageSampler');
    if (expired) return 'timeout';
    await runUserScan(box.userId!);
    return 'scanned';
  })();
  try {
    const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => { expired = true; resolve('timeout'); }, timeoutMs); });
    const outcome = await Promise.race([step, timeout]);
    if (outcome === 'timeout') {
      step.catch(() => {});
      console.warn(`[TOKEN-USAGE] ${box.name}: pre-stop scan timed out after ${timeoutMs / 1000}s; stopping anyway`);
    } else if (outcome === 'scanned') {
      console.log(`[TOKEN-USAGE] ${box.name}: pre-stop scan done in ${Date.now() - started}ms`);
    }
    return outcome;
  } catch (err) {
    console.warn(`[TOKEN-USAGE] ${box.name}: pre-stop scan failed (${err instanceof Error ? err.message : String(err)}); stopping anyway`);
    return 'failed';
  } finally {
    if (timer) clearTimeout(timer);
  }
}
