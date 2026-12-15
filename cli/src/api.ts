import { CliError } from './errors.js';
import { VERSION } from './version.js';

export const API_PREFIX = '/api/cli/v1';
const DEFAULT_TIMEOUT_MS = 15_000;
/** A request its caller's signal ended (a Ctrl-C): the caller says what that means. */
export const REQUEST_CANCELLED = 'Cancelled';

/** The URL, headers and body of a request to the CLI API: what Api sends, and what a report sent from another process sends (usage.ts). */
export function cliRequest(host: string, method: string, path: string, body: unknown, token: string | null): {
  url: string; method: string; headers: Record<string, string>; body?: string;
} {
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': `termag-cli/${VERSION}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return { url: `${host}${API_PREFIX}${path}`, method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
}

/**
 * Asked for the bearer before every request. `rejected` is the one the
 * orchestrator just answered 401 to: a source that can refresh it returns a
 * new one, and the request is sent once more with it. `validForMs` asks for
 * one that stays valid at least that long (the forward's in-band renewal); a
 * source whose credential has no expiry ignores it.
 */
export type BearerSource = (opts?: { rejected?: string; validForMs?: number; signal?: AbortSignal }) => Promise<string>;

export interface ApiOptions {
  host: string;
  /** A function is asked before every request, so a long `--wait` outlives one access token. */
  token: string | null | BearerSource;
  fetch: typeof fetch;
  timeoutMs?: number;
}

/**
 * Client for the orchestrator's /api/cli/v1. Every failure becomes a
 * CliError whose message says what to do next; none includes the token.
 */
export class Api {
  constructor(private readonly opts: ApiOptions) {}

  get host(): string {
    return this.opts.host;
  }

  get usesFixedBearer(): boolean {
    return typeof this.opts.token === 'string' && this.opts.token.length > 0;
  }

  /**
   * `opts.signal` (a Ctrl-C) ends the request at once, with REQUEST_CANCELLED, on top of the
   * client's own timeout: the bearer's refresh, the response's headers and its body alike.
   */
  async request<T>(method: string, path: string, body?: unknown, opts: { signal?: AbortSignal } = {}): Promise<T> {
    return this.authed<T>(method, path, body, opts.signal);
  }

  /** A request whose body is a file's bytes (application/octet-stream), e.g. `termag pr attach`'s upload. */
  async requestBytes<T>(method: string, path: string, bytes: Uint8Array, opts: { signal?: AbortSignal } = {}): Promise<T> {
    return this.authed<T>(method, path, undefined, opts.signal, bytes);
  }

  /** An accepted job is still pending. A successful result is bounded binary data. */
  async collectAudio(path: string, body: unknown, maxBytes: number, signal?: AbortSignal, pending?: (headers: Headers) => void): Promise<Uint8Array | null> {
    const result = await this.response('POST', path, body, signal, undefined, maxBytes);
    if (result.res.status === 202) {
      pending?.(result.res.headers);
      return null;
    }
    if (result.audio) return result.audio;
    await this.decode(result.res, result.text);
    throw new CliError('failed', 'Termag returned an unexpected demo voice response');
  }

  private async authed<T>(method: string, path: string, body: unknown, signal?: AbortSignal, bytes?: Uint8Array): Promise<T> {
    const result = await this.response(method, path, body, signal, bytes);
    return this.decode<T>(result.res, result.text);
  }

  private async response(method: string, path: string, body: unknown, signal?: AbortSignal, bytes?: Uint8Array, audioLimit?: number) {
    const given = this.opts.token;
    const source = typeof given === 'function' ? given : null;
    const token = typeof given === 'function' ? await given({ signal }) : given;
    let res = await this.send(method, path, body, token, signal, bytes, audioLimit);
    // A 401 to an access token whose clock says it's good (its key was retired): one refresh and one retry.
    // A refresh that fails throws its own auth_required, which says to run `termag login`.
    if (res.res.status === 401 && source && token) {
      const again = await source({ rejected: token, signal });
      if (again && again !== token) res = await this.send(method, path, body, again, signal, bytes, audioLimit);
    }
    return res;
  }

