// @vitest-environment jsdom
// New project's dialog: what it works on, then its
// name; the name following the repositories until typed; the checks as the name is typed; a pasted repository
// looked up before it can be added; Create, and its failures keeping the draft.
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserProjectView } from '../../services/api';
vi.mock('../../flags', async original => ({ ...await original<typeof import('../../flags')>(), useFlag: () => true }));
vi.mock('./projectEmoji', async original => ({ ...await original<typeof import('./projectEmoji')>(),
  loadEmoji: async () => [{ char: '🚀', short_names: ['rocket'], name: 'ROCKET', category: 'Travel & Places', sort_order: 1 }],
}));

const api = vi.hoisted(() => ({
  repos: vi.fn(), lookup: vi.fn(), create: vi.fn(),
  iconCandidates: vi.fn(async () => ({ repos: [] })), setIcon: vi.fn(async () => ({ ok: true })), uploadIcon: vi.fn(),
  emoji: vi.fn(async () => []),
}));
vi.mock('../../services/api', () => ({
  githubReposApi: { list: api.repos, lookup: api.lookup },
  userProjectsApi: { create: api.create, iconCandidates: api.iconCandidates, setIcon: api.setIcon, uploadIcon: api.uploadIcon, emoji: api.emoji },
}));

// The icon picker as a stub that hands over its callbacks, to call them as the real one does (onUploaded, then onChange).
const iconPicker = vi.hoisted(() => ({ real: false, props: null as null | React.ComponentProps<typeof import('./ProjectIconPicker').ProjectIconPicker> }));
vi.mock('./ProjectIconPicker', async importOriginal => {
  const actual = await importOriginal<typeof import('./ProjectIconPicker')>();
  return { ...actual, ProjectIconPicker: (props: React.ComponentProps<typeof actual.ProjectIconPicker>) => {
    iconPicker.props = props;
    return iconPicker.real ? <actual.ProjectIconPicker {...props} /> : null;
  } };
});

import { emptyDraft, NewProjectDialog, type NewProjectDraft } from './NewProjectDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

const repo = (fullName: string) => ({ repoKey: fullName, name: fullName.split('/')[1], url: `https://github.com/${fullName}.git`, defaultBranch: 'main' });
const project = (id: string, name: string, repos: string[] = [], archived = false): UserProjectView => ({
  id, name, repos: repos.map(repo), archived, lastActiveAt: '2026-11-12T00:00:00Z', filesSpace: null, checkouts: [],
});
const PROJECTS = [project('up-1', 'termag', ['acme/web']), project('up-2', 'LaunchPad', ['acme/ui'], true)];

let root: Root;
let host: HTMLDivElement;
let calls: { created: UserProjectView[]; closed: number; pickedInstead: string[]; restored: string[] };
let lastDraft: NewProjectDraft;

function Harness({ initial, multiRepo = true }: { initial: NewProjectDraft; multiRepo?: boolean }) {
  const [draft, setDraft] = useState(initial);
  lastDraft = draft;
  return (
    <NewProjectDialog draft={draft} onDraftChange={setDraft} onStartOver={() => setDraft(emptyDraft())} projects={PROJECTS} multiRepo={multiRepo}
      onClose={() => { calls.closed++; }} onCreated={p => { calls.created.push(p); }}
      onPickExisting={p => { calls.pickedInstead.push(p.id); }} onRestore={async p => { calls.restored.push(p.id); }} />
  );
}

const render = (initial: NewProjectDraft = emptyDraft(), multiRepo = true) =>
  act(async () => { root.render(<Harness initial={initial} multiRepo={multiRepo} />); });
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const wait = (ms: number) => act(() => new Promise(r => setTimeout(r, ms)));
const dialog = () => document.querySelector<HTMLElement>('.chat-np-dialog')!;
const search = () => dialog().querySelector<HTMLInputElement>('input[aria-label="Search your repositories, or paste a GitHub URL"]')!;
const nameInput = () => dialog().querySelector<HTMLInputElement>('.chat-np-name-field input')!;
const rows = () => [...dialog().querySelectorAll<HTMLElement>('.chat-np-list [role="option"]')];
const row = (text: string) => rows().find(o => o.textContent?.includes(text))!;
const chips = () => [...dialog().querySelectorAll('.chat-np-chips [role="row"]')].map(r => r.textContent?.trim());
const button = (text: string) => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim().startsWith(text))!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const errors = () => [...dialog().querySelectorAll('.chat-np-error')].map(e => e.textContent?.trim());

