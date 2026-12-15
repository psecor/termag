import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { logs } from '@opentelemetry/api-logs';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AlwaysOnSampler, BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { recordProductEvent } from './productEvents';
import { EVENT_ID, parseSpanSelection, productEventSpansOn, setProductEventSpansFlag, setProductEventSpansForTests } from './productEventSpans';
import { TraceBufferProcessor } from './tracing/buffer';
import { KillSwitchSampler } from './tracing/sampler';
import { DEFAULT_SAMPLING } from './tracing/state';

const logExporter = new InMemoryLogRecordExporter();
const spanExporter = new InMemorySpanExporter();

beforeAll(() => {
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: logExporter })] }));
});
beforeEach(() => { context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable()); });
beforeEach(() => { logExporter.reset(); spanExporter.reset(); });
afterEach(() => { setProductEventSpansForTests(null); trace.disable(); context.disable(); });

let processor: SpanProcessor;
const on = (value: unknown, p: SpanProcessor = new SimpleSpanProcessor(spanExporter)) => { processor = p; setProductEventSpansForTests(value, p); };
/** The resource's attributes can settle late, and SimpleSpanProcessor exports after them. */
const flush = () => processor.forceFlush();
const records = () => logExporter.getFinishedLogRecords();
const spans = () => spanExporter.getFinishedSpans();

describe('parseSpanSelection', () => {
  it('selects the named events, every event for *, and none for anything else', () => {
    expect(parseSpanSelection({ events: ['github.push', 'ask.sent'] })).toEqual({ all: false, names: new Set(['github.push', 'ask.sent']) });
    expect(parseSpanSelection({ events: ['ask.sent', '*'] })).toEqual({ all: true });
    for (const v of [null, undefined, true, 'github.push', ['github.push'], {}, { events: 'github.push' }, { events: [] }, { events: [1, '', null] }]) {
      expect(parseSpanSelection(v), JSON.stringify(v)).toEqual({ all: false, names: new Set() });
    }
  });
});

