/**
 * The automation scheduler: leader work,
 * one pass a minute. Each pass times out runs past their limit, resolves
 * runs waiting for their box, enumerates the occurrences every enabled
 * automation has reached, admits each and starts a run, then retires the
 * worktrees of finished runs beyond keepRuns. Completion is not here: the
 * chat relay finishes a run when its turn ends (complete.ts).
 *
 * Two orchestrator processes can both run a pass during an overlap deploy;
 * the unique (automationId, scheduledFor, trigger) key on the run row is
 * what keeps one occurrence to one run. That holds across the triggers
 * release too: the new process enumerates schedule triggers, an older one
 * the automation's legacy columns (dual-written, triggerStore.ts), and both
 * key a run by its occurrence minute and `schedule`.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { instanceAgentTransport, isInstanceAgentConnected, sendForProject } from '../agentRegistry';
import { wakeAction } from '../agentMessages';
import { noteAutomationRunActivity } from '../boxActivity';
import { registerBoxBusyCheck } from '../boxLifecycle';
import { claimUpdateRunning } from '../claimUpdateGate';
import { PowerRequestConflict, requestPower } from '../boxPower';
import { CHAT_AUTO_CAPABILITY, CHAT_RUNNER_CAPABILITY, chatKeyFor } from '../chatRunner';
import { T3_CAPABILITY } from '../desktopAppFlag';
import { boolVariation } from '../featureFlags';
import { removeWorkstreamFor } from '../../routes/workstreams';
import { claimRunRetire, failRunRetire, finishRunRetire, MAX_RETIRE_FAILURES, releaseRunRetire, RETIRE_ERROR_MAX, retirableClaim, transientRetireFailure } from './runRetire';
import { admitRun, type AdmitDecision, type AdmitInput } from './admit';
import { noteFailedRun, pauseAutomation } from './alerts';
import { reportRun, settleInterruptedRun } from './complete';
import { WAIT_REASONS, webhookRunsLastHour } from './events';
import { onRunFinished } from './runFinished';
import { automationLimitsFor, type AutomationLimits } from './limits';
import { finishRunWithEvent, startNoticeSweep } from './notices';
import { startRun } from './runner';
import { checkoutForRun, eligibleAutomationBoxes, placeAutomationRun } from './placement';
import { runnerOutside } from './projectPlace';
import { lockProject } from '../projectAccess';
import { AUTO_RUN_BOX } from './placementSettings';
import { AUTOMATIONS_REWORK_FLAG } from './reworkFlag';
import { PROCESS_AUTOMATION_KIND } from './processKind';
import { stepRunMayStart } from '../agentProcesses/attempts';
import { prismaAttemptStore } from '../agentProcesses/attemptsPrisma';
import { agentProcessesEnabled } from '../agentProcessesFlag';
import { MAX_ENUMERATED, newestOccurrence, occurrenceMinute, occurrencesBetween, nextOccurrence } from './schedule';
import { FINISHED_RUN_STATES } from './store';
import { DEFAULT_SETTLE_SECONDS } from './triggers';

import { backfillScheduleTriggers, legacyColumns } from './triggerStore';
import { fireT3Hook, T3_AUTOMATION_KIND } from './t3Hook';
import { failRoot, rootSpan, traceSweep } from '../tracing/spans';

export const AUTOMATIONS_FLAG = 'automations-enabled';
export const TICK_MS = 60_000;
/** How long after an interrupt the turn gets to stop writing before its notes are pushed (agent INTERRUPT_GRACE_MS is 3 s). */
export const NOTES_PUSH_DELAY_MS = 5_000;

let timer: NodeJS.Timeout | null = null;
let ticking = false;

type Row = Prisma.AutomationGetPayload<{ include: { project: { include: { user: { select: { id: true; unixUsername: true; googleEmail: true; displayName: true; defaultAgentProvider: true; earlyAccess: true; earlyAccessOff: true } }; instance: true } } } }>;

const ROW_INCLUDE = {
  project: { include: { user: { select: { id: true, unixUsername: true, googleEmail: true, displayName: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } }, instance: true } },
} satisfies Prisma.AutomationInclude;

const isP2002 = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/**
 * Run-minutes the owner has spent today (UTC), live runs counted so far. A process's steps (its hidden automation,
 * kind `process`) and the owner's own automations are budgets of their own, each the daily limit: long steps don't
 * skip the owner's automations `budget`, nor those a process's steps.
 */
export async function dailyMinutesUsed(userId: string, now: Date, pool: 'automations' | 'process' = 'automations'): Promise<number> {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const kind = pool === 'process' ? PROCESS_AUTOMATION_KIND : { not: PROCESS_AUTOMATION_KIND };
  const rows = await prisma.automationRun.findMany({
    where: { automation: { userId, kind }, startedAt: { gte: dayStart } },
    select: { startedAt: true, finishedAt: true, state: true },
  });
  let ms = 0;
  for (const r of rows) {
    if (!r.startedAt) continue;
    const end = r.finishedAt ?? (r.state === 'running' ? now : r.startedAt);
    ms += Math.max(0, end.getTime() - r.startedAt.getTime());
  }
  return Math.round(ms / 60_000);
}

async function previousLive(automationId: string, exceptRunId: string | null, trigger?: Prisma.AutomationRunWhereInput['trigger']): Promise<boolean> {
  return (await prisma.automationRun.count({ where: { automationId, state: { in: ['pending', 'running'] }, ...(exceptRunId ? { id: { not: exceptRunId } } : {}), ...(trigger ? { trigger } : {}) } })) > 0;
}

const boxContext = (a: Row) => (a.project.instance ? { id: a.project.instance.id, name: a.project.instance.name, kind: a.project.instance.kind } : null);

/** Whether this automation's owner has the flag on for the box the run lands on (the home box until placement picks one). */
async function flagOn(a: Row, box = boxContext(a)): Promise<boolean> {
  // A process's hidden automation runs under the process's own flag, not automations-enabled.
  if (a.kind === PROCESS_AUTOMATION_KIND) return agentProcessesEnabled(a.project.user, box);
  return boolVariation(AUTOMATIONS_FLAG, a.project.user, false, box);
}

/**
 * Whether this run may start a stopped or hibernated box: the automation's
 * wakeBox says so, or (automations-rework-enabled) it is a Run now. The click
 * is the owner asking for the run now, so it wakes the box even for an
 * automation whose scheduled runs skip while it sleeps. The row's
 * trigger, not the caller, says which, so a manual run left pending by Run
 * now is still one on the sweep's later ticks (resolvePending).
 */
async function wakesBox(a: Row, trigger: string): Promise<boolean> {
  if (a.wakeBox) return true;
  if (trigger !== 'manual') return false;
  return boolVariation(AUTOMATIONS_REWORK_FLAG, a.project.user, false, boxContext(a));
}

function runnerCapable(instanceId: string, tier: string): boolean {
  const caps = instanceAgentTransport(instanceId)?.capabilities ?? [];
  if (!caps.includes(CHAT_RUNNER_CAPABILITY)) return false;
  return tier === 'full' ? caps.includes(CHAT_AUTO_CAPABILITY) : true;
}

/** A project's checkout still being made: a run due meanwhile waits for it (admit.ts setupReady). */
const SETTING_UP = new Set(['pending', 'cloning']);

/**
 * How long a run's placement claim (placementClaimedAt) is trusted. The claim
 * spans one resolution: Auto's box pick or a checkout's creation, both calls
 * that end in seconds and clear it. One left behind is a process that died
 * during them (a deploy, a crash), so after this a later tick clears it and
 * places the run again instead of waiting out pendingMinutes and skipping it.
 * Longer than the same call takes on a slow day, and inside the default
 * pendingMinutes (15).
 */
export const PLACEMENT_CLAIM_STALE_MS = 10 * 60_000;

/** What decideAndStart says: the admit decision, or a start that failed on the box. */
export type StartDecision = AdmitDecision | { kind: 'failed'; reason: string; error: string };

