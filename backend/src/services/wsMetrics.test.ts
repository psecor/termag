import { createServer, type IncomingMessage, type Server } from 'http';
import type { AddressInfo } from 'net';
import { metrics } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AggregationTemporality, InMemoryMetricExporter, MeterProvider, MetricReader,
  type DataPoint, type Histogram, type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createDeltaMeterProvider, deltaMetricExporter, orchestratorResource, setDeltaMeterProviderForTests } from './otel';
import {
  closeCodeLabel, recordWebSocketRefusal, resetWsMetricsForTests, trackWebSocket, wsKindForPath,
  WS_CLOSES, WS_DURATION, WS_OPEN, WS_OPENS, WS_REFUSALS,
} from './wsMetrics';

// The delta provider as production builds it (services/otel.ts), exporting to the SDK's in-memory exporter.
const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
const provider = createDeltaMeterProvider(resourceFromAttributes({ 'service.name': 'test' }), exporter, 3_600_000);

// The global (cumulative) provider, for the open-sockets gauge.
class TestReader extends MetricReader {
  constructor() { super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE }); }
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}
const reader = new TestReader();

beforeAll(() => {
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  setDeltaMeterProviderForTests(provider);
});
afterAll(() => { setDeltaMeterProviderForTests(null); resetWsMetricsForTests(); });
beforeEach(() => { resetWsMetricsForTests(); });

async function exported(name: string) {
  exporter.reset();
  await provider.forceFlush();
  const sent: ResourceMetrics[] = exporter.getMetrics();
  return sent.flatMap(r => r.scopeMetrics).flatMap(s => s.metrics).filter(m => m.descriptor.name === name);
}

async function gauge(): Promise<{ attrs: Record<string, unknown>; value: number }[]> {
  const { resourceMetrics } = await reader.collect();
  const m = resourceMetrics.scopeMetrics.flatMap(s => s.metrics).find(x => x.descriptor.name === WS_OPEN);
  return ((m?.dataPoints ?? []) as DataPoint<number>[]).map(p => ({ attrs: p.attributes, value: p.value }));
}

/** A stand-in for a ws socket: only `once('close')`. */
function fakeSocket() {
  let listener: ((code: number) => void) | null = null;
  return { once: (_e: 'close', l: (code: number) => void) => { listener = l; }, close: (code: number) => listener?.(code) };
}

describe('wsKindForPath', () => {
  it('names the connection handler\'s paths, and nothing from the path beyond its kind', () => {
    expect(wsKindForPath('/termag/ws/terminal', '/termag', null)).toEqual({ kind: 'terminal', client: 'web' });
    expect(wsKindForPath('/termag/ws/status', '/termag', null)).toEqual({ kind: 'status', client: 'web' });
    expect(wsKindForPath('/termag/ws/browser', '/termag', null)).toEqual({ kind: 'browser', client: 'web' });
    expect(wsKindForPath('/termag/ws/agent', '/termag', null)).toEqual({ kind: 'agent', client: 'box' });
    expect(wsKindForPath('/termag/api/cli/v1/ws/status', '/termag', 'status')).toEqual({ kind: 'status', client: 'cli' });
    expect(wsKindForPath('/termag/ws/cmabc123secret', '/termag', null)).toEqual({ kind: 'unknown', client: 'web' });
  });

  it('names an agent socket from this host\'s loopback a host agent, and only an agent socket', () => {
    expect(wsKindForPath('/termag/ws/agent', '/termag', null, true)).toEqual({ kind: 'agent', client: 'host' });
    expect(wsKindForPath('/termag/ws/agent', '/termag', null, false)).toEqual({ kind: 'agent', client: 'box' });
    // A browser on the host is still a browser.
    expect(wsKindForPath('/termag/ws/status', '/termag', null, true)).toEqual({ kind: 'status', client: 'web' });
    expect(wsKindForPath('/termag/api/cli/v1/ws/status', '/termag', 'status', true)).toEqual({ kind: 'status', client: 'cli' });
  });
});

