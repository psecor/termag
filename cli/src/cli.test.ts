import { connect, constants as h2, createServer as createHttp2Server } from 'node:http2';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from './context.js';
import { DEFAULT_HOST } from './config.js';
import { run } from './main.js';
import { startFakeOrchestrator, type FakeOrchestrator } from './test/fakeOrchestrator.js';

let home: string;
let orch: FakeOrchestrator;
let out: string[];
let err: string[];
let opened: string[];

function ctx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    env: { TERMAG_URL: orch.host },
    home,
    hostname: 'zane-mbp.local',
    interactive: true,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    fetch: globalThis.fetch,
    // The "browser": follow the authorize redirect to the CLI's loopback, as a real one would.
    openBrowser: (url) => { opened.push(url); void fetch(url).catch(() => {}); },
    readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
    loginTimeoutMs: 5000,
    ...overrides,
  };
}

const credsFile = () => join(home, '.config', 'termag', 'credentials.json');
const allOutput = () => [...out, ...err].join('\n');
const deviceTokens = () => [...orch.tokens.keys()];

async function resetHttp2Request(code: number, body: string): Promise<never> {
  const server = createHttp2Server();
  server.on('stream', stream => {
    stream.on('error', () => {});
    stream.close(code);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP/2 test address');
  const session = connect(`http://127.0.0.1:${address.port}`);
  try {
    const cause = await new Promise<Error>((resolve, reject) => {
      session.once('error', reject);
      const request = session.request({ ':method': 'POST', ':path': '/demo-voice/requests' });
      request.once('error', resolve);
      request.once('response', () => reject(new Error('Expected an HTTP/2 reset')));
      request.end(body);
    });
    throw new TypeError('fetch failed', { cause });
  } finally {
    session.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'termag-cli-test-'));
  orch = await startFakeOrchestrator();
  out = [];
  err = [];
  opened = [];
});

afterEach(async () => {
  await orch.close();
  rmSync(home, { recursive: true, force: true });
});

it('uses the box for voice in shell, chat and Ask even with a cached device login', async () => {
  expect(await run(['login'], ctx())).toBe(0);
  writeAgentConfig(`${orch.host}/ws/agent`, 'tmag_fixture_box');
  const calls: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    calls.push({ bearer: new Headers(init?.headers).get('authorization'), ...JSON.parse(String(init?.body)) });
    return Response.json({ eligible: true, direct: true });
  };
  const argv = ['demo-voice', 'eligibility', '--json'];
  for (const kind of ['', 'chat', 'ask']) {
    const context = kind === 'chat' ? 'a'.repeat(32) : undefined;
    const env = { TERMAG_URL: orch.host, TERMAG_SESSION_KIND: kind, TERMAG_DEMO_VOICE_CONTEXT: context };
    expect(await run(argv, ctx({ env, fetch }))).toBe(0);
    expect(out.at(-1)).toBe('{"eligible":true,"direct":true}');
    expect(calls.at(-1)).toEqual({ bearer: 'Bearer tmag_fixture_box', direct: true, ...(context ? { context } : {}) });
  }
  expect(await run(argv, ctx({ env: { TERMAG_URL: orch.host, TERMAG_DEMO_VOICE_CONTEXT: 'demo_voice_disabled_for_this_job' }, fetch }))).toBe(0);
  expect(out.at(-1)).toBe('{"eligible":false}');
  expect(calls).toHaveLength(3);
});

