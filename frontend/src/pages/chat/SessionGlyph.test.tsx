// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SessionGlyph } from './SessionGlyph';
import type { SessionIcon } from '../../types';

let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
beforeEach(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const show = (icon?: SessionIcon) => act(() => root.render(<SessionGlyph icon={icon} fallback={<span>Model or project</span>} />));
it('renders native emoji and inline images ahead of contextual automatic glyphs', () => {
  show({ choice: 'emoji', emoji: '🚀', imageId: null, src: null });
  expect(host.querySelector('.pg-emoji')?.textContent).toBe('🚀');
  expect(host.textContent).not.toContain('Model or project');
  show({ choice: 'image', imageId: 'i1', src: 'data:image/png;base64,cG5n' });
  expect(host.querySelector('img')?.src).toBe('data:image/png;base64,cG5n');
});
it.each([undefined, { choice: 'auto' as const, imageId: null, src: null }, { choice: 'image' as const, imageId: null, src: null }])('preserves the existing automatic glyph for %j', icon => {
  show(icon); expect(host.textContent).toBe('Model or project');
});
