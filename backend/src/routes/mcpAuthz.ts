import type { Router } from 'express';
import type { CallerProofConfig } from '../services/callerIdentity';
import { termagUrlFromEnv } from '../services/claudeRunnerNotices';
import { decideApiRequest, isApiBrokerPath } from '../services/apiBroker';
import { mcpAuditSink } from '../services/mcpAuditLog';
import { runningTurnsForBox } from '../services/runningChatTurns';
import { decideMcpRequest } from '../services/mcpAuthz';
import {
  apiBrokerEnabledForBox, findConnector, listConnectors, oauthAccessToken, readConnectorSecrets, toolPolicyForUserId, upstreamAllowlistForUserId,
} from '../services/mcpConnectorStore';
import { toolRulesFor } from '../services/mcpToolPolicy';
import { upstreamRefusal } from '../services/mcpUpstreamAllowlist';
import { upstreamTestAllow } from '../services/mcpConnectors';
import { boxForTokenAt, gatewayCheckRouter, readCheckBody } from './gatewayCheck';

// Envoy caps the body it forwards lower (the MCP route's with_request_body)
// and answers 413 itself past that; this bounds what the check buffers.
const MAX_CHECK_BODY = 8 * 1024 * 1024;

/**
 * Envoy's ext_authz check for the MCP broker listener: every request a box
 * makes to <broker>/c/<connector id>/… (an MCP server)
 * or <broker>/c/<provider>@<host>/… (a provider's REST API, "Plain HTTP
 * APIs"), path appended. Envoy forwards the request's body too; it is read
 * only for a connector whose tools the owner's mcp-tool-policy restricts.
 */
export function mcpAuthzRouter(cfg: CallerProofConfig): Router {
  return gatewayCheckRouter(cfg, 'MCP-AUTHZ', 'The termag MCP broker could not check this request', ({ req, path }) => {
    const boxForToken = boxForTokenAt('mcpGateway');
    if (isApiBrokerPath(path)) {
      return decideApiRequest({ path, authorization: req.headers.authorization }, {
        boxForToken,
        flagOn: box => apiBrokerEnabledForBox(box.userId, box.instanceId),
        connectors: listConnectors,
        accessToken: oauthAccessToken,
        termagUrl: termagUrlFromEnv(),
      });
    }
    return decideMcpRequest(
      {
        path,
        authorization: req.headers.authorization,
        method: req.method,
        contentEncoding: req.headers['content-encoding'],
        body: () => readCheckBody(req, MAX_CHECK_BODY),
      },
      {
        boxForToken,
        connector: findConnector,
        secrets: readConnectorSecrets,
        accessToken: oauthAccessToken,
        termagUrl: termagUrlFromEnv(),
        allow: upstreamTestAllow(),
        upstreamRefusal: async c => upstreamRefusal(await upstreamAllowlistForUserId(c.userId), c.upstream),
        toolRules: async c => toolRulesFor(await toolPolicyForUserId(c.userId), c.upstream),
        audit: mcpAuditSink()?.record,
        runningTurns: runningTurnsForBox,
      },
    );
  }, { quietAllow: true });
}