  /**
   * The response and its whole body, read under one timeout and the caller's signal: a server or
   * network that stalls after the headers is cut there too.
   */
  private async send(method: string, path: string, body: unknown, token: string | null, signal?: AbortSignal, bytes?: Uint8Array, audioLimit?: number): Promise<{ res: Response; text: string; audio?: Buffer }> {
    if (signal?.aborted) throw new CliError('failed', REQUEST_CANCELLED);
    const req: { url: string; headers: Record<string, string>; body?: string | Blob } = cliRequest(this.opts.host, method, path, body, token);
    if (bytes) {
      req.headers['Content-Type'] = 'application/octet-stream';
      req.body = new Blob([new Uint8Array(bytes)]);
    }

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    // Not AbortSignal.any: Node 20.0 to 20.2 lack it, and the CLI takes Node 20.
    const onAbort = () => ctl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await this.opts.fetch(req.url, {
        method,
        headers: req.headers,
        body: req.body,
        redirect: 'manual',
        signal: ctl.signal,
      });
      if (audioLimit !== undefined) {
        if (res.status === 202) {
          void res.body?.cancel().catch(() => {});
          return { res, text: '' };
        }
        const audio = res.status === 200 && res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'audio/wav';
        const result = await boundedBody(res, audio ? audioLimit : 16384);
        return audio ? { res, text: '', audio: result } : { res, text: result.toString('utf8') };
      }
      // A 204's body, and a redirect's, is never read.
      const text = res.status === 204 || (res.status >= 300 && res.status < 400) ? '' : await res.text();
      return { res, text };
    } catch (err) {
      if (err instanceof CliError) throw err;
      if (signal?.aborted) throw new CliError('failed', REQUEST_CANCELLED);
      if (ctl.signal.aborted) throw new CliError('timeout', `Timed out waiting for the orchestrator at ${this.opts.host}`);
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      throw new CliError('unreachable', `Can't reach the orchestrator at ${this.opts.host} (${cause?.code ?? cause?.message ?? (err as Error).message})`, undefined, undefined, undefined, false, { cause: err });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async decode<T>(res: Response, text: string): Promise<T> {
    if (res.status >= 300 && res.status < 400) {
      let where = '';
      try { where = ` to ${new URL(res.headers.get('location') ?? '').host}`; } catch { /* no usable location */ }
      throw new CliError('edge_auth',
        `${this.opts.host} redirected the CLI${where} for a browser sign-in: its edge does not let the CLI API through yet`, res.status);
    }
    if (res.status === 204) return undefined as T;
    const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
    let data: { error?: unknown; code?: unknown } | null = null;
    if (isJson && text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    // The ALB's jwt-validation action answers a bad or missing access token with an HTML 401.
    if (!data && res.status === 401) {
      throw new CliError('auth_required', `${this.opts.host} refused the CLI's credential; run \`termag login\``, res.status);
    }
    // A JSON-less 502/503/504 is the edge (nginx, the ALB) answering while the orchestrator restarts or
    // deploys: a blip to retry, not a host without the CLI API.
    if (!data && (res.status === 502 || res.status === 503 || res.status === 504)) {
      throw new CliError('unreachable', `${this.opts.host} is not answering right now (HTTP ${res.status}); the orchestrator may be restarting`, res.status);
    }
    if (!data) {
      throw new CliError('not_cli_enabled',
        `${this.opts.host} did not answer as a termag orchestrator with the CLI API (HTTP ${res.status}); it may predate the CLI`, res.status);
    }
    if (res.ok) return data as T;
    const message = typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
    // A lapsed or reused sign-in code (POST /token) needs a new login, not a different command line.
    const body = data as Record<string, unknown>;
    if (res.status === 401 || data.code === 'invalid_grant') throw new CliError('auth_required', message, res.status, body);
    if (res.status === 404) throw new CliError('not_found', message, res.status, body);
    if (res.status === 400) throw new CliError('usage', message, res.status, body);
    if (res.status === 403) throw new CliError('forbidden', message, res.status, body);
    if (data.code === 'github-required') throw new CliError('precondition', message, res.status, body);
    if (res.status === 409) throw new CliError('conflict', message, res.status, body);
    // A write refused because the file changed since it was read: exit 6.
    if (res.status === 412) throw new CliError('changed', message, res.status, body);
    // Permanent until a person acts (the space is full, history included, or the file is over 5 GiB): exit 7, retry: never.
    if (res.status === 413 && (data.code === 'quota_exceeded' || data.code === 'file_too_large')) throw new CliError('refused', message, res.status, body);
    // Transient, but only with backoff: exit 8, retry: backoff.
    if (res.status === 429 && data.code === 'rate_limited') {
      const after = (res.headers.get('retry-after') ?? '').trim();
      throw new CliError('throttled', message, res.status, body, after || undefined);
    }
    throw new CliError('failed', message, res.status, body);
  }
}

async function boundedBody(res: Response, limit: number): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, length);
      length += chunk.value.byteLength;
      if (length > limit) throw new CliError('failed', 'Orchestrator response exceeded the size limit');
      chunks.push(chunk.value);
    }
  } finally { void reader.cancel().catch(() => {}); }
}

