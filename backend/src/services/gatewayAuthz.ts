/**
 * What the gateway's ext_authz checks share (routes/gatewayCheck.ts): the box
 * a token names, and a decision Envoy acts on. An allow's headers go back to
 * Envoy (the ones it forwards upstream or logs); a refusal's status and
 * message go back to the box's client as they are.
 */

import type { FlagBox, FlagUser } from './featureFlags';

export interface AuthzBox {
  userId: string;
  instanceId: string;
  // An owned EC2 box: the only kind the gateway serves.
  managed: boolean;
  email?: string;
  /** Why the token's owner is refused (services/ownerAccess.ts ownerRefusal, set by routes/gatewayCheck.ts); every gateway answers 403 with it. */
  ownerRefusal?: string;
  /**
   * An ownerless EC2 box's row as the token resolved it, now: its status and
   * the environment it was launched for (null outside an environment pool).
   * Only the GitHub broker reads it, for the environment pool's rule
   * (services/githubAuthz.ts); every other gateway refuses on `managed`.
   */
  /**
   * An ownerless pool box's row. `repos`: the repositories an environment pool
   * box was launched to prepare (Instance.poolRepos, owner/name), which the
   * broker's pool rule reads in place of resolving the environment again.
   */
  pool?: { status: string; environmentId: string | null; repos?: readonly string[] | null };
  /** An owned box's owner and box rows, for a check that reads a flag for them (fireworksAuthz.ts). */
  ld?: { user: FlagUser; box: FlagBox };
}

/**
 * What a gateway check finally did with a decision: after the shared checks
 * that follow it (the source-address binding), which can turn an allow into a
 * refusal, `code` then naming why.
 */
export interface AuthzOutcome {
  allow: boolean;
  code?: string;
}

/**
 * `settle`, when a decision has one, is called once by routes/gatewayCheck.ts
 * with the outcome, after the reply is sent. It must not throw; the router
 * ignores what it rejects with.
 */
export type AuthzDecision =
  | { allow: true; headers: Record<string, string>; audit: string; settle?: (outcome: AuthzOutcome) => Promise<void> }
  // `body`, when set, is sent as the refusal's JSON in place of { message }.
  | { allow: false; status: number; message: string; audit: string; headers?: Record<string, string>; body?: unknown; settle?: (outcome: AuthzOutcome) => Promise<void> };

/** A check body larger than routes/gatewayCheck.ts readCheckBody's limit. */
export class CheckBodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super('check body too large');
  }
}

// Who a token belongs to, or null for an unknown or revoked token.
export type BoxForToken = (token: string) => Promise<AuthzBox | null>;

export { OWNER_SUSPENDED_MESSAGE, SUSPENDED_MESSAGE } from './ownerAccess';
