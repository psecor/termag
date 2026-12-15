/**
 * The MCP broker's ext_authz decision. A box's Claude
 * Code calls <broker>/c/<connector id>/… with the box's own agent token;
 * Envoy asks this whether to forward and where. The allow names the upstream
 * (x-termag-mcp-upstream) and the headers to send it (x-termag-mcp-h-<name>);
 * Envoy drops the box's token and every other x-termag-* header itself.
 *
 * Refusals are 403 and 404, never 401: a 401 from the broker would start
 * Claude Code's own OAuth discovery against it. A tool the owner's
 * mcp-tool-policy doesn't allow is a 400 with a JSON-RPC error
 * (services/mcpToolPolicy.ts): Claude Code shows that as the one call's error,
 * where a 403 would mark the whole server as needing auth.
 */

import { isApiConnector } from './apiBroker';
import { boxTokenFrom } from './githubBroker';
import { CheckBodyTooLargeError, type AuthzBox, type AuthzDecision, type AuthzOutcome, type BoxForToken } from './gatewayAuthz';
import { McpConnectorError, parseUpstream, relinkMessage, renderHeaders, validateHeaderTemplates, type Secrets } from './mcpConnectors';
import { McpNeedsLinkError } from './mcpOAuth';
import type { McpAuditRecord } from './mcpAuditLog';
import type { RunningTurn } from './runningChatTurns';
import { checkMcpBody, type ToolRule } from './mcpToolPolicy';

export interface McpConnectorRecord {
  id: string;
  userId: string;
  name: string;
  upstream: string;
  authType: string;
  headerTemplates: unknown;
  oauthMetadata?: unknown;
}

export interface McpAuthzRequest {
  path: string;
  authorization: string | undefined;
  // The box's request method and Content-Encoding, and its body as Envoy
  // forwarded it (empty when Envoy sent none). The body is read only for a
  // connector the tool policy restricts; it throws CheckBodyTooLargeError
  // past the check's limit.
  method?: string;
  contentEncoding?: string;
  body?: () => Promise<Buffer>;
}

export interface McpAuthzDeps {
  boxForToken: BoxForToken;
  // The connector by id, whoever owns it; never cached.
  connector: (id: string) => Promise<McpConnectorRecord | null>;
  secrets: (userId: string, connectorId: string) => Promise<Secrets>;
  // oauth: the access token, refreshed if it is about to expire; throws
  // McpNeedsLinkError when the user has to link (again).
  accessToken: (connector: McpConnectorRecord) => Promise<string>;
  termagUrl: string | null;
  allow?: Set<string>;
  // Why the owner's mcp-upstream-allowlist refuses the connector's URL, or
  // null when it allows it (services/mcpUpstreamAllowlist.ts upstreamRefusal).
  upstreamRefusal: (connector: McpConnectorRecord) => Promise<string | null>;
  // The owner's mcp-tool-policy rules for the connector's URL; empty (or
  // absent) when its tools are unrestricted (services/mcpToolPolicy.ts toolRulesFor).
  toolRules?: (connector: McpConnectorRecord) => Promise<ToolRule[]>;
  // Receives one record per tools/call the request carries, allowed or refused
  // (services/mcpAuditLog.ts). While it is set the body is read for every
  // request that has one, not only a restricted connector's. It must not throw.
  audit?: (record: McpAuditRecord) => void;
  // The chat turns the orchestrator has dispatched to the box and not seen end
  // (services/runningChatTurns.ts), for the audit's chat, turn and mode.
  runningTurns?: (instanceId: string) => RunningTurn[];
}

/** Server-verified scope for a single dispatched run. Never construct this from HTTP fields. */
export interface McpRunScope {
  userId: string;
  instanceId: string;
  expiresAt: number;
  connectors: ReadonlyMap<string, { upstream: string; rules: readonly ToolRule[] }>;
}

// Methods whose requests carry no body: the Streamable HTTP GET stream and
// the session's DELETE. Any other request to a restricted server must bring
// the body the check reads.
// How long the audit waits, before the answer, for the body of a request the policy did not read.
const BODY_WAIT_MS = 1000;
const BODYLESS = new Set(['GET', 'HEAD', 'DELETE', 'OPTIONS']);

// The audit's reason for each refusal: a fixed code, never the refusal's own
// text, which can carry what an upstream or a body said.
const reasonCodes = new WeakMap<AuthzDecision, string>();
function coded(code: string, d: AuthzDecision): AuthzDecision {
  reasonCodes.set(d, code);
  return d;
}

const rpcRefusal = (status: number, code: number, message: string, audit: string): AuthzDecision =>
  ({ allow: false, status, message, audit, body: { jsonrpc: '2.0', id: null, error: { code, message } } });

