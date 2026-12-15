// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Composer tips: the card, its buttons and its states, with the server and the flag stubbed.
const api = vi.hoisted(() => ({ list: vi.fn(), shown: vi.fn(), answer: vi.fn(), undo: vi.fn() }));
const flag = vi.hoisted(() => ({ on: true }));
vi.mock('../../services/api', () => ({ composerTipsApi: api }));
vi.mock('../../flags', () => ({ FLAGS: { chatComposerTips: 'chat-composer-tips-enabled' }, useFlag: () => flag.on }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: async () => {} }));

import { CLOCK_MS, ComposerTip, DISMISSED_MS, DONE_MS } from './ComposerTip';
import { tipStates } from './tipStates';
import type { Tip, TipContext, TipMoment } from './types';

let root: Root;
let el: HTMLDivElement;
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const all = () => [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')];
const control = (name: string) => all().find(b => (b.getAttribute('aria-label') ?? b.textContent)?.trim() === name);
const press = async (name: string) => {
  const b = control(name);
  if (!b) throw new Error(`no ${name}: ${all().map(x => x.textContent).join(' | ')}`);
  await act(async () => { b.click(); });
  await flush();
};

const acted = { done: false };
const act1 = vi.fn(async () => { acted.done = true; });
const undo1 = vi.fn(async () => {});
const TIP: Tip<TipMoment> = {
  id: 'try-it', priority: 1, when: () => (acted.done ? null : { at: Date.now() - 1000 }),
  copy: (_m, phone) => ({ title: phone ? 'Short title' : 'It would have helped here', body: 'Because of this chat.', action: 'Turn it on' }),
  act: act1, undo: undo1,
  done: { title: 'It is on', body: 'Your chats get it.', settings: { label: 'Settings › Chat', href: '/settings#chat' } },
};
const ctx = (running = false) => ({ user: {}, project: { role: 'owner' }, chat: { running }, trust: null, claudeCode: true, now: Date.now() }) as unknown as TipContext;

function render(props: Partial<Parameters<typeof ComposerTip>[0]> = {}) {
  act(() => root.render(<MemoryRouter><ComposerTip ctx={ctx()} blocked={false} phone={false} tips={[TIP]} {...props} /></MemoryRouter>));
}

beforeEach(() => {
  vi.clearAllMocks();
  flag.on = true;
  acted.done = false;
  tipStates.reset();
  api.list.mockResolvedValue([]);
  api.shown.mockImplementation(async (tipId: string) => ({ tipId, shownAt: new Date().toISOString(), kind: null, until: null }));
  api.answer.mockImplementation(async (tipId: string, a: Record<string, unknown>) => ({ tipId, shownAt: new Date().toISOString(), kind: 'dismiss' in a ? 'dismiss' : 'snooze', until: 'dismiss' in a ? null : new Date(Date.now() + 7 * 864e5).toISOString() }));
  api.undo.mockResolvedValue(undefined);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); vi.useRealTimers(); });

