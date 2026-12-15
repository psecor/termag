import { createHash } from 'node:crypto';
import { get, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parseCommandLine } from './args.js';
import { DEFAULT_HOST, baseUrlFromAgentUrl, findBoxCredential, normalizeHost, resolveTarget } from './config.js';
import { authorizeUrl, browserLogin, deviceNameFrom, listenForCallback, pkcePair } from './login.js';
import { formatDate, table } from './output.js';
import { VERSION } from './version.js';
import type { TokenResponse } from './api.js';

function holdPageResponse() {
  const originalEnd = ServerResponse.prototype.end;
  let capture!: (page: { response: ServerResponse; send: () => void }) => void;
  const pending = new Promise<{ response: ServerResponse; send: () => void }>((resolve) => { capture = resolve; });
  const spy = vi.spyOn(ServerResponse.prototype, 'end').mockImplementation(function (
    this: ServerResponse, chunk: unknown, encoding: BufferEncoding | (() => void), callback?: () => void,
  ) {
    const response = this;
    if (response.statusCode !== 200) {
      return originalEnd.call(response, chunk, typeof encoding === 'string' ? encoding : 'utf8', typeof encoding === 'function' ? encoding : callback);
    }
    capture({ response, send: () => {
      originalEnd.call(response, chunk, typeof encoding === 'string' ? encoding : 'utf8', typeof encoding === 'function' ? encoding : callback);
    } });
    return this;
  });
  return { pending, restore: () => spy.mockRestore() };
}

describe('parseCommandLine', () => {
  it('resolves grouped commands, aliases and global flags anywhere', () => {
    expect(parseCommandLine(['box', 'ls', '--json'])).toMatchObject({ command: 'box list', json: true });
    expect(parseCommandLine(['--host', 'localhost:3040', 'project', 'list'])).toMatchObject({ command: 'project list', host: 'localhost:3040' });
    expect(parseCommandLine(['login', '--device', 'mbp'])).toMatchObject({ command: 'login', options: { device: 'mbp' } });
    expect(parseCommandLine(['help', 'project', 'ls'])).toMatchObject({ help: true, command: 'project list' });
  });

  it('refuses options that belong to another command', () => {
    expect(() => parseCommandLine(['whoami', '--device', 'x'])).toThrow(/not an option of `termag whoami`/);
    expect(() => parseCommandLine(['--nope'])).toThrow();
  });
});

describe('normalizeHost', () => {
  it.each([
    ['localhost:3040', 'http://localhost:3040/termag'],
    ['127.0.0.1:3040/termag/', 'http://127.0.0.1:3040/termag'],
    ['termag.example', 'https://termag.example/termag'],
    ['https://termag.example/custom', 'https://termag.example/custom'],
    [DEFAULT_HOST, DEFAULT_HOST],
  ])('%s → %s', (input, expected) => {
    expect(normalizeHost(input)).toBe(expected);
  });

  it('rejects other schemes and embedded credentials', () => {
    expect(() => normalizeHost('ftp://x')).toThrow();
    expect(() => normalizeHost('https://u:p@x')).toThrow();
  });
});

describe('box credentials', () => {
  const files = (map: Record<string, string>) => (p: string) => map[p] ?? null;
  const home = '/home/zane';
  const boxConfig = '/home/zane/src/termag/agent/agent.config.json';

  it('derives the orchestrator from the agent URL', () => {
    expect(baseUrlFromAgentUrl('ws://10.0.0.5:3040/termag/ws/agent')).toBe('http://10.0.0.5:3040/termag');
    expect(baseUrlFromAgentUrl('wss://termag.example/termag/ws/agent')).toBe('https://termag.example/termag');
  });

  it('finds a real agent token and skips the example placeholder', () => {
    expect(findBoxCredential({}, home, files({ [boxConfig]: JSON.stringify({ termag_url: 'ws://h:3040/termag/ws/agent', token: 'paste-your-agent-token-here' }) }))).toBeNull();
    expect(findBoxCredential({}, home, files({ [boxConfig]: JSON.stringify({ termag_url: 'ws://h:3040/termag/ws/agent', token: 'tmag_x' }) })))
      .toEqual({ host: 'http://h:3040/termag', token: 'tmag_x', path: boxConfig });
  });

  it('offers the box token only to its own orchestrator', () => {
    const read = files({ [boxConfig]: JSON.stringify({ server_url: 'ws://h:3040/termag/ws/agent', token: 'tmag_x' }) });
    expect(resolveTarget(undefined, {}, home, read)).toMatchObject({ host: 'http://h:3040/termag', source: 'box', box: { token: 'tmag_x' } });
    expect(resolveTarget('https://other.example', {}, home, read)).toMatchObject({ source: 'flag', box: null });
    expect(resolveTarget(undefined, {}, home, files({}))).toEqual({ host: DEFAULT_HOST, source: 'default', box: null });
    expect(resolveTarget(undefined, { TERMAG_URL: 'localhost:3040' }, home, files({}))).toMatchObject({ host: 'http://localhost:3040/termag', source: 'env' });
  });
});