/**
 * The tool policy's verdict on the request: null when it may go on, with the
 * tools it calls in `calls`; else the refusal.
 */
async function toolPolicyRefusal(req: McpAuthzRequest, rules: readonly ToolRule[], connector: McpConnectorRecord, at: string, calls: string[]): Promise<AuthzDecision | null> {
  const server = `MCP server "${connector.name}"`;
  let body: Buffer;
  try {
    body = req.body ? await req.body() : Buffer.alloc(0);
  } catch (err) {
    if (!(err instanceof CheckBodyTooLargeError)) throw err;
    return coded('body-too-large', rpcRefusal(413, -32600, `This request to ${server} is too large for termag to check against its tool policy, so the termag MCP broker does not forward it`, `${at} body over ${err.limit} bytes`));
  }
  const method = (req.method ?? 'POST').toUpperCase();
  if (body.length === 0) {
    if (BODYLESS.has(method)) return null;
    return coded('body-unreadable', rpcRefusal(400, -32600, `termag couldn't read this request to ${server}, so the termag MCP broker does not forward it; termag's policy limits which of its tools can be called`, `${at} ${method} without a body`));
  }
  const verdict = checkMcpBody(body, req.contentEncoding, rules, server);
  if (verdict.ok) {
    calls.push(...verdict.calls);
    return null;
  }
  return coded(verdict.audit.startsWith('tool policy refused') ? 'tool-policy' : 'body-unreadable',
    { allow: false, status: verdict.status, message: 'refused by termag\'s MCP tool policy', audit: `${at} ${verdict.audit}`, body: verdict.body });
}

const CONNECTOR_PATH = /^\/c\/([a-z0-9]{1,40})(?:[/?]|$)/;

function deny(status: number, message: string, audit: string, code = 'refused'): AuthzDecision {
  return coded(code, { allow: false, status, message, audit });
}

const NOT_FOUND = 'No such MCP connector for this box\'s owner';

/**
 * Order: the box token and a managed box, then a connector the
 * box's owner owns (404 for anyone else's, so its existence never shows),
 * then its URL against the owner's allowlist, then its headers. No secret or upstream header value reaches an audit line.
 */
export async function decideMcpRequest(req: McpAuthzRequest, deps: McpAuthzDeps, runScope?: McpRunScope): Promise<AuthzDecision> {
  if (!deps.audit) return decide(req, deps, {}, runScope);
  // The body stream can be read once, and both the decision and the audit want it.
  const read = req.body;
  let cached: Promise<Buffer> | undefined;
  // Whether the read has finished, one way or the other: the audit reads the body only then, never waits on it.
  let bodyDone = false;
  const cachedReq = read ? {
    ...req,
    body: () => (cached ??= read().finally(() => { bodyDone = true; })),
  } : req;
  const bodyReady = () => bodyDone;
  const seen: Seen = {};
  let decision: AuthzDecision;
  try {
    decision = await decide(cachedReq, deps, seen, runScope);
  } catch (err) {
    // The check fails closed (the router answers 503): the call is still recorded as refused.
    if (seen.box && seen.connector) {
      const { box, connector } = seen;
      const audit = deps.audit;
      // The turns running when the check failed, not when the body wait ends.
      const turns = deps.runningTurns?.(box.instanceId) ?? [];
      // Off the 503's path: the body gets its bounded chance to arrive, and the record names the calls in it.
      void takeBody(cachedReq).then(() => auditCalls(cachedReq, audit, turns, box, connector, undefined, deny(503, '', ''), { allow: false, code: 'check-error' }, bodyReady));
    }
    throw err;
  }
  const { box, connector } = seen;
  if (!box || !connector) return decision;
  // The turns running at the decision, before the body wait.
  const turns = deps.runningTurns?.(box.instanceId) ?? [];
  // The body Envoy forwarded with the check is taken before the answer goes out: once Envoy has the answer it may
  // close the request, and what had not arrived by then is gone. A body that has not arrived within BODY_WAIT_MS is
  // not waited for. The audit parses it after the reply.
  await takeBody(cachedReq);
  const audit = deps.audit;
  // The record is written once the router has the final outcome, after the reply: the source-address check
  // that follows can refuse what this allowed; the parsing and the queueing happen then, off the answer's path.
  const settle = (outcome: AuthzOutcome) => auditCalls(cachedReq, audit, turns, box, connector, seen.calls, decision, outcome, bodyReady);
  return { ...decision, settle };
}

