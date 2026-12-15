// @vitest-environment jsdom
// The redesigned Settings page's frame: the flag picks it, the rail lists the
// sections, a URL opens one (old anchors too), and the keys flip sections and
// go back. The sections themselves are stubbed: they are today's, tested
// beside them.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  voiceStatus: vi.fn(async (_signal: AbortSignal) => ({ status: 'not_enrolled' })),
  removeVoice: vi.fn(),
  flags: {} as Record<string, unknown>,
}));
vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => ({ user: mocks.user, logout: vi.fn() }) }));
vi.mock('../../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../../flags')>('../../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../../../services/api', async importOriginal => ({
  ...await importOriginal<typeof import('../../../services/api')>(),
  demoVoiceApi: { status: mocks.voiceStatus, remove: mocks.removeVoice, temperature: async () => 0.75, preview: async () => undefined },
}));
vi.mock('../../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));
vi.mock('./SectionBody', () => ({ SectionBody: ({ id }: { id: string }) => <div data-testid="body">{id}<div id="briefing">briefing</div></div> }));
vi.mock('../../chat/SidebarChrome', () => ({
  AppRouter: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  accountInitials: (n: string) => n.slice(0, 2).toUpperCase(),
}));
// Today's page, stubbed: these tests are about which page the flag picks.
for (const m of ['CredentialsSection', 'SshKeysSection', 'DotfilesSection', 'CliDevicesSection', 'AppearanceSection', 'BriefingSection',
  'McpSection', 'NotificationsSection', 'ChatSendSection', 'BoxNoticesSection', 'BoxPlacementSection', 'TelemetrySection',
  'FileSharingSection', 'MyFilesSection', 'AccountSection']) {
  vi.doMock(`../${m}`, () => ({ [m]: () => <div>{`classic ${m}`}</div> }));
}

const { default: Settings } = await import('../../Settings');

let root: Root;
let el: HTMLDivElement;
let where = '';
function Where() { const l = useLocation(); where = `${l.pathname}${l.search}${l.hash}`; return null; }

function render(url: string) {
  act(() => root.render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/settings" element={<><Settings /><Where /></>} />
        <Route path="/settings/mcp" element={<><Settings /><Where /></>} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  ));
}
const body = () => el.querySelector('[data-testid="body"]')?.firstChild?.textContent;
const key = (k: string, o: KeyboardEventInit = {}) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })); });
const railNames = () => [...el.querySelectorAll('.settings-rail-name')].map(n => n.textContent);

beforeEach(() => {
  mocks.flags = { 'settings-redesign-enabled': true };
  mocks.user = { email: 'ada@example.com', displayName: 'Ada Lovelace', chatSendMode: 'steer' };
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Settings with settings-redesign-enabled off', () => {
  it('is today\'s page, unchanged', () => {
    mocks.flags = {};
    render('/settings');
    expect(el.querySelector('.settings-shell')).toBeNull();
    expect(el.querySelector('.dash-root')).not.toBeNull();
    expect(el.textContent).toContain('classic SshKeysSection');
  });
});

