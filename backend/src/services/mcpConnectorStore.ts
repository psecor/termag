/**
 * Database side of MCP connectors: the mcp_connectors
 * rows and their secrets in user_credentials.
 * The rules live in mcpConnectors.ts; this file only reads and writes.
 */

import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import {
  getCredentialStoreConfig, openCredential, readCredential, sealCredential, writeCredentials, deleteCredentials,
} from './credentialStore';
import { API_BROKER_FLAG } from './apiBroker';
import { boolVariation, jsonVariation, jsonVariationOrUnknown, flagSourceEnabled } from './featureFlags';
import type { FlagUser } from './featureFlags';
import { loopbackAllowed, LOOPBACK_SERVERS_FLAG } from './mcpOAuthLoopback';
import { asSecrets, defaultConnectors, mcpCredentialProvider, MCP_DEFAULTS_FLAG, type DefaultConnector, type Secrets } from './mcpConnectors';
import { forgetOAuth, freshAccessToken, refreshTokens, revokeToken, type DiscoveredOAuth, type OAuthClient, type OAuthLockIo, type OAuthTokens, type StoredOAuth } from './mcpOAuth';
import { safeOAuthHttp } from './mcpOAuthHttp';
import { MCP_SCOPE_LABELS_FLAG, parseScopeLabels, type ScopeLabels } from './mcpOAuthScopes';
import { MCP_TOOL_POLICY_FLAG, parseToolPolicy, TOOL_POLICY_NOT_LOADED, UNLOADED_TOOL_POLICY, type ToolPolicy } from './mcpToolPolicy';
import { MCP_UPSTREAM_ALLOWLIST_FLAG, parseUpstreamAllowlist, UNLOADED_ALLOWLIST, type UpstreamAllowlist } from './mcpUpstreamAllowlist';

const LD_USER_SELECT = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

/** Scope labels for the scope checklist (the mcp-oauth-scope-labels flag); Slack's table while the flag serves nothing. */
export async function scopeLabelsForUser(user: FlagUser): Promise<ScopeLabels> {
  return parseScopeLabels(await jsonVariation(MCP_SCOPE_LABELS_FLAG, user, null));
}

/**
 * The MCP server URLs this user's connectors may use (the mcp-upstream-allowlist
 * flag, from TERMAG_FLAGS). Unset, it is the fallback [], which allows nothing:
 * a deployment lists the MCP servers its connectors may use.
 */
export async function upstreamAllowlistForUser(user: FlagUser): Promise<UpstreamAllowlist> {
  const served = await jsonVariationOrUnknown(MCP_UPSTREAM_ALLOWLIST_FLAG, user, []);
  return served ? parseUpstreamAllowlist(served.value) : UNLOADED_ALLOWLIST;
}

/** upstreamAllowlistForUser for a connector's owner, by id; nothing is allowed when there is no such user. */
export async function upstreamAllowlistForUserId(userId: string): Promise<UpstreamAllowlist> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT });
  return user ? upstreamAllowlistForUser(user) : { loaded: true, entries: [] };
}

let warnedUnloaded = false;

/**
 * Which tools this user's connectors may call (the mcp-tool-policy flag).
 * UNLOADED_TOOL_POLICY, which refuses every tools/call, when the orchestrator
 * never loaded the flag: no flag source, or an evaluation that errored
 * (not initialised, the flag unknown). An outage after the first load keeps the
 * SDK's last value.
 */
export async function toolPolicyForUser(user: FlagUser): Promise<ToolPolicy> {
  const served = flagSourceEnabled() ? await jsonVariationOrUnknown(MCP_TOOL_POLICY_FLAG, user, {}) : null;
  if (served) return parseToolPolicy(served.value);
  if (!warnedUnloaded) {
    warnedUnloaded = true;
    console.warn(`[MCP] ${MCP_TOOL_POLICY_FLAG}: never loaded (no SDK key, SDK not initialised or failed, or the flag is missing): ${TOOL_POLICY_NOT_LOADED}, so every tools/call is refused`);
  }
  return UNLOADED_TOOL_POLICY;
}

/** toolPolicyForUser for a connector's owner, by id; every tools/call is refused when there is no such user. */
export async function toolPolicyForUserId(userId: string): Promise<ToolPolicy> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT });
  return user ? toolPolicyForUser(user) : UNLOADED_TOOL_POLICY;
}