describe('termag demo-voice narrate', () => {
  it('checks explicit language support before staging the script', async () => {
    writeAgentConfig(`${orch.host}/ws/agent`, 'tmag_fixture_box');
    const script = join(home, 'scene.txt');
    const output = join(home, 'scene.wav');
    writeFileSync(script, '設定を開いて、変更を確認します。');
    const calls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const endpoint = new URL(String(input)).pathname.split('/').at(-1)!;
      calls.push(endpoint);
      expect(JSON.parse(String(init?.body))).toMatchObject({ language: 'ja' });
      return Response.json({ eligible: true, direct: true });
    };
    expect(await run(['demo-voice', 'narrate', '--language', ' JA ', '--text-file', script, '--output', output], ctx({ fetch }))).not.toBe(0);
    expect(calls).toEqual(['eligibility']);
  });

  it('requires direct narration for the automatic recipe even with a legacy sender selector', async () => {
    writeAgentConfig(`${orch.host}/ws/agent`, 'tmag_fixture_box');
    const script = join(home, 'scene.txt');
    const output = join(home, 'scene.wav');
    writeFileSync(script, 'A fixture scene.');
    const context = 'a'.repeat(32);
    const calls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const endpoint = new URL(String(input)).pathname.split('/').at(-1)!;
      calls.push(endpoint);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tmag_fixture_box');
      if (endpoint === 'requests') {
        expect(JSON.parse(String(init?.body))).toMatchObject({ context, direct: true });
        return Response.json({ error: 'Box is now shared.', code: 'forbidden' }, { status: 403 });
      }
      return new Response(null, { status: 204 });
    };
    expect(await run(['demo-voice', 'narrate', '--direct', '--text-file', script, '--output', output],
      ctx({ env: { TERMAG_URL: orch.host, TERMAG_SESSION_KIND: 'chat', TERMAG_DEMO_VOICE_CONTEXT: context }, fetch }))).not.toBe(0);
    expect(calls).toEqual(['requests', 'cancel']);
  });

  it('cancels a staged narration when the approval response is lost', async () => {
    expect(await run(['login'], ctx())).toBe(0);
    const script = join(home, 'scene.txt');
    const output = join(home, 'scene.wav');
    writeFileSync(script, 'A fixture scene.');
    writeFileSync(output, 'previous');
    let stagingClaim: string | undefined;
    let cancelled: string | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/demo-voice/requests')) {
        stagingClaim = JSON.parse(String(init?.body)).stagingClaim;
        throw new TypeError('fixture relay lost the staging response');
      }
      if (path.endsWith('/demo-voice/cancel')) {
        cancelled = JSON.parse(String(init?.body)).claim;
        return new Response(null, { status: 204 });
      }
      return globalThis.fetch(input, init);
    };
    expect(await run(['demo-voice', 'narrate', '--text-file', script, '--output', output], ctx({ fetch }))).not.toBe(0);
    expect(stagingClaim).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(cancelled).toBe(stagingClaim);
    expect(readFileSync(output, 'utf8')).toBe('previous');
  });

  it('collects beyond the old overall wait limit', async () => {
    expect(await run(['login'], ctx())).toBe(0);
    const script = join(home, 'scene.txt');
    const output = join(home, 'scene.wav');
    writeFileSync(script, 'A slow fixture scene.');
    const wav = Buffer.alloc(44);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVE', 8);
    let advanced = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/demo-voice/requests')) {
        // Advance the overall clock after staging finishes and the first poll is waiting.
        setImmediate(() => { vi.advanceTimersByTime(621_000); advanced = true; });
        return Response.json({ direct: true, claim: JSON.parse(String(init?.body)).stagingClaim }, { status: 202 });
      }
      if (path.endsWith('/demo-voice/collect')) {
        expect(advanced).toBe(true);
        return JSON.parse(String(init?.body)).received
          ? new Response(null, { status: 204 })
          : new Response(new Uint8Array(wav), { headers: { 'Content-Type': 'audio/wav' } });
      }
      if (path.endsWith('/demo-voice/cancel')) return new Response(null, { status: 204 });
      return globalThis.fetch(input, init);
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await run(['demo-voice', 'narrate', '--text-file', script, '--output', output], ctx({ fetch, pollIntervalMs: 20 }))).toBe(0);
      expect(readFileSync(output)).toEqual(wav);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers a lost start response and retries an interrupted WAV without starting again', async () => {
    expect(await run(['login'], ctx())).toBe(0);
    const script = join(home, 'scene.txt');
    const output = join(home, 'scene.wav');
    const text = '設定を開いて、変更を確認します。\n';
    writeFileSync(script, text);
    writeFileSync(output, 'previous');
    const wav = Buffer.alloc(44);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVE', 8);
    let polls = 0;
    let starts = 0;
    let stagingClaim: string;
    let savedAtConfirmation: Buffer | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/demo-voice/eligibility')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ language: 'ja' });
        return Response.json({ eligible: true, direct: true, language: 'ja', source: 'es' });
      }
      if (path.endsWith('/demo-voice/requests')) {
        starts++;
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ text, language: 'ja', receipt: true, direct: true, stagingClaim: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/) });
        stagingClaim = body.stagingClaim;
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      }
      if (path.endsWith('/demo-voice/collect')) {
        const body = JSON.parse(String(init?.body));
        expect(body.claim).toBe(stagingClaim);
        if (body.received) {
          savedAtConfirmation = readFileSync(output);
          return new Response(null, { status: 204 });
        }
        expect(readFileSync(output, 'utf8')).toBe('previous');
        const headers = { 'Content-Type': 'audio/wav' };
        if (++polls === 1) {
          let sent = false;
          return new Response(new ReadableStream({
            pull(controller) {
              if (sent) controller.error(new Error('fixture connection interrupted'));
              else { controller.enqueue(new Uint8Array(wav.subarray(0, 12))); sent = true; }
            },
          }), { headers });
        }
        return new Response(new Uint8Array(wav), { headers });
      }
      return globalThis.fetch(input, init);
    };
    expect(await run(['demo-voice', 'narrate', '--language', 'JA', '--text-file', script, '--output', output], ctx({ fetch, pollIntervalMs: 1 }))).toBe(0);
    expect(starts).toBe(1);
    expect(polls).toBe(2);
    expect(savedAtConfirmation).toEqual(wav);
    expect(statSync(output).mode & 0o777).toBe(0o600);
  });

  it.each(['ERR_HTTP2_STREAM_ERROR', 'UND_ERR_INFO'])(
    'recovers a start lost to an HTTP/2 stream reset reported as %s',
    async (code) => {
      expect(await run(['login'], ctx())).toBe(0);
      const script = join(home, 'scene.txt');
      const output = join(home, 'scene.wav');
      const text = '設定を開いて、変更を確認します。\n';
    writeFileSync(script, text);
      writeFileSync(output, 'previous');
      const wav = Buffer.alloc(44);
      wav.write('RIFF');
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVE', 8);
      let polls = 0;
      let starts = 0;
      let stagingClaim: string;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/demo-voice/eligibility')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ language: 'ja' });
        return Response.json({ eligible: true, direct: true, language: 'ja', source: 'es' });
      }
      if (path.endsWith('/demo-voice/requests')) {
          starts++;
          stagingClaim = JSON.parse(String(init?.body)).stagingClaim;
          if (code === 'ERR_HTTP2_STREAM_ERROR') return resetHttp2Request(h2.NGHTTP2_INTERNAL_ERROR, String(init?.body));
          throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
        }
        if (path.endsWith('/demo-voice/collect')) {
          const body = JSON.parse(String(init?.body));
          expect(body.claim).toBe(stagingClaim);
          if (body.received) return new Response(null, { status: 204 });
          polls++;
          return new Response(new Uint8Array(wav), { headers: { 'Content-Type': 'audio/wav' } });
        }
        return globalThis.fetch(input, init);
      };
      expect(await run(['demo-voice', 'narrate', '--language', 'JA', '--text-file', script, '--output', output], ctx({ fetch, pollIntervalMs: 1 }))).toBe(0);
      expect(starts).toBe(1);
      expect(polls).toBeGreaterThanOrEqual(1);
      expect(readFileSync(output)).toEqual(wav);
    },
  );

  it.each([
    { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' },
    { code: 'ERR_HTTP2_STREAM_ERROR', message: 'Stream closed with error code NGHTTP2_REFUSED_STREAM' },
  ])('surfaces a refusal ($code) instead of collecting a lost response', async (cause) => {
    expect(await run(['login'], ctx())).toBe(0);
    const script = join(home, 'scene.txt');
    const output = join(home, 'scene.wav');
    const text = '設定を開いて、変更を確認します。\n';
    writeFileSync(script, text);
    writeFileSync(output, 'previous');
    let polls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/demo-voice/eligibility')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ language: 'ja' });
        return Response.json({ eligible: true, direct: true, language: 'ja', source: 'es' });
      }
      if (path.endsWith('/demo-voice/requests')) {
        if (cause.code === 'ERR_HTTP2_STREAM_ERROR') return resetHttp2Request(h2.NGHTTP2_REFUSED_STREAM, String(init?.body));
        throw Object.assign(new TypeError('fetch failed'), { cause });
      }
      if (path.endsWith('/demo-voice/collect')) { polls++; return Response.json({ error: 'polled a start that never landed' }, { status: 500 }); }
      if (path.endsWith('/demo-voice/cancel')) return new Response(null, { status: 204 });
      return globalThis.fetch(input, init);
    };
    expect(await run(['demo-voice', 'narrate', '--language', 'JA', '--text-file', script, '--output', output], ctx({ fetch, pollIntervalMs: 1 }))).not.toBe(0);
    expect(polls).toBe(0);
    expect(allOutput()).toContain(cause.code);
    expect(readFileSync(output, 'utf8')).toBe('previous');
  });

  it('surfaces a TLS handshake failure instead of treating the start as a lost response', async () => {
    expect(await run(['login'], ctx())).toBe(0);
    const script = join(home, 'scene.txt');
    const output = join(home, 'scene.wav');
    writeFileSync(script, 'A fixture scene.\n');
    writeFileSync(output, 'previous');
    let polls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/demo-voice/requests')) {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } });
      }
      if (path.endsWith('/demo-voice/collect')) { polls++; return Response.json({ error: 'polled a start that never landed' }, { status: 500 }); }
      if (path.endsWith('/demo-voice/cancel')) return new Response(null, { status: 204 });
      return globalThis.fetch(input, init);
    };
    expect(await run(['demo-voice', 'narrate', '--text-file', script, '--output', output], ctx({ fetch, pollIntervalMs: 1 }))).not.toBe(0);
    expect(polls).toBe(0);
    expect(allOutput()).toContain('DEPTH_ZERO_SELF_SIGNED_CERT');
    expect(readFileSync(output, 'utf8')).toBe('previous');
  });
});

