import type { Request, Router } from 'express';
import type { CallerProofConfig } from '../services/callerIdentity';
import { getCredentialStoreConfig, githubOrgsSource, githubStoreDeps, githubTokenSource } from '../services/credentialStore';
import { recheckGithub } from '../services/githubCredential';
import { decideGithubRequest, oncePerUser } from '../services/githubAuthz';
import { logTicketUrl, orchestratorBaseUrl, signLogTicket } from '../services/githubActionsLogs';
import type { AuthzBox } from '../services/gatewayAuthz';
import { boolVariation } from '../services/featureFlags';
import { poolGithubTokenSource } from '../services/poolCredential';
import { poolEnvironmentRepos } from '../services/poolEnvironmentRepos';
import { boxForTokenAt, gatewayCheckRouter, readCheckBody } from './gatewayCheck';

// After an SSO refusal, re-probe the owner's token (at most every 2 minutes):
// once they authorize it, the stored state turns ok and the next request passes.
const recheckAfterSso = oncePerUser(userId => {
  const cfg = getCredentialStoreConfig();
  if (!cfg) return;
  recheckGithub(githubStoreDeps(cfg, userId)).catch(err => {
    console.warn(`[GH-AUTHZ] re-check after an SSO refusal failed for user=${userId}: ${(err as Error).message}`);
  });
}, 2 * 60_000);

/**
 * Where an Actions log download is sent (services/githubActionsLogs.ts): a
 * ticket on the orchestrator's AGENT_WS_URL origin, which every box reaches,
 * with github-broker-actions-logs-enabled on for the owner and box. Null
 * otherwise, and the broker refuses the download as before. Never signed
 * with a fallback secret: without SESSION_SECRET anyone could forge a ticket.
 */
export async function actionsLogUrl(box: AuthzBox, restPath: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const base = orchestratorBaseUrl(env.AGENT_WS_URL);
  const secret = env.SESSION_SECRET;
  if (!base || !secret || !box.ld) return null;
  if (!await boolVariation('github-broker-actions-logs-enabled', box.ld.user, false, box.ld.box)) return null;
  return logTicketUrl(base, signLogTicket({ userId: box.userId, instanceId: box.instanceId, path: restPath }, secret));
}

// Envoy sends a body only for the checks that read one, and caps it lower.
const MAX_BODY = 8 * 1024 * 1024;

const readBody = async (req: Request): Promise<string> => (await readCheckBody(req, MAX_BODY)).toString('utf8');

/**
 * Envoy's ext_authz check for the GitHub broker: the gateway's GitHub listener
 * calls this for every request, with the request's own method and path
 * appended.
 */
export function githubAuthzRouter(cfg: CallerProofConfig): Router {
  // Allowed calls are a debug line (TERMAG_DEBUG=GH-AUTHZ): one per git and
  // gh request from every box. Refusals still log.
  const quiet = { quietAllow: true };
  return gatewayCheckRouter(cfg, 'GH-AUTHZ', 'The termag GitHub broker could not check this request', async ({ req, path, search }) => {
    const body = req.method === 'GET' || req.method === 'HEAD' ? '' : await readBody(req);
    return decideGithubRequest(
      { method: req.method, path, search, authorization: req.headers.authorization, body },
      {
        boxForToken: boxForTokenAt('githubBroker'),
        ownerToken: githubTokenSource,
        ownerOrgs: githubOrgsSource,
        onSsoRequired: recheckAfterSso,
        // The environment pool's rule: a preparing pool box's fetches of its environment's repositories.
        poolToken: poolGithubTokenSource,
        poolEnvironmentRepos,
        actionsLogUrl: (box, restPath) => actionsLogUrl(box, restPath),
      },
    );
  }, quiet);
}
