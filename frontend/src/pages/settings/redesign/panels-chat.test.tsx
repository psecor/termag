// @vitest-environment jsdom
// The redesigned Chat and Notifications sections: what they show and what
// they save. The account, the push helpers and the briefing API are stubbed;
// the sidebar's view setting is the real one (it lives in localStorage).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BriefingSchedule } from '../../../services/api';

const mocks = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  flags: {} as Record<string, unknown>,
  updatePreferences: vi.fn(),
  removeVoice: vi.fn(async () => undefined),
  voiceStatus: vi.fn(async () => ({ status: 'unavailable' })),
  schedule: vi.fn(),
  saveSchedule: vi.fn(),
  chatFlag: true,
}));
vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => ({ user: mocks.user, updatePreferences: mocks.updatePreferences }) }));
vi.mock('../../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../../flags')>('../../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  return { ...actual, demoVoiceApi: { status: mocks.voiceStatus, remove: mocks.removeVoice, temperature: async () => 0.75, preview: async () => undefined }, briefingsApi: { schedule: mocks.schedule, saveSchedule: mocks.saveSchedule } };
});
vi.mock('../../../chat/useChatTurnNotifications', () => ({
  useChatTurnEnabled: () => ({ flag: mocks.chatFlag }),
  usePushAvailable: () => false,
  currentPermission: () => 'default',
  pushConfigured: async () => false,
}));
vi.mock('../../../mobile/push', () => ({
  currentPushSupport: () => 'unsupported', enablePush: vi.fn(), pushEndpointRemembered: () => false, registerServiceWorker: vi.fn(),
}));

import { resetSidebarViewForTests, SIDEBAR_VIEW_KEY } from '../../../chat/sidebarView';
import { ChatPanel } from './ChatPanel';
import { NotificationsPanel } from './NotificationsPanel';

const SCHEDULE: BriefingSchedule = { enabled: false, time: '08:30', timezone: null, days: [1, 2, 3, 4, 5], slackDm: false };

let root: Root;
let el: HTMLDivElement;
const render = async (node: React.ReactNode) => {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
};
const click = async (t: Element | null | undefined) => { expect(t).toBeTruthy(); await act(async () => { (t as HTMLElement).click(); }); };
const byLabel = (label: string) => el.querySelector(`[aria-label="${label}"]`);
const radio = (text: string) => [...el.querySelectorAll('label')].find(l => l.textContent?.includes(text))?.querySelector('input');

beforeEach(() => {
  localStorage.clear();
  resetSidebarViewForTests();
  mocks.user = { chatSendMode: 'steer', boxIdleNotify: true, chatTurnNotify: false };
  mocks.flags = { 'simple-ui-chrome-refresh-enabled': true };
  mocks.chatFlag = true;
  mocks.updatePreferences.mockReset().mockResolvedValue(undefined);
  mocks.schedule.mockReset().mockResolvedValue(SCHEDULE);
  mocks.saveSchedule.mockReset().mockImplementation(async (s: BriefingSchedule) => s);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Chat', () => {
  it('shows steer and queue as cards and saves the choice', async () => {
    await render(<ChatPanel />);
    expect(radio('Steer: send it now')?.checked).toBe(true);
    await click(radio('Queue: send when the turn ends'));
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ chatSendMode: 'queue' });
  });

  it('leaves steer and queue out before the account has loaded its setting, and keeps the sidebar options', async () => {
    mocks.flags = { 'simple-ui-chrome-refresh-enabled': true };
    mocks.user = { ...mocks.user, chatSendMode: undefined };
    await render(<ChatPanel />);
    expect(el.textContent).not.toContain('Steer');
    expect(el.textContent).toContain('Sidebar');
  });

  it('shows Idle compaction when the account carries it, and saves the switch', async () => {
    mocks.user = { ...mocks.user, idleCompaction: true };
    await render(<ChatPanel />);
    const sw = byLabel('Idle compaction') as HTMLInputElement;
    expect(sw.checked).toBe(true);
    await click(sw);
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ idleCompaction: false });
  });

  it('leaves Idle compaction out while the account doesn\'t carry it (chat-idle-compaction-enabled off)', async () => {
    await render(<ChatPanel />);
    expect(el.textContent).not.toContain('Idle compaction');
  });

  it('leaves the sidebar options out without the chrome refresh, whose sidebar is the only one that reads them', async () => {
    mocks.flags = {};
    await render(<ChatPanel />);
    expect(el.textContent).not.toContain('Sidebar');
  });

  it('changes the sidebar\'s view setting, the same one the View menu writes', async () => {
    await render(<ChatPanel />);
    const standard = [...el.querySelectorAll('[aria-label="Rows"] button')].find(b => b.textContent?.includes('Standard'));
    await click(standard);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_KEY) ?? '{}').density).toBe('standard');
  });

  it('shows Sort and Move to Older under Projects in the sidebar, and no Show', async () => {
    mocks.flags = { 'simple-ui-chrome-refresh-enabled': true, 'user-projects-enabled': true };
    await render(<ChatPanel />);
    expect(el.textContent).toContain('Move quiet sessions to Older after');
    expect(el.textContent).toContain('Sort');
    expect(byLabel('Show')).toBeNull();
  });
});

