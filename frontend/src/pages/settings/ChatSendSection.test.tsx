// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: {} as { chatSendMode?: string },
  updatePreferences: vi.fn(),
  flags: {} as Record<string, unknown>,
}));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: mocks.user, updatePreferences: mocks.updatePreferences }) }));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});

import { ChatSendSection } from './ChatSendSection';

let root: Root;
let el: HTMLDivElement;
const render = () => act(() => root.render(<ChatSendSection />));
const radio = (label: string) => [...el.querySelectorAll('label')].find(l => l.textContent?.includes(label))?.querySelector('input') as HTMLInputElement;

beforeEach(() => {
  mocks.flags = {};
  mocks.user = { chatSendMode: 'steer' };
  mocks.updatePreferences.mockReset();
  mocks.updatePreferences.mockResolvedValue(undefined);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Settings > Chat', () => {
  it('shows nothing before the account has loaded its setting', () => {
    mocks.user = {};
    render();
    expect(el.textContent).toBe('');
  });

  it('shows Steer as the choice by default, and saves Queue', async () => {
    render();
    expect(el.querySelector('#chat-send')).not.toBeNull();
    expect(radio('Steer: send it now').checked).toBe(true);
    expect(el.textContent).toContain('Claude reads it after its next tool call, without stopping the turn');
    await act(async () => { radio('Queue: send it when the turn ends').click(); });
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ chatSendMode: 'queue' });
  });

  it('says how Queue works once chosen', () => {
    mocks.user = { chatSendMode: 'queue' };
    render();
    expect(radio('Queue: send it when the turn ends').checked).toBe(true);
    expect(el.textContent).toContain('Enter on an empty composer sends them now');
  });
});
