import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_HOST } from './config.js';
import { isGithubStorage, LAPTOP_DOWNLOAD_MS, LAPTOP_MARKER, LAPTOP_OVERALL_MS, LAPTOP_REQUEST_MS, laptopCliGo, laptopTimedOut, laptopPaths, type LaptopDeps } from './cliGoLaptop.js';

// A real home: the CLI's sign-in (credentials.ts) is read from disk.
const HOME = mkdtempSync(join(tmpdir(), 'cli-go-laptop-'));
const CHECKOUT = '/src/termag';
const KEY = 'a'.repeat(40);
const VERSION = '0.1.300+aaaaaaaa';
/** The build of OLD, an older main commit than KEY; of NEW, a newer one (the orchestrator's fallback). */
const OLD = '1'.repeat(40);
const OLD_VERSION = '0.1.298+11111111';
const NEW = '9'.repeat(40);
const NEW_VERSION = '0.1.305+99999999';
const ZIP = new TextEncoder().encode('PK fake zip');
const DIGEST = `sha256:${createHash('sha256').update(ZIP).digest('hex')}`;
const BLOB = 'https://productionresultssa12.blob.core.windows.net/actions-results/x.zip?sig=s';
const paths = laptopPaths(HOME);
const creds = `${HOME}/.config/termag/credentials.json`;
const later = new Date(Date.now() + 3600_000).toISOString();

function signedIn(host = DEFAULT_HOST): string {
  return JSON.stringify({
    version: 1,
    hosts: {
      [host]: {
        token: 'tmcli_x', accessToken: 'eyJaccess', accessTokenExpiresAt: later, deviceName: 'mbp', email: 'p@x', unixUsername: 'pat',
        expiresAt: later, maxExpiresAt: later,
      },
    },
  });
}

interface World {
  files: Map<string, string | Uint8Array>;
  answer?: unknown;
  answerStatus?: number;
  zip?: Uint8Array | { status: number };
  version?: string;
  installs: string[][];
  requests: Array<{ url: string; auth: string | null; redirect?: RequestRedirect }>;
  errs: string[];
  env?: NodeJS.ProcessEnv;
  installerFails?: boolean;
  /** Keys the installer's --ancestor-ok takes as main builds for the checkout (its git check). */
  mainBuilds?: string[];
  /** `git rev-list --count`'s answer. */
  below?: number;
}

function signIn(body: string | null): void {
  rmSync(creds, { force: true });
  if (body === null) return;
  mkdirSync(join(HOME, '.config', 'termag'), { recursive: true });
  writeFileSync(creds, body);
}

afterEach(() => signIn(signedIn()));
signIn(signedIn());

function world(over: Partial<World> = {}): World {
  return { files: new Map(), installs: [], requests: [], errs: [], answer: { enabled: false, reason: 'off' }, ...over };
}

