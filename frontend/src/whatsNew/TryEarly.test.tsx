// @vitest-environment jsdom
// What's new's Try early tab: the flag, the count on the
// button and the tab, the rows and their states, and a switch.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TryEarlyAnswer, TryEarlyRow } from './tryEarly';
import { TRY_EARLY_SEEN_KEY } from './tryEarly';
import type { WhatsNewEntry } from './whatsNew';

const flags = vi.hoisted(() => ({ tryEarly: true }));
const api = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), feedback: vi.fn(), models: vi.fn() }));
const flagsApi = vi.hoisted(() => ({ get: vi.fn() }));
const { entries } = vi.hoisted(() => {
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = new Date();
  const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const e = (id: string, title: string, f: string[]) => ({ id, title, surface: 'termag', category: 'new', date: today, flags: f, body: 'Body.' }) as unknown as WhatsNewEntry;
  return { entries: [
    e('projects', 'Projects in the sidebar', ['user-projects-enabled']),
    e('project-cards', 'Cards for sessions', ['user-projects-enabled']),
    e('files', 'Project files', ['project-files-enabled', 'user-projects-enabled']),
    e('tabs', 'Terminal tabs', ['terminal-tabs-enabled']),
    e('light', 'Light mode', ['light-mode-enabled']),
    e('codex-gpt-in-chat', 'Codex with GPT models in the chat', ['chat-codex-enabled']),
  ] };
});

