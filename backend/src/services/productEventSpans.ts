/**
 * Product events as spans, beside their log records (
 * "Product events"), so /insights can count them from Traces once the spans
 * have enough history. Off unless `product-event-spans` names the event.
 *
 * Every count must survive, so these spans never meet the orchestrator's
 * request sampling: they come from a tracer provider of their own, not the
 * global one (services/tracing.ts), with no head sampler but AlwaysOn and no
 * TraceBufferProcessor. `server-tracing-enabled` off or a 0 rate in
 * `server-tracing-sampling` drops request spans, never these. They reuse what
 * the tracer exports through: the same endpoint (otel.ts otelSetup, resolved
 * late by DeferredTraceExporter), the same resource (service.name
 * termag-orchestrator), and ScrubbingExporter.
 *
 * One span per event, made in the same call as its log record
 * (productEvents.ts recordProductEvent): a root span of no duration named
 * the event, with the record's attributes (event.name, the user and box keys,
 * the termag.* detail) and an `event.id` that the log record carries too, so
 * the two can be joined one to one while both are written. When a request
 * span is active, the event links to it rather than joining its trace, whose
 * fate the request's sampling decides.
 *
 * Read on every event, so the flag is a module variable, set for the
 * process's service context at start and on every change, as the tracer's
 * flags are (tracing/state.ts).
 */
import { randomUUID } from 'node:crypto';
import { SpanKind, trace, TraceFlags, type Attributes, type Link, type Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { AlwaysOnSampler, BasicTracerProvider, BatchSpanProcessor, type SpanExporter, type SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { onOtelShutdown, otelResource, otelSetup } from './otel';
import { DeferredTraceExporter } from './tracing/exporter';
import { ScrubbingExporter } from './tracing/scrub';

export const PRODUCT_EVENT_SPANS_FLAG = 'product-event-spans';
export const PRODUCT_EVENT_TRACER = 'termag.product';
/** The id an event's span and log record share. */
export const EVENT_ID = 'event.id';

/**
 * Larger than the SDK's 2048: cli.command runs at about 3 a second on average and comes in bursts,
 * and the batch processor drops what does not fit. 16k spans of this size are a few MB at most.
 */
export const QUEUE_SIZE = 16_384;

/** Which events get a span: every one ('*'), the ones named, or none. */
export type SpanSelection = { all: true } | { all: false; names: ReadonlySet<string> };
export const NO_SPANS: SpanSelection = { all: false, names: new Set() };

/**
 * The flag's value: `{"events": ["github.push", "ask.sent"]}`, or `{"events": ["*"]}` for every
 * event. Anything else (null, the fallback; malformed; no names) is none, the behaviour before
 * the flag. Names are not checked against the vocabulary: a name no event has selects nothing.
 */
export function parseSpanSelection(value: unknown): SpanSelection {
  const o = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const events = Array.isArray(o.events) ? o.events.filter((e): e is string => typeof e === 'string' && e.length > 0) : [];
  if (events.includes('*')) return { all: true };
  return events.length ? { all: false, names: new Set(events) } : NO_SPANS;
}

export function selects(selection: SpanSelection, name: string): boolean {
  return selection.all || selection.names.has(name);
}

let selection: SpanSelection = NO_SPANS;
let tracer: Tracer | null = null;
let provider: BasicTracerProvider | null = null;
let processorForTests: SpanProcessor | null = null;

/** Whether `name` gets a span now. Never evaluates a flag. */
export function productEventSpansOn(name: string): boolean {
  return selects(selection, name);
}

/** Read the flag now and on each change (services/featureFlags.ts). */
export async function setProductEventSpansFlag(read: () => Promise<unknown>, onChange: (listener: () => void) => void): Promise<void> {
  const refresh = async () => {
    try {
      selection = parseSpanSelection(await read());
    } catch (err) {
      console.warn('[PRODUCT] could not read product-event-spans; keeping the last value:', (err as Error).message);
    }
  };
  onChange(() => void refresh());
  await refresh();
}

function exporter(): SpanExporter {
  return new ScrubbingExporter(new DeferredTraceExporter(
    () => otelSetup()?.config.endpoint,
    (endpoint) => new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
  ));
}

/** The provider, made on the first selected event; never registered as the global one. */
function productTracer(): Tracer {
  if (tracer) return tracer;
  provider = new BasicTracerProvider({
    resource: otelResource(),
    sampler: new AlwaysOnSampler(),
    spanProcessors: [processorForTests ?? new BatchSpanProcessor(exporter(), { maxQueueSize: QUEUE_SIZE, maxExportBatchSize: 512 })],
  });
  const p = provider;
  onOtelShutdown(() => p.shutdown());
  tracer = provider.getTracer(PRODUCT_EVENT_TRACER);
  return tracer;
}

/** A new event id, for a selected event's span and log record. */
export function newEventId(): string {
  return randomUUID();
}

/** The span of one event, ended as it starts. `attributes` already carry `event.id`. */
export function emitProductEventSpan(name: string, attributes: Attributes, at: Date = new Date()): void {
  const active = trace.getActiveSpan()?.spanContext();
  const links: Link[] = active && trace.isSpanContextValid(active) && active.traceFlags & TraceFlags.SAMPLED ? [{ context: active }] : [];
  const span = productTracer().startSpan(name, { kind: SpanKind.INTERNAL, root: true, startTime: at, attributes, links });
  span.end(at);
}

/** Test hook: the selection, and a processor of the test's in place of the OTLP batch. */
export function setProductEventSpansForTests(value: unknown, processor: SpanProcessor | null = null): void {
  selection = parseSpanSelection(value);
  processorForTests = processor;
  tracer = null;
  provider = null;
}