/** What admit reads for one run, or for the events a dispatch may turn into one (none yet: null). */
async function admitInputs(
  a: Row, limits: AutomationLimits, now: Date, run: { id: string; trigger: string } | null,
  placement?: {
    inst: Row['project']['instance']; needsPlacement: boolean; auto: boolean; checkout: { setupStatus: string } | null;
    previousLiveRun?: boolean; webhookRunLive?: boolean;
  },
): Promise<AdmitInput> {
  const inst = placement ? placement.inst : a.project.instance;
  const needsPlacement = placement?.needsPlacement ?? false;
  const checkout = placement ? placement.checkout : a.project;
  return {
    // A paused automation still runs by hand (routes/automations.ts runNowFor): read off the row's trigger, so a Run
    // now left pending for its box isn't skipped `paused` by the sweep's later tick once the box is up. Not once its
    // creator is outside its team project, though: runNowFor refuses that, so a Run now left pending from before
    // they left skips `paused` too (projectPlace.ts runnerOutside).
    // A creator outside the project it's in stops every run, not only one by hand: a save that read them as a member
    // before a removal paused it can't let a scheduled or webhook run through.
    pausedReason: (await runnerOutside(a.userId, a.userProjectId)) ? 'runner_left' : run?.trigger === 'manual' ? null : a.pausedReason,
    flagOn: await flagOn(a, inst ? { id: inst.id, name: inst.name, kind: inst.kind } : boxContext(a)),
    // A scheduled or manual run is held back by another of those, and waits for a webhook run (a webhook run's events
    // wait for any live run, so the two kinds take turns instead of the occurrence being lost).
    previousLive: placement?.previousLiveRun ?? await previousLive(a.id, run?.id ?? null, run && run.trigger !== 'webhook' ? { not: 'webhook' } : undefined),
    webhookRunLive: placement?.webhookRunLive ?? (run && run.trigger !== 'webhook' ? await previousLive(a.id, run.id, 'webhook') : false),
    dailyMinutesUsed: await dailyMinutesUsed(a.userId, now, a.kind === PROCESS_AUTOMATION_KIND ? 'process' : 'automations'),
    boxWake: needsPlacement ? 'wait' : wakeAction(inst?.status === 'quarantined' || inst?.autoTerminatedAt ? null : inst?.status ?? null),
    boxConnected: !needsPlacement && inst?.status === 'ready' && isInstanceAgentConnected(inst.id),
    runnerCapable: inst ? (a.kind === T3_AUTOMATION_KIND ? t3Capable(inst.id) : runnerCapable(inst.id, a.tier)) : false,
    // An Auto run may start a parked box once placement picks it; before that the run waits (boxWake 'wait' above).
    wakeBox: (placement?.auto ?? false) || await wakesBox(a, run?.trigger ?? 'webhook'),
    setupReady: !checkout || !SETTING_UP.has(checkout.setupStatus),
    limits,
    ...(a.kind === PROCESS_AUTOMATION_KIND ? {
      concurrency: await processConcurrency(a, run?.id ?? null, inst?.id ?? null, limits),
      stepOver: run ? !(await stepRunMayStart(prismaAttemptStore, run.id)) : false,
    } : {}),
  };
}

/** A process step's slots (admit.ts `concurrency`): its automation's running runs, and the box's. */
async function processConcurrency(a: Row, runId: string | null, instanceId: string | null, limits: AutomationLimits, db: Prisma.TransactionClient = prisma): Promise<NonNullable<AdmitInput['concurrency']>> {
  const others = runId ? { id: { not: runId } } : {};
  const [liveRuns, boxLiveRuns] = await Promise.all([
    db.automationRun.count({ where: { automationId: a.id, state: 'running', ...others } }),
    instanceId
      ? db.automationRun.count({ where: { instanceId, state: 'running', automation: { userId: a.userId, kind: PROCESS_AUTOMATION_KIND }, ...others } })
      : Promise.resolve(0),
  ]);
  return { liveRuns, maxConcurrentRuns: a.maxConcurrentRuns ?? 1, boxLiveRuns, maxRunsPerBox: limits.maxRunsPerBox };
}

/**
 * Whether the process a step's run belongs to is suspended, read with the claim (admission read it earlier, before
 * placement and the checkout): a run claimed after a suspend would start a turn of a process that can't run. Read
 * through the run's automation (one per process, AgentProcess.automationId), not its attempt: the run is made before
 * its attempt is linked to it (backing.ts createRun), and a claim in between would read no attempt.
 */
export async function stepRunSuspendedAtClaim(tx: Pick<Prisma.TransactionClient, 'agentProcess'>, automationId: string): Promise<boolean> {
  const p = await tx.agentProcess.findUnique({ where: { automationId }, select: { suspendedAt: true } });
  return !!p?.suspendedAt;
}

/**
 * Claim a process step's run (pending → running) only while its slots are free, counted under the owner's advisory
 * lock in the caller's transaction, so two claims at once can't both take the last slot.
 */
