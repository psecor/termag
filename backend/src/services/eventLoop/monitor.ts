/**
 * The orchestrator's event loop, made visible (docs/agents/observability.md,
 * "Event loop"). Three parts, each never throwing:
 *
 *   delay gauges   perf_hooks.monitorEventLoopDelay at 20 ms resolution, read
 *                  and reset at each metric export: termag.nodejs.eventloop.delay.
 *                  {p50,p99,max} (ms) and termag.nodejs.eventloop.utilization
 *                  (0..1, performance.eventLoopUtilization over the interval),
 *                  with termag.process.role = serving | draining. service.version
 *                  is on the resource (services/otel.ts).
 *   stall record   a 250 ms unref'd interval that notices it ran late by at
 *                  least the threshold (TERMAG_EVENTLOOP_STALL_MS, default 1000;
 *                  0 or off disables it): one `[EVENTLOOP] stall` log line with
 *                  the detail (blocked ms, uptime, heap, active handles and
 *                  requests, the route templates of the HTTP requests on the
 *                  loop, services/eventLoop/inflight.ts), and the metrics
 *                  termag.nodejs.eventloop.stall (histogram, seconds) and
 *                  termag.nodejs.eventloop.stalls (counter), with http.route =
 *                  the oldest of those requests' route template (or `none`)
 *                  and termag.process.role.
 *   stall stack    off unless eventloop-stall-profile-seconds (a number flag,
 *                  the service context) is above 0: a worker thread pauses the
 *                  main thread once a stall has lasted that long and logs its
 *                  call stack, at most once per 15 min
 *                  (services/eventLoop/stallStack.ts).
 */
import { context, metrics, ROOT_CONTEXT, type Attributes } from '@opentelemetry/api';
import { monitorEventLoopDelay, performance, type EventLoopUtilization, type IntervalHistogram } from 'perf_hooks';
import { deltaMeter } from '../otel';
import type { InflightRegistry, InflightSnapshot } from './inflight';

export const DELAY_RESOLUTION_MS = 20;
export const STALL_CHECK_INTERVAL_MS = 250;
export const DEFAULT_STALL_THRESHOLD_MS = 1000;
export const STALL_HISTOGRAM = 'termag.nodejs.eventloop.stall';
export const STALL_COUNTER = 'termag.nodejs.eventloop.stalls';
const SCOPE = 'termag.nodejs';
const ROLE = 'termag.process.role';

export type ProcessRole = 'serving' | 'draining';

/** The stall threshold from TERMAG_EVENTLOOP_STALL_MS: a whole number of ms (at least 100), 0/off for none, else the default. */
export function stallThresholdFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.TERMAG_EVENTLOOP_STALL_MS ?? '').trim().toLowerCase();
  if (!raw) return DEFAULT_STALL_THRESHOLD_MS;
  if (raw === 'off' || raw === '0') return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 100 ? n : DEFAULT_STALL_THRESHOLD_MS;
}

// --- Delay gauges ---------------------------------------------------------

let gaugesRegistered = false;

const NS_PER_MS = 1e6;
const ms = (ns: number) => Math.round((ns / NS_PER_MS) * 10) / 10;

/**
 * Register the delay and utilization gauges on the global meter provider,
 * once, after initOtel. Read and reset at each collection, so each export
 * covers its own interval. Returns false when it could not.
 */
