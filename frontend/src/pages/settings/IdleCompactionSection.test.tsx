// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  user: {} as { idleCompaction?: boolean; idleCompactionFullAccess?: boolean },
  updatePreferences: vi.fn(),
}));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }));

import { IdleCompactionSection } from './IdleCompactionSection';

let root: Root;
let el: HTMLDivElement;
const render = () => act(() => root.render(<IdleCompactionSection />));
const sw = () => el.querySelector('#idle-compaction input[role="switch"], #idle-compaction input[type="checkbox"]') as HTMLInputElement | null;

beforeEach(() => {
  auth.user = {};
  auth.updatePreferences.mockReset();
  auth.updatePreferences.mockResolvedValue(undefined);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Settings > Idle compaction', () => {
  it('is left out while the account doesn\'t carry it (chat-idle-compaction-enabled off)', () => {
    render();
    expect(el.querySelector('#idle-compaction')).toBeNull();
  });

  it('shows the account\'s value and saves the switch as idleCompaction', async () => {
    auth.user = { idleCompaction: false };
    render();
    expect(el.textContent).toContain('Idle compaction');
    expect(sw()?.checked).toBe(false);
    await act(async () => { sw()!.click(); });
    expect(auth.updatePreferences).toHaveBeenCalledWith({ idleCompaction: true });
  });

  it('says Full access chats are left out only while they are (chat-idle-compaction-full-access-enabled)', () => {
    auth.user = { idleCompaction: true, idleCompactionFullAccess: false };
    render();
    expect(el.textContent).toContain("Full access chats aren't compacted while idle.");
    auth.user = { idleCompaction: true, idleCompactionFullAccess: true };
    render();
    expect(el.textContent).toContain('Only chats over 150k tokens');
    expect(el.textContent).not.toContain('Full access');
  });
});