describe('ComposerTip', () => {
  it('shows the tip once its states are read, and marks it shown', async () => {
    render();
    await flush();
    expect(el.querySelector('.composer-tip-title')?.textContent).toBe('It would have helped here');
    expect(control('Turn it on')).toBeTruthy();
    expect(control('Dismiss')).toBeTruthy();
    expect(api.shown).toHaveBeenCalledWith('try-it');
    // Flat: the card itself draws no border (12-8).
    expect(el.querySelector('.composer-tip')?.getAttribute('style') ?? '').not.toMatch(/border/);
  });

  it('shows nothing with the flag off, while blocked, or while a turn runs', async () => {
    flag.on = false;
    render();
    await flush();
    expect(el.querySelector('.composer-tip')).toBeNull();
    expect(api.list).not.toHaveBeenCalled();
    flag.on = true;
    render({ blocked: true });
    await flush();
    expect(el.querySelector('.composer-tip')).toBeNull();
    render({ ctx: ctx(true) });
    await flush();
    expect(el.querySelector('.composer-tip')).toBeNull();
  });

  it('turns it on, then shows the confirm with Undo and the setting, which goes after a while', async () => {
    render();
    await flush();
    vi.useFakeTimers();
    await press('Turn it on');
    expect(act1).toHaveBeenCalled();
    expect(el.querySelector('.composer-tip-title')?.textContent).toBe('It is on');
    expect(el.querySelector('a.composer-tip-link')?.getAttribute('href')).toBe('/settings#chat');
    expect(control('Undo')).toBeTruthy();
    // The action changed what the tip reads (the person's setting), as /auth/me does after a save.
    render();
    expect(el.querySelector('.composer-tip-title')?.textContent).toBe('It is on');
    await act(async () => { vi.advanceTimersByTime(DONE_MS + 10); });
    expect(el.querySelector('.composer-tip')).toBeNull();
  });

  it('Undo puts it back and dismisses the tip', async () => {
    render();
    await flush();
    await press('Turn it on');
    await press('Undo');
    expect(undo1).toHaveBeenCalled();
    expect(api.answer).toHaveBeenCalledWith('try-it', { dismiss: true });
  });

  it('keeps the card and says so when the action fails', async () => {
    act1.mockRejectedValueOnce(new Error('403'));
    render();
    await flush();
    await press('Turn it on');
    expect(el.querySelector('.composer-tip-title')?.textContent).toBe('It would have helped here');
    expect(el.querySelector('.composer-tip-error')?.textContent).toMatch(/Couldn't turn it on/);
  });

  it('a Dismiss that fails to save brings the card back and says so', async () => {
    api.answer.mockRejectedValueOnce(new Error('down'));
    render();
    await flush();
    await press('Dismiss');
    await flush();
    expect(el.querySelector('.composer-tip-title')?.textContent).toBe('It would have helped here');
    expect(el.querySelector('[role="alert"]')?.textContent).toBe("Couldn't save that. Try again.");
  });

  it('keeps its own clock: a tip held by the day cap shows once the day is up', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    // Another tip first showed them a day ago, less half a minute.
    api.list.mockResolvedValue([{ tipId: 'other', shownAt: new Date(Date.now() - 864e5 + 30_000).toISOString(), kind: null, until: null }]);
    render();
    await flush();
    expect(el.querySelector('.composer-tip')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(CLOCK_MS); });
    await flush();
    expect(el.querySelector('.composer-tip-title')?.textContent).toBe('It would have helped here');
  });

  it('Dismiss is for good: one line says where the setting is, then it goes', async () => {
    render();
    await flush();
    vi.useFakeTimers();
    await press('Dismiss');
    expect(api.answer).toHaveBeenCalledWith('try-it', { dismiss: true });
    expect(el.querySelector('.composer-tip-gone')?.textContent).toMatch(/Won't show this again\. Settings › Chat has the setting\./);
    await act(async () => { vi.advanceTimersByTime(DISMISSED_MS + 10); });
    expect(el.querySelector('.composer-tip-gone')).toBeNull();
    expect(el.querySelector('.composer-tip')).toBeNull();
  });

  it('snoozes for a week from its menu', async () => {
    render();
    await flush();
    await press('Snooze');
    expect(all().map(b => b.textContent)).toEqual(expect.arrayContaining(['For a day', 'For a week', 'For a month', 'Until a date…']));
    await press('For a week');
    expect(api.answer).toHaveBeenCalledWith('try-it', { snooze: 'week' });
    expect(el.querySelector('.composer-tip')).toBeNull();
  });

  it('snoozes until a date picked from the calendar', async () => {
    render();
    await flush();
    await press('Snooze');
    await press('Until a date…');
    const day = [...document.querySelectorAll<HTMLElement>('.composer-tip-date [role="gridcell"] [role="button"]')].find(c => c.getAttribute('aria-disabled') !== 'true');
    expect(day).toBeTruthy();
    await act(async () => { day!.click(); });
    await flush();
    const [, body] = api.answer.mock.calls[0];
    const until = Date.parse(body.snoozeUntil);
    expect(until).toBeGreaterThan(Date.now());
    expect(new Date(until).getHours()).toBe(9);
  });

  it('on the phone: shorter copy, and Snooze and Dismiss in the ⋯ menu', async () => {
    render({ phone: true });
    await flush();
    expect(el.querySelector('.composer-tip-title')?.textContent).toBe('Short title');
    expect(control('Dismiss')).toBeUndefined();
    await press('Snooze or dismiss this tip');
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(m => m.textContent?.startsWith('Dismiss'));
    expect(item?.textContent).toContain("Don't show this tip again");
    await act(async () => { item!.click(); });
    await flush();
    expect(api.answer).toHaveBeenCalledWith('try-it', { dismiss: true });
  });
});