async function claimProcessSlot(
  tx: Prisma.TransactionClient, a: Row, runId: string, instanceId: string, limits: AutomationLimits,
  where: Prisma.AutomationRunWhereInput, data: Prisma.AutomationRunUpdateManyMutationInput,
): Promise<{ count: number } | 'full' | 'over'> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`termag-process-slots:${a.userId}`}))`;
  if (await stepRunSuspendedAtClaim(tx, a.id)) return 'over';
  const c = await processConcurrency(a, runId, instanceId, limits, tx);
  if (c.liveRuns >= c.maxConcurrentRuns || c.boxLiveRuns >= c.maxRunsPerBox) return 'full';
  return tx.automationRun.updateMany({ where, data });
}

/**
 * Ask a parked box to start for an automation that may wake it. The wake is activity: the box
 * comes up with its idle clock restarted, so it isn't taken for one nobody touched since its
 * auto-park (noteAutomationRunActivity). A refusal (Insufficient capacity, most often) is counted
 * on the automation; a conflict is the box moving under us (another start, a terminate claim).
 */
async function wakeBoxFor(a: Row, inst: NonNullable<Row['project']['instance']>, now: Date, what: string): Promise<void> {
  try {
    await requestPower(inst, 'start', { startedBy: 'automation', andSet: { lastActivityAt: now } });
    console.log(`[AUTOMATION] ${a.project.name}: starting box ${inst.name} for ${what}`);
    if (a.boxStartFailures > 0) await clearBoxStartFailures(a.id);
  } catch (err) {
    console.warn(`[AUTOMATION] ${a.project.name}: could not start box ${inst.name}: ${(err as Error).message}`);
    if (!(err instanceof PowerRequestConflict)) await noteBoxStartFailure(a.id, (err as Error).message, now);
  }
}

/** A webhook run skipped for a wait reason: its events go back to the queue, in the write that skipped it. */
export async function giveBackEvents(tx: Prisma.TransactionClient, runId: string, reason: string): Promise<void> {
  // An event whose webhook was revoked or removed since the claim is not run: it is skipped, not queued.
  const run = await tx.automationRun.findUnique({ where: { id: runId }, select: { automationId: true } });
  if (run) {
    const live = await tx.automationTrigger.findMany({ where: { automationId: run.automationId, kind: 'webhook', revokedAt: null, secretHash: { not: null } }, select: { id: true } });
    await tx.automationEvent.updateMany({ where: { runId, OR: [{ triggerId: null }, { triggerId: { notIn: live.map(t => t.id) } }] }, data: { state: 'skipped', reason: 'revoked' } });
  }
  await tx.automationEvent.updateMany({ where: { runId, state: { not: 'skipped' } }, data: { state: 'queued', runId: null, reason } });
}

/** Decide one run row: start it, leave it pending, skip it, or report the start's failure. Exported for the route's Run now. */
export async function decideAndStart(a: Row, runId: string, limits: AutomationLimits, now: Date): Promise<StartDecision> {
  const run = await prisma.automationRun.findUnique({ where: { id: runId } });
  if (!run || run.state !== 'pending') return { kind: 'skip', reason: 'paused' };
  if (run.placementClaimedAt) {
    if (now.getTime() - run.placementClaimedAt.getTime() < PLACEMENT_CLAIM_STALE_MS) return { kind: 'pending', wake: false };
    // The process that took the claim is gone before it could finish (a deploy, a crash). Clear it so this
    // tick places the run again; guarded on the timestamp so two ticks race to release it, not to both place.
    // The pending wait restarts here too: the dead placement was never the box being slow, and the run needs
    // its own pendingMinutes to watch the box it lands on (a recovered checkout or boot). It restarts
    // pendingSince, NOT createdAt: createdAt orders the run in history (store.ts runView), and a recovery is
    // not a new run. One extension only, so a placement that keeps dying still expires (resolvePending).
    const pendingSince = run.pendingSince ?? now;
    const released = await prisma.automationRun.updateMany({
      where: { id: run.id, state: 'pending', placementClaimedAt: run.placementClaimedAt },
      data: { placementClaimedAt: null, pendingSince },
    });
    if (!released.count) return { kind: 'pending', wake: false };
    run.placementClaimedAt = null;
    run.pendingSince = pendingSince;
  }
  const auto = run.autoPlaced || (!run.instanceId && a.runBox === AUTO_RUN_BOX);
  const needsPlacement = auto && !run.instanceId;
  const pinned = run.instanceId ?? (auto ? null : a.runBox);
  const candidate = !pinned || pinned === a.project.instanceId
    ? a.project.instance
    : await prisma.instance.findFirst({ where: { id: pinned, userId: a.userId, autoTerminatedAt: null } });
  const inst = candidate?.userId && candidate.userId !== a.userId ? null : candidate;
  // A box just claimed from the warm pool is brought to this orchestrator's commit before its first launch
  // (claimUpdate.ts); until that ends its agent still advertises the old commit's capabilities, which would
  // skip a run for good as runner_outdated. Leave it pending and read the box again on a later tick.
  if (inst && !needsPlacement && claimUpdateRunning(inst.id)) return { kind: 'pending', wake: false };
  const checkout = run.executionProjectId
    ? await prisma.project.findFirst({ where: { id: run.executionProjectId, userId: a.userId, instanceId: inst?.id ?? null, archived: false } })
    : inst?.id === a.project.instanceId ? a.project : null;
  // A run placed on another box is admitted by that box's policy: the flag and the limits are read for the
  // owner and the box the run lands on (limits.ts). Before Auto picks one, the home box's stand in.
  if (inst && inst.id !== a.project.instanceId) limits = await automationLimitsFor(a.project.user, { id: inst.id, name: inst.name, kind: inst.kind });
  // Another live run holds this one (a webhook run, or any run beside one): keep it pending without
  // provisioning a box for it, and read the same values admit will.
  const processKind = a.kind === PROCESS_AUTOMATION_KIND;
  const previousLiveRun = processKind ? false : await previousLive(a.id, run.id, run.trigger !== 'webhook' ? { not: 'webhook' } : undefined);
  const webhookRunLive = processKind ? false : run.trigger !== 'webhook' ? await previousLive(a.id, run.id, 'webhook') : false;
  const decision = admitRun(await admitInputs(a, limits, now, run, { inst, needsPlacement, auto, checkout, previousLiveRun, webhookRunLive }));
  if (decision.kind !== 'skip' && needsPlacement && !previousLiveRun && !webhookRunLive) {
    const claimed = await prisma.automationRun.updateMany({
      where: { id: run.id, state: 'pending', instanceId: null, placementClaimedAt: null },
      data: { placementClaimedAt: now, autoPlaced: true },
    });
    if (!claimed.count) return { kind: 'pending', wake: false };
    let instanceId: string;
    try {
      const [owner, eligible] = await Promise.all([
        prisma.user.findUniqueOrThrow({ where: { id: a.userId } }), eligibleAutomationBoxes(a.projectId, a.tier),
      ]);
      instanceId = await placeAutomationRun(owner, a.project, run.id, eligible);
    } catch (err) {
      return failPlacement(a, run.id, err, now, limits, now);
    }
    // Only the claim this invocation took may be settled: a tick that recovered a stale claim owns the row now,
    // and this slower placer must not overwrite its placement.
    const placed = await prisma.automationRun.updateMany({ where: { id: run.id, state: 'pending', placementClaimedAt: now }, data: { instanceId, placementClaimedAt: null } });
    return placed.count ? decideAndStart(a, run.id, limits, now) : { kind: 'skip', reason: 'previous_running' };
  }
  if (decision.kind === 'skip') {
    // Only a row still pending is this decision's: another leader, or Run now
    // against resolvePending, may have claimed and started it meanwhile, and
    // a live turn's row must stay `running` for completion, the timeout and Stop.
    // A box_unavailable skip raises its event with the write (finishRunWithEvent); delivery tells the first of a streak.
    // A webhook run skipped for a wait gives its events back in the same write.
    const reason = decision.reason;
    const giveBack = run.trigger === 'webhook' && WAIT_REASONS.has(reason) ? (tx: Prisma.TransactionClient) => giveBackEvents(tx, run.id, reason) : undefined;
    const skipped = await finishRunWithEvent({ id: run.id, automationId: a.id }, { state: 'pending' }, { state: 'skipped', reason, finishedAt: now }, giveBack);
    if (skipped === 0) return { kind: 'skip', reason: 'previous_running' };
    if (decision.reason === 'box_gone' && !auto && !processKind) await pauseAutomation(a.id, 'box_gone', { runId: run.id, error: inst ? `${inst.name} is ${inst.status}` : 'no box' });
    console.log(`[AUTOMATION] ${a.project.user.unixUsername} ${a.project.name} ${run.scheduledFor.toISOString()} → skipped ${decision.reason}`);
    return decision;
  }
  // A run pinned to a concrete box (not Auto) lands on it: record that box now, so a later tick and the run's
  // history read the same destination. An Auto run is NOT pinned here: while it waits as `pending` behind a live
  // run (webhookRunLive), `inst` is only the home-box stand-in, and persisting it would read as a pin on the next
  // tick, ending Auto placement for good.
  if (inst && !run.instanceId && !needsPlacement && a.runBox && a.runBox !== AUTO_RUN_BOX) {
    const pinned = await prisma.automationRun.updateMany({
      where: { id: run.id, state: 'pending', instanceId: null }, data: { instanceId: inst.id },
    });
    if (!pinned.count) return { kind: 'pending', wake: false };
  }
  if (decision.kind === 'pending') {
    if (decision.wake && inst) await wakeBoxFor(a, inst, now, run.scheduledFor.toISOString());
    return decision;
  }
  if (!inst) return { kind: 'skip', reason: 'box_gone' };
  // The selected checkout must be ready before a turn claims the run.
  let target = checkout;
  if (!target) {
    const building = await prisma.automationRun.updateMany({
      where: { id: run.id, state: 'pending', instanceId: inst.id, executionProjectId: null, placementClaimedAt: null },
      data: { placementClaimedAt: now },
    });
    if (!building.count) return { kind: 'pending', wake: false };
    try {
      target = await checkoutForRun(a, a.project, inst);
      // Only the invocation holding this claim settles it: a stale claim recovered meanwhile owns the row.
      const pinned = await prisma.automationRun.updateMany({
        where: { id: run.id, state: 'pending', placementClaimedAt: now, OR: [{ instanceId: null }, { instanceId: inst.id }] },
        data: { executionProjectId: target.id, placementClaimedAt: null },
      });
      if (!pinned.count) return { kind: 'pending', wake: false };
    } catch (err) {
      return failPlacement(a, run.id, err, now, limits, now);
    }
    if (SETTING_UP.has(target.setupStatus)) return { kind: 'pending', wake: false };
  }
  if (target.id !== a.projectId && target.setupStatus === 'failed') {
    return failPlacement(a, run.id, new Error(target.setupError ?? 'The run checkout failed'), now, limits);
  }
  // Claim the start: `running` with startedAt before anything happens on the
  // box, so a second process does not start the same run.
  const claimWhere = { id: run.id, state: 'pending', OR: [{ instanceId: null }, { instanceId: inst.id }] };
  const claimData = { state: 'running', startedAt: now, instanceId: inst.id };
  // A process's slots are counted again under a lock as the run is claimed: steps admitted in parallel (a fetch
  // starts several at once, each kick deciding without waiting) would otherwise all see the same free slots.
  const claim = (db: Prisma.TransactionClient): Promise<{ count: number } | 'full' | 'over'> => processKind
    ? claimProcessSlot(db, a, run.id, inst.id, limits, claimWhere, claimData)
    : db.automationRun.updateMany({ where: claimWhere, data: claimData });
  // In a team project the creator's membership, and the pause a leave sets, are read again with the claim, under
  // the project's lock (projectMembers.ts removeMember takes it): a removal that committed after admission, while the
  // checkout was made, skips the run `paused` instead of starting it as someone outside the project, and so does
  // a leave and rejoin in that window for a scheduled or webhook run (a rejoin resumes nothing). The pause is read
  // as admitInputs reads it: a Run now by a member runs whatever the pause, as runNowFor allows it.
  const upId = a.userProjectId;
  const claimed = upId
    ? await prisma.$transaction(async tx => {
      await lockProject(tx, upId);
      // Before the creator and the pause: a step's run skipped for its process's suspension is `step_over`, which
      // settleRun hands back for the resume; `paused` would fail the step if the process were resumed first.
      if (processKind && await stepRunSuspendedAtClaim(tx, a.id)) return 'over' as const;
      if (await runnerOutside(a.userId, upId, tx)) return null;
      const pausedReason = (await tx.automation.findUnique({ where: { id: a.id }, select: { pausedReason: true } }))?.pausedReason ?? null;
      if (pausedReason && run.trigger !== 'manual') return null;
      return claim(tx);
    })
    : processKind ? await prisma.$transaction(claim) : await claim(prisma);
  if (claimed === null) {
    const skipped = await finishRunWithEvent({ id: run.id, automationId: a.id }, { state: 'pending' }, { state: 'skipped', reason: 'paused', finishedAt: now });
    if (skipped === 0) return { kind: 'skip', reason: 'previous_running' };
    console.log(`[AUTOMATION] ${a.project.user.unixUsername} ${a.project.name} ${run.scheduledFor.toISOString()} → skipped paused at the claim`);
    return { kind: 'skip', reason: 'paused' };
  }
  if (claimed === 'over') {
    // Its process was suspended after admission: the run ends, and its step is handed back for the resume (settleRun).
    const skipped = await finishRunWithEvent({ id: run.id, automationId: a.id }, { state: 'pending' }, { state: 'skipped', reason: 'step_over', finishedAt: now });
    return { kind: 'skip', reason: skipped === 0 ? 'previous_running' : 'step_over' };
  }
  if (claimed === 'full') return { kind: 'pending', wake: false };
  if (claimed.count === 0) return { kind: 'skip', reason: 'previous_running' };
  // A run is the box in use: its idle window counts from here (and from its
  // end, complete.ts), and the busy check holds the box in between. A t3
  // run uses the box too: its webhook call is the run.
  await noteAutomationRunActivity(inst.id, now);
  if (a.boxStartFailures > 0) await clearBoxStartFailures(a.id);
  if (a.kind === T3_AUTOMATION_KIND) return startT3Run(a, run, inst, limits);
  const outcome = await startRun({
    automation: a, run: { ...run, state: 'running', startedAt: now, instanceId: inst.id, executionProjectId: target.id === a.projectId ? null : target.id },
    project: { id: target.id, name: target.name, userId: a.project.userId, instanceId: inst.id, repoDefaultBranch: target.repoDefaultBranch ?? a.project.repoDefaultBranch, chatTrustedAt: a.project.chatTrustedAt },
    automationName: a.project.name,
    owner: a.project.user, box: { id: inst.id, hostHome: inst.hostHome },
  });
  if (outcome.kind === 'failed') {
    const skip = outcome.reason === 'runner_outdated';
    // Only a row still running is ours to fail: a fast turn may have ended
    // (and completion written the row) before the send's error came back.
    // An older runner is a wait for a webhook run: its events go back to the queue with the write.
    const giveBack = skip && run.trigger === 'webhook' ? (tx: Prisma.TransactionClient) => giveBackEvents(tx, run.id, 'runner_outdated') : undefined;
    const failed = await finishRunWithEvent({ id: run.id, automationId: a.id }, { state: 'running' },
      { state: skip ? 'skipped' : 'failed', reason: outcome.reason, summary: outcome.error, finishedAt: new Date() }, giveBack);
    if (failed > 0) {
      if (!skip) await noteFailure(a, limits, { id: run.id, reason: outcome.reason });
      console.warn(`[AUTOMATION] ${a.project.name} ${run.scheduledFor.toISOString()} → ${skip ? 'skipped' : 'failed'} ${outcome.reason}: ${outcome.error}`);
      // No turn, so no turn-end: the channel hears about a failed launch from here.
      if (!skip) await reportRun(run.id).catch(err => console.warn(`[AUTOMATION] ${a.project.name}: report failed: ${(err as Error).message}`));
    } else if (outcome.reason !== 'interrupted') {
      // Completion finished the row first (a fast turn): the start stands.
      return { kind: 'start' };
    }
    // 'interrupted': Stop or the timeout sweep finished the row before the brief went out (runner.ts).
    return skip ? { kind: 'skip', reason: 'runner_outdated' } : { kind: 'failed', reason: outcome.reason, error: outcome.error };
  }
  // The run's workstream link is the runner's, written before the brief went
  // out, and the occurrence's trigger was advanced by startDue before the row was made.
  return { kind: 'start' };
}

/** `claim`: the placement claim this failure belongs to, so a claim another tick recovered is not failed by it. */
async function failPlacement(a: Row, runId: string, err: unknown, now: Date, limits: AutomationLimits, claim: Date | null = null): Promise<StartDecision> {
  const error = (err as Error).message;
  const changed = await finishRunWithEvent({ id: runId, automationId: a.id }, { state: 'pending', ...(claim ? { placementClaimedAt: claim } : {}) },
    { state: 'failed', reason: 'launch', summary: error, finishedAt: now });
  if (changed > 0) {
    await noteFailure(a, limits, { id: runId, reason: 'launch' });
    await reportRun(runId).catch(err => console.warn(`[AUTOMATION] ${a.project.name}: report failed: ${(err as Error).message}`));
  }
  return { kind: 'failed', reason: 'launch', error };
}

/**
 * A wake EC2 refused (Insufficient capacity, most often): counted on the
 * automation, with when the streak began and the last error, so its page and
 * `automation show` say "couldn't start its box N times since …" instead of
 * a log line only. The next start that takes clears it.
 */
async function noteBoxStartFailure(automationId: string, error: string, now: Date): Promise<void> {
  try {
    await prisma.automation.update({ where: { id: automationId }, data: { boxStartFailures: { increment: 1 }, boxStartError: error.slice(0, 500) } });
    await prisma.automation.updateMany({ where: { id: automationId, boxStartFailingSince: null }, data: { boxStartFailingSince: now } });
  } catch (err) {
    console.warn(`[AUTOMATION] ${automationId}: could not record the failed start:`, (err as Error).message);
  }
}

async function clearBoxStartFailures(automationId: string): Promise<void> {
  await prisma.automation.update({ where: { id: automationId }, data: { boxStartFailures: 0, boxStartFailingSince: null, boxStartError: null } })
    .catch(err => console.warn(`[AUTOMATION] ${automationId}: could not clear the failed starts:`, (err as Error).message));
}

function t3Capable(instanceId: string): boolean {
  return (instanceAgentTransport(instanceId)?.capabilities ?? []).includes(T3_CAPABILITY);
}

/**
 * A t3 automation's run (services/automations/t3Hook.ts): one call to its T3
 * task's webhook on the box. T3 starts the thread and keeps no run record
 * termag can read, so the run is done once T3 has the request, and its row
 * says so; the thread is the box's to show.
 */
async function startT3Run(
  a: Row, run: { id: string; trigger: string; scheduledFor: Date }, inst: { id: string; name: string }, limits: AutomationLimits,
): Promise<StartDecision> {
  const outcome = await fireT3Hook(a.project.user, inst.id, a.id, {
    termag: { automation: a.project.name, trigger: run.trigger, scheduledFor: run.scheduledFor.toISOString(), runId: run.id },
  });
  if (outcome.kind === 'wait') {
    // Up but not serving yet (a woken box's t3 server starting): back to pending,
    // which the next tick retries until pendingMinutes, as when the agent isn't connected yet.
    await prisma.automationRun.updateMany({ where: { id: run.id, state: 'running' }, data: { state: 'pending', startedAt: null, instanceId: null } });
    console.log(`[AUTOMATION] ${a.project.name} ${run.scheduledFor.toISOString()} → waiting: ${outcome.error}`);
    return { kind: 'pending', wake: false };
  }
  const finishedAt = new Date();
  const report = () => reportRun(run.id).catch(err => console.warn(`[AUTOMATION] ${a.project.name}: report failed: ${(err as Error).message}`));
  if (outcome.kind === 'started') {
    const done = await finishRunWithEvent({ id: run.id, automationId: a.id }, { state: 'running' }, { state: 'done', summary: `Started its T3 task on ${inst.name}`, finishedAt });
    if (done > 0) {
      await prisma.automation.update({
        where: { id: a.id },
        // The occurrence's trigger (and the legacy columns from it) was advanced by startDue before the row was made.
        data: { consecutiveFailures: 0 },
      });
      console.log(`[AUTOMATION] ${a.project.name} ${run.scheduledFor.toISOString()} → started T3 task ${a.t3TaskId ?? '?'} on ${inst.name}${outcome.deliveryId ? ` (delivery ${outcome.deliveryId})` : ''}`);
      await report();
    }
    return { kind: 'start' };
  }
  const failed = await finishRunWithEvent({ id: run.id, automationId: a.id }, { state: 'running' }, { state: 'failed', reason: outcome.reason, summary: outcome.error, finishedAt });
  if (failed > 0) {
    // A task that is gone fails every later run the same way: pause now, not after three.
    if (outcome.pause) await pauseAutomation(a.id, outcome.reason, { runId: run.id, error: outcome.error });
    else await noteFailure(a, limits, { id: run.id, reason: outcome.reason });
    console.warn(`[AUTOMATION] ${a.project.name} ${run.scheduledFor.toISOString()} → failed ${outcome.reason}: ${outcome.error}`);
    await report();
  }
  return { kind: 'failed', reason: outcome.reason, error: outcome.error };
}

function noteFailure(a: Pick<Row, 'id' | 'consecutiveFailures' | 'kind'>, limits: AutomationLimits, run: { id: string; reason: string | null }): Promise<void> {
  // A process's steps fail through the engine (retries, then an incident), never by pausing its hidden automation:
  // a pause would skip every later step of every instance (services/agentProcesses/attempts.ts).
  if (a.kind === PROCESS_AUTOMATION_KIND) return Promise.resolve();
  return noteFailedRun(a.id, a.consecutiveFailures, limits.pauseAfterFailures, run);
}

/** The owner's and box's real flag contexts for an automation whose row was read without them. */
async function limitsForAutomation(userId: string, instanceId: string | null): Promise<AutomationLimits> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, unixUsername: true, googleEmail: true, displayName: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } });
  const box = instanceId ? await prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }) : null;
  return automationLimitsFor(user ?? { id: userId, unixUsername: '', googleEmail: '', displayName: '', defaultAgentProvider: '' }, box);
}

/**
 * Step 1: runs past their time limit are failed and interrupted, in that
 * order. The interrupt ends the turn, and the relay's completion would
 * otherwise race this write and record `interrupted` (or `done`, with a
 * result frame already in) in place of `timeout`; completion checks the
 * state before writing, so a row already failed here is left alone.
 */
export async function timeOutRuns(now: Date): Promise<number> {
  const running = await prisma.automationRun.findMany({
    where: { state: 'running', startedAt: { not: null } },
    include: { automation: { include: { project: { select: { id: true, name: true, userId: true, instanceId: true } } } }, workstream: { select: { id: true } } },
  });
  let n = 0;
  for (const r of running) {
    const limitMs = r.automation.maxRunMinutes * 60_000;
    if (!r.startedAt || now.getTime() - r.startedAt.getTime() < limitMs) continue;
    const p = r.automation.project;
    // One run's trouble must not keep the sweep from the others.
    try {
    const updated = await finishRunWithEvent({ id: r.id, automationId: r.automationId }, { state: 'running' },
      { state: 'failed', reason: 'timeout', finishedAt: now, summary: `stopped after ${r.automation.maxRunMinutes} minutes` });
    if (updated === 0) continue; // finished on its own meanwhile
    await noteAutomationRunActivity(r.instanceId, now);
    const runBox = r.instanceId ?? p.instanceId;
    if (r.workstream && runBox) {
      await sendForProject({ userId: p.userId, instanceId: runBox }, 'chat-interrupt', { chatKey: chatKeyFor(r.executionProjectId ?? p.id, r.workstream.id) }, 10_000)
        .catch(err => console.warn(`[AUTOMATION] ${p.name}: interrupt failed: ${(err as Error).message}`));
    }
    n++;
    const limits = await limitsForAutomation(r.automation.userId, runBox);
    await noteFailure(r.automation, limits, { id: r.id, reason: 'timeout' });
    console.warn(`[AUTOMATION] ${p.name} ${r.scheduledFor.toISOString()} → failed timeout`);
    // This sweep owns the run's end: its notes push takes its place in the
    // queue now, before startDue below can start the next run's pull, and
    // the push and the branch summary and report happen once the interrupt
    // has stopped the turn's writes (complete.ts settleInterruptedRun); a
    // snapshot taken now would keep the turn's in-flight state as Changes.
    await settleInterruptedRun(r.id, NOTES_PUSH_DELAY_MS);
    } catch (err) {
      console.error(`[AUTOMATION] ${p.name}: timing out run ${r.id} failed:`, (err as Error).message);
    }
  }
  return n;
}

/**
 * Step 2: pending runs whose box is now up start; ones that waited too long
 * are skipped. A run left pending by an automation that has since been
 * disabled or whose project was archived is skipped too: startDue filtered
 * on those when it made the row, and the wake must not undo the owner's
 * change (a manual run goes through the route, not here).
 */
export async function resolvePending(now: Date): Promise<void> {
  const rows = await prisma.automationRun.findMany({ where: { state: 'pending' }, select: { id: true, automationId: true, createdAt: true, pendingSince: true, trigger: true, instanceId: true, executionProjectId: true, placementClaimedAt: true } });
  for (const r of rows) {
    // One run's trouble must not keep the sweep from the others.
    try {
    const a = await prisma.automation.findUnique({ where: { id: r.automationId }, include: ROW_INCLUDE });
    if (!a) continue;
    // A Run now is the owner's own, and runs with the schedule off (routes/automations.ts): only archiving drops it.
    if ((!a.enabled && r.trigger !== 'manual') || a.project.archived) {
      await prisma.automationRun.updateMany({ where: { id: r.id, state: 'pending' }, data: { state: 'skipped', reason: 'disabled', finishedAt: now } });
      console.log(`[AUTOMATION] ${a.project.name}: skipped a pending run; the automation was ${a.project.archived ? 'archived' : 'disabled'} while it waited`);
      continue;
    }
    const homeBox = a.project.instance ? { id: a.project.instance.id, name: a.project.instance.name, kind: a.project.instance.kind } : null;
    // The timeout is the destination's, as admission is: the run's persisted box, then a concrete pin, else home
    // (Auto before it has placed). A pin whose box is gone falls back to home; the run then skips box_gone anyway.
    const pinned = r.instanceId ?? (a.runBox && a.runBox !== AUTO_RUN_BOX ? a.runBox : null);
    const destination = pinned && pinned !== a.project.instanceId
      ? await prisma.instance.findFirst({ where: { id: pinned, userId: a.userId }, select: { id: true, name: true, kind: true } })
      : homeBox;
    const limits = await automationLimitsFor(a.project.user, destination ?? homeBox);
    // A live placement claim is a placement in flight: never expire the run mid-provision, or the sweep
    // would skip it as box_unavailable while a box or checkout is being made for it.
    const freshClaim = !!r.placementClaimedAt && now.getTime() - r.placementClaimedAt.getTime() < PLACEMENT_CLAIM_STALE_MS;
    // A stale claim is a process that died mid-placement, not a run that waited for its box: decide it
    // (which releases the claim) rather than skipping it for having aged out while stuck. The release restarts
    // the wait once (pendingSince); after that the clock runs from pendingSince, so a placement that keeps
    // dying does not extend the run's wait forever.
    const extendable = !r.pendingSince && !!r.placementClaimedAt;
    const pendingSince = r.pendingSince ?? r.createdAt;
    let expired = !freshClaim && !extendable && now.getTime() - pendingSince.getTime() > limits.pendingMinutes * 60_000;
    // A process step queued for a slot (its automation's or its box's, admit.ts concurrency) is waiting its turn, not for
    // a box to come up: behind long steps that can outlast pendingMinutes, and it is decided as slots free.
    if (expired && a.kind === PROCESS_AUTOMATION_KIND) {
      const c = await processConcurrency(a, r.id, destination?.id ?? null, limits);
      if (c.liveRuns >= c.maxConcurrentRuns || c.boxLiveRuns >= c.maxRunsPerBox) expired = false;
    }
    if (expired) {
      // A box that's up, on a checkout still being set up: said as that, with no sleeping-box event (admit.ts setupReady).
      // The box read here is the run's destination, as the timeout above is: a remote run is not the home box's to watch.
      const instanceId = destination?.id ?? null;
      const checkout = r.executionProjectId
        ? await prisma.project.findUnique({ where: { id: r.executionProjectId }, select: { setupStatus: true } })
        : instanceId === a.project.instanceId ? a.project : null;
      if (instanceId && checkout && isInstanceAgentConnected(instanceId) && SETTING_UP.has(checkout.setupStatus)) {
        // A webhook run's events go back to the queue in the same write: the next dispatch retries once setup finishes.
        const giveBackSetup = r.trigger === 'webhook' ? (tx: Prisma.TransactionClient) => giveBackEvents(tx, r.id, 'checkout_pending') : undefined;
        const skippedSetup = await finishRunWithEvent({ id: r.id, automationId: a.id }, { state: 'pending' }, { state: 'skipped', reason: 'checkout_pending', finishedAt: now }, giveBackSetup);
        if (skippedSetup > 0) console.log(`[AUTOMATION] ${a.project.name}: skipped checkout_pending after ${limits.pendingMinutes} min pending`);
        continue;
      }
      // The timeout is for a box that is not up, and for a T3 task whose server never became ready. A chat run on a box that
      // is up is decided now instead: admit keeps it pending while a webhook run is live and starts it when that run is over.
      if (!destination || !isInstanceAgentConnected(destination.id) || a.kind === T3_AUTOMATION_KIND) {
        // The skip and its event in one write: only the process whose skip took raises it.
        // A webhook run's events go back to the queue in the same write: the next dispatch wakes the box again, or waits.
        const giveBack = r.trigger === 'webhook' ? (tx: Prisma.TransactionClient) => giveBackEvents(tx, r.id, 'box_unavailable') : undefined;
        const skipped = await finishRunWithEvent({ id: r.id, automationId: a.id }, { state: 'pending' }, { state: 'skipped', reason: 'box_unavailable', finishedAt: now }, giveBack);
        if (skipped > 0) console.log(`[AUTOMATION] ${a.project.name}: skipped box_unavailable after ${limits.pendingMinutes} min pending`);
        continue;
      }
    }
    await decideAndStart(a, r.id, limits, now).catch(err => console.error(`[AUTOMATION] ${a.project.name}: pending run failed:`, (err as Error).message));
    } catch (err) {
      console.error(`[AUTOMATION] pending run ${r.id} failed:`, (err as Error).message);
    }
  }
}

/**
 * Step 3: for every schedule trigger of an enabled automation that is due,
 * the occurrences since the last one it enumerated (or since the automation
 * was last saved, for a new one), newest last. Over all of an automation's
 * due triggers, the newest occurrence becomes a pending run and the rest are
 * recorded as missed. Two triggers of one automation that fire in the same
 * minute make one run: the run is keyed by the minute.
 * Each trigger's advance is written back to the automation's legacy columns
 * (triggerStore.ts), which an older orchestrator still schedules from.
 */
export async function startDue(now: Date): Promise<number> {
  const due = await prisma.automationTrigger.findMany({
    where: { kind: 'schedule', nextRunAt: { lte: now }, automation: { enabled: true, pausedReason: null, project: { archived: false } } },
    include: { automation: { include: { ...ROW_INCLUDE, triggers: true } } },
  });
  let started = 0;
  // The automation's triggers as this pass has left them, for its legacy columns.
  const seen = new Map<string, Array<(typeof due)[number]['automation']['triggers'][number]>>();
  const advance = async (t: (typeof due)[number], data: { nextRunAt: Date | null; lastOccurrence?: Date }) => {
    await prisma.automationTrigger.update({ where: { id: t.id }, data });
    const rows = (seen.get(t.automationId) ?? t.automation.triggers).map(x => (x.id === t.id ? { ...x, ...data } : x));
    seen.set(t.automationId, rows);
    // A pass moves the cursors only, and only while the row still holds the schedule this pass read:
    // an older orchestrator's save in between changed schedule and timezone, and the next backfill
    // takes that save onto the trigger, so writing this pass's copy back would undo it.
    const legacy = legacyColumns(rows);
    await prisma.automation.updateMany({
      where: { id: t.automationId, schedule: legacy.schedule, timezone: legacy.timezone },
      data: { nextRunAt: legacy.nextRunAt, lastOccurrence: legacy.lastOccurrence },
    });
  };
  // One automation's due triggers together: their occurrences are one union, so the newest of
  // them all is the run and every older one is missed, whichever trigger it belongs to. (One
  // trigger at a time, a trigger's missed row could take the minute another's run needed.)
  const byAutomation = new Map<string, Array<(typeof due)[number]>>();
  for (const t of due) byAutomation.set(t.automationId, [...(byAutomation.get(t.automationId) ?? []), t]);
  for (const group of byAutomation.values()) {
    const a = group[0].automation;
    try {
      const owed: Array<{ t: (typeof due)[number]; next: Date | null; newest: Date }> = [];
      const all = new Map<number, Date>();
      for (const t of group) {
        if (!t.cron || !t.timezone) continue;
        const from = t.lastOccurrence ?? a.updatedAt;
        const occurrences = occurrencesBetween(t.cron, t.timezone, from, now).map(occurrenceMinute);
        const next = nextOccurrence(t.cron, t.timezone, now);
        if (occurrences.length === 0) {
          await advance(t, { nextRunAt: next });
          continue;
        }
        // A list cut off at MAX_ENUMERATED holds only the oldest occurrences of a
        // long gap: the run is the newest one due, found separately, and the
        // cut-off list is only what is recorded as missed.
        const truncated = occurrences.length >= MAX_ENUMERATED;
        const newest = truncated
          ? occurrenceMinute(newestOccurrence(t.cron, t.timezone, from, now) ?? occurrences[occurrences.length - 1])
          : occurrences[occurrences.length - 1];
        for (const o of [...occurrences, newest]) all.set(o.getTime(), o);
        owed.push({ t, next, newest });
      }
      if (owed.length === 0) continue;
      const newest = owed.reduce((m, o) => (o.newest.getTime() > m.getTime() ? o.newest : m), owed[0].newest);
      for (const missed of [...all.values()].filter(o => o.getTime() < newest.getTime()).sort((x, y) => x.getTime() - y.getTime())) {
        await prisma.automationRun.create({ data: { automationId: a.id, trigger: 'schedule', scheduledFor: missed, state: 'skipped', reason: 'missed', finishedAt: now } })
          .catch(err => { if (!isP2002(err)) throw err; });
      }
      let run;
      try {
        run = await prisma.automationRun.create({ data: { automationId: a.id, trigger: 'schedule', scheduledFor: newest, state: 'pending' } });
      } catch (err) {
        if (!isP2002(err)) throw err;
        run = null; // another process made this occurrence's row first: it owns it
      }
      for (const o of owed) await advance(o.t, { nextRunAt: o.next, lastOccurrence: o.newest });
      if (!run) continue;
      const box = a.project.instance ? { id: a.project.instance.id, name: a.project.instance.name, kind: a.project.instance.kind } : null;
      const limits = await automationLimitsFor(a.project.user, box);
      const fresh = await prisma.automation.findUnique({ where: { id: a.id }, include: ROW_INCLUDE });
      if (!fresh) continue;
      const decision = await decideAndStart(fresh, run.id, limits, now);
      if (decision.kind === 'start') started++;
    } catch (err) {
      console.error(`[AUTOMATION] ${a.project.name}: occurrence failed:`, (err as Error).message);
    }
  }
  return started;
}

/**
 * Step 4: finished runs beyond keepRuns lose their worktree (git's own refusals stand; the row stays). A refusal of the
 * worktree itself is counted on the run (retireFailures) and its error kept (retireError); after MAX_RETIRE_FAILURES in
 * a row the sweep stops asking, and the error is logged when it first fails, when it changes and when the sweep gives
 * up, not every tick. A failure that may clear by itself (the box away, a removal that timed out, a continuation or chat
 * turn still holding the checkout) is released uncounted and retried next tick (transientRetireFailure). A box whose
 * agent isn't connected (parked, starting, away) is left for a tick when it is: no claim, no count.
 */
export async function retireBeyondKeep(now: Date): Promise<number> {
  const automations = await prisma.automation.findMany({
    // A process's sessions outlive their runs (a keyed session's later steps are turns in the same workstream), so
    // its hidden automation's worktrees are not retired by keepRuns.
    where: { project: { archived: false }, kind: { not: PROCESS_AUTOMATION_KIND } },
    select: { id: true, keepRuns: true, userId: true, projectId: true, project: { select: { name: true, instanceId: true } } },
  });
  let retired = 0;
  for (const a of automations) {
    // A kept run (keptAt, Keep in project) is the owner's to keep: never retired, and not counted toward
    // keepRuns. Read here before anything writes it, so a rollback past its writer still keeps what was kept.
    const extra = await prisma.automationRun.findMany({
      // A run's worktree with a message still held for it (chatGate.ts) isn't removed: that would delete the message
      // with it (Devin, #2296). It goes on a later pass, once the message has gone in.
      where: { automationId: a.id, state: { in: [...FINISHED_RUN_STATES] }, workstreamId: { not: null }, keptAt: null, workstream: { chatHeldMessages: { none: {} } }, ...retirableClaim(now) },
      orderBy: { createdAt: 'desc' },
      skip: a.keepRuns,
      select: { id: true, workstreamId: true, retireFailures: true, retireError: true, executionProjectId: true, workstream: { select: { project: { select: { instanceId: true } } } } },
    });
    // A launch recorded as skipped (runner_outdated, a send that never took)
    // never ran, so it does not count toward keepRuns; one still linked to a
    // workstream is a worktree whose discard git refused, and is retried here.
    const strays = await prisma.automationRun.findMany({
      where: { automationId: a.id, state: 'skipped', workstreamId: { not: null }, keptAt: null, ...retirableClaim(now) },
      select: { id: true, workstreamId: true, retireFailures: true, retireError: true, executionProjectId: true, workstream: { select: { project: { select: { instanceId: true } } } } },
    });
    // One given up on after its failures is filtered here, not in the query: excluded there, it would shift
    // keepRuns' skip and retire a newer run in its place.
    for (const r of [...extra, ...strays].filter(r => (r.retireFailures ?? 0) < MAX_RETIRE_FAILURES)) {
      // A run's checkout lives in its workstream's project, which may be an execution box other than the
      // automation's home project (placement.ts). Check that box, not the home one: a parked home box must not
      // leave retirable worktrees on a connected run box, and a connected home box must not claim runs whose
      // own box is away (removeWorkstreamFor would answer 503 every tick).
      const boxInstanceId = r.workstream?.project.instanceId;
      if (boxInstanceId && !isInstanceAgentConnected(boxInstanceId)) continue;
      // Claimed first (runRetire.ts): a Keep in project after the read above wins the row, and the run is skipped
      // (Devin, #2354). Only the claim's conditional update is new; what's read and removed is as before.
      // Stamped as it's made, not with the tick's start: a long sweep's later claims would otherwise look lapsed.
      const claimedAt = new Date();
      if (!(await claimRunRetire(r.id, claimedAt))) continue;
      const result = await removeWorkstreamFor({ id: a.userId } as Express.User, r.executionProjectId ?? a.projectId, r.workstreamId!, { force: false }).catch(err => ({ status: 500, body: { error: (err as Error).message }, transient: true }));
      if (result.status < 300 || result.status === 404) {
        await finishRunRetire(r.id, claimedAt);
        retired++;
        continue;
      }
      const error = (result.body as { error?: string }).error ?? `status ${result.status}`;
      if (transientRetireFailure(result)) {
        // The box went away between the check above and the removal, the removal timed out, or a continuation or chat
        // turn still holds the checkout: not the run's failure, so the next sweep asks again and nothing is counted.
        await releaseRunRetire(r.id, claimedAt);
        continue;
      }
      const failures = await failRunRetire(r.id, claimedAt, error);
      if (failures === null) continue;
      if (failures >= MAX_RETIRE_FAILURES) {
        console.warn(`[AUTOMATION] ${a.project.name}: gave up removing run ${r.id}'s worktree after ${failures} failed tries (the owner's Retire still can): ${error}`);
      } else if (failures === 1 || error.slice(0, RETIRE_ERROR_MAX) !== r.retireError) {
        console.log(`[AUTOMATION] ${a.project.name}: kept run ${r.id}'s worktree (try ${failures} of ${MAX_RETIRE_FAILURES}): ${error}`);
      }
    }
  }
  return retired;
}

