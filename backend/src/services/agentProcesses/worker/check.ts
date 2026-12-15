/**
 * The `check.*` steps. A check
 * completes with the process variable `outcome`, which the gateway after it
 * routes on, as after an agent step: `passed`, `failed` or `pending`. The
 * catalog of real checks is Q12's; this is the one demos need.
 *
 *   check.always  passes.
 */
import type { TopicHandler } from '../topics';

export const CHECK_OUTCOMES = ['passed', 'failed', 'pending'] as const;
export type CheckOutcome = typeof CHECK_OUTCOMES[number];

export const checkAlways: TopicHandler = {
  topic: 'check.always',
  async run() { return { variables: { outcome: 'passed' satisfies CheckOutcome } }; },
};

export const CHECK_TOPICS: readonly TopicHandler[] = [checkAlways];
