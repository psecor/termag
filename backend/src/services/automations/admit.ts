/**
 * Whether a due occurrence becomes a run, as a pure decision over what the scheduler has read. The order
 * is the order the reasons are cheap to know and useful to show: a paused
 * automation first, then the flag, then the previous run, then budget and
 * the box's power and its runner.
 *
 * A process step's run (`concurrency` set) differs in one way: where another
 * run would be skipped for want of a slot (the automation's maxConcurrentRuns,
 * or the box's maxRunsPerBox), it waits as `pending`, and a later tick starts it.
 */
import type { AutomationLimits } from './limits';

export type SkipReason =
  | 'paused' | 'flag_off' | 'previous_running' | 'budget'
  | 'box_gone' | 'box_unavailable' | 'runner_outdated'
  /** Scheduler only: the run waited as pending and the automation was disabled or archived meanwhile. */
  | 'disabled'
  /** Scheduler only: the run waited past pendingMinutes on a box that was up, for a checkout still being set up. */
  | 'checkout_pending'
  /** A process step's run whose attempt is no longer `running` (agentProcesses/attempts.ts stepRunMayStart). */
  | 'step_over';

export type AdmitDecision =
  | { kind: 'start' }
  /** The box is off or coming up: the run waits as `pending` (and is started when wakeBox says so). */
  | { kind: 'pending'; wake: boolean }
  | { kind: 'skip'; reason: SkipReason };

export interface AdmitInput {
  pausedReason: string | null;
  flagOn: boolean;
  /** This automation already has a run that has not finished (for a scheduled or manual run, one that is not a webhook's). */
  previousLive: boolean;
  /**
   * A webhook run of this automation has not finished, and this run is not a webhook's: the occurrence waits as
   * `pending` for it instead of being skipped, so a webhook run overlapping a cron minute does not cost the occurrence.
   */
  webhookRunLive?: boolean;
  /** Run-minutes this owner has used today, counting the live ones so far. */
  dailyMinutesUsed: number;
  /** 'start' (stopped or hibernated), 'wait' (coming up or ready), 'gone' (terminated, failed, missing): services/agentMessages.ts wakeAction. */
  boxWake: 'start' | 'wait' | 'gone';
  boxConnected: boolean;
  /** The box's agent advertises the chat runner's auto mode (chat-auto-v1), or the run is read-tier and needs only the runner. */
  runnerCapable: boolean;
  wakeBox: boolean;
  /**
   * The project's checkout is set up (setupStatus is neither pending nor cloning). An automation made on a parked box
   * (box-wake-on-action-enabled) is saved before its box is up and its clone done, so a run due meanwhile waits as
   * `pending` for it, and isn't started on a checkout that isn't there. Absent reads as set up.
   */
  setupReady?: boolean;
  limits: AutomationLimits;
  /**
   * A process's hidden automation (kind 'process'): its runs are steps the
   * engine is waiting on, so a run that can't start yet for want of a slot waits as `pending` rather than being
   * skipped. Absent for every other automation, whose admit is unchanged.
   */
  /**
   * A process step's run whose attempt has ended (its lock was lost, its instance ended, it failed): it never starts,
   * whatever else admit would say. Absent for every other run.
   */
  stepOver?: boolean;
  concurrency?: {
    /** This automation's other runs that are `running`. */
    liveRuns: number;
    /** Automation.maxConcurrentRuns. */
    maxConcurrentRuns: number;
    /** Runs `running` on the box this run lands on, any automation of the owner's. */
    boxLiveRuns: number;
    /** The per-box cap (limits.maxRunsPerBox). */
    maxRunsPerBox: number;
  };
}

export function admitRun(i: AdmitInput): AdmitDecision {
  if (i.stepOver) return { kind: 'skip', reason: 'step_over' };
  if (i.pausedReason) return { kind: 'skip', reason: 'paused' };
  if (!i.flagOn) return { kind: 'skip', reason: 'flag_off' };
  const c = i.concurrency;
  // A gone box is no slot to wait for: a process run skips it before it waits on a full slot.
  if (c && i.boxWake === 'gone') return { kind: 'skip', reason: 'box_gone' };
  if (c && c.liveRuns >= c.maxConcurrentRuns) return { kind: 'pending', wake: false };
  if (!c && i.previousLive) return { kind: 'skip', reason: 'previous_running' };
  if (i.webhookRunLive) return { kind: 'pending', wake: false };
  if (i.dailyMinutesUsed >= i.limits.dailyRunMinutes) return { kind: 'skip', reason: 'budget' };
  if (i.boxWake === 'gone') return { kind: 'skip', reason: 'box_gone' };
  if (!i.boxConnected) {
    if (i.boxWake === 'start') return i.wakeBox ? { kind: 'pending', wake: true } : { kind: 'skip', reason: 'box_unavailable' };
    // Starting, or ready with its agent not yet connected: wait for the hello either way.
    return { kind: 'pending', wake: false };
  }
  if (!i.runnerCapable) return { kind: 'skip', reason: 'runner_outdated' };
  if (i.setupReady === false) return { kind: 'pending', wake: false };
  if (c && c.boxLiveRuns >= c.maxRunsPerBox) return { kind: 'pending', wake: false };
  return { kind: 'start' };
}

/** The words a run row shows for a skip. */
export function skipReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case 'paused': return 'paused';
    case 'flag_off': return 'automations are off for you';
    case 'previous_running': return 'the previous run was still going';
    case 'budget': return "today's run budget is used up";
    case 'box_concurrent': return 'the box was already running its share of automations';
    case 'box_gone': return 'the box is gone';
    case 'box_unavailable': return 'the box was asleep';
    case 'runner_outdated': return 'the box runs an older termag; it needs an update';
    case 'disabled': return 'the automation was disabled while the run waited for its box';
    case 'checkout_pending': return "its checkout still wasn't set up";
    case 'step_over': return 'its process step was over before it could start';
    case 'missed': return 'missed while termag or the box was down';
    default: return reason ?? '';
  }
}