it.each(['metaKey', 'ctrlKey'])('creates on %s+Enter from the portaled icon picker', async modifier => {
  iconPicker.real = true;
  await render(emptyDraft({ kind: 'empty', name: 'Portal project', nameEdited: true }));
  await click(document.querySelector('[aria-label="Project icon"]')!);
  const letters = document.querySelector<HTMLInputElement>('.chat-np-icon-dialog input[value="letter"]')!;
  expect(dialog().contains(letters)).toBe(false);
  act(() => { letters.focus(); letters.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', [modifier]: true, bubbles: true, cancelable: true })); });
  await flush();
  expect(api.create).toHaveBeenCalledWith({ name: 'Portal project', repos: [] });
});

it('ignores shortcuts in the nested emoji picker and keeps New project open on real Escape', async () => {
  iconPicker.real = true;
  await render(emptyDraft({ kind: 'empty', name: 'Emoji project', nameEdited: true }));
  await click(document.querySelector('[aria-label="Project icon"]')!);
  await click([...document.querySelectorAll('.chat-np-icon-dialog button')].find(b => b.textContent === 'Emoji…')!);
  const input = document.querySelector<HTMLInputElement>('.pi-emoji-overlay input')!;
  expect(input).not.toBeNull();
  act(() => {
    input.focus();
    for (const modifier of ['metaKey', 'ctrlKey']) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', [modifier]: true, bubbles: true, cancelable: true }));
  });
  expect(api.create).not.toHaveBeenCalled();
  act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  await flush();
  expect(document.querySelector('.pi-emoji-overlay')).toBeNull();
  expect(document.querySelector('.chat-np-dialog')).not.toBeNull();
  expect(calls.closed).toBe(0);
});

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}

beforeEach(() => {
  iconPicker.real = false;
  calls = { created: [], closed: 0, pickedInstead: [], restored: [] };
  api.repos.mockReset().mockResolvedValue({
    status: 'ok',
    groups: [{ owner: 'acme', kind: 'org', status: 'ok', repos: [
      { fullName: 'acme/web', defaultBranch: 'main', private: false, pushedAt: '2026-11-01T00:00:00Z' },
      { fullName: 'acme/api', defaultBranch: 'trunk', private: true, pushedAt: '2026-11-16T00:00:00Z' },
      { fullName: 'acme/ui', defaultBranch: 'main', private: false, pushedAt: '2026-10-01T00:00:00Z' },
    ] }],
  });
  api.lookup.mockReset();
  api.create.mockReset().mockImplementation(async (body: { name: string; repos: Array<{ url: string }> }) => project('up-new', body.name, body.repos.map(r => r.url.replace('https://github.com/', '').replace('.git', ''))));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

describe('NewProjectDialog', () => {
  it('lists the repositories, most recently pushed first, tagging those already in a project', async () => {
    await render();
    await flush();
    expect(dialog().querySelector('h2')?.textContent).toBe('New project');
    expect(rows().map(r => r.querySelector('.chat-np-row-name')?.textContent)).toEqual(['acme/api', 'acme/web', 'acme/ui']);
    expect(row('acme/web').querySelector('.chat-np-tag')?.textContent).toBe('in termag');
    expect(row('acme/ui').querySelector('.chat-np-tag')?.textContent).toBe('in LaunchPad (archived)');
    expect(row('acme/api').querySelector('[aria-label="private"]')).not.toBeNull();
  });

  it('names the project after the repositories picked until a name is typed, then makes it with them', async () => {
    await render();
    await flush();
    await click(row('acme/api'));
    await click(row('acme/web'));
    expect(chips()).toEqual(['api', 'web']);
    expect(nameInput().value).toBe('api + web');
    type(nameInput(), 'Services');
    await click(row('acme/ui'));
    expect(nameInput().value).toBe('Services');
    await click(button('Create project'));
    await flush();
    expect(api.create).toHaveBeenCalledWith({ name: 'Services', repos: [
      { url: 'https://github.com/acme/api.git', defaultBranch: 'trunk' },
      { url: 'https://github.com/acme/web.git', defaultBranch: 'main' },
      { url: 'https://github.com/acme/ui.git', defaultBranch: 'main' },
    ] });
    expect(calls.created.map(p => p.name)).toEqual(['Services']);
  });

  it('takes one repository at a time with multi-repo projects off', async () => {
    await render(emptyDraft(), false);
    await flush();
    await click(row('acme/api'));
    await click(row('acme/web'));
    expect(chips()).toEqual(['web']);
    expect(nameInput().value).toBe('web');
  });

  it('makes a project with no repository, and says where code goes later', async () => {
    await render(emptyDraft({ kind: 'empty', name: 'Q4 planning', nameEdited: true }));
    await flush();
    expect(dialog().querySelectorAll('.chat-np-row')).toHaveLength(0);
    expect(dialog().textContent).toContain('Sessions start in an empty folder');
    await click(button('Create project'));
    await flush();
    expect(api.create).toHaveBeenCalledWith({ name: 'Q4 planning', repos: [] });
  });

  it('says what is missing on Create instead of greying it out, and makes nothing', async () => {
    await render();
    await flush();
    await click(button('Create project'));
    expect(errors()).toEqual(['Pick at least one repository, or choose No repository.']);
    expect(api.create).not.toHaveBeenCalled();
  });

  it('says a taken name as it is typed, offering to pick that project', async () => {
    await render(emptyDraft({ picked: [{ fullName: 'acme/api', url: 'https://github.com/acme/api.git', defaultBranch: 'trunk' }], name: 'api' }));
    await flush();
    type(nameInput(), 'TERMAG');
    expect(errors()[0]).toMatch(/^You already have a project called termag\./);
    await click(button('Pick termag instead'));
    expect(calls.pickedInstead).toEqual(['up-1']);
    await click(button('Create project'));
    expect(api.create).not.toHaveBeenCalled();
  });

  it("offers to restore an archived project whose name is typed", async () => {
    await render(emptyDraft({ kind: 'empty' }));
    await flush();
    type(nameInput(), 'launchpad');
    expect(errors()[0]).toMatch(/^An archived project is called LaunchPad\./);
    await click(button('Restore it'));
    expect(calls.restored).toEqual(['up-2']);
  });

  it('looks a pasted repository up before it can be added, and adds what GitHub found', async () => {
    api.lookup.mockResolvedValue({ fullName: 'Acme/Payments', owner: 'Acme', name: 'Payments', defaultBranch: 'main', private: true, url: 'https://github.com/Acme/Payments.git' });
    await render();
    await flush();
    type(search(), 'https://github.com/acme/payments');
    expect(dialog().querySelector('.chat-np-paste-note')?.textContent).toContain('Checking acme/payments');
    await wait(300);
    await flush();
    expect(api.lookup).toHaveBeenCalledWith('acme', 'payments');
    expect(row('Found on GitHub · private')).toBeDefined();
    await click(row('Found on GitHub'));
    expect(chips()).toEqual(['Payments']);
    expect(lastDraft.picked[0]).toEqual({ fullName: 'Acme/Payments', url: 'https://github.com/Acme/Payments.git', defaultBranch: 'main' });
  });

  it("says why a pasted repository can't be added, and won't pick it", async () => {
    api.lookup.mockRejectedValue({ response: { status: 404, data: { code: 'github_repo_not_found', error: 'x' } } });
    await render();
    await flush();
    type(search(), 'other/secret');
    await wait(300);
    await flush();
    // The list's message, not a row to tick (React Aria wraps an empty state in a role="option" of its own).
    expect(dialog().querySelectorAll('.chat-np-row')).toHaveLength(0);
    expect(dialog().querySelector('.chat-np-paste-refused')?.textContent).toContain("termag can't see other/secret.");
    expect(chips()).toEqual([]);
  });

  it('creates on a plain ↵ in the emptied search once a repository is picked (Devin)', async () => {
    await render();
    await flush();
    await click(row('acme/api'));
    expect(search().value).toBe('');
    await act(async () => { search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    expect(api.create).toHaveBeenCalledWith({ name: 'api', repos: [{ url: 'https://github.com/acme/api.git', defaultBranch: 'trunk' }] });
  });

  it('keeps listing repositories for an owner/partial search instead of looking it up (Devin)', async () => {
    await render();
    await flush();
    type(search(), 'acme/a');
    await wait(300);
    expect(rows().map(r => r.querySelector('.chat-np-row-name')?.textContent)).toEqual(['acme/api']);
    expect(api.lookup).not.toHaveBeenCalled();
  });

  it('keeps an icon uploaded in the picker: its upload and its choice both land (Devin)', async () => {
    const upload = { id: 'up-icon', src: 'data:image/png;base64,AA==', repoKey: null } as unknown as import('../../services/api').ProjectIconCandidate;
    await render();
    await flush();
    await click(dialog().querySelector('button[aria-label="Project icon"]')!);
    expect(iconPicker.props).not.toBeNull();
    // The icon picker calls onUploaded then onChange in one tick (ProjectIconPicker.tsx).
    await act(async () => {
      iconPicker.props!.onUploaded(upload);
      iconPicker.props!.onChange({ choice: 'image', iconId: 'up-icon' });
    });
    expect(lastDraft.iconUploads.map(u => u.id)).toEqual(['up-icon']);
    expect(lastDraft.iconPick).toEqual({ choice: 'image', iconId: 'up-icon' });
  });

  it('asks again after a refusal, on Try again or on coming back to the page (Bugbot: SSO)', async () => {
    api.lookup.mockRejectedValueOnce({ response: { status: 403, data: { code: 'github_repo_sso_required', error: 'other needs SSO', ssoUrl: 'https://github.com/orgs/other/sso' } } })
      .mockRejectedValueOnce({ response: { status: 403, data: { code: 'github_repo_sso_required', error: 'other needs SSO', ssoUrl: 'https://github.com/orgs/other/sso' } } })
      .mockResolvedValueOnce({ fullName: 'other/secret', owner: 'other', name: 'secret', defaultBranch: 'main', private: true, url: 'https://github.com/other/secret.git' });
    await render();
    await flush();
    type(search(), 'https://github.com/other/secret');
    await wait(300);
    await flush();
    expect(dialog().querySelector('.chat-np-paste-refused a')?.getAttribute('href')).toBe('https://github.com/orgs/other/sso');
    await click(button('Try again'));
    await wait(300);
    await flush();
    expect(api.lookup).toHaveBeenCalledTimes(2);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await wait(300);
    await flush();
    expect(api.lookup).toHaveBeenCalledTimes(3);
    expect(row('Found on GitHub · private')).toBeDefined();
  });

  it('keeps everything and says so when Create fails, and Try again makes it', async () => {
    api.create.mockRejectedValueOnce({ response: { status: 500, data: { error: 'Database unavailable' } } });
    await render(emptyDraft({ kind: 'empty', name: 'Notes', nameEdited: true }));
    await flush();
    await click(button('Create project'));
    await flush();
    expect(dialog().textContent).toContain("Couldn't create the project.");
    expect(nameInput().value).toBe('Notes');
    expect(calls.created).toEqual([]);
    await click(button('Try again'));
    await flush();
    expect(calls.created.map(p => p.name)).toEqual(['Notes']);
  });

  it('puts a name the server says is taken on the name field', async () => {
    api.create.mockRejectedValueOnce({ response: { status: 409, data: { code: 'user_project_name_taken', error: 'You already have a project called Notes', field: 'name' } } });
    await render(emptyDraft({ kind: 'empty', name: 'Notes', nameEdited: true }));
    await flush();
    await click(button('Create project'));
    await flush();
    expect(errors()).toEqual(['You already have a project called Notes']);
  });

  it('creates on ⌘↵ from anywhere in it, and Cancel makes nothing', async () => {
    await render(emptyDraft({ kind: 'empty', name: 'Notes', nameEdited: true }));
    await flush();
    await act(async () => { nameInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })); });
    await flush();
    expect(api.create).toHaveBeenCalledTimes(1);
    await click(button('Cancel'));
    expect(calls.closed).toBe(1);
  });
});
