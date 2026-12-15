'use strict';
/**
 * How the agent presents its token when it dials /termag/ws/agent.
 *
 * The token goes in an `Authorization: Bearer` header. It used to go in the
 * URL as `?token=`, which put it in every nginx and ALB request line on the
 * orchestrator. An orchestrator from before the header closes a header-only
 * upgrade with 1008 'token param required' (and newer ones never send that
 * reason), so on exactly that close the agent redials once with the token in
 * the query string, and tries the header again on its next reconnect.
 */

const LEGACY_REFUSAL = 'token param required';

// The agent's version, `<package version>+<commit>`, on the upgrade, so the
// orchestrator can say which agent it refused (backend services/agentWsRefusals.ts).
const AGENT_VERSION_HEADER = 'X-Termag-Agent';

function agentVersionValue(version, commit) {
  const v = String(version || 'unknown').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32) || 'unknown';
  const c = commit ? String(commit).replace(/[^0-9a-f]/gi, '').slice(0, 12) : '';
  return c ? `${v}+${c}` : v;
}

function dialArgs(termagUrl, token, { tokenInQuery = false, agentVersion = null } = {}) {
  const url = new URL(termagUrl);
  url.searchParams.delete('token');
  const headers = agentVersion ? { [AGENT_VERSION_HEADER]: agentVersion } : {};
  if (tokenInQuery) {
    url.searchParams.set('token', token);
    return { url: url.toString(), options: agentVersion ? { headers } : {} };
  }
  return { url: url.toString(), options: { headers: { Authorization: `Bearer ${token}`, ...headers } } };
}

function refusedForWantOfQueryToken(code, reason) {
  return code === 1008 && String(reason) === LEGACY_REFUSAL;
}

// The close code of an orchestrator that is draining for a deploy (backend
// services/orchestratorDrain.ts): another process serves behind the same
// address, so the agent redials at once instead of after its usual interval.
const DRAIN_CLOSE_CODE = 4503;
const DRAIN_REDIAL_MS = [250, 500, 1000, 2000];
const DRAIN_JITTER_MS = 500;

/**
 * How long to wait before redialling after a close. `drainCloses` counts drain
 * closes in a row: a redial the load balancer sent back to the draining
 * process is refused with the same code, so those back off, never past the
 * normal interval. A small jitter keeps a fleet from redialling in lockstep.
 */
function redialDelayMs(code, drainCloses, intervalSeconds, random = Math.random, tokenRefusals = 0) {
  const normal = intervalSeconds * 1000;
  if (tokenRefusals > 0) return tokenRefusalDelayMs(tokenRefusals, normal, random);
  if (code !== DRAIN_CLOSE_CODE) return normal;
  const base = DRAIN_REDIAL_MS[Math.min(Math.max(drainCloses - 1, 0), DRAIN_REDIAL_MS.length - 1)];
  return Math.min(base + Math.floor(random() * DRAIN_JITTER_MS), normal);
}

// The orchestrator's 1008 reasons that mean this agent's token will not be
// accepted on any redial (backend index.ts, /ws/agent): only a new token, which
// re-running host setup or restarting the box writes and restarts the agent
// with, ends them. Redialling every 5 s against them for weeks is what two
// host agents on the orchestrator did in November 2026. Every other close,
// 'auth error' (a database hiccup) and 'box is quarantined' included, keeps
// its old delay.
const TOKEN_REFUSALS = new Set([
  'invalid or revoked token',
  'token scope does not permit agent connections',
  'agent token must carry a user or an instance',
]);
/** The longest wait between redials after token refusals. */
const TOKEN_REFUSAL_MAX_MS = 10 * 60_000;

function refusedForToken(code, reason) {
  return code === 1008 && TOKEN_REFUSALS.has(String(reason));
}

/**
 * The token-refusal streak after a close. A token refusal adds one. The legacy
 * orchestrator's 'token param required' close is not itself a refusal — it is
 * the handshake that gets the token into the query string — but it must not
 * clear the streak: on a query-only orchestrator the redial it triggers is then
 * refused for the revoked token, and resetting here would make every one of
 * those look like the first, keeping the agent at the normal interval forever.
 * Any other close resets.
 */
function nextTokenRefusals(prev, code, reason, retryWithQueryToken = false) {
  if (refusedForToken(code, reason)) return prev + 1;
  return retryWithQueryToken ? prev : 0;
}

/**
 * After `n` token refusals in a row: the normal interval, doubling with each
 * one, to TOKEN_REFUSAL_MAX_MS, with up to 10% jitter so a fleet whose tokens
 * were revoked together doesn't redial in lockstep.
 */
function tokenRefusalDelayMs(n, normalMs, random = Math.random) {
  const base = Math.min(normalMs * 2 ** Math.min(Math.max(n - 1, 0), 20), TOKEN_REFUSAL_MAX_MS);
  return Math.min(base + Math.floor(random() * base * 0.1), TOKEN_REFUSAL_MAX_MS);
}

/** The agent's log line for a close: the code, and the orchestrator's reason when it gave one. */
function closeLine(code, reason, delayMs, tokenRefusals = 0) {
  const why = String(reason || '').replace(/[\r\n]+/g, ' ').slice(0, 200);
  const head = `[AGENT] Disconnected (${code}${why ? `: ${why}` : ''}). Reconnecting in ${(delayMs / 1000).toFixed(1)}s...`;
  if (tokenRefusals === 0) return head;
  return `${head} The orchestrator refused this agent's token (${tokenRefusals} in a row), so it backs off up to ${TOKEN_REFUSAL_MAX_MS / 60_000} min between tries. ` +
    'It needs a new token: on a box, stop and start the box; for host mode, sign in to termag again (host setup mints a new token and restarts this agent).';
}

module.exports = {
  dialArgs, refusedForWantOfQueryToken, redialDelayMs, refusedForToken, nextTokenRefusals, tokenRefusalDelayMs, closeLine, agentVersionValue,
  LEGACY_REFUSAL, DRAIN_CLOSE_CODE, AGENT_VERSION_HEADER, TOKEN_REFUSAL_MAX_MS,
};
