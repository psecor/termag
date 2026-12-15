// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unsentFromAttached, unsentFromStop, unsentImages } from './unsentMessages';

describe('unsentFromStop', () => {
  it('keeps each message with its images', () => {
    const rows = unsentFromStop(['a', 'b'], [{ text: 'a', images: [{ mediaType: 'image/png', path: '~/.termag/chat-images/k/1.png' }, { mediaType: 'application/pdf', path: '~/p.pdf', name: 'x.pdf' }] }, { text: 'b' }]);
    expect(rows).toEqual([
      { text: 'a', images: [{ mediaType: 'image/png', path: '~/.termag/chat-images/k/1.png' }, { mediaType: 'application/pdf', path: '~/p.pdf', name: 'x.pdf' }] },
      { text: 'b', images: [] },
    ]);
  });
  it('keeps an image-only message', () => {
    const rows = unsentFromStop([''], [{ text: '', images: [{ path: '~/a.png' }] }]);
    expect(rows).toHaveLength(1);
    expect(rows[0].images[0].path).toBe('~/a.png');
  });
  it("falls back to the texts from a box that hasn't restarted", () => {
    expect(unsentFromStop(['one', 'two'], undefined)).toEqual([{ text: 'one', images: [] }, { text: 'two', images: [] }]);
  });
});

describe('unsentImages', () => {
  it('sends the images a failed send still has, without reading the box', async () => {
    const img = { id: 'i', mediaType: 'image/png', data: 'AAAA', src: 'data:image/png;base64,AAAA', name: 'a.png' };
    const row = unsentFromAttached('hi', [img]);
    expect(row.images).toEqual([{ mediaType: 'image/png', src: img.src, name: 'a.png' }]);
    expect(await unsentImages('p', 'main', row)).toEqual([img]);
  });
  it('says so when an image has no place on the box', async () => {
    await expect(unsentImages('p', 'main', { text: '', images: [{ mediaType: 'image/png' }] })).rejects.toThrow(/no longer on the box/);
  });
  it('says a stored PDF has to be attached again', async () => {
    await expect(unsentImages('p', 'main', { text: '', images: [{ mediaType: 'application/pdf', path: '~/a.pdf', name: 'r.pdf' }] })).rejects.toThrow(/r\.pdf can't be read back/);
  });
  it('reads a stored image back from the box as data to send', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchMock = vi.fn(async (_url: string) => ({ ok: true, status: 200, blob: async () => new Blob([png], { type: 'image/png' }) }));
    vi.stubGlobal('fetch', fetchMock);
    const [img] = await unsentImages('p1', 'main', { text: 'x', images: [{ mediaType: 'image/png', path: '~/.termag/chat-images/k/a.png' }] });
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/projects/p1/image?');
    expect(img.mediaType).toBe('image/png');
    expect(img.data).toBe('iVBORw==');
  });
  it('names a failed read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    await expect(unsentImages('p', 'main', { text: '', images: [{ mediaType: 'image/png', path: '~/a.png' }] })).rejects.toThrow(/HTTP 404/);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });
