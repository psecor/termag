import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// shutdown() in index.ts can't be imported (it starts the server), so its source is read:
// the SIGTERM path must stop the worker and wait for it, or an in-flight long-poll can
// lock a step for a worker that has exited.
describe('shutdown stops the external-task worker', () => {
  const src = readFileSync(join(__dirname, '../../../index.ts'), 'utf8');
  const body = src.slice(src.indexOf('function shutdown()'), src.indexOf("process.on('SIGTERM', shutdown)"));

  it('starts stopping it, and waits for it, within the exit budget', () => {
    expect(body).toContain('stopAgentProcessWorker(');
    expect(body).toMatch(/Promise\.all\(\[[^\]]*workerStopped/);
    expect(body).toContain('SHUTDOWN_WORKER_WAIT_MS');
  });

  it("stops the creator sweep and the worker before the flag source closes, so they never read a closed client's fallbacks", () => {
    const stopSweep = body.indexOf('stopAgentStepHeartbeat()');
    const stopWorker = body.indexOf('stopAgentProcessWorker(');
    const closeLd = body.indexOf('closeFeatureFlags(');
    expect(stopSweep).toBeGreaterThan(-1);
    expect(stopSweep).toBeLessThan(closeLd);
    expect(stopWorker).toBeLessThan(closeLd);
    // And the flag source closes once the worker has stopped, not alongside it.
    expect(body).toMatch(/workerStopped[\s\S]*\.(then|finally)\(\(\) => closeFeatureFlags\(\)/);
  });
});
