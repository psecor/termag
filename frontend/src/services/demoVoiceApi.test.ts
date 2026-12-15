// @vitest-environment jsdom
import { AxiosError, type AxiosResponse } from 'axios';
import { afterEach, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('axios', async importOriginal => {
  const actual = await importOriginal<typeof import('axios')>();
  return { ...actual, default: { ...actual.default, create: () => ({
    get, post,
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    defaults: { headers: { common: {} } },
  }) } };
});

import { demoVoiceApi } from './api';

const signal = new AbortController().signal;
const httpError = (status: number) => new AxiosError('HTTP error', undefined, undefined, undefined, {
  status, data: { error: 'HTTP error' },
} as AxiosResponse);

afterEach(() => { get.mockReset(); post.mockReset(); });

it.each(['not_enrolled', 'ready', 'unavailable', 'busy'])('accepts the account status %s', async status => {
  get.mockResolvedValue({ data: { status }, headers: { 'content-type': 'application/json' } });
  await expect(demoVoiceApi.status(signal)).resolves.toEqual({ status });
  expect(get).toHaveBeenCalledWith('/api/me/demo-voice', { signal });
});

it('treats the standalone SPA HTML fallback as unavailable', async () => {
  get.mockResolvedValue({ data: '<!doctype html><html></html>', headers: { 'content-type': 'text/html; charset=UTF-8' } });
  await expect(demoVoiceApi.status(signal)).resolves.toEqual({ status: 'unavailable' });
});

it('treats an explicit missing account route as unavailable', async () => {
  get.mockRejectedValue(httpError(404));
  await expect(demoVoiceApi.status(signal)).resolves.toEqual({ status: 'unavailable' });
});

it.each([401, 403, 503])('preserves HTTP %s errors', async status => {
  const error = httpError(status);
  get.mockRejectedValue(error);
  await expect(demoVoiceApi.status(signal)).rejects.toBe(error);
});

it.each([null, {}, { status: 'pending' }, 'plain text'])('rejects malformed status %j', async data => {
  get.mockResolvedValue({ data, headers: { 'content-type': 'application/json' } });
  await expect(demoVoiceApi.status(signal)).rejects.toThrow('Unexpected demo voice status response.');
});

it.each(['ERR_CANCELED', 'ERR_NETWORK'])('preserves %s without a response', async code => {
  const error = new AxiosError('Request failed', code);
  get.mockRejectedValue(error);
  await expect(demoVoiceApi.status(signal)).rejects.toBe(error);
});


it('retries a temporary preview access failure and returns the original WAV', async () => {
  vi.useFakeTimers();
  try {
    const outage = httpError(503);
    outage.response!.headers = { 'retry-after': '1' };
    const wav = new Blob(['fixture'], { type: 'audio/wav' });
    get.mockResolvedValueOnce({ data: { id: 'preview' } })
      .mockRejectedValueOnce(outage).mockResolvedValueOnce({ status: 200, data: wav });
    const result = demoVoiceApi.preview(signal, vi.fn(), true);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toBe(wav);
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      '/api/me/demo-voice/preview/jobs', '/api/me/demo-voice/preview/jobs/preview', '/api/me/demo-voice/preview/jobs/preview',
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it('stops preview polling on a confirmed denial', async () => {
  const revoked = httpError(403);
  get.mockResolvedValueOnce({ data: { id: 'preview' } }).mockRejectedValueOnce(revoked);
  await expect(demoVoiceApi.preview(signal, vi.fn(), true)).rejects.toBe(revoked);
  expect(get).toHaveBeenCalledTimes(2);
});


it.each([true, false])('retries a temporary access failure at the job endpoint (resume=%s)', async resume => {
  vi.useFakeTimers();
  try {
    const outage = httpError(503);
    outage.response!.headers = { 'retry-after': '1' };
    const request = resume ? get : post;
    const wav = new Blob(['fixture'], { type: 'audio/wav' });
    request.mockRejectedValueOnce(outage).mockResolvedValueOnce({ data: { id: 'preview' } });
    get.mockResolvedValueOnce({ status: 200, data: wav });
    const result = demoVoiceApi.preview(signal, vi.fn(), resume);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toBe(wav);
    expect(request.mock.calls.slice(0, 2).map(([path]) => path)).toEqual([
      '/api/me/demo-voice/preview/jobs', '/api/me/demo-voice/preview/jobs',
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it('does not repeat a preview start after an ambiguous network failure', async () => {
  const network = new AxiosError('Request failed', 'ERR_NETWORK');
  post.mockRejectedValueOnce(network);
  await expect(demoVoiceApi.preview(signal, vi.fn())).rejects.toBe(network);
  expect(post).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
});
