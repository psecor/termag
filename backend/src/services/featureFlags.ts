// Feature flags, configured by the deployment.
//
// Every flag read in termag names a safe fallback, and with nothing configured
// the app runs entirely on those fallbacks. To turn a gated feature on, set
// TERMAG_FLAGS to a JSON object of flag key to value, for example:
//
//   TERMAG_FLAGS='{"warm-pool-enabled": true, "box-auto-update-enabled": true}'
//
// Values apply to every user and every box. The same values are served to the
// browser by GET /api/flags, so a flag the frontend reads (flags.ts) is set the
// same way.
//
// Every key a caller can read is listed in backend/src/flags.ts, with its kind
// and fallback; the reads are typed by kind, so an unlisted key, or a string
// flag read as a boolean, does not compile. A value of the wrong JSON type in
// TERMAG_FLAGS is ignored and the caller's fallback is used.
//
// Functional singleton like the other services: module state, plain exports.

import { FLAG_REGISTRY, isOptInFlag, type BoolFlagKey, type JsonFlagKey, type NumberFlagKey, type StringFlagKey } from '../flags';
import { currentSurface } from './requestSurface';

export type FlagValues = Record<string, unknown>;

// The shapes a flag read is given. Callers pass the signed-in user and, for a
// flag about one box, the box. They are accepted so call sites stay the same
// whichever flag source is wired in; the env-backed source ignores them.
export interface FlagUser {
  id: string;
  googleEmail: string;
  displayName: string;
  unixUsername: string;
  defaultAgentProvider: string;
  // Try early: the opt-in flags this person switched on, and off, for
  // themselves (users.earlyAccess / earlyAccessOff). Absent on a user loaded
  // without them, which carries no opt-ins.
  earlyAccess?: readonly string[] | null;
  earlyAccessOff?: readonly string[] | null;
}

export interface FlagBox {
  id: string;
  name: string;
  kind: string;
}

// A context no user is behind, such as the warm pool's (boxHibernationFlag.ts).
export interface FlagContext {
  kind: string;
  key: string;
  [attribute: string]: unknown;
}

let values: FlagValues = {};

export interface FlagConfig {
  values: FlagValues;
  /** Why a set variable was ignored, for the startup log. */
  ignored?: string;
}

/** Pure: parse TERMAG_FLAGS. Anything malformed is ignored as a whole, with the reason. */
export function flagConfigFromEnv(env: { TERMAG_FLAGS?: string }): FlagConfig {
  const raw = env.TERMAG_FLAGS?.trim();
  if (!raw) return { values: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { values: {}, ignored: 'TERMAG_FLAGS is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { values: {}, ignored: 'TERMAG_FLAGS must be a JSON object of flag key to value' };
  }
  const out: FlagValues = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key && value !== undefined && value !== null) out[key] = value;
  }
  return { values: out };
}

export async function initFeatureFlags(env: { TERMAG_FLAGS?: string } = process.env): Promise<void> {
  const cfg = flagConfigFromEnv(env);
  if (cfg.ignored) console.warn(`[FLAGS] ${cfg.ignored}`);
  values = cfg.values;
  const keys = Object.keys(values);
  console.log(keys.length ? `[FLAGS] set: ${keys.join(', ')}` : '[FLAGS] none set; every flag uses its fallback');
}

export async function closeFeatureFlags(): Promise<void> {
  values = {};
}

/**
 * Read one boolean flag. `fallback` is the answer unless TERMAG_FLAGS sets the
 * key to a boolean, which is why every caller passes the safe value rather
 * than the wanted one.
 */
export async function boolVariation(key: BoolFlagKey, user: FlagUser, fallback: boolean, _box?: FlagBox | null): Promise<boolean> {
  return served(key, earlyAccessAttributes(user), fallback).value;
}

/** boolVariation for a context no user is behind (the warm pool's), same fallback rules. */
export async function boolVariationForContext(key: BoolFlagKey, context: FlagContext, fallback: boolean): Promise<boolean> {
  return served(key, contextOptIns(context), fallback).value;
}

