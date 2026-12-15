/**
 * GitHub Actions log downloads through the GitHub broker (
 * "Actions logs through the broker").
 *
 * GitHub answers a job's, a run's or an attempt's `…/logs` with a 302 to a
 * signed storage URL, and that URL fails when the box follows it after the
 * broker made the API call: it came back as a BlobNotFound 404 or a 200 with
 * an empty zip (bug cmw79qhn). So, with github-broker-actions-logs-enabled on
 * for the owner and box, the broker's check answers such a GET, once the box,
 * the owner and the blocklist pass, with a 302 of its own to a ticket on the
 * orchestrator (routes/githubActionsLogs.ts). The orchestrator makes GitHub's
 * call with the owner's token and follows GitHub's redirect itself, as gh
 * does on a laptop, and streams the log back. The box never sees the token: a
 * ticket names one log path, for TICKET_TTL_MS, under SESSION_SECRET.
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { Response as ExpressResponse } from 'express';
import { isActionsLogDownload } from './githubBroker';

export { isActionsLogDownload };

/** How long a ticket stays good: gh follows the broker's redirect at once, so this only covers clock skew and a slow box. */
export const TICKET_TTL_MS = 2 * 60_000;

/**
 * The broker's redirect to the ticket, as the box's client follows it. Under
 * /api/cli/ because that is the one prefix the public ALB forwards from a box
 * with no Okta session and no bearer (terraform's cli_box rule, by the boxes'
 * NAT addresses); gh follows the redirect with neither. Any other /api/ path
 * gets the ALB's own 401 before the request reaches this host. Mounted in
 * index.ts ahead of the routers on /api/cli/v1 itself, so none of their bearer
 * checks or their catch-all 404 sees it.
 */
export const TICKET_ROUTE = '/api/cli/v1/github-broker/actions-logs';

export interface LogTicket {
  userId: string;
  instanceId: string;
  /** The upstream REST path, as the box asked for it (`/repos/<owner>/<repo>/actions/jobs/<id>/logs`). */
  path: string;
  /** Expiry, in epoch milliseconds. */
  exp: number;
}

const TICKET_CONTEXT = 'termag-github-actions-log:v1';

function mac(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(`${TICKET_CONTEXT}:${payload}`).digest('base64url');
}

/** A ticket for one log path: base64url JSON, a dot, its HMAC under the server's secret. */
export function signLogTicket(t: Omit<LogTicket, 'exp'>, secret: string, now = Date.now(), ttlMs = TICKET_TTL_MS): string {
  const payload = Buffer.from(JSON.stringify({ u: t.userId, i: t.instanceId, p: t.path, e: now + ttlMs })).toString('base64url');
  return `${payload}.${mac(secret, payload)}`;
}

export type TicketCheck = { ok: true; ticket: LogTicket } | { ok: false; reason: 'malformed' | 'signature' | 'expired' };

/** Checks a ticket against `secret`, or against a rotation's secrets (current first): the first one whose signature matches decides. */
export function verifyLogTicket(ticket: string, secret: string | readonly string[], now = Date.now()): TicketCheck {
  const secrets = typeof secret === 'string' ? [secret] : secret;
  let check: TicketCheck = { ok: false, reason: 'signature' };
  for (const s of secrets) {
    check = verifyLogTicketWith(ticket, s, now);
    if (check.ok || check.reason !== 'signature') return check;
  }
  return check;
}

function verifyLogTicketWith(ticket: string, secret: string, now: number): TicketCheck {
  const parts = ticket.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' };
  const [payload, sig] = parts;
  const want = Buffer.from(mac(secret, payload));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: 'signature' };
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const b = body as { u?: unknown; i?: unknown; p?: unknown; e?: unknown };
  if (typeof b.u !== 'string' || typeof b.i !== 'string' || typeof b.p !== 'string' || typeof b.e !== 'number') return { ok: false, reason: 'malformed' };
  // The path is checked again here, so a ticket can only ever name a log.
  if (!isActionsLogDownload('GET', b.p)) return { ok: false, reason: 'malformed' };
  if (now >= b.e) return { ok: false, reason: 'expired' };
  return { ok: true, ticket: { userId: b.u, instanceId: b.i, path: b.p, exp: b.e } };
}

/**
 * The orchestrator's base URL as a box reaches it, from AGENT_WS_URL (the URL
 * every box's agent dials): `ws(s)://<host>[/<base>]/ws/agent` becomes
 * `http(s)://<host>[/<base>]`, as deploy/termag-tool-update-lib's api_url does. Null when
 * it isn't set or isn't that shape.
 */
export function orchestratorBaseUrl(agentWsUrl: string | undefined): string | null {
  if (!agentWsUrl) return null;
  let u: URL;
  try {
    u = new URL(agentWsUrl);
  } catch {
    return null;
  }
  const scheme = u.protocol === 'wss:' ? 'https:' : u.protocol === 'ws:' ? 'http:' : null;
  if (!scheme || !u.pathname.endsWith('/ws/agent')) return null;
  return `${scheme}//${u.host}${u.pathname.slice(0, -'/ws/agent'.length)}`;
}

