import { afterEach, describe, expect, it, vi } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { PRODUCT_EVENT_SCOPE, recordProductEvent, resetProductEventsForTests } from './productEvents';
import { initOtel, resetOtelSetupForTests, shutdownOtel } from './otel';

// The counter productEvents caches across initOtel's wait for the collector's config.
// A file of its own, with no fixture providers: the global meter is the API's no-op
// until initOtel registers, and its setGlobal* are the first — the registry refuses a
// second set, so this flow cannot be tested beside a beforeAll that pre-sets them.
describe('the counter cached while initOtel waits', () => {
  afterEach(async () => {
    await shutdownOtel();
    resetOtelSetupForTests();
    resetProductEventsForTests();
    metrics.disable();
    logs.disable();
  });

  it('re-binds a counter the wait bound as a no-op, so counts land on the provider that registered', () => {
    // An explicit endpoint nothing listens on, not the host collector's loopback: this
    // records synthetic cli.command events, and shutdownOtel flushes what it queued —
    // on a box, the real collector would forward them to the observability backend. Refused at once,
    // here, whatever machine runs the test.
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' };
    {
      // Before the providers register: the counter this caches is the global API's
      // no-op, and without the re-bind it would stay one for the process's life.
      recordProductEvent('cli.command', { user: 'u1' }, { command: 'box list' });
      expect(initOtel(env, () => {})?.endpoint).toBe('http://127.0.0.1:9');
      // The ready hook re-bound the counter: the next event looks it up on the
      // provider that just registered — now the global, since nothing set one before.
      const getMeter = vi.spyOn(metrics.getMeterProvider(), 'getMeter');
      recordProductEvent('cli.command', { user: 'u1' }, { command: 'box list' });
      expect(getMeter.mock.calls.at(-1)?.[0]).toBe(PRODUCT_EVENT_SCOPE);
    }
  });
});
