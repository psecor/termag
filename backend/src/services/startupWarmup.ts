/**
 * Warm-up before the process takes traffic.
 *
 * Why: when the orchestrator restarts (a deploy, about 45 a week), every open
 * tab's status socket reconnects and each refetches its chat at once. The new
 * process met that burst with cold Prisma connections (a 7 ms Project.findUnique
 * took 0.5 to 1.5 s) and cold KMS client setup (~240 ms per decrypt), so single
 * requests took 4 to 20 s and some answered 502 (the 2026-11 chat-load-latency
 * investigation). The Prisma client connects lazily on its first query and the
 * KMS keyrings on their first call, so both were paid for by the burst.
 *
 * This runs before server.listen: the container's liveness/readiness probe is
 * GET /public/status (docs/container-deploy.md), which only answers once the
 * process is listening, so nothing arrives until the warm-up has finished.
 *
 * It is best-effort by design. A warm-up that fails or hangs must not keep the
 * process from serving — a slow first request is much better than a deploy that
 * never becomes ready — so each task is time-bounded, failures are logged and
 * nothing is thrown.
 *
 * Tracing, before the flags answer: with a flag source configured the kill switch
 * keeps tracing off until the flag values arrive, and the client starts in the
 * server.listen callback (index.ts), after this runs. So in production these
 * spans are not recorded: each task's `[WARM]` line is the start-up record, and
 * that is the policy startupWarmup.preFlag.test.ts pins. (Tracing turned on by
 * TERMAG_TRACING records the spans below.) Moving the flag read ahead of the
 * warm-up would put the flag source's init in the readiness path, which is the one
 * thing this file must not lengthen.
 */

import { pgPoolMax, prisma } from '../db';
import { getCredentialStoreConfig, warmCredentialStore } from './credentialStore';
import { getTranscriptStoreConfig, warmTranscriptStore } from './chatTranscriptStore';
import { rootSpan } from './tracing/spans';

/** The trace entry one warm-up task makes; `termag.*` so the trace buffer decides on it (services/tracing/spans.ts). */
export const WARMUP_SPAN = 'termag.startup.warmup';

/** How long one warm-up task may take before it is given up on, in ms. */
export const WARMUP_TIMEOUT_MS = 10_000;
/**
 * How many pool connections to open in parallel: the whole pool (PG_POOL_MAX,
 * default 20), which the IAM pool then keeps open (`min` in db.ts) until the
 * burst arrives. node-postgres gives each new connection to the request that
 * asked for it, so with only 5 warm a 20-request burst still had 15 requests
 * each waiting out a cold connect (local, 500 ms connect: p95 549 ms with 5
 * warm, 10 ms with 20).
 */
export const DB_WARM_CONNECTIONS = pgPoolMax(process.env);

export interface WarmupTask {
  /** For the log line, e.g. "database pool". */
  name: string;
  run: () => Promise<unknown>;
}

export interface WarmupResult {
  name: string;
  ms: number;
  ok: boolean;
  error?: string;
}

/**
 * The database task: `connections` queries in parallel, which opens that many
 * lazily-created Prisma connections (and their TLS) before the burst does.
 */
export function databaseWarmupTask(connections: number = DB_WARM_CONNECTIONS): WarmupTask {
  return {
    name: 'database pool',
    run: () => Promise.all(Array.from({ length: connections }, () => prisma.$queryRaw`SELECT 1`)),
  };
}

/** One task per configured KMS-backed store, in the order they are logged. */
export function kmsWarmupTasks(env: NodeJS.ProcessEnv = process.env): WarmupTask[] {
  const tasks: WarmupTask[] = [];
  const transcripts = getTranscriptStoreConfig(env);
  if (transcripts) tasks.push({ name: 'chat transcript key', run: () => warmTranscriptStore(transcripts) });
  const credentials = getCredentialStoreConfig(env);
  if (credentials) tasks.push({ name: 'credential store key', run: () => warmCredentialStore(credentials) });
  return tasks;
}

export function defaultWarmupTasks(env: NodeJS.ProcessEnv = process.env): WarmupTask[] {
  return [databaseWarmupTask(), ...kmsWarmupTasks(env)];
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Not unref'd: this timer is what ends a hang, and before server.listen
    // there may be nothing else on the loop to keep the process alive until it
    // fires. It is cleared as soon as the task settles.
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Run every task in parallel, each time-bounded, and resolve with one result
 * per task. Never rejects: a task's failure, or a hang past `timeoutMs`, is
 * that task's result and does not stop the others or the caller.
 */
export async function runStartupWarmup(
  tasks: readonly WarmupTask[], timeoutMs: number = WARMUP_TIMEOUT_MS, log: (line: string) => void = console.log,
): Promise<WarmupResult[]> {
  return Promise.all(tasks.map(async (task): Promise<WarmupResult> => {
    const started = Date.now();
    try {
      // A trace of its own per task: this runs before any request, and Prisma
      // and the AWS client only record under a parent span, so without this
      // root the warm-up's queries and its failures are invisible
      // (docs/agents/gotchas.md, o11y-server-tracing). The span covers the
      // timeout, so a hang shows as its error.
      await rootSpan(WARMUP_SPAN, { 'termag.warmup.task': task.name }, () => withTimeout(task.run(), timeoutMs));
      const ms = Date.now() - started;
      log(`[WARM] ${task.name} ready in ${ms} ms`);
      return { name: task.name, ms, ok: true };
    } catch (err) {
      const ms = Date.now() - started;
      const error = err instanceof Error ? err.message : String(err);
      log(`[WARM] ${task.name} failed after ${ms} ms (serving anyway): ${error}`);
      return { name: task.name, ms, ok: false, error };
    }
  }));
}
