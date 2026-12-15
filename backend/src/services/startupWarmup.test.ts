import { randomBytes } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RawAesKeyringNode, RawAesWrappingSuiteIdentifier } from '@aws-crypto/client-node';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace-base';

// The warm-up queries the database but reads no table, so a stub that counts
// calls is the whole of what it needs.
const db = vi.hoisted(() => ({ $queryRaw: vi.fn() }));
vi.mock('../db', () => ({ prisma: db, pgPoolMax: () => 20 }));

// Whether a tracer counts as registered, as services/tracing.ts sets it in
// production (spans.ts reads it from ./tracing/state).
const tracing = vi.hoisted(() => ({ registered: true }));
vi.mock('./tracing/state', async orig => ({
  ...(await orig<typeof import('./tracing/state')>()),
  tracingRegistered: () => tracing.registered,
}));

// A recorder in front of the global provider: the spans the warm-up's tasks
// start and end, as an exporter would see them.
const spans: ReadableSpan[] = [];
const recorder: SpanProcessor = { onStart() {}, onEnd(s) { spans.push(s); }, forceFlush: async () => {}, shutdown: async () => {} };
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [recorder] }));

import { databaseWarmupTask, defaultWarmupTasks, runStartupWarmup, WARMUP_SPAN, type WarmupTask } from './startupWarmup';
import { warmTranscriptStore } from './chatTranscriptStore';
import { warmCredentialStore } from './credentialStore';

const ARN = 'arn:aws:kms:us-east-2:111122223333:key/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';

function rawKeyring(): RawAesKeyringNode {
  return new RawAesKeyringNode({
    keyName: 'test-key',
    keyNamespace: 'termag-test',
    unencryptedMasterKey: new Uint8Array(randomBytes(32)),
    wrappingSuite: RawAesWrappingSuiteIdentifier.AES256_GCM_IV12_TAG16_NO_PADDING,
  });
}

const quiet = () => {};

