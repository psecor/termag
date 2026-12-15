/**
 * The Claude gateway's per-request decision, answered to Envoy's ext_authz
 * (routes/claudeAuthz.ts). Claude Code sends the box's agent token as
 * `Authorization: Bearer` (its apiKeyHelper prints it); Envoy asks this for
 * every Bedrock call and, on an allow, drops the token and signs the call with
 * the gateway's own role.
 *
 * An allow is remembered for ALLOW_TTL_MS per token, so a session's stream of
 * calls costs one database read every few seconds rather than one per call.
 * Refusals are never remembered. Revoking a token, terminating its box or
 * turning the gateway off therefore takes effect within ALLOW_TTL_MS.
 *
 * The same listener serves Codex's calls (`POST /openai/v1/responses`, OpenAI's GPT models on Bedrock's
 * OpenAI-compatible API). A path under `/openai/` is allowed only for a box whose
 * user has chat-codex-enabled (`codexEnabled`), read on every call, cached allows included, so turning the flag off
 * stops a box's Codex at once. Its refusals are OpenAI's error shape (`{ error: { type, code, message } }`), which
 * Codex shows, as the gateway's own model and store refusals are.
 */

import { createHash } from 'crypto';
import { posix } from 'path';
import type { AuthzDecision, AuthzBox, BoxForToken } from './gatewayAuthz';

export const ALLOW_TTL_MS = 15_000;

export interface ClaudeAuthzRequest {
  path: string;
  authorization: string | undefined;
}

export interface ClaudeAuthzDeps {
  // The orchestrator has a gateway config (getClaudeGatewayConfig).
  configured: boolean;
  boxForToken: BoxForToken;
  gatewayEnabled: (userId: string) => Promise<boolean>;
  /** chat-codex-enabled for the box's user (and box): what a call under `/openai/` needs. */
  codexEnabled: (box: AuthzBox) => Promise<boolean>;
  /** chat-codex-astra-enabled for the box's user. Envoy checks the model in the body. */
  codexAstraEnabled: (box: AuthzBox) => Promise<boolean>;
  now?: () => number;
}

const allowed = new Map<string, { box: AuthzBox; at: number }>();

/** Forgets this user's remembered allows, so a suspension (services/suspension.ts) takes effect on the next call in this process. */
export function forgetClaudeAllowsFor(userId: string): void {
  for (const [k, v] of allowed) if (v.box.userId === userId) allowed.delete(k);
}

function deny(status: number, message: string, audit: string): AuthzDecision {
  return {
    allow: false, status, message, audit,
    ...(status === 401 ? { headers: { 'www-authenticate': 'Bearer realm="termag Claude gateway"' } } : {}),
  };
}

/**
 * A call of Codex's (OpenAI's API under the gateway's `/openai/`), however the path is spelled: percent-escapes
 * decoded, dot segments and repeated slashes resolved, any case. Envoy routes on its own normalised path; this
 * reads the one it sent the check the same way, so no spelling of an `/openai/` call passes as a Claude one.
 */
export function isOpenAiPath(path: string): boolean {
  let p = path;
  try { p = decodeURIComponent(path); } catch { /* a malformed escape: read it as it is */ }
  return /^openai(\/|$)/i.test(posix.normalize(`/${p}`).replace(/^\/+/, ''));
}

/** A refusal in OpenAI's error shape, for Codex (it shows `error.message`). */
function openAiDeny(d: AuthzDecision, code: string): AuthzDecision {
  if (d.allow) return d;
  const type = d.status === 401 ? 'authentication_error' : 'permission_error';
  return { ...d, body: { error: { type, code, message: d.message } } };
}

export function bearerFrom(authorization: string | undefined): string | null {
  const m = /^\s*bearer\s+(\S+)\s*$/i.exec(authorization ?? '');
  return m ? m[1] : null;
}

function allow(box: AuthzBox, path: string, cached: boolean): AuthzDecision {
  return {
    allow: true,
    audit: `user=${box.userId} instance=${box.instanceId} ${path.slice(0, 200)} allowed${cached ? ' (cached)' : ''}`,
    headers: {
      'x-termag-user': box.userId,
      'x-termag-instance': box.instanceId,
      ...(box.email ? { 'x-termag-email': box.email } : {}),
    },
  };
}

export async function decideClaudeRequest(req: ClaudeAuthzRequest, deps: ClaudeAuthzDeps): Promise<AuthzDecision> {
  const { decision, box } = await decideBox(req, deps);
  if (!isOpenAiPath(req.path)) return decision;
  if (!decision.allow || !box) return openAiDeny(decision, !decision.allow && decision.status === 401 ? 'invalid_box_token' : 'gateway_refused');
  if (!await deps.codexEnabled(box)) {
    return openAiDeny(deny(403, 'Codex through the termag gateway is not on for you (chat-codex-enabled)', `user=${box.userId} instance=${box.instanceId} ${req.path.slice(0, 200)} codex off`), 'codex_not_enabled');
  }
  if (await deps.codexAstraEnabled(box)) {
    return { ...decision, headers: { ...decision.headers, 'x-termag-codex-astra': 'true' } };
  }
  return decision;
}

/** The box's token, as for any Claude call: the decision, and the box it names when there is one. */
async function decideBox(req: ClaudeAuthzRequest, deps: ClaudeAuthzDeps): Promise<{ decision: AuthzDecision; box?: AuthzBox }> {
  const now = deps.now ?? Date.now;
  const no = (status: number, message: string, audit: string) => ({ decision: deny(status, message, audit) });
  if (!deps.configured) return no(403, 'The termag orchestrator has no Claude gateway configured', 'gateway not configured');
  const token = bearerFrom(req.authorization);
  if (!token) return no(401, "The termag Claude gateway needs this box's agent token", 'no box token');

  const key = createHash('sha256').update(token).digest('hex');
  const hit = allowed.get(key);
  if (hit && now() - hit.at < ALLOW_TTL_MS) return { decision: allow(hit.box, req.path, true), box: hit.box };
  allowed.delete(key);

  const box = await deps.boxForToken(token);
  if (!box) return no(401, 'Unknown or revoked box token', 'unknown box token');
  if (box.ownerRefusal) return no(403, box.ownerRefusal, `user=${box.userId} instance=${box.instanceId} owner refused`);
  if (!box.managed) return no(403, 'Only a termag-managed box can use the Claude gateway', `instance=${box.instanceId} not a managed box`);
  if (!await deps.gatewayEnabled(box.userId)) {
    return no(403, 'Claude through the termag gateway is turned off on the Credentials page', `user=${box.userId} instance=${box.instanceId} gateway turned off`);
  }

  for (const [k, v] of allowed) if (now() - v.at >= ALLOW_TTL_MS) allowed.delete(k);
  allowed.set(key, { box, at: now() });
  return { decision: allow(box, req.path, false), box };
}
