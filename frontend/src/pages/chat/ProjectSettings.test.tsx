// @vitest-environment jsdom
// Project settings (ProjectSettings.tsx): the project's repositories added and removed here, its other
// rows opening the dialogs termag has for them.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  flags: {} as Record<string, boolean>,
  list: [] as unknown[],
  reload: vi.fn(async () => {}),
  removeRepo: vi.fn(),
  addRepo: vi.fn(),
  repos: vi.fn(),
}));
vi.mock('../../flags', async importOriginal => {
  const actual = await importOriginal<typeof import('../../flags')>();
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key in mocks.flags ? mocks.flags[key] as T : fallback) };
});
vi.mock('./simpleData', () => ({ useSimpleDataIfAny: () => ({ userProjects: { list: mocks.list, reload: mocks.reload } }) }));
vi.mock('../../services/api', () => ({
  userProjectsApi: { removeRepo: mocks.removeRepo, addRepo: mocks.addRepo },
  githubReposApi: { list: mocks.repos },
}));

import { ProjectSettingsDialog } from './ProjectSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

const repo = (key: string, defaultBranch: string | null = 'main') => ({ repoKey: key, name: key.split('/')[1], url: `https://github.com/${key}.git`, defaultBranch });
const project = { id: 'up-1', name: 'termag' };
const view = (repos: ReturnType<typeof repo>[], filesSpace: { name: string } | null = { name: 'u-termag' }) =>
  ({ id: 'up-1', name: 'termag', repos, archived: false, lastActiveAt: '', filesSpace, checkouts: [] });

let root: Root;
let host: HTMLDivElement;
let opened: string[];
let closed: number;

