// What a Run now's page narrates while its run comes up (pages/chat/automations/AutomationRunStart.tsx): the
// box (waking it when it's asleep: a Run now always wakes it, backend scheduler.ts wakesBox), then the run's fresh
// branch with the notes from earlier runs, then its agent starting the run. Once the run has its workstream the page
// hands over to the run's own chat. Pure, so it's tested on its own.
import type { AutomationRunView } from '../services/api';
import type { Instance } from '../types';
import type { SetupStep } from './newChat';

type Box = Pick<Instance, 'name' | 'status'> & { wakeError?: string | null };

const ASLEEP = ['stopped', 'hibernated', 'stopping', 'hibernating'];
const COMING_UP = ['starting', 'provisioning', 'awaiting-agent', 'warming', 'warm'];
/** A box the run can't use: not up, and not coming up (Bugbot, #2321). */
const GONE = ['failed', 'terminated', 'terminating', 'quarantined'];

/** The run is over before it got a workstream (skipped, failed): why, in words. */
export function runEndedEarly(run: Pick<AutomationRunView, 'state' | 'reasonLabel' | 'reason' | 'workstream'>): string | null {
  if (run.workstream) return null;
  if (run.state === 'skipped' || run.state === 'failed') return run.reasonLabel || run.reason || run.state;
  return null;
}

export function runSetupSteps(i: {
  run: Pick<AutomationRunView, 'state' | 'reasonLabel' | 'reason' | 'workstream'> | null;
  box: Box | null;
  /** The automation's own record of a wake EC2 refused (scheduler.ts noteBoxStartFailure), retried each minute. */
  startError?: string | null;
  /** Who runs it: Claude, or the automation's engine. */
  agentName?: string;
}): SetupStep[] {
  const who = i.agentName || 'Claude';
  const ended = i.run ? runEndedEarly(i.run) : null;
  const linked = !!i.run?.workstream;
  const name = i.box?.name ?? 'the box';
  let box: SetupStep;
  const refused = i.startError || i.box?.wakeError || null;
  if (ended) {
    // Over before it began: the box is only where it stands, nothing waking or retried (Bugbot, Devin, #2321).
    const up = !i.box || i.box.status === 'ready';
    return [
      { id: 'box', state: up ? 'done' : 'pending', text: !i.box ? 'The box' : up ? `${name} is up` : `${name} is ${i.box.status.replace(/-/g, ' ')}` },
      { id: 'clone', state: 'failed', text: `Not started: ${ended}` },
    ];
  }
  if (!i.box) box = { id: 'box', state: linked ? 'done' : 'active', text: linked ? 'The box is up' : 'Finding the box' };
  else if (!linked && GONE.includes(i.box.status)) box = { id: 'box', state: 'failed', text: `${name} is ${i.box.status}` };
  // A refused wake only while the box is still asleep: the error stays after a retry that does start it, as New
  // session reads it (chat/newChat.ts boxStep; Bugbot, #2321).
  else if (!linked && refused && ASLEEP.includes(i.box.status)) {
    // A refused wake is tried again each minute while the run waits (Devin, #2321).
    box = { id: 'box', state: 'failed', text: `Couldn't start ${name}: ${refused}. Trying again each minute` };
  } else if (!linked && (ASLEEP.includes(i.box.status) || COMING_UP.includes(i.box.status))) {
    box = { id: 'box', state: 'active', text: `Waking ${name}… about 15 s from stopped, up to 2 min from hibernated` };
  } else box = { id: 'box', state: 'done', text: `${name} is up` };
  const boxUp = box.state === 'done';
  const steps: SetupStep[] = [box];
  steps.push({ id: 'clone', state: linked ? 'done' : boxUp ? 'active' : 'pending', text: 'Fresh branch from main, with the notes from earlier runs' });
  steps.push({ id: 'agent', state: linked ? 'active' : 'pending', text: `${who} starts the run` });
  return steps;
}
