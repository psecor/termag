import { afterEach, describe, expect, it, vi } from 'vitest';

// The axios instance api.ts creates, so the test sees the request it makes.
const get = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({
  default: { create: () => ({ get, post: vi.fn(), put: vi.fn(), delete: vi.fn(), interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } }, defaults: { headers: { common: {} } } }) },
}));

import { chatApi } from './api';

const reply = (text: string, etag?: string, status = 200) => ({ status, data: text, headers: etag ? { etag } : {} });

afterEach(() => { get.mockReset(); });

describe('chatApi.history', () => {
  it('asks whole without an ETag, and hands the reply back with its ETag', async () => {
    get.mockResolvedValueOnce(reply('{"entries":[1]}', '"own.agent"'));
    expect(await chatApi.history('p1', 'main')).toEqual({ entries: [1], etag: '"own.agent"' });
    expect(get.mock.calls[0][0]).toBe('/api/projects/p1/chat?workstream=main');
    expect(get.mock.calls[0][1]).not.toHaveProperty('headers');
  });

  it('asks a delta with the cursor in the URL, and the ETag beside it', async () => {
    get.mockResolvedValueOnce(reply('{"entries":[2]}', '"v2.agent"'));
    expect(await chatApi.history('p1', 'main', { cursor: 'v1:s1:100:aa:bb:cc', etag: '"own.agent"' }))
      .toEqual({ entries: [2], etag: '"v2.agent"' });
    expect(get.mock.calls[0][0]).toBe('/api/projects/p1/chat?workstream=main&cursor=v1:s1:100:aa:bb:cc');
    expect(get.mock.calls[0][1]).toMatchObject({ headers: { 'If-None-Match': '"own.agent"' } });
  });

  it("sends the caller's ETag, and a 304 answers a marker with no body", async () => {
    get.mockResolvedValueOnce(reply('', undefined, 304));
    expect(await chatApi.history('p1', 'main', { etag: '"own.agent"' })).toEqual({ notModified: true });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][1]).toMatchObject({ headers: { 'If-None-Match': '"own.agent"' } });
  });

  it('fails rather than count a 304 to a whole request as nothing new', async () => {
    get.mockResolvedValueOnce(reply('', undefined, 304));
    await expect(chatApi.history('p1', 'main')).rejects.toThrow(/304/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('takes an empty 200 as nothing new when an ETag went out, and never parses it', async () => {
    get.mockResolvedValueOnce(reply('', undefined, 200));
    await expect(chatApi.history('p1', 'main', { etag: '"own.agent"' })).resolves.toEqual({ notModified: true });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('asks again, whole, for an empty 200 to a whole request', async () => {
    get.mockResolvedValueOnce(reply('', undefined, 200));
    get.mockResolvedValueOnce(reply('{"entries":[2]}', '"v2.agent"'));
    expect(await chatApi.history('p1', 'main')).toEqual({ entries: [2], etag: '"v2.agent"' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][1]).not.toHaveProperty('headers');
  });

  it('fails rather than parse an empty body a whole request was answered with twice', async () => {
    get.mockResolvedValue(reply('', undefined, 200));
    await expect(chatApi.history('p1', 'main')).rejects.toThrow(/empty/);
  });

  it('fails rather than hand on a body that is not JSON', async () => {
    get.mockResolvedValueOnce(reply('<html>proxy</html>', '"bad.agent"'));
    await expect(chatApi.history('p1', 'main')).rejects.toThrow();
  });

  it('has no ETag to hand back when the reply carries none', async () => {
    get.mockResolvedValueOnce(reply('{"entries":[1]}'));
    expect(await chatApi.history('p1', 'main')).toEqual({ entries: [1] });
  });

  it("puts a failed request's JSON body back as an object, so errorOf keeps its code", async () => {
    const err = Object.assign(new Error('Request failed with status code 503'), {
      response: { status: 503, data: '{"code":"offline","error":"The box is starting"}' },
    });
    get.mockRejectedValueOnce(err);
    await expect(chatApi.history('p1', 'main')).rejects.toMatchObject({ response: { data: { code: 'offline' } } });
  });
});
