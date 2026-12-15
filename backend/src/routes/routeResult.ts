import type { Response } from 'express';

/**
 * A handler's answer without the Express response, so the same logic can back
 * a cookie route and a /api/cli/v1 route (routes/cliApi.ts).
 */
export interface RouteResult<T = unknown> {
  status: number;
  body: T;
  /**
   * A failure that may clear by itself (a box or agent away, a removal that timed out, a continuation or chat turn still
   * holding the checkout), so a retrying caller asks again instead of counting it against what it removes. Kept out of
   * `body`, so it is not part of the HTTP answer.
   */
  transient?: boolean;
}

export function sendResult(res: Response, result: RouteResult): void {
  res.status(result.status).json(result.body);
}
