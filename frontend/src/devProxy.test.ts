// @vitest-environment node
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { previewLinkProxy, SPACE_FILES_PROXY } from '../devProxy';

let backend: Server;
let server: ViteDevServer;
let origin: string;
const requests: string[] = [];

beforeAll(async () => {
  backend = httpServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url?.startsWith('/termag/p/project')) {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html>backend build</html>');
    } else if (req.url === '/termag/p/share') {
      res.writeHead(302, { Location: '/termag/preview/share' });
      res.end();
    } else if (req.url === '/termag/files/space/a.txt') {
      res.end('file contents');
    } else if (req.url === '/termag/p/failure') {
      res.writeHead(503);
      res.end('unavailable');
    } else if (req.url === '/termag/p/disconnected') {
      req.socket.destroy();
    } else {
      res.writeHead(404);
      res.end('not shared');
    }
  });
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve));
  const target = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('..', import.meta.url)),
    base: '/termag/',
    server: { host: '127.0.0.1', port: 0, proxy: { '/termag/p/': previewLinkProxy(target), [SPACE_FILES_PROXY]: target } },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await server?.close();
  await new Promise<void>(resolve => backend?.close(() => resolve()));
});

it('reloads project and space chat deep links with Vite HTML, not the backend build', async () => {
  for (const path of ['/termag/p/project?ws=feat', '/termag/files/space?dir=src', '/termag/chat/p/project']) {
    const response = await fetch(`${origin}${path}`, { headers: { accept: 'text/html' } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('/termag/@vite/client');
    expect(html).toContain('/termag/src/main.tsx');
    expect(html).not.toContain('backend build');
  }
});

it('keeps preview-share redirects, unknown-share errors and backend file links', async () => {
  const share = await fetch(`${origin}/termag/p/share`, { headers: { accept: 'text/html' }, redirect: 'manual' });
  expect(share.status).toBe(302);
  expect(share.headers.get('location')).toBe('/termag/preview/share');
  const unknown = await fetch(`${origin}/termag/p/missing`);
  expect(unknown.status).toBe(404);
  expect(await unknown.text()).toBe('not shared');
  expect(await (await fetch(`${origin}/termag/files/space/a.txt`)).text()).toBe('file contents');
  expect(requests).toContain('HEAD /termag/p/project?ws=feat');
  expect(requests).not.toContain('GET /termag/p/project?ws=feat');
  expect(requests.some(path => path.includes('/termag/chat/'))).toBe(false);
});

it('serves Vite HTML when the backend has no build, returns errors or disconnects', async () => {
  const before = requests.length;
  for (const id of ['missing', 'failure', 'disconnected']) {
    const response = await fetch(`${origin}/termag/p/${id}`, { headers: { accept: 'text/html' } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('/termag/@vite/client');
    expect(requests.slice(before)).not.toContain(`GET /termag/p/${id}`);
  }
});
