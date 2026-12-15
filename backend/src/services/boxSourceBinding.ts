/**
 * A box token works only from its own box: the address a request came from
 * must be the private IP EC2 gave the token's box (Instance.privateIp,
 * services/boxPrivateIp.ts). A token copied off a box, and presented from
 * another one, is refused (or, in log-only, logged).
 *
 * Where the address comes from, and why each source can be trusted:
 *
 * - **The gateway's checks** (routes/gatewayCheck.ts). A box reaches the
 *   gateway's Envoy only through its internal ALB (the tasks' security group
 *   admits the ALB alone), and the ALB appends the address it accepted the
 *   connection from to X-Forwarded-For, after anything the box wrote there.
 *   Envoy's connection managers keep `use_remote_address` false with
 *   `xff_num_trusted_hops` 0, so Envoy takes the downstream address from the
 *   rightmost X-Forwarded-For entry, the ALB's, never one the box wrote. Each
 *   ext_authz filter sends that as `x-termag-source-ip`
 *   (`%DOWNSTREAM_REMOTE_ADDRESS_WITHOUT_PORT%`, authorization_request
 *   headers_to_add, which overwrites a same-named header; ext_authz forwards
 *   none of the box's own headers but those it allows, and this is not one).
 *   The orchestrator reads it only on a check that carries a valid caller
 *   proof, so only the gateway can set it.
 * - **The orchestrator's own box-token routes** (the agent socket, the agent
 *   routes, the status routes, the CLI's box credential, the agent tunnel).
 *   Most of that traffic reaches the internet-facing ALB through the box
 *   subnets' NAT gateways, so the address there is a NAT address every box
 *   shares and names no box. What can be trusted is the peer nginx accepted
 *   the connection from (X-Termag-Peer-Addr, auth/peerAddress.ts): when that
 *   peer is a box's recorded address, the request came straight from that
 *   box. Any other peer (an ALB node, a NAT path) is a box token on the public
 *   path, which the flag logs or refuses (bindOffPath); this host's own
 *   loopback passes. The X-Forwarded-For chain is never read from nginx's peer
 *   header.
 * - **The same routes, over the boxes' internal ALB.** A box dials the
 *   orchestrator's hostname, which resolves inside the VPC to an internal ALB
 *   that forwards to nginx's :3042 (deploy/nginx/termag-internal-boxes.conf). Only that
 *   ALB can reach :3042, and it appends the address it accepted the connection
 *   from to X-Forwarded-For, after anything the box wrote. nginx there hands
 *   the backend that last entry as X-Termag-Box-Source-Ip, and marks the
 *   request with X-Termag-Box-Alb (auth/peerAddress.ts boxAlbSource), both
 *   blank on every other listener. On such a request the source is the box's
 *   own address, so it is always bound: a missing one is `no-source`, as for a
 *   gateway check.
 *
 * The flag `box-token-ip-binding` (off, log-only, enforce; fallback log-only)
 * decides what a mismatch does. Each outcome is one `[BOX-SOURCE]` line, at
 * most once a minute per box, site, reason and address, with a count of the
 * repeats it stands for; never a token.
 */

import type { IncomingHttpHeaders, IncomingMessage } from 'http';
import { isIP } from 'net';
import type { Instance } from '@prisma/client';
import type { FlagContext } from './featureFlags';
import { prisma } from '../db';
import { buildFlagContext, type FlagUser } from './featureFlags';
import { stringVariationForContext } from './featureFlags';
import { POOL_FLAG_CONTEXT } from './poolLdContext';
import { boxAlbSource, peerAddress } from '../auth/peerAddress';

export const SOURCE_BINDING_FLAG = 'box-token-ip-binding';
export const SOURCE_BINDING_FALLBACK: SourceBindingMode = 'log-only';
export type SourceBindingMode = 'off' | 'log-only' | 'enforce';

/** The header each of the gateway's ext_authz filters sets to the address Envoy saw the request come from. */
export const SOURCE_IP_HEADER = 'x-termag-source-ip';

export function parseSourceBindingMode(v: string | null | undefined): SourceBindingMode {
  return v === 'off' || v === 'enforce' ? v : 'log-only';
}

