// @vitest-environment jsdom
// The redesigned Account, Appearance and Lab sections: what they show and
// what they save. The theme and the CLI API are stubbed.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_THEME, type ThemeSettings } from '../../../theme/schema';

const mocks = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  flags: {} as Record<string, unknown>,
  theme: null as unknown as ThemeSettings,
  save: vi.fn(),
  logout: vi.fn(),
  updatePreferences: vi.fn(),
  list: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => ({ user: mocks.user, logout: mocks.logout, updatePreferences: mocks.updatePreferences }) }));
vi.mock('../../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../../flags')>('../../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../../../theme/ThemeProvider', () => ({
  useTheme: () => ({ theme: mocks.theme, saved: mocks.theme, preview: () => {}, save: mocks.save, saving: false }),
}));
vi.mock('../../../theme/daily/useDailyTheme', () => ({ useDailyTheme: () => ({ status: 'ready', theme: null }) }));
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  return { ...actual, cliDevicesApi: { list: mocks.list, revoke: mocks.revoke } };
});
vi.mock('../../chat/SidebarChrome', () => ({ accountInitials: (n: string) => n.slice(0, 2).toUpperCase() }));

import { AccountPanel } from './AccountPanel';
import { AppearancePanel } from './AppearancePanel';
import { LabPanel } from './LabPanel';

let root: Root;
let el: HTMLDivElement;
const render = async (node: React.ReactNode) => {
  await act(async () => root.render(<MemoryRouter initialEntries={['/settings#account']}>{node}</MemoryRouter>));
};
const click = async (target: Element | null | undefined) => {
  expect(target).toBeTruthy();
  await act(async () => { (target as HTMLElement).click(); });
};
const radio = (label: string) => [...el.querySelectorAll('label')].find(l => l.textContent?.includes(label))?.querySelector('input');
const switchFor = (name: string) => el.querySelector(`input[aria-label="${name}"]`);

beforeEach(() => {
  mocks.user = { email: 'ada@example.com', displayName: 'Ada Lovelace', unixUsername: 'ada', role: 'admin' };
  mocks.flags = { 'light-mode-enabled': true, 'daily-theme-enabled': true };
  mocks.theme = { ...DEFAULT_THEME };
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.updatePreferences.mockReset().mockResolvedValue(undefined);
  mocks.list.mockReset().mockResolvedValue([
    { id: 'd1', deviceName: 'ada-laptop', createdAt: '2026-11-01T00:00:00Z', lastUsedAt: '2026-11-22T15:00:00Z', expiresAt: '2026-11-29T15:00:00Z', tokenPrefix: 'tmg_cli_7Q2f' },
  ]);
  mocks.revoke.mockReset().mockResolvedValue(undefined);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Account', () => {
  it('shows who you are, the CLI sign-ins, setup again and, for admins, Admin', async () => {
    await render(<AccountPanel />);
    expect(el.textContent).toContain('Ada Lovelace');
    expect(el.textContent).toContain('unix user ada');
    expect(el.textContent).toContain('ada-laptop');
    expect(el.textContent).toContain('tmg_cli_7Q2f');
    expect(el.querySelector('a[href="/welcome"]')?.textContent).toContain('Start setup');
    expect(el.querySelector('a[href="/admin"]')?.textContent).toContain('Open Admin');
    expect(el.querySelector('#cli-devices')).not.toBeNull();
  });

  it('leaves Admin out for everyone else', async () => {
    mocks.user = { ...mocks.user, role: 'user' };
    await render(<AccountPanel />);
    expect(el.querySelector('a[href="/admin"]')).toBeNull();
  });

  it('asks before signing a CLI out, then removes it', async () => {
    await render(<AccountPanel />);
    const rowButton = [...el.querySelectorAll('button')].find(b => b.textContent === 'Sign out' && b.closest('#cli-devices'));
    await click(rowButton);
    const confirm = [...document.querySelectorAll('[role="alertdialog"] button')].find(b => b.textContent === 'Sign out');
    await click(confirm);
    expect(mocks.revoke).toHaveBeenCalledWith('d1');
    expect(el.textContent).not.toContain('ada-laptop');
  });
});

describe('Appearance', () => {
  it('offers Dark, Light and Match my computer, and saves the choice', async () => {
    await render(<AppearancePanel />);
    expect(radio('Dark')?.checked).toBe(true);
    await click(radio('Match my computer'));
    expect(mocks.save).toHaveBeenCalledWith({ ...DEFAULT_THEME, palette: 'system' });
  });

  it('shows a saved Match my computer as chosen', async () => {
    mocks.theme = { ...DEFAULT_THEME, palette: 'system' };
    await render(<AppearancePanel />);
    expect(radio('Match my computer')?.checked).toBe(true);
  });

  it('switches the theme of the day, and points to Lab for what only Lab shows', async () => {
    await render(<AppearancePanel />);
    await click(switchFor('Theme of the day'));
    expect(mocks.save).toHaveBeenCalledWith({ ...DEFAULT_THEME, dailyTheme: true });
    expect(el.querySelector('a[href="/settings#lab"]')).not.toBeNull();
    expect(el.textContent).not.toContain('Hyperspace starfield');
  });
});

describe('Lab', () => {
  it('holds the backdrop, terminal font and Lab sidebar switches, and saves each', async () => {
    await render(<LabPanel />);
    expect(radio('Hyperspace starfield')?.checked).toBe(true);
    await click(radio('JetBrains Mono'));
    expect(mocks.save).toHaveBeenLastCalledWith({ ...DEFAULT_THEME, terminalFont: 'jetbrains' });
    await click(switchFor('Show MetaTerm'));
    expect(mocks.save).toHaveBeenLastCalledWith({ ...DEFAULT_THEME, sidebarMetaTerm: true });
    await click(radio('Solid colour'));
    expect(mocks.save).toHaveBeenLastCalledWith({ ...DEFAULT_THEME, background: { mode: 'solid', color: expect.stringMatching(/^#/) } });
  });

  it("leaves Start in Lab out while the account doesn't carry it (start-in-lab-enabled off)", async () => {
    await render(<LabPanel />);
    expect(switchFor('Start in Lab')).toBeNull();
  });

  it('shows Start in Lab and saves it as a preference, not in the theme', async () => {
    mocks.user = { ...mocks.user, startInLab: false };
    await render(<LabPanel />);
    expect((switchFor('Start in Lab') as HTMLInputElement | null)?.checked).toBe(false);
    await click(switchFor('Start in Lab'));
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ startInLab: true });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('shows the swatches for a solid backdrop and saves a picked one', async () => {
    mocks.theme = { ...DEFAULT_THEME, background: { mode: 'solid', color: '#000000' } };
    await render(<LabPanel />);
    await click(el.querySelector('button[aria-label^="Navy"]'));
    expect(mocks.save).toHaveBeenLastCalledWith({ ...DEFAULT_THEME, background: { mode: 'solid', color: '#0b1a2e' } });
  });
});