describe('termag login', () => {
  it('signs in through the browser and stores the token owner-only', async () => {
    expect(await run(['login'], ctx())).toBe(0);
    expect(opened).toHaveLength(1);
    const authorize = new URL(opened[0]);
    expect(authorize.pathname).toBe('/termag/auth/cli/authorize');
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('device_name')).toBe('zane-mbp.local');
    expect(out.join('\n')).toContain('Signed in to');
    expect(out.join('\n')).toContain('alice@example.com');

    const [token] = deviceTokens();
    const stored = JSON.parse(readFileSync(credsFile(), 'utf8'));
    expect(stored.hosts[orch.host].token).toBe(token);
    const [accessToken] = orch.accessTokens.keys();
    expect(stored.hosts[orch.host].accessToken).toBe(accessToken);
    expect(Date.parse(stored.hosts[orch.host].accessTokenExpiresAt) - Date.now()).toBeGreaterThan(3500_000);
    expect(statSync(credsFile()).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, '.config', 'termag')).mode & 0o777).toBe(0o700);
    expect(allOutput()).not.toContain(token);
    expect(allOutput()).not.toContain(accessToken);
  });

  it('exits 4, not as a usage error, when the orchestrator refuses the sign-in code', async () => {
    orch.override.set('/api/cli/v1/token', (res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: 'Invalid or expired code; run `termag login` again', code: 'invalid_grant' }));
    });
    expect(await run(['login'], ctx())).toBe(4);
    expect(err.join('\n')).toContain('Invalid or expired code');
  });

  it('uses --device as the device name', async () => {
    expect(await run(['login', '--device', 'work laptop'], ctx())).toBe(0);
    expect(new URL(opened[0]).searchParams.get('device_name')).toBe('work laptop');
  });

  it('never opens a browser without a terminal', async () => {
    expect(await run(['login'], ctx({ interactive: false }))).toBe(4);
    expect(opened).toHaveLength(0);
    expect(err.join('\n')).toMatch(/needs a person at a terminal/);
  });

  it('times out with web sign-in guidance for a custom host and closes the callback', async () => {
    const code = await run(['login'], ctx({ openBrowser: (u) => { opened.push(u); }, loginTimeoutMs: 200 }));
    expect(code).toBe(5);
    expect(err.join('\n')).toContain(`Open ${orch.host}`);
    expect(existsSync(credsFile())).toBe(false);
    const port = new URL(opened[0]).searchParams.get('port');
    await expect(fetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow();
  });

  it('preserves the orchestrator timeout after browser approval', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let started!: () => void;
    const exchangeStarted = new Promise<void>((resolve) => { started = resolve; });
    try {
      const attempt = run(['login'], ctx({
        loginTimeoutMs: 60_000,
        fetch: async (_url, init) => {
          started();
          return new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('Request aborted')), { once: true });
          });
        },
      }));
      await exchangeStarted;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await attempt).toBe(5);
      expect(err.join('\n')).toContain(`Timed out waiting for the orchestrator at ${orch.host}`);
      expect(err.join('\n')).not.toContain('Once web sign-in works');
    } finally { vi.useRealTimers(); }
  });

  it('preserves browser cancellation as an auth error instead of timeout guidance', async () => {
    let browser: Promise<Response> | undefined;
    const code = await run(['login'], ctx({
      env: { TERMAG_URL: DEFAULT_HOST },
      openBrowser: (u) => {
        opened.push(u);
        const authorize = new URL(u);
        const callback = new URL(`http://127.0.0.1:${authorize.searchParams.get('port')}/callback`);
        callback.searchParams.set('state', authorize.searchParams.get('state')!);
        callback.searchParams.set('error', 'access_denied');
        browser = fetch(callback);
      },
      fetch: async () => { throw new Error('Cancellation must not contact the hosted orchestrator'); },
    }));
    expect((await browser)?.status).toBe(200);
    expect(code).toBe(4);
    expect(err.join('\n')).toContain('Sign-in was cancelled in the browser');
    expect(err.join('\n')).not.toContain('Timed out');
    expect(err.join('\n')).not.toContain('error_description');
    expect(existsSync(credsFile())).toBe(false);
    const port = new URL(opened[0]).searchParams.get('port');
    await expect(fetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow();
  });

  it('on a box, reports the box credentials instead of opening a browser', async () => {
    orch.boxTokens.add('tmag_box');
    writeAgentConfig(orch.host.replace(/^http/, 'ws') + '/ws/agent', 'tmag_box');
    expect(await run(['login'], ctx({ env: {} }))).toBe(0);
    expect(opened).toHaveLength(0);
    expect(out.join('\n')).toContain("box's own credentials");
  });
});