export function registerEventLoopGauges(role: () => ProcessRole, deps: {
  histogram?: IntervalHistogram;
  utilization?: (a?: EventLoopUtilization, b?: EventLoopUtilization) => EventLoopUtilization;
} = {}): boolean {
  if (gaugesRegistered) return true;
  try {
    const histogram = deps.histogram ?? monitorEventLoopDelay({ resolution: DELAY_RESOLUTION_MS });
    histogram.enable();
    const elu = deps.utilization ?? ((a, b) => performance.eventLoopUtilization(a, b));
    let lastElu = elu();
    const meter = metrics.getMeter(SCOPE);
    const unit = { unit: 'ms' };
    const p50 = meter.createObservableGauge('termag.nodejs.eventloop.delay.p50', { ...unit, description: 'Median event-loop delay over the export interval (monitorEventLoopDelay, 20 ms resolution)' });
    const p99 = meter.createObservableGauge('termag.nodejs.eventloop.delay.p99', { ...unit, description: '99th percentile event-loop delay over the export interval' });
    const max = meter.createObservableGauge('termag.nodejs.eventloop.delay.max', { ...unit, description: 'Longest event-loop delay over the export interval' });
    const util = meter.createObservableGauge('termag.nodejs.eventloop.utilization', { unit: '1', description: 'Share of the export interval the event loop was busy (performance.eventLoopUtilization)' });
    meter.addBatchObservableCallback(result => {
      try {
        const attrs: Attributes = { [ROLE]: safeRole(role) };
        if (histogram.count > 0) {
          result.observe(p50, ms(histogram.percentile(50)), attrs);
          result.observe(p99, ms(histogram.percentile(99)), attrs);
          result.observe(max, ms(histogram.max), attrs);
        }
        histogram.reset();
        const nowElu = elu();
        result.observe(util, Math.round(elu(nowElu, lastElu).utilization * 1000) / 1000, attrs);
        lastElu = nowElu;
      } catch {
        // a missed sample, never a failed export
      }
    }, [p50, p99, max, util]);
    gaugesRegistered = true;
    return true;
  } catch (err) {
    console.warn('[EVENTLOOP] could not register the delay gauges:', (err as Error).message);
    return false;
  }
}

/** Test-only: allow registering again against a new provider. */
export function resetEventLoopGaugesForTests(): void { gaugesRegistered = false; }

function safeRole(role: () => ProcessRole): ProcessRole {
  try { return role(); } catch { return 'draining'; }
}

// --- Stall detector -------------------------------------------------------

export interface StallDetectorOptions {
  thresholdMs: number;
  intervalMs?: number;
  /** Monotonic ms. */
  now?: () => number;
  /** Called after the loop ran again, with how long it was blocked and when that began (on `now`'s clock). */
  onStall: (blockedMs: number, blockedSince: number) => void;
}

/**
 * Tick every `intervalMs`; a tick that comes at least `thresholdMs` later
 * than due means the loop was blocked that long. The timer is unref'd, so it
 * never holds the process up. Returns the stop function.
 */
export function startStallDetector(opts: StallDetectorOptions): () => void {
  const interval = opts.intervalMs ?? STALL_CHECK_INTERVAL_MS;
  const now = opts.now ?? (() => performance.now());
  let last = now();
  const timer = setInterval(() => {
    try {
      const t = now();
      const late = t - last - interval;
      last = t;
      if (late >= opts.thresholdMs) opts.onStall(Math.round(late), t - late - interval);
    } catch {
      // the detector never throws into the loop it watches
    }
  }, interval);
  timer.unref?.();
  return () => clearInterval(timer);
}

// --- The stall record -----------------------------------------------------

export interface StallRecord {
  blockedMs: number;
  uptimeSec: number;
  heapUsedMb: number;
  rssMb: number;
  activeHandles: number;
  activeRequests: number;
  role: ProcessRole;
  inflight: InflightSnapshot;
}

/** Handles and requests the loop holds: the deprecated internals where present (counts only), else the resource list's length. */
function activeCounts(): { handles: number; requests: number } {
  const p = process as unknown as { _getActiveHandles?: () => unknown[]; _getActiveRequests?: () => unknown[]; getActiveResourcesInfo?: () => string[] };
  try {
    if (typeof p._getActiveHandles === 'function' && typeof p._getActiveRequests === 'function') {
      return { handles: p._getActiveHandles().length, requests: p._getActiveRequests().length };
    }
    return { handles: p.getActiveResourcesInfo?.().length ?? -1, requests: -1 };
  } catch {
    return { handles: -1, requests: -1 };
  }
}

