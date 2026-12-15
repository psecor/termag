// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { lockDrag } from './dragLock';

describe('lockDrag', () => {
  it('marks the document while dragging and clears on release, once or twice', () => {
    const release = lockDrag();
    expect(document.documentElement.hasAttribute('data-resizing')).toBe(true);
    release();
    release();
    expect(document.documentElement.hasAttribute('data-resizing')).toBe(false);
  });

  it('clears when the window loses focus mid-drag', () => {
    lockDrag();
    window.dispatchEvent(new Event('blur'));
    expect(document.documentElement.hasAttribute('data-resizing')).toBe(false);
  });
});