// ── Incoming webhook events ────

/** Events one run takes at most; the rest wait for the next. */
export const WEBHOOK_BATCH = 50;
/** A queued event this old is skipped as expired. */
export const EVENT_EXPIRY_MS = 24 * 60 * 60_000;
/** Events are deleted this long after they arrived. */
export const EVENT_RETENTION_MS = 14 * 24 * 60 * 60_000;

const dispatching = new Set<string>();

export type DispatchOutcome = 'none' | 'waiting' | 'started';

/**
 * Whether admit would make the events wait, answered before anything is claimed: a box that is
 * parked with Wake box off, starting or full, a used-up budget and an older runner leave the
 * events queued (with the reason, for the Events list), as a live run does, instead of putting
 * them on a run admit would skip. A parked box with Wake box on is asked to start. Null: admit
 * would start the run, or skips it for a reason that is the run's to record (a paused
 * automation, a box that is gone).
 */
/**
 * The box a run lands on before placement: the automation's concrete `runBox` pin, else the home box (an Auto run is
 * placed later, and the home box stands in until then). Shared so the webhook dispatch reads the same box's limits
 * and wake state that decideAndStart will admit the run with.
 */
async function runBoxFor(a: Row): Promise<{ inst: Row['project']['instance']; remote: boolean }> {
  const pinned = a.runBox && a.runBox !== AUTO_RUN_BOX
    ? await prisma.instance.findFirst({ where: { id: a.runBox, userId: a.userId, autoTerminatedAt: null } })
    : null;
  const inst = pinned?.userId && pinned.userId !== a.userId ? null : pinned ?? a.project.instance;
  return { inst, remote: !!inst && inst.id !== a.project.instanceId };
}