/**
 * Starts the read of the body of a request that has one and waits for it, at most BODY_WAIT_MS. Never rejects:
 * what the read failed or did not deliver is the audit's to record.
 */
async function takeBody(req: McpAuthzRequest): Promise<void> {
  if (!req.body || BODYLESS.has((req.method ?? 'POST').toUpperCase())) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    req.body().then(() => undefined, () => undefined),
    new Promise<void>(resolve => { timer = setTimeout(resolve, BODY_WAIT_MS); timer.unref(); }),
  ]);
  clearTimeout(timer);
}

interface Seen {
  box?: AuthzBox;
  connector?: McpConnectorRecord;
  // The tools/call names the tool policy read from the body, when it read it.
  calls?: string[];
}

/** The audit's chat, turn and mode for the turns running on the box. */
function turnFields(turns: RunningTurn[]): Pick<McpAuditRecord, 'chat_id' | 'turn_id' | 'permission_mode' | 'turn_source'> {
  if (turns.length === 0) return { chat_id: null, turn_id: null, permission_mode: null, turn_source: 'none' };
  if (turns.length === 1) return { chat_id: turns[0].chatKey, turn_id: turns[0].turnId, permission_mode: turns[0].permissionMode, turn_source: 'inferred' };
  return {
    chat_id: turns.map(t => t.chatKey), turn_id: turns.map(t => t.turnId), permission_mode: turns.map(t => t.permissionMode),
    turn_source: 'inferred-ambiguous',
  };
}

/**
 * One audit record per tools/call in the request, with its final outcome. The
 * reason is a fixed code: `allowed`, the refusal's code
 * from `coded`, or the router's (`source-binding-<why>`), then `:body-unreadable`
 * or `:body-too-large` on the null-tool record of a body that could not be read.
 * Never throws.
 */
async function auditCalls(
  req: McpAuthzRequest, audit: (r: McpAuditRecord) => void, turns: RunningTurn[], box: AuthzBox, connector: McpConnectorRecord,
  known: string[] | undefined, decision: AuthzDecision, outcome: AuthzOutcome, bodyReady: () => boolean,
): Promise<void> {
  try {
    let host = '';
    try {
      host = new URL(connector.upstream).host;
    } catch { /* an upstream that does not parse has no host to name */ }
    const reason = outcome.allow ? 'allowed' : (outcome.code ?? reasonCodes.get(decision) ?? 'refused');
    const base = {
      time: new Date().toISOString(), box_id: box.instanceId, owner: box.userId,
      ...turnFields(turns),
      connector_id: connector.id, server_host: host,
    };
    const verdict = outcome.allow ? 'allow' : 'refuse';
    const emit = (tool: string | null, why = reason) => audit({ ...base, tool, decision: verdict, reason: why });
    if (known) {
      for (const name of known) emit(name.slice(0, 200));
      return;
    }
    const method = (req.method ?? 'POST').toUpperCase();
    if (!req.body || BODYLESS.has(method)) return;
    // A body still arriving is not waited for.
    if (!bodyReady()) {
      emit(null, reason.startsWith('body-') ? reason : `${reason}:body-unreadable`);
      return;
    }
    let body: Buffer;
    try {
      body = await req.body();
    } catch (err) {
      const why = err instanceof CheckBodyTooLargeError ? 'body-too-large' : 'body-unreadable';
      emit(null, reason.startsWith('body-') ? reason : `${reason}:${why}`);
      return;
    }
    // An empty body carries no call; one the policy refused as unreadable is still a refusal to record.
    if (body.length === 0) {
      if (reason.startsWith('body-')) emit(null, reason);
      return;
    }
    // No rules: the same reading as the policy's, which refuses a body it cannot read for certain.
    const read = checkMcpBody(body, req.contentEncoding, [], `MCP server "${connector.name}"`);
    if (!read.ok) {
      emit(null, reason.startsWith('body-') ? reason : `${reason}:body-unreadable`);
      return;
    }
    for (const name of read.calls) emit(name.slice(0, 200));
  } catch {
    // Auditing never fails the request.
  }
}

