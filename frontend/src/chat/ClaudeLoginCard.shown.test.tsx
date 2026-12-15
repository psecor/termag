// @vitest-environment jsdom
// ClaudeLoginCard tells its host whether it draws a card (onShown), so the composer's tip waits only behind a card
// that is really there: signed in, it draws nothing and the tip can show.
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const status = vi.fn();
vi.mock('../services/api', () => ({
  claudeLoginApi: { status: (...args: unknown[]) => status(...args), start: vi.fn(), submit: vi.fn(), cancel: vi.fn() },
}));

import { ClaudeLoginCard } from './ClaudeLoginCard';

const view = (phase: string) => ({ loggedIn: phase === 'ready', authMethod: phase === 'ready' ? 'claude.ai' : 'none', phase });

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  status.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe('ClaudeLoginCard onShown', () => {
  it('says false when Claude is signed in, so a tip can show', async () => {
    status.mockResolvedValue(view('ready'));
    const onShown = vi.fn();
    await act(async () => root.render(<ClaudeLoginCard projectId="A" owner enabled onShown={onShown} />));
    await flush();
    expect(host.textContent).toBe('');
    expect(onShown).toHaveBeenLastCalledWith(false);
    expect(onShown).not.toHaveBeenCalledWith(true);
  });

  it('says true while a sign-in is needed, and false once it unmounts', async () => {
    status.mockResolvedValue(view('needed'));
    const onShown = vi.fn();
    await act(async () => root.render(<ClaudeLoginCard projectId="A" owner enabled onShown={onShown} />));
    await flush();
    expect(host.textContent).toMatch(/Sign in to Claude Enterprise/);
    expect(onShown).toHaveBeenLastCalledWith(true);
    await act(async () => root.render(<div />));
    expect(onShown).toHaveBeenLastCalledWith(false);
  });

  it('says false while disabled (a stored transcript)', async () => {
    status.mockResolvedValue(view('needed'));
    const onShown = vi.fn();
    await act(async () => root.render(<ClaudeLoginCard projectId="A" owner enabled={false} onShown={onShown} />));
    await flush();
    expect(onShown).toHaveBeenLastCalledWith(false);
    expect(onShown).not.toHaveBeenCalledWith(true);
  });
});