/** A number flag for a context no user is behind (or one buildFlagContext made): a configured number, else the fallback. */
export async function numberVariationForContext(key: NumberFlagKey, _context: FlagContext, fallback: number): Promise<number> {
  const v = values[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** A number flag for this user (and box): a configured number, else the fallback. */
export async function numberVariation(key: NumberFlagKey, _user: FlagUser, fallback: number, _box?: FlagBox | null): Promise<number> {
  const v = values[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** A JSON flag for a context no user is behind: the configured value, else the fallback. */
export async function jsonVariationForContext(key: JsonFlagKey, _context: FlagContext, fallback: unknown): Promise<unknown> {
  return key in values ? values[key] : fallback;
}

/** A string flag for a context no user is behind: a configured string, else the fallback. */
export async function stringVariationForContext(key: StringFlagKey, _context: FlagContext, fallback: string): Promise<string> {
  const v = values[key];
  return typeof v === 'string' ? v : fallback;
}

/**
 * The context a flag read for this user (and box) would use with a targeting
 * flag source. The env-backed source ignores it; it is built so call sites read
 * the same whichever source is wired in.
 */
export function buildFlagContext(user: FlagUser, box?: FlagBox | null, repo?: string | null): FlagContext {
  // The client the request came from (services/requestSurface.ts), so a
  // targeting source can tell the browser, the phone, the CLI and Slack apart.
  const surface = currentSurface();
  const key = [user.id, box?.id, repo].filter(Boolean).join(':');
  const optIns = earlyAccessAttributes(user);
  return box || repo
    ? { kind: 'multi', key, user: user.id, ...(surface && { surface }), ...optIns, ...(box && { box: box.id }), ...(repo && { repo }) }
    : { kind: 'user', key: user.id, ...(surface && { surface }), ...optIns };
}

/** A JSON flag: any configured value is returned; the caller validates the shape. */
export async function jsonVariation(key: JsonFlagKey, _user: FlagUser, fallback: unknown, _box?: FlagBox | null): Promise<unknown> {
  return key in values ? values[key] : fallback;
}

/** A string flag: a configured string, else the fallback. */
export async function stringVariation(key: StringFlagKey, _user: FlagUser, fallback: string, _box?: FlagBox | null): Promise<string> {
  const v = values[key];
  return typeof v === 'string' ? v : fallback;
}

/**
 * The values GET /api/flags serves: the configured ones, and each opt-in flag
 * as this person's Try early lists serve it (on or off for them), so a switch
 * reaches the browser's flag reads the same way it reaches the server's.
 */
export function flagsForBrowser(user?: Pick<FlagUser, 'earlyAccess' | 'earlyAccessOff'> | null): FlagValues {
  const out: FlagValues = { ...values };
  if (!user) return out;
  const optIns = earlyAccessAttributes(user);
  for (const key of [...(optIns.earlyAccess ?? []), ...(optIns.earlyAccessOff ?? [])]) {
    out[key] = served(key as BoolFlagKey, optIns, FLAG_REGISTRY[key as BoolFlagKey].fallback as boolean).value;
  }
  return out;
}

/**
 * boolVariation, for a caller that has to tell an off from a flag source that
 * could not answer. The env-backed source always answers, so this never
 * returns null; a targeting source would return null when its evaluation fails.
 */
export async function boolVariationOrUnknown(key: BoolFlagKey, user: FlagUser, fallback: boolean, box?: FlagBox | null): Promise<boolean | null> {
  return boolVariation(key, user, fallback, box);
}

/** jsonVariation, as boolVariationOrUnknown: never null with the env-backed source. The caller validates the shape. */
export async function jsonVariationOrUnknown(key: JsonFlagKey, user: FlagUser, fallback: unknown, box?: FlagBox | null): Promise<{ value: unknown } | null> {
  return { value: await jsonVariation(key, user, fallback, box) };
}

/**
 * Whether a flag read now is the flag source's answer. The env-backed source
 * has its values from the start, so always true.
 */
export function flagsInitialized(): boolean {
  return true;
}

/**
 * Whether a flag source is wired in at all, so a flag that must be loaded
 * before it is trusted (mcp-tool-policy) can be. TERMAG_FLAGS is read at
 * startup, so always true: an unset key is its fallback, as everywhere.
 */
export function flagSourceEnabled(): boolean {
  return true;
}

/**
 * Calls `listener` when one of `keys` changes. TERMAG_FLAGS is read once at
 * startup, so with the env-backed source it never fires; a caller that
 * re-reads on update stays correct.
 */
export function onFlagUpdate(_keys: readonly string[], _listener: () => void): void {}

/** Calls `listener` once the flag source has its values: at once, since the env-backed source always has them. */
export function onFlagsReady(listener: () => void): void {
  queueMicrotask(listener);
}

// The Slack workspace a Slack event came from or the bot posts into: its team
// id (T…), and the Enterprise Grid org (E…) it belongs to, if any.
export interface FlagSlackWorkspace {
  teamId: string;
  enterpriseId?: string | null;
  name?: string | null;
}

const SLACK_WORKSPACE_ID = /^T[A-Z0-9]{2,20}$/;
const SLACK_ORG_ID = /^E[A-Z0-9]{2,20}$/;

/**
 * The context for a flag read on behalf of the orchestrator in one Slack
 * workspace: the `service` context, upgraded to a `multi` context with a
 * `slack-workspace` (keyed by team id, with `name` and `enterpriseId`) and, on
 * Enterprise Grid, a `slack-org`, so a targeting source could target a
 * workspace or a whole org. An id not in Slack's shape is left out. The
 * env-backed source ignores it.
 */
export function serviceSlackFlagContext(version: string | null, environment: string, workspace: FlagSlackWorkspace | null): FlagContext {
  const service = { key: 'termag-orchestrator', ...(version && { version }), environment };
  const teamId = workspace && SLACK_WORKSPACE_ID.test(workspace.teamId) ? workspace.teamId : null;
  const orgId = workspace?.enterpriseId && SLACK_ORG_ID.test(workspace.enterpriseId) ? workspace.enterpriseId : null;
  if (!teamId && !orgId) return { kind: 'service', ...service };
  // A multi context has no key of its own: each kind in it carries one.
  return {
    kind: 'multi',
    service,
    ...(teamId && { 'slack-workspace': { key: teamId, ...(workspace?.name && { name: workspace.name }), ...(orgId && { enterpriseId: orgId }) } }),
    ...(orgId && { 'slack-org': { key: orgId } }),
  } as unknown as FlagContext;
}

/** The context for a flag read on behalf of the orchestrator itself, no user behind it. The env-backed source ignores it. */
export function serviceFlagContext(version: string | null, environment: string): FlagContext {
  return { kind: 'service', key: 'termag-orchestrator', ...(version && { version }), environment };
}

// ── Try early ────────────────────────────────────────────────────────────────
//
// A flag marked optIn in src/flags.ts may be switched on, or off, by a person
// for themselves (routes/tryEarly.ts, users.earlyAccess / earlyAccessOff). This
// source applies their choice itself: an opt-in flag a person switched off is
// off for them, one they switched on is on, and otherwise TERMAG_FLAGS (or the
// fallback) decides, as for every flag. A flag not marked optIn ignores the lists.

type OptIns = { earlyAccess?: string[]; earlyAccessOff?: string[] };

/**
 * A person's opt-ins as a flag read carries them: `earlyAccess` and
 * `earlyAccessOff`, each only the flags marked optIn in src/flags.ts, once
 * each, and left out when empty.
 */
export function earlyAccessAttributes(user: Pick<FlagUser, 'earlyAccess' | 'earlyAccessOff'>): OptIns {
  const keep = (list: readonly string[] | null | undefined) => [...new Set((list ?? []).filter(isOptInFlag))];
  const on = keep(user.earlyAccess);
  const off = keep(user.earlyAccessOff);
  return { ...(on.length && { earlyAccess: on }), ...(off.length && { earlyAccessOff: off }) };
}

/** The same two lists for /auth/me, always present (empty when there are none). */
export function tryEarlyPayload(user: Pick<FlagUser, 'earlyAccess' | 'earlyAccessOff'>): { earlyAccess: string[]; earlyAccessOff: string[] } {
  const a = earlyAccessAttributes(user);
  return { earlyAccess: a.earlyAccess ?? [], earlyAccessOff: a.earlyAccessOff ?? [] };
}

function contextOptIns(context: FlagContext): OptIns {
  const list = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  return earlyAccessAttributes({ earlyAccess: list(context.earlyAccess), earlyAccessOff: list(context.earlyAccessOff) });
}

/**
 * A boolean flag's value and why, in the reasons a targeting source gives:
 * RULE_MATCH when the person's opt-in decided it, FALLTHROUGH when
 * TERMAG_FLAGS (or the fallback) did.
 */
function served(key: BoolFlagKey, optIns: OptIns, fallback: boolean): { value: boolean; reason: string } {
  if (isOptInFlag(key)) {
    if (optIns.earlyAccessOff?.includes(key)) return { value: false, reason: 'RULE_MATCH' };
    if (optIns.earlyAccess?.includes(key)) return { value: true, reason: 'RULE_MATCH' };
  }
  const v = values[key];
  return { value: typeof v === 'boolean' ? v : fallback, reason: 'FALLTHROUGH' };
}

/** Each of `keys` as it is served in `context` (buildFlagContext with the lists to try), with its reason. Never null here. */
export async function boolFlagStates(context: FlagContext, keys: readonly BoolFlagKey[]): Promise<Map<BoolFlagKey, { value: boolean; reason: string }> | null> {
  const optIns = contextOptIns(context);
  return new Map(keys.map(key => [key, served(key, optIns, FLAG_REGISTRY[key].fallback as boolean)]));
}
