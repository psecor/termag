import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Api, type TokenResponse } from './api.js';
import { CliError } from './errors.js';
import { loginPage } from './loginPage.js';

export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** os.hostname() made acceptable to the orchestrator (1-64 of [A-Za-z0-9._ -], alphanumeric first). */
export function deviceNameFrom(hostname: string): string {
  const cleaned = hostname.replace(/[^A-Za-z0-9._ -]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64).trim();
  return cleaned || 'device';
}

export function authorizeUrl(host: string, p: { port: number; state: string; challenge: string; deviceName: string }): string {
  const q = new URLSearchParams({
    port: String(p.port),
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    device_name: p.deviceName,
  });
  return `${host}/auth/cli/authorize?${q.toString()}`;
}

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

// A closed browser must not discard an exchange result; an open one needs the page flushed first.
function finishPage(response: ServerResponse, status: number, html: string, settled: () => void): void {
  if (response.destroyed) { settled(); return; }
  response.once('close', settled);
  response.once('error', settled);
  response.writeHead(status, PAGE_HEADERS).end(html, settled);
}

interface Callback {
  port: number;
  result: Promise<TokenResponse>;
  close: () => void;
}

/**
 * Listen on 127.0.0.1 for the browser's redirect. Only a callback carrying our
 * `state` settles it; anything else is answered and ignored, so a stray or
 * forged request can neither finish nor cancel the login.
 */
export async function listenForCallback(state: string, timeoutMs: number, exchangeCode: (code: string) => Promise<TokenResponse>): Promise<Callback> {
  let settle!: { resolve: (token: TokenResponse) => void; reject: (err: unknown) => void };
  const result = new Promise<TokenResponse>((resolve, reject) => { settle = { resolve, reject }; });
  let exchanging = false;
  // The browser can settle this before the caller awaits it.
  result.catch(() => {});
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404, PAGE_HEADERS).end(loginPage({ title: 'Not found', message: 'This is the termag CLI sign-in listener.' }));
      return;
    }
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400, PAGE_HEADERS).end(loginPage({ title: 'Sign-in link mismatch',
        message: 'This approval was for a different sign-in link than the one termag login is waiting for. ' +
        'Open the link termag login printed most recently, without editing it.' }));
      return;
    }
    if (exchanging) {
      res.writeHead(409, PAGE_HEADERS).end(loginPage({ title: 'Sign-in in progress',
        message: 'Return to your terminal to check your sign-in status.', tone: 'neutral' }));
      return;
    }
    if (url.searchParams.get('error') === 'not_allowed') {
      res.writeHead(200, PAGE_HEADERS).end(loginPage({ title: 'No access to termag yet',
        message: 'This account doesn\'t have access to termag yet. Ask a termag admin to add it, then run termag login again.' }));
      settle.reject(new CliError('auth_required',
        'This account doesn\'t have access to termag yet. Ask a termag admin to add it, then run termag login again'));
      return;
    }
    if (url.searchParams.get('error')) {
      res.writeHead(200, PAGE_HEADERS).end(loginPage({ title: 'Sign-in cancelled',
        message: 'Run termag login when you\'re ready to try again.', tone: 'neutral' }));
      settle.reject(new CliError('auth_required', 'Sign-in was cancelled in the browser'));
      return;
    }
    const code = url.searchParams.get('code');
    if (!code) {
      res.writeHead(400, PAGE_HEADERS).end(loginPage({ title: 'Missing code', message: 'Run termag login again.' }));
      return;
    }
    exchanging = true;
    clearTimeout(timer);
    void Promise.resolve().then(() => exchangeCode(code)).then((token) => {
      if (typeof token?.token !== 'string' || !token.token.trim() ||
          typeof token?.user?.email !== 'string' || !token.user.email.trim()) {
        throw new CliError('failed', 'termag returned an incomplete sign-in response. Try signing in again.');
      }
      finishPage(res, 200, loginPage({ title: 'Signed in to termag', message: 'Connected as',
        email: token.user.email, tone: 'success' }), () => settle.resolve(token));
    }).catch((error: unknown) => {
      if (res.headersSent) { settle.reject(error); return; }
      finishPage(res, 502, loginPage({ title: 'Sign-in couldn\'t finish',
        message: 'Check your terminal for details, then run termag login again.' }), () => settle.reject(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const timer = setTimeout(() => {
    settle.reject(new CliError('timeout', 'Timed out waiting for the browser sign-in; run `termag login` again'));
  }, timeoutMs);
  timer.unref();
  return {
    port: (server.address() as AddressInfo).port,
    result,
    close: () => {
      clearTimeout(timer);
      server.closeAllConnections?.();
      server.close();
    },
  };
}

export interface LoginDeps {
  host: string;
  deviceName: string;
  fetch: typeof fetch;
  openBrowser: (url: string) => void;
  notify: (line: string) => void;
  timeoutMs?: number;
  /**
   * On a box, its own credential: sent with the code exchange so the
   * orchestrator records the sign-in as made on that box (its token is one
   * every process there can read; some routes are narrower for it).
   */
  boxToken?: string;
}

/** Browser-loopback sign-in with PKCE. Only call this with a terminal attached. */
export async function browserLogin(deps: LoginDeps): Promise<TokenResponse> {
  const state = randomBytes(16).toString('base64url');
  const { verifier, challenge } = pkcePair();
  const api = new Api({ host: deps.host, token: null, fetch: deps.fetch });
  let exchangeStarted = false;
  const callback = await listenForCallback(state, deps.timeoutMs ?? LOGIN_TIMEOUT_MS, (code) => {
    exchangeStarted = true;
    return api.request<TokenResponse>('POST', '/token', {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      ...(deps.boxToken ? { box_token: deps.boxToken } : {}),
    });
  });
  try {
    const url = authorizeUrl(deps.host, { port: callback.port, state, challenge, deviceName: deps.deviceName });
    deps.notify('Opening your browser to sign in. If it does not open, visit:');
    deps.notify(`  ${url}`);
    deps.openBrowser(url);
    return await callback.result.catch((err: unknown) => {
      if (exchangeStarted || !(err instanceof CliError) || err.code !== 'timeout') throw err;
      // An ALB/identity-provider failure never reaches the loopback listener.
      // A timeout alone cannot tell us what the browser showed.
      deps.notify(`Open ${deps.host} and check that web sign-in works.`);
      throw new CliError('timeout', 'Timed out waiting for the browser sign-in. Once web sign-in works, run `termag login` again and approve the new link.');
    });
  } finally {
    callback.close();
  }
}
