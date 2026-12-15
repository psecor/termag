/**
 * Which OAuth scopes an MCP connector's sign-in asks for.
 * A server that advertises two or more scopes in its
 * protected-resource metadata (`scopes_supported`) gets a checklist in
 * Settings before the redirect, because some consent screens (Slack's) grant
 * all or nothing. A pre-registered client whose MCP_OAUTH_CLIENTS entry lists
 * `scopes` always asks for those, with no checklist. The scope that asks for a
 * refresh token (`offline_access`, or `offline` where that is all the server
 * offers) is never on the checklist: every sign-in asks for it when the server
 * advertises it. Nor is a scope in WITHHELD_SCOPES: no sign-in asks for one,
 * whatever the server advertises or the client posts. An issuer with an entry
 * in ALLOWED_SCOPES is asked for only the scopes on that list, and WITHHELD_SCOPES
 * still wins over it. Labels come from the
 * mcp-oauth-scope-labels flag per authorization server issuer, with Slack's
 * table as the fallback.
 */

import { McpConnectorError } from './mcpConnectors';
import type { DiscoveredOAuth, PreregisteredClient } from './mcpOAuth';

export interface ScopeOption {
  name: string;
  // The label from the mcp-oauth-scope-labels table, else the raw name.
  label: string;
}

export interface ScopeChoice {
  options: ScopeOption[];
}

/** What a connector's sign-in asked for and what the token response said it got. */
export interface ConnectorScopes {
  requested: string[];
  // null: the token response named no scope (RFC 6749 §5.1 allows that when
  // the grant is what was asked for).
  granted: string[] | null;
}

export const MCP_SCOPE_LABELS_FLAG = 'mcp-oauth-scope-labels';

/** One entry of the mcp-oauth-scope-labels flag: a scope and its label. */
export interface ScopeLabelEntry {
  scope: string;
  label: string;
}

/** The flag's value: authorization server issuer → its scopes' labels. */
export type ScopeLabelsFlag = Record<string, ScopeLabelEntry[]>;

/** The parsed table: issuer (no trailing slash) → scope → its label. */
export type ScopeLabels = Map<string, Map<string, string>>;

// Slack's user scopes (https://api.slack.com/scopes): what the scope checklist
// shows while the mcp-oauth-scope-labels flag serves nothing (it doesn't exist,
// the flag source can't answer, or its value is not an object).
const slack = (scope: string, label: string): ScopeLabelEntry => ({ scope, label });
export const SCOPE_LABELS_FALLBACK: ScopeLabelsFlag = {
  'https://mcp.slack.com': [
    slack('search:read', 'Search messages'),
    slack('search:read.public', 'Search messages in public channels'),
    slack('search:read.private', 'Search messages in private channels'),
    slack('search:read.im', 'Search direct messages'),
    slack('search:read.mpim', 'Search group direct messages'),
    slack('search:read.files', 'Search files'),
    slack('search:read.users', 'Search people'),
    slack('channels:history', 'Read public channel history'),
    slack('groups:history', 'Read private channel history'),
    slack('im:history', 'Read direct message history'),
    slack('mpim:history', 'Read group direct message history'),
    slack('channels:read', 'See public channels'),
    slack('groups:read', 'See private channels'),
    slack('im:read', 'See direct messages'),
    slack('mpim:read', 'See group direct messages'),
    slack('chat:write', 'Send messages'),
    slack('users:read', 'See people'),
    slack('users:read.email', "See people's email addresses"),
    slack('users.profile:read', 'See profiles'),
    slack('canvases:read', 'Read canvases'),
    slack('canvases:write', 'Create and edit canvases'),
    slack('lists:read', 'Read lists'),
    slack('lists:write', 'Create and edit lists'),
    slack('files:read', 'Read files'),
    slack('files:write', 'Upload and edit files'),
    slack('reactions:read', 'See reactions'),
    slack('reactions:write', 'Add and remove reactions'),
    slack('emoji:read', 'See custom emoji'),
  ],
};

const trimSlash = (s: string) => s.replace(/\/+$/, '');

/**
 * Scopes termag never asks for, per authorization server issuer (no trailing
 * slash), even when the server advertises them in `scopes_supported`. They are
 * not on the checklist, not in a sign-in's `scope` (a client that posts one has
 * it dropped, and Change permissions on a grant that holds one asks again
 * without it), and not in a DCR registration. Kept in code, not in a flag, so
 * that adding to it or taking from it is a reviewed change.
 */
