import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';

const backend = join(__dirname, '..', '..', '..');

describe('pg-pool acquire timing', () => {
  it('records a wait for both the callback and the promise form of connect', () => {
    // Without a database: pg-pool over a fake client in a child process
    // (fixtures/pgPoolAcquire.ts), so the real instrumentation wraps the real
    // module's connect. A queued caller waits for the one before it.
    const r = spawnSync(join(backend, 'node_modules', '.bin', 'tsx'), [join(__dirname, 'fixtures', 'pgPoolAcquire.ts')], {
      cwd: backend,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DOTENV_CONFIG_PATH: '/dev/null' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status, `${r.stderr}\n${r.stdout}`).toBe(0);
    const json = r.stdout.trim().split('\n').filter(l => l.startsWith('{')).pop();
    const out = JSON.parse(json!) as { acquires: number; waits: number[]; spanWait: unknown };
    expect(out.acquires).toBeGreaterThanOrEqual(3);
    // The queued ones waited; the first, served from the pool's own connect, may not have.
    expect(Math.max(...out.waits)).toBeGreaterThan(0);
    // ...and the wait lands on the caller's span, where a slow trace can be read.
    expect(typeof out.spanWait).toBe('number');
    expect(out.spanWait as number).toBeGreaterThan(0);
  });
});
