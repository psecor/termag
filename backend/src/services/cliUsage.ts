/**
 * The CLI's usage report: what `termag <command>`
 * POSTs to /api/cli/v1/usage once per run, checked here and recorded as the
 * `cli.command` product event. The command is the CLI's own name for it (its
 * COMMANDS key, `box list`), never its arguments or options; everything else
 * is an enum, a count or a version. Pure.
 */
import type { ProductEventDetail } from './productEvents';

/** A command name: one or two lowercase words, as the CLI's COMMANDS keys are. */
const COMMAND = /^[a-z][a-z0-9-]{0,30}( [a-z][a-z0-9-]{0,30})?$/;
const VERSION = /^[0-9A-Za-z.+-]{1,40}$/;
const PHASES = ['started', 'finished'] as const;
/**
 * Which implementation of the CLI ran the command: the Node one (`cli/`) or the
 * Go binary. Absent from CLIs older than the marker, all of them Node.
 */
export const CLI_RUNTIMES = ['node', 'go'] as const;
/**
 * A failed run's error code: the orchestrator's own (`quota_exceeded`,
 * `file_not_found`, `rate_limited`) or the CLI's classification (`usage`,
 * `timeout`, `failed`). An enum-like token, never an error's message, which
 * can carry a path; the CLIs hold theirs to the same pattern.
 */
const ERROR_CODE = /^[a-z][a-z0-9_-]{0,47}$/;
/** A day: longer is a clock jump, not a run. */
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

export type CliUsageResult = { detail: ProductEventDetail } | { error: string };

export function parseCliUsage(body: unknown): CliUsageResult {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.command !== 'string' || !COMMAND.test(b.command)) return { error: 'command must be a termag command name' };
  if (!PHASES.includes(b.phase as typeof PHASES[number])) return { error: 'phase must be started or finished' };
  if (b.version !== undefined && (typeof b.version !== 'string' || !VERSION.test(b.version))) return { error: 'version is not a version' };
  if (b.exitCode !== undefined && !(Number.isInteger(b.exitCode) && (b.exitCode as number) >= 0 && (b.exitCode as number) <= 255)) {
    return { error: 'exitCode must be an integer from 0 to 255' };
  }
  if (b.durationMs !== undefined && !(typeof b.durationMs === 'number' && b.durationMs >= 0 && b.durationMs <= MAX_DURATION_MS)) {
    return { error: 'durationMs must be a number of milliseconds' };
  }
  if (b.runtime !== undefined && !CLI_RUNTIMES.includes(b.runtime as typeof CLI_RUNTIMES[number])) {
    return { error: 'runtime must be node or go' };
  }
  if (b.errorCode !== undefined && (typeof b.errorCode !== 'string' || !ERROR_CODE.test(b.errorCode))) {
    return { error: 'errorCode must be an error code' };
  }
  if (b.httpStatus !== undefined && !(Number.isInteger(b.httpStatus) && (b.httpStatus as number) >= 100 && (b.httpStatus as number) <= 599)) {
    return { error: 'httpStatus must be an HTTP status' };
  }
  for (const key of ['interactive', 'claudeCode'] as const) {
    if (b[key] !== undefined && typeof b[key] !== 'boolean') return { error: `${key} must be a boolean` };
  }
  return {
    detail: {
      command: b.command,
      phase: b.phase as string,
      version: b.version as string | undefined,
      exitCode: b.exitCode as number | undefined,
      durationMs: typeof b.durationMs === 'number' ? Math.round(b.durationMs) : undefined,
      interactive: b.interactive as boolean | undefined,
      claudeCode: b.claudeCode as boolean | undefined,
      runtime: b.runtime as string | undefined,
      errorCode: b.errorCode as string | undefined,
      httpStatus: b.httpStatus as number | undefined,
    },
  };
}