async function admitWait(a: Row, limits: AutomationLimits, now: Date, dest?: { inst: Row['project']['instance']; remote: boolean }): Promise<string | null> {
  // A run pinned to another box is admitted and woken by that box's state, as decideAndStart does.
  const { inst, remote } = dest ?? await runBoxFor(a);
  const decision = admitRun(await admitInputs(a, limits, now, null, { inst, needsPlacement: false, auto: false, checkout: remote ? null : a.project }));
  if (decision.kind === 'skip') return WAIT_REASONS.has(decision.reason) ? decision.reason : null;
  if (decision.kind === 'pending') {
    if (decision.wake && inst) await wakeBoxFor(a, inst, now, 'its incoming webhook events');
    // A box that is up waits on its checkout; one that is not, on the box. A remote run's checkout is made after it starts.
    return inst && isInstanceAgentConnected(inst.id) && (remote || SETTING_UP.has(a.project.setupStatus)) ? 'checkout_pending' : 'box_starting';
  }
  return null;
}

/** What the queued events of an automation are waiting for, for its Events list. */
async function noteWaiting(automationId: string, reason: string): Promise<void> {
  await prisma.automationEvent.updateMany({ where: { automationId, state: 'queued', OR: [{ reason: null }, { reason: { not: reason } }] }, data: { reason } });
}