beforeEach(() => {
  mocks.flags = { 'multi-repo-projects-enabled': true, 'project-files-enabled': true, 'space-channels-enabled': true };
  mocks.list = [view([repo('example-org/termag'), repo('example-org/termag-desktop', 'trunk')])];
  mocks.reload.mockClear();
  mocks.removeRepo.mockReset().mockResolvedValue({});
  mocks.addRepo.mockReset().mockResolvedValue({});
  mocks.repos.mockReset().mockResolvedValue({ status: 'ok', groups: [{ owner: 'acme', kind: 'org', status: 'ok', repos: [{ fullName: 'acme/web', defaultBranch: 'main' }] }] });
  opened = [];
  closed = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const render = () => act(async () => {
  root.render(<ProjectSettingsDialog project={project} onClose={() => { closed++; }} onOpen={k => { opened.push(k); }} />);
});
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const dialog = () => document.querySelector<HTMLElement>('.chat-ps-dialog')!;
const button = (text: string) => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text || b.getAttribute('aria-label') === text)!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const sectionTitles = () => [...dialog().querySelectorAll('.chat-ps-section-title')].map(h => h.textContent);

describe('ProjectSettingsDialog', () => {
  it('renders a saved emoji icon with the emoji picker flag off', async () => {
    mocks.list = [{ ...view([repo('example-org/termag')]), icon: { choice: 'emoji', emoji: '🚀', imageId: null } }];
    await render();
    expect(dialog().querySelector('.pg-emoji')?.textContent).toBe('🚀');
    await click(button('Change icon…'));
    expect(opened).toContain('icon');
  });
  it('puts everything that defines the project in one place', async () => {
    await render();
    expect(dialog().querySelector('h2')?.textContent).toBe('termag settings');
    expect(sectionTitles()).toEqual(['Name and icon', 'Repositories', 'Project files', 'Sharing and Slack', 'Archive']);
    expect([...dialog().querySelectorAll('.chat-ps-section[aria-label="Repositories"] .chat-ps-row-title')].map(t => t.textContent))
      .toEqual(['example-org/termag', 'example-org/termag-desktop']);
    expect(dialog().textContent).toContain('default branch trunk');
  });

  it('removes a repository and reads the projects again', async () => {
    await render();
    await click(button('Remove example-org/termag-desktop'));
    expect(mocks.removeRepo).toHaveBeenCalledWith('up-1', 'example-org/termag-desktop');
    expect(mocks.reload).toHaveBeenCalled();
  });

  it("can't be closed while a remove is out, so its failure shows (Bugbot)", async () => {
    let fail: (e: unknown) => void = () => {};
    mocks.removeRepo.mockReset().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    await render();
    await act(async () => { button('Remove example-org/termag').click(); });
    expect(button('Done').disabled).toBe(true);
    expect(button('Close').disabled).toBe(true);
    await act(async () => { fail({ response: { data: { error: 'GitHub is down' } } }); });
    await flush();
    expect(dialog().querySelector('.chat-ps-alert')?.textContent).toBe('GitHub is down');
    expect(button('Done').disabled).toBe(false);
  });

  it('says why a remove failed', async () => {
    mocks.removeRepo.mockRejectedValueOnce({ response: { data: { error: 'That project is archived' } } });
    await render();
    await click(button('Remove example-org/termag'));
    expect(dialog().querySelector('.chat-ps-alert')?.textContent).toBe('That project is archived');
  });

  it('adds a repository in its own step, Back returning to the settings', async () => {
    await render();
    await click(button('Add a repository'));
    expect(dialog().querySelector('.chat-repo-step-title')?.textContent).toBe('Add a repository to termag');
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    await flush();
    expect(mocks.repos).toHaveBeenCalled();
    await click([...dialog().querySelectorAll('[role="option"]')].find(o => o.textContent?.includes('acme/web'))!);
    await click([...dialog().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.startsWith('Add to termag'))!);
    expect(mocks.addRepo).toHaveBeenCalledWith('up-1', { url: 'https://github.com/acme/web.git', defaultBranch: 'main' });
    expect(dialog().querySelector('.chat-repo-step')).toBeNull();
    expect(sectionTitles()).toContain('Repositories');
  });

  it("can't add past what a project holds, saying why", async () => {
    mocks.flags['multi-repo-projects-enabled'] = false;
    await render();
    expect(button('Add a repository').disabled).toBe(true);
    expect(dialog().textContent).toContain('A project holds one while projects with several are off');
  });

  it('opens the dialogs termag has for the other rows', async () => {
    await render();
    for (const label of ['Rename…', 'Change icon…', 'Use a space you already have…', 'Share files…', 'Slack channels…', 'Archive project…']) await click(button(label));
    expect(opened).toEqual(['rename', 'icon', 'files', 'share', 'slack', 'archive']);
  });

  it('leaves out the files, sharing and Slack rows with Project files off, and Done closes it', async () => {
    mocks.flags['project-files-enabled'] = false;
    await render();
    expect(sectionTitles()).toEqual(['Name and icon', 'Repositories', 'Archive']);
    await click(button('Done'));
    expect(closed).toBe(1);
  });

  it('says a project with no repository starts in an empty folder', async () => {
    mocks.list = [view([], null)];
    await render();
    expect(dialog().textContent).toContain('No repository: sessions start in an empty folder.');
    expect(sectionTitles()).toContain('Sharing');
  });

  // the project repo-less sessions join (Scratch) holds all of their files, and its sharing row says so.
  it("says what Share files… shares: the project's files, or on Scratch every repo-less session's", async () => {
    await render();
    expect(dialog().textContent).toContain("People and boxes with access to termag's files");
    act(() => root.unmount());
    root = createRoot(host);
    mocks.list = [{ ...view([], { name: 'u-scratch' }), collectsRepoless: true }];
    await render();
    expect(dialog().textContent).toContain('Every session you start without a repository keeps its files here');
    expect(button('Share files…')).toBeTruthy();
  });
});

describe('ProjectSettingsDialog in a team project', () => {
  const titled = (text: string) => button(text);

  it("greys out what the caller's role can't change, and says who can", async () => {
    mocks.flags['agent-processes-enabled'] = true;
    mocks.list = [{ ...view([repo('example-org/termag')]), role: 'editor', team: true }];
    await render();
    expect(sectionTitles()).toContain('Members');
    expect(titled('Rename…').disabled).toBe(true);
    expect(titled('Archive project…').disabled).toBe(true);
    expect(titled('Use a space you already have…').disabled).toBe(true);
    expect(titled('Change icon…').disabled).toBe(false);
    expect(titled('Add a repository').disabled).toBe(false);
    expect(dialog().textContent).toContain('Only its owners can change this');
    await click(titled('Members…'));
    expect(opened).toContain('members');
  });

  it("keeps a viewer off the repositories too", async () => {
    mocks.list = [{ ...view([repo('example-org/termag')]), role: 'viewer', team: true }];
    await render();
    expect(titled('Add a repository').disabled).toBe(true);
    expect(titled('Remove example-org/termag').disabled).toBe(true);
    expect(titled('Change icon…').disabled).toBe(true);
    expect(dialog().textContent).toContain('Only its editors and owners can change this');
  });

  it("offers a viewer Share files only once the project has Project files, which only an editor makes (Bugbot)", async () => {
    mocks.list = [{ ...view([repo('example-org/termag')], null), role: 'viewer', team: true }];
    await render();
    expect(titled('Share files…').disabled).toBe(true);
    mocks.list = [{ ...view([repo('example-org/termag')]), role: 'viewer', team: true }];
    await render();
    expect(titled('Share files…').disabled).toBe(false);
  });

  it('shows no Members section without agent-processes-enabled', async () => {
    mocks.list = [{ ...view([repo('example-org/termag')]), role: 'owner', team: true }];
    await render();
    expect(sectionTitles()).not.toContain('Members');
    expect(titled('Rename…').disabled).toBe(false);
  });
});
