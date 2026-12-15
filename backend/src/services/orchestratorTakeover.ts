/**
 * The record of one orchestrator taking the lease from another, planned or
 * not.
 *
 * Planned: the previous holder saw it was displaced and drained (a deploy's
 * instance refresh, where blue logs `[LEASE] displaced … draining` and marks
 * the row `releasedBy`). Unplanned: it never did. Its heartbeat had already
 * gone stale when this process took the lease, or went stale after, without
 * the mark: the host died or was replaced (an ELB health-check replacement)
 * under it.
 *
 * One counter and one histogram, on the delta meter because each takeover is
 * a one-off event whose series a cumulative export would lose
 * (services/otel.ts, deltaMeter), and one log line per takeover. Instance and
 * holder ids go in the log only, never the metric.
 */
import type { Attributes, Counter, Histogram, Meter } from '@opentelemetry/api';
import { deltaMeter } from './otel';

export type TakeoverKind = 'planned' | 'unplanned';
/** How the lease was taken: the claim on start, that claim retried after a failed first try, or a draining process taking it back. */
export type TakeoverVia = 'start' | 'retry' | 'failover';

export interface TakeoverRecord {
  kind: TakeoverKind;
  via: TakeoverVia;
  /** This process's label (`<hostname> pid <pid>`). */
  label: string;
  previousHolderId: string;
  previousLabel: string;
  /** How long the previous holder had been silent (since its last heartbeat) when this process took the lease. */
  silenceMs: number;
  /** How long its lease had been expired then: silence beyond ORCHESTRATOR_LEASE_STALE_MS, 0 if it had not. */
  expiredMs: number;
  /**
   * When the previous holder was alive at the takeover: from the takeover to
   * its drain mark (planned), or to its heartbeat going stale without one
   * (unplanned). Absent when its lease had already expired.
   */
  decidedAfterMs?: number;
}

export const TAKEOVER_COUNTER = 'termag.orchestrator.takeover';
export const TAKEOVER_SILENCE_HISTOGRAM = 'termag.orchestrator.takeover.holder_silence';
export const TAKEOVER_KIND = 'termag.takeover.kind';
export const TAKEOVER_VIA = 'termag.takeover.via';

const SCOPE = 'termag.orchestrator';

function sec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** The `[LEASE]` line, with its fields as key=value so the log can be filtered and parsed. */
export function takeoverLogLine(r: TakeoverRecord): string {
  const head = r.kind === 'unplanned'
    ? 'took over after unplanned loss of the previous holder'
    : 'took over after a planned handover';
  const decided = r.decidedAfterMs === undefined ? '' : ` decidedAfter=${sec(r.decidedAfterMs)}`;
  return `${head} kind=${r.kind} via=${r.via} holder="${r.label}" previous="${r.previousLabel}" `
    + `previousHolderId=${r.previousHolderId} silence=${sec(r.silenceMs)} expiredFor=${sec(r.expiredMs)}${decided}`;
}

export function takeoverMetricAttributes(r: TakeoverRecord): Attributes {
  return { [TAKEOVER_KIND]: r.kind, [TAKEOVER_VIA]: r.via };
}

let instruments: { count: Counter; silence: Histogram } | null = null;
let instrumentsMeter: Meter | null = null;

/**
 * Built on first use, after initOtel has registered (or not) the providers:
 * the lease starts before initOtel runs (index.ts).
 */
function takeoverInstruments() {
  const meter = deltaMeter(SCOPE);
  if (instruments && instrumentsMeter === meter) return instruments;
  instrumentsMeter = meter;
  instruments = {
    count: meter.createCounter(TAKEOVER_COUNTER, {
      description: 'Times this process took the orchestrator lease from another holder, by whether that holder drained (planned) or vanished (unplanned)',
    }),
    silence: meter.createHistogram(TAKEOVER_SILENCE_HISTOGRAM, {
      unit: 's',
      description: 'How long the previous lease holder had been silent when this process took the lease; minus ORCHESTRATOR_LEASE_STALE_MS, how long the lease had been expired',
    }),
  };
  return instruments;
}

/** Test-only. */
export function resetTakeoverInstrumentsForTests(): void { instruments = null; instrumentsMeter = null; }

/** Measure one takeover. Never throws. */
export function recordTakeoverMetric(r: TakeoverRecord): void {
  try {
    const attrs = takeoverMetricAttributes(r);
    const i = takeoverInstruments();
    i.count.add(1, attrs);
    i.silence.record(r.silenceMs / 1000, attrs);
  } catch { /* metrics are best effort */ }
}
