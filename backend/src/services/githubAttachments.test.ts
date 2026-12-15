import { describe, it, expect } from 'vitest';
import { AttachmentError, attachmentName, sniffAttachmentType, uploadRepository } from './githubAttachments';

const bytes = (...xs: number[]) => Buffer.from(xs);
const ftyp = (brand: string) => Buffer.concat([bytes(0, 0, 0, 0x18), Buffer.from('ftyp'), Buffer.from(brand), Buffer.alloc(8)]);

describe('sniffAttachmentType', () => {
  it('knows images and videos by their first bytes', () => {
    expect(sniffAttachmentType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe('image/png');
    expect(sniffAttachmentType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffAttachmentType(Buffer.from('GIF89a'))).toBe('image/gif');
    expect(sniffAttachmentType(Buffer.concat([Buffer.from('RIFF'), bytes(0, 0, 0, 0), Buffer.from('WEBPVP8 ')]))).toBe('image/webp');
    expect(sniffAttachmentType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0))).toBe('video/webm');
    expect(sniffAttachmentType(ftyp('isom'))).toBe('video/mp4');
    expect(sniffAttachmentType(ftyp('qt  '))).toBe('video/quicktime');
  });

  it('refuses everything else, SVG and a RIFF that is not WebP included', () => {
    expect(sniffAttachmentType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffAttachmentType(Buffer.concat([Buffer.from('RIFF'), bytes(0, 0, 0, 0), Buffer.from('WAVE')]))).toBeNull();
    expect(sniffAttachmentType(Buffer.alloc(0))).toBeNull();
  });
});

describe('attachmentName', () => {
  it('keeps a safe base name and the extension of the real type', () => {
    expect(attachmentName('shots/after.png', 'image/png')).toBe('after.png');
    expect(attachmentName('dark mode (v2).JPG', 'image/jpeg')).toBe('dark-mode-v2.jpg');
    expect(attachmentName('evil.svg', 'image/png')).toBe('evil.png');
    expect(attachmentName('../../.png', 'image/png')).toBe('attachment.png');
    expect(attachmentName(undefined, 'video/mp4')).toBe('attachment.mp4');
  });
});

describe('uploadRepository', () => {
  it("passes GitHub's 403 on (SSO, an OAuth-app restriction, a secondary rate limit) instead of calling it a 502", async () => {
    const f = async () => new Response(JSON.stringify({ message: 'Resource protected by organization SAML enforcement' }), { status: 403 });
    const err = await uploadRepository(f, 'gho_fake', 'acme/web').catch(e => e);
    expect(err).toBeInstanceOf(AttachmentError);
    expect(err.status).toBe(403);
    expect(err.message).toContain('SAML');
  });
});
