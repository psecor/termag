// @vitest-environment jsdom
// Settings › Privacy: what is and isn't recorded, and the chat-titles switch.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: {} as Record<string, unknown>, updatePreferences: vi.fn() }));
vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => ({ user: mocks.user, updatePreferences: mocks.updatePreferences }) }));

import { PrivacyPanel } from './PrivacyPanel';

let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  mocks.user = {};
  mocks.updatePreferences.mockReset().mockResolvedValue(undefined);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Settings › Privacy', () => {
  it('says what is recorded and what never is, and lands old #telemetry links', async () => {
    await act(async () => root.render(<PrivacyPanel />));
    expect(el.textContent).toContain('Recorded');
    // Scoped to telemetry, so it doesn't read as a promise about chat history.
    expect(el.textContent).toContain('Telemetry');
    expect(el.textContent).toContain('Never in telemetry');
    expect(el.textContent).toContain('Your prompts');
    expect(el.querySelector('#telemetry')).not.toBeNull();
  });

  it('switches chat titles off, on by default', async () => {
    await act(async () => root.render(<PrivacyPanel />));
    const sw = el.querySelector('input[aria-label="Include my chat titles"]') as HTMLInputElement;
    expect(sw.checked).toBe(true);
    await act(async () => { sw.click(); });
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ telemetryTitles: false });
  });

  it('shows a saved opt-out as off, and turns it back on', async () => {
    mocks.user = { telemetryTitles: false };
    await act(async () => root.render(<PrivacyPanel />));
    const sw = el.querySelector('input[aria-label="Include my chat titles"]') as HTMLInputElement;
    expect(sw.checked).toBe(false);
    expect(el.textContent).toContain('Off: chat titles stay out');
    await act(async () => { sw.click(); });
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ telemetryTitles: true });
  });
});
