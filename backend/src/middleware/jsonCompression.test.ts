import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer, get as httpGet, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'http';
import type { AddressInfo } from 'net';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants, gunzipSync } from 'zlib';
import { jsonCompression } from './jsonCompression';

// Big enough that every representation clears the middleware's 1 KB floor.
const BIG = { text: 'the transcript of a long chat '.repeat(40_000) };
const BIG_BYTES = Buffer.byteLength(JSON.stringify(BIG));

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  // The mount under test, at the same place index.ts puts it.
  app.use('/api', jsonCompression());
  app.get('/api/big', (_req, res) => { res.json(BIG); });
  app.get('/api/small', (_req, res) => { res.json({ ok: true }); });
  app.get('/api/stream', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.end(`data: ${'x'.repeat(20_000)}\n\n`);
  });
  app.get('/api/frozen', (_req, res) => {
    res.set('Cache-Control', 'no-transform');
    res.json(BIG);
  });
  app.get('/api/binary', (_req, res) => { res.type('application/octet-stream').send(Buffer.alloc(20_000, 7)); });
  app.get('/api/vnd', (_req, res) => { res.type('application/vnd.api+json').send(JSON.stringify(BIG)); });
  app.get('/api/etagged', (_req, res) => { res.set('ETag', '"big"'); res.json(BIG); });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

function get(path: string, acceptEncoding: string, init: { method?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpGet(`${base}${path}`, { method: init.method ?? 'GET', headers: { 'Accept-Encoding': acceptEncoding, ...init.headers } }, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

describe('jsonCompression', () => {
  it('gzip-compresses a large JSON answer, and the browser can read it back', async () => {
    const r = await get('/api/big', 'gzip');
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.headers.vary).toContain('Accept-Encoding');
    expect(r.body.length).toBeLessThan(BIG_BYTES / 3);
    expect(JSON.parse(gunzipSync(r.body).toString())).toEqual(BIG);
  });

  it('brotli when the browser offers it', async () => {
    const r = await get('/api/big', 'br, gzip');
    expect(r.headers['content-encoding']).toBe('br');
    expect(r.body.length).toBeLessThan(BIG_BYTES / 3);
    expect(JSON.parse(brotliDecompressSync(r.body).toString())).toEqual(BIG);
  });

  it('brotli-compresses at quality 4, like the gzip level, not at a default', async () => {
    // `level` is gzip/zlib's knob and never reaches brotli, which has its own
    // options. The bytes served are therefore exactly a quality-4 encode —
    // quality 11 (Node's brotli default) encodes the same body differently.
    const r = await get('/api/big', 'br');
    const quality4 = brotliCompressSync(Buffer.from(JSON.stringify(BIG)), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
    expect(r.body.equals(quality4)).toBe(true);
    expect(JSON.parse(brotliDecompressSync(r.body).toString())).toEqual(BIG);
  });

  it('sends a small JSON answer as it is', async () => {
    const r = await get('/api/small', 'gzip');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.toString()).toBe('{"ok":true}');
  });

  it('leaves an event stream uncompressed, so it still flushes per event', async () => {
    const r = await get('/api/stream', 'gzip');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.headers['content-type']).toContain('text/event-stream');
    expect(r.body.toString()).toContain('data: xxx');
  });

  it("honours a response's own no-transform", async () => {
    const r = await get('/api/frozen', 'gzip');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.length).toBe(BIG_BYTES);
  });

  it('leaves anything that is not JSON alone', async () => {
    const r = await get('/api/binary', 'gzip');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.length).toBe(20_000);
  });

  it('compresses a +json media type, which is JSON too', async () => {
    const r = await get('/api/vnd', 'gzip');
    expect(r.headers['content-type']).toContain('application/vnd.api+json');
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(r.body).toString())).toEqual(BIG);
  });

  it('leaves a 304 alone, and sends no body it would otherwise have to compress', async () => {
    // Express strips Content-Type from a 304, so the filter declines it before
    // the module is involved; this pins the outcome, not the mechanism.
    const r = await get('/api/etagged', 'gzip', { headers: { 'If-None-Match': '"big"' } });
    expect(r.status).toBe(304);
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.length).toBe(0);
  });

  it('leaves a HEAD response alone', async () => {
    const r = await get('/api/big', 'gzip', { method: 'HEAD' });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.length).toBe(0);
  });

  it('sends plain bytes to a client that asks for no encoding', async () => {
    const r = await get('/api/big', 'identity');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.length).toBe(BIG_BYTES);
  });
});
