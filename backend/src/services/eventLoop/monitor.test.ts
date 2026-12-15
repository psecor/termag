import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality, InMemoryMetricExporter, InstrumentType, MeterProvider, MetricReader, type DataPoint, type Histogram, type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { IntervalHistogram } from 'perf_hooks';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDeltaMeterProvider, deltaMetricExporter, setDeltaMeterProviderForTests } from '../otel';
import { InflightRegistry } from './inflight';
import {
  emitStall, registerEventLoopGauges, resetEventLoopGaugesForTests, resetStallInstrumentsForTests, stallLogLine,
  stallRecord, stallThresholdFromEnv, startEventLoopMonitor, startStallDetector, STALL_CHECK_INTERVAL_MS,
} from './monitor';

class TestReader extends MetricReader {
  constructor() { super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE }); }
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

const reader = new TestReader();
// The stall instruments' provider as production builds it (services/otel.ts), exporting to the SDK's in-memory exporter.
const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
const deltaProvider = createDeltaMeterProvider(resourceFromAttributes({ 'service.name': 'test' }), exporter, 3_600_000);
beforeAll(() => {
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  setDeltaMeterProviderForTests(deltaProvider);
  resetStallInstrumentsForTests();
  resetEventLoopGaugesForTests();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function points(name: string) {
  const { resourceMetrics } = await reader.collect();
  return resourceMetrics.scopeMetrics.flatMap(s => s.metrics).filter(m => m.descriptor.name === name).flatMap(m => m.dataPoints);
}

/** Export the delta provider once and return what that export sent of `name`. */
async function exported(name: string) {
  exporter.reset();
  await deltaProvider.forceFlush();
  const sent: ResourceMetrics[] = exporter.getMetrics();
  return sent.flatMap(r => r.scopeMetrics).flatMap(s => s.metrics).filter(m => m.descriptor.name === name);
}

describe('stallThresholdFromEnv', () => {
  it('defaults to 1 s, takes whole ms >= 100, and 0/off disables', () => {
    expect(stallThresholdFromEnv({})).toBe(1000);
    expect(stallThresholdFromEnv({ TERMAG_EVENTLOOP_STALL_MS: '2500' })).toBe(2500);
    expect(stallThresholdFromEnv({ TERMAG_EVENTLOOP_STALL_MS: 'off' })).toBe(0);
    expect(stallThresholdFromEnv({ TERMAG_EVENTLOOP_STALL_MS: '0' })).toBe(0);
    expect(stallThresholdFromEnv({ TERMAG_EVENTLOOP_STALL_MS: '50' })).toBe(1000);
    expect(stallThresholdFromEnv({ TERMAG_EVENTLOOP_STALL_MS: 'soon' })).toBe(1000);
  });
});

describe('startStallDetector', () => {
  it('reports a tick late by at least the threshold, once, with the blocked window', () => {
    vi.useFakeTimers();
    let clock = 0;
    const onStall = vi.fn();
    const stop = startStallDetector({ thresholdMs: 1000, now: () => clock, onStall });
    for (let i = 0; i < 8; i++) { clock += STALL_CHECK_INTERVAL_MS; vi.advanceTimersByTime(STALL_CHECK_INTERVAL_MS); }
    expect(onStall).not.toHaveBeenCalled();
    // The loop is blocked 3 s: the clock moves, no timer fires, then the due tick runs late.
    const before = clock;
    clock += 3000 + STALL_CHECK_INTERVAL_MS;
    vi.advanceTimersByTime(STALL_CHECK_INTERVAL_MS);
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(onStall).toHaveBeenCalledWith(3000, before);
    clock += STALL_CHECK_INTERVAL_MS;
    vi.advanceTimersByTime(STALL_CHECK_INTERVAL_MS);
    expect(onStall).toHaveBeenCalledTimes(1);
    stop();
  });

  it('ignores lateness under the threshold and survives a throwing handler', () => {
    vi.useFakeTimers();
    let clock = 0;
    const onStall = vi.fn(() => { throw new Error('boom'); });
    const stop = startStallDetector({ thresholdMs: 1000, now: () => clock, onStall });
    clock += 900 + STALL_CHECK_INTERVAL_MS;
    vi.advanceTimersByTime(STALL_CHECK_INTERVAL_MS);
    expect(onStall).not.toHaveBeenCalled();
    clock += 1500 + STALL_CHECK_INTERVAL_MS;
    expect(() => vi.advanceTimersByTime(STALL_CHECK_INTERVAL_MS)).not.toThrow();
    expect(onStall).toHaveBeenCalledTimes(1);
    stop();
  });

  it('is off with a threshold of 0', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const spy = vi.spyOn(globalThis, 'setInterval');
    startEventLoopMonitor({ registry: null, role: () => 'serving', thresholdMs: 0 })();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('the stall record', () => {
  it('logs the detail and records the stall histogram in seconds by the oldest route and role', async () => {
    let t = 0;
    const reg = new InflightRegistry(() => t);
    const slow = { method: 'GET', url: '/x', headers: {}, baseUrl: '', route: { path: '/termag/api/projects/:id/chat' } };
    const res = { once: () => {} };
    reg.track(slow as never, res as never);
    t = 500;
    reg.track({ method: 'GET', url: '/termag/api/me', headers: {} } as never, res as never);
    t = 4000;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = stallRecord(3200, 700, reg, () => 'serving');
    expect(r.inflight.routes[0].route).toBe('/termag/api/projects/:id/chat');
    expect(r.heapUsedMb).toBeGreaterThan(0);
    emitStall(r);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = warn.mock.calls[0][0] as string;
    expect(line).toMatch(/^\[EVENTLOOP\] stall blocked=3200ms role=serving uptime=\d+s heapUsed=\d+MB/);
    expect(line).toContain('inflight=2');
    expect(line).toContain('GET /termag/api/projects/:id/chat x1 (1 open) 4000ms');

    exporter.reset();
    await deltaProvider.forceFlush();
    const sent = exporter.getMetrics().flatMap(r => r.scopeMetrics).flatMap(sm => sm.metrics);
    const hist = sent.find(m => m.descriptor.name === 'termag.nodejs.eventloop.stall')!;
    expect(hist.aggregationTemporality).toBe(AggregationTemporality.DELTA);
    const [hp] = hist.dataPoints as DataPoint<Histogram>[];
    expect(hp.attributes).toEqual({ 'http.route': '/termag/api/projects/:id/chat', 'termag.process.role': 'serving' });
    expect(hp.value.count).toBe(1);
    expect(hp.value.sum).toBeCloseTo(3.2);
    const count = sent.find(m => m.descriptor.name === 'termag.nodejs.eventloop.stalls')!;
    expect(count.aggregationTemporality).toBe(AggregationTemporality.DELTA);
    expect((count.dataPoints as DataPoint<number>[])[0].value).toBe(1);
    // Nothing went to the cumulative global provider.
    expect(await points('termag.nodejs.eventloop.stalls')).toEqual([]);
  });

  it('counts a single stall on a new series as 1, and sends nothing for it once idle', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await exported('termag.nodejs.eventloop.stalls'); // drain earlier tests' points
    const reg = new InflightRegistry(() => 0);
    const req = { method: 'POST', url: '/x', headers: {}, baseUrl: '/api/cli/v1/spaces', route: { path: '/:space/files/uploaded' } };
    reg.track(req as never, { once: () => {} } as never);
    emitStall(stallRecord(13_483, 0, reg, () => 'serving'));

    const [counter] = await exported('termag.nodejs.eventloop.stalls');
    expect(counter.dataPoints).toHaveLength(1);
    expect(counter.dataPoints[0].attributes['http.route']).toBe('/api/cli/v1/spaces/:space/files/uploaded');
    expect(counter.dataPoints[0].value).toBe(1);

    // The next export: no new stall, so no point at all (no Min=Max=13.483 s re-sent every minute).
    expect(await exported('termag.nodejs.eventloop.stall')).toEqual([]);
    expect(await exported('termag.nodejs.eventloop.stalls')).toEqual([]);

    // A second stall on the same series counts 1 again, not 2.
    emitStall(stallRecord(1_100, 0, reg, () => 'serving'));
    const [hist] = await exported('termag.nodejs.eventloop.stall');
    const p = hist.dataPoints[0] as DataPoint<Histogram>;
    expect(p.value.count).toBe(1);
    expect(p.value.min).toBeCloseTo(1.1);
    expect(p.value.max).toBeCloseTo(1.1);
  });

  it('exports delta from the production exporter, for counters and histograms', () => {
    const otlp = deltaMetricExporter('http://127.0.0.1:4318');
    expect(otlp.selectAggregationTemporality(InstrumentType.COUNTER)).toBe(AggregationTemporality.DELTA);
    expect(otlp.selectAggregationTemporality(InstrumentType.HISTOGRAM)).toBe(AggregationTemporality.DELTA);
  });

  it('says `none` with nothing in flight', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    emitStall(stallRecord(1500, 0, null, () => 'draining'));
    const [hist] = await exported('termag.nodejs.eventloop.stall');
    expect(hist.dataPoints.map(p => p.attributes)).toContainEqual({ 'http.route': 'none', 'termag.process.role': 'draining' });
    expect(stallLogLine(stallRecord(1500, 0, null, () => 'draining'))).toContain('routes=[]');
  });
});

describe('registerEventLoopGauges', () => {
  it('reports p50, p99, max in ms and utilization per collection, resetting the histogram', async () => {
    const h = {
      count: 10, max: 1_500_000_000, enable: vi.fn(), reset: vi.fn(),
      percentile: (p: number) => (p === 50 ? 21_000_000 : 900_000_000),
    } as unknown as IntervalHistogram;
    const utilization = vi.fn((a?: unknown) => (a ? { utilization: 0.42, idle: 0, active: 0 } : { utilization: 0, idle: 0, active: 0 }));
    expect(registerEventLoopGauges(() => 'serving', { histogram: h, utilization })).toBe(true);
    expect(h.enable).toHaveBeenCalled();
    const { resourceMetrics } = await reader.collect();
    const byName = Object.fromEntries(resourceMetrics.scopeMetrics.flatMap(s => s.metrics)
      .map(m => [m.descriptor.name, (m.dataPoints as DataPoint<number>[]).map(p => [p.value, p.attributes])]));
    const attrs = { 'termag.process.role': 'serving' };
    expect(byName['termag.nodejs.eventloop.delay.p50']).toEqual([[21, attrs]]);
    expect(byName['termag.nodejs.eventloop.delay.p99']).toEqual([[900, attrs]]);
    expect(byName['termag.nodejs.eventloop.delay.max']).toEqual([[1500, attrs]]);
    expect(byName['termag.nodejs.eventloop.utilization']).toEqual([[0.42, attrs]]);
    expect(h.reset).toHaveBeenCalledTimes(1);
  });
});
