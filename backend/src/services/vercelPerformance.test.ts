import { expect, it, vi } from 'vitest';
import { parseVercelCatalog } from './vercelModels';
import { createVercelPerformance, parseVercelPerformance } from './vercelPerformance';

const route = (speed: number | null, latency: number | null, privacy = { has_zdr: true, has_no_training: true }, status = 0) => ({
  ...privacy, status, throughput_last_1h: { p50: speed }, latency_last_1h: { p50: latency },
});
const response = (...endpoints: ReturnType<typeof route>[]) => ({ data: { endpoints } });

it('uses the best observed different medians from privacy-compatible routes', () => {
  expect(parseVercelPerformance(response(
    route(55, 300),
    route(80, 700),
    route(1000, 30, { has_zdr: false, has_no_training: true }),
    route(550, 40, { has_zdr: true, has_no_training: false }),
    route(700, 40, undefined, 1),
    route(null, -1),
  ))).toEqual({ tokensPerSecond: 80, firstTokenMs: 300 });
});

it('deduplicates concurrent refreshes and skips models without an eligible route', async () => {
  const models = parseVercelCatalog({ data: [
    { id: 'example/unsupported', zdr: 'none' }, { id: 'example/models' },
  ] });
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(response(route(75, 940))));
  const read = createVercelPerformance(fetcher, () => 0);
  const request = read(models);
  expect(read(models)).toBe(request);
  expect(await request).toEqual({ models: { 'example/models': { tokensPerSecond: 75, firstTokenMs: 940 } }, refreshAfterMs: 900_000 });
  await read(models);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://ai-gateway.vercel.sh/v1/models/example/models/endpoints', expect.any(Object));
});

it('reports the remaining retry window for a partial response', async () => {
  const models = parseVercelCatalog({ data: [{ id: 'example/ready' }, { id: 'example/late' }] });
  let now = 0;
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(response(route(80, 500))))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(async () => Response.json(response(route(100, 400))));
  const read = createVercelPerformance(fetcher, () => now);
  expect(await read(models)).toMatchObject({ models: { 'example/ready': { tokensPerSecond: 80 } }, refreshAfterMs: 60_000 });
  now = 55_000;
  expect(await read(models)).toMatchObject({ refreshAfterMs: 5_000 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  now = 60_000;
  expect(await read(models)).toMatchObject({ models: { 'example/late': { tokensPerSecond: 100 } }, refreshAfterMs: 900_000 });
});

it('keeps the measurements a partial refresh did not re-measure, merging what it did', async () => {
  const models = parseVercelCatalog({ data: [{ id: 'example/a' }, { id: 'example/b' }, { id: 'example/c' }] });
  let now = 0;
  const failing = new Set<string>();
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async input => {
    const id = /\/models\/(.+)\/endpoints$/.exec(String(input))?.[1] ?? '';
    if (failing.has(id)) return new Response(null, { status: 503 });
    return Response.json(response(route(id.endsWith('/a') ? 50 : id.endsWith('/b') ? 60 : 70, 100)));
  });
  const read = createVercelPerformance(fetcher, () => now);
  expect(await read(models)).toMatchObject({
    models: { 'example/a': { tokensPerSecond: 50 }, 'example/b': { tokensPerSecond: 60 }, 'example/c': { tokensPerSecond: 70 } },
    refreshAfterMs: 900_000,
  });
  now = 900_000;
  failing.add('example/a');
  // b and c are measured again; a timed out, and the measurement it already had is still sortable.
  expect(await read(models)).toMatchObject({
    models: { 'example/a': { tokensPerSecond: 50 }, 'example/b': { tokensPerSecond: 60 }, 'example/c': { tokensPerSecond: 70 } },
    refreshAfterMs: 60_000,
  });
});

it('starts the next refresh where a deadline-short one stopped, so a large catalog reaches its tail', async () => {
  const models = parseVercelCatalog({ data: Array.from({ length: 12 }, (_, i) => ({ id: `example/m${i}` })) });
  let round = 0;
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const index = Number(/m(\d+)\/endpoints$/.exec(String(input))?.[1]);
    if (round === 1 && index >= 8) return Promise.resolve(Response.json(response(route(50, 100))));
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  });
  let now = 0;
  const read = createVercelPerformance(fetcher, () => now, 20);
  // AbortSignal.timeout does not hold the event loop by itself; keep it alive for the deadline.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    // Eight workers take the head and hold them until the deadline; nothing is measured.
    await expect(read(models)).rejects.toThrow('Vercel performance metrics unavailable.');
    round = 1;
    now = 60_000;
    // The next pass starts at m8, so the tail this catalog never reached is measured.
    expect(await read(models)).toMatchObject({
      models: { 'example/m8': { tokensPerSecond: 50 }, 'example/m11': { tokensPerSecond: 50 } },
      refreshAfterMs: 60_000,
    });
  } finally {
    clearInterval(keepAlive);
  }
});
