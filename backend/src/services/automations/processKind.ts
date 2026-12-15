/**
 * `Automation.kind = 'process'`: the hidden automation an agent process's
 * steps run through (
 * services/agentProcesses/backing.ts). It is never listed, edited or run by
 * hand, and its runs (`trigger = 'process'`) carry a brief the process built
 * (AutomationRun.brief). Its own module so the scheduler, the store and the
 * routes can read it without importing agent processes.
 */
export const PROCESS_AUTOMATION_KIND = 'process';
export const PROCESS_RUN_TRIGGER = 'process';
