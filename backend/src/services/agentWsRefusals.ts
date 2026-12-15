// Why the orchestrator closed an agent's /ws/agent socket with 1008, said in
// the log with the fields that tell one account from another.
//
// Before this, none of the /ws/agent refusals logged anything on the server
// and the agent printed only the code, so a host agent whose token had been
// revoked redialled every 5 s for weeks and telemetry could not say whose it
// was or why (two orchestrator accounts in November 2026,
// the outage-alerts pool-ws findings, B1).
//
// Each refusal is a structured OTel log record (scope `termag.agent-ws`,
// `event.name` `termag.agent_ws.refused`) plus one journal line. Never the
// token: only its row id, which the token list and the database already show.
// A loop refuses the same agent over and over, so the same cause for the same
// token (or, without a row, the same peer) is logged once per
// REFUSAL_LOG_EVERY_MS, with how many refusals the gap held.
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import type { IncomingHttpHeaders } from 'http';

/** The header the agent sends its version in (agent/agent-dial.js AGENT_VERSION_HEADER). */
export const AGENT_VERSION_HEADER = 'x-termag-agent';

/**
 * The 1008 close reasons /ws/agent sends when this agent's token will not be
 * accepted on any redial, verbatim. The agent keys its backoff on these exact
 * strings (agent/agent-dial.js TOKEN_REFUSALS), so the handler in index.ts must
 * send these constants and a test must take them from here rather than re-type
 * them: a changed reason then fails the agent's own `refusedForToken` instead
 * of silently turning the token backoff off.
 */
export const TOKEN_REFUSAL_REASONS = {
  invalidOrRevoked: 'invalid or revoked token',
  wrongScope: 'token scope does not permit agent connections',
  noOwner: 'agent token must carry a user or an instance',
} as const;

export type AgentWsRefusalCause =
  | 'missing-token'
  | 'query-token'
  | 'unknown-token'
  | 'revoked-token'
  | 'owner-suspended'
  | 'expired-token'
  | 'wrong-scope'
  | 'quarantined'
  | 'source-binding'
  | 'no-owner'
  | 'auth-error';

export interface AgentWsRefusal {
  cause: AgentWsRefusalCause;
  /** The close frame's reason text, as the agent sees it. */
  reason: string;
  tokenId?: string | null;
  userId?: string | null;
  unixUser?: string | null;
  instanceId?: string | null;
  /** The token row's revokedAt / expiresAt, for revoked-token and expired-token. */
  revokedAt?: Date | null;
  expiresAt?: Date | null;
  agentVersion?: string | null;
  peer?: string | null;
}

export const REFUSAL_LOG_EVERY_MS = 10 * 60_000;
const MAX_KEYS = 2000;

/**
 * The agent's version from its upgrade request, or null. Agents before the
 * header send none. Only a short run of version characters is kept, so a
 * header cannot put anything else in the log.
 */
export function agentVersionFromHeaders(headers: IncomingHttpHeaders): string | null {
  const raw = headers[AGENT_VERSION_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const m = /^[A-Za-z0-9._+-]{1,64}$/.exec(value.trim());
  return m ? m[0] : null;
}

/** The attributes of one refusal's log record; empty fields are left out. Pure. */
export function refusalAttributes(r: AgentWsRefusal, suppressed = 0): Record<string, string | number> {
  const a: Record<string, string | number> = {
    'event.name': 'termag.agent_ws.refused',
    'termag.agent_ws.cause': r.cause,
    'termag.agent_ws.reason': r.reason,
    'termag.ws.close_code': 1008,
  };
  const put = (k: string, v: string | null | undefined) => { if (v) a[k] = v; };
  put('termag.agent_token.id', r.tokenId);
  put('user.id', r.userId);
  put('termag.unix_user', r.unixUser);
  put('termag.instance.id', r.instanceId);
  put('termag.agent_token.revoked_at', r.revokedAt?.toISOString());
  put('termag.agent_token.expires_at', r.expiresAt?.toISOString());
  put('termag.agent.version', r.agentVersion);
  put('termag.agent_ws.peer', r.peer);
  if (suppressed > 0) a['termag.agent_ws.suppressed'] = suppressed;
  return a;
}

/** The journal line for one refusal. Pure. */
export function refusalLine(r: AgentWsRefusal, suppressed = 0): string {
  const parts = [`cause=${r.cause}`, `reason=${JSON.stringify(r.reason)}`];
  const put = (k: string, v: string | null | undefined) => { if (v) parts.push(`${k}=${v}`); };
  put('token', r.tokenId);
  put('user', r.userId);
  put('unix', r.unixUser);
  put('instance', r.instanceId);
  put('revokedAt', r.revokedAt?.toISOString());
  put('expiresAt', r.expiresAt?.toISOString());
  parts.push(`agent=${r.agentVersion ?? 'unknown'}`);
  put('peer', r.peer);
  if (suppressed > 0) parts.push(`(${suppressed} more since the last line)`);
  return `[AGENT-WS] refused ${parts.join(' ')}`;
}

/**
 * Once per REFUSAL_LOG_EVERY_MS per key: `log` says whether to write this
 * one and how many it held back since the last.
 */
export class RefusalThrottle {
  private seen = new Map<string, { at: number; held: number }>();

  constructor(private everyMs = REFUSAL_LOG_EVERY_MS) {}

  static keyOf(r: AgentWsRefusal): string {
    return `${r.cause}|${r.tokenId ?? r.instanceId ?? r.userId ?? `peer:${r.peer ?? '?'}`}`;
  }

  log(key: string, now: number): { log: boolean; suppressed: number } {
    const s = this.seen.get(key);
    if (s && now - s.at < this.everyMs) {
      s.held += 1;
      return { log: false, suppressed: 0 };
    }
    if (!s && this.seen.size >= MAX_KEYS) {
      for (const [k, v] of this.seen) if (now - v.at >= this.everyMs) this.seen.delete(k);
      if (this.seen.size >= MAX_KEYS) this.seen.delete(this.seen.keys().next().value as string);
    }
    this.seen.set(key, { at: now, held: 0 });
    return { log: true, suppressed: s?.held ?? 0 };
  }
}

const throttle = new RefusalThrottle();

/** Log one refusal (throttled). Never throws: logging must not change the close. */
export function recordAgentWsRefusal(r: AgentWsRefusal, now = Date.now()): void {
  try {
    const { log, suppressed } = throttle.log(RefusalThrottle.keyOf(r), now);
    if (!log) return;
    console.warn(refusalLine(r, suppressed));
    logs.getLogger('termag.agent-ws').emit({
      eventName: 'termag.agent_ws.refused',
      severityNumber: SeverityNumber.WARN,
      severityText: 'WARN',
      body: `agent socket refused: ${r.cause}`,
      attributes: refusalAttributes(r, suppressed),
    });
  } catch (err) {
    console.warn('[AGENT-WS] could not log a refusal:', (err as Error).message);
  }
}