export interface UserView {
  email: string;
  unixUsername: string;
  displayName: string;
}

export interface WhoamiResponse {
  user: UserView;
  credential:
    | { kind: 'device'; deviceName: string; expiresAt: string; maxExpiresAt: string }
    | { kind: 'box'; boxId: string | null };
}

export interface TokenResponse {
  /** The device token: the refresh token, never sent as a bearer. */
  token: string;
  tokenPrefix: string;
  accessToken: string;
  accessTokenExpiresIn: number;
  deviceName: string;
  user: UserView;
  expiresAt: string;
  maxExpiresAt: string;
}

export interface RefreshResponse {
  accessToken: string;
  accessTokenExpiresIn: number;
  expiresAt: string;
  maxExpiresAt: string;
}

export interface Box {
  id: string;
  name: string;
  addressable: boolean;
  kind: string;
  // Older orchestrators don't send the flavor; only the minimal flavor
  // surface reads it ('minimal' prefixes the create messages).
  flavor?: string;
  state: string;
  status: string;
  agentConnected: boolean;
  error: string | null;
  /** false: termag setup is off, so termag manages the box but sets nothing up on it. Absent from older orchestrators. */
  setupEnabled?: boolean;
  /** Every live project on the box; `label` names one termag manages ("space orchestrator for <space>"). */
  projects: Array<{ id: string; name: string; label?: string }>;
  /**
   * small, medium or large; `<vcpu>vcpu-<memory>gib` for a box sized by its repo's .termag/environment.json
   * requirements; null for a box launched as the orchestrator's configured type. Absent from older orchestrators.
   */
  size?: string | null;
  /** The EC2 type it launched as (or was resized to); null for older and external boxes. */
  instanceType?: string | null;
  /** Its current or last resize; null when it never had one. Absent from older orchestrators. */
  resize?: {
    to: string | null;
    from: string | null;
    /** resuming, stopping, resizing, starting while it runs; then ready, stopped or failed. */
    phase: string | null;
    running: boolean;
    startedAt: string | null;
    finishedAt: string | null;
    error: string | null;
    byAdmin: boolean;
    reason: string | null;
  } | null;
  /** The root disk in GB it was made with (50 to 300, else the configured default); null for older and external boxes. Absent from older orchestrators. */
  diskGiB?: number | null;
  /** Present while a disk grow runs, or when the volume grew but its file system step didn't finish. Absent from older orchestrators. */
  diskGrow?: { state: 'running' | 'unfinished'; toGb: number; error: string | null };
  /** Present when the box's disk is full (backend boxDiskFull.ts): one line, then the commands that unstick it, in order. */
  diskFull?: { usedPct: number | null; selfHeals: boolean | null; summary: string; steps: string[] };
}

export interface Project {
  id: string;
  name: string;
  ref: string;
  box: { id: string; name: string };
  provider: string | null;
  status: string;
  waitingReason: string | null;
  rateLimited: unknown;
  workstreams: string[];
}
