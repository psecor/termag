import { Router, type Request, type Response } from 'express';
import { verifyCallerProof, type CallerProofConfig } from '../services/callerIdentity';
import { CheckBodyTooLargeError, type AuthzBox, type AuthzDecision, type AuthzOutcome } from '../services/gatewayAuthz';
import { isManagedBox, parseAgentConnection } from '../services/instanceLifecycle';
import { checkAgentToken } from './agentTokens';
import { OWNER_SUSPENDED_MESSAGE } from '../services/ownerAccess';
import { acceptsScope, type TokenSite } from '../services/agentTokenScopes';
import { debugLog } from '../services/debugLog';
import { bindGatewayAllow } from '../services/boxSourceBinding';

/** The box or user agent behind a token, for the gateway check at `site`; null when the token, or its scope, isn't accepted there. */
export async function boxForToken(token: string, site: TokenSite): Promise<AuthzBox | null> {
  const checked = await checkAgentToken(token);
  // A suspended owner's token (any scope) is refused with the reason, not as unknown (services/suspension.ts).
  if (!checked.ok && checked.cause === 'owner-suspended') {
    return { userId: checked.row.userId ?? '-', instanceId: checked.row.instanceId ?? '-', managed: false, ownerRefusal: OWNER_SUSPENDED_MESSAGE };
  }
  const validated = checked.ok ? checked.value : null;
  // Each gateway names the scopes it accepts (services/agentTokenScopes.ts):
  // today agent tokens only; admin and client tokens (middleware/admin.ts)
  // never authorise gateway calls.
  const conn = validated && acceptsScope(site, validated.token.scope) ? parseAgentConnection(validated) : null;
  if (!conn) return null;
  if (conn.kind === 'user-agent') return { userId: conn.user.id, instanceId: '-', managed: false };
  if (conn.kind !== 'owned-box') {
    const { instance } = conn;
    return {
      userId: '-', instanceId: instance.id, managed: false,
      ...(instance.kind === 'ec2' ? { pool: { status: instance.status, environmentId: instance.poolEnvironmentId ?? null, repos: poolReposOf(instance.poolRepos) } } : {}),
    };
  }
  return {
    userId: conn.user.id,
    instanceId: conn.instance.id,
    managed: isManagedBox(conn.instance),
    email: conn.user.googleEmail,
    ld: { user: conn.user, box: conn.instance },
  };
}

/** The owner/name of each repository an environment pool box was launched for (envPool.ts PoolRepo); null when none is recorded. */
export function poolReposOf(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const repos = v.flatMap(r => (r && typeof r === 'object' && typeof (r as { repo?: unknown }).repo === 'string' ? [(r as { repo: string }).repo.toLowerCase()] : []));
  return repos.length ? repos : null;
}

/**
 * The body Envoy forwarded with a check (a route with with_request_body), up
 * to `max` bytes; throws CheckBodyTooLargeError past it. Empty when Envoy sent
 * none.
 */
export function readCheckBody(req: Request, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new CheckBodyTooLargeError(max));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** boxForToken bound to one gateway's site, in the shape the gateways' deps take. */
export const boxForTokenAt = (site: TokenSite) => (token: string) => boxForToken(token, site);

export interface CheckRequest {
  req: Request;
  // The box's own request: Envoy appends its path and query to the check's.
  path: string;
  search: string;
}

/**
 * An Envoy ext_authz check endpoint on the gateway's behalf. Only the gateway
 * may call one: the request must carry a caller proof for an allowed role,
 * checked before anything else. An allow is then bound to where the box's
 * request came from (`x-termag-source-ip`, set by Envoy): a box token works
 * only from its own box (services/boxSourceBinding.ts). nginx also keeps /termag/internal/ off the
 * plain :3040 listener, but the proof is what decides. Mounted
 * before express.json(). Logs under `[tag]` the box, owner and decision; never
 * a token or a body. Refusals and errors always; with `quietAllow`, an allow
 * only when TERMAG_DEBUG names the tag (services/debugLog.ts). The GitHub
 * broker sets it: every allowed git fetch and gh call was a journal line
 * shipped to Observability, a third of its records.
 */
export function gatewayCheckRouter(
  cfg: CallerProofConfig,
  tag: string,
  unavailable: string,
  decide: (check: CheckRequest) => Promise<AuthzDecision>,
  { quietAllow = false, bindSource = bindGatewayAllow }: { quietAllow?: boolean; bindSource?: typeof bindGatewayAllow } = {},
): Router {
  const router = Router();
  router.use(async (req: Request, res: Response) => {
    const q = req.url.indexOf('?');
    const path = q >= 0 ? req.url.slice(0, q) : req.url;
    const search = q >= 0 ? req.url.slice(q) : '';
    const refuse = (status: number, message: string, audit: string, headers: Record<string, string> = {}, body?: unknown) => {
      console.log(`[${tag}] ${req.method} ${path} -> ${status} ${audit}`);
      res.status(status).set(headers).json(body ?? { message });
    };
    try {
      if (!await verifyCallerProof(req.headers, cfg)) {
        refuse(403, 'Only the termag gateway can use this endpoint', 'no valid caller proof');
        return;
      }
      const decision = await decide({ req, path, search });
      // After the reply, so a decision's follow-up work (the MCP audit) never delays it.
      const settle = (outcome: AuthzOutcome) => {
        res.once('finish', () => { void decision.settle?.(outcome)?.catch(() => undefined); });
      };
      if (!decision.allow) {
        settle({ allow: false });
        refuse(decision.status, decision.message, decision.audit, decision.headers, decision.body);
        return;
      }
      // Every allow names its box; the token works only from that box's own
      // address (services/boxSourceBinding.ts). Here, after the decision, so a
      // check's own allow cache (the Claude check's) never skips it.
      const bound = await bindSource(tag, decision.headers, req.headers);
      if (!bound.ok) {
        settle({ allow: false, code: `source-binding-${bound.reason}` });
        refuse(bound.status, bound.message, bound.audit);
        return;
      }
      settle({ allow: true });
      if (quietAllow) debugLog(tag, () => decision.audit);
      else console.log(`[${tag}] ${decision.audit}`);
      res.status(200).set(decision.headers).end();
    } catch (err) {
      refuse(503, unavailable, `error ${(err as Error).message}`);
    }
  });
  return router;
}