/** An address as a plain IP: IPv4-mapped IPv6 unwrapped; null for anything that is not one. Pure. */
export function normalizeIp(raw: string | string[] | null | undefined): string | null {
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!v) return null;
  const ip = v.toLowerCase().startsWith('::ffff:') && isIP(v.slice(7)) === 4 ? v.slice(7) : v;
  return isIP(ip) ? ip : null;
}

/** The box row a binding reads: its address, and who it is for the flag. */
export type BindingBox = Pick<Instance, 'id' | 'name' | 'kind' | 'userId' | 'ec2InstanceId' | 'region' | 'privateIp'> & {
  user?: FlagUser | null;
};

export type SourceReason = 'mismatch' | 'no-source' | 'no-recorded-ip' | 'lookup-failed' | 'not-via-box-alb';

export type BindingResult =
  | { ok: true }
  | { ok: false; status: 403; reason: SourceReason; message: string; audit: string };

export interface BindingDeps {
  mode(box: BindingBox): Promise<SourceBindingMode>;
  /** The box's address as EC2 has it now (recorded), or undefined when it was not asked (boxPrivateIp.ts refreshPrivateIp). */
  refresh(box: BindingBox): Promise<string | null | undefined>;
  log(line: string): void;
  now(): number;
}

export const LOG_EVERY_MS = 60_000;
const logged = new Map<string, { at: number; suppressed: number; line: string }>();

const withRepeats = (line: string, n: number) => (n ? `${line} (and ${n} more since the last line)` : line);

function logOnce(deps: BindingDeps, key: string, line: string): void {
  const now = deps.now();
  const prev = logged.get(key);
  if (prev && now - prev.at < LOG_EVERY_MS) { prev.suppressed++; return; }
  // A line that went quiet is summarised as it is pruned, so its repeats are
  // reported once, not dropped.
  for (const [k, v] of logged) {
    if (k === key || now - v.at < LOG_EVERY_MS) continue;
    logged.delete(k);
    if (v.suppressed) deps.log(withRepeats(v.line, v.suppressed));
  }
  logged.set(key, { at: now, suppressed: 0, line });
  deps.log(withRepeats(line, prev?.suppressed ?? 0));
}

export function resetSourceBindingForTests(): void {
  logged.clear();
  boxCache.clear();
  lastKnown.clear();
  boxAtCache.clear();
}

const MESSAGES: Record<SourceReason, (source: string | null) => string> = {
  'mismatch': source => `This box token works only from its own box, and this request came from another address (${source}). Use the token of the box you are on.`,
  'no-source': () => 'termag could not tell where this request came from, so it cannot accept a box token for it.',
  'no-recorded-ip': () => "termag has no address on record for this token's box yet, so it cannot accept the token. Try again in a minute.",
  'lookup-failed': () => 'termag could not check where this request came from, so it cannot accept a box token for it. Try again in a minute.',
  'not-via-box-alb': () => "This box token works only on termag's internal path from its box, and this request came by the public address. Check that the box resolves the orchestrator's hostname inside the VPC.",
};

/**
 * Whether `source` may present a token of `box`. `site` names the check in the
 * log line (CLAUDE-AUTHZ, GH-AUTHZ, AGENT-WS, ...). A box that is not an EC2
 * box (an external one has no recorded address) is never checked.
 */
export async function bindTokenToSource(
  input: { site: string; box: BindingBox; source: string | null },
  deps: BindingDeps,
): Promise<BindingResult> {
  const { site, box } = input;
  if (box.kind !== 'ec2') return { ok: true };
  const mode = await deps.mode(box);
  if (mode === 'off') return { ok: true };
  const source = normalizeIp(input.source);
  let expected = box.privateIp ?? null;
  if (source && expected === source) return { ok: true };
  // Not what is on record: EC2 may have moved the box (a replaced instance,
  // a record from before a restart), so ask it once before calling it a
  // copied token. refresh waits a minute between asks per box. A request with
  // no source address is refused (or logged) whatever EC2 says, so it asks
  // nothing.
  const fresh = source ? await deps.refresh(box) : undefined;
  if (fresh !== undefined) expected = fresh;
  if (source && expected === source) return { ok: true };

  const reason: SourceReason = !source ? 'no-source' : !expected ? 'no-recorded-ip' : 'mismatch';
  const refused = mode === 'enforce';
  const audit = `${reason} instance=${box.id} user=${box.userId ?? '-'} expected=${expected ?? 'none'} actual=${source ?? 'none'}`;
  logOnce(deps, `${site}|${box.id}|${reason}|${source ?? ''}`,
    `[BOX-SOURCE] ${site} ${audit} mode=${mode} ${refused ? 'refused' : 'allowed (log-only)'}`);
  if (!refused) return { ok: true };
  return { ok: false, status: 403, reason, message: MESSAGES[reason](source), audit: `box token from another address: ${audit}` };
}

