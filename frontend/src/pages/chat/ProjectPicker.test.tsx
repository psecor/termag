// @vitest-environment jsdom
// New session's project pill: loading, none yet, the list and its search,
// a pick, From a repository…, + New project “…” with its errors, and New project's dialog opened from the menu.
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserProjectView } from '../../services/api';

const api = vi.hoisted(() => ({
  repos: vi.fn(), create: vi.fn(), update: vi.fn(), addRepo: vi.fn(),
  // New project's icon step: the picked repositories' icons, none here.
  iconCandidates: vi.fn(async () => ({ repos: [] })), setIcon: vi.fn(async () => ({ ok: true })), uploadIcon: vi.fn(),
}));
vi.mock('../../services/api', () => ({
  githubReposApi: { list: api.repos },
  userProjectsApi: {
    create: api.create, update: api.update, addRepo: api.addRepo,
    iconCandidates: api.iconCandidates, setIcon: api.setIcon, uploadIcon: api.uploadIcon,
  },
}));

import { ProjectPicker, type ProjectsState } from './ProjectPicker';
import { NewProjectContext, type OpenNewProject } from './NewProjectHost';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// React Aria escapes ids with CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

const repo = (fullName: string) => ({ repoKey: fullName, name: fullName.split('/')[1], url: `https://github.com/${fullName}.git`, defaultBranch: 'main' });
const project = (id: string, name: string, repos: string[] = [], archived = false): UserProjectView => ({
  id, name, repos: repos.map(repo), archived, lastActiveAt: '2026-11-12T00:00:00Z', filesSpace: null, checkouts: [],
});
const PROJECTS = [
  project('up-1', 'termag', ['example-org/termag']),
  project('up-2', 'desk', ['example-org/termag', 'example-org/termag-desktop']),
  project('up-3', 'Scratch'),
  project('up-4', 'old', ['acme/old'], true),
];

let root: Root;
let host: HTMLDivElement;
let picked: string[];
let fromRepo: number;
let created: string[];
let outerSubmits: number;
let dialogs: OpenNewProject[];
const openDialog = (opts: OpenNewProject = {}) => { dialogs.push(opts); };

function Harness({ state, initial = null, multiRepo = false }: { state: ProjectsState; initial?: UserProjectView | null; multiRepo?: boolean }) {
  const [selected, setSelected] = useState<UserProjectView | null>(initial);
  const [open, setOpen] = useState(false);
  // Inside a form, as New session's is: + New project's own submit must not reach it.
  return (
    <NewProjectContext.Provider value={openDialog}>
    <form onSubmit={e => { e.preventDefault(); outerSubmits++; }}>
      <ProjectPicker
        state={state}
        selected={selected}
        onSelect={p => { picked.push(p.id); setSelected(p); }}
        onFromRepository={() => { fromRepo++; }}
        onCreated={p => { created.push(p.id); setSelected(p); }}
        multiRepo={multiRepo}
        open={open}
        onOpenChange={setOpen}
      />
    </form>
    </NewProjectContext.Provider>
  );
}

const render = (state: ProjectsState, initial: UserProjectView | null = null, multiRepo = false) =>
  act(async () => { root.render(<Harness state={state} initial={initial} multiRepo={multiRepo} />); });
const trigger = () => host.querySelector<HTMLButtonElement>('.chat-compose-repo-btn')!;
// The trigger's words: its name (the project's icon before it is aria-hidden).
const triggerName = () => trigger().querySelector('.chat-compose-repo-name')?.textContent;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const option = (label: string) => options().find(o => o.querySelector('[slot="label"]')?.textContent === label)!;
// React Aria wraps an empty state in a role="option" of its own: only rows with a label count.
const labels = () => options().map(o => o.querySelector('[slot="label"]')?.textContent).filter(l => l != null);
// The two ways to start, pinned under the list.
const action = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('.chat-project-actions button')].find(b => b.textContent?.startsWith(text))!;
const press = (el: Element, key: string, init: KeyboardEventInit = {}) => act(() => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
});
const searchBox = () => document.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')!;
const settle = () => act(async () => { await Promise.resolve(); });
const flushAll = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
// The repositories step.
const stepTitle = () => document.querySelector('.chat-repo-step-title')?.textContent;
const stepButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('.chat-repo-step button')].find(b => b.textContent?.startsWith(text))!;
const repoRow = (text: string) => [...document.querySelectorAll<HTMLElement>('.chat-repo-step-list [role="option"]')].find(o => o.textContent?.trim() === text)!;

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  picked = [];
  fromRepo = 0;
  created = [];
  outerSubmits = 0;
  dialogs = [];
  api.repos.mockReset().mockResolvedValue({
    status: 'ok',
    groups: [{ owner: 'acme', kind: 'org', status: 'ok', repos: [{ fullName: 'acme/web', defaultBranch: 'main' }, { fullName: 'acme/api', defaultBranch: 'trunk' }] }],
  });
  api.create.mockReset();
  api.update.mockReset();
  api.addRepo.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