/** How long after a launch the runner refused as outdated the same events may be launched again. */
const RUNNER_RETRY_MS = 10 * 60_000;

/** Another process claimed some of the batch first. */
class BatchTaken extends Error {}

/**
 * Turn an automation's queued webhook events into a run, when it may have
 * one: never beside a live run (what arrives meanwhile goes into one
 * follow-up), not before the oldest event's trigger has settled (so a burst
 * is one run), and not past the hourly cap (events wait, they are not
 * dropped). The run is keyed by its oldest event's arrival, so two
 * processes dispatching at once make one run (the claim, in the run's
 * transaction); it takes up to
 * WEBHOOK_BATCH events, the oldest `started`, the rest `merged`, and then
 * goes through today's admit and start (decideAndStart).
 */
export async function dispatchWebhookEvents(automationId: string, now: Date = new Date()): Promise<DispatchOutcome> {
  if (dispatching.has(automationId)) return 'waiting';
  dispatching.add(automationId);
  try {
    await prisma.automationEvent.updateMany({
      where: { automationId, state: 'queued', receivedAt: { lt: new Date(now.getTime() - EVENT_EXPIRY_MS) } },
      data: { state: 'skipped', reason: 'expired' },
    });
    // An event whose webhook is revoked or gone since it was accepted never becomes a run, whichever path queued it.
    // One statement, so its snapshot of the triggers and of the events agree: a delivery accepted by a webhook that is live is never in it.
    await prisma.$executeRaw`
      UPDATE automation_events e SET state = 'skipped', reason = 'revoked'
      WHERE e."automationId" = ${automationId} AND e.state = 'queued'
        AND NOT EXISTS (SELECT 1 FROM automation_triggers t WHERE t.id = e."triggerId" AND t.kind = 'webhook' AND t."revokedAt" IS NULL AND t."secretHash" IS NOT NULL)`;
    const queued = await prisma.automationEvent.findMany({
      where: { automationId, state: 'queued' }, orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }], take: WEBHOOK_BATCH,
      select: { id: true, triggerId: true, receivedAt: true },
    });
    if (queued.length === 0) return 'none';
    const a = await prisma.automation.findUnique({ where: { id: automationId }, include: ROW_INCLUDE });
    if (!a) return 'none';
    if (!a.enabled || a.project.archived || a.pausedReason) {
      // The owner's change since the events arrived: they never become a run.
      const reason = a.pausedReason ? 'paused' : 'disabled';
      await prisma.automationEvent.updateMany({ where: { automationId, state: 'queued' }, data: { state: 'skipped', reason } });
      return 'none';
    }
    if (await prisma.automationRun.count({ where: { automationId, state: { in: ['pending', 'running'] } } }) > 0) return 'waiting';
    const lead = queued[0];
    const trigger = lead.triggerId ? await prisma.automationTrigger.findUnique({ where: { id: lead.triggerId }, select: { settleSeconds: true } }) : null;
    const settle = (trigger?.settleSeconds ?? DEFAULT_SETTLE_SECONDS) * 1000;
    if (lead.receivedAt.getTime() + settle > now.getTime()) return 'waiting';
    // A launch the box's runner refused as outdated (the chosen model needs a newer one) is tried again after a pause, not at every
    // dispatch: each try is a run row and a launch on the box.
    if (await prisma.automationRun.findFirst({ where: { automationId, trigger: 'webhook', state: 'skipped', reason: 'runner_outdated', finishedAt: { gt: new Date(now.getTime() - RUNNER_RETRY_MS) } }, select: { id: true } })) return 'waiting';
    // The run is admitted by the box it lands on (a concrete pin, else home; Auto before placement): its limits and
    // its hourly cap are that box's, as decideAndStart reads them.
    const dest = await runBoxFor(a);
    const box = dest.inst ? { id: dest.inst.id, name: dest.inst.name, kind: dest.inst.kind } : null;
    const limits = await automationLimitsFor(a.project.user, box);
    const lastHour = await webhookRunsLastHour(automationId, now);
    if (lastHour >= limits.webhookRunsPerHour) return 'waiting';
    const wait = await admitWait(a, limits, now, dest);
    if (wait) { await noteWaiting(automationId, wait); return 'waiting'; }
    // The run's key is (automation, scheduledFor, trigger), and its log name (runLog.ts) is
    // scheduledFor to the second: in a later second than the last webhook run's, so a lead that
    // shares its second with an earlier run's still gets a run, and a log, of its own.
    const prev = await prisma.automationRun.findFirst({ where: { automationId, trigger: 'webhook' }, orderBy: { scheduledFor: 'desc' }, select: { scheduledFor: true } });
    const second = (d: Date) => Math.floor(d.getTime() / 1000);
    const scheduledFor = prev && second(prev.scheduledFor) >= second(lead.receivedAt) ? new Date((second(prev.scheduledFor) + 1) * 1000) : lead.receivedAt;
    // The run and the claim of its events are one transaction: a run never exists without its
    // events, and a second process dispatching the same batch claims none of them (the rows
    // it waits on are no longer queued once the first commits) and rolls its own run back.
    const ids = queued.map(e => e.id);
    let run;
    try {
      run = await prisma.$transaction(async tx => {
        const r = await tx.automationRun.create({ data: { automationId, trigger: 'webhook', scheduledFor, state: 'pending', createdAt: now } });
        const { count } = await tx.automationEvent.updateMany({ where: { id: { in: ids }, state: 'queued' }, data: { state: 'merged', runId: r.id, reason: null } });
        if (count !== ids.length) throw new BatchTaken();
        await tx.automationEvent.update({ where: { id: lead.id }, data: { state: 'started' } });
        return r;
      });
    } catch (err) {
      if (err instanceof BatchTaken || isP2002(err)) return 'waiting'; // another process has this batch
      throw err;
    }
    console.log(`[AUTOMATION] ${a.project.name}: ${queued.length} webhook event${queued.length === 1 ? '' : 's'} → run ${run.id}`);
    // The box filled (or another run started) between the checks above and the claim: a wait, as
    // those checks would have said. decideAndStart skipped the run and gave its events back in
    // that write; the next pass dispatches them.
    const decision = await decideAndStart(a, run.id, limits, now);
    return decision.kind === 'skip' && WAIT_REASONS.has(decision.reason) ? 'waiting' : 'started';
  } finally {
    dispatching.delete(automationId);
  }
}

