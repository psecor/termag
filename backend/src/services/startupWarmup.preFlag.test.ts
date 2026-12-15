// The pre-flag policy for the start-up warm-up (startupWarmup.ts): the warm-up
// runs before server.listen, and with a flag source configured the tracing kill
// switch stays off until the flags answer — which happens in the listen
// callback, after the warm-up. So its tasks run and log, and nothing they start
// is recorded; the `[WARM]` lines are the start-up record a deploy is checked
// against (docs/container-deploy.md).
//
// Its own file because the tracer provider is process-global and can be set
// once: startupWarmup.test.ts installs one with no sampler, this one installs
// the kill switch, off.
import { describe, expect, it, vi } from 'vitest';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace-base';

// A tracer counts as registered, so it is the sampler that drops the spans and
// not the "no tracer in dev or tests" path.
const tracing = vi.hoisted(() => ({ registered: true }));
vi.mock('./tracing/state', async orig => ({
  ...(await orig<typeof import('./tracing/state')>()),
  tracingRegistered: () => tracing.registered,
}));

const spans: ReadableSpan[] = [];
const recorder: SpanProcessor = { onStart() {}, onEnd(s) { spans.push(s); }, forceFlush: async () => {}, shutdown: async () => {} };
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(new BasicTracerProvider({
  sampler: new KillSwitchSampler(() => false),
  spanProcessors: [recorder],
}));

import { KillSwitchSampler } from './tracing/sampler';
import { runStartupWarmup, WARMUP_SPAN } from './startupWarmup';

describe('the warm-up before the tracing flags have answered', () => {
  it('runs and logs every task, recording no spans', async () => {
    tracing.registered = true;
    spans.length = 0;
    const lines: string[] = [];

    const results = await runStartupWarmup(
      [{ name: 'database pool', run: async () => {} }],
      1000,
      l => lines.push(l),
    );

    // The warm-up still did its job, and its record is the log line.
    expect(results[0]).toMatchObject({ name: 'database pool', ok: true });
    expect(lines).toEqual([expect.stringMatching(/^\[WARM\] database pool ready in \d+ ms$/)]);
    // A trace of the warm-up exists only once the flags turn tracing on; before
    // that the kill switch drops it, entry and all.
    expect(spans.filter(s => s.name === WARMUP_SPAN)).toHaveLength(0);
    expect(spans).toHaveLength(0);
  });
});