/** Gather what the stall record says. Never throws. */
export function stallRecord(blockedMs: number, blockedSince: number, registry: InflightRegistry | null, role: () => ProcessRole): StallRecord {
  let heapUsedMb = -1;
  let rssMb = -1;
  try {
    const m = process.memoryUsage();
    heapUsedMb = Math.round(m.heapUsed / 1048576);
    rssMb = Math.round(m.rss / 1048576);
  } catch { /* left at -1 */ }
  const { handles, requests } = activeCounts();
  return {
    blockedMs,
    uptimeSec: Math.round(process.uptime()),
    heapUsedMb,
    rssMb,
    activeHandles: handles,
    activeRequests: requests,
    role: safeRole(role),
    inflight: registry?.snapshot(blockedSince) ?? { open: 0, overlapping: 0, routes: [] },
  };
}

/** The `[EVENTLOOP] stall` line. Route templates and counts only. */
export function stallLogLine(r: StallRecord): string {
  const routes = r.inflight.routes.map(x => `${x.method} ${x.route} x${x.count}${x.open ? ` (${x.open} open)` : ''} ${x.oldestMs}ms`).join('; ');
  return `[EVENTLOOP] stall blocked=${r.blockedMs}ms role=${r.role} uptime=${r.uptimeSec}s heapUsed=${r.heapUsedMb}MB rss=${r.rssMb}MB `
    + `handles=${r.activeHandles} requests=${r.activeRequests} inflight=${r.inflight.open} overlapping=${r.inflight.overlapping} routes=[${routes}]`;
}

/** The stall metrics' attributes: the oldest overlapping request's route template (or `none`) and the role. Low cardinality. */
export function stallMetricAttributes(r: StallRecord): Attributes {
  return { 'http.route': r.inflight.routes[0]?.route ?? 'none', [ROLE]: r.role };
}

type Meter = ReturnType<typeof metrics.getMeter>;
let stallInstruments: { count: ReturnType<Meter['createCounter']>; duration: ReturnType<Meter['createHistogram']> } | null = null;
let stallMeter: Meter | null = null;

/**
 * Built on first use, after initOtel has registered (or not) the providers
 * (forwardMetrics.ts's way), on the delta provider: each stall makes or
 * touches a series keyed by its route, and a cumulative series' first point
 * is lost on ingest (services/otel.ts, deltaMeter).
 */
function instruments() {
  const meter = deltaMeter(SCOPE);
  if (stallInstruments && stallMeter === meter) return stallInstruments;
  stallMeter = meter;
  stallInstruments = {
    count: meter.createCounter(STALL_COUNTER, { description: 'Times the event loop was blocked at least the stall threshold' }),
    duration: meter.createHistogram(STALL_HISTOGRAM, { unit: 's', description: 'How long each stall blocked the event loop, by the oldest in-flight request\'s route' }),
  };
  return stallInstruments;
}

/** Test-only. */
export function resetStallInstrumentsForTests(): void { stallInstruments = null; stallMeter = null; }

/** Log and measure one stall. Never throws. */
export function emitStall(r: StallRecord): void {
  try { console.warn(stallLogLine(r)); } catch { /* nothing to do */ }
  try {
    const attrs = stallMetricAttributes(r);
    const i = instruments();
    i.count.add(1, attrs);
    i.duration.record(r.blockedMs / 1000, attrs);
  } catch { /* metrics are best effort */ }
}

export interface EventLoopMonitorDeps {
  registry: InflightRegistry | null;
  role: () => ProcessRole;
  thresholdMs?: number;
}

/** Start the stall detector (the gauges are registered separately, with OTel). Returns the stop function. */
export function startEventLoopMonitor(deps: EventLoopMonitorDeps): () => void {
  const thresholdMs = deps.thresholdMs ?? stallThresholdFromEnv();
  if (thresholdMs <= 0) {
    console.log('[EVENTLOOP] stall detector off (TERMAG_EVENTLOOP_STALL_MS)');
    return () => {};
  }
  return startStallDetector({
    thresholdMs,
    onStall: (blockedMs, since) => context.with(ROOT_CONTEXT, () => emitStall(stallRecord(blockedMs, since, deps.registry, deps.role))),
  });
}