describe('recordProductEvent with product-event-spans', () => {
  it('off (the fallback): no span, and the log record is what it was, with no event.id', async () => {
    on(null);
    recordProductEvent('github.push', { user: 'u1', box: 'b1' }, { repo: 'o/r' });
    await flush();
    expect(spans()).toHaveLength(0);
    expect(records()).toHaveLength(1);
    expect(records()[0].attributes).toEqual({ 'event.name': 'github.push', 'termag.user.id': 'u1', 'termag.box.id': 'b1', 'termag.repo': 'o/r' });
  });

  it('a named event: one span and one log record, the same attributes and event.id', async () => {
    on({ events: ['github.push'] });
    recordProductEvent('github.push', { user: 'u1', box: 'b1' }, { repo: 'o/r', branch: null });
    await flush();
    const [span] = spans();
    const [rec] = records();
    expect(spans()).toHaveLength(1);
    expect(records()).toHaveLength(1);
    expect(span.name).toBe('github.push');
    expect(span.instrumentationScope.name).toBe('termag.product');
    expect(span.attributes).toEqual(rec.attributes);
    expect(span.attributes).toMatchObject({ 'event.name': 'github.push', 'termag.user.id': 'u1', 'termag.box.id': 'b1', 'termag.repo': 'o/r' });
    expect(span.attributes[EVENT_ID]).toMatch(/^[0-9a-f-]{36}$/);
    expect(span.parentSpanContext).toBeUndefined();
    expect(span.duration).toEqual([0, 0]);
  });

  it('only the named events: the rest are log records alone', async () => {
    on({ events: ['ask.sent'] });
    recordProductEvent('cli.command', { user: 'u1' }, { command: 'ls' });
    recordProductEvent('ask.sent', { user: 'u1' }, { thread: 't1' });
    await flush();
    expect(spans().map(s => s.name)).toEqual(['ask.sent']);
    expect(records().map(r => r.attributes[EVENT_ID] === undefined)).toEqual([true, false]);
  });

  it('exactly once: every event is one span and one record, joined one to one by event.id', async () => {
    on({ events: ['*'] });
    const n = 5000;
    for (let i = 0; i < n; i++) recordProductEvent(i % 3 ? 'cli.command' : 'box.resumed', { user: `u${i % 7}`, box: `b${i % 5}` }, { i });
    await flush();
    const spanIds = spans().map(s => s.attributes[EVENT_ID]);
    const recIds = records().map(r => r.attributes[EVENT_ID]);
    expect(new Set(spanIds).size).toBe(n);
    expect(spanIds).toEqual(recIds);
    // The dimensions the analytics source groups by come through on every span.
    const byUser = new Map<string, number>();
    for (const s of spans()) byUser.set(String(s.attributes['termag.user.id']), (byUser.get(String(s.attributes['termag.user.id'])) ?? 0) + 1);
    expect([...byUser.values()].reduce((a, b) => a + b, 0)).toBe(n);
    expect(byUser.size).toBe(7);
  });

  it('is not sampled by the request tracer: kill switch off and a 0 rate still export every event', async () => {
    // The orchestrator's tracer as production runs it with tracing off: nothing recorded, nothing kept.
    const requestSpans = new InMemorySpanExporter();
    const global = new BasicTracerProvider({
      sampler: new KillSwitchSampler(() => false),
      spanProcessors: [new TraceBufferProcessor({ config: () => DEFAULT_SAMPLING, next: new SimpleSpanProcessor(requestSpans) })],
    });
    trace.setGlobalTracerProvider(global);
    on({ events: ['*'] });
    const request = global.getTracer('t').startSpan('POST /api/x');
    context.with(trace.setSpan(context.active(), request), () => {
      recordProductEvent('box.parked', { user: 'u1', box: 'b1' }, { cause: 'idle' });
    });
    request.end();
    await flush();
    expect(requestSpans.getFinishedSpans()).toHaveLength(0);
    expect(spans()).toHaveLength(1);
    expect(spans()[0].links).toEqual([]);
  });

  it('inside a kept request: its own trace, linked to the request span', async () => {
    const global = new BasicTracerProvider({ sampler: new AlwaysOnSampler() });
    on({ events: ['ask.sent'] });
    const request = global.getTracer('t').startSpan('POST /api/asks');
    context.with(trace.setSpan(context.active(), request), () => {
      recordProductEvent('ask.sent', { user: 'u1' }, { thread: 't1' });
    });
    request.end();
    await flush();
    const span: ReadableSpan = spans()[0];
    expect(span.spanContext().traceId).not.toBe(request.spanContext().traceId);
    expect(span.links.map(l => l.context.spanId)).toEqual([request.spanContext().spanId]);
  });

  it('a span that fails never costs the log record', () => {
    on({ events: ['*'] }, { onStart() {}, onEnd() { throw new Error('boom'); }, forceFlush: async () => {}, shutdown: async () => {} });
    recordProductEvent('project.created', { user: 'u1' }, { repoSource: 'github' });
    expect(records()).toHaveLength(1);
  });
});

describe('setProductEventSpansFlag', () => {
  it('reads the flag now and again on each change, and keeps the last value when a read fails', async () => {
    let value: unknown = { events: ['github.push'] };
    let fail = false;
    let changed: (() => void) | null = null;
    await setProductEventSpansFlag(async () => { if (fail) throw new Error('down'); return value; }, (l) => { changed = l; });
    expect(productEventSpansOn('github.push')).toBe(true);
    value = { events: ['ask.sent'] };
    changed!();
    await new Promise(r => setTimeout(r, 0));
    expect(productEventSpansOn('github.push')).toBe(false);
    expect(productEventSpansOn('ask.sent')).toBe(true);
    fail = true;
    changed!();
    await new Promise(r => setTimeout(r, 0));
    expect(productEventSpansOn('ask.sent')).toBe(true);
  });
});