/** Dispatch for every automation with queued webhook events: the tick's safety net, and the follow-ups after runs that ended. */
export async function dispatchAllWebhookEvents(now: Date = new Date()): Promise<void> {
  const rows = await prisma.automationEvent.findMany({ where: { state: 'queued' }, distinct: ['automationId'], select: { automationId: true } });
  for (const r of rows) {
    await dispatchWebhookEvents(r.automationId, now).catch(err => console.error(`[AUTOMATION] dispatching ${r.automationId} failed:`, (err as Error).message));
  }
}

/** Delete events past their retention. */
export async function pruneAutomationEvents(now: Date): Promise<number> {
  const { count } = await prisma.automationEvent.deleteMany({ where: { receivedAt: { lt: new Date(now.getTime() - EVENT_RETENTION_MS) } } });
  return count;
}

/** After a call is accepted: dispatch now (a run may already be due), and again once its trigger has settled. */
export function scheduleWebhookDispatch(automationId: string, settleSeconds: number): void {
  // Each dispatch is its own trace: it runs after the request that queued it (or the run that ended) is gone.
  const go = () => {
    void rootSpan('termag.automation.webhook_dispatch', { 'termag.automation.id': automationId }, () => dispatchWebhookEvents(automationId)
      .catch(err => { failRoot(err); console.error(`[AUTOMATION] dispatching ${automationId} failed:`, (err as Error).message); }));
  };
  go();
  if (settleSeconds > 0) setTimeout(go, settleSeconds * 1000 + 250).unref?.();
}