// ── The production deps ─────────────────────────────────────────────────────

function contextFor(box: BindingBox): FlagContext {
  return box.user ? buildFlagContext(box.user, box) : POOL_FLAG_CONTEXT;
}

export const defaultBindingDeps: BindingDeps = {
  // In the request it gates: an in-memory evaluation.
  mode: async box => parseSourceBindingMode(await stringVariationForContext(SOURCE_BINDING_FLAG, contextFor(box), SOURCE_BINDING_FALLBACK)),
  // Loaded on first use: boxPrivateIp reaches EC2 through the box provisioner,
  // which this module's importers (every agent route) need not load.
  refresh: async box => {
    const ip = await (await import('./boxPrivateIp')).refreshPrivateIp(box);
    if (ip) rememberPrivateIp(box.id, ip);
    return ip;
  },
  log: line => console.warn(line),
  now: Date.now,
};

const BOX_SELECT = {
  id: true, name: true, kind: true, userId: true, ec2InstanceId: true, region: true, privateIp: true,
  user: { select: { id: true, displayName: true, googleEmail: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } },
} as const;

/**
 * The box row of an allow, for at most CACHE_MS: the Claude check remembers
 * an allow per token for 15 s to spare the database, and a lookup per model
 * call would undo that. A refresh that read an address from EC2 also puts it
 * in the cached row (rememberPrivateIp), so the checks that follow it inside
 * the window compare with the address the refresh recorded, not the old one.
 */
export const CACHE_MS = 15_000;
const boxCache = new Map<string, { box: BindingBox | null; at: number }>();
/**
 * The last row loaded for each box, with no expiry: when a later load fails,
 * the flag is read for the context this row gives, the one a successful load
 * would have. A box is a row for the life of the process, so it stays small.
 */
const lastKnown = new Map<string, BindingBox>();

/**
 * An address just recorded for a box, in both caches that hold one: the box's
 * cached row, and the direct path's address-to-box map, which stops naming the
 * box at any address it left and names it at the new one.
 */
export function rememberPrivateIp(instanceId: string, ip: string): void {
  const hit = boxCache.get(instanceId);
  if (hit?.box) boxCache.set(instanceId, { box: { ...hit.box, privateIp: ip }, at: hit.at });
  for (const [addr, v] of boxAtCache) if (v.id === instanceId && addr !== ip) boxAtCache.delete(addr);
  boxAtCache.set(ip, { id: instanceId, at: Date.now() });
}

export async function loadBindingBox(instanceId: string, now = Date.now()): Promise<BindingBox | null> {
  const hit = boxCache.get(instanceId);
  if (hit && now - hit.at < CACHE_MS) return hit.box;
  for (const [k, v] of boxCache) if (now - v.at >= CACHE_MS) boxCache.delete(k);
  const box = await prisma.instance.findUnique({ where: { id: instanceId }, select: BOX_SELECT });
  boxCache.set(instanceId, { box, at: now });
  if (box) lastKnown.set(instanceId, box);
  return box;
}

/**
 * A lookup the binding needs failed (the database, the flag). It must neither
 * hang or fail the request nor wave a copied token through under enforce: the
 * flag decides, as for any other outcome. Off lets the request go on silently,
 * log-only lets it go on and logs, enforce refuses. `decided` is a mode taken
 * without reading the flag, for a request whose flag context is not known.
 */
async function lookupFailed(site: string, box: BindingBox, err: unknown, deps: BindingDeps, decided?: SourceBindingMode): Promise<BindingResult> {
  // A box that is not an EC2 box is never checked (bindTokenToSource), so a failed lookup has nothing to refuse.
  if (box.kind !== 'ec2') return { ok: true };
  const mode = decided ?? await deps.mode(box).catch(() => SOURCE_BINDING_FALLBACK);
  if (mode === 'off') return { ok: true };
  const refused = mode === 'enforce';
  const audit = `lookup-failed instance=${box.id} user=${box.userId ?? '-'} error=${err instanceof Error ? err.message : String(err)}`;
  logOnce(deps, `${site}|${box.id}|lookup-failed`, `[BOX-SOURCE] ${site} ${audit} mode=${mode} ${refused ? 'refused' : 'allowed (log-only)'}`);
  if (!refused) return { ok: true };
  return { ok: false, status: 403, reason: 'lookup-failed', message: MESSAGES['lookup-failed'](null), audit: `box token not checked: ${audit}` };
}

