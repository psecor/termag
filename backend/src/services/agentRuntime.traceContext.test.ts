import { beforeEach, describe, expect, it, vi } from 'vitest';
import { context, propagation, ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { BasicTracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { TraceBufferProcessor } from './tracing/buffer';
import { parseSamplingConfig } from './tracing/state';

// A Pi pane launch with a prompt gets TERMAG_TRACEPARENT even when it is a
// deferred launch (routes/projects.ts answers while projectClone.ts's setup
// runs on): by then the request span has ended, so the parent must come from a
// recording span of its own, and that span must reach the collector.
const state = {
  sent: [] as { type: string; payload: Record<string, unknown> }[],
  capabilities: [] as string[],
  foreground: 'zsh',
};

const prisma = {
  project: {
    findFirst: vi.fn(async () => ({ id: 'p1', setupStatus: 'ready' })),
    findMany: vi.fn(async () => []),
  },
  user: { findUnique: vi.fn(async () => ({ defaultAgentProvider: 'claude' })) },
  workflow: { findFirst: vi.fn(async (): Promise<{ backend: string | null; model?: string | null } | null> => null) },
};

const sendForProject = vi.fn(async (_host: unknown, type: string, payload: Record<string, unknown> = {}) => {
  state.sent.push({ type, payload });
  if (type === 'tmux-foreground-cmd') return { cmd: state.foreground };
  if (type === 'tmux-send-keys') state.foreground = 'claude';
  return {};
});

vi.mock('../db', () => ({ prisma }));
vi.mock('./agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  projectAgentCapabilities: vi.fn(() => []),
  instanceAgentTransport: vi.fn(() => ({ conn: {}, capabilities: state.capabilities, agentCommit: null, agentCommitAt: null, helloReceived: true })),
  sendForProject,
}));
vi.mock('./agentSpawnStore', () => ({ claimSpawnLaunch: vi.fn(async () => null), releaseSpawnLaunch: vi.fn(async () => {}), isParkedSpawn: vi.fn(async () => false), unparkOnLaunch: vi.fn(async () => {}), spawnTelemetryFor: vi.fn(async () => null) }));
vi.mock('./agentHandoffStore', () => ({ claimHandoffLaunch: vi.fn(async () => null), releaseHandoffLaunch: vi.fn(async () => {}) }));
vi.mock('./spawnStatusLog', () => ({ watchLaunchedSpawn: vi.fn(async () => {}) }));
vi.mock('./fireworksFlag', async () => {
  const { parseFireworksModels } = await import('./fireworksGateway');
  return { fireworksModelsForBox: vi.fn(async () => parseFireworksModels(null)), fireworksToolSearchForBox: vi.fn(async () => false) };
});

// Everything the launch and handoff spans take is global (services/tracing.ts
// registers these in production), with the real buffer deciding export.
const exported: ReadableSpan[] = [];
const recorder: SpanProcessor = { onStart() {}, onEnd(s) { exported.push(s); }, forceFlush: async () => {}, shutdown: async () => {} };
const provider = new BasicTracerProvider({
  spanProcessors: [new TraceBufferProcessor({
    next: recorder,
    config: () => parseSamplingConfig({ default: 0, slowMs: 0, keepErrors: true }),
  })],
});
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(provider);
propagation.setGlobalPropagator(new W3CTraceContextPropagator());
const tracer = provider.getTracer('test');

const { markTracingRegistered } = await import('./tracing/state');
const { ensureAgentSessionsAndLaunch, setPaneLaunchSettleForTests } = await import('./agentRuntime');
markTracingRegistered();
// A launch's post-launch settle would only add waits.
setPaneLaunchSettleForTests(0);

const launch = { userId: 'u1', unixUsername: 'alice', projectName: 'research', provider: 'pi', instanceId: 'box1', workstream: 'main', hostHome: '/home/alice' };
const pi = { ...launch, provider: 'pi', firstPrompt: 'Describe termag#1.' };
const typed = () => state.sent.filter(s => s.type === 'tmux-send-keys').map(s => s.payload.keys as string);

beforeEach(() => {
  state.sent = [];
  state.capabilities = ['agent-trace-context-v1'];
  state.foreground = 'zsh';
  exported.length = 0;
  vi.clearAllMocks();
});

describe('a deferred Pi pane launch', () => {
  it('types a traceparent from a recording span that reaches the collector as a root', async () => {
    // The create answers and its entry settles first, dropped at rate 0; the
    // launch continues in the request's context (projectClone.ts).
    const request = tracer.startSpan('POST /termag/api/projects', { kind: SpanKind.SERVER }, ROOT_CONTEXT);
    const ctx = trace.setSpan(ROOT_CONTEXT, request);
    request.end();
    expect(exported).toEqual([]);

    await context.with(ctx, () => ensureAgentSessionsAndLaunch(pi));

    const keys = typed()[0];
    const traceparent = /TERMAG_TRACEPARENT=(\S+)/.exec(keys)?.[1];
    expect(traceparent).toBeDefined();
    // The handoff span is exported on its own: the request it ran under will never arrive.
    const handoff = exported.find(s => s.name === 'termag.agent.launch');
    expect(handoff).toBeDefined();
    expect(handoff!.parentSpanContext).toBeUndefined();
    expect(handoff!.attributes['termag.sampling.ratio']).toBe(1);
    // The typed parent is that exported span.
    const [, traceId, spanId, flags] = traceparent!.split('-');
    expect(traceId).toBe(handoff!.spanContext().traceId);
    expect(spanId).toBe(handoff!.spanContext().spanId);
    expect(flags).toBe('01');
  });
});