describe('login helpers', () => {
  const token: TokenResponse = {
    token: 'test-device-token', tokenPrefix: 'test', accessToken: 'test-access-token', accessTokenExpiresIn: 3600,
    user: { email: 'user<"&>@termag.local', unixUsername: 'user', displayName: 'Test User' },
    deviceName: 'test', expiresAt: '2030-01-01', maxExpiresAt: '2030-02-01',
  };
  it('makes an S256 PKCE pair', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
  });

  it('sanitizes the hostname into a device name', () => {
    expect(deviceNameFrom('zane-mbp.local')).toBe('zane-mbp.local');
    expect(deviceNameFrom('--weird/host:name')).toBe('weird-host-name');
    expect(deviceNameFrom('!!!')).toBe('device');
    expect(deviceNameFrom('x'.repeat(100))).toHaveLength(64);
  });

  it('builds the authorize URL under the orchestrator base path', () => {
    const url = new URL(authorizeUrl('https://t.example/termag', { port: 50000, state: 's'.repeat(22), challenge: 'c', deviceName: 'mbp' }));
    expect(url.pathname).toBe('/termag/auth/cli/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ port: '50000', code_challenge_method: 'S256', device_name: 'mbp' });
  });

  it('ignores callbacks with the wrong state and resolves on the right one', async () => {
    const exchanged: string[] = [];
    const cb = await listenForCallback('right-state-value', 5000, async (code) => {
      exchanged.push(code);
      return token;
    });
    try {
      const base = `http://127.0.0.1:${cb.port}/callback`;
      const wrong = await fetch(`${base}?code=evil&state=wrong`);
      expect(wrong.status).toBe(400);
      expect(await wrong.text()).toContain('Sign-in link mismatch');
      expect((await fetch(`${base}?error=access_denied&state=wrong`)).status).toBe(400);
      expect((await fetch(`http://127.0.0.1:${cb.port}/favicon.ico`)).status).toBe(404);
      expect(exchanged).toEqual([]);
      const ok = await fetch(`${base}?code=good&state=right-state-value`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(exchanged).toEqual(['good']);
      expect(await ok.text()).toContain('user&lt;&quot;&amp;&gt;@termag.local');
      await expect(cb.result).resolves.toBe(token);
    } finally {
      cb.close();
    }
  });

  it('lets an approved exchange finish after the browser-wait deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let started!: () => void;
    const exchangeStarted = new Promise<void>((resolve) => { started = resolve; });
    let finish!: (value: TokenResponse) => void;
    const exchanged = new Promise<TokenResponse>((resolve) => { finish = resolve; });
    const cb = await listenForCallback('state', 1000, () => { started(); return exchanged; });
    try {
      await vi.advanceTimersByTimeAsync(999);
      const response = fetch(`http://127.0.0.1:${cb.port}/callback?state=state&code=good`);
      await exchangeStarted;
      await vi.advanceTimersByTimeAsync(1);
      finish(token);
      await (await response).text();
      await expect(cb.result).resolves.toBe(token);
    } finally { cb.close(); vi.useRealTimers(); }
  });

  it("says so when termag refuses the account", async () => {
    const cb = await listenForCallback('right-state-value', 5000, async () => token);
    try {
      const page = await fetch(`http://127.0.0.1:${cb.port}/callback?error=not_allowed&state=right-state-value`);
      expect(await page.text()).toContain('No access to termag yet');
      await expect(cb.result).rejects.toThrow("doesn't have access to termag yet");
    } finally {
      cb.close();
    }
  });

  it('rejects when the browser cancels', async () => {
    const cb = await listenForCallback('right-state-value', 5000, async () => token);
    try {
      await fetch(`http://127.0.0.1:${cb.port}/callback?error=access_denied&state=right-state-value`);
      await expect(cb.result).rejects.toMatchObject({ code: 'auth_required' });
    } finally {
      cb.close();
    }
  });

  it('returns an error page for a failed exchange', async () => {
    const error = new Error('Code expired');
    const cb = await listenForCallback('state', 5000, async () => { throw error; });
    try {
      const response = await fetch(`http://127.0.0.1:${cb.port}/callback?state=state&code=good`);
      expect(response.status).toBe(502);
      await expect(cb.result).rejects.toBe(error);
    } finally { cb.close(); }
  });

  it.each([
    ['missing user', {}],
    ['missing token', { user: token.user }],
    ['blank token', { ...token, token: ' ' }],
    ['non-string token', { ...token, token: 123 }],
    ['missing email', { ...token, user: {} }],
    ['blank email', { ...token, user: { ...token.user, email: ' ' } }],
    ['non-string email', { ...token, user: { ...token.user, email: 123 } }],
  ])('refuses an incomplete sign-in response: %s', async (_name, payload) => {
    const cb = await listenForCallback('state', 5000, async () => payload as TokenResponse);
    try {
      const response = await fetch(`http://127.0.0.1:${cb.port}/callback?state=state&code=good`);
      expect(response.status).toBe(502);
      await expect(cb.result).rejects.toMatchObject({ code: 'failed', message: 'termag returned an incomplete sign-in response. Try signing in again.' });
    } finally { cb.close(); }
  });

  it('flushes the page before closing when opening the browser returns immediately', async () => {
    const held = holdPageResponse();
    let opened!: (url: string) => void;
    const launch = new Promise<string>((resolve) => { opened = resolve; });
    try {
      const login = browserLogin({ host: 'http://termag.test', deviceName: 'test', fetch: async () => Response.json(token), notify: () => {}, openBrowser: opened });
      const authorize = new URL(await launch);
      const page = fetch(`http://127.0.0.1:${authorize.searchParams.get('port')}/callback?state=${authorize.searchParams.get('state')}&code=good`);
      void page.catch(() => {});
      const pending = await held.pending;
      // A second request proves teardown has not run while the success response is held.
      expect((await fetch(`http://127.0.0.1:${authorize.searchParams.get('port')}/callback?state=wrong`)).status).toBe(400);
      pending.send();
      const response = await page;
      expect(response.status).toBe(200);
      expect((await response.text()).trimEnd()).toMatch(/<\/html>$/);
      await expect(login).resolves.toEqual(token);
    } finally { held.restore(); }
  });

  it.each(['close', 'error'] as const)('keeps the token when a response emits %s during writing', async (event) => {
    const held = holdPageResponse();
    const cb = await listenForCallback('state', 5000, async () => token);
    const request = get(`http://127.0.0.1:${cb.port}/callback?state=state&code=good`);
    request.on('error', () => {});
    let observed: TokenResponse | undefined;
    void cb.result.then(value => { observed = value; });
    try {
      const pending = await held.pending;
      expect(pending.response.destroyed).toBe(false);
      if (event === 'close') {
        const closed = new Promise<void>((resolve) => pending.response.once('close', resolve));
        request.destroy();
        await closed;
      } else {
        pending.response.emit('error', new Error('Write failed'));
        await Promise.resolve();
      }
      expect(observed).toBe(token);
    } finally { request.destroy(); cb.close(); held.restore(); }
  });

  it.each([false, true])('finishes the exchange if the browser disconnects (failed: %s)', async (failed) => {
    let started!: () => void;
    const start = new Promise<void>((resolve) => { started = resolve; });
    let resolve!: (value: TokenResponse) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<TokenResponse>((res, rej) => { resolve = res; reject = rej; });
    const error = new Error('Code expired');
    const cb = await listenForCallback('state', 1000, () => { started(); return result; });
    try {
      const base = `http://127.0.0.1:${cb.port}/callback`;
      const request = get(`${base}?state=state&code=good`);
      request.on('error', () => {});
      await start;
      expect((await fetch(`${base}?state=state&code=duplicate`)).status).toBe(409);
      const closed = once(request, 'close').catch(() => {});
      request.destroy();
      await closed;
      await fetch(`${base}?state=wrong`);
      if (failed) reject(error);
      else resolve(token);
      if (failed) await expect(cb.result).rejects.toBe(error);
      else await expect(cb.result).resolves.toBe(token);
    } finally { cb.close(); }
  });
});

describe('output', () => {
  it('aligns columns without trailing padding', () => {
    expect(table(['A', 'BB'], [['xxx', 'y'], ['z', '']])).toBe('A    BB\nxxx  y\nz');
  });

  it('formats dates in UTC', () => {
    expect(formatDate('2026-10-02T14:05:59.000Z')).toBe('2026-10-02 14:05 UTC');
    expect(formatDate(null)).toBe('-');
  });
});

describe('version', () => {
  it('matches package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});