/**
 * A box row could not be loaded for a request already allowed. Only the flag
 * may turn that into a refusal, and it is read for the context a successful
 * load would use: the row last loaded for the box; else the fixed pool context
 * for a pool allow (`pool`, no owner); else the owner's attributes are unknown,
 * and a flag read for a made-up user could match the wrong rules, so the
 * fallback applies without reading it. `owner` is the user id the request names.
 */
export async function lookupFailedFor(
  site: string,
  instanceId: string,
  owner: string | null | undefined,
  err: unknown,
  deps: BindingDeps = defaultBindingDeps,
): Promise<BindingResult> {
  const known = lastKnown.get(instanceId);
  if (known) return lookupFailed(site, known, err, deps);
  const unknown: BindingBox = { id: instanceId, name: '', kind: 'ec2', userId: null, ec2InstanceId: null, region: null, privateIp: null, user: null };
  if (owner === 'pool') return lookupFailed(site, unknown, err, deps);
  return lookupFailed(site, { ...unknown, userId: owner ?? null }, err, deps, SOURCE_BINDING_FALLBACK);
}

// ── The gateway's checks ────────────────────────────────────────────────────

/**
 * An allowed gateway check, bound to its source: the allow names its box
 * (`x-termag-instance`, which every check's allow carries), and the check's
 * `x-termag-source-ip` is where Envoy saw the box's request come from. A user
 * agent's token (instance `-`) names no box and is not checked.
 */
export async function bindGatewayAllow(
  site: string,
  allowHeaders: Record<string, string>,
  checkHeaders: IncomingHttpHeaders,
  deps: BindingDeps = defaultBindingDeps,
  load: (instanceId: string) => Promise<BindingBox | null> = loadBindingBox,
): Promise<BindingResult> {
  const instanceId = allowHeaders['x-termag-instance'];
  if (!instanceId || instanceId === '-') return { ok: true };
  let box: BindingBox | null;
  try {
    box = await load(instanceId);
  } catch (err) {
    return lookupFailedFor(site, instanceId, allowHeaders['x-termag-user'], err, deps);
  }
  if (!box) return { ok: true };
  return bindTokenToSource({ site, box, source: normalizeIp(checkHeaders[SOURCE_IP_HEADER]) }, deps);
}

// ── The orchestrator's own box-token routes ─────────────────────────────────

export interface DirectDeps extends BindingDeps {
  /** The live EC2 box whose recorded address this is, if any. */
  boxAt(ip: string): Promise<{ id: string } | null>;
}

const BOX_AT_CACHE_MS = 60_000;
const boxAtCache = new Map<string, { id: string | null; at: number }>();

export const defaultDirectDeps: DirectDeps = {
  ...defaultBindingDeps,
  boxAt: async ip => {
    const now = Date.now();
    const hit = boxAtCache.get(ip);
    if (hit && now - hit.at < BOX_AT_CACHE_MS) return hit.id ? { id: hit.id } : null;
    for (const [k, v] of boxAtCache) if (now - v.at >= BOX_AT_CACHE_MS) boxAtCache.delete(k);
    const row = await prisma.instance.findFirst({
      where: { privateIp: ip, kind: 'ec2', status: { not: 'terminated' } },
      select: { id: true },
    });
    boxAtCache.set(ip, { id: row?.id ?? null, at: now });
    return row;
  },
};

/**
 * A box token presented straight to the orchestrator. `peer` is the address
 * nginx accepted the connection from (auth/peerAddress.ts), the one address
 * here a box cannot write. It is checked only when it names a box: the
 * token's own (allowed), or another box's (a copied token, bound like a
 * gateway check). Loopback (this host) says nothing about which box sent the
 * request and passes. Any address that is no box's (the public ALB, through
 * NAT) is a box token on the public path (bindOffPath).
 */
