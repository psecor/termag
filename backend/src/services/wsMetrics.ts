/**
 * The orchestrator's own WebSockets, measured at their edges
 * (docs/agents/observability.md, "WebSockets"): the browser's and the CLI's
 * terminal and status sockets, the browser pane, and each box agent's
 * connection (`/ws/agent`), which every box RPC rides. One count when a socket
 * is accepted, one when it closes (with its close code and how long it lived),
 * one per handshake refused (before the upgrade, or a draining process's
 * refusal right after it), and a gauge of the sockets open now. Never a span: the server-tracing decision of 2026-11-03 keeps
 * upgrades out of traces, because a socket's life would inherit the upgrade
 * span. Never a frame either.
 *
 * Attributes are enums and close codes only, so cardinality is fixed:
 * `termag.ws.kind` (terminal | status | browser | agent | unknown),
 * `termag.ws.client` (web | cli | box | host: `host` is an agent of the
 * orchestrator's own host, host mode, dialled over loopback; `box` every other
 * agent), `termag.ws.close_code` (the RFC 6455 code, or `other` outside
 * 1000-1015 and 4000-4999) and `termag.ws.reason` for a refusal (origin |
 * non_canonical | cli_auth | draining). A draining refusal is counted only
 * there, never as an open and a 4503 close, so `termag.ws.closes{4503}` is the
 * drain's closes of established sockets. No user, box or path.
 *
 * The counters and the duration histogram are on deltaMeter (services/otel.ts),
 * like the other event metrics: a cumulative series born at its first event
 * would count that event 0. The open-sockets gauge is on the global provider.
 * With no provider registered every call is a no-op; nothing here throws.
 */
import { metrics, type Attributes, type Counter, type Histogram, type Meter } from '@opentelemetry/api';
import { deltaMeter } from './otel';

const SCOPE = 'termag.ws';
export const WS_OPENS = 'termag.ws.opens';
export const WS_CLOSES = 'termag.ws.closes';
export const WS_DURATION = 'termag.ws.duration';
export const WS_REFUSALS = 'termag.ws.refusals';
export const WS_OPEN = 'termag.ws.open';
const KIND = 'termag.ws.kind';
const CLIENT = 'termag.ws.client';
const CLOSE_CODE = 'termag.ws.close_code';
const REASON = 'termag.ws.reason';

export type WsKind = 'terminal' | 'status' | 'browser' | 'agent' | 'unknown';
export type WsClient = 'web' | 'cli' | 'box' | 'host';
export type WsRefusal = 'origin' | 'non_canonical' | 'cli_auth' | 'draining';

/**
 * Which socket a path is: the paths `wss.on('connection')` in index.ts routes.
 * `localPeer` (auth/peerAddress.ts isLocalPeer) makes an agent socket a host
 * agent's. Pure.
 */
export function wsKindForPath(pathname: string, basePath: string, cliRoute: 'terminal' | 'status' | null, localPeer = false): { kind: WsKind; client: WsClient } {
  if (cliRoute) return { kind: cliRoute, client: 'cli' };
  switch (pathname) {
    case `${basePath}/ws/terminal`: return { kind: 'terminal', client: 'web' };
    case `${basePath}/ws/status`: return { kind: 'status', client: 'web' };
    case `${basePath}/ws/browser`: return { kind: 'browser', client: 'web' };
    case `${basePath}/ws/agent`: return { kind: 'agent', client: localPeer ? 'host' : 'box' };
    default: return { kind: 'unknown', client: 'web' };
  }
}

/** The close code as a bounded label: the standard and application ranges keep their number. Pure. */
export function closeCodeLabel(code: number | undefined): string {
  if (typeof code !== 'number' || !Number.isInteger(code)) return 'other';
  if ((code >= 1000 && code <= 1015) || (code >= 4000 && code <= 4999)) return String(code);
  return 'other';
}

interface Instruments { opens: Counter; closes: Counter; refusals: Counter; duration: Histogram }

let instruments: Instruments | null = null;
let instrumentsMeter: Meter | null = null;
let gaugeMeter: Meter | null = null;
const openNow = new Map<string, { kind: WsKind; client: WsClient; n: number }>();

/** Built on first use, after initOtel has registered (or not) the providers. */
function inst(): Instruments {
  const meter = deltaMeter(SCOPE);
  if (instruments && instrumentsMeter === meter) return instruments;
  instrumentsMeter = meter;
  instruments = {
    opens: meter.createCounter(WS_OPENS, { description: 'WebSockets the orchestrator accepted, by kind and client' }),
    closes: meter.createCounter(WS_CLOSES, { description: 'WebSockets closed, by kind, client and close code' }),
    refusals: meter.createCounter(WS_REFUSALS, { description: 'WebSocket handshakes refused before the upgrade, by reason' }),
    duration: meter.createHistogram(WS_DURATION, { unit: 's', description: 'How long a WebSocket was open, from accept to close' }),
  };
  const global = metrics.getMeter(SCOPE);
  if (gaugeMeter !== global) {
    gaugeMeter = global;
    global.createObservableGauge(WS_OPEN, { unit: '{socket}', description: 'WebSockets open now, by kind and client' })
      .addCallback((result) => {
        for (const { kind, client, n } of openNow.values()) result.observe(n, { [KIND]: kind, [CLIENT]: client });
      });
  }
  return instruments;
}

/** Test-only: forget instruments built against an earlier provider, and the open counts. */
export function resetWsMetricsForTests(): void {
  instruments = null;
  instrumentsMeter = null;
  gaugeMeter = null;
  openNow.clear();
}

/** The part of a ws socket this needs. */
export interface ClosableSocket { once(event: 'close', listener: (code: number) => void): unknown }

/**
 * Count one accepted socket, and its close when it comes. Call it once per
 * socket, first thing in the connection handler, so a socket the handler
 * closes straight away (a drain, a refused credential) is counted with its
 * close code. Never throws.
 */
export function trackWebSocket(ws: ClosableSocket, kind: WsKind, client: WsClient, now: () => number = Date.now): void {
  try {
    const attrs: Attributes = { [KIND]: kind, [CLIENT]: client };
    const key = `${kind}|${client}`;
    const i = inst();
    i.opens.add(1, attrs);
    const entry = openNow.get(key) ?? { kind, client, n: 0 };
    entry.n += 1;
    openNow.set(key, entry);
    const opened = now();
    ws.once('close', (code: number) => {
      try {
        entry.n = Math.max(0, entry.n - 1);
        const closeAttrs = { ...attrs, [CLOSE_CODE]: closeCodeLabel(code) };
        i.closes.add(1, closeAttrs);
        i.duration.record(Math.max(0, now() - opened) / 1000, closeAttrs);
      } catch { /* metrics are best effort */ }
    });
  } catch { /* metrics are best effort */ }
}

/**
 * Count one refused handshake: before the upgrade, or (`draining`) a socket a
 * draining process closes as soon as it is accepted. `client` only where the
 * caller knows it, so the earlier refusals keep their series. Never throws.
 */
export function recordWebSocketRefusal(reason: WsRefusal, kind: WsKind = 'unknown', client?: WsClient): void {
  try {
    const attrs: Attributes = { [KIND]: kind, [REASON]: reason };
    if (client) attrs[CLIENT] = client;
    inst().refusals.add(1, attrs);
  } catch { /* metrics are best effort */ }
}
