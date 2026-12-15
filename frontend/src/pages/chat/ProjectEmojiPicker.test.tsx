// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ load: vi.fn(), list: vi.fn(), importEmoji: vi.fn() }));
vi.mock('./projectEmoji', async original => ({ ...await original<typeof import('./projectEmoji')>(), loadEmoji: mocks.load }));
vi.mock('../../services/api', () => ({ userProjectsApi: { emoji: mocks.list, importEmoji: mocks.importEmoji } }));
import { ProjectEmojiPicker } from './ProjectEmojiPicker';
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  mocks.load.mockReset().mockResolvedValue([{ char: '🚀', short_names: ['rocket'], name: 'ROCKET', category: 'Travel & Places', sort_order: 1 }]);
  mocks.list.mockReset().mockResolvedValue([]);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
it('chooses an emoji and closes the dialog', async () => {
  const onPick = vi.fn(), onClose = vi.fn();
  act(() => root.render(<ProjectEmojiPicker onPick={onPick} onClose={onClose} onCustom={vi.fn()} />));
  await flush();
  await act(async () => { (document.querySelector('[aria-label=":rocket:"]') as HTMLButtonElement).click(); });
  expect(onPick).toHaveBeenCalledWith('🚀'); expect(onClose).toHaveBeenCalled();
});
it.each([500, 100000, 250000])('layers its body portal above a launching overlay at %i', async layer => {
  const close = vi.fn();
  act(() => root.render(<div style={{ position: 'fixed', zIndex: layer }}><div style={{ position: 'relative', zIndex: 1 }}>
    <ProjectEmojiPicker onPick={vi.fn()} onClose={close} onCustom={vi.fn()} />
  </div></div>));
  await flush();
  const overlay = document.querySelector('.pi-emoji-overlay')!;
  expect(host.contains(overlay)).toBe(false);
  expect(Number(getComputedStyle(overlay).zIndex)).toBeGreaterThan(layer);
  const cancel = Array.from(overlay.querySelectorAll('button')).find(button => button.textContent === 'Cancel')!;
  act(() => { cancel.click(); });
  expect(close).toHaveBeenCalled();
});
it('shows empty and failed dataset states without blocking Cancel', async () => {
  mocks.load.mockResolvedValueOnce([]);
  const close = vi.fn();
  act(() => root.render(<ProjectEmojiPicker onPick={vi.fn()} onClose={close} onCustom={vi.fn()} />));
  await flush();
  expect(document.body.textContent).toContain('No emoji found');
  act(() => root.unmount()); root = createRoot(host);
  mocks.load.mockRejectedValueOnce(new Error('offline'));
  act(() => root.render(<ProjectEmojiPicker onPick={vi.fn()} onClose={close} onCustom={vi.fn()} />));
  await flush();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not load standard emoji');
});
