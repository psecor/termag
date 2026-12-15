import { AggregationTemporality, InMemoryMetricExporter, type DataPoint, type Histogram, type ResourceMetrics } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDeltaMeterProvider, setDeltaMeterProviderForTests } from './otel';
import {
  recordTakeoverMetric, resetTakeoverInstrumentsForTests, takeoverLogLine, TAKEOVER_COUNTER, TAKEOVER_SILENCE_HISTOGRAM, type TakeoverRecord,
} from './orchestratorTakeover';

// The delta provider as production builds it (services/otel.ts), exporting to the SDK's in-memory exporter.
const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
const provider = createDeltaMeterProvider(resourceFromAttributes({ 'service.name': 'test' }), exporter, 3_600_000);
beforeAll(() => { setDeltaMeterProviderForTests(provider); resetTakeoverInstrumentsForTests(); });
afterAll(() => { setDeltaMeterProviderForTests(null); resetTakeoverInstrumentsForTests(); });

async function exported(name: string) {
  exporter.reset();
  await provider.forceFlush();
  const sent: ResourceMetrics[] = exporter.getMetrics();
  return sent.flatMap(r => r.scopeMetrics).flatMap(s => s.metrics).filter(m => m.descriptor.name === name);
}

const unplanned: TakeoverRecord = {
  kind: 'unplanned', via: 'start', label: 'ip-10-0-0-2 pid 7', previousHolderId: 'b1d0', previousLabel: 'ip-10-0-0-1 pid 9',
  silenceMs: 55_000, expiredMs: 25_000,
};
const planned: TakeoverRecord = {
  kind: 'planned', via: 'start', label: 'ip-10-0-0-3 pid 7', previousHolderId: 'c2e1', previousLabel: 'ip-10-0-0-2 pid 7',
  silenceMs: 1_200, expiredMs: 0, decidedAfterMs: 4_800,
};

describe('takeoverLogLine', () => {
  it('names the kind first, and keeps instance and holder ids in the log', () => {
    expect(takeoverLogLine(unplanned)).toBe('took over after unplanned loss of the previous holder kind=unplanned via=start '
      + 'holder="ip-10-0-0-2 pid 7" previous="ip-10-0-0-1 pid 9" previousHolderId=b1d0 silence=55.0s expiredFor=25.0s');
    expect(takeoverLogLine(planned)).toBe('took over after a planned handover kind=planned via=start '
      + 'holder="ip-10-0-0-3 pid 7" previous="ip-10-0-0-2 pid 7" previousHolderId=c2e1 silence=1.2s expiredFor=0.0s decidedAfter=4.8s');
  });
});

describe('recordTakeoverMetric', () => {
  it('counts each takeover once, as delta, by kind and via only', async () => {
    recordTakeoverMetric(unplanned);
    recordTakeoverMetric(planned);
    const [counter] = await exported(TAKEOVER_COUNTER);
    expect(counter.aggregationTemporality).toBe(AggregationTemporality.DELTA);
    const points = (counter.dataPoints as DataPoint<number>[]).map(p => ({ attrs: p.attributes, value: p.value }));
    expect(points).toEqual(expect.arrayContaining([
      { attrs: { 'termag.takeover.kind': 'unplanned', 'termag.takeover.via': 'start' }, value: 1 },
      { attrs: { 'termag.takeover.kind': 'planned', 'termag.takeover.via': 'start' }, value: 1 },
    ]));
    expect(points).toHaveLength(2);
    // Nothing new: a delta export sends no point.
    expect(await exported(TAKEOVER_COUNTER)).toEqual([]);
  });

  it('records the previous holder\'s silence in seconds', async () => {
    recordTakeoverMetric(unplanned);
    const [hist] = await exported(TAKEOVER_SILENCE_HISTOGRAM);
    const [point] = hist.dataPoints as DataPoint<Histogram>[];
    expect(hist.descriptor.unit).toBe('s');
    expect(point.attributes).toEqual({ 'termag.takeover.kind': 'unplanned', 'termag.takeover.via': 'start' });
    expect(point.value.count).toBe(1);
    expect(point.value.sum).toBe(55);
  });
});
