// @vitest-environment jsdom
// Settings › Projects (ProjectsPanel.tsx): Project settings in Settings. The list, the project picked (from
// ?project=), its repositories added and removed through the dialog's own hook, its other rows opening the chat's
// dialogs, and the list read again after one closes.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  flags: {} as Record<string, boolean>,
  list: vi.fn(),
  removeRepo: vi.fn(),
  addRepo: vi.fn(),
  repos: vi.fn(),
  dialogs: [] as Array<string | null>,
  closeDialog: null as null | (() => void),
  // What the open dialog finds for its project in the projects data around it (ProjectsDataProvider).
  seen: null as null | { filesSpace: string | null; collectsRepoless: boolean },
  // The open dialog's own reload, through the projects data it's given (a Share files… that made the files space).
  dialogReload: null as null | (() => unknown),
  feedStart: vi.fn(),
  feedStop: vi.fn(),
}));
vi.mock('../../../flags', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../flags')>();
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key in mocks.flags ? mocks.flags[key] as T : fallback) };
});
vi.mock('../../../services/boxFeed', () => ({ boxFeed: { start: mocks.feedStart, stop: mocks.feedStop } }));
vi.mock('../../../services/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../services/api')>();
  return {
    ...actual,
    userProjectsApi: { list: mocks.list, removeRepo: mocks.removeRepo, addRepo: mocks.addRepo },
    githubReposApi: { list: mocks.repos },
  };
});
// The chat's own dialogs (Rename, Change icon, Share, Slack, Archive): which one opens, and closing it.
vi.mock('../../chat/ProjectMenu', async () => {
  const { useProjectsDataIfAny } = await vi.importActual<typeof import('../../chat/simpleData')>('../../chat/simpleData');
  return {
    ProjectDialogs: ({ dialog, onClose }: { dialog: { kind: string; project: { id: string; name: string } } | null; onClose: () => void }) => {
      const data = useProjectsDataIfAny();
      mocks.dialogs.push(dialog ? `${dialog.kind}:${dialog.project.name}` : null);
      mocks.closeDialog = onClose;
      mocks.dialogReload = () => data?.userProjects.reload();
      if (dialog) {
        const view = data?.userProjects.list?.find(p => p.id === dialog.project.id);
        mocks.seen = { filesSpace: view?.filesSpace?.name ?? null, collectsRepoless: view?.collectsRepoless === true };
      }
      return dialog ? <div role="dialog" data-kind={dialog.kind} /> : null;
    },
  };
});

import { ProjectsPanel, projectLine } from './ProjectsPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

const repo = (key: string, defaultBranch: string | null = 'main') => ({ repoKey: key, name: key.split('/')[1], url: `https://github.com/${key}.git`, defaultBranch });
const project = (id: string, name: string, repos = [repo(`acme/${name}`)], over: Record<string, unknown> = {}) => ({
  id, name, repos, archived: false, lastActiveAt: '', filesSpace: { name: `u-${name}` },
  checkouts: [{ projectId: `${id}-c`, instanceId: null, boxName: null, boxStatus: null, sessions: 3, archived: false }], ...over,
});
const LIST = [
  project('up-1', 'termag', [repo('example-org/termag'), repo('example-org/termag-desktop', 'trunk')]),
  project('up-2', 'webapp'),
  project('up-3', 'old', [], { archived: true }),
];

let root: Root;
let el: HTMLDivElement;
let path = '';
function Where() { const l = useLocation(); path = `${l.pathname}${l.search}${l.hash}`; return null; }
const render = async (url = '/settings#projects') => {
  await act(async () => root.render(<MemoryRouter initialEntries={[url]}><ProjectsPanel /><Where /></MemoryRouter>));
  await flush();
};
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const button = (text: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text || b.getAttribute('aria-label') === text)!;
const click = async (e: Element) => { await act(async () => { (e as HTMLElement).click(); }); await flush(); };
const items = () => [...el.querySelectorAll('[role="option"]')];
const heading = () => el.querySelector('.sr-project-name')?.textContent;