function depsFor(w: World): LaptopDeps {
  const text = (p: string) => { const v = w.files.get(p); return v === undefined ? null : typeof v === 'string' ? v : new TextDecoder().decode(v); };
  return {
    env: { HOME, ...(w.env ?? {}) },
    home: HOME,
    platform: 'darwin',
    readFile: text,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      w.requests.push({ url, auth, redirect: init?.redirect });
      if (url.startsWith(BLOB.split('?')[0])) {
        const z = w.zip ?? ZIP;
        return z instanceof Uint8Array ? new Response(new Uint8Array(z), { status: 200 }) : new Response('', { status: z.status });
      }
      if (url.includes('/api/cli/v1/cli-go/laptop')) {
        return new Response(JSON.stringify(w.answer), { status: w.answerStatus ?? 200, headers: { 'content-type': 'application/json' } });
      }
      throw new TypeError('fetch failed');
    }) as typeof fetch,
    async run(cmd, args) {
      if (cmd === 'sh' && args[0].endsWith('version.sh')) {
        return { code: 0, stdout: args[1] === '--key' ? `${KEY}\n` : `${w.version ?? VERSION}\n` };
      }
      if (cmd === 'bash' && args[0].endsWith('termag-cli-go-install')) {
        const a = args.slice(1);
        w.installs.push(a);
        const stamp = text(paths.verified);
        const fits = (k: string) => k === KEY || (a.includes('--ancestor-ok') && (w.mainBuilds ?? []).includes(k));
        if (a[0] === '--offline' && stamp && !fits(stamp.trim().split(' ')[2])) w.files.delete(paths.verified);
        if (a[0] === '--from-zip') {
          if (w.installerFails) return { code: 3, stdout: '' };
          const k = a.includes('--key') ? a[a.indexOf('--key') + 1] : KEY;
          if (!fits(k)) return { code: 3, stdout: '' };
          const v = k === KEY ? VERSION : k === NEW ? NEW_VERSION : OLD_VERSION;
          w.files.set(paths.verified, `sum ${v} ${k}\n`);
          return { code: 0, stdout: `cli-go: installed termag ${v} (arm64) at ${HOME}/.local/share/termag/cli-go/termag\n` };
        }
        return { code: 0, stdout: '' };
      }
      // OLD is below KEY, NEW above it.
      if (cmd === 'git' && args.includes('merge-base')) return { code: args.slice(-2).join() === `${OLD},${KEY}` || args.slice(-2).join() === `${KEY},${NEW}` ? 0 : 1, stdout: '' };
      if (cmd === 'git' && args.includes('rev-list')) return { code: 0, stdout: `${w.below ?? 2}\n` };
      return { code: 127, stdout: '' };
    },
    exists: (p) => w.files.has(p) || (p === `${CHECKOUT}/cli-go/version.sh`),
    writeFile: (p, d) => { w.files.set(p, d); },
    remove: (p) => { for (const k of [...w.files.keys()]) if (k === p || k.startsWith(`${p}/`)) w.files.delete(k); },
    tempDir: () => '/tmp/t1',
    err: (l) => { w.errs.push(l); },
  };
}

const run = (w: World) => laptopCliGo(depsFor(w), { checkout: CHECKOUT });
const on = (artifact: unknown = { name: `termag-cli-go-darwin-${KEY}`, id: 1, digest: DIGEST, size: ZIP.length, url: BLOB }) => ({ enabled: true, artifact });