describe('the redesigned Settings page', () => {
  it('has Back to chat top-left, the rail in its groups, and opens on Account', () => {
    render('/settings?from=chat');
    const back = el.querySelector('.settings-back');
    expect(back?.textContent).toContain('Back to chat');
    expect(back?.getAttribute('href')).toBe('/');
    expect([...el.querySelectorAll('.settings-rail-group-name')].map(n => n.textContent)).toEqual(['Personal', 'Work', 'Connections', 'Other']);
    expect(railNames()).toEqual(['Account', 'Appearance', 'Chat', 'Notifications', 'Boxes', 'My files', 'Linked accounts', 'Connectors', 'SSH keys', 'Privacy', 'Lab']);
    expect(body()).toBe('account');
    expect(el.querySelector('.settings-shell')?.getAttribute('data-drill')).toBe('rail');
  });

  it('says Back to Lab from Lab, and keeps ?from=labs on the rail\'s links', () => {
    render('/settings?from=labs');
    expect(el.querySelector('.settings-back')?.textContent).toContain('Back to Lab');
    const ssh = [...el.querySelectorAll('.settings-rail-item')].find(a => a.textContent?.includes('SSH keys'));
    expect(ssh?.getAttribute('href')).toBe('/settings?from=labs#ssh-keys');
  });

  it('opens Spaces under Work only with the spaces flag on', () => {
    render('/settings#spaces');
    expect(railNames()).not.toContain('Spaces');
    expect(body()).toBe('account');
    act(() => root.unmount());
    root = createRoot(el);
    mocks.flags['settings-spaces-enabled'] = true;
    render('/settings#spaces');
    const rail = el.querySelector('[aria-current="page"]');
    expect(rail?.textContent).toContain('Spaces');
    expect(rail?.closest('.settings-rail-group')?.textContent).toContain('Work');
    expect(body()).toBe('spaces');
  });

  it('opens a section from its URL, and an old anchor as the section it moved to', () => {
    render('/settings#connectors');
    expect(body()).toBe('connectors');
    expect(el.querySelector('[aria-current="page"]')?.textContent).toContain('Connectors');
    expect(el.querySelector('.settings-shell')?.getAttribute('data-drill')).toBe('section');
    act(() => root.unmount());
    root = createRoot(el);
    render('/settings#briefing');
    expect(body()).toBe('notifications');
    act(() => root.unmount());
    root = createRoot(el);
    render('/settings/mcp?server=slack');
    expect(body()).toBe('connectors');
  });

  it('flips sections with j/k and Option+arrows, and goes back with Esc', () => {
    render('/settings#account');
    key('j');
    expect(body()).toBe('appearance');
    expect(where).toBe('/settings#appearance');
    key('ArrowDown', { altKey: true });
    expect(body()).toBe('chat');
    key('k');
    key('ArrowUp', { altKey: true });
    expect(body()).toBe('account');
    key('Escape');
    expect(where).toBe('/');
  });

  it('lists Projects with projects on, and leaves j/k to a list that has focus (its letters are typeahead), but not Esc', () => {
    mocks.flags['user-projects-enabled'] = true;
    render('/settings#projects');
    expect(railNames()).toContain('Projects');
    expect(body()).toBe('projects');
    const list = document.createElement('div');
    list.setAttribute('role', 'listbox');
    el.appendChild(list);
    act(() => { list.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })); });
    expect(where).toBe('/settings#projects');
    // Esc still goes back from it.
    act(() => { list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(where).toBe('/');
    list.remove();
  });

  it('leaves Esc and j/k to an open dialog', () => {
    render('/settings#account');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    key('Escape');
    key('j');
    expect(where).toBe('/settings#account');
    dialog.remove();
  });

  it('filters the rail as you search', () => {
    render('/settings');
    const input = el.querySelector('.settings-search input') as HTMLInputElement;
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'github');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(railNames()).toEqual(['Linked accounts']);
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'zebra');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(el.querySelector('.settings-rail-empty')?.textContent).toContain('zebra');
  });

});


it('leaves a classic voice deep link inactive until the authenticated user receives the flag', async () => {
  mocks.flags = {};
  mocks.voiceStatus.mockClear();
  mocks.removeVoice.mockClear();
  render('/settings#demo-voice');
  expect(el.querySelector('#demo-voice')).toBeNull();
  expect(el.textContent).not.toMatch(/Delete (saved demo )?voice/i);
  expect(mocks.removeVoice).not.toHaveBeenCalled();
  expect(mocks.voiceStatus).not.toHaveBeenCalled();
  mocks.flags['demo-voice-enabled'] = true;
  await act(async () => render('/settings#demo-voice'));
  expect(el.querySelector('#demo-voice')).not.toBeNull();
  expect(mocks.voiceStatus).toHaveBeenCalledOnce();
  const signal = mocks.voiceStatus.mock.calls[0]?.[0];
  mocks.flags['demo-voice-enabled'] = false;
  render('/settings#demo-voice');
  expect(el.querySelector('#demo-voice')).toBeNull();
  expect(el.textContent).not.toMatch(/Delete (saved demo )?voice/i);
  expect(mocks.removeVoice).not.toHaveBeenCalled();
  expect(signal?.aborted).toBe(true);
  expect(mocks.voiceStatus).toHaveBeenCalledOnce();
});

it('opens the redesigned demo voice anchor only when the flag is on', () => {
  render('/settings#demo-voice');
  expect(body()).toBe('account');
  mocks.flags['demo-voice-enabled'] = true;
  render('/settings#demo-voice');
  expect(body()).toBe('chat');
});
