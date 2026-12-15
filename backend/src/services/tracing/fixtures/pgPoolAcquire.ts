// Child-process fixture for pgPoolAcquire.test.ts: pg-pool with a fake client
// (no database), one connection, so callers after the first wait for it to be
// released. Both connect forms are exercised (a callback, and the promise
// Prisma's driver adapter uses), and the slow-acquire log is captured. Run by
// tsx, so the instrumentations patch pg-pool through require. Prints one JSON
// line.
import { EventEmitter } from 'events';
import { context, trace } from '@opentelemetry/api';

// Every acquisition is "slow" for this fixture, so each one logs.
process.env.PG_POOL_ACQUIRE_SLOW_MS = '0';
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
process.env.TERMAG_TRACING = 'on';

const warns: string[] = [];
const realWarn = console.warn.bind(console);
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };

/* eslint-disable @typescript-eslint/no-require-imports */
require('../../tracing');
type Client = { release: () => void };
const Pool = require('pg-pool') as new (options: object) => {
  connect(cb?: (err: Error | undefined, client: Client, release: () => void) => void): unknown;
};
/* eslint-enable @typescript-eslint/no-require-imports */

class FakeClient extends EventEmitter {
  connect(cb: (err?: Error) => void) { setImmediate(() => cb()); }
  query(_text: unknown, _values: unknown, cb: (err: Error | null, res: unknown) => void) { setImmediate(() => cb(null, { rows: [] })); }
  end(cb?: () => void) { cb?.(); }
}

const pool = new Pool({ Client: FakeClient, max: 1 });

async function main() {
  // In a caller's span, as a request's pool use would be, so the acquire has a
  // span to write `termag.db.pool.wait_ms` on.
  const span = trace.getTracer('fixture').startSpan('fixture.request');
  await context.with(trace.setSpan(context.active(), span), async () => {
    // All three go at once: the pool opens one connection, serves the first
    // caller, and queues the others until the one before them releases.
    const promiseForm = pool.connect() as Promise<Client>;
    const callbackForm = new Promise<Client>((resolve, reject) => {
      pool.connect((err, client) => (err ? reject(err) : resolve(client)));
    });
    const held = await promiseForm;
    // Released after a turn of the loop, so the callback form waits for it.
    setTimeout(() => held.release(), 25);
    const afterHeld = await callbackForm;
    const queued = pool.connect() as Promise<Client>;
    afterHeld.release();
    const last = await queued;
    last.release();
  });
  span.end();
  // The SDK's span keeps what was written on it (the API's Span type does not say so).
  const recorded = (span as unknown as { attributes: Record<string, unknown> }).attributes['termag.db.pool.wait_ms'];
  const acquires = warns.filter(l => l.startsWith('[DB] pool acquire waited'));
  process.stdout.write(`${JSON.stringify({ acquires: acquires.length, waits: acquires.map(l => Number(l.split(' ')[4])), spanWait: recorded })}\n`);
  process.exit(acquires.length >= 3 && typeof recorded === 'number' && recorded > 0 ? 0 : 1);
}

main().catch(err => { realWarn(String(err)); process.exit(1); });