export async function bindDirectToken(
  site: string,
  box: BindingBox | null | undefined,
  peer: string | null,
  deps: DirectDeps = defaultDirectDeps,
): Promise<BindingResult> {
  if (!box || box.kind !== 'ec2') return { ok: true };
  if (!peerCouldBeABox(peer)) return { ok: true };
  const source = normalizeIp(peer)!;
  if (source === box.privateIp) return { ok: true };
  const other = await deps.boxAt(source);
  if (other?.id === box.id) return { ok: true };
  if (!other) return bindOffPath(site, box, source, deps);
  return bindTokenToSource({ site, box, source }, deps);
}

/**
 * A box token that reached the orchestrator by the public address: its peer is
 * an ALB node or a NAT gateway, so the request did not come through the boxes'
 * internal ALB (the one path that shows the box's own address). `flag`
 * decides as for any other outcome: logged under log-only, which is how the
 * rollout sees NAT-path box traffic, refused under enforce.
 */
async function bindOffPath(site: string, box: BindingBox, peer: string, deps: BindingDeps): Promise<BindingResult> {
  const mode = await deps.mode(box);
  if (mode === 'off') return { ok: true };
  const refused = mode === 'enforce';
  const audit = `not-via-box-alb instance=${box.id} user=${box.userId ?? '-'} peer=${peer}`;
  logOnce(deps, `${site}|${box.id}|not-via-box-alb|${peer}`,
    `[BOX-SOURCE] ${site} ${audit} mode=${mode} ${refused ? 'refused' : 'allowed (log-only)'}`);
  if (!refused) return { ok: true };
  return { ok: false, status: 403, reason: 'not-via-box-alb', message: MESSAGES['not-via-box-alb'](peer), audit: `box token on the public path: ${audit}` };
}

/**
 * bindDirectToken for a request (or a WebSocket upgrade) a box token came in
 * on: its peer as nginx saw it, the token's box and the box's owner (null
 * for an ownerless pool box).
 */
export async function bindDirectRequest(
  site: string,
  req: DirectRequest,
  instance: Omit<BindingBox, 'user'> | null | undefined,
  owner: FlagUser | null | undefined,
  deps: DirectDeps = defaultDirectDeps,
): Promise<BindingResult> {
  if (!instance) return { ok: true };
  const box: BindingBox = { ...instance, user: owner ?? null };
  try {
    const viaAlb = req.socket ? boxAlbSource({ socket: req.socket, headers: req.headers }) : null;
    if (viaAlb) return await bindTokenToSource({ site, box, source: normalizeIp(viaAlb.source) }, deps);
    return await bindDirectToken(site, box, directPeer(req), deps);
  } catch (err) {
    return lookupFailed(site, box, err, deps);
  }
}

/** Credential-backed inference requires an attested source regardless of rollout mode. */
export async function bindStrictBoxRequest(
  site: string, req: DirectRequest, box: BindingBox, deps: BindingDeps = defaultBindingDeps,
): Promise<BindingResult> {
  const viaAlb = req.socket && boxAlbSource({ socket: req.socket, headers: req.headers });
  const source = viaAlb ? normalizeIp(viaAlb.source) : directPeer(req);
  try {
    return await bindTokenToSource({ site, box, source }, { ...deps, mode: async () => 'enforce' });
  } catch (err) {
    return lookupFailed(site, box, err, deps, 'enforce');
  }
}

/** What a direct request is read from: its socket and headers (a CLI upgrade in a test has no socket). */
export type DirectRequest = { headers: IncomingHttpHeaders; socket?: IncomingMessage['socket'] };

/** The peer bindDirectToken reads: nginx's X-Termag-Peer-Addr behind nginx, else the socket's (auth/peerAddress.ts). */
export function directPeer(req: DirectRequest): string | null {
  return req.socket ? peerAddress({ socket: req.socket, headers: req.headers }) : null;
}

/** Whether a request came through the boxes' internal ALB, whose source names the box that sent it. */
export function viaBoxAlb(req: DirectRequest): boolean {
  return !!req.socket && !!boxAlbSource({ socket: req.socket, headers: req.headers });
}

/** Whether a direct request's peer could name a box at all: not this host, and an address. */
export function peerCouldBeABox(peer: string | null): boolean {
  const source = normalizeIp(peer);
  return !!source && source !== '127.0.0.1' && source !== '::1';
}
