import type { ParsedArgs } from './args.js';
import { usage } from './errors.js';

/**
 * `--effort` on `project create` and `automation create|edit` (backend services/effortChoice.ts): the effort the
 * project's or automation's chat turns run at, kept on its agent row. The chat's five levels (Claude Code's
 * `--effort`), or `default` for the model's own. Which a model takes is the orchestrator's check (a Fireworks
 * model takes none: 400 effort_not_offered); `termag models` lists them. Behind effort-choice-enabled: off, the
 * orchestrator keeps none and says why (effortIgnored).
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const EFFORT_DETAILS = '--effort <level> is what its chat turns run at: low, medium, high, xhigh or max, or default for\n'
  + '  the model\'s own; one its model takes (a Fireworks model takes none; termag models lists them).\n'
  + '  Behind effort-choice-enabled: off, it is not kept and termag says so.';

/** `--effort`: a level (any case) or `default`; null without it. */
export function effortOption(args: ParsedArgs): string | null {
  const raw = args.options.effort;
  if (raw === undefined) return null;
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (EFFORT_LEVELS.includes(value) || value === 'default') return value;
  throw usage(`--effort takes ${EFFORT_LEVELS.join(', ')}, or default`);
}

/**
 * What to say once the orchestrator answered: a warning when it did not keep the effort asked for (its reason,
 * or that it predates --effort), else nothing.
 */
export function effortWarning(asked: string | null, answer: { effort?: string | null; effortIgnored?: string }): string | null {
  if (!asked) return null;
  // `default` too: an ignored reset leaves a kept effort in place, which the asker should hear.
  if (answer.effortIgnored) return `--effort ${asked} was ignored: ${answer.effortIgnored}`;
  if (answer.effort === undefined && asked !== 'default') return `--effort ${asked} was ignored: the orchestrator predates it; it runs at the default effort`;
  return null;
}