beforeEach(() => {
  mocks.flags = { 'multi-repo-projects-enabled': true, 'project-files-enabled': true, 'space-channels-enabled': true };
  mocks.list.mockReset().mockResolvedValue(LIST);
  mocks.removeRepo.mockReset().mockResolvedValue({});
  mocks.addRepo.mockReset().mockResolvedValue({});
  mocks.repos.mockReset().mockResolvedValue({ status: 'ok', groups: [{ owner: 'acme', kind: 'org', status: 'ok', repos: [{ fullName: 'acme/web', defaultBranch: 'main' }] }] });
  mocks.dialogs = [];
  mocks.closeDialog = null;
  mocks.seen = null;
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('projectLine', () => {
  it('counts live sessions and repositories', () => {
    expect(projectLine(LIST[0] as never)).toBe('3 sessions · 2 repos');
    expect(projectLine(project('x', 'x', [], { checkouts: [] }) as never)).toBe('0 sessions · no repo');
  });
});

describe('Settings › Projects', () => {
  it('lists the live projects and opens on the first, with everything that defines it', async () => {
    await render();
    expect(items().map(i => i.querySelector('.sr-project-item-name')?.textContent)).toEqual(['termag', 'webapp']);
    expect(items()[0].querySelector('.sr-project-item-meta')?.textContent).toBe('3 sessions · 2 repos');
    expect(heading()).toBe('termag');
    expect(el.textContent).toContain('example-org/termag-desktop');
    expect(el.textContent).toContain('default branch trunk');
    for (const b of ['Rename…', 'Change icon…', 'Use a space you already have…', 'Share files…', 'Slack channels…', 'Archive project…']) expect(button(b)).toBeTruthy();
  });

  it('opens on the project a ⋯ menu asked for (?project=), and picking another puts it in the URL', async () => {
    await render('/settings?from=labs&project=up-2#projects');
    expect(heading()).toBe('webapp');
    expect(items()[1].getAttribute('aria-selected')).toBe('true');
    await click(items()[0]);
    expect(heading()).toBe('termag');
    expect(path).toBe('/settings?from=labs&project=up-1#projects');
  });

  it('removes a repository and reads the projects again', async () => {
    await render();
    expect(mocks.list).toHaveBeenCalledTimes(1);
    await click(button('Remove example-org/termag-desktop'));
    expect(mocks.removeRepo).toHaveBeenCalledWith('up-1', 'example-org/termag-desktop');
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('says why a remove failed', async () => {
    mocks.removeRepo.mockRejectedValue({ response: { data: { error: 'A session is cloning it' } } });
    await render();
    await click(button('Remove example-org/termag'));
    expect(el.querySelector('[role="alert"]')?.textContent).toBe('A session is cloning it');
  });

  it('adds a repository in its own step, in the card, Back returning to the list', async () => {
    await render();
    await click(button('Add…'));
    expect(el.textContent).toContain('Add a repository to termag');
    await click(button('← Back'));
    expect(el.textContent).not.toContain('Add a repository to termag');
    expect(el.textContent).toContain('example-org/termag-desktop');
  });

  it('can\'t add past what a project holds, saying why', async () => {
    mocks.flags['multi-repo-projects-enabled'] = false;
    await render();
    expect(button('Add…').disabled).toBe(true);
    expect(el.textContent).toContain('A project holds one while projects with several are off');
  });

  it('opens the chat\'s dialogs for the other rows, and reads the projects again when one closes', async () => {
    await render();
    await click(button('Rename…'));
    expect(mocks.dialogs.at(-1)).toBe('rename:termag');
    await click(button('Archive project…'));
    expect(mocks.dialogs.at(-1)).toBe('archive:termag');
    // An archive takes the project away: the list without it opens on the next.
    mocks.list.mockResolvedValue([LIST[1]]);
    await act(async () => { mocks.closeDialog!(); });
    await flush();
    expect(mocks.dialogs.at(-1)).toBeNull();
    expect(heading()).toBe('webapp');
  });

  it('gives the chat\'s dialogs the project as the chat would: its files space, and whether it is Scratch', async () => {
    mocks.list.mockResolvedValue([project('up-9', 'Scratch', [], { collectsRepoless: true, filesSpace: { name: 'u-scratch' } }), ...LIST]);
    await render();
    await click(button('Slack channels…'));
    expect(mocks.dialogs.at(-1)).toBe('slack:Scratch');
    expect(mocks.seen).toEqual({ filesSpace: 'u-scratch', collectsRepoless: true });
  });

  it('says when reading the projects again after a change failed, keeping what it shows, with Try again', async () => {
    await render();
    mocks.list.mockRejectedValue(new Error('down'));
    await click(button('Remove example-org/termag-desktop'));
    expect(el.textContent).toContain('Couldn\'t read your projects again, so this may be out of date.');
    expect(heading()).toBe('termag');
    mocks.list.mockResolvedValue(LIST);
    await click(button('Try again'));
    expect(el.textContent).not.toContain('may be out of date');
  });

  it('leaves out the files, sharing and Slack rows with Project files off', async () => {
    mocks.flags['project-files-enabled'] = false;
    await render();
    expect(button('Share files…')).toBeUndefined();
    expect(button('Archive project…')).toBeTruthy();
  });

  it('keeps the archive dialog open when the last project goes, so its outcome still shows', async () => {
    mocks.list.mockResolvedValue([LIST[0]]);
    await render();
    await click(button('Archive project…'));
    mocks.list.mockResolvedValue([]);
    await click(button('Remove example-org/termag'));
    expect(el.textContent).toContain('No projects yet');
    // Still mounted, not just last rendered.
    expect(el.querySelector('[role="dialog"][data-kind="archive"]')).not.toBeNull();
  });

  it('hands Option+arrows in the list to the page, which switches sections with them', async () => {
    await render();
    const seen: string[] = [];
    const onKey = (e: KeyboardEvent) => { if (!(e.target instanceof Element) && e.altKey) seen.push(e.key); };
    window.addEventListener('keydown', onKey);
    const option = items()[0] as HTMLElement;
    await act(async () => { option.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })); });
    window.removeEventListener('keydown', onKey);
    expect(seen).toEqual(['ArrowDown']);
  });

  it('runs the box feed while open, for the share dialogs\' box lists, and stops it on leaving', async () => {
    mocks.feedStart.mockClear(); mocks.feedStop.mockClear();
    await render();
    expect(mocks.feedStart).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    expect(mocks.feedStop).toHaveBeenCalledTimes(1);
    root = createRoot(el);
  });

  it('keeps the newest read when two overlap, not the slower earlier one', async () => {
    await render();
    let slow: (v: unknown) => void = () => {};
    mocks.list.mockImplementationOnce(() => new Promise(r => { slow = r; })).mockResolvedValueOnce([LIST[1]]);
    // Share files…'s own reload, through the data the panel gives it, then the panel's on close: the first is slow,
    // the second answers first.
    await click(button('Share files…'));
    await act(async () => { void mocks.dialogReload!(); });
    await act(async () => { mocks.closeDialog!(); });
    await flush();
    expect(heading()).toBe('webapp');
    await act(async () => { slow(LIST); });
    await flush();
    expect(heading()).toBe('webapp');
  });

  it('says when there are no projects yet, and when they could not be read', async () => {
    mocks.list.mockResolvedValue([]);
    await render();
    expect(el.textContent).toContain('No projects yet');
    act(() => root.unmount());
    root = createRoot(el);
    mocks.list.mockRejectedValue(new Error('down'));
    await render();
    expect(el.textContent).toContain('Couldn\'t load your projects.');
  });
});
