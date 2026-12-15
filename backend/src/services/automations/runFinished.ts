/**
 * A run of an automation ended (any state but pending and running), whoever wrote it
 * (notices.ts finishRunWithEvent says so once the row is final). The
 * incoming webhook's dispatcher (scheduler.ts) listens, since events wait
 * behind a live run. Its own module, so the scheduler and the
 * completion path need not import each other, and a test that mocks either
 * still has it.
 */
/** `runId`: the run that ended, when the writer knows it (every finishRunWithEvent does). */
type Listener = (automationId: string, runId?: string) => void;
const listeners: Listener[] = [];

export function onRunFinished(listener: Listener): void {
  listeners.push(listener);
}

export function runFinished(automationId: string, runId?: string): void {
  for (const l of listeners) {
    try { l(automationId, runId); } catch (err) { console.error(`[AUTOMATION] run-finished listener failed for ${automationId}:`, err); }
  }
}
