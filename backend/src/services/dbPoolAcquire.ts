/**
 * How long a database operation waited for a pooled connection.
 *
 * Why: services/dbPoolMetrics.ts reports the pool's occupancy as gauges, but a
 * gauge is a snapshot at each export (every 60 s by default) and a deploy's
 * reconnect burst lasts seconds. Every investigation since 2026-11 has had to
 * guess whether a slow Prisma operation spent its time waiting for a connection
 * or running SQL: the gauge showed nothing queued at the minute boundary and
 * the Prisma span's duration includes the wait (tracing/prismaSpans.ts).
 * A histogram records every acquisition between exports, so a burst cannot
 * fall between two samples.
 *
 * The observation is the time from `pool.connect()` to its callback/promise
 * resolving: the queue wait, plus the connect itself when the pool had to open
 * a cold connection (IAM token, TLS, auth). It is recorded in
 * tracing/pgPoolContext.ts, the one wrapper around pg-pool's connect.
 *
 * The largest wait of a span's acquisitions also goes on that span as
 * `termag.db.pool.wait_ms` when there is one. Prisma's driver adapter calls pg
 * from native code, which loses the caller's context (prismaAdapter.integration
 * .test.ts pins that), so a slow `prisma:` span does not get the attribute;
 * what the histogram answers there is whether the pool queued at all during
 * the burst, and a slow acquisition's log line gives the moment (and the host,
 * in the log resource) to line up with a trace.
 */
import { metrics, type Histogram, type Meter, type Span } from '@opentelemetry/api';

export const SCOPE = 'termag.db';
export const ACQUIRE_HISTOGRAM = 'termag.db.pool.acquire';
/** The caller's span attribute: the largest wait recorded under that span. */
export const POOL_WAIT_ATTR = 'termag.db.pool.wait_ms';
/** Default: how long an acquisition may wait before it is worth a log line. A healthy pool hands one over in under a millisecond. */
export const DEFAULT_SLOW_ACQUIRE_MS = 250;

let histogram: Histogram | null = null;
let registered = false;

/** The wait worth logging, PG_POOL_ACQUIRE_SLOW_MS else 250 ms. */
export function slowAcquireMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.PG_POOL_ACQUIRE_SLOW_MS);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_SLOW_ACQUIRE_MS;
}

/**
 * Register the histogram, once, after the metrics provider exists (index.ts's
 * initOtel callback, beside registerDbPoolGauges): an instrument made before
 * the provider is set is a no-op for good.
 */
export function registerPoolAcquireMetrics(meter: Meter = metrics.getMeter(SCOPE)): void {
  if (registered) return;
  registered = true;
  histogram = meter.createHistogram(ACQUIRE_HISTOGRAM, {
    description: 'Time from a query asking for a Postgres connection to the pool handing it one (queue wait plus any cold connect)',
    unit: 'ms',
  });
}

/** The largest wait already written on each span, so a request span keeps its worst acquisition, not its last. */
const largestOnSpan = new WeakMap<Span, number>();

/**
 * Record one acquisition: the observation, the caller's span attribute, and a
 * log line when it was slow. `span` is the span active where the query was
 * issued (the request's, or another caller's), not one created here. The
 * attribute holds the span's largest wait, since a request's span covers every
 * query it made and the last one is not the one to look at.
 */
export function recordPoolAcquire(ms: number, span?: Span, log: (line: string) => void = console.warn): void {
  const value = Math.round(ms * 10) / 10;
  histogram?.record(value);
  if (span?.isRecording()) {
    const worst = largestOnSpan.get(span);
    if (worst === undefined || value > worst) {
      span.setAttribute(POOL_WAIT_ATTR, value);
      largestOnSpan.set(span, value);
    }
  }
  if (ms < slowAcquireMs()) return;
  const context = span?.spanContext();
  const trace = context && context.traceId ? ` (trace ${context.traceId})` : '';
  log(`[DB] pool acquire waited ${Math.round(ms)} ms${trace}`);
}

/** Test-only: allow registering again against a new provider. */
export function resetPoolAcquireMetricsForTests(): void { registered = false; histogram = null; }