describe('termag whoami', () => {
  it('needs a sign-in (exit 4)', async () => {
    expect(await run(['whoami'], ctx())).toBe(4);
    expect(err.join('\n')).toContain('run `termag login`');
  });

  it('describes the device sign-in, as text and as JSON', async () => {
    await run(['login'], ctx());
    out = [];
    expect(await run(['whoami'], ctx())).toBe(0);
    expect(out.join('\n')).toContain('alice@example.com (alice)');
    expect(out.join('\n')).toContain('device sign-in "zane-mbp.local"');
    out = [];
    expect(await run(['whoami', '--json'], ctx())).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject({ host: orch.host, credential: { kind: 'device' } });
  });

  it('uses a box agent token automatically', async () => {
    orch.boxTokens.add('tmag_box');
    writeAgentConfig(orch.host.replace(/^http/, 'ws') + '/ws/agent', 'tmag_box');
    expect(await run(['whoami'], ctx({ env: {} }))).toBe(0);
    expect(out.join('\n')).toContain("this box's own credentials");
    expect(orch.requests.at(-1)?.auth).toBe('Bearer tmag_box');
  });

  it('prefers a device sign-in over the box token for the same orchestrator', async () => {
    orch.boxTokens.add('tmag_box');
    writeAgentConfig(orch.host.replace(/^http/, 'ws') + '/ws/agent', 'tmag_box');
    await run(['login', '--device', 'mbp'], ctx());
    expect(await run(['whoami'], ctx())).toBe(0);
    expect(orch.requests.at(-1)?.auth).toBe(`Bearer ${[...orch.accessTokens.keys()][0]}`);
  });
});