/** The catalog of MCP servers this user is offered (the mcp-default-connectors flag); empty while it is off. */
export async function catalogForUser(user: FlagUser): Promise<DefaultConnector[]> {
  return defaultConnectors(await jsonVariation(MCP_DEFAULTS_FLAG, user, null));
}

// The flag context for a user id, for agent.mcp.used (services/mcpUseEvent.ts),
// which arrives on every MCP tool call: a user row per call would be too many,
// and a rename can take this long to reach the context. Only the row is kept:
// the flags themselves are read per call (in memory), so a catalog change or
// the off switch takes effect at once, and a call made while the flag source is
// still connecting doesn't pin the fallback's empty catalog for the TTL.
const LD_USER_TTL_MS = 5 * 60_000;
const ldUserCache = new Map<string, { user: FlagUser | null; at: number }>();

/** The user's flag context, cached; null for no user, an unknown id, or a failed lookup (not cached). Never throws. */
export async function ldUserForId(userId: string | undefined, now: number = Date.now()): Promise<FlagUser | null> {
  if (!userId) return null;
  const hit = ldUserCache.get(userId);
  if (hit && now - hit.at < LD_USER_TTL_MS) return hit.user;
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT });
    if (ldUserCache.size > 1000) ldUserCache.clear();
    ldUserCache.set(userId, { user, at: now });
    return user;
  } catch {
    return null;
  }
}

/** The names the catalog offers this user, read now; empty on any failure. Never throws. */
export async function catalogNamesForUser(user: FlagUser): Promise<string[]> {
  try {
    return (await catalogForUser(user)).map(d => d.name);
  } catch {
    return [];
  }
}

/**
 * Whether this user links `upstream` by pasting the redirect: the
 * mcp-oauth-loopback-servers flag, read for the user, lists it. Off (null)
 * or [] lists nothing.
 */
export async function pasteLinkAllowed(userId: string, upstream: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT });
  return !!user && loopbackAllowed(await jsonVariation(LOOPBACK_SERVERS_FLAG, user, null), upstream);
}

async function boxContext(userId: string, instanceId: string) {
  const [user, instance] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT }),
    prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }),
  ]);
  return user && instance ? { user, instance } : null;
}

/** api-broker-enabled for the user (Settings), and for the owner and the box (the API broker's check). */
export async function apiBrokerEnabledForUser(user: FlagUser): Promise<boolean> {
  return boolVariation(API_BROKER_FLAG, user, false);
}

export async function apiBrokerEnabledForBox(userId: string, instanceId: string): Promise<boolean> {
  const ctx = await boxContext(userId, instanceId);
  return !!ctx && boolVariation(API_BROKER_FLAG, ctx.user, false, ctx.instance);
}

export const CONNECTOR_SELECT = {
  id: true, userId: true, name: true, displayName: true, upstream: true, authType: true, headerTemplates: true,
  oauthMetadata: true, linkStatus: true, linkError: true, oauthScopes: true, createdAt: true, updatedAt: true,
} as const;

export function findConnector(id: string) {
  return prisma.mcpConnector.findUnique({ where: { id }, select: CONNECTOR_SELECT });
}

export function listConnectors(userId: string) {
  return prisma.mcpConnector.findMany({ where: { userId }, select: CONNECTOR_SELECT, orderBy: { name: 'asc' } });
}

/** The connector's secrets; {} when it has none or the store is off. */
export async function readConnectorSecrets(userId: string, connectorId: string): Promise<Secrets> {
  const cfg = getCredentialStoreConfig();
  if (!cfg) return {};
  return asSecrets(await readCredential(cfg, userId, mcpCredentialProvider(connectorId)));
}

/** Replaces the connector's secrets; an empty set deletes the row. */
export async function writeConnectorSecrets(userId: string, connectorId: string, secrets: Secrets): Promise<void> {
  const provider = mcpCredentialProvider(connectorId);
  const n = Object.keys(secrets).length;
  if (n === 0) {
    await deleteCredentials(userId, [provider]);
    return;
  }
  const cfg = getCredentialStoreConfig();
  if (!cfg) throw new Error('the credential store is not configured');
  await writeCredentials(cfg, userId, { [provider]: { value: secrets, label: `${n} secret${n === 1 ? '' : 's'}` } });
}