describe('ProjectPicker', () => {
  it('reads Loading projects… and is disabled while the projects load', async () => {
    await render({ kind: 'loading' });
    expect(triggerName()).toBe('Loading projects…');
    expect(trigger().disabled).toBe(true);
  });

  it('names the project picked', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[1]);
    expect(triggerName()).toBe('desk');
    expect(trigger().querySelector('.chat-project-trigger-glyph')?.getAttribute('aria-hidden')).toBe('true');
    expect(trigger().getAttribute('aria-label')).toBe('Project: desk');
  });

  it('lists your projects one line each, each with its icon and its repositories at the right, never an archived one, and only New project… pinned under them', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    expect(labels()).toEqual(['termag', 'desk', 'Scratch']);
    expect(option('desk').querySelector('[slot="description"]')?.textContent).toBe('termag · termag-desktop');
    expect(option('Scratch').querySelector('[slot="description"]')?.textContent).toBe('no repo');
    // Named after its one repository: nothing repeats it.
    expect(option('termag').querySelector('[slot="description"]')).toBeNull();
    expect(option('termag').querySelector('.chat-project-glyph')).not.toBeNull();
    expect(option('termag').getAttribute('aria-selected')).toBe('true');
    expect(option('termag').hasAttribute('data-selected')).toBe(true);
    const pinned = [...document.querySelectorAll('.chat-project-actions button')].map(b => b.textContent);
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toMatch(/^New project… (⌥|Alt\+)N$/);
    // Outside the list's scroll, so always in view.
    expect(document.querySelector('.chat-project-list .chat-project-actions')).toBeNull();
    expect(document.querySelector('.chat-project-popover')?.classList.contains('lp-theme')).toBe(true);
    expect(api.repos).not.toHaveBeenCalled();
  });

  it('searches names and repositories\' names, an owner only once the search has a slash, best match first', async () => {
    const many = [...PROJECTS, project('up-5', 'Termag docs', ['acme/docs'])];
    await render({ kind: 'ready', projects: many }, many[0]);
    await click(trigger());
    type(searchBox(), 'desktop');
    expect(labels()).toEqual(['desk']);
    // "example-org" is only an owner here: no project matches by it alone.
    type(searchBox(), 'example-org');
    expect(labels()).toEqual([]);
    type(searchBox(), 'example-org/');
    expect(labels()).toEqual(['termag', 'desk']);
    // A name starting with it, then one containing it, then a repository's.
    type(searchBox(), 'term');
    expect(labels()).toEqual(['termag', 'Termag docs', 'desk']);
    expect(api.create).not.toHaveBeenCalled();
  });

  it('says when nothing matches, and offers New project on that name, which opens the dialog and makes nothing', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    type(searchBox(), 'termga');
    expect(labels()).toEqual([]);
    expect(document.querySelector('.chat-project-nomatch-title')?.textContent).toBe('No project matches “termga”');
    // One New project at a time: the pinned one gives way to the named one.
    expect(document.querySelector('.chat-project-actions')).toBeNull();
    const named = [...document.querySelectorAll<HTMLButtonElement>('.chat-project-nomatch button')].find(b => b.textContent === 'New project “termga”…')!;
    await click(named);
    expect(dialogs.map(d => d.name)).toEqual(['termga']);
    expect(api.create).not.toHaveBeenCalled();
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it('opens the dialog on the name on ↵ when nothing matches, and never makes the project', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    type(searchBox(), 'Release notes');
    await press(searchBox(), 'Enter');
    expect(dialogs.map(d => d.name)).toEqual(['Release notes']);
    expect(api.create).not.toHaveBeenCalled();
    expect(outerSubmits).toBe(0);
  });

  it('picks the best match on ↵', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    type(searchBox(), 'des');
    await flushAll();
    await press(searchBox(), 'Enter');
    expect(picked).toEqual(['up-2']);
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it('shows archived projects only when searched, in their own section, and picking one restores it and picks it', async () => {
    api.update.mockResolvedValue({ ...PROJECTS[3], archived: false });
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    expect(labels()).not.toContain('old');
    type(searchBox(), 'old');
    expect(labels()).toEqual(['old']);
    expect(document.querySelector('.chat-project-section-head')?.textContent).toBe('Archived');
    expect(option('old').querySelector('[slot="description"]')?.textContent).toBe('Restore and pick');
    await click(option('old'));
    await flushAll();
    expect(api.update).toHaveBeenCalledWith('up-4', { archived: false });
    expect(created).toEqual(['up-4']);
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it('says on the row why a restore failed, keeps the search, and ↵ tries again', async () => {
    api.update.mockRejectedValueOnce({ response: { data: { error: 'The project is busy' } } }).mockResolvedValueOnce({ ...PROJECTS[3], archived: false });
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    type(searchBox(), 'old');
    await click(option('old'));
    await flushAll();
    expect(option('old').querySelector('[slot="description"]')?.textContent).toBe('The project is busy. ↵ to try again');
    expect(searchBox().value).toBe('old');
    await click(option('old'));
    await flushAll();
    expect(created).toEqual(['up-4']);
  });

  it('lists Recent then All projects A–Z past 8 projects', async () => {
    const names = ['zeta', 'alpha', 'mu', 'beta', 'kappa', 'gamma', 'delta', 'omega', 'eta'];
    const many = names.map((n, i) => project(`m-${i}`, n));
    await render({ kind: 'ready', projects: many }, many[0]);
    await click(trigger());
    expect([...document.querySelectorAll('.chat-project-section-head')].map(h => h.textContent)).toEqual(['Recent', 'All projects · 9']);
    expect(labels()).toEqual(['zeta', 'alpha', 'mu', 'beta', 'kappa', 'alpha', 'beta', 'delta', 'eta', 'gamma', 'kappa', 'mu', 'omega', 'zeta']);
    // A search is one ranked list.
    type(searchBox(), 'ta');
    expect(document.querySelector('.chat-project-section-head')).toBeNull();
    expect(labels()).toEqual(['zeta', 'beta', 'delta', 'eta']);
    await click(option('beta'));
    expect(picked).toEqual(['m-3']);
  });

  it('keeps the search when the menu closes, by Esc or otherwise', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    type(searchBox(), 'Draft name');
    await press(searchBox(), 'Escape');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    await click(trigger());
    expect(searchBox().value).toBe('Draft name');
  });

  it('has no From a repository…, and ⌥R does nothing', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    expect(document.body.textContent).not.toContain('From a repository');
    await press(searchBox(), '®', { code: 'KeyR', altKey: true });
    expect(fromRepo).toBe(0);
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
  });

  it('opens New project from New project… or ⌥N, blank, or on the name when nothing matched it', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    await click(action('New project…'));
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].name).toBeUndefined();
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    await click(trigger());
    await press(searchBox(), '˜', { code: 'KeyN', altKey: true });
    expect(dialogs[1].name).toBeUndefined();
    await click(trigger());
    type(searchBox(), 'notes');
    await press(searchBox(), '˜', { code: 'KeyN', altKey: true });
    expect(dialogs[2].name).toBe('notes');
    // A search that matches is a search: New project… starts blank.
    await click(trigger());
    type(searchBox(), 'des');
    await click(action('New project…'));
    expect(dialogs[3].name).toBeUndefined();
    expect(outerSubmits).toBe(0);
    expect(api.create).not.toHaveBeenCalled();
  });

  it('picks what the dialog made, or the project it was told to pick instead, and drops the search', async () => {
    await render({ kind: 'ready', projects: PROJECTS }, PROJECTS[0]);
    await click(trigger());
    type(searchBox(), 'Release notes');
    await press(searchBox(), 'Enter');
    await act(async () => { dialogs[0].onCreated?.(project('up-9', 'Release notes')); });
    expect(created).toEqual(['up-9']);
    await act(async () => { dialogs[0].onPick?.(PROJECTS[1]); });
    expect(picked).toEqual(['up-2']);
    await click(trigger());
    expect(searchBox().value).toBe('');
  });

  it('reads Pick a project with none picked, with no icon, and its menu says so with no projects at all', async () => {
    await render({ kind: 'ready', projects: [] });
    expect(triggerName()).toBe('Pick a project');
    expect(trigger().querySelector('.chat-project-trigger-glyph')).toBeNull();
    expect(trigger().hasAttribute('data-empty')).toBe(true);
    await click(trigger());
    expect(document.querySelector('.chat-project-nomatch-title')?.textContent).toBe('No projects yet');
    expect(action('New project…')).toBeDefined();
  });
});
