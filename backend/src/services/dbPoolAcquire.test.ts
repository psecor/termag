import { beforeAll, describe, expect, it } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { AggregationTemporality, MeterProvider, MetricReader, type DataPoint } from '@opentelemetry/sdk-metrics';
import {
  ACQUIRE_HISTOGRAM, DEFAULT_SLOW_ACQUIRE_MS, POOL_WAIT_ATTR, recordPoolAcquire,
  registerPoolAcquireMetrics, resetPoolAcquireMetricsForTests, slowAcquireMs,
} from './dbPoolAcquire';

class TestReader extends MetricReader {
  constructor() { super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE }); }
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

const reader = new TestReader();

beforeAll(() => {
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  resetPoolAcquireMetricsForTests();
  registerPoolAcquireMetrics();
  registerPoolAcquireMetrics(); // a second call registers nothing more
});

/** The histogram's data points as the reader collects them (count and sum). */
async function acquisitions(): Promise<{ count: number; sum: number }[]> {
  const { resourceMetrics } = await reader.collect();
  const metric = resourceMetrics.scopeMetrics.flatMap(s => s.metrics).find(m => m.descriptor.name === ACQUIRE_HISTOGRAM);
  if (!metric) return [];
  return (metric.dataPoints as DataPoint<{ count: number; sum?: number }>[]).map(p => ({ count: p.value.count, sum: p.value.sum ?? 0 }));
}

/** A span that records attributes, as a recording span does. */
function fakeSpan(traceId = 'a'.repeat(32)) {
  const attributes: Record<string, unknown> = {};
  const span = {
    isRecording: () => true,
    setAttribute: (k: string, v: unknown) => { attributes[k] = v; },
    spanContext: () => ({ traceId, spanId: 'b'.repeat(16), traceFlags: 1 }),
  };
  return { span: span as unknown as Parameters<typeof recordPoolAcquire>[1], attributes };
}

describe('slowAcquireMs', () => {
  it('defaults to 250 ms', () => {
    expect(slowAcquireMs({})).toBe(DEFAULT_SLOW_ACQUIRE_MS);
    expect(slowAcquireMs({ PG_POOL_ACQUIRE_SLOW_MS: 'not a number' })).toBe(DEFAULT_SLOW_ACQUIRE_MS);
  });
  it('takes the environment when it is a number', () => {
    expect(slowAcquireMs({ PG_POOL_ACQUIRE_SLOW_MS: '0' })).toBe(0);
    expect(slowAcquireMs({ PG_POOL_ACQUIRE_SLOW_MS: '1200' })).toBe(1200);
  });
});

describe('recordPoolAcquire', () => {
  it('puts every acquisition on the histogram, fast or slow', async () => {
    const before = (await acquisitions())[0] ?? { count: 0, sum: 0 };
    recordPoolAcquire(0.4, undefined, () => {});
    recordPoolAcquire(812.34, undefined, () => {});
    const points = await acquisitions();
    expect(points).toHaveLength(1);
    expect(points[0]!.count - before.count).toBe(2);
    expect(points[0]!.sum - before.sum).toBeCloseTo(812.7, 5);
  });

  it('puts the wait on the caller\'s span and logs a slow one with its trace id', () => {
    const { span, attributes } = fakeSpan();
    const lines: string[] = [];
    recordPoolAcquire(1500.6, span, l => lines.push(l));
    expect(attributes[POOL_WAIT_ATTR]).toBe(1500.6);
    expect(lines).toEqual([`[DB] pool acquire waited 1501 ms (trace ${'a'.repeat(32)})`]);
  });

  it('keeps the span\'s largest wait when a later acquisition is faster', () => {
    const { span, attributes } = fakeSpan();
    recordPoolAcquire(900, span, () => {});
    recordPoolAcquire(4, span, () => {});
    expect(attributes[POOL_WAIT_ATTR]).toBe(900);
    recordPoolAcquire(1200, span, () => {});
    expect(attributes[POOL_WAIT_ATTR]).toBe(1200);
  });

  it('logs no line for a fast acquisition but still records the attribute', () => {
    const { span, attributes } = fakeSpan();
    const lines: string[] = [];
    recordPoolAcquire(3, span, l => lines.push(l));
    expect(attributes[POOL_WAIT_ATTR]).toBe(3);
    expect(lines).toEqual([]);
  });

  it('leaves a non-recording span alone', () => {
    const { span } = fakeSpan();
    (span as unknown as { isRecording: () => boolean }).isRecording = () => false;
    expect(() => recordPoolAcquire(1501, span, () => {})).not.toThrow();
  });
});