/** The names of the connector's stored secrets, never their values. */
export async function connectorSecretNames(userId: string, connectorId: string): Promise<string[] | null> {
  try {
    return Object.keys(await readConnectorSecrets(userId, connectorId)).sort();
  } catch {
    return null;
  }
}

export async function deleteConnector(userId: string, connectorId: string): Promise<boolean> {
  const { count } = await prisma.mcpConnector.deleteMany({ where: { id: connectorId, userId } });
  await deleteCredentials(userId, [mcpCredentialProvider(connectorId)]);
  return count > 0;
}

// ── OAuth connectors ────────────────────────────────────────────────────────
// The credential row holds {oauth: {client, tokens}}; a static connector's row
// is a flat map of secrets, which asSecrets reads (and which ignores this).

export function asStoredOAuth(stored: unknown): StoredOAuth | null {
  const v = (stored as { oauth?: unknown } | null)?.oauth;
  return v && typeof v === 'object' && !Array.isArray(v) ? v as StoredOAuth : null;
}

const oauthLabel = (v: StoredOAuth) => v.tokens ? 'OAuth link' : 'OAuth client';

export async function readOAuth(userId: string, connectorId: string): Promise<StoredOAuth | null> {
  const cfg = getCredentialStoreConfig();
  if (!cfg) return null;
  return asStoredOAuth(await readCredential(cfg, userId, mcpCredentialProvider(connectorId)));
}

/**
 * `fn` inside one transaction holding a per-(user, connector) advisory lock,
 * reading and writing the credential row through that transaction, so two
 * processes refreshing at once refresh once (the Codex single-use refresh
 * pattern).
 */
export async function withOAuthLock<T>(
  userId: string,
  connectorId: string,
  fn: (io: OAuthLockIo) => Promise<T>,
): Promise<T> {
  const cfg = getCredentialStoreConfig();
  if (!cfg) throw new Error('the credential store is not configured');
  const provider = mcpCredentialProvider(connectorId);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`mcp-oauth:${userId}:${connectorId}`}))`;
    return fn({
      read: async () => {
        const row = await tx.userCredential.findUnique({ where: { userId_provider: { userId, provider } }, select: { ciphertext: true } });
        return row ? asStoredOAuth(await openCredential(cfg, userId, provider, row.ciphertext)) : null;
      },
      write: async (value) => {
        const ciphertext = await sealCredential(cfg, userId, provider, { oauth: value });
        await tx.userCredential.upsert({
          where: { userId_provider: { userId, provider } },
          create: { userId, provider, label: oauthLabel(value), ciphertext },
          update: { label: oauthLabel(value), ciphertext },
        });
      },
      remove: async () => {
        await tx.userCredential.deleteMany({ where: { userId, provider } });
      },
      linked: async (scopes) => {
        await tx.mcpConnector.updateMany({
          where: { id: connectorId },
          data: { linkStatus: 'linked', linkError: null, ...(scopes ? { oauthScopes: scopes as object } : {}) },
        });
      },
      needsLink: async (reason) => {
        await tx.mcpConnector.updateMany({
          where: reason === null ? { id: connectorId, linkStatus: 'linked' } : { id: connectorId },
          data: { linkStatus: 'needs_link', linkError: reason?.slice(0, 500) ?? null },
        });
      },
    });
  }, { timeout: 20_000, maxWait: 10_000 });
}

/**
 * Updates an oauth connector and removes its client and tokens in one
 * transaction under the connector's lock: no request ever pairs the updated
 * row (a new upstream) with the old server's tokens, a failed update (a name
 * clash) rolls the removal back, and an unlink or delete waits its turn on the
 * lock. Returns what was removed, so the caller can revoke it.
 */
export async function updateConnectorDroppingOAuth(
  userId: string,
  connectorId: string,
  data: Prisma.McpConnectorUpdateInput,
) {
  const cfg = getCredentialStoreConfig();
  const provider = mcpCredentialProvider(connectorId);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`mcp-oauth:${userId}:${connectorId}`}))`;
    const cred = await tx.userCredential.findUnique({ where: { userId_provider: { userId, provider } }, select: { ciphertext: true } });
    const dropped = cred && cfg ? asStoredOAuth(await openCredential(cfg, userId, provider, cred.ciphertext)) : null;
    await tx.userCredential.deleteMany({ where: { userId, provider } });
    const row = await tx.mcpConnector.update({ where: { id: connectorId }, data, select: CONNECTOR_SELECT });
    return { row, dropped };
  }, { timeout: 20_000, maxWait: 10_000 });
}