/**
 * Whether a box may still use a ticket made for it: still the owner's managed
 * (EC2) box, and ready. A box that is quarantined, stopping, stopped, parked
 * or terminated after its ticket was made gets nothing, even inside the
 * ticket's two minutes; a box using the broker is always ready.
 */
export function boxServesLogs(box: { userId: string | null; kind: string; status: string } | null, userId: string): boolean {
  return !!box && box.userId === userId && box.kind === 'ec2' && box.status === 'ready';
}

export function logTicketUrl(baseUrl: string, ticket: string): string {
  return `${baseUrl}${TICKET_ROUTE}/${encodeURIComponent(ticket)}`;
}

export const GITHUB_API = 'https://api.github.com';
const MAX_REDIRECTS = 5;
// Headers of the log itself worth passing on. Not content-length or content-encoding:
// fetch decodes a compressed body, so neither would describe what the box gets.
const PASSED_HEADERS = ['content-type', 'content-disposition', 'last-modified', 'etag'];
const MAX_ERROR_BODY = 64 * 1024;
/** A download that makes no progress for this long ends: no bytes from GitHub, and no room taken by the box. */
export const STREAM_IDLE_MS = 60_000;

/**
 * GitHub's error message, up to MAX_ERROR_BODY: read with our own reader, so
 * a stall can cancel it (a body text() is reading is locked) and the
 * connection to GitHub closes. The timer restarts on each chunk.
 */
async function readErrorBody(body: ReadableStream<Uint8Array>, idleMs: number): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no progress for ${idleMs / 1000} s`)), idleMs);
      });
      const { done, value } = await Promise.race([reader.read(), late]);
      clearTimeout(timer);
      if (done) break;
      chunks.push(value);
      size += value.length;
      if (size >= MAX_ERROR_BODY) break;
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8').slice(0, MAX_ERROR_BODY);
}

/**
 * GitHub's answer for a log: the API call with the owner's token, then each
 * redirect followed by hand, so the token goes only to GitHub's API origin and
 * never to the storage host the log lives on. A redirect off https (when the
 * API is on https) is refused: the orchestrator follows it from inside its
 * network.
 */
export async function fetchActionsLog(
  path: string,
  ownerToken: string,
  opts: { fetchImpl?: typeof fetch; apiBase?: string; signal?: AbortSignal; method?: 'GET' | 'HEAD' } = {},
): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const apiBase = opts.apiBase ?? GITHUB_API;
  const apiOrigin = new URL(apiBase).origin;
  let url = `${apiBase}${path}`;
  for (let hop = 0; ; hop++) {
    const sameOrigin = new URL(url).origin === apiOrigin;
    const headers: Record<string, string> = { 'user-agent': 'termag-github-broker' };
    if (sameOrigin) {
      headers.authorization = `Bearer ${ownerToken}`;
      headers.accept = 'application/vnd.github+json';
      headers['x-github-api-version'] = '2022-11-28';
    }
    const res = await fetchImpl(url, { method: opts.method ?? 'GET', headers, redirect: 'manual', signal: opts.signal });
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return res;
    if (hop >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
    await res.body?.cancel().catch(() => {});
    const next = new URL(location, url);
    if (new URL(apiBase).protocol === 'https:' && next.protocol !== 'https:') throw new Error(`redirect to a ${next.protocol} URL`);
    url = next.toString();
  }
}

/**
 * Streams GitHub's answer to the box: the log (status 200, its type and
 * disposition) or GitHub's own error status and message, so an expired log
 * still reads as GitHub says it. A stall ends it: no progress for `idleMs`
 * (no bytes from GitHub, and the box taking none) destroys both sides, so a
 * storage host or a box that stops mid-log never holds the request and its
 * orchestrator connection open. The timer restarts on each chunk from GitHub
 * and each time the box drains what it was sent; GitHub's error message gets
 * the same limit per chunk.
 */
export async function sendActionsLog(upstream: Response, res: ExpressResponse, head = false, idleMs = STREAM_IDLE_MS): Promise<number> {
  res.status(upstream.status);
  for (const h of PASSED_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  res.setHeader('cache-control', 'no-store');
  if (head || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    res.end();
    return 0;
  }
  if (!upstream.ok) {
    const text = await readErrorBody(upstream.body, idleMs);
    res.end(text);
    return text.length;
  }
  let bytes = 0;
  const body = Readable.fromWeb(upstream.body as import('stream/web').ReadableStream<Uint8Array>);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => body.destroy(new Error(`no progress for ${idleMs / 1000} s`)), idleMs);
  };
  body.on('data', (c: Buffer) => { bytes += c.length; arm(); });
  res.on('drain', arm);
  arm();
  try {
    await pipeline(body, res);
  } finally {
    clearTimeout(idle);
    res.off('drain', arm);
  }
  return bytes;
}