export const WITHHELD_SCOPES: Readonly<Record<string, readonly string[]>> = {
  // An agent acting as the person does not create, rename or archive channels,
  // or invite or remove people (conversations.create, .rename, .archive,
  // .invite, .kick; channels:write for public channels, groups:write for
  // private ones, mpim:write for group DMs), and does not open or manage
  // conversations (im:write: conversations.open, and the Slack MCP server's
  // "Create conversation" tool). Posting to an existing DM needs only
  // chat:write. termag's Slack app leaves them out of its user scopes
  // (deploy/slack-app-manifest.yaml), so Slack refuses a sign-in that asks for
  // one.
  'https://mcp.slack.com': ['channels:write', 'groups:write', 'mpim:write', 'im:write'],
};

/**
 * For an issuer listed here (no trailing slash), the only scopes termag asks
 * for: those the server advertises and this list names. A scope the server
 * adds later stays off the checklist, out of client registration and out of
 * every sign-in until it is added here. Slack's is the user scopes of termag's
 * Slack app (`oauth_config.scopes.user` in deploy/slack-app-manifest.yaml;
 * a test keeps the two equal): a sign-in that asks for a scope the app does
 * not declare is treated as a request for new permissions and sent to Slack's
 * "Send request to admin" page instead of consent. Adding one means adding it
 * to the manifest, reinstalling the app, and adding it here. WITHHELD_SCOPES
 * wins over this list. An issuer with no entry has no allowlist.
 */
export const ALLOWED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  'https://mcp.slack.com': [
    'search:read.public', 'search:read.private', 'search:read.mpim', 'search:read.im', 'search:read.files', 'search:read.users',
    'channels:history', 'groups:history', 'mpim:history', 'im:history',
    'channels:read', 'groups:read', 'mpim:read', 'im:read',
    'chat:write',
    'users:read', 'users:read.email',
    'canvases:read', 'canvases:write', 'lists:read', 'lists:write', 'files:read', 'files:write',
    'reactions:read', 'reactions:write', 'emoji:read',
  ],
};

/** Whether termag never asks this issuer for the scope (WITHHELD_SCOPES). */
export function isWithheld(issuer: string, scope: string): boolean {
  return WITHHELD_SCOPES[trimSlash(issuer)]?.includes(scope) ?? false;
}

/** Whether termag may ask this issuer for the scope: not withheld, and on its allowlist when it has one (ALLOWED_SCOPES). */
export function isAllowed(issuer: string, scope: string): boolean {
  if (isWithheld(issuer, scope)) return false;
  return ALLOWED_SCOPES[trimSlash(issuer)]?.includes(scope) ?? true;
}

/** The advertised scopes termag may ask for: all but the withheld ones, and only the allowed ones where there is an allowlist. */
export function requestableScopes(meta: Pick<DiscoveredOAuth, 'issuer' | 'scopes'>): string[] {
  return meta.scopes.filter(s => isAllowed(meta.issuer, s));
}
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const warned = new Set<string>();
const warnOnce = (msg: string) => {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.warn(`[MCP] ${MCP_SCOPE_LABELS_FLAG}: ${msg}`);
};

/**
 * The label table from the flag's value. Not an object (null included): the
 * Slack fallback. An issuer whose value is not a list, and an entry without a
 * string `scope` and `label`, is skipped with a warning; the rest of the value
 * still counts. Other keys on an entry are ignored with a warning.
 */
export function parseScopeLabels(raw: unknown): ScopeLabels {
  if (raw !== null && raw !== undefined && !isObj(raw)) warnOnce('not a JSON object; using the built-in labels');
  const value = isObj(raw) ? raw : SCOPE_LABELS_FALLBACK;
  const out: ScopeLabels = new Map();
  for (const [issuer, entries] of Object.entries(value)) {
    if (!Array.isArray(entries)) {
      warnOnce(`${issuer.slice(0, 100)}: not a list; skipped`);
      continue;
    }
    const table = new Map<string, string>();
    entries.forEach((e, i) => {
      if (!isObj(e) || typeof e.scope !== 'string' || !e.scope.trim() || typeof e.label !== 'string' || !e.label.trim()) {
        warnOnce(`${issuer.slice(0, 100)}: entry ${i} needs a string scope and label; skipped`);
        return;
      }
      const extra = Object.keys(e).filter(k => k !== 'scope' && k !== 'label');
      if (extra.length) warnOnce(`${issuer.slice(0, 100)}: entry ${i}: ignoring ${extra.join(', ').slice(0, 100)}`);
      table.set(e.scope.trim(), e.label.trim());
    });
    out.set(trimSlash(issuer), table);
  }
  return out;
}