/** Outside withOAuthLock only: inside it, use the lock's io. */
export async function setLinkStatus(connectorId: string, status: 'linked' | 'needs_link', error: string | null = null): Promise<void> {
  await prisma.mcpConnector.updateMany({ where: { id: connectorId }, data: { linkStatus: status, linkError: error?.slice(0, 500) ?? null } });
}

const SLACK_REVOKE_FLAG = 'mcp-slack-revoke-enabled';

/** Whether mcp-slack-revoke-enabled is on for the owner. Reads the owner's row on a cache miss, so never call it inside withOAuthLock. */
async function slackRevokeEnabled(userId: string): Promise<boolean> {
  const user = await ldUserForId(userId);
  return !!user && (await boolVariation(SLACK_REVOKE_FLAG, user, false));
}

/** Revokes a token at its server for the owner, best effort. Slack's auth.revoke is made only while mcp-slack-revoke-enabled is on for them. Never throws; not for use inside withOAuthLock. */
export async function revokeAtUpstream(userId: string, meta: DiscoveredOAuth, client: OAuthClient, tokens: OAuthTokens): Promise<boolean> {
  return revokeToken(meta, client, tokens, safeOAuthHttp(), { slackRevoke: await slackRevokeEnabled(userId) });
}

/**
 * Deletes an oauth connector's client and tokens under its lock, then revokes the tokens at the server (best effort).
 * `opts.slackRevoke` true makes Slack's auth.revoke call regardless of mcp-slack-revoke-enabled (a purge, services/suspension.ts); unset, the flag decides.
 */
export async function forgetConnectorOAuth(connector: { id: string; userId: string; oauthMetadata?: unknown }, opts: { slackRevoke?: boolean } = {}): Promise<void> {
  const meta = connector.oauthMetadata as DiscoveredOAuth | null;
  // Read before the lock: the lock holds a pool connection, and the owner's row may need another.
  const slackRevoke = meta ? opts.slackRevoke ?? await slackRevokeEnabled(connector.userId) : false;
  return forgetOAuth({
    withLock: fn => withOAuthLock(connector.userId, connector.id, fn),
    revoke: (client, tokens) => (meta ? revokeToken(meta, client, tokens, safeOAuthHttp(), { slackRevoke }) : Promise.resolve(false)),
  });
}

/** The upstream Authorization for an oauth connector; throws McpNeedsLinkError. */
export function oauthAccessToken(connector: { id: string; userId: string; upstream: string; oauthMetadata?: unknown }): Promise<string> {
  const meta = connector.oauthMetadata as DiscoveredOAuth;
  const http = safeOAuthHttp();
  return freshAccessToken({
    read: () => readOAuth(connector.userId, connector.id),
    upstream: connector.upstream,
    withLock: fn => withOAuthLock(connector.userId, connector.id, fn),
    refresh: (client, refreshToken) => refreshTokens(meta, client, refreshToken, http),
    now: Date.now,
  });
}

export const OAUTH_STATE_TTL_MS = 10 * 60_000;

/** Where a sign-in's callback returns the browser: Settings (null) or the setup wizard. */
export type OAuthReturnTo = 'welcome' | null;

export async function createOAuthState(nonce: string, userId: string, connectorId: string, codeVerifier: string, scopes: string[], returnTo: OAuthReturnTo = null): Promise<void> {
  await prisma.mcpOAuthState.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.mcpOAuthState.create({
    data: { id: nonce, userId, connectorId, codeVerifier, scopes, returnTo, expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS) },
  });
}

/** Deletes and returns the state row: a state works once, and only while fresh. */
export async function consumeOAuthState(nonce: string) {
  const rows = await prisma.$queryRaw<{ userId: string; connectorId: string; codeVerifier: string; scopes: string[] | null; returnTo: string | null; expiresAt: Date }[]>`
    DELETE FROM mcp_oauth_states WHERE id = ${nonce}
    RETURNING "userId", "connectorId", "codeVerifier", "scopes", "returnTo", "expiresAt"`;
  const row = rows[0];
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  return { ...row, scopes: row.scopes ?? [], returnTo: (row.returnTo === 'welcome' ? 'welcome' : null) as OAuthReturnTo };
}
