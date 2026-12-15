import { describe, expect, it, vi } from 'vitest';
import { createVercelCatalog, parseVercelCatalog } from './vercelModels';
import { vercelCodexModels } from './vercelCodex';

describe('Vercel model catalog', () => {
  const data = { data: [
    {
      id: 'claude-code/example/long[1m]', name: 'Long', context_window: 1_000_000, type: 'language',
      description: 'Model description.', max_tokens: 200_000, tags: ['tool-use', 'reasoning'],
      zdr: 'none', no_training: 'all', pricing: { input: '0.0000003', output: '9e-7', varies_by_provider: true },
    },
    { id: 'claude-code/example/short', display_name: 'Short', context_window: 32_000, zdr: 'some', no_training: 'all' },
    { id: 'claude-code/example/training', zdr: 'all', no_training: 'none' },
    { id: 'claude-code/example/short', display_name: 'Duplicate' },
    { id: 'example/image', type: 'image' },
    { id: 'bad id' },
  ] };
  it('keeps upstream IDs and context windows and drops duplicate or unusable entries', () => {
    expect(parseVercelCatalog(data)).toMatchObject([
      {
        id: 'example/long', claudeCodeId: 'claude-code/example/long[1m]', label: 'Long', context: 1_000_000,
        vercel: {
          description: 'Model description.', maxOutput: 200_000, tags: ['tool-use', 'reasoning'],
          unavailableReason: 'no-zdr', pricing: { input: 0.3, output: expect.closeTo(0.9, 5), varies: true },
        },
      },
      {
        id: 'example/short', claudeCodeId: 'claude-code/example/short', label: 'Short', context: 32_000,
        vercel: { unavailableReason: undefined, providerDependent: true },
      },
      { id: 'example/training', vercel: { unavailableReason: 'no-training-protection' } },
    ]);
  });
  it('coalesces refreshes and keeps the last good list through failures', async () => {
    let now = 0;
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    const load = createVercelCatalog(fetcher, () => now);
    expect((await load()).some(model => model.id === 'meta/muse-ember')).toBe(true);
    now += 30_001;
    const refresh = load();
    expect(load()).toBe(refresh);
    const models = await refresh;
    expect(models).toEqual(parseVercelCatalog(data));
    expect(await load()).toBe(models);
    expect(fetcher).toHaveBeenCalledTimes(2);
    now += 300_001;
    expect(await load()).toBe(models);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('keeps the pilot models eligible for Codex when the first catalog request fails', async () => {
    const load = createVercelCatalog(vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')), () => 0);
    const fallback = await load();
    const muse = fallback.find(model => model.id === 'meta/muse-ember');
    expect(muse?.vercel).toMatchObject({ privacyEligible: true, tags: expect.arrayContaining(['tool-use']) });
    // A cold offer still names the Codex Gateway model instead of an empty set (services/vercelCodex.ts).
    expect(vercelCodexModels(fallback, [{
      slug: 'meta/muse-ember', supported_in_api: true, input_modalities: ['text'],
    }]).map(model => model.id)).toEqual(['meta/muse-ember']);
  });
});
