/**
 * The orchestrator's rotating secrets, read from AWS Secrets Manager.
 *
 * Each managed secret `NAME` has a variable naming its secret, by the secret's full ARN or its name, never a partial ARN (`SESSION_SECRET_ARN`, `GOOGLE_CLIENT_SECRET_ARN`, `SLACK_CLIENT_SECRET_ARN` for `MCP_OAUTH_SLACK_CLIENT_SECRET`). With it set, the
 * secret's AWSCURRENT value is signed and used with, and its AWSPREVIOUS value
 * is accepted when verifying, so a rotation never cuts off a cookie, OAuth
 * state, ticket or link made just before it. Values are read at startup
 * (`loadSecrets`) and again every `SECRETS_REFRESH_MS` (`startSecretsRefresh`).
 * With no ARN, `NAME` itself is the current value and nothing is previous
 * (`docs/agents/configuration.md`, "Secrets Manager").
 *
 * The current value is also written to `process.env.NAME`, so code that reads
 * the variable (the Slack and Google client secrets, signing) sees the
 * rotated value; code that verifies asks `secretsFor` for both.
 */

import { randomBytes } from 'crypto';
import { failRoot, traceSweep } from './tracing/spans';
import { GetSecretValueCommand, ResourceNotFoundException, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/** The secrets read from Secrets Manager, each with the variable holding its secret's full ARN or name (GetSecretValue takes either). */
const ARN_VARS = {
  SESSION_SECRET: 'SESSION_SECRET_ARN',
  GOOGLE_CLIENT_SECRET: 'GOOGLE_CLIENT_SECRET_ARN',
  MCP_OAUTH_SLACK_CLIENT_SECRET: 'SLACK_CLIENT_SECRET_ARN',
} as const;
export type ManagedSecret = keyof typeof ARN_VARS;
export const MANAGED_SECRETS = Object.keys(ARN_VARS) as ManagedSecret[];

/** The secret SESSION_SECRET's signers fall back to when nothing is configured (local development). */
export const DEV_SESSION_SECRET = 'dev-secret';

export const DEFAULT_REFRESH_MS = 5 * 60_000;

export type SecretStage = 'AWSCURRENT' | 'AWSPREVIOUS';

/** One stage of a secret: its string value and version id; null when that stage has no version (a new secret has no AWSPREVIOUS). */
export type SecretFetch = (arn: string, stage: SecretStage) => Promise<{ value: string; versionId: string } | null>;

const clients = new Map<string, SecretsManagerClient>();

/** The secret is not there, or this role may not read it: a configuration error that no retry fixes. */
export class SecretConfigError extends Error {}

/** Each request gives up after a few seconds and tries once more, so an unreachable endpoint cannot stall startup for minutes. */
export function clientConfigFor(arn: string) {
  const region = regionOfArn(arn);
  return { ...(region ? { region } : {}), maxAttempts: MAX_ATTEMPTS, requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS, throwOnRequestTimeout: true } };
}

const CONNECT_TIMEOUT_MS = 2000;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 2;
/** The whole read, every attempt included: each attempt times out on its own first, so the SDK retries a stalled one, and this ends a read that nothing else does. */
export const READ_DEADLINE_MS = MAX_ATTEMPTS * REQUEST_TIMEOUT_MS + 2000;

/** Whether an AWS error means the secret cannot be read as configured (not permitted, or not decryptable), which no retry fixes. */
export const isConfigFailure = (err: unknown): boolean => ['AccessDeniedException', 'DecryptionFailure'].includes((err as Error)?.name);

/** The region an ARN names (`arn:aws:secretsmanager:<region>:…`); the SDK's own default when it isn't one. */
export const regionOfArn = (arn: string): string | undefined => /^arn:[^:]*:secretsmanager:([a-z0-9-]+):/.exec(arn)?.[1];