vi.mock('../flags', async importOriginal => {
  const real = await importOriginal<typeof import('../flags')>();
  return {
  ...real,
  // Spied, so a test sees the values the switch loads.
  setFlagValues: vi.fn(real.setFlagValues),
  useFlag: (key: string, fallback: unknown) => (key === 'whats-new-enabled' ? true : key === 'try-early-enabled' ? flags.tryEarly : fallback),
  useOnFlags: () => new Set<string>(),
  };
});
vi.mock('./whatsNew', async importOriginal => ({ ...(await importOriginal<typeof import('./whatsNew')>()), WHATS_NEW_ENTRIES: entries }));
vi.mock('../services/api', () => ({ tryEarlyApi: api, featureFlagsApi: flagsApi, providersApi: { models: api.models } }));
vi.mock('../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

import { useWhatsNewDialog, whatsNewLabel } from './useWhatsNew';
import { setFlagValues } from '../flags';
import { resetTryEarlyForTests } from './useTryEarly';
import { resetBackendChoicesForTests, useBackendChoices, useBackendChoicesAnswered } from '../providers/useBackendChoices';

const row = (flag: string, title: string, entry: string, state: TryEarlyRow['state'], extra: Partial<TryEarlyRow> = {}) =>
  ({ flag, title, line: `What ${title} does.`, entry, requires: [], requiredBy: [], state, ...extra }) as TryEarlyRow;
const projects = (state: TryEarlyRow['state']) => row('user-projects-enabled', 'Projects in the sidebar', 'projects', state, { requiredBy: ['project-files-enabled' as never] });
const files = (state: TryEarlyRow['state']) => row('project-files-enabled', 'Project files', 'files', state, { requires: ['user-projects-enabled' as never] });
const answer = (rows: TryEarlyRow[], earlyAccess: string[] = [], earlyAccessOff: string[] = []): TryEarlyAnswer => ({ rows, earlyAccess, earlyAccessOff });

let root: Root;
let host: HTMLDivElement;

function Harness() {
  const w = useWhatsNewDialog('termag');
  return <>
    <button type="button" className="open" aria-label={whatsNewLabel(w.unseen)} onClick={w.open} />
    <button type="button" className="open-early" data-unseen={w.tryEarlyUnseen} onClick={() => w.openTab('try-early')} />
    {w.dialog}
  </>;
}

const tab = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(t => t.textContent?.startsWith(name));
const rowEl = (flag: string) => document.querySelector<HTMLElement>(`.try-early-row[data-flag="${flag}"]`);
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

async function openOnTryEarly() {
  await act(async () => { document.querySelector<HTMLButtonElement>('button.open-early')!.click(); });
  await vi.waitFor(() => expect(document.querySelector('.try-early-intro, .whats-new-empty')).not.toBeNull(), { timeout: 5000 });
}

beforeAll(async () => { await import('./WhatsNewDialog'); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('termag.whatsNew.seen', JSON.stringify(entries.map(e => e.id)));
  flags.tryEarly = true;
  resetTryEarlyForTests();
  api.get.mockReset();
  api.set.mockReset();
  flagsApi.get.mockReset();
  flagsApi.get.mockResolvedValue({ flags: {} });
  const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
  if (!css?.escape) (globalThis as { CSS?: unknown }).CSS = { ...css, escape: (v: string) => v.replace(/[^\w-]/g, c => `\\${c}`) };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Try early', () => {
  it('refreshes mounted GPT model choices after each Codex switch and ignores an older response', async () => {
    const flag = 'chat-codex-enabled';
    const codex = (state: TryEarlyRow['state']) => row(flag, 'Codex in chat', 'codex-gpt-in-chat', state);
    const gpt = { providers: { 'codex-chat': [{ id: null, label: 'Default', models: [{ id: 'gpt-6.2-sol' }] }] } };
    let finishInitial!: (value: typeof gpt) => void;
    resetBackendChoicesForTests();
    api.models.mockReset()
      .mockReturnValueOnce(new Promise(resolve => { finishInitial = resolve; }))
      .mockResolvedValueOnce(gpt)
      .mockResolvedValueOnce({ providers: {} });
    api.get.mockResolvedValue(answer([codex('off')]));
    api.set.mockResolvedValueOnce(answer([codex('on')], [flag])).mockResolvedValueOnce(answer([codex('off')]));
    function Models() {
      const choices = useBackendChoices('codex-chat');
      const answered = useBackendChoicesAnswered();
      return <output>{answered ? choices.flatMap(c => c.models.map(m => m.id)).join(',') : 'loading'}</output>;
    }
    await act(async () => root.render(<><Models /><Harness /></>));
    await openOnTryEarly();
    const models = () => host.querySelector('output')!.textContent;
    const toggle = () => act(async () => { rowEl(flag)!.querySelector<HTMLInputElement>('input[role="switch"]')!.click(); });
    expect(models()).toBe('loading');
    await toggle();
    expect(models()).toBe('gpt-6.2-sol');
    await toggle();
    expect(models()).toBe('');
    await act(async () => { finishInitial(gpt); });
    expect(models()).toBe('');
    expect(api.models).toHaveBeenCalledTimes(3);
  });

  it('has no tab, and asks for nothing, while try-early-enabled is off', async () => {
    flags.tryEarly = false;
    await act(async () => root.render(<Harness />));
    await act(async () => { document.querySelector<HTMLButtonElement>('button.open')!.click(); });
    await vi.waitFor(() => expect(tab('termag')).toBeDefined(), { timeout: 5000 });
    expect(tab('Try early')).toBeUndefined();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('counts rows not seen yet on the button and the tab, and marks them seen once shown', async () => {
    api.get.mockResolvedValue(answer([projects('off'), files('off'), row('light-mode-enabled', 'Light mode', 'light', 'paused')]));
    await act(async () => root.render(<Harness />));
    await settle();
    // Two to try; the paused one isn't new.
    expect(document.querySelector('button.open')!.getAttribute('aria-label')).toBe("What's new, 2 unseen");
    expect(document.querySelector('button.open-early')!.getAttribute('data-unseen')).toBe('2');
    await openOnTryEarly();
    expect(tab('Try early')!.getAttribute('aria-selected')).toBe('true');
    expect(tab('Try early')!.querySelector('.whats-new-count')?.textContent).toBe('2');
    expect(rowEl('user-projects-enabled')!.hasAttribute('data-fresh')).toBe(true);
    expect(JSON.parse(localStorage.getItem(TRY_EARLY_SEEN_KEY) ?? '[]').sort()).toEqual(['light-mode-enabled', 'project-files-enabled', 'user-projects-enabled']);
    expect(document.querySelector('button.open')!.getAttribute('aria-label')).toBe("What's new");
  });

  it('shows what each row includes, what it needs, and why it is on or paused', async () => {
    api.get.mockResolvedValue(answer([projects('team'), files('off'), row('light-mode-enabled', 'Light mode', 'light', 'paused')]));
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    expect(rowEl('user-projects-enabled')!.querySelector('.try-early-status')!.textContent).toBe("On for you · you're in the team's rollout");
    expect(rowEl('user-projects-enabled')!.querySelector('.try-early-control button')!.textContent).toBe('Turn off for me');
    expect(rowEl('light-mode-enabled')!.querySelector('.try-early-status')!.textContent).toMatch(/^Paused by the team · /);
    const includes = rowEl('user-projects-enabled')!.querySelector<HTMLButtonElement>('.try-early-link')!;
    // Every entry naming the flag, Project files' too.
    expect(includes.textContent).toBe('Includes 3 changes');
    await act(async () => { includes.click(); });
    expect([...rowEl('user-projects-enabled')!.querySelectorAll('.try-early-includes li')].map(li => li.textContent)).toEqual(['Projects in the sidebar', 'Cards for sessions', 'Project files']);
    // On through the team, so nothing to say it needs.
    expect(rowEl('project-files-enabled')!.querySelector('.try-early-status')).toBeNull();
  });

  it('switches a row on, with what it needs, and says what else changed', async () => {
    api.get.mockResolvedValue(answer([projects('off'), files('off')]));
    api.set.mockResolvedValue(answer([projects('on'), files('on')], ['project-files-enabled', 'user-projects-enabled']));
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    expect(rowEl('project-files-enabled')!.querySelector('.try-early-status')!.textContent).toBe('Needs Projects in the sidebar, which turns on with it');
    const sw = rowEl('project-files-enabled')!.querySelector<HTMLInputElement>('input[role="switch"]')!;
    await act(async () => { sw.click(); });
    await settle();
    expect(api.set).toHaveBeenCalledWith('project-files-enabled', true);
    expect(rowEl('project-files-enabled')!.getAttribute('data-state')).toBe('on');
    expect(rowEl('project-files-enabled')!.querySelector('.try-early-note')!.textContent).toContain('Projects in the sidebar turned on too, because this needs it.');
  });

  it('keeps a switch when a GET that started before it lands after it (Bugbot on #1896)', async () => {
    api.get.mockResolvedValueOnce(answer([projects('off')]));
    await act(async () => root.render(<Harness />));
    await settle();
    // Opening asks again; that answer, from before the switch, arrives only after it.
    let late!: (a: TryEarlyAnswer) => void;
    api.get.mockReturnValueOnce(new Promise<TryEarlyAnswer>(r => { late = r; }));
    api.set.mockResolvedValue(answer([projects('on')], ['user-projects-enabled']));
    await openOnTryEarly();
    await act(async () => { rowEl('user-projects-enabled')!.querySelector<HTMLInputElement>('input[role="switch"]')!.click(); });
    await settle();
    expect(rowEl('user-projects-enabled')!.getAttribute('data-state')).toBe('on');
    await act(async () => { late(answer([projects('off')])); });
    await settle();
    expect(rowEl('user-projects-enabled')!.getAttribute('data-state')).toBe('on');
  });

  it('turns a team rollout off for them with Turn off for me', async () => {
    api.get.mockResolvedValue(answer([projects('team')]));
    api.set.mockResolvedValue(answer([projects('opted-out')], [], ['user-projects-enabled']));
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    await act(async () => { rowEl('user-projects-enabled')!.querySelector<HTMLButtonElement>('.try-early-control button')!.click(); });
    await settle();
    expect(api.set).toHaveBeenCalledWith('user-projects-enabled', false);
    expect(rowEl('user-projects-enabled')!.querySelector('.try-early-status')!.textContent).toMatch(/^Off for you · /);
  });

  it('reads the page\'s flags again after a switch, for every opt-in flag', async () => {
    flagsApi.get.mockResolvedValue({ flags: { 'whats-new-enabled': true, 'terminal-tabs-enabled': true, 'user-projects-enabled': true } });
    api.get.mockResolvedValue(answer([row('terminal-tabs-enabled', 'Terminal tabs', 'tabs', 'off')]));
    api.set.mockResolvedValue(answer([row('terminal-tabs-enabled', 'Terminal tabs', 'tabs', 'on')], ['terminal-tabs-enabled']));
    try {
      await act(async () => root.render(<Harness />));
      await openOnTryEarly();
      await act(async () => { rowEl('terminal-tabs-enabled')!.querySelector<HTMLInputElement>('input[role="switch"]')!.click(); });
      await settle();
      expect(flagsApi.get).toHaveBeenCalledTimes(1);
      // The switched flag, and one with no row (back on for everyone), both as the server evaluated them.
      expect(vi.mocked(setFlagValues)).toHaveBeenLastCalledWith({ 'whats-new-enabled': true, 'terminal-tabs-enabled': true, 'user-projects-enabled': true });
    } finally {
      setFlagValues(undefined);
    }
  });

  it('drops the last switch\'s note when the next one is refused', async () => {
    api.get.mockResolvedValue(answer([projects('off'), files('off')]));
    api.set.mockResolvedValueOnce(answer([projects('on'), files('on')], ['project-files-enabled', 'user-projects-enabled']));
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    await act(async () => { rowEl('project-files-enabled')!.querySelector<HTMLInputElement>('input[role="switch"]')!.click(); });
    await settle();
    expect(rowEl('project-files-enabled')!.querySelector('.try-early-note')).not.toBeNull();
    api.set.mockRejectedValueOnce({ response: { status: 409, data: { code: 'try_early_unavailable', flag: 'project-files-enabled' } } });
    await act(async () => { rowEl('project-files-enabled')!.querySelector<HTMLInputElement>('input[role="switch"]')!.click(); });
    await settle();
    expect(rowEl('project-files-enabled')!.querySelector('[role="alert"]')).not.toBeNull();
    expect(rowEl('project-files-enabled')!.querySelector('.try-early-note')).toBeNull();
  });

  it('says so when a switch is refused, and keeps the row as it was', async () => {
    api.get.mockResolvedValue(answer([projects('off')]));
    api.set.mockRejectedValue({ response: { status: 409, data: { code: 'try_early_unavailable', flag: 'user-projects-enabled' } } });
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    await act(async () => { rowEl('user-projects-enabled')!.querySelector<HTMLInputElement>('input[role="switch"]')!.click(); });
    await settle();
    expect(rowEl('user-projects-enabled')!.querySelector('[role="alert"]')!.textContent).toBe("It can't be switched on for you right now. The team may have paused it, or set it for you themselves.");
    expect(rowEl('user-projects-enabled')!.getAttribute('data-state')).toBe('off');
  });

  it('sends feedback about one feature, tagged with it, and thanks them', async () => {
    api.get.mockResolvedValue(answer([projects('team')]));
    api.feedback.mockResolvedValue({ id: 'fb1' });
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    const sendFeedback = [...rowEl('user-projects-enabled')!.querySelectorAll<HTMLButtonElement>('.try-early-link')].find(b => b.textContent === 'Send feedback')!;
    await act(async () => { sendFeedback.click(); });
    const box = rowEl('user-projects-enabled')!.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(box.getAttribute('aria-label') ?? box.closest('[aria-label]')?.getAttribute('aria-label')).toMatch(/Projects in the sidebar/);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'The Older bucket hides my work');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = [...rowEl('user-projects-enabled')!.querySelectorAll<HTMLButtonElement>('.try-early-feedback button')].find(b => b.textContent === 'Send')!;
    await act(async () => { send.click(); });
    await settle();
    expect(api.feedback).toHaveBeenCalledWith('user-projects-enabled', 'The Older bucket hides my work');
    expect(rowEl('user-projects-enabled')!.querySelector('.try-early-thanks')!.textContent).toBe('Thanks: the team will read it.');
    expect(rowEl('user-projects-enabled')!.querySelector('textarea')).toBeNull();
  });

  it('shows why the server refused feedback, since sending it again as is would not help', async () => {
    api.get.mockResolvedValue(answer([projects('team')]));
    api.feedback.mockRejectedValue({ response: { status: 400, data: { error: 'body is at most 5000 characters', code: 'invalid_request' } } });
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    await act(async () => { [...rowEl('user-projects-enabled')!.querySelectorAll<HTMLButtonElement>('.try-early-link')].find(b => b.textContent === 'Send feedback')!.click(); });
    const box = rowEl('user-projects-enabled')!.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'x'.repeat(10));
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { [...rowEl('user-projects-enabled')!.querySelectorAll<HTMLButtonElement>('.try-early-feedback button')].find(b => b.textContent === 'Send')!.click(); });
    await settle();
    expect(rowEl('user-projects-enabled')!.querySelector('.try-early-feedback [role="alert"]')!.textContent).toBe("Couldn't send it: body is at most 5000 characters.");
  });

  it('says when there is nothing to try', async () => {
    api.get.mockResolvedValue(answer([]));
    await act(async () => root.render(<Harness />));
    await openOnTryEarly();
    expect(document.querySelector('.whats-new-empty')!.textContent).toContain('Nothing to try early right now.');
  });
});
