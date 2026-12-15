// @vitest-environment jsdom
// The redesigned Boxes and My files sections: the box list's actions, where
// new sessions run, dotfiles, My files and sharing without asking.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  flags: {} as Record<string, unknown>,
  updatePreferences: vi.fn(),
  updateDotfilesRepoUrl: vi.fn(),
  list: vi.fn(),
  start: vi.fn(),
  keepRunning: vi.fn(),
}));
vi.mock('../../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user, updatePreferences: mocks.updatePreferences, updateDotfilesRepoUrl: mocks.updateDotfilesRepoUrl }),
}));
vi.mock('../../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../../flags')>('../../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  return { ...actual, instancesApi: { list: mocks.list, start: mocks.start, keepRunning: mocks.keepRunning } };
});
vi.mock('../../chat/UseSpaceDialog', () => ({ UseSpaceDialog: () => <div role="dialog">choose a space</div> }));

import { skipShareConfirm } from '../../../chat/fileShare';
import { BoxesPanel } from './BoxesPanel';
import { MyFilesPanel } from './MyFilesPanel';

let root: Root;
let el: HTMLDivElement;
const render = async (node: React.ReactNode) => { await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>)); };
const click = async (t: Element | null | undefined) => { expect(t).toBeTruthy(); await act(async () => { (t as HTMLElement).click(); }); };
const button = (text: string) => [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
const radio = (text: string) => [...el.querySelectorAll('label')].find(l => l.textContent?.includes(text))?.querySelector('input');

const BOXES = [
  { id: 'b1', name: 'termag-18', status: 'ready', instanceType: 'm7i.2xlarge', diskGiB: 200, managedProjects: [{ id: 'p', name: 'termag', label: 'termag' }], _count: { projects: 1 },
    lifecycle: { parkAt: '2099-11-24T02:00:00Z', warnedAt: '2099-11-24T01:00:00Z', parkAction: 'stop', idleLimitHours: 4, idleLimitSource: 'own', note: null, warning: null } },
  { id: 'b2', name: 'termag-22', status: 'stopped', instanceType: 'm7i.xlarge', projects: [],
    lifecycle: { parkAt: null, warnedAt: null, note: 'Stopped Sat after 4 h idle.', warning: null, hibernatedTerminateDays: 30, terminateDueAt: '2026-12-20T00:00:00Z', parkedAt: '2026-11-21T02:00:00Z', unsavedWork: 'clean' } },
  { id: 'b3', name: 'old', status: 'terminated' },
];

beforeEach(() => {
  mocks.user = { boxPlacementOrg: 'reuse-first', boxPlacement: null, dotfilesRepoUrl: null, myFilesOnBoxes: true, myFilesSpace: 'ada-files' };
  mocks.flags = { 'box-placement-enabled': true, 'project-files-enabled': true, 'user-projects-enabled': true };
  for (const f of [mocks.updatePreferences, mocks.updateDotfilesRepoUrl, mocks.start, mocks.keepRunning]) f.mockReset().mockResolvedValue({});
  mocks.list.mockReset().mockResolvedValue(BOXES);
  localStorage.clear();
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Boxes', () => {
  it('lists your boxes, not terminated ones, with Keep running and Start where they apply', async () => {
    await render(<BoxesPanel />);
    expect(el.textContent).toContain('termag-18');
    expect(el.textContent).toContain('m7i.2xlarge · 200 GB disk · termag');
    expect(el.textContent).toContain('Keep running restarts the clock');
    expect(el.textContent).not.toContain('old');
    await click(button('Keep running'));
    expect(mocks.keepRunning).toHaveBeenCalledWith('b1');
    await click(button('Start'));
    expect(mocks.start).toHaveBeenCalledWith('b2');
    expect(mocks.list.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('says where resizing lives, and links Environments only when Environments is on', async () => {
    await render(<BoxesPanel />);
    expect(el.textContent).toContain('Resize box in a session');
    expect([...el.querySelectorAll('a')].some(a => a.getAttribute('href') === '/environments')).toBe(true);
    mocks.flags = { ...mocks.flags, 'environment-selection-enabled': false };
    await render(<BoxesPanel />);
    expect([...el.querySelectorAll('a')].some(a => a.getAttribute('href') === '/environments')).toBe(false);
  });

  it('keeps the list through a failed read and clears the error when a read works', async () => {
    await render(<BoxesPanel />);
    mocks.list.mockRejectedValueOnce(new Error('blip'));
    await click(button('Keep running'));
    expect(el.textContent).toContain('termag-18');
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    await click(button('Keep running'));
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows a started box as starting, even while the list still says stopped, so Start can\'t be pressed twice', async () => {
    await render(<BoxesPanel />);
    await click(button('Start'));
    expect(mocks.start).toHaveBeenCalledTimes(1);
    // The list read after Start still has termag-22 stopped.
    expect(button('Start')).toBeUndefined();
    expect(el.textContent).toContain('Starting');
    // Its line is a starting box's, not the parked one's.
    expect(el.textContent).not.toContain('Stopped Sat after 4 h idle');
  });

  it('shows Start again for a box that started and then stopped, without waiting out the grace', async () => {
    await render(<BoxesPanel />);
    mocks.list.mockResolvedValueOnce(BOXES.map(b => (b.id === 'b2' ? { ...b, status: 'ready' } : b)));
    await click(button('Start'));
    expect(button('Start')).toBeUndefined();
    // Stopped again (from Lab, say): the next read shows it stopped, with Start.
    mocks.list.mockResolvedValue(BOXES);
    await click(button('Keep running'));
    expect(button('Start')).toBeTruthy();
  });

  it('saves where new sessions run, and follows the org again', async () => {
    await render(<BoxesPanel />);
    await click(radio('A fresh box'));
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ boxPlacement: 'fresh-first' });
    mocks.user = { ...mocks.user, boxPlacement: 'fresh-first' };
    await render(<BoxesPanel />);
    await click(button('Follow my org\'s default'));
    expect(mocks.updatePreferences).toHaveBeenLastCalledWith({ boxPlacement: null });
  });

  it('saves the dotfiles repository', async () => {
    await render(<BoxesPanel />);
    const input = el.querySelector('input[placeholder="https://github.com/owner/dotfiles"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'https://github.com/ada/dotfiles');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button('Save'));
    expect(mocks.updateDotfilesRepoUrl).toHaveBeenCalledWith('https://github.com/ada/dotfiles');
    expect(el.querySelector('#dotfiles')).not.toBeNull();
  });
});

describe('My files', () => {
  it('names My files and saves whether boxes reach it', async () => {
    await render(<MyFilesPanel />);
    expect(el.textContent).toContain('ada-files');
    await click(el.querySelector('input[aria-label="Put My files on my boxes"]'));
    expect(mocks.updatePreferences).toHaveBeenCalledWith({ myFilesOnBoxes: false });
  });

  it('lists where sharing skips the question, and asks again', async () => {
    skipShareConfirm(localStorage, 'design-reviews');
    skipShareConfirm(localStorage, 'termag-files');
    await render(<MyFilesPanel />);
    await click(el.querySelector('button[aria-label="Ask again in design-reviews"]'));
    expect(el.textContent).not.toContain('design-reviews');
    expect(el.textContent).toContain('termag-files');
    await click(el.querySelector('button[aria-label="Ask again in termag-files"]'));
    expect(el.textContent).toContain('termag asks before sharing a file with everyone');
  });
});