describe('closeCodeLabel', () => {
  it('keeps the standard and application codes and folds the rest', () => {
    expect(closeCodeLabel(1000)).toBe('1000');
    expect(closeCodeLabel(1006)).toBe('1006');
    expect(closeCodeLabel(4409)).toBe('4409');
    expect(closeCodeLabel(3000)).toBe('other');
    expect(closeCodeLabel(70000)).toBe('other');
    expect(closeCodeLabel(undefined)).toBe('other');
  });
});

describe('trackWebSocket', () => {
  it('counts the open and the close once each, as delta, with the close code and the life in seconds', async () => {
    let t = 1_000;
    const ws = fakeSocket();
    trackWebSocket(ws, 'agent', 'box', () => t);
    expect(await gauge()).toEqual([{ attrs: { 'termag.ws.kind': 'agent', 'termag.ws.client': 'box' }, value: 1 }]);
    t = 91_000;
    ws.close(1012);

    const byName = Object.fromEntries((await exportedAll([WS_OPENS, WS_CLOSES, WS_DURATION])).map(m => [m.descriptor.name, m]));
    expect(byName[WS_OPENS].aggregationTemporality).toBe(AggregationTemporality.DELTA);
    expect((byName[WS_OPENS].dataPoints as DataPoint<number>[]).map(p => [p.attributes, p.value]))
      .toEqual([[{ 'termag.ws.kind': 'agent', 'termag.ws.client': 'box' }, 1]]);
    expect((byName[WS_CLOSES].dataPoints as DataPoint<number>[]).map(p => [p.attributes, p.value]))
      .toEqual([[{ 'termag.ws.kind': 'agent', 'termag.ws.client': 'box', 'termag.ws.close_code': '1012' }, 1]]);
    const [life] = byName[WS_DURATION].dataPoints as DataPoint<Histogram>[];
    expect(byName[WS_DURATION].descriptor.unit).toBe('s');
    expect(life.value.count).toBe(1);
    expect(life.value.sum).toBe(90);
    expect(await gauge()).toEqual([{ attrs: { 'termag.ws.kind': 'agent', 'termag.ws.client': 'box' }, value: 0 }]);
    // Nothing new: a delta export sends no point.
    expect(await exported(WS_OPENS)).toEqual([]);
  });

  it('counts refusals by reason and kind only', async () => {
    recordWebSocketRefusal('origin', 'terminal');
    recordWebSocketRefusal('non_canonical');
    const [refusals] = await exported(WS_REFUSALS);
    expect((refusals.dataPoints as DataPoint<number>[]).map(p => p.attributes)).toEqual(expect.arrayContaining([
      { 'termag.ws.kind': 'terminal', 'termag.ws.reason': 'origin' },
      { 'termag.ws.kind': 'unknown', 'termag.ws.reason': 'non_canonical' },
    ]));
  });

  it('counts a draining refusal with its client, and the earlier refusals without one', async () => {
    recordWebSocketRefusal('draining', 'agent', 'box');
    recordWebSocketRefusal('draining', 'status', 'web');
    recordWebSocketRefusal('origin', 'terminal');
    // One flush, and the whole delta export with it: asserting `WS_OPENS` and
    // `WS_CLOSES` in later, separate flushes would prove nothing, since the
    // first flush already emptied their deltas.
    const sent = await exportedAll([WS_REFUSALS, WS_OPENS, WS_CLOSES, WS_DURATION]);
    // A refusal is not an open, a close or a duration, so only it was exported.
    expect(sent.map(m => m.descriptor.name)).toEqual([WS_REFUSALS]);
    const attrs = (sent[0].dataPoints as DataPoint<number>[]).map(p => p.attributes);
    // Exactly these three: no extra series rode along.
    expect(attrs).toHaveLength(3);
    expect(attrs).toEqual(expect.arrayContaining([
      { 'termag.ws.kind': 'agent', 'termag.ws.client': 'box', 'termag.ws.reason': 'draining' },
      { 'termag.ws.kind': 'status', 'termag.ws.client': 'web', 'termag.ws.reason': 'draining' },
      { 'termag.ws.kind': 'terminal', 'termag.ws.reason': 'origin' },
    ]));
  });

  it('keeps host agents and box agents in separate series of the same metrics, both kind=agent', async () => {
    trackWebSocket(fakeSocket(), 'agent', 'box');
    trackWebSocket(fakeSocket(), 'agent', 'box');
    trackWebSocket(fakeSocket(), 'agent', 'host');
    expect(await gauge()).toEqual(expect.arrayContaining([
      { attrs: { 'termag.ws.kind': 'agent', 'termag.ws.client': 'box' }, value: 2 },
      { attrs: { 'termag.ws.kind': 'agent', 'termag.ws.client': 'host' }, value: 1 },
    ]));
  });

  it('never throws, whatever the socket does', () => {
    expect(() => trackWebSocket({ once: () => { throw new Error('boom'); } }, 'status', 'web')).not.toThrow();
  });

  it('sees a real ws server socket closed by the handler, as index.ts wires it', async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws, req: IncomingMessage) => {
      const k = wsKindForPath(new URL(req.url ?? '', 'http://localhost').pathname, '/termag', null);
      trackWebSocket(ws, k.kind, k.client);
      ws.close(1008, 'login required');
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const code = await new Promise<number>((resolve) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/termag/ws/terminal?session=alice-secret-project`);
      client.on('close', c => resolve(c));
    });
    expect(code).toBe(1008);
    // The server's close event can trail the client's by a tick.
    await new Promise(r => setTimeout(r, 50));
    const [closes] = await exported(WS_CLOSES);
    expect((closes.dataPoints as DataPoint<number>[]).map(p => p.attributes))
      .toEqual([{ 'termag.ws.kind': 'terminal', 'termag.ws.client': 'web', 'termag.ws.close_code': '1008' }]);
    wss.close();
    await new Promise(r => server.close(r));
  });
});

async function exportedAll(names: string[]) {
  exporter.reset();
  await provider.forceFlush();
  return exporter.getMetrics().flatMap(r => r.scopeMetrics).flatMap(s => s.metrics).filter(m => names.includes(m.descriptor.name));
}

describe('export over OTLP/HTTP', () => {
  let collector: Server;
  const bodies: { url: string; json: any }[] = [];

  beforeAll(async () => {
    // A local stand-in for the host collector's otlp receiver (127.0.0.1:4318 in production).
    collector = createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        bodies.push({ url: req.url ?? '', json: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>(r => collector.listen(0, '127.0.0.1', r));
  });
  afterAll(async () => { await new Promise(r => collector.close(r)); });

  it('reaches /v1/metrics on the orchestrator resource, as delta, with only enum attributes', async () => {
    const { port } = collector.address() as AddressInfo;
    const resource = orchestratorResource({ NODE_ENV: 'production' } as NodeJS.ProcessEnv, Promise.resolve('a'.repeat(40)));
    const otlp = createDeltaMeterProvider(resource, deltaMetricExporter(`http://127.0.0.1:${port}`), 3_600_000);
    setDeltaMeterProviderForTests(otlp);
    resetWsMetricsForTests();
    try {
      const ws = fakeSocket();
      trackWebSocket(ws, 'status', 'cli');
      ws.close(1001);
      await otlp.forceFlush();
    } finally {
      setDeltaMeterProviderForTests(provider);
      resetWsMetricsForTests();
    }
    expect(bodies.map(b => b.url)).toEqual(['/v1/metrics']);
    const [rm] = bodies[0].json.resourceMetrics;
    const res = Object.fromEntries(rm.resource.attributes.map((a: any) => [a.key, a.value.stringValue]));
    expect(res['service.name']).toBe('termag-orchestrator');
    expect(res['service.version']).toBe('a'.repeat(40));
    expect(res['deployment.environment']).toBe('production');
    const sent = rm.scopeMetrics.flatMap((s: any) => s.metrics);
    expect(sent.map((m: any) => m.name).sort()).toEqual([WS_CLOSES, WS_DURATION, WS_OPENS].sort());
    const closes = sent.find((m: any) => m.name === WS_CLOSES);
    expect(closes.sum.aggregationTemporality).toBe(1); // AGGREGATION_TEMPORALITY_DELTA
    const keys = new Set(sent.flatMap((m: any) => (m.sum ?? m.histogram).dataPoints.flatMap((p: any) => p.attributes.map((a: any) => a.key))));
    expect([...keys].sort()).toEqual(['termag.ws.client', 'termag.ws.close_code', 'termag.ws.kind']);
  });
});
