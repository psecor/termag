/**
 * The one PrismaClient (and, for IAM auth, the one node-postgres pool).
 *
 * Every module used to construct its own `new PrismaClient()`. That was fine
 * when the only input was DATABASE_URL, but Aurora behind RDS Proxy
 * issues no password: each connection authenticates with a 15-minute IAM token
 * minted by the client. Prisma's engine cannot do that from a static URL, so in
 * that mode Prisma runs through a node-postgres pool (`driverAdapters`) whose
 * `password` is a function that signs a fresh token per connection. Sharing the
 * client here is what makes that a single switch instead of thirty.
 *
 *   PG_IAM_AUTH=true   → pool + adapter; PG_HOST/PG_PORT/PG_DATABASE/PG_USERNAME
 *                        from the platform, region from PG_IAM_REGION / AWS_REGION /
 *                        the RDS hostname, TLS per pgSslConfig (the image bakes
 *                        Amazon's RDS CA bundle, so the server cert is verified).
 *   otherwise          → plain PrismaClient on DATABASE_URL, exactly as before.
 *
 * connect-pg-simple reuses the same pool (see index.ts) so the session store
 * gets IAM auth for free.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool, type PoolConfig } from 'pg';
import { Signer } from '@aws-sdk/rds-signer';
import { existsSync, readFileSync } from 'fs';
import { iamAuthEnabled, iamSigningRegion, pgConnectionFromEnv, pgSslConfig } from './config/env';

let pool: Pool | null = null;

/** The pool's connection cap: PG_POOL_MAX, default 20. */
export function pgPoolMax(env: NodeJS.ProcessEnv): number {
  return parseInt(env.PG_POOL_MAX ?? '20', 10);
}

export function iamPoolConfig(env: NodeJS.ProcessEnv): PoolConfig {
  const conn = pgConnectionFromEnv(env);
  if (!conn) {
    throw new Error('PG_IAM_AUTH=true requires PG_HOST, PG_DATABASE and PG_USERNAME (or PG_USER)');
  }
  const region = iamSigningRegion(env, conn.host);
  if (!region) {
    throw new Error(`PG_IAM_AUTH=true: cannot determine the signing region for ${conn.host}; set AWS_REGION or PG_IAM_REGION`);
  }
  const signer = new Signer({ hostname: conn.host, port: conn.port, username: conn.username, region });
  const ssl = pgSslConfig(env, existsSync);

  return {
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: conn.username,
    // Called by node-postgres for every new connection, so tokens never go stale
    // even though each one is only valid for 15 minutes.
    password: () => signer.getAuthToken(),
    ssl: ssl.mode === 'off'
      ? undefined
      : ssl.mode === 'verify'
        ? { ca: readFileSync(ssl.caFile, 'utf8'), rejectUnauthorized: true }
        : { rejectUnauthorized: false },
    // 20: at 10 the token-usage sweep alone could take every connection for
    // seconds (2026-11-13). The writer is reached directly (not through the RDS
    // Proxy) and Aurora Serverless v2 at max_capacity 2 allows a few hundred
    // connections, so two orchestrators during an overlapping deploy, 40 in all,
    // leave plenty. services/dbPoolMetrics.ts reports how full it is.
    max: pgPoolMax(env),
    idleTimeoutMillis: 30_000,
    // ...and none of them is closed for idleness. The start-up warm-up opens
    // the whole pool (services/startupWarmup.ts), but a deploy's reconnect
    // burst arrives only when blue closes its sockets, about two minutes
    // later. In between only the pollers and the lease heartbeat (a few
    // sequential queries every few seconds) use the pool, so a 30 s idle
    // timeout closed most warmed connections and the burst opened them cold
    // again (IAM token, TLS, auth):
    // the 2.6–4 s Project.findUnique spans clustered ~110–124 s after
    // "[WARM] database pool ready" (2026-11/12 chat-history traces). node-postgres
    // hands a new connection to the request that asked for it, so every request
    // beyond the ones already open waits a full connect; a floor below the
    // burst's width leaves its tail as slow as no floor. `min` only stops
    // eviction; it does not open connections itself. The budget above already
    // counts the whole pool held during an overlap.
    min: pgPoolMax(env),
    // The floor keeps idle clients open for good, and an open socket keeps
    // Node alive: a script on this pool (scripts/spaceSlackLink.ts) would never
    // exit after its last query. Idle clients are unref'd instead; the server
    // stays up on its listening socket, and a checked-out client is ref'd again.
    allowExitOnIdle: true,
  };
}

function createPrisma(): PrismaClient {
  if (!iamAuthEnabled(process.env)) {
    return new PrismaClient();
  }
  pool = new Pool(iamPoolConfig(process.env));
  pool.on('error', (err) => console.error('[db] idle pool client error:', err.message));
  return new PrismaClient({ adapter: new PrismaPg(pool) });
}

/** Shared client. Constructed at import; connects lazily on first query. */
export const prisma: PrismaClient = createPrisma();

/** The IAM-auth pool, for consumers that speak raw node-postgres (session store). Null in URL mode. */
export function getPool(): Pool | null {
  return pool;
}