describe('runStartupWarmup', () => {
  it('runs every task and logs one line for each', async () => {
    const lines: string[] = [];
    const ran: string[] = [];
    const results = await runStartupWarmup([
      { name: 'first', run: async () => { ran.push('first'); } },
      { name: 'second', run: async () => { ran.push('second'); } },
    ], 1000, l => lines.push(l));

    expect(ran.sort()).toEqual(['first', 'second']);
    expect(results.map(r => ({ name: r.name, ok: r.ok }))).toEqual([
      { name: 'first', ok: true },
      { name: 'second', ok: true },
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[WARM\] first ready in \d+ ms$/);
  });

  it('runs the tasks in parallel, so the total is the slowest one', async () => {
    // The first task can only finish once the second has run: sequential
    // execution deadlocks into the timeout and fails the assertion below.
    let releaseFirst!: () => void;
    const secondStarted = new Promise<void>(resolve => { releaseFirst = resolve; });
    const results = await runStartupWarmup([
      { name: 'waits for the other', run: () => secondStarted },
      { name: 'starts the other', run: async () => { releaseFirst(); } },
    ], 1000, quiet);

    expect(results.every(r => r.ok)).toBe(true);
  });

  it('keeps going when one task fails, and never rejects', async () => {
    const lines: string[] = [];
    const results = await runStartupWarmup([
      { name: 'broken', run: async () => { throw new Error('KMS is unavailable'); } },
      { name: 'fine', run: async () => {} },
    ], 1000, l => lines.push(l));

    expect(results[0]).toMatchObject({ name: 'broken', ok: false, error: 'KMS is unavailable' });
    expect(results[1]).toMatchObject({ name: 'fine', ok: true });
    expect(lines.some(l => l.includes('broken failed') && l.includes('KMS is unavailable'))).toBe(true);
  });

  it('gives up on a task that hangs, rather than delaying the listen for ever', async () => {
    const results = await runStartupWarmup([
      { name: 'stuck', run: () => new Promise(() => {}) },
    ], 20, quiet);

    expect(results[0]).toMatchObject({ name: 'stuck', ok: false });
    expect(results[0].error).toMatch(/timed out after 20 ms/);
  });

  it('is a no-op for an empty task list', async () => {
    await expect(runStartupWarmup([], 20, quiet)).resolves.toEqual([]);
  });
});

describe('runStartupWarmup tracing', () => {
  beforeEach(() => {
    spans.length = 0;
    tracing.registered = true;
  });

  const warmSpans = () => spans.filter(s => s.name === WARMUP_SPAN);

  it('gives each task a root trace of its own, so its Prisma and AWS calls have a parent', async () => {
    await runStartupWarmup([
      { name: 'database pool', run: async () => {} },
      { name: 'chat transcript key', run: async () => {} },
    ], 1000, quiet);

    const started = warmSpans();
    expect(started.map(s => s.attributes['termag.warmup.task']).sort()).toEqual(['chat transcript key', 'database pool']);
    // A root: nothing a request left behind becomes this trace's parent.
    for (const span of started) expect(span.parentSpanContext).toBeUndefined();
  });

  it('marks a task that fails or times out as the span\'s error', async () => {
    await runStartupWarmup([
      { name: 'broken', run: async () => { throw new Error('KMS is unavailable'); } },
      { name: 'stuck', run: () => new Promise(() => {}) },
    ], 20, quiet);

    const byTask = new Map(warmSpans().map(s => [s.attributes['termag.warmup.task'], s]));
    expect(byTask.get('broken')?.status.code).toBe(SpanStatusCode.ERROR);
    expect(byTask.get('broken')?.events.map(e => e.name)).toEqual(['exception']);
    expect(byTask.get('stuck')?.status.code).toBe(SpanStatusCode.ERROR);
  });

  it('traces nothing where no tracer is registered, and still runs the tasks', async () => {
    tracing.registered = false;
    const ran = vi.fn();
    await runStartupWarmup([{ name: 'database pool', run: async () => { ran(); } }], 1000, quiet);
    expect(ran).toHaveBeenCalled();
    expect(spans).toHaveLength(0);
  });
});

describe('databaseWarmupTask', () => {
  it('opens the given number of connections, all at once', async () => {
    db.$queryRaw.mockResolvedValue([]);
    const task: WarmupTask = databaseWarmupTask(3);
    await task.run();
    expect(task.name).toBe('database pool');
    expect(db.$queryRaw).toHaveBeenCalledTimes(3);
  });
});

describe('defaultWarmupTasks', () => {
  it('is the database alone where no KMS store is configured', () => {
    expect(defaultWarmupTasks({}).map(t => t.name)).toEqual(['database pool']);
  });

  it('adds one task per configured store', () => {
    const names = defaultWarmupTasks({
      CHAT_TRANSCRIPT_KMS_KEY_ID: ARN,
      CREDENTIAL_STORE_KMS_KEY_ID: ARN,
    }).map(t => t.name);
    expect(names).toEqual(['database pool', 'chat transcript key', 'credential store key']);
  });

  it('skips a store whose setting is not a KMS key ARN', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const names = defaultWarmupTasks({ CHAT_TRANSCRIPT_KMS_KEY_ID: 'alias/termag-chat' }).map(t => t.name);
      expect(names).toEqual(['database pool']);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('warmTranscriptStore', () => {
  it('does nothing where chunks are stored unsealed', async () => {
    await expect(warmTranscriptStore({ materials: null, rawCap: 1024 })).resolves.toBeUndefined();
  });

  it('seals and opens under the transcript purpose, so a bad key fails here', async () => {
    await expect(warmTranscriptStore({ materials: rawKeyring(), rawCap: 1024 })).resolves.toBeUndefined();
  });
});

describe('warmCredentialStore', () => {
  it('round-trips under a context the store accepts', async () => {
    await expect(warmCredentialStore({ kmsKeyArn: ARN, keyring: rawKeyring() })).resolves.toBeUndefined();
  });
});
