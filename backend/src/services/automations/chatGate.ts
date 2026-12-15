/**
 * Who may speak in an automation run's conversation, and when.
 * While a run is live its brief must be
 * the only turn: completion finishes the row on the run's turn-end
 * (complete.ts), so a turn someone else started first, in the moments
 * between the workstream's creation and the brief's send, would end the run
 * with their own result instead. A follow-up is a person continuing a
 * finished run, and is fine once the row says it is over.
 */
import { prisma } from '../../db';
import { boolVariation } from '../featureFlags';
import type { FlagBox, FlagUser } from '../featureFlags';
import { AUTOMATIONS_REWORK_FLAG } from './reworkFlag';
import { isRunName } from './schedule';
import { LIVE_RUN_STATES } from './store';

export type RunChatRefusal = 'run_starting' | 'run_live';

/**
 * Pure: a run workstream of an automation project takes a message only once
 * its run row exists and is finished. Anything else is left alone.
 */
export function runChatRefusal(i: { projectKind: string | null | undefined; workstream: string; run: { state: string } | null }): RunChatRefusal | null {
  if (i.projectKind !== 'automation' || !isRunName(i.workstream)) return null;
  if (!i.run) return 'run_starting';
  if ((LIVE_RUN_STATES as readonly string[]).includes(i.run.state)) return 'run_live';
  return null;
}

export const RUN_CHAT_REFUSAL_TEXT: Record<RunChatRefusal, string> = {
  run_starting: 'This run is starting; you can reply once it has finished',
  run_live: 'This run is still going; you can reply once it has finished, or stop it from the automation',
};

/**
 * How long after a run's row is finished its end may still be read off the
 * box (its notes push, then the branch summary and the report: complete.ts
 * completeRun, reportRun), for a row whose report never claimed `reportedAt`
 * (its read failed, or its post did and gave the claim back).
 */
export const RUN_SETTLE_MS = 2 * 60_000;

type RunRow = { state: string; reason?: string | null; finishedAt?: Date | null; reportedAt?: Date | null; chatSessionId?: string | null } | null;

/** Whether the run's end is all written: its row is finished and its report claimed, or it finished long enough ago. */
export function runSettled(run: RunRow, now: number): boolean {
  if (!run || (LIVE_RUN_STATES as readonly string[]).includes(run.state)) return false;
  const since = run.finishedAt ? now - run.finishedAt.getTime() : Infinity;
  // Stopped or timed out: its notes go up a few seconds after the interrupt (complete.ts settleInterruptedRun, after
  // NOTES_PUSH_DELAY_MS), which may be after the report claimed (Devin, #2296).
  if (run.reason === 'interrupted' || run.reason === 'timeout') return since > STOPPED_SETTLE_MS && (!!run.reportedAt || since > RUN_SETTLE_MS);
  if (run.reportedAt) return true;
  return since > RUN_SETTLE_MS;
}

/** How long a stopped run's end takes to be written after its row is: its notes push's delay, and the push. */
export const STOPPED_SETTLE_MS = 30_000;

/**
 * Pure. With automations-rework-enabled, a person's message to a
 * live run is `hold`: kept on the orchestrator (services/chatHeld.ts) and
 * delivered as an ordinary follow-up once the run's end is all written,
 * rather than refused until the run ends (as asked). Held there, it can
 * never be the turn completion takes for the run's, nor fed into the run's
 * turn, whose last result is its report; a Stop or the time limit's
 * interrupt (which clears the box's own queue) can't drop it; and it starts
 * no turn until the run's branch has been summarized, so the report is the
 * run's alone. A run not linked to its workstream yet is refused as before,
 * so nothing is held for a run that never comes, and so is a live run whose
 * brief's turn hasn't begun (`chatSessionId`, written at its init by
 * complete.ts noteRunTurnBegan): a launch the box refuses discards the
 * workstream, and its held messages with it (Devin, #2296).
 */
export function runChatSend(i: {
  projectKind: string | null | undefined; workstream: string; run: RunRow; holdForRun: boolean; now: number;
}): RunChatRefusal | 'hold' | null {
  if (i.projectKind !== 'automation' || !isRunName(i.workstream)) return null;
  const refusal = runChatRefusal(i);
  if (!i.holdForRun || !i.run || refusal === 'run_starting') return refusal;
  if (refusal === 'run_live') return i.run.state === 'running' && i.run.chatSessionId ? 'hold' : refusal;
  if (!runSettled(i.run, i.now)) return 'hold';
  return null;
}

/**
 * Who is sending, for the rework flag: the person and the chat's box. `held`: a held message's own delivery, whose
 * hold was decided when it was held; the sweep reads no flag (it has no surface to read it with; Devin, #2296).
 */
export interface RunChatSender { ldUser: FlagUser | undefined; ldBox: FlagBox | null; held?: boolean }

/**
 * The refusal for a send to this workstream, read from the database. Given
 * the sender (a person's message, chat send), a message to a live run may
 * instead be `hold`: keep it until the run's end is written (runChatSend).
 */
export async function runChatRefusalFor(projectId: string, workstreamId: string, workstream: string): Promise<RunChatRefusal | null>;
export async function runChatRefusalFor(projectId: string, workstreamId: string, workstream: string, sender: RunChatSender, now?: number): Promise<RunChatRefusal | 'hold' | null>;
export async function runChatRefusalFor(projectId: string, workstreamId: string, workstream: string, sender?: RunChatSender, now = Date.now()): Promise<RunChatRefusal | 'hold' | null> {
  if (!isRunName(workstream)) return null;
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { kind: true } });
  if (project?.kind !== 'automation' && project?.kind !== 'automation-checkout') return null;
  const run = await prisma.automationRun.findUnique({ where: { workstreamId }, select: { state: true, reason: true, finishedAt: true, reportedAt: true, chatSessionId: true } });
  const refusal = runChatRefusal({ projectKind: 'automation', workstream, run });
  // Only a linked run that is live or still settling reads the flag: a settled one takes the message as before.
  if (!sender || !run || refusal === 'run_starting' || (!refusal && runSettled(run, now))) return refusal;
  const holdForRun = sender.held === true || (!!sender.ldUser && await boolVariation(AUTOMATIONS_REWORK_FLAG, sender.ldUser, false, sender.ldBox));
  return runChatSend({ projectKind: 'automation', workstream, run, holdForRun, now });
}
