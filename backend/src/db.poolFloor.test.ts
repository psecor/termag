import { describe, expect, it } from 'vitest';
import { iamPoolConfig, pgPoolMax } from './db';
import { DB_WARM_CONNECTIONS } from './services/startupWarmup';

const env = { PG_HOST: 'db.cluster-x.us-east-1.rds.amazonaws.com', PG_DATABASE: 'termag', PG_USERNAME: 'application' };

describe('IAM pool floor', () => {
  it('keeps every warmed connection open past the idle timeout', () => {
    // The deploy burst lands ~2 min after the warm-up, long after the idle
    // timeout, so only the floor keeps the warmed connections for it.
    const config = iamPoolConfig(env);
    expect(config.idleTimeoutMillis).toBeLessThan(120_000);
    expect(config.min).toBe(config.max);
    expect(config.allowExitOnIdle).toBe(true);
    // DB_WARM_CONNECTIONS reads the process's own PG_POOL_MAX at import.
    expect(DB_WARM_CONNECTIONS).toBe(pgPoolMax(process.env));
    expect(DB_WARM_CONNECTIONS).toBe(iamPoolConfig({ ...env, PG_POOL_MAX: process.env.PG_POOL_MAX }).max);
  });

  it('follows PG_POOL_MAX', () => {
    const config = iamPoolConfig({ ...env, PG_POOL_MAX: '12' });
    expect(config.max).toBe(12);
    expect(config.min).toBe(12);
  });
});
