import { describe, expect, it, vi } from 'vitest';
import { adaptImagesForBackend, convertForFireworks, admitImages, preparePdf, base64Bytes, createImageCache, dragHasFiles, filesOf, isPdfFile, isChatImageType, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGES, scaledSize, storedImageUrl } from './chatImageData';

const file = (type: string, name = 'f') => ({ type, name }) as File;
const prepared = (mediaType: string) => ({ id: mediaType, mediaType, data: 'aGk=', src: `data:${mediaType};base64,aGk=`, name: 'f' });

describe('chat image helpers', () => {
  it('takes the four types the Messages API reads, never SVG', () => {
    for (const t of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) expect(isChatImageType(t)).toBe(true);
    expect(isChatImageType('image/svg+xml')).toBe(false);
    expect(isChatImageType('image/heic')).toBe(false);
  });

  it('keeps the cap inside the Messages API limit of 5 MB of base64', () => {
    expect(Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4).toBeLessThanOrEqual(5 * 1024 * 1024);
  });

  it('knows a file drag', () => {
    expect(dragHasFiles(['text/plain', 'Files'])).toBe(true);
    expect(dragHasFiles(['text/plain'])).toBe(false);
  });

  it('admits supported images up to the per-message limit, saying what it left out', () => {
    expect(admitImages(0, [file('image/png')])).toEqual({ take: [file('image/png')], note: null });
    const r = admitImages(MAX_CHAT_IMAGES - 1, [file('image/png', 'a'), file('image/heic', 'b'), file('image/jpeg', 'c')]);
    expect(r.take.map(f => f.name)).toEqual(['a']);
    expect(r.note).toMatch(/PNG, JPEG, GIF and WebP/);
    expect(r.note).toMatch(/At most 4 images/);
    expect(admitImages(MAX_CHAT_IMAGES, [file('image/png')]).take).toEqual([]);
  });

  it('takes every pasted or dropped file, and admits PDFs only where they are taken', () => {
    const list = Object.assign([file('image/png', 'a'), file('application/pdf', 'b.pdf'), file('', 'c.PDF'), file('text/plain', 'd.txt')], { length: 4 });
    expect(filesOf(list).map(f => f.name)).toEqual(['a', 'b.pdf', 'c.PDF', 'd.txt']);
    expect(filesOf(null)).toEqual([]);
    expect(isPdfFile(file('', 'c.PDF'))).toBe(true);
    expect(isPdfFile(file('application/octet-stream', 'c.PDF'))).toBe(true);
    expect(isPdfFile(file('text/plain', 'x.pdf'))).toBe(false);
    const without = admitImages(0, filesOf(list));
    expect(without.take.map(f => f.name)).toEqual(['a']);
    expect(without.note).toMatch(/^Only PNG, JPEG, GIF and WebP images can be sent$/);
    const withPdfs = admitImages(0, filesOf(list), true);
    expect(withPdfs.take.map(f => f.name)).toEqual(['a', 'b.pdf', 'c.PDF']);
    expect(withPdfs.note).toMatch(/images and PDFs can be sent/);
  });

  it('refuses a PDF over the cap rather than reading it', async () => {
    const big = { name: 'big.pdf', type: 'application/pdf', size: MAX_CHAT_IMAGE_BYTES + 1 } as File;
    await expect(preparePdf(big)).rejects.toThrow('big.pdf is larger than 3.8 MB');
  });

  it('scales the long edge down to the limit, keeping the shape', () => {
    expect(scaledSize(1000, 500)).toEqual({ width: 1000, height: 500 });
    expect(scaledSize(4000, 3000)).toEqual({ width: 2000, height: 1500 });
    expect(scaledSize(1000, 8000)).toEqual({ width: 250, height: 2000 });
    expect(scaledSize(10000, 1)).toEqual({ width: 2000, height: 1 });
  });

  it('counts base64 bytes from the length', () => {
    expect(base64Bytes(btoa('abc'))).toBe(3);
    expect(base64Bytes(btoa('ab'))).toBe(2);
    expect(base64Bytes(btoa('a'))).toBe(1);
  });

  it('reads a stored image through the project image route', () => {
    expect(storedImageUrl('p 1', 'main', '~/.termag/chat-images/k/a.png'))
      .toBe('/termag/api/projects/p%201/image?workstream=main&path=%7E%2F.termag%2Fchat-images%2Fk%2Fa.png');
  });
});