describe('access tokens', () => {
  it('are what the CLI sends as a bearer; the device token never is', async () => {
    await run(['login'], ctx());
    await run(['whoami'], ctx());
    await run(['logout'], ctx());
    const bearers = orch.requests.map(r => r.auth).filter(Boolean);
    expect(bearers.length).toBeGreaterThan(0);
    expect(bearers.join(' ')).not.toContain('tmcli_');
  });

  it('are refreshed with the device token before they lapse', async () => {
    orch.accessTtlS = 30;
    await run(['login'], ctx());
    const first = JSON.parse(readFileSync(credsFile(), 'utf8')).hosts[orch.host].accessToken;
    const tokenPosts = () => orch.requests.filter(r => r.method === 'POST' && r.path === '/api/cli/v1/token').length;
    const afterLogin = tokenPosts();
    expect(await run(['whoami'], ctx())).toBe(0);
    const stored = JSON.parse(readFileSync(credsFile(), 'utf8')).hosts[orch.host];
    expect(stored.accessToken).not.toBe(first);
    expect(stored.token).toBe(deviceTokens()[0]);
    expect(tokenPosts()).toBe(afterLogin + 1);
    expect(orch.requests.at(-1)?.auth).toBe(`Bearer ${stored.accessToken}`);
  });

  it('a refresh refused because the device was signed out fails with exit 4', async () => {
    orch.accessTtlS = 30;
    await run(['login'], ctx());
    for (const t of orch.tokens.values()) t.revoked = true;
    err = [];
    expect(await run(['whoami'], ctx())).toBe(4);
    expect(err.join('\n')).toContain('run `termag login`');
  });

  it('an access token refused while its clock says it is good (a retired signing key) is refreshed once and the request retried', async () => {
    await run(['login'], ctx());
    const first = JSON.parse(readFileSync(credsFile(), 'utf8')).hosts[orch.host].accessToken;
    const tokenPosts = () => orch.requests.filter(r => r.method === 'POST' && r.path === '/api/cli/v1/token').length;
    const afterLogin = tokenPosts();
    orch.accessTokens.clear();
    expect(await run(['whoami'], ctx())).toBe(0);
    const stored = JSON.parse(readFileSync(credsFile(), 'utf8')).hosts[orch.host];
    expect(stored.accessToken).not.toBe(first);
    expect(tokenPosts()).toBe(afterLogin + 1);
    expect(orch.requests.at(-1)?.auth).toBe(`Bearer ${stored.accessToken}`);
    // The new one is kept: the next command refreshes nothing.
    expect(await run(['whoami'], ctx())).toBe(0);
    expect(tokenPosts()).toBe(afterLogin + 1);
  });

  it('a refused access token whose refresh is refused too fails with exit 4, after one refresh', async () => {
    await run(['login'], ctx());
    const tokenPosts = () => orch.requests.filter(r => r.method === 'POST' && r.path === '/api/cli/v1/token').length;
    const afterLogin = tokenPosts();
    orch.accessTokens.clear();
    for (const t of orch.tokens.values()) t.revoked = true;
    err = [];
    expect(await run(['whoami'], ctx())).toBe(4);
    expect(err.join('\n')).toContain('run `termag login`');
    expect(tokenPosts()).toBe(afterLogin + 1);
  });

  it('an access token the edge refuses (HTML 401) fails with exit 4', async () => {
    await run(['login'], ctx());
    orch.override.set('/api/cli/v1/whoami', (res) => {
      res.writeHead(401, { 'Content-Type': 'text/html' }).end('<html>401 Authorization Required</html>');
    });
    err = [];
    expect(await run(['whoami'], ctx())).toBe(4);
    expect(err.join('\n')).toContain("refused the CLI's credential");
  });
});

