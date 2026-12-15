/**
 * The public hooks router (routes/hooks.ts): the exact bytes reach
 * receiveCall whatever the content type, a body over the limit is a 413 in
 * the same shape, and a path secret that can't be one is a 401 that never
 * reaches the database.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const receiveCall = vi.hoisted(() => vi.fn(async () => ({ status: 202, body: { status: 'queued', event: 'e1' } })));
vi.mock('../services/automations/incomingWebhook', () => ({ MAX_BODY_BYTES: 64 * 1024, receiveCall }));
vi.mock('../services/automations/scheduler', () => ({ scheduleWebhookDispatch: vi.fn() }));

const { hooksRouter } = await import('./hooks');

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/api/hooks', hooksRouter());
  app.use(express.json());
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => receiveCall.mockClear());

const secret = `whin_${'A'.repeat(43)}`;

describe('POST /api/hooks', () => {
  it('passes the exact bytes, the headers and the path secret', async () => {
    const body = '{"issue": {"key": "T-1"}}\n';
    const res = await fetch(`${base}/api/hooks/trig12345/${secret}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-atlassian-webhook-identifier': 'd1' }, body });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued', event: 'e1' });
    const [call] = receiveCall.mock.calls[0] as unknown as [{ triggerId: string; pathSecret?: string; headers: Record<string, string>; body: Buffer }];
    expect(call.triggerId).toBe('trig12345');
    expect(call.pathSecret).toBe(secret);
    expect(call.headers['x-atlassian-webhook-identifier']).toBe('d1');
    expect(call.body.toString('utf8')).toBe(body);
  });

  it('takes any content type, and no path secret', async () => {
    await fetch(`${base}/api/hooks/trig12345`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-termag-secret': secret }, body: 'disk full on db-3' });
    const [call] = receiveCall.mock.calls[0] as unknown as [{ pathSecret?: string; body: Buffer }];
    expect(call.pathSecret).toBeUndefined();
    expect(call.body.toString('utf8')).toBe('disk full on db-3');
  });

  it('refuses a body over 64 KiB with 413', async () => {
    const res = await fetch(`${base}/api/hooks/trig12345/${secret}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(65 * 1024) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'the body is larger than 64 KiB' });
    expect(receiveCall).not.toHaveBeenCalled();
  });

  it('a path secret that is not one is 401 without a lookup', async () => {
    const res = await fetch(`${base}/api/hooks/trig12345/not-a-secret`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(receiveCall).not.toHaveBeenCalled();
  });

  it('answers any other method with 405 JSON, so the page router never serves a webhook URL', async () => {
    const res = await fetch(`${base}/api/hooks/trig12345/${secret}`);
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(await res.json()).toEqual({ error: 'POST to this URL' });
  });

  it('answers a deeper path, of any method, in JSON and never hands it to the page router', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      for (const path of [`trig12345/${secret}/extra`, `trig12345/${secret}/extra/more`, '']) {
        const res = await fetch(`${base}/api/hooks/${path}`, { method });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(res.headers.get('allow')).toBeNull();
      }
    }
    expect(receiveCall).not.toHaveBeenCalled();
  });

  it('logs a failure without the request URL, which holds the secret', async () => {
    receiveCall.mockRejectedValueOnce(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await fetch(`${base}/api/hooks/trig12345/${secret}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(500);
    expect(spy.mock.calls.flat().join(' ')).not.toContain(secret);
    expect(spy.mock.calls.flat().join(' ')).toContain('db down');
    spy.mockRestore();
  });

  it('keeps the 4xx status of a body the parser refuses, in the same JSON shape', async () => {
    const res = await fetch(`${base}/api/hooks/trig12345/${secret}`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'zstd' }, body: '{}' });
    expect(res.status).toBe(415);
    expect((await res.json() as { error: string }).error).toBeTruthy();
  });
});
