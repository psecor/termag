// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  user: {} as { startInLab?: boolean },
  updatePreferences: vi.fn(),
}));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }));

import { StartInLabSection } from './StartInLabSection';

let root: Root;
let el: HTMLDivElement;
const render = () => act(() => root.render(<StartInLabSection />));
const sw = () => el.querySelector('#start-in-lab input[role="switch"], #start-in-lab input[type="checkbox"]') as HTMLInputElement | null;

beforeEach(() => {
  auth.user = {};
  auth.updatePreferences.mockReset();
  auth.updatePreferences.mockResolvedValue(undefined);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Settings > Start in Lab', () => {
  it("is left out while the account doesn't carry it (start-in-lab-enabled off)", () => {
    render();
    expect(el.querySelector('#start-in-lab')).toBeNull();
  });

  it("shows the account's value and saves the switch as startInLab", async () => {
    auth.user = { startInLab: false };
    render();
    expect(el.textContent).toContain('Start in Lab');
    expect(sw()?.checked).toBe(false);
    await act(async () => { sw()!.click(); });
    expect(auth.updatePreferences).toHaveBeenCalledWith({ startInLab: true });
  });

  it('says what still opens the chat', () => {
    auth.user = { startInLab: true };
    render();
    expect(sw()?.checked).toBe(true);
    expect(el.textContent).toContain('A link to a chat still opens the chat');
  });
});
