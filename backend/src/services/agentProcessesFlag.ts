import { boolVariation, boolVariationOrUnknown, flagsInitialized } from './featureFlags';
import type { FlagBox, FlagUser } from './featureFlags';
import { engineConfigured } from './agentProcesses/engine';

/**
 * `agent-processes-enabled`: the one flag that gates
 * all of agent processes. Off by default.
 */
export const AGENT_PROCESSES_FLAG = 'agent-processes-enabled';

/**
 * Whether Agent processes are on for a process's owner: the engine is
 * configured (OPERATON_URL and OPERATON_REST_PASSWORD) and the flag is on.
 * Read for the owner and the box acting (`user+box`) when a box acts, and for
 * the owner alone (`user`) where none does: the engine worker, the history
 * poller, a person's own API call. With no engine the flag isn't evaluated.
 */
/**
 * agentProcessesEnabled, but null whenever the flag source couldn't answer, so a caller that acts on an off (the
 * creator check suspends a process) never acts on a fallback: a client that hasn't initialized (a start), one that
 * is closing or has closed (a shutdown), or an evaluation error. Asked again after the evaluation, so a close that
 * starts during it counts too. With no SDK key at all, the fallback is the answer.
 */
export async function agentProcessesEnabledOrUnknown(user: FlagUser): Promise<boolean | null> {
  if (!engineConfigured()) return false;
  if (!flagsInitialized()) return null;
  const on = await boolVariationOrUnknown(AGENT_PROCESSES_FLAG, user, false);
  return flagsInitialized() ? on : null;
}

export async function agentProcessesEnabled(user: FlagUser, box?: FlagBox | null): Promise<boolean> {
  if (!engineConfigured()) return false;
  return boolVariation(AGENT_PROCESSES_FLAG, user, false, box ?? null);
}