async function decide(req: McpAuthzRequest, deps: McpAuthzDeps, seen: Seen, runScope?: McpRunScope): Promise<AuthzDecision> {
  const token = boxTokenFrom(req.authorization);
  if (!token) return deny(403, "The termag MCP broker needs this box's agent token (termag-mcp-headers)", 'no box token', 'no-box-token');
  const box = await deps.boxForToken(token);
  if (!box) return deny(403, 'Unknown or revoked box token', 'unknown box token', 'unknown-box-token');
  if (box.ownerRefusal) return deny(403, box.ownerRefusal, `user=${box.userId} instance=${box.instanceId} owner refused`, 'owner-suspended');
  if (!box.managed) return deny(403, 'Only a termag-managed box can use the MCP broker', `instance=${box.instanceId} not a managed box`, 'not-managed');
  seen.box = box;
  const who = `user=${box.userId} instance=${box.instanceId}`;
  if (runScope && (runScope.userId !== box.userId || runScope.instanceId !== box.instanceId
    || !Number.isFinite(runScope.expiresAt) || runScope.expiresAt <= Date.now())) {
    return deny(403, 'MCP access for this run is invalid or expired', `${who} invalid MCP run scope`);
  }
  const id = CONNECTOR_PATH.exec(req.path)?.[1];
  if (!id) return deny(404, NOT_FOUND, `${who} no connector in path`, 'no-connector');
  const scopedConnector = runScope?.connectors.get(id);
  if (runScope && !scopedConnector) return deny(404, NOT_FOUND, `${who} connector=${id} outside run scope`, 'no-connector');
  const connector = await deps.connector(id);
  if (!connector || connector.userId !== box.userId) return deny(404, NOT_FOUND, `${who} connector=${id} not found`, 'no-connector');
  if (scopedConnector && connector.upstream !== scopedConnector.upstream) {
    return deny(404, NOT_FOUND, `${who} connector=${id} changed upstream`, 'no-connector');
  }
  // An api connector's token is for the API broker's allowlist only
  // (services/apiBroker.ts), never for any path under its upstream.
  if (isApiConnector(connector)) return deny(404, NOT_FOUND, `${who} connector=${id} is an API connector`, 'no-connector');
  seen.connector = connector;
  const at = `${who} connector=${id}`;
  // Before any token or secret is read, so a connector off the list never refreshes one.
  const refusal = await deps.upstreamRefusal(connector);
  if (refusal) {
    return deny(403, `MCP server "${connector.name}": ${refusal}, so the termag MCP broker does not forward to it`, `${at} upstream refused: ${refusal}`, 'upstream-refused');
  }
  // Also before any credential: a refused tool never refreshes a token.
  const currentRules = deps.toolRules ? await deps.toolRules(connector) : [];
  const rules = scopedConnector ? [...scopedConnector.rules, ...currentRules] : currentRules;
  const calls: string[] = [];
  if (rules.length > 0) {
    const refused = await toolPolicyRefusal(req, rules, connector, at, calls);
    if (refused) return refused;
    // The policy read the body for certain: the audit takes its calls as they are.
    seen.calls = calls;
  }
  const relink = relinkMessage(connector.name, connector.id, deps.termagUrl);
  let headers: Record<string, string>;
  if (connector.authType === 'oauth') {
    try {
      headers = { authorization: `Bearer ${await deps.accessToken(connector)}` };
    } catch (err) {
      if (err instanceof McpNeedsLinkError) return deny(403, relink, `${at} needs link (${err.message.slice(0, 200)})`, 'needs-link');
      return deny(403, `MCP server "${connector.name}": termag could not get a token for it; try again, or re-link it on the termag Settings page`,
        `${at} token error ${(err as Error).message.slice(0, 200)}`, 'token-error');
    }
  } else if (connector.authType === 'static') {
    try {
      // Re-checked on every request: a row written under looser rules must not
      // set a header the broker reserves.
      const templates = validateHeaderTemplates(connector.headerTemplates);
      headers = renderHeaders(templates, await deps.secrets(box.userId, connector.id));
    } catch (err) {
      if (!(err instanceof McpConnectorError)) throw err;
      return deny(403, `MCP server "${connector.name}": ${err.message}. Set it on the termag Settings page`, `${at} ${err.message}`, 'credential-error');
    }
  } else {
    return deny(403, relink, `${at} unknown auth type ${connector.authType}`, 'unknown-auth-type');
  }
  let target: string;
  try {
    target = parseUpstream(connector.upstream, deps.allow).envoyTarget;
  } catch {
    return deny(403, `MCP server "${connector.name}" has an upstream termag no longer accepts; fix it on the termag Settings page`, `${at} bad upstream`, 'bad-upstream');
  }
  return {
    allow: true,
    audit: `${at} ${req.path.slice(0, 200)}${calls.length ? ` tools=${calls.map(n => JSON.stringify(n.slice(0, 100))).join(',')}` : ''} allowed`,
    headers: {
      'x-termag-user': box.userId,
      'x-termag-instance': box.instanceId,
      'x-termag-mcp-connector': connector.id,
      'x-termag-mcp-relink': relink,
      'x-termag-mcp-upstream': target,
      ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [`x-termag-mcp-h-${k}`, v])),
    },
  };
}