describe('lists', () => {
  beforeEach(async () => {
    await run(['login'], ctx());
    out = [];
    err = [];
  });

  it('box list prints a table and warns about names the CLI cannot address', async () => {
    expect(await run(['box', 'list'], ctx())).toBe(0);
    const text = out.join('\n');
    expect(text.split('\n')[0]).toMatch(/^BOX\s+STATE\s+SIZE\s+DISK\s+AGENT\s+PROJECTS$/);
    expect(text).toMatch(/devbox\s+running\s+medium \(m8g\.xlarge\)\s+200 GB\s+connected\s+webapp-fix/);
    // A box from before sizes and disks, or an orchestrator that predates them, has neither to show.
    expect(text).toMatch(/old box\s+stopped\s+-\s+-\s+-\s+-/);
    expect(err.join('\n')).toContain('"old box"');
  });

  it('box list shows a box sized by its repo\'s requirements by its instance type alone', async () => {
    orch.lifecycle.boxes.push({ id: 'i7', name: 'gbox', addressable: true, kind: 'ec2', state: 'running', status: 'ready', agentConnected: true, error: null, projects: [], size: '4vcpu-32gib', instanceType: 'r8g.xlarge' });
    expect(await run(['box', 'list'], ctx())).toBe(0);
    expect(out.join('\n')).toMatch(/gbox\s+running\s+r8g\.xlarge\s+-\s+connected/);
  });

  it('box list says a disk grow that is running or unfinished beside the size', async () => {
    orch.lifecycle.boxes.push({ id: 'i9', name: 'grown', addressable: true, kind: 'ec2', state: 'running', status: 'ready', agentConnected: true, error: null, projects: [], size: 'small', instanceType: 'm8g.large', diskGiB: 300, diskGrow: { state: 'unfinished', toGb: 300, error: 'no space left' } });
    orch.lifecycle.boxes.push({ id: 'i10', name: 'growing', addressable: true, kind: 'ec2', state: 'running', status: 'ready', agentConnected: true, error: null, projects: [], size: 'small', instanceType: 'm8g.large', diskGiB: 200, diskGrow: { state: 'running', toGb: 200, error: null } });
    expect(await run(['box', 'list'], ctx())).toBe(0);
    expect(out.join('\n')).toMatch(/grown\s+running\s+small \(m8g\.large\)\s+300 GB \(grow unfinished\)/);
    expect(out.join('\n')).toMatch(/growing\s+running\s+small \(m8g\.large\)\s+200 GB \(grow running\)/);
  });

  it('box list says a full disk beside the size, and the commands that unstick it under the table', async () => {
    const diskFull = { usedPct: 100, selfHeals: false, summary: "full's disk is 100% full and its agent predates the low-disk fixes (2026-11-20): updates and disk grows fail until it has room. Free a little space on the box first", steps: ['on the box: `sudo journalctl --vacuum-size=100M`', 'on your laptop: `termag box resize full --disk <GB>`', 'on your laptop: `termag box update full`'] };
    orch.lifecycle.boxes.push({ id: 'i11', name: 'full', addressable: true, kind: 'ec2', state: 'running', status: 'ready', agentConnected: true, error: null, projects: [], size: 'small', instanceType: 'm8g.large', diskGiB: 150, diskFull });
    expect(await run(['box', 'list'], ctx())).toBe(0);
    expect(out.join('\n')).toMatch(/full\s+running\s+small \(m8g\.large\)\s+150 GB \(100% full\)/);
    expect(err.slice(0, 4)).toEqual([`termag: ${diskFull.summary}:`, '  1. on the box: `sudo journalctl --vacuum-size=100M`', '  2. on your laptop: `termag box resize full --disk <GB>`', '  3. on your laptop: `termag box update full`']);
  });

  it('box list says which boxes have termag setup off', async () => {
    orch.lifecycle.boxes.push({ id: 'i8', name: 'bare', addressable: true, kind: 'ec2', state: 'running', status: 'ready', agentConnected: true, error: null, setupEnabled: false, projects: [], size: 'small', instanceType: 'm8g.large' });
    expect(await run(['box', 'list'], ctx())).toBe(0);
    expect(out.join('\n')).toMatch(/bare\s+running\s+small \(m8g\.large\), setup off\s+-\s+connected/);
    expect(out.join('\n')).not.toMatch(/devbox.*setup off/);
  });

  it('box ls --json passes the boxes through', async () => {
    expect(await run(['box', 'ls', '--json'], ctx())).toBe(0);
    expect(JSON.parse(out.join('')).boxes.map((b: { name: string }) => b.name)).toEqual(['devbox', 'old box']);
  });

  it('project list addresses projects as <box>/<project>', async () => {
    expect(await run(['project', 'list'], ctx())).toBe(0);
    const text = out.join('\n');
    expect(text).toMatch(/devbox\/webapp-fix\s+claude\s+waiting \(approval\)/);
    expect(text).toMatch(/devbox\/flaky-test\s+codex\s+not running/);
  });

  it('a revoked sign-in fails with exit 4', async () => {
    for (const t of orch.tokens.values()) t.revoked = true;
    expect(await run(['project', 'list', '--json'], ctx())).toBe(4);
    expect(JSON.parse(err.join(''))).toMatchObject({ error: { code: 'auth_required' } });
  });
});