/** One GetSecretValue with its retries, aborted after `deadlineMs` however the connection behaves. */
export async function readStage(client: SecretsManagerClient, arn: string, stage: SecretStage, deadlineMs = READ_DEADLINE_MS): ReturnType<SecretFetch> {
  try {
    const out = await client.send(new GetSecretValueCommand({ SecretId: arn, VersionStage: stage }), { abortSignal: AbortSignal.timeout(deadlineMs) });
    return out.SecretString && out.VersionId ? { value: out.SecretString, versionId: out.VersionId } : null;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return null;
    if (isConfigFailure(err)) throw new SecretConfigError(`${(err as Error).name} reading ${stage}`);
    throw err;
  }
}

export const fetchFromSecretsManager: SecretFetch = (arn, stage) => {
  const region = regionOfArn(arn) ?? '';
  let client = clients.get(region);
  if (!client) clients.set(region, client = new SecretsManagerClient(clientConfigFor(arn)));
  return readStage(client, arn, stage);
};

/** `previousFromEnv`: `previous` is the value the variable held before the first read, kept until a rotation brings an AWSPREVIOUS. */
interface Cached { current: string; previous: string | null; previousFromEnv: boolean }
const cache = new Map<string, Cached>();
/** The live list express-session signs and verifies the cookie with: current first. Mutated in place on refresh. */
const sessionList: string[] = [];

export interface LoadOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: SecretFetch;
  log?: (msg: string) => void;
  /** The startup read: a secret that is missing or unreadable stops it (the call rejects). Refreshes never reject. */
  startup?: boolean;
  /** Called with a secret's name when its current value is new (the first read counts), for what builds on it at startup (the Google sign-in strategy). */
  onChange?: (name: ManagedSecret) => void;
}

const READ_ATTEMPTS = 3;
const ARN_HINT = 'a Secrets Manager secret cannot be read (use the secret\'s full ARN or its name, not a partial ARN, and check the role\'s secretsmanager:GetSecretValue)';

/**
 * AWSCURRENT and AWSPREVIOUS move together but are two reads. AWSCURRENT is read
 * before and after AWSPREVIOUS, and the pair is used only when both reads of it
 * are the same version, so a rotation between the reads is retried and never
 * yields a previous value from a different moment than the current one.
 */
async function readPair(arn: string, fetch: SecretFetch): Promise<{ current: string; previous: string | null }> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    const first = await fetch(arn, 'AWSCURRENT');
    if (!first) throw new SecretConfigError('no AWSCURRENT value (the secret is missing or has no current version)');
    const previous = await fetch(arn, 'AWSPREVIOUS');
    const again = await fetch(arn, 'AWSCURRENT');
    if (again?.versionId === first.versionId) return { current: first.value, previous: previous && previous.value !== first.value ? previous.value : null };
  }
  throw new Error('AWSCURRENT kept changing while it was read');
}

/**
 * Reads every managed secret whose ARN variable is set. The previous value is
 * AWSPREVIOUS, or, with none, the value the variable held before (a value from
 * the environment on the first read), so the first switch to Secrets Manager
 * keeps tokens made under the old value verifying. A transient failure keeps
 * what was cached (the environment's value on the first read) and logs the
 * secret's name, never its value. A secret that is missing or unreadable by this
 * role is a configuration error: it throws, naming the secrets, and startup
 * stops on it rather than keep a value that a rotation would never replace.
 */
