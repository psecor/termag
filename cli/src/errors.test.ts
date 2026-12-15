import { describe, expect, it } from 'vitest';
import { CliError, EXIT, retryGuidance, type ErrorCode } from './errors.js';

describe('the exit-code contract', () => {
  it('maps every error code to its exit, refused 7 and throttled 8 included, and the rest as before', () => {
    const want: Record<ErrorCode, number> = {
      failed: 1, unreachable: 1, not_cli_enabled: 1, edge_auth: 1, conflict: 1, forbidden: 1, precondition: 1,
      usage: 2, not_found: 3, auth_required: 4, timeout: 5, changed: 6,
      refused: 7, throttled: 8,
    };
    for (const [code, exit] of Object.entries(want)) expect([code, new CliError(code as ErrorCode, 'x').exitCode]).toEqual([code, exit]);
  });

  it('says what to do about a refused or throttled error, and nothing about another', () => {
    const body = (code: string) => ({ error: 'x', code });
    expect(retryGuidance(new CliError('refused', 'x', 413, body('quota_exceeded'))))
      .toBe("retrying will not help (error: quota_exceeded, retry: never) — the space stays full until a space owner frees its history or its quota is raised (`termag space rm` frees nothing: old versions count); a put hours later can succeed only if expired upload reservations free room");
    expect(retryGuidance(new CliError('refused', 'x', 413, body('other'))))
      .toBe('retrying will not help (error: other, retry: never) — not until a person acts on it');
    expect(retryGuidance(new CliError('throttled', 'x', 429, body('rate_limited'))))
      .toBe('rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait, then retry with exponential backoff and jitter, never in a tight loop');
    expect(retryGuidance(new CliError('throttled', 'x', 429, body('rate_limited'), '600')))
      .toBe("rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait at least 600 s (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop");
    expect(retryGuidance(new CliError('throttled', 'x', 429, body('rate_limited'), 'Wed, 25 Nov 2026 10:00:00 GMT')))
      .toBe("rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait until Wed, 25 Nov 2026 10:00:00 GMT (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop");
    expect(retryGuidance(new CliError('throttled', 'x', 429, body('rate_limited'), '5', true))).toBe("rate-limited after the file reached storage (error: rate_limited, retry: backoff) — it is probably stored already: check with `termag space ls` before putting it again (another put adds a version, which counts toward the quota); only if it's missing, wait at least 5 s (the server's Retry-After), then retry with backoff");
    expect(retryGuidance(new CliError('refused', 'x', 413, body('file_too_large'))))
      .toBe('retrying will not help (error: file_too_large, retry: never) — a space file is at most 5 GiB: putting the same file again is refused again; split or compress it first');
    expect(retryGuidance(new CliError('failed', 'x', 413, body('move_too_large')))).toBeNull();
    expect(retryGuidance(new CliError('not_found', 'x', 404))).toBeNull();
  });
});
