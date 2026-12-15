import { describe, expect, it } from 'vitest';
import { sessionIconOf } from './sessionIcons';

describe('sessionIconOf', () => {
  it('returns automatic for an unset choice or deleted image', () => {
    expect(sessionIconOf({})).toEqual({ choice: 'auto', imageId: null, src: null });
    expect(sessionIconOf({ iconChoice: 'image', iconId: null, icon: null })).toEqual({ choice: 'auto', imageId: null, src: null });
    expect(sessionIconOf({ iconChoice: 'image', iconId: 'missing' })).toEqual({ choice: 'auto', imageId: null, src: null });
  });

  it('carries the emoji without a stale image', () => {
    expect(sessionIconOf({ iconChoice: 'emoji', iconEmoji: '🚀', iconId: 'old' })).toEqual({ choice: 'emoji', emoji: '🚀', imageId: null, src: null });
  });

  it('hydrates the image inline without exposing its bytes', () => {
    expect(sessionIconOf({ iconChoice: 'image', iconId: 'i1', icon: { mimeType: 'image/png', data: Buffer.from('png') } })).toEqual({
      choice: 'image', imageId: 'i1', src: 'data:image/png;base64,cG5n',
    });
  });
});
