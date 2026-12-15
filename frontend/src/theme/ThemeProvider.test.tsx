// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PALETTE_STORAGE_KEY, showStarfield } from './apply';
import { DEFAULT_THEME } from './schema';
import { ThemeProvider, useTheme } from './ThemeProvider';

/** What MainLayout reads: whether the workspace draws the starfield. */
function StarfieldProbe() { const { theme } = useTheme(); return <i data-starfield={String(showStarfield(theme))} />; }

const mocks = vi.hoisted(() => ({
  auth: { user: null as { theme: unknown } | null, loading: true },
  applyTheme: vi.fn(),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ ...mocks.auth, updatePreferences: vi.fn() }),
}));
// Calls through to the real applyTheme, so the cache and <html> assertions
// below see what a real apply would have done.
vi.mock('./apply', async importOriginal => {
  const actual = await importOriginal<typeof import('./apply')>();
  mocks.applyTheme.mockImplementation(actual.applyTheme);
  return { ...actual, applyTheme: mocks.applyTheme };
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.applyTheme.mockClear();
  mocks.auth = { user: null, loading: true };
  // What index.html's pre-paint script leaves for a light user.
  localStorage.setItem(PALETTE_STORAGE_KEY, 'light');
  document.documentElement.dataset.palette = 'light';
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  localStorage.clear();
  delete document.documentElement.dataset.palette;
});

describe('ThemeProvider', () => {
  it('follows the device under Match my computer, switching as it switches', () => {
    let light = false;
    const listeners = new Set<() => void>();
    const mq = {
      get matches() { return light; },
      addEventListener: (_: string, f: () => void) => listeners.add(f),
      removeEventListener: (_: string, f: () => void) => listeners.delete(f),
    };
    // jsdom has no matchMedia.
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => mq });
    try {
      mocks.auth = { user: { theme: { ...DEFAULT_THEME, palette: 'system' } }, loading: false };
      act(() => root.render(<ThemeProvider><StarfieldProbe /></ThemeProvider>));
      const starfield = () => host.querySelector('i')?.getAttribute('data-starfield');
      expect(document.documentElement.dataset.palette).toBeUndefined();
      expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('system');
      expect(starfield()).toBe('true');
      light = true;
      act(() => { for (const f of listeners) f(); });
      expect(document.documentElement.dataset.palette).toBe('light');
      // Consumers re-render too: the workspace drops the starfield, which is dark-only.
      expect(starfield()).toBe('false');
      // Choosing a palette stops following: the listener goes.
      mocks.auth = { user: { theme: { ...DEFAULT_THEME } }, loading: false };
      act(() => root.render(<ThemeProvider>{null}</ThemeProvider>));
      expect(listeners.size).toBe(0);
      expect(document.documentElement.dataset.palette).toBeUndefined();
    } finally {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
  });

  it('applies nothing while /auth/me is loading, so the pre-paint palette and its cache survive', () => {
    act(() => root.render(<ThemeProvider>{null}</ThemeProvider>));
    expect(mocks.applyTheme).not.toHaveBeenCalled();
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.dataset.palette).toBe('light');
  });

  it('applies the saved theme once the user arrives', () => {
    act(() => root.render(<ThemeProvider>{null}</ThemeProvider>));
    mocks.auth = { user: { theme: { ...DEFAULT_THEME, palette: 'light' } }, loading: false };
    act(() => root.render(<ThemeProvider>{null}</ThemeProvider>));
    expect(mocks.applyTheme).toHaveBeenCalledTimes(1);
    expect(mocks.applyTheme.mock.calls[0][0]).toEqual({ ...DEFAULT_THEME, palette: 'light' });
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.dataset.palette).toBe('light');
  });
});