describe('laptopCliGo', () => {
  it('a box (an agent config with a tmag_ token) is left to the box path, with no request', async () => {
    const w = world();
    w.files.set(`${HOME}/.config/termag/agent.config.json`, JSON.stringify({ server_url: 'wss://app.termag.example.com/termag/ws/agent', token: 'tmag_x' }));
    expect(await run(w)).toBe('box');
    expect(w.requests).toEqual([]);
  });

  it('off: removes its own marker, asks for no binary', async () => {
    const w = world();
    w.files.set(paths.marker, LAPTOP_MARKER);
    expect(await run(w)).toBe('off');
    expect(w.files.has(paths.marker)).toBe(false);
    expect(w.requests.map(r => r.url)).toEqual([`${DEFAULT_HOST}/api/cli/v1/cli-go/laptop?os=darwin&key=${KEY}&fallback=1`]);
    expect(w.installs).toEqual([]);
  });

  it('off never removes a marker it did not write (a box\'s, from termag-credentials)', async () => {
    const w = world();
    w.files.set(paths.marker, '');
    expect(await run(w)).toBe('off');
    expect(w.files.get(paths.marker)).toBe('');
  });

  it('the skip file keeps the laptop on Node without asking anyone', async () => {
    const w = world({ answer: on() });
    w.files.set(paths.skip, '');
    w.files.set(paths.marker, LAPTOP_MARKER);
    expect(await run(w)).toBe('off');
    expect(w.requests).toEqual([]);
    expect(w.files.has(paths.marker)).toBe(false);
  });

  it('signed out: unknown, no request, and the installer drops a stamp that no longer fits', async () => {
    const w = world();
    signIn(null);
    w.files.set(paths.marker, LAPTOP_MARKER);
    expect(await run(w)).toBe('unknown');
    expect(w.requests).toEqual([]);
    expect(w.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
  });

  it('signed out and never opted in: unknown, and nothing runs', async () => {
    const w = world();
    signIn(null);
    expect(await run(w)).toBe('unknown');
    expect(w.installs).toEqual([]);
  });

  it('another orchestrator (TERMAG_URL) never decides: unknown, no request', async () => {
    const other = 'https://stage.example.com/termag';
    const w = world({ env: { TERMAG_URL: other }, answer: on() });
    signIn(signedIn(other));
    expect(await run(w)).toBe('unknown');
    expect(w.requests).toEqual([]);
  });

  it.each([
    ['Flag unknown (503)', 503],
    ['an orchestrator without the route (404)', 404],
  ])('%s: unknown', async (_what, status) => {
    const w = world({ answerStatus: status, answer: { error: 'x', code: 'flag_unknown' } });
    w.files.set(paths.marker, LAPTOP_MARKER);
    expect(await run(w)).toBe('unknown');
    expect(w.files.has(paths.marker)).toBe(true);
  });

  it('offline (the request fails): unknown', async () => {
    const w = world();
    const d = depsFor(w);
    d.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    expect(await laptopCliGo(d, { checkout: CHECKOUT })).toBe('unknown');
  });

  it('on: writes the marker, downloads the zip with no credential, checks the digest, installs it', async () => {
    const w = world({ answer: on() });
    expect(await run(w)).toBe('on');
    expect(w.files.get(paths.marker)).toBe(LAPTOP_MARKER);
    const dl = w.requests.find(r => r.url === BLOB)!;
    expect(dl.auth).toBeNull();
    expect(dl.redirect).toBe('error');
    expect(w.requests.find(r => r.url.includes('/cli-go/laptop'))!.auth).toBe('Bearer eyJaccess');
    expect(w.installs).toEqual([['--offline', '--ancestor-ok', '--quiet'], ['--from-zip', `/tmp/t1/termag-cli-go-darwin-${KEY}.zip`, '--ancestor-ok', '--quiet']]);
    expect(w.files.has('/tmp/t1/termag-cli-go-darwin-' + KEY + '.zip')).toBe(false);
    expect(w.errs).toEqual([`cli-go: installed termag ${VERSION} (arm64) at ${HOME}/.local/share/termag/cli-go/termag`]);
  });

  it('on and already current: no download, and says the Go CLI is current', async () => {
    const w = world({ answer: on() });
    w.files.set(paths.verified, `sum ${VERSION} ${KEY}\n`);
    expect(await run(w)).toBe('on');
    expect(w.requests.some(r => r.url === BLOB)).toBe(false);
    expect(w.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
    expect(w.errs).toEqual([`termag install: the Go CLI, termag ${VERSION}, is current`]);
  });

  describe('the fallback, latest when behind main: main\'s newest build when the key has none', () => {
    const fallback = (key = OLD, rel: { behind?: number; ahead?: number } = { behind: 2 }) =>
      on({ name: `termag-cli-go-darwin-${key}`, id: 2, digest: DIGEST, size: ZIP.length, url: BLOB, key, behind: 0, ahead: 0, ...rel });

    it('installs main\'s newer build with --key (a checkout behind main), and the installer says which', async () => {
      const w = world({ answer: fallback(NEW, { ahead: 3 }), mainBuilds: [NEW] });
      expect(await run(w)).toBe('on');
      expect(w.installs[1]).toEqual(['--from-zip', `/tmp/t1/termag-cli-go-darwin-${NEW}.zip`, '--ancestor-ok', '--key', NEW, '--quiet']);
      expect(w.files.get(paths.verified)).toBe(`sum ${NEW_VERSION} ${NEW}\n`);
    });

    it('installs an older main build with --key, too (nothing newer built)', async () => {
      const w = world({ answer: fallback(), mainBuilds: [OLD] });
      expect(await run(w)).toBe('on');
      expect(w.installs[1]).toEqual(['--from-zip', `/tmp/t1/termag-cli-go-darwin-${OLD}.zip`, '--ancestor-ok', '--key', OLD, '--quiet']);
      expect(w.files.get(paths.verified)).toBe(`sum ${OLD_VERSION} ${OLD}\n`);
      expect(w.errs).toEqual([`cli-go: installed termag ${OLD_VERSION} (arm64) at ${HOME}/.local/share/termag/cli-go/termag`]);
    });

    it('keeps that build, with no download, while it is still main\'s newest, and says whether it is newer or older', async () => {
      const newer = world({ answer: fallback(NEW, { ahead: 3 }), mainBuilds: [NEW], below: 3 });
      newer.files.set(paths.verified, `sum ${NEW_VERSION} ${NEW}\n`);
      expect(await run(newer)).toBe('on');
      expect(newer.requests.some(r => r.url === BLOB)).toBe(false);
      expect(newer.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
      expect(newer.errs).toEqual([`termag install: the Go CLI stays termag ${NEW_VERSION}, built from 99999999, 3 commits newer than this checkout's aaaaaaaa: main's newest Go build there is for this checkout; aaaaaaaa has none of its own yet`]);
      const older = world({ answer: fallback(), mainBuilds: [OLD] });
      older.files.set(paths.verified, `sum ${OLD_VERSION} ${OLD}\n`);
      expect(await run(older)).toBe('on');
      expect(older.errs).toEqual([`termag install: the Go CLI stays termag ${OLD_VERSION}, built from 11111111, 2 commits older than this checkout's aaaaaaaa: main's newest Go build there is for this checkout; aaaaaaaa has none of its own yet`]);
    });

    it('replaces it with main\'s newer build when there is one', async () => {
      const w = world({ answer: fallback(NEW, { ahead: 3 }), mainBuilds: [OLD, NEW] });
      w.files.set(paths.verified, `sum ${OLD_VERSION} ${OLD}\n`);
      expect(await run(w)).toBe('on');
      expect(w.files.get(paths.verified)).toBe(`sum ${NEW_VERSION} ${NEW}\n`);
    });

    it('replaces it with the key\'s own build once CI has one', async () => {
      const w = world({ answer: on({ name: `termag-cli-go-darwin-${KEY}`, id: 1, digest: DIGEST, size: ZIP.length, url: BLOB, key: KEY, behind: 0, ahead: 0 }), mainBuilds: [NEW] });
      w.files.set(paths.verified, `sum ${NEW_VERSION} ${NEW}\n`);
      expect(await run(w)).toBe('on');
      expect(w.installs[1]).toEqual(['--from-zip', `/tmp/t1/termag-cli-go-darwin-${KEY}.zip`, '--ancestor-ok', '--quiet']);
      expect(w.files.get(paths.verified)).toBe(`sum ${VERSION} ${KEY}\n`);
    });

    it('a branch: a main build there goes (the installer), and the orchestrator\'s reason says Node runs its own tree', async () => {
      const reason = 'your checkout\'s aaaaaaaa is a branch, not on main\'s history (ahead of main, or diverged), and the Go CLI is built only from main, so Node runs your own tree';
      // On a branch the installer's git check takes no main build (mainBuilds: none).
      const w = world({ answer: { enabled: true, artifact: null, reason } });
      w.files.set(paths.verified, `sum ${OLD_VERSION} ${OLD}\n`);
      expect(await run(w)).toBe('on');
      expect(w.files.has(paths.verified)).toBe(false);
      expect(w.errs).toEqual([`termag install: termag runs Node for now: ${reason}`]);
    });

    it('an artifact with no usable key (an orchestrator from before the fallback) is the checkout key\'s own', async () => {
      const w = world({ answer: on({ name: `termag-cli-go-darwin-${KEY}`, id: 1, digest: DIGEST, size: ZIP.length, url: BLOB, key: 'x; rm -rf /' }) });
      expect(await run(w)).toBe('on');
      expect(w.installs[1]).not.toContain('--key');
    });

    it('a refused install of another build keeps the one there, and says so', async () => {
      const w = world({ answer: on(), mainBuilds: [OLD], installerFails: true });
      w.files.set(paths.verified, `sum ${OLD_VERSION} ${OLD}\n`);
      expect(await run(w)).toBe('on');
      expect(w.errs).toEqual([`termag install: the Go build did not install, so the Go CLI stays termag ${OLD_VERSION}`]);
    });
  });

  it('a zip that does not match the digest is never handed to the installer', async () => {
    const w = world({ answer: on(), zip: new TextEncoder().encode('tampered') });
    expect(await run(w)).toBe('on');
    expect(w.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
    expect(w.errs.join('\n')).toContain('does not match the digest');
  });

  it('a failed download: on, Node for now', async () => {
    const w = world({ answer: on(), zip: { status: 403 } });
    expect(await run(w)).toBe('on');
    expect(w.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
    expect(w.errs.join('\n')).toContain('HTTP 403');
  });

  it.each([
    ['a link off GitHub\'s storage', { url: 'https://evil.example.com/a.zip' }],
    ['another Azure storage account', { url: 'https://evil.blob.core.windows.net/a.zip' }],
    ['a look-alike account', { url: 'https://productionresultssa12evil.blob.core.windows.net/a.zip' }],
    ['user content on objects.githubusercontent.com', { url: 'https://objects.githubusercontent.com/a.zip' }],
    ['user content on raw.githubusercontent.com', { url: 'https://raw.githubusercontent.com/x/y/main/a.zip' }],
    ['a plain-http link', { url: BLOB.replace('https:', 'http:') }],
    ['no digest', { digest: '' }],
  ])('refuses %s without downloading', async (_what, patch) => {
    const w = world({ answer: on({ name: 'n', id: 1, digest: DIGEST, size: 1, url: BLOB, ...patch }) });
    expect(await run(w)).toBe('on');
    expect(w.requests.filter(r => !r.url.includes('/cli-go/laptop'))).toEqual([]);
    expect(w.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
  });

  it('TERMAG_CLI_GO_LAPTOP_HOST (tests, demos) asks that orchestrator, and takes a zip from its origin only', async () => {
    const test = 'http://127.0.0.1:9999/termag';
    signIn(signedIn(test));
    const local = 'http://127.0.0.1:9999/zip/a.zip';
    const w = world({ env: { TERMAG_URL: test, TERMAG_CLI_GO_LAPTOP_HOST: test }, answer: on({ name: 'n', id: 1, digest: DIGEST, size: 1, url: local }) });
    const d = depsFor(w);
    const inner = d.fetch;
    d.fetch = (async (input: string | URL | Request, init?: RequestInit) => (String(input) === local ? new Response(ZIP) : inner(input, init))) as typeof fetch;
    expect(await laptopCliGo(d, { checkout: CHECKOUT })).toBe('on');
    expect(w.installs.map(a => a[0])).toEqual(['--offline', '--from-zip']);
    const elsewhere = world({ env: { TERMAG_URL: test, TERMAG_CLI_GO_LAPTOP_HOST: test }, answer: on({ name: 'n', id: 1, digest: DIGEST, size: 1, url: 'http://127.0.0.1:8888/a.zip' }) });
    expect(await run(elsewhere)).toBe('on');
    expect(elsewhere.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
  });

  it('on with no artifact: says why, Node for now', async () => {
    const w = world({ answer: { enabled: true, artifact: null, reason: 'connect GitHub' } });
    expect(await run(w)).toBe('on');
    expect(w.errs.join('\n')).toContain('connect GitHub');
  });

  it('a refused install says Node runs', async () => {
    const w = world({ answer: on(), installerFails: true });
    expect(await run(w)).toBe('on');
    expect(w.errs.join('\n')).toContain('runs Node');
  });

  it('local edits (a .dirty version): no key is sent, and no binary is fetched', async () => {
    const w = world({ answer: { enabled: true, artifact: null, reason: 'no key' }, version: `${VERSION}.dirty` });
    expect(await run(w)).toBe('on');
    expect(w.requests[0].url).toBe(`${DEFAULT_HOST}/api/cli/v1/cli-go/laptop?os=darwin`);
  });

  it.each([
    ['https://productionresultssa0.blob.core.windows.net/a', true],
    ['https://productionresultssa19.blob.core.windows.net/a', true],
    ['http://productionresultssa12.blob.core.windows.net/a', false],
    ['https://evil.blob.core.windows.net/a', false],
    ['https://productionresultssa12.blob.core.windows.net.evil.com/a', false],
    ['https://objects.githubusercontent.com/a', false],
  ])('isGithubStorage(%s) is %s', (url, ok) => {
    expect(isGithubStorage(new URL(url))).toBe(ok);
  });

  it('the overall bound leaves the request and the download their own, with time for the installer', () => {
    expect(LAPTOP_OVERALL_MS).toBeGreaterThanOrEqual(LAPTOP_REQUEST_MS + LAPTOP_DOWNLOAD_MS + 20_000);
  });

  it('when the overall bound runs out, an opted-in laptop drops a stamp that no longer fits (--offline)', async () => {
    const w = world();
    w.files.set(paths.marker, LAPTOP_MARKER);
    w.files.set(paths.verified, `sum ${VERSION} ${'b'.repeat(40)}\n`);
    await laptopTimedOut(depsFor(w), CHECKOUT);
    expect(w.installs).toEqual([['--offline', '--ancestor-ok', '--quiet']]);
    expect(w.files.has(paths.verified)).toBe(false);
    const out = world();
    await laptopTimedOut(depsFor(out), CHECKOUT);
    expect(out.installs).toEqual([]);
  });
});
