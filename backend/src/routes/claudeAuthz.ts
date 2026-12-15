import type { Router } from 'express';
import { prisma } from '../db';
import type { CallerProofConfig } from '../services/callerIdentity';
import { decideClaudeRequest } from '../services/claudeAuthz';
import { getClaudeGatewayConfig } from '../services/claudeGateway';
import { CHAT_CODEX_FLAG } from '../services/codexChatModel';
import { codexAstraOn } from '../services/codexModelFlag';
import type { AuthzBox } from '../services/gatewayAuthz';
import { boolVariation } from '../services/featureFlags';
import { boxForTokenAt, gatewayCheckRouter } from './gatewayCheck';

async function gatewayEnabled(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { claudeGatewayEnabled: true } });
  return !!user?.claudeGatewayEnabled;
}

/** chat-codex-enabled for the box's user and box: a Codex call (`/openai/…`) needs it (services/claudeAuthz.ts). */
async function codexEnabled(box: AuthzBox): Promise<boolean> {
  if (!box.ld) return false;
  // The token's box can be cached across a Try early switch. Read the owner's
  // current preferences so their next model request observes the switch.
  const preferences = await prisma.user.findUnique({
    where: { id: box.userId }, select: { earlyAccess: true, earlyAccessOff: true },
  });
  return !!preferences && boolVariation(CHAT_CODEX_FLAG, { ...box.ld.user, ...preferences }, false, box.ld.box);
}

/**
 * Envoy's ext_authz check for the Claude gateway: the gateway's Bedrock
 * listener calls this for every model call, with the call's path appended:
 * Claude's (`/model/…`) and Codex's (`/openai/v1/responses`, behind chat-codex-enabled).
 * Envoy sends no body.
 */
export function claudeAuthzRouter(cfg: CallerProofConfig): Router {
  return gatewayCheckRouter(cfg, 'CLAUDE-AUTHZ', 'The termag Claude gateway could not check this request', ({ req, path }) =>
    decideClaudeRequest(
      { path, authorization: req.headers.authorization },
      {
        configured: getClaudeGatewayConfig() !== null,
        boxForToken: boxForTokenAt('claudeGateway'),
        gatewayEnabled,
        codexEnabled,
        codexAstraEnabled: async box => !!box.ld && codexAstraOn(box.ld.user),
      },
    ));
}