describe('termag logout', () => {
  it('revokes the token server-side and removes it locally', async () => {
    await run(['login'], ctx());
    const [token] = deviceTokens();
    expect(await run(['logout'], ctx())).toBe(0);
    expect(orch.tokens.get(token)?.revoked).toBe(true);
    expect(JSON.parse(readFileSync(credsFile(), 'utf8')).hosts).toEqual({});
    expect(await run(['whoami'], ctx())).toBe(4);
  });

  it('still forgets the token locally when the orchestrator is unreachable', async () => {
    await run(['login'], ctx());
    await orch.close();
    expect(await run(['logout'], ctx())).toBe(0);
    expect(err.join('\n')).toContain('sign "zane-mbp.local" out in the web UI');
    expect(JSON.parse(readFileSync(credsFile(), 'utf8')).hosts).toEqual({});
    orch = await startFakeOrchestrator();
  });

  it('is a no-op when not signed in', async () => {
    expect(await run(['logout'], ctx())).toBe(0);
    expect(out.join('\n')).toContain('Not signed in');
  });
});

describe('errors', () => {
  it('explains an edge that redirects to a browser sign-in', async () => {
    await run(['login'], ctx());
    orch.override.set('/api/cli/v1/whoami', (res) => {
      res.writeHead(302, { Location: 'https://example.okta.com/oauth2/v1/authorize?x=1' }).end();
    });
    err = [];
    expect(await run(['whoami'], ctx())).toBe(1);
    expect(err.join('\n')).toContain('redirected the CLI to example.okta.com');
  });

  it('explains an orchestrator that predates the CLI API', async () => {
    await run(['login'], ctx());
    orch.override.set('/api/cli/v1/boxes', (res) => { res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>'); });
    err = [];
    expect(await run(['box', 'list'], ctx())).toBe(1);
    expect(err.join('\n')).toContain('may predate the CLI');
  });

  it('exits 2 on usage errors', async () => {
    expect(await run(['frobnicate'], ctx())).toBe(2);
    expect(await run(['box'], ctx())).toBe(2);
    expect(await run(['whoami', '--device', 'x'], ctx())).toBe(2);
    expect(await run(['whoami', 'extra'], ctx())).toBe(2);
    expect(await run([], ctx())).toBe(2);
  });

  it('prints help and the version with exit 0', async () => {
    expect(await run(['--help'], ctx())).toBe(0);
    expect(out.join('\n')).toContain('project list');
    expect(await run(['help', 'box', 'list'], ctx())).toBe(0);
    expect(await run(['--version'], ctx())).toBe(0);
    expect(out.at(-1)).toMatch(/^termag \d+\.\d+\.\d+$/);
  });
});

function writeAgentConfig(termagUrl: string, token: string): void {
  const dir = join(home, 'src', 'termag', 'agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'agent.config.json'), JSON.stringify({ termag_url: termagUrl, token }));
}

describe('a command only the Go CLI runs', () => {
  it('says it needs the Go CLI, not a TypeError', async () => {
    expect(await run(['launch', '--title', 'Fix the flake', 'go'], ctx())).toBe(1);
    expect(allOutput()).toContain('termag launch needs the Go CLI');
    expect(allOutput()).not.toContain('is not a function');
  });
});