/** The scope's label for this issuer, or its raw name. */
export function scopeLabel(labels: ScopeLabels, issuer: string, scope: string): string {
  return labels.get(trimSlash(issuer))?.get(scope) ?? scope;
}

// The scopes that ask the authorization server for a refresh token
// (OpenID Connect's offline_access; Ory Hydra, New Relic's server, also takes
// offline), in order of preference. A server that supports refresh_token can
// still issue none unless the authorize request names one of them.
const OFFLINE_SCOPES = ['offline_access', 'offline'];
const isOffline = (s: string) => OFFLINE_SCOPES.includes(s);

/**
 * The scope every sign-in to this server adds so that its token comes with a
 * refresh token: `offline_access` when advertised, else `offline`, else null.
 * An issuer with an allowlist (ALLOWED_SCOPES) gets one only if it is on it.
 * Google's equivalent is not a scope but `access_type=offline` on the
 * authorize URL (services/apiBroker.ts GOOGLE_OAUTH authorizeParams).
 */
export function offlineScope(meta: DiscoveredOAuth): string | null {
  return OFFLINE_SCOPES.find(s => meta.scopes.includes(s) && isAllowed(meta.issuer, s)) ?? null;
}

/** The advertised scopes a person chooses from: all but the offline, withheld and unallowed ones. */
const choosable = (meta: DiscoveredOAuth) => requestableScopes(meta).filter(s => !isOffline(s));

/**
 * The checklist Settings shows before the redirect, or null when there is
 * nothing to choose: fewer than two advertised scopes besides the offline,
 * withheld and unallowed ones, or a pre-registered client that pins its scopes.
 */
export function scopeChoice(meta: DiscoveredOAuth, pre: PreregisteredClient | null, labels: ScopeLabels): ScopeChoice | null {
  const names = choosable(meta);
  if (pre?.scopes || names.length < 2) return null;
  return { options: names.map(name => ({ name, label: scopeLabel(labels, meta.issuer, name) })) };
}

/**
 * The scopes the authorize URL asks for. `chosen` is the request's `scopes`:
 * absent asks for every advertised scope,
 * a list asks for exactly those, each of which the server must advertise. A
 * pre-registered client that pins scopes asks for them and takes no choice.
 * Each adds the server's offline scope (offlineScope) unless the list already
 * names an offline scope, and asks for at most one of them. A withheld or unallowed scope
 * (WITHHELD_SCOPES, ALLOWED_SCOPES) is dropped from every list, pinned or chosen, without an
 * error, so a client still showing an older grant can't ask for it; a choice
 * of such scopes only is refused like an empty one.
 */
export function scopesToRequest(meta: DiscoveredOAuth, chosen: unknown, pre: PreregisteredClient | null): string[] {
  const offline = offlineScope(meta);
  const withOffline = (list: string[]) => (offline && !list.some(isOffline) ? [...list, offline] : list);
  if (pre?.scopes) {
    if (chosen !== undefined) throw new McpConnectorError("this server's scopes are set by this orchestrator (MCP_OAUTH_CLIENTS) and cannot be chosen");
    return withOffline(pre.scopes.filter(s => isAllowed(meta.issuer, s)));
  }
  if (chosen === undefined) return withOffline(choosable(meta));
  if (!Array.isArray(chosen) || !chosen.every(s => typeof s === 'string')) throw new McpConnectorError('scopes must be a list of scope names');
  if (chosen.length === 0) throw new McpConnectorError('choose at least one scope');
  for (const s of chosen) {
    if (!meta.scopes.includes(s)) throw new McpConnectorError(`the server does not offer the scope "${s.slice(0, 100)}"`);
  }
  const list = choosable(meta).filter(s => chosen.includes(s));
  if (list.length === 0 && chosen.some(s => !isAllowed(meta.issuer, s))) throw new McpConnectorError('choose at least one scope that termag asks for');
  return withOffline(list);
}

/** The token response's `scope` as a list (Slack separates them with commas), or null when it named none. */
export function grantedScopesFrom(scope: string | undefined): string[] | null {
  if (scope === undefined) return null;
  return scope.split(/[\s,]+/).filter(Boolean);
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string');

/** A connector's stored `oauthScopes`, or null when there is none or it is malformed. */
export function connectorScopes(v: unknown): ConnectorScopes | null {
  if (!v || typeof v !== 'object') return null;
  const { requested, granted } = v as Record<string, unknown>;
  if (!isStrings(requested) || !(granted === null || isStrings(granted))) return null;
  return { requested, granted };
}