describe('images for the backend', () => {
  it('takes the formats a Fireworks chat must not send as they are', async () => {
    // Fireworks' endpoint refuses these two with a 400; PNG and JPEG pass.
    expect((await adaptImagesForBackend([prepared('image/webp'), prepared('image/gif')], 'fireworks')).map(i => i.id)).toEqual(['image/webp', 'image/gif']);
  });

  it('leaves images alone for the backends that read every format, and with no backend at all', async () => {
    const images = [prepared('image/webp'), prepared('image/gif'), prepared('image/png')];
    expect((await adaptImagesForBackend(images, undefined)).map(i => i.mediaType)).toEqual(images.map(i => i.mediaType));
    expect((await adaptImagesForBackend(images, 'codex')).map(i => i.mediaType)).toEqual(images.map(i => i.mediaType));
    expect((await adaptImagesForBackend(images, null)).map(i => i.mediaType)).toEqual(images.map(i => i.mediaType));
  });

  it('keeps a PNG as it is even on Fireworks', async () => {
    const png = prepared('image/png');
    const [out] = await adaptImagesForBackend([png], 'fireworks');
    expect(out.mediaType).toBe('image/png');
    expect(out.data).toBe(png.data);
  });

  it('returns the original when the browser cannot re-encode it, so the send still goes', async () => {
    // jsdom has no image decoder: the WebP's re-encode fails and the original goes out instead.
    const webp = prepared('image/webp');
    const [out] = await adaptImagesForBackend([webp], 'fireworks');
    expect(out.mediaType).toBe('image/webp');
    expect(out.data).toBe(webp.data);
  });

  it('re-encodes a WebP as a PNG when the browser can', async () => {
    // A canvas whose encode works: the drawImage runs, the PNG fits the cap,
    // and the converted copy carries the new media type and bytes.
    const ctx = { drawImage: vi.fn(), fillRect: vi.fn(), globalCompositeOperation: 'source-over' };
    const canvas = { width: 0, height: 0, getContext: () => ctx, toDataURL: vi.fn(() => 'data:image/png;base64,QUJD') };
    vi.stubGlobal('Image', class { onload: (() => void) | null = null; set src(_v: string) { queueMicrotask(() => this.onload?.()); } });
    vi.stubGlobal('document', { createElement: () => canvas });
    try {
      const out = await convertForFireworks({ id: 'img1', mediaType: 'image/webp', data: 'aGk=', src: 'data:image/webp;base64,aGk=', name: 'f' });
      expect(out.mediaType).toBe('image/png');
      expect(out.data).toBe('QUJD');
      expect(ctx.drawImage).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('stored image cache', () => {
  const setup = (max = 2) => {
    const revoked: string[] = [];
    const loads: string[] = [];
    const cache = createImageCache(async url => {
      loads.push(url);
      return url.startsWith('bad') ? { kind: 'error', message: 'HTTP 404' } : { kind: 'image', url: `blob:${url}` };
    }, u => revoked.push(u), max);
    return { cache, revoked, loads };
  };
  const settle = () => new Promise(r => setTimeout(r, 0));

  it('reads each image once while it stays cached', async () => {
    const { cache, loads } = setup();
    cache.hold('a').release();
    cache.hold('a').release();
    await settle();
    expect(loads).toEqual(['a']);
  });

  it('keeps a shown image\'s URL past eviction, and revokes it when its last thumbnail goes', async () => {
    const { cache, revoked } = setup(2);
    const a = cache.hold('a');
    const a2 = cache.hold('a');
    cache.hold('b').release();
    cache.hold('c').release();
    await settle();
    expect(cache.size()).toBe(2);
    expect(revoked).toEqual([]);
    expect(await a.loaded).toEqual({ kind: 'image', url: 'blob:a' });
    a.release();
    a.release();
    await settle();
    expect(revoked).toEqual([]);
    a2.release();
    await settle();
    expect(revoked).toEqual(['blob:a']);
  });

  it('revokes an evicted image nobody shows', async () => {
    const { cache, revoked } = setup(1);
    cache.hold('a').release();
    cache.hold('b').release();
    await settle();
    expect(revoked).toEqual(['blob:a']);
  });

  it('drops a failed read, so the next thumbnail tries again', async () => {
    const { cache, loads } = setup();
    const h = cache.hold('bad');
    expect(await h.loaded).toEqual({ kind: 'error', message: 'HTTP 404' });
    h.release();
    await settle();
    cache.hold('bad').release();
    expect(loads).toEqual(['bad', 'bad']);
  });
});
