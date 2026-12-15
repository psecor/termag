/**
 * Whose turn a turn-end is (complete.ts completeRun). A workstream can pass to the next run before its last turn has
 * stopped (an agent process's next step continues an interrupted step's session, agentProcesses/backing.ts
 * createRun): that turn's end, however late and however often it comes, and from whichever orchestrator, is its own
 * run's, never the next one's. The run a turn began for is on the run row (AutomationRun.turnId, written at the turn's
 * `init`), so it holds across restarts and orchestrators.
 *
 *   `finish`  the turn is the workstream's running run's, or no run has it on its row (a turn whose `init` was missed)
 *   `leave`   the turn began for another run
 */
export function turnEnd(owner: string | null | undefined, running: string): 'finish' | 'leave' {
  return owner && owner !== running ? 'leave' : 'finish';
}
