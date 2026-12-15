import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../slack/app', () => ({ getSlackApp: () => null }));
import { createEmojiCatalog } from './projectEmoji';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('workspace emoji', () => {
  it('resolves aliases, drops cycles and unsafe URLs, caches and single-flights', async () => {
    vi.useFakeTimers();
    const list = vi.fn(async () => ({ ok: true, emoji: {
      rocket: 'https://emoji.slack-edge.com/t/rocket/a.png', ship: 'alias:rocket', launch: 'alias:ship',
      bad: 'https://example.com/a', cycle: 'alias:cycle', missing: 'alias:nope',
    } }));
    const catalog = createEmojiCatalog(() => ({ emoji: { list } }) as never);
    const expected = [{ name: 'rocket', aliases: ['ship', 'launch'] }];
    expect(await Promise.all([catalog.list(), catalog.list()])).toEqual([expected, expected]);
    expect(await catalog.list()).toEqual(expected);
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3600001);
    await catalog.list();
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('degrades missing_scope and missing credentials to an empty list, logging once', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const list = vi.fn().mockRejectedValue({ data: { error: 'missing_scope' } });
    const catalog = createEmojiCatalog(() => ({ emoji: { list } }) as never);
    expect(await catalog.list()).toEqual([]);
    expect(await catalog.list()).toEqual([]);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(await createEmojiCatalog(() => null).list()).toEqual([]);
  });
  it('only fetches listed names, checks bytes and caps image size', async () => {
    const list = vi.fn(async () => ({ ok: true, emoji: { rocket: 'https://emoji.slack-edge.com/t/rocket/a.gif' } }));
    const catalog = createEmojiCatalog(() => ({ emoji: { list } }) as never);
    const fetcher = vi.fn(async () => new Response('GIF89ahello'));
    vi.stubGlobal('fetch', fetcher);
    await expect(catalog.bytes('https://example.com')).rejects.toThrow('No such workspace emoji');
    expect(fetcher).not.toHaveBeenCalled();
    expect(await catalog.image('rocket')).toMatch(/^data:image\/gif;base64,/);
    await catalog.bytes('rocket');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const tooBig = createEmojiCatalog(() => ({ emoji: { list } }) as never);
    fetcher.mockImplementationOnce(async () => new Response(Buffer.alloc(32769)));
    await expect(tooBig.bytes('rocket')).rejects.toThrow('over 32 KB');
  });
});