export async function loadSecrets({ env = process.env, fetch = fetchFromSecretsManager, log = console.warn, onChange, startup = false }: LoadOptions = {}): Promise<void> {
  const misconfigured: string[] = [];
  await Promise.all(MANAGED_SECRETS.map(async name => {
    const arn = env[ARN_VARS[name]]?.trim();
    if (!arn) return;
    try {
      const before = env[name]?.trim() ? env[name]! : null;
      const pair = await readPair(arn, fetch);
      const current = pair.current;
      const cached = cache.get(name);
      // With AWSPREVIOUS, that is the previous. Without, the value the variable held before the first read stays previous while the same version is current; a removed AWSPREVIOUS leaves none.
      const fromEnv = pair.previous === null && (cached ? cached.previousFromEnv && cached.current === current : !!before && before !== current);
      const previous = pair.previous ?? (fromEnv ? (cached ? cached.previous : before) : null);
      const changed = cached?.current !== current;
      cache.set(name, { current, previous, previousFromEnv: fromEnv });
      env[name] = current;
      if (changed) onChange?.(name);
    } catch (err) {
      failRoot(err);
      if (startup && err instanceof SecretConfigError && !cache.has(name)) misconfigured.push(`${name} (${err.message})`);
      log(`[SECRETS] could not read ${name} from Secrets Manager${cache.has(name) ? ', keeping the last value' : ', using the environment'}: ${(err as Error).message}`);
    }
  }));
  syncSessionList(env);
  if (startup && misconfigured.length) throw new Error(`${ARN_HINT}: ${misconfigured.join(', ')}`);
  if (startup && sessionSecretMissing(env)) throw new Error('SESSION_SECRET_ARN is set but no SESSION_SECRET value was read from Secrets Manager or the environment');
}

/** True when SESSION_SECRET_ARN is set and neither Secrets Manager nor the environment gave a value: signing must not fall back to `dev-secret`. */
const sessionSecretMissing = (env: NodeJS.ProcessEnv): boolean => !!env.SESSION_SECRET_ARN?.trim() && secretsFor('SESSION_SECRET', env).length === 0;

/** While the ARN is set and nothing was read, the cookie list holds an unguessable per-process value, never `dev-secret`. */
function syncSessionList(env: NodeJS.ProcessEnv): void {
  const secrets = sessionSecretMissing(env) ? [randomBytes(32).toString('hex')] : sessionSecrets(env);
  sessionList.splice(0, sessionList.length, ...secrets);
}

/** Re-reads every `intervalMs` (default SECRETS_REFRESH_MS, else 5 min); returns the stop function. A no-op when no ARN is set. */
export function startSecretsRefresh(opts: LoadOptions & { intervalMs?: number } = {}): () => void {
  const env = opts.env ?? process.env;
  if (!MANAGED_SECRETS.some(n => env[ARN_VARS[n]]?.trim())) return () => {};
  const ms = opts.intervalMs ?? (Number(env.SECRETS_REFRESH_MS) || DEFAULT_REFRESH_MS);
  const timer = setInterval(traceSweep('secrets-refresh', () => loadSecrets(opts)), ms);
  timer.unref();
  return () => clearInterval(timer);
}

/** The values a token of `name` verifies against: current first, then the previous one while it exists. Empty when nothing is configured. */
export function secretsFor(name: ManagedSecret, env: NodeJS.ProcessEnv = process.env): string[] {
  const c = cache.get(name);
  const current = c?.current ?? env[name] ?? '';
  return [current, c?.previous ?? ''].filter(Boolean);
}

/** SESSION_SECRET's values for verifying, current first: never empty. Local development's `dev-secret` when nothing is configured; throws when SESSION_SECRET_ARN is set and no value was read. */
export function sessionSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  if (sessionSecretMissing(env)) throw new Error('SESSION_SECRET_ARN is set but SESSION_SECRET has no value');
  const s = secretsFor('SESSION_SECRET', env);
  return s.length ? s : [DEV_SESSION_SECRET];
}

/** The secret new tokens are signed with. */
export const sessionSecret = (env: NodeJS.ProcessEnv = process.env): string => sessionSecrets(env)[0];

/** The list to give express-session's `secret`: signs with the first, verifies with all, and follows each refresh. */
export function sessionCookieSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  syncSessionList(env);
  return sessionList;
}

/** Whether `check` holds for one of `secrets` (a single secret, or a current-first list). */
export function verifiesWithAny(secrets: string | readonly string[], check: (secret: string) => boolean): boolean {
  return (typeof secrets === 'string' ? [secrets] : secrets).some(check);
}

/** Forgets what was read; tests only. */
export function resetSecretsForTest(): void {
  cache.clear();
  sessionList.length = 0;
}