describe('Notifications', () => {
  it('lists every ping by where it goes, with the box notice on', async () => {
    await render(<NotificationsPanel />);
    expect(el.textContent).toContain('A chat answers and it\'s your turn');
    expect(el.textContent).toContain('termag stops an idle box');
    expect(el.textContent).toContain('Your daily briefing is ready');
    expect(el.textContent).toContain('An automation was paused');
    expect((byLabel('Slack DM when termag stops one of my boxes') as HTMLInputElement).checked).toBe(true);
    expect((byLabel('Slack DM when an automation is paused (always on)') as HTMLInputElement).disabled).toBe(true);
  });

  it('saves the box notice and the briefing DM at once', async () => {
    await render(<NotificationsPanel />);
    await click(byLabel('Slack DM when termag stops one of my boxes'));
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ boxIdleNotify: false });
    // Another tab changed the time since this one loaded: the DM save keeps it.
    mocks.schedule.mockResolvedValueOnce({ ...SCHEDULE, time: '07:00' });
    await click(byLabel('Slack DM with my daily briefing'));
    expect(mocks.saveSchedule).toHaveBeenCalledWith({ ...SCHEDULE, time: '07:00', slackDm: true });
    // The untouched draft follows the server's newer time: nothing left to save.
    expect([...el.querySelectorAll('button')].some(b => b.textContent === 'Save schedule')).toBe(false);
  });

  it('keeps an edit made while the DM switch is saving', async () => {
    let finish: (s: BriefingSchedule) => void = () => {};
    await render(<NotificationsPanel />);
    mocks.saveSchedule.mockImplementationOnce(() => new Promise<BriefingSchedule>(r => { finish = r; }));
    await click(byLabel('Slack DM with my daily briefing'));
    // Mid-save, the schedule is switched on in the form.
    await click(byLabel('Run a briefing on a schedule'));
    await act(async () => { finish({ ...SCHEDULE, slackDm: true }); });
    expect((byLabel('Run a briefing on a schedule') as HTMLInputElement).checked).toBe(true);
    expect([...el.querySelectorAll('button')].some(b => b.textContent === 'Save schedule')).toBe(true);
  });

  it('leaves the chat row out while chat notifications are off for the person', async () => {
    mocks.chatFlag = false;
    await render(<NotificationsPanel />);
    expect(el.textContent).not.toContain('A chat answers');
  });

  it('turns the briefing schedule on, picks days, and saves it with Save', async () => {
    await render(<NotificationsPanel />);
    await click(byLabel('Run a briefing on a schedule'));
    const sat = [...el.querySelectorAll('[aria-label="Days"] button')].find(b => b.textContent === 'Sat');
    await click(sat);
    const save = [...el.querySelectorAll('button')].find(b => b.textContent === 'Save schedule');
    await click(save);
    expect(mocks.saveSchedule).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, days: [1, 2, 3, 4, 5, 6] }));
    expect(el.querySelector('#briefing')).not.toBeNull();
  });
});


it('mounts and loads the redesigned voice panel only with the demo voice flag', async () => {
  mocks.voiceStatus.mockClear();
  mocks.removeVoice.mockClear();
  mocks.flags['demo-voice-enabled'] = false;
  await render(<ChatPanel />);
  expect(el.querySelector('#demo-voice')).toBeNull();
  expect(mocks.voiceStatus).not.toHaveBeenCalled();
  expect(el.textContent).not.toMatch(/Delete (saved demo )?voice/i);
  expect(mocks.removeVoice).not.toHaveBeenCalled();
  mocks.flags['demo-voice-enabled'] = true;
  await render(<ChatPanel />);
  expect(el.querySelector('#demo-voice')).not.toBeNull();
  expect(mocks.voiceStatus).toHaveBeenCalledOnce();
});
