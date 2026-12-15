/** Exit codes are part of the CLI's contract with scripts and agents (PRD "Behavior"). */
export const EXIT = {
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  AUTH: 4,
  TIMEOUT: 5,
  /** A conditional write lost: the file changed since it was read (`termag space memory edit`). */
  CHANGED: 6,
  /** Refused until a person acts: retrying won't help (413 quota_exceeded). The last stderr line says `retry: never`. */
  REFUSED: 7,
  /** Rate-limited (429 rate_limited): retry only with backoff. The last stderr line says `retry: backoff`. */
  THROTTLED: 8,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export type ErrorCode =
  | 'failed'
  | 'usage'
  | 'not_found'
  | 'auth_required'
  | 'timeout'
  | 'unreachable'
  | 'not_cli_enabled'
  | 'edge_auth'
  | 'conflict'
  | 'forbidden'
  | 'precondition'
  | 'changed'
  | 'refused'
  | 'throttled';

const EXIT_FOR: Record<ErrorCode, ExitCode> = {
  failed: EXIT.FAILED,
  usage: EXIT.USAGE,
  not_found: EXIT.NOT_FOUND,
  auth_required: EXIT.AUTH,
  timeout: EXIT.TIMEOUT,
  unreachable: EXIT.FAILED,
  not_cli_enabled: EXIT.FAILED,
  edge_auth: EXIT.FAILED,
  conflict: EXIT.FAILED,
  forbidden: EXIT.FAILED,
  precondition: EXIT.FAILED,
  changed: EXIT.CHANGED,
  refused: EXIT.REFUSED,
  throttled: EXIT.THROTTLED,
};

/** A failure with a one-line, user-facing reason. Never put a token in `message`. */
export class CliError extends Error {
  /**
   * `status` is the HTTP status when the orchestrator (or the edge in front of it) answered;
   * `body` its decoded JSON error, for callers that read more than the message;
   * `retryAfter` the answer's Retry-After header as sent (a throttled answer's).
   */
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status?: number,
    public readonly body?: Record<string, unknown>,
    public readonly retryAfter?: string,
    /** A space put's bytes reached storage before this (throttled) confirm failed. */
    public readonly landed = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  get exitCode(): ExitCode {
    return EXIT_FOR[this.code];
  }

  /** "never" for refused (exit 7), "backoff" for throttled (exit 8), else null. */
  get retryPolicy(): 'never' | 'backoff' | null {
    return this.code === 'refused' ? 'never' : this.code === 'throttled' ? 'backoff' : null;
  }

  /** The API's own error code (`quota_exceeded`, `rate_limited`), or "". */
  get apiCode(): string {
    return typeof this.body?.code === 'string' ? this.body.code : '';
  }
}

/** What a person has to do about each API code that maps to refused (exit 7). */
const REFUSED_HINTS: Record<string, string> = {
  file_too_large: "a space file is at most 5 GiB: putting the same file again is refused again; split or compress it first",
  quota_exceeded: "the space stays full until a space owner frees its history or its quota is raised (`termag space rm` frees nothing: old versions count); a put hours later can succeed only if expired upload reservations free room",
};

/**
 * The line that follows the message of a refused (exit 7) or throttled (exit 8) error on stderr,
 * for the agents and scripts that read it: it names the API's error code and `retry: never` or
 * `retry: backoff`, and is the last line the CLI prints (cli-go's RetryGuidance, word for word).
 * null for every other error.
 */
export function retryGuidance(err: CliError): string | null {
  const api = err.apiCode;
  if (err.code === 'refused') {
    const hint = Object.hasOwn(REFUSED_HINTS, api) ? REFUSED_HINTS[api] : 'not until a person acts on it';
    return `retrying will not help (error: ${api}, retry: never) — ${hint}`;
  }
  if (err.code === 'throttled') {
    const after = err.retryAfter ?? '';
    const wait = !after ? 'wait'
      : /^[0-9]+$/.test(after) ? `wait at least ${after} s (the server's Retry-After)`
        : `wait until ${after} (the server's Retry-After)`;
    // The bytes are in storage; only recording them was throttled. A second put adds another version.
    if (err.landed) return `rate-limited after the file reached storage (error: ${api}, retry: backoff) — it is probably stored already: check with \`termag space ls\` before putting it again (another put adds a version, which counts toward the quota); only if it's missing, ${wait}, then retry with backoff`;
    return `rate-limited; retry only with backoff (error: ${api}, retry: backoff) — ${wait}, then retry with exponential backoff and jitter, never in a tight loop`;
  }
  return null;
}

export const usage = (message: string) => new CliError('usage', message);
