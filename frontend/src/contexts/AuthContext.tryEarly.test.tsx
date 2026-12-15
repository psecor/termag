// @vitest-environment jsdom
// Try early's opt-ins on the user: a save in flight across a switch can't put the old lists back.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ me: vi.fn(), updatePreferences: vi.fn() }));
vi.mock('../services/api', () => ({ authApi: { me: api.me, updatePreferences: api.updatePreferences } }));

import { AuthProvider, useAuth } from './AuthContext';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = { id: 'u1', email: 'e2e@termag.local', displayName: 'E2E', unixUsername: 'e2e', earlyAccess: [], earlyAccessOff: [] };
let root: Root;
let host: HTMLDivElement;
let seen: ReturnType<typeof useAuth> | null = null;

function Probe() { seen = useAuth(); return null; }

beforeEach(async () => {
  vi.resetAllMocks();
  seen = null;
  api.me.mockResolvedValue({ ...user });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(<AuthProvider><Probe /></AuthProvider>); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe('Try early opt-ins on the user', () => {
  it('keeps a switch\'s lists when a save that was in flight across it lands with the old ones (Bugbot on #1896)', async () => {
    let land!: (u: unknown) => void;
    api.updatePreferences.mockReturnValue(new Promise(r => { land = r; }));
    let saved: Promise<void> | undefined;
    await act(async () => { saved = seen!.updatePreferences({ chatTurnNotify: true } as never); });
    await act(async () => { seen!.noteEarlyAccess({ earlyAccess: ['terminal-tabs-enabled'], earlyAccessOff: [] }); });
    expect(seen?.user?.earlyAccess).toEqual(['terminal-tabs-enabled']);
    // The save's database write ran before the switch: its user has the old lists.
    await act(async () => { land({ ...user, chatTurnNotify: true }); await saved; });
    expect(seen?.user).toMatchObject({ chatTurnNotify: true, earlyAccess: ['terminal-tabs-enabled'], earlyAccessOff: [] });
  });

  it('leaves a save\'s user as it is when no switch was made', async () => {
    api.updatePreferences.mockResolvedValue({ ...user, earlyAccess: ['light-mode-enabled'] });
    await act(async () => { await seen!.updatePreferences({ chatTurnNotify: true } as never); });
    expect(seen?.user?.earlyAccess).toEqual(['light-mode-enabled']);
  });
});
