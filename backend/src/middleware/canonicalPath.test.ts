import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'http';
import { connect, type AddressInfo } from 'net';
import { canonicalPathOnly, nonCanonicalPath, refuseNonCanonicalUpgrade } from './canonicalPath';

describe('nonCanonicalPath', () => {
  it.each([
    ['/termag/a/../b', 'dot-segment'],
    ['/termag/./b', 'dot-segment'],
    ['/termag/a/..', 'dot-segment'],
    ['/termag/a/.', 'dot-segment'],
    ['/termag/a/..?x=1', 'dot-segment'],
    ['..', 'dot-segment'],
    ['/termag/a/..#x', 'fragment'],
    ['/termag/a#/../b', 'fragment'],
    ['/termag/a#x', 'fragment'],
    ['http://host/termag/a/../b', 'dot-segment'],
    ['/termag/%2e%2e/b', 'encoded-separator'],
    ['/termag/a/%2E/b', 'encoded-separator'],
    ['/termag/a%2eb', 'encoded-separator'],
    ['/termag/a%2fb', 'encoded-separator'],
    ['/termag/a%2Fb', 'encoded-separator'],
    ['/termag/a%5cb', 'encoded-separator'],
    ['/termag/a%5Cb', 'encoded-separator'],
    ['/termag/a\\b', 'backslash'],
    ['/termag/a\\..\\b', 'backslash'],
  ])('refuses %s (%s)', (target, reason) => {
    expect(nonCanonicalPath(target)).toBe(reason);
  });

  it.each([
    '/termag/',
    '/termag',
    '/termag/api/me',
    '/termag/.well-known/x',
    '/termag/a..b/..c/c../a.b',
    '/termag/files/space/.github/workflows/ci.yml',
    '/termag/a%20b/%41%3a%25',
    '/termag/a%252e%252e/b',
    '/termag/a?next=/x/../y&u=%2F%5c%2e\\',
    '/termag/a?',
    '/termag/a?x#/../y',
    '/',
    '*',
  ])('passes %s', (target) => {
    expect(nonCanonicalPath(target)).toBeNull();
  });
});

/** The status line a raw request gets: the target goes on the wire exactly as written. */
function rawStatus(port: number, target: string, headers: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write([`GET ${target} HTTP/1.1`, 'Host: localhost', 'Connection: close', ...headers, '', ''].join('\r\n'));
    });
    let got = '';
    s.on('data', (c) => { got += c; });
    s.on('close', () => resolve(got.split('\r\n')[0]));
    s.on('error', reject);
  });
}

describe('canonicalPathOnly', () => {
  let server: Server;
  let port: number;
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = express();
    app.use(canonicalPathOnly({ exempt: ['/termag/internal/'] }));
    app.use((req, res) => { res.status(200).send(`reached ${req.originalUrl}`); });
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => { server.close(); vi.restoreAllMocks(); });

  it.each(['/termag/a/../b', '/termag/./b', '/termag/a%2Fb', '/termag/a%2eb', '/termag/a%5Cb', '/termag/a\\b', '/termag/a/..#x'])(
    'answers 400 to %s before any route',
    async (target) => {
      expect(await rawStatus(port, target)).toBe('HTTP/1.1 400 Bad Request');
    },
  );

  it('passes a canonical path, and anything in its query string', async () => {
    expect(await rawStatus(port, '/termag/api/me')).toBe('HTTP/1.1 200 OK');
    expect(await rawStatus(port, '/termag/a?u=%2F..%5c')).toBe('HTTP/1.1 200 OK');
  });

  it('passes an exempt prefix unchecked, and only the prefix', async () => {
    expect(await rawStatus(port, '/termag/internal/claude-authz/model/arn%3Aaws%2Fx')).toBe('HTTP/1.1 200 OK');
    expect(await rawStatus(port, '/termag/internalx/a%2Fb')).toBe('HTTP/1.1 400 Bad Request');
    expect(await rawStatus(port, '/termag/a/../internal/x')).toBe('HTTP/1.1 400 Bad Request');
  });
});

describe('refuseNonCanonicalUpgrade', () => {
  let server: Server;
  let port: number;
  const upgraded: string[] = [];
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = createServer((_req, res) => { res.end(); });
    server.on('upgrade', (req, socket) => {
      if (refuseNonCanonicalUpgrade(req, socket)) return;
      upgraded.push(req.url ?? '');
      socket.end('HTTP/1.1 418 Upgrade Reached\r\nConnection: close\r\n\r\n');
    });
    server.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => { server.close(); vi.restoreAllMocks(); });

  const upgrade = ['Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA=='];

  it.each(['/termag/a/..\\ws\\b', '/termag/a/../ws/b', '/termag/a\\..\\b', '/termag/ws/b%2f..%2fc', '/termag/internal/../ws/b'])(
    'answers 400 to an upgrade for %s, with no exemptions',
    async (target) => {
      expect(await rawStatus(port, target, upgrade)).toBe('HTTP/1.1 400 Bad Request');
      expect(upgraded).not.toContain(target);
    },
  );

  it('hands a canonical upgrade on to the handler', async () => {
    expect(await rawStatus(port, '/termag/ws/status?token=a%2Fb', upgrade)).toBe('HTTP/1.1 418 Upgrade Reached');
    expect(upgraded).toContain('/termag/ws/status?token=a%2Fb');
  });
});
