// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChangeSessionIconDialog } from './ChangeSessionIconDialog';
import type { SessionIcon } from '../../types';

const mocks = vi.hoisted(() => ({ save: vi.fn(), list: vi.fn(), load: vi.fn(), importEmoji: vi.fn() }));
vi.mock('../../services/api', async original => {
  const actual = await original<typeof import('../../services/api')>();
  return { ...actual, chatsApi: { ...actual.chatsApi, setIcon: mocks.save }, userProjectsApi: { ...actual.userProjectsApi, emoji: mocks.list, importEmoji: mocks.importEmoji } };
});
vi.mock('./projectEmoji', async original => ({ ...await original<typeof import('./projectEmoji')>(), loadEmoji: mocks.load }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const saved = vi.fn(async () => {}), close = vi.fn();
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  vi.clearAllMocks();
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} });
  mocks.save.mockReset().mockResolvedValue({ ok: true });
  mocks.list.mockResolvedValue([]);
  mocks.load.mockResolvedValue([{ char: '🚀', short_names: ['rocket'], name: 'ROCKET', category: 'Travel & Places', sort_order: 1 }]);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const press = async (text: string) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text)!;
  expect(button).toBeDefined();
  await act(async () => button.click());
};
function show(icon?: SessionIcon) {
  act(() => root.render(<ChangeSessionIconDialog session={{ projectId: 'p1', workstream: 'review', title: 'Review', icon }} onSaved={saved} onClose={close} />));
}

it('saves a standard emoji from the shared picker above the session dialog', async () => {
  show(); await press('Emoji…'); await flush();
  const overlay = document.querySelector<HTMLElement>('.pi-emoji-overlay')!;
  expect(overlay.parentElement).toBe(document.body);
  expect(Number(getComputedStyle(overlay).zIndex)).toBeGreaterThan(0);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label=":rocket:"]')!.click());
  await press('Save');
  expect(mocks.save).toHaveBeenCalledWith('p1', 'review', { choice: 'emoji', emoji: '🚀' });
  expect(saved).toHaveBeenCalled(); expect(close).toHaveBeenCalled();
});

it('imports a custom emoji before saving its owned image id', async () => {
  mocks.list.mockResolvedValueOnce([{ name: 'party', aliases: [] }]);
  mocks.importEmoji.mockResolvedValueOnce({ id: 'custom', mimeType: 'image/gif', src: 'data:image/gif;base64,R0lGODlh', path: null });
  show(); await press('Emoji…'); await flush();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label=":party:"]')!.click());
  await press('Save');
  expect(mocks.importEmoji).toHaveBeenCalledWith('party');
  expect(mocks.save).toHaveBeenCalledWith('p1', 'review', { choice: 'image', iconId: 'custom' });
});

it('keeps the current tile while Automatic is selected and saves the reset', async () => {
  show({ choice: 'emoji', emoji: '🚀', imageId: null, src: null });
  await act(async () => document.querySelector<HTMLInputElement>('input[type="radio"][value="auto"]')!.click());
  expect(document.querySelector('[aria-label="Current: Current"]')).not.toBeNull();
  await press('Save');
  expect(mocks.save).toHaveBeenCalledWith('p1', 'review', { choice: 'auto' });
});

it('keeps a current image selected and reports save errors without dismissing', async () => {
  mocks.save.mockRejectedValueOnce({ response: { data: { error: 'Session not found' } } });
  show({ choice: 'image', imageId: 'old', src: 'data:image/png;base64,cG5n' });
  expect(document.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value).toBe('img:old');
  await press('Save');
  expect(document.body.textContent).toContain('Session not found');
  expect(close).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
  await press('Cancel'); expect(close).toHaveBeenCalled();
});

it('shows an empty emoji search without losing the session dialog or its Cancel', async () => {
  mocks.load.mockResolvedValueOnce([]);
  show(); await press('Emoji…'); await flush();
  expect(document.querySelector('.pi-emoji-overlay')?.textContent).toContain('No emoji found');
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('.pi-emoji-overlay button')].find(b => b.textContent === 'Cancel')!;
  await act(async () => cancel.click());
  expect(document.querySelector('[aria-label="Change icon for Review"]')).not.toBeNull();
  expect(close).not.toHaveBeenCalled(); expect(mocks.save).not.toHaveBeenCalled();
});