/**
 * A run's end may leave events waiting behind it: their follow-up starts a few seconds later, not at the next tick.
 * Stop and the timeout sweep finish the row before they queue the interrupted run's notes upload, and a
 * follow-up that pulled the space first would overwrite those notes.
 */
export const RUN_END_DISPATCH_DELAY_MS = 5_000;
onRunFinished(automationId => { setTimeout(() => scheduleWebhookDispatch(automationId, 0), RUN_END_DISPATCH_DELAY_MS).unref?.(); });

export async function schedulerTick(now: Date = new Date()): Promise<void> {
  // A row an older process made during an overlap deploy has no trigger yet.
  await backfillScheduleTriggers().catch(err => { failRoot(err); console.error('[AUTOMATION] trigger backfill failed:', (err as Error).message); });
  await timeOutRuns(now).catch(err => { failRoot(err); console.error('[AUTOMATION] timeout sweep failed:', (err as Error).message); });
  await resolvePending(now).catch(err => { failRoot(err); console.error('[AUTOMATION] pending sweep failed:', (err as Error).message); });
  await startDue(now).catch(err => { failRoot(err); console.error('[AUTOMATION] due sweep failed:', (err as Error).message); });
  await retireBeyondKeep(now).catch(err => { failRoot(err); console.error('[AUTOMATION] retire sweep failed:', (err as Error).message); });
  await dispatchAllWebhookEvents(now).catch(err => { failRoot(err); console.error('[AUTOMATION] webhook dispatch failed:', (err as Error).message); });
  await pruneAutomationEvents(now).catch(err => { failRoot(err); console.error('[AUTOMATION] event prune failed:', (err as Error).message); });
  // Detached, with its own in-flight guard: the tick never waits on a receiver.
  startNoticeSweep(now);
}

const tracedTick = traceSweep('automations', () => schedulerTick());

export function startAutomationScheduler(): void {
  if (timer) return;
  // Leader start: every automation from before triggers gets its schedule trigger now (idempotent).
  void backfillScheduleTriggers().catch(err => console.error('[AUTOMATION] trigger backfill failed:', (err as Error).message));
  timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    tracedTick().catch(err => console.error('[AUTOMATION] tick failed:', (err as Error).message)).finally(() => { ticking = false; });
  }, TICK_MS);
  timer.unref?.();
}

export function stopAutomationScheduler(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

// A box with a run inside its time limit is busy: auto-hibernate must not
// park it. Past the limit the run is the
// timeout sweep's, so it never keeps a box up for good. So is a box an
// automation that can wake it has a run pending for, or a Run now is pending
// for (Run now wakes the box whatever wakeBox says, wakesBox): the scheduler
// woke it (or will) and claims the run on a later tick, and a pending row has
// no instanceId yet, so it is found through the automation's project. A
// pending row is skipped after its pendingMinutes, which can't exceed a day
// (measured from pendingSince once a recovered placement restarted the wait).
registerBoxBusyCheck('automation-run', async ids => {
  const now = Date.now();
  const [rows, pending] = await Promise.all([
    prisma.automationRun.findMany({
      where: { instanceId: { in: ids }, state: 'running' },
      select: { instanceId: true, startedAt: true, automation: { select: { maxRunMinutes: true } } },
    }),
    prisma.automationRun.findMany({
      where: {
        state: 'pending',
        AND: [
          // A recovered placement restarts the wait on pendingSince, which can outlive createdAt + a day:
          // the row is still pending, so its box stays busy.
          { OR: [
            { createdAt: { gte: new Date(now - 24 * 60 * 60_000) } },
            { pendingSince: { gte: new Date(now - 24 * 60 * 60_000) } },
          ] },
          { OR: [
            { instanceId: { in: ids } },
            { instanceId: null, automation: { project: { instanceId: { in: ids } } }, OR: [{ trigger: 'manual' }, { automation: { wakeBox: true } }] },
          ] },
        ],
      },
      select: { instanceId: true, automation: { select: { project: { select: { instanceId: true } } } } },
    }),
  ]);
  const busy = new Set<string>();
  for (const r of rows) {
    if (!r.instanceId) continue;
    if (!r.startedAt || now - r.startedAt.getTime() < r.automation.maxRunMinutes * 60_000) busy.add(r.instanceId);
  }
  for (const r of pending) {
    const id = r.instanceId ?? r.automation.project.instanceId;
    if (id) busy.add(id);
  }
  return busy;
});

/**
 * Decide one run now, outside the minute's pass: a caller that made a pending run (a process step,
 * services/agentProcesses/backing.ts) asks for it to start at once rather than at the next tick. The
 * pass's resolvePending is still what retries it. Never throws.
 */
export async function decideRunNow(runId: string, now: Date = new Date()): Promise<StartDecision | null> {
  try {
    const run = await prisma.automationRun.findUnique({ where: { id: runId }, select: { automationId: true, state: true } });
    if (!run || run.state !== 'pending') return null;
    const a = await prisma.automation.findUnique({ where: { id: run.automationId }, include: ROW_INCLUDE });
    if (!a) return null;
    const limits = await automationLimitsFor(a.project.user, boxContext(a));
    return await decideAndStart(a, runId, limits, now);
  } catch (err) {
    console.error(`[AUTOMATION] run ${runId}: deciding it failed:`, (err as Error).message);
    return null;
  }
}
