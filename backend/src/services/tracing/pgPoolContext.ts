// Keeps a pg-pool connect callback in its caller's OpenTelemetry context, and records
// how long the caller waited for the connection (services/dbPoolAcquire.ts).
//
// pg-pool queues a connect behind a busy pool and calls the callback when
// another caller releases a client, so the callback runs in the releaser's
// async context. pool.query, connect-pg-simple's store and Prisma's driver
// adapter all go through that callback. The pg instrumentation binds it to the
// caller's context only while it also makes `pg-pool.connect` spans; with
// ignoreConnectSpans (tracing.ts: about half the database spans, and none
// answers a question) it hands the callback through unbound. Then a request's
// pg spans, and, through express-session's store callback, the rest of its
// handler, are filed under whichever request released the connection.
// sessionContext.integration.test.ts reproduces that with the real store.
//
// The same wrapper times the acquisition, which is the one number a slow
// operation could not be split by: a span's duration includes the wait for a
// connection, and the pool gauges are snapshots that miss a burst. The span
// and the context are read here, at the call, while it is still the caller's;
// the wait ends when the callback (or the promise) is served. Prisma's adapter
// reaches this call from native code with no caller context, so the Prisma
// operation's span carries no attribute; the histogram is the record there
// (services/dbPoolAcquire.ts).
import { context, trace } from '@opentelemetry/api';
import { InstrumentationBase, InstrumentationNodeModuleDefinition } from '@opentelemetry/instrumentation';
import { recordPoolAcquire } from '../dbPoolAcquire';

type Connect = (this: unknown, cb?: unknown) => unknown;
interface PoolModule { prototype: { connect: Connect } }

/** A pg-pool connect's result: the callback's args, or the promise it returns without one. */
function timed(original: Connect, self: unknown, cb: unknown, started: number, span: ReturnType<typeof trace.getSpan>): unknown {
  const finish = () => recordPoolAcquire(performance.now() - started, span);
  if (typeof cb !== 'function') {
    const pending = original.call(self, cb) as Promise<unknown> | undefined;
    if (!pending || typeof pending.then !== 'function') return pending;
    return pending.then(
      (client) => { finish(); return client; },
      (err) => { finish(); throw err; },
    );
  }
  return original.call(self, context.bind(context.active(), (...args: unknown[]) => {
    finish();
    (cb as (...a: unknown[]) => unknown)(...args);
  }));
}

export class PgPoolContextInstrumentation extends InstrumentationBase {
  constructor() {
    super('termag-pg-pool-context', '1.0.0', {});
  }

  protected init() {
    return new InstrumentationNodeModuleDefinition(
      'pg-pool',
      ['>=2.0.0 <4'],
      (moduleExports: PoolModule) => {
        this._wrap(moduleExports.prototype, 'connect', (original: Connect) => function connect(this: unknown, cb?: unknown) {
          // Both read here, before the wait: the caller's span and context are
          // what the wait is charged to, and a queued callback runs later.
          return timed(original, this, cb, performance.now(), trace.getSpan(context.active()));
        });
        return moduleExports;
      },
      (moduleExports: PoolModule) => {
        this._unwrap(moduleExports.prototype, 'connect');
      },
    );
  }
}
