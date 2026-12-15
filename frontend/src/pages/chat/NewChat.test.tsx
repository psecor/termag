// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewProjectContext, type OpenNewProject } from './NewProjectHost';
import { NewChat } from './NewChat';
import { ChatChromeProvider, type ChatChrome } from './chatChrome';

const boxes: Array<Record<string, unknown>> = [];
// The box feed's snapshot: `boxes` unless a test swaps in a new list, as a reload does.
const feed: { list: Array<Record<string, unknown>> } = { list: boxes };
const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  // GET /api/providers/models: nothing but Claude's, unless a test offers more.
  models: vi.fn(async (): Promise<unknown> => ({ providers: {} })),
  sendChat: vi.fn(async () => ({ queued: true, held: true, position: 1 })),
  credentials: vi.fn(),
  list: vi.fn(),
  createBox: vi.fn(),
  startBox: vi.fn(async () => ({ ok: true, status: 'starting' })),
  sizes: vi.fn(async (): Promise<unknown> => ({ enabled: false, default: null, sizes: [] })),
  createProject: vi.fn(),
  createAutomation: vi.fn(),
  previewSchedule: vi.fn(),
  flags: {} as Record<string, unknown>,
  search: '',
  locationState: null as unknown,
  reloadProjects: vi.fn(async () => {}),
  upsert: vi.fn(),
  reloadBoxes: vi.fn(async () => {}),
  listSpaces: vi.fn(async () => ({ spaces: [] as Array<{ id: string; name: string; description: null; createdAt: string; usedBytes: number; quotaBytes: number; role: 'owner'; readOnly: boolean }> })),
  addSpaceBox: vi.fn(async () => ({})),
  openTab: vi.fn(),
  // Every environment: none unless a test says so.
  environments: vi.fn(async (): Promise<unknown[]> => []),
  // What an environment resolves to (GET /api/environments/:id/resolved).
  resolved: vi.fn(async (): Promise<{ repos: Array<{ repo: string; path?: string; branch?: string }>; size: unknown; warnings: string[] }> => ({ repos: [{ repo: 'acme/web' }, { repo: 'acme/api', path: 'backend' }], size: 'large', warnings: [] })),
  projects: [] as Array<Record<string, unknown>>,
  createWorkstream: vi.fn(),
  warmPool: vi.fn(async () => ({ warm: 0, warming: 0, target: 0 })),
  // GET /api/boxes/placement (Runs on: Auto); never asked while box-placement-enabled is off.
  placement: vi.fn(async (_repos?: unknown, _size?: unknown, _userProjectId?: unknown): Promise<unknown> => { throw new Error('no placement'); }),
  // GET /api/user-projects; never asked while user-projects-enabled is off.
  userProjects: vi.fn(async (): Promise<unknown[]> => { throw new Error('no projects'); }),
  updateUserProject: vi.fn(),
  createUserProject: vi.fn(),
  // The signed-in account (contexts/AuthContext.tsx): New session's draft is kept per account.
  userId: 'u1',
  // User.myFilesOnBoxes, the My files opt-out.
  myFilesOnBoxes: true as boolean,
  // Whether the box feed has a list yet (services/boxFeed, utils/boxFeed.ts): false would keep an empty list "not yet".
  boxesLoaded: true,
}));

import { resetEnvironmentsForTests } from '../../hooks/useEnvironments';
import { resetSessionStartsForTests, retrySessionStart, sessionStartFor } from '../../chat/sessionStart';
import { chatHref } from '../../chat/simpleChat';
import { readPermissionPick, readQueued, writePermissionPick } from '../../chat/newChat';
import { resetVercelEligibilityForTests } from '../../chat/useChatModelOptions';
import { resetBackendChoicesForTests } from '../../providers/useBackendChoices';
vi.mock('react-router-dom', async () => ({
  // The real context, empty here: the chrome's Needs you count reads the route through it (chatChrome.tsx).
  UNSAFE_LocationContext: (await vi.importActual<typeof import('react-router-dom')>('react-router-dom')).UNSAFE_LocationContext,
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [new URLSearchParams(mocks.search)],
  useLocation: () => ({ pathname: '/new', search: '', hash: '', state: mocks.locationState, key: 'visit' }),
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => <a href={to} {...rest}>{children}</a>,
}));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key in mocks.flags ? mocks.flags[key] as T : fallback) };
});
vi.mock('../../contexts/AuthContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/AuthContext')>()),
  useAuth: () => ({ user: { id: mocks.userId, myFilesOnBoxes: mocks.myFilesOnBoxes } }),
}));
vi.mock('../../contexts/ProjectContext', () => ({
  useProjects: () => ({ projects: mocks.projects, reloadProjects: mocks.reloadProjects }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: {
    subscribe: () => () => {},
    getSnapshot: () => feed.list,
    hasLoaded: () => mocks.boxesLoaded,
    upsert: mocks.upsert,
    reload: mocks.reloadBoxes,
  },
}));
vi.mock('../../services/api', () => ({
  credentialsApi: { get: mocks.credentials },
  githubReposApi: { list: mocks.list },
  instancesApi: { create: mocks.createBox, start: mocks.startBox, sizes: mocks.sizes },
  projectsApi: { create: mocks.createProject },
  chatApi: { send: mocks.sendChat },
  workstreamsApi: { create: mocks.createWorkstream },
  automationsApi: { create: mocks.createAutomation, preview: mocks.previewSchedule },
  spacesApi: { list: mocks.listSpaces, create: vi.fn(), addBox: mocks.addSpaceBox },
  warmPoolApi: { get: mocks.warmPool },
  environmentsApi: { list: mocks.environments, resolved: mocks.resolved },
  boxesApi: { placement: mocks.placement },
  userProjectsApi: { list: mocks.userProjects, create: mocks.createUserProject, update: mocks.updateUserProject },
  providersApi: { models: mocks.models },
}));
vi.mock('../../observability', () => ({ replaySessionId: async () => null }));
// No organisation's repositories start trusted on a deployment by default
// (COMPANY_GITHUB_OWNERS, empty by default): these tests list example-org and
// example-team, so the trusted path is exercised.
vi.mock('../../chat/simpleChat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../chat/simpleChat')>();
  return {
    ...actual,
    repoStartsTrusted: (url: string | null | undefined) =>
      !!url && /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)(example-org|example-team)\/[\w.-]+?(?:\.git)?\/?$/i.test(url.trim()),
  };
});
vi.mock('./simpleData', () => ({ useSimpleDataIfAny: () => ({ items: { open: mocks.openTab } }) }));
vi.mock('../../services/claimTiming', () => ({
  noteAddBoxClick: () => {},
  noteBoxClaimed: () => {},
  noteProjectCreated: () => {},
}));

const catalog = {
  status: 'ok',
  groups: [{
    owner: 'acme', kind: 'user', status: 'ok',
    repos: [{ fullName: 'acme/web', defaultBranch: 'main' }, { fullName: 'acme/api', defaultBranch: 'trunk' }],
  }],
};

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
  if (!found) throw new Error(`Missing button: ${text}`);
  return found as HTMLButtonElement;
}

/** Pick the schedule dialog's Runs preset: LaunchPad's Select (pages/chat/automations/ChatAutomationFieldControls.tsx). */
async function pickPreset(label: string): Promise<void> {
  // The Select's trigger: the element with its id when that's the button, else the button inside it (Bugbot, #2306).
  const field = scheduleDialog()!.querySelector<HTMLElement>('#nc-af-preset');
  const trigger = field?.tagName === 'BUTTON' ? field : field?.querySelector<HTMLButtonElement>('button.chat-auto-edit-select') ?? null;
  if (!trigger) throw new Error(`Missing the Runs select (found ${field?.tagName ?? 'nothing'})`);
  await act(async () => { trigger.click(); });
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.trim() === label);
  if (!option) throw new Error(`Missing preset option: ${label}`);
  await act(async () => { option.click(); });
}

/** A model in the picker's menu: LaunchPad's ListBox option (chat/ModelPicker.tsx). */
function optionByText(text: string): HTMLElement {
  const found = [...document.querySelectorAll('[role="option"]')].find(o => o.textContent?.trim() === text) as HTMLElement | undefined;
  if (!found) throw new Error(`Missing option: ${text}`);
  return found;
}

/** A repository's row in the picker's multi-select (multi-repo-projects-enabled). */
function repoRow(fullName: string): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>(`[role="option"][data-repo="${fullName}"]`);
  if (!found) throw new Error(`Missing repository row: ${fullName}`);
  return found;
}

/** Opens the drawer's box dialog. */
async function openBoxDialog() {
  const trigger = document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement;
  if (trigger.getAttribute('aria-expanded') !== 'true') await act(async () => { trigger.click(); });
}

const boxLabel = () => document.querySelector('.chat-launch-box-trigger .chat-launch-trigger-label')?.textContent;

/** The box pill's tooltip, opened by the keyboard focus it shows on: with Auto, the box it picked and why. */
async function boxTip(): Promise<string> {
  const trigger = document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement;
  await act(async () => { trigger.focus(); });
  await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')).not.toBeNull());
  const text = document.querySelector('[role="tooltip"]')!.textContent ?? '';
  await act(async () => { trigger.blur(); });
  return text;
}

const scheduleTrigger = () => document.querySelector('button.chat-schedule-trigger') as HTMLButtonElement | null;
const scheduleDialog = () => document.querySelector('.chat-schedule-dialog');

/** Opens the drawer's schedule dialog and picks a choice; On a schedule waits for Done unless asked. */
async function pickSchedule(choice: 'No schedule' | 'On a schedule' = 'On a schedule', done = true) {
  if (!scheduleDialog()) await act(async () => { scheduleTrigger()!.click(); });
  const radio = [...scheduleDialog()!.querySelectorAll('[role="radio"]')].find(r => r.textContent?.startsWith(choice)) as HTMLButtonElement;
  await act(async () => { radio.click(); });
  if (done && scheduleDialog()) {
    const close = [...scheduleDialog()!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Done') as HTMLButtonElement;
    await act(async () => { close.click(); });
  }
}

async function render() {
  await act(async () => { root.render(<NewChat />); });
}

/** Send's start (chat/sessionStart.ts): New session moved at once to its starting page, and how the start ended. */
async function started() {
  const href = mocks.navigate.mock.calls.map(c => c[0]).find((h): h is string => typeof h === 'string' && h.startsWith('/starting/'));
  if (!href) return null;
  const id = decodeURIComponent(href.slice('/starting/'.length));
  for (let i = 0; i < 20; i++) {
    const r = sessionStartFor(id);
    if (r && r.state !== 'running') return r;
    await flush();
  }
  return sessionStartFor(id);
}

/** The session the starting page opens once the start is done, as [its URL, its router state]. */
async function landed() {
  const r = await started();
  return r?.state === 'done' ? [chatHref(r.to.projectId, r.to.workstream), r.to.state] : r;
}

/** The start failed: the starting page's Back to New session, a new visit with its message and failure. */
async function backToNew() {
  const r = await started();
  if (r?.state !== 'failed') throw new Error(`the start is ${r?.state ?? 'not there'}, not failed`);
  // As the starting page's Back does: its way back's URL, and the start's restore with the message and the failure.
  mocks.search = r.backTo?.startsWith('/new?') ? r.backTo.slice('/new?'.length) : '';
  mocks.locationState = { ...(r.restore ?? {}), draft: r.message, startFailure: { message: r.error, effect: r.effect, launched: r.launched, project: r.project } };
  mocks.navigate.mockClear();
  act(() => { root.unmount(); });
  root = createRoot(container);
  await render();
  await flush();
  return r;
}

describe('composer resizing', () => {
  it('leaves the initial prompt unchanged while the flag is unavailable', async () => {
    await render();
    expect(document.querySelector('textarea')!.style.resize).toBe('');
  });

  it('leaves the initial prompt unchanged while the flag is off', async () => {
    mocks.flags['chat-composer-resize-enabled'] = false;
    await render();
    expect(document.querySelector('textarea')!.style.resize).toBe('');
  });

  it('offers uncapped native vertical resizing for an empty prompt and keeps it after editing', async () => {
    mocks.flags['chat-composer-resize-enabled'] = true;
    await render();
    const input = document.querySelector('textarea')!;
    expect(input.value).toBe('');
    expect(input.style.resize).toBe('vertical');
    expect(input.style.maxHeight).toBe('');
    expect(document.querySelector('.chat-new-page')!.hasAttribute('data-composer-resize')).toBe(true);
    expect(input.style.overflow).toBe('auto');
    expect(input.style.flex).toBe('0 0 auto');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'A long prompt\n'.repeat(30));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toContain('A long prompt');
    expect(input.style.resize).toBe('vertical');
    mocks.flags['chat-composer-resize-enabled'] = false;
    await render();
    expect(input.style.resize).toBe('');
    expect(document.querySelector('.chat-new-page')!.hasAttribute('data-composer-resize')).toBe(false);
  });
});

beforeEach(() => {
  localStorage.clear();
  mocks.myFilesOnBoxes = true;
  resetBackendChoicesForTests();
  resetVercelEligibilityForTests();
  mocks.models.mockReset();
  mocks.models.mockResolvedValue({ providers: {} });
  mocks.navigate.mockReset();
  mocks.openTab.mockReset();
  mocks.credentials.mockReset();
  mocks.list.mockReset();
  mocks.listSpaces.mockReset();
  mocks.addSpaceBox.mockReset();
  mocks.createBox.mockReset();
  mocks.startBox.mockClear();
  boxes.length = 0;
  feed.list = boxes;
  mocks.boxesLoaded = true;
  mocks.projects.length = 0;
  mocks.createWorkstream.mockReset();
  mocks.createProject.mockReset();
  mocks.createAutomation.mockReset();
  mocks.previewSchedule.mockReset().mockResolvedValue({
    normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
    minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
  });
  for (const key of Object.keys(mocks.flags)) delete mocks.flags[key];
  mocks.search = '';
  // The viewer can use Vercel unless a test says otherwise: the flag on their own context and a saved key.
  mocks.credentials.mockResolvedValue({
    github: { boxGate: 'clear' },
    vercel: { available: true, key: { hint: '••••abcd', updatedAt: '2026-11-01T00:00:00.000Z' } },
  });
  mocks.list.mockResolvedValue(catalog);
  mocks.listSpaces.mockResolvedValue({ spaces: [] });
  mocks.addSpaceBox.mockResolvedValue({});
  mocks.environments.mockReset();
  mocks.resolved.mockReset();
  mocks.resolved.mockResolvedValue({ repos: [{ repo: 'acme/web' }, { repo: 'acme/api', path: 'backend' }], size: 'large', warnings: [] });
  mocks.environments.mockResolvedValue([]);
  mocks.search = '';
  mocks.locationState = null;
  mocks.userId = 'u1';
  mocks.placement.mockReset();
  mocks.placement.mockRejectedValue(new Error('no placement'));
  mocks.userProjects.mockReset();
  mocks.userProjects.mockRejectedValue(new Error('no projects'));
  resetEnvironmentsForTests();
  resetSessionStartsForTests();
  sessionStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

// New session's unsent draft (chat/newChatDraft.ts): leaving for a conversation and coming back, or a reload, finds
// the message and the choices made, for the same account; an accepted Send drops it, and a failed start keeps it.
describe('NewChat draft', () => {
  const DRAFT_KEY = 'termag-chat-new-draft:u1';

  async function remount() {
    act(() => { root.unmount(); });
    root = createRoot(container);
    await render();
    await flush();
  }
  async function type(text: string) {
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  /** Runs on: the box `name`, and the session name typed, in the drawer's dialog. */
  async function pickBoxAndName(name: string, session: string) {
    await openBoxDialog();
    const box = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith(name)) as HTMLButtonElement;
    await act(async () => { box.click(); });
    const field = [...document.querySelectorAll('.chat-launch-dialog label')].find(l => l.textContent?.startsWith('Session name'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, session);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
  }
  const sessionNameField = async () => {
    await openBoxDialog();
    return [...document.querySelectorAll('.chat-launch-dialog label')].find(l => l.textContent?.startsWith('Session name'))!.querySelector('input')!;
  };
  const textarea = () => document.querySelector('textarea') as HTMLTextAreaElement;

  it('keeps the message, the box and the session name across leaving for a conversation and coming back', async () => {
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '' });
    await render();
    await flush();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await pickBoxAndName('dev', 'login-fix');
    await type('fix the login redirect');
    // A conversation opens in its place: New session unmounts, and mounts again on the way back.
    await remount();
    expect(textarea().value).toBe('fix the login redirect');
    expect(boxLabel()).toBe('dev');
    expect((await sessionNameField()).value).toBe('login-fix');
    // And Send goes where the draft said.
    mocks.createProject.mockResolvedValueOnce({ id: 'proj-1' });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'login-fix', instanceId: 'b1' }));
  });

  it('restores a draft kept before a reload, and drops anything malformed or not a choice', async () => {
    mocks.flags['automations-enabled'] = true;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, message: 'nightly triage', box: 42, name: 'x'.repeat(500), scheduled: true, trust: true, chatTrusted: true,
      schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 9, cron: '' }, timezone: 'UTC', keepRuns: 'many' },
    }));
    await render();
    await flush();
    expect(textarea().value).toBe('nightly triage');
    // On a schedule, at its time; the box and the name that weren't strings of a sane length are left as never picked.
    expect(scheduleTrigger()?.textContent).toBe('Every day at 07:30');
    expect(boxLabel()).toBe('Project box · New box');
    expect((await sessionNameField()).value).not.toContain('xxxx');
  });

  it('ignores a draft that is not JSON, and one whose storage refuses to be read', async () => {
    localStorage.setItem(DRAFT_KEY, '{not json');
    await render();
    await flush();
    expect(textarea().value).toBe('');
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      await remount();
      await type('still typeable');
      expect(textarea().value).toBe('still typeable');
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it("keeps one account's draft from another signed in on the same browser", async () => {
    await render();
    await type('my secret plan');
    expect(localStorage.getItem(DRAFT_KEY)).toContain('my secret plan');
    mocks.userId = 'u2';
    await remount();
    expect(textarea().value).toBe('');
    mocks.userId = 'u1';
    await remount();
    expect(textarea().value).toBe('my secret plan');
  });

  it('lets ?schedule= choose over a kept draft', async () => {
    mocks.flags['automations-enabled'] = true;
    await render();
    await flush();
    await pickSchedule('On a schedule');
    await type('weekly report');
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBe(true);
    // The URL says a session (?schedule=0 is not On a schedule): the message comes back, the schedule does not.
    mocks.search = 'schedule=0';
    await remount();
    expect(textarea().value).toBe('weekly report');
    expect(scheduleTrigger()?.textContent).toBe('No schedule');
  });

  it('drops the draft once Send is taken, and no later render brings it back', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await flush();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await type('ship it');
    expect(localStorage.getItem(DRAFT_KEY)).toContain('ship it');
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(await landed()).toEqual(['/p/proj-1', undefined]);
    await flush();
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    // New session again: empty.
    mocks.locationState = null;
    await remount();
    expect(textarea().value).toBe('');
  });

  it('keeps the message through a failed start, and keeps it again for a reload of the way back', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockRejectedValueOnce(new Error('Network Error'));
    await render();
    await flush();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await typeAndSendAll('fix the build');
    await backToNew();
    expect(textarea().value).toBe('fix the build');
    expect(localStorage.getItem(DRAFT_KEY)).toContain('fix the build');
    // A reload that loses the history entry's state still finds it.
    mocks.locationState = null;
    mocks.search = '';
    await remount();
    expect(textarea().value).toBe('fix the build');
  });

  it("restores an environment draft's size and disk on a cold reload, before the environment list resolves", async () => {
    const ENV = {
      id: 'e1', name: 'full-stack', createdAt: '', updatedAt: '', createdBy: null, updatedBy: null,
      visibility: 'personal' as const, owner: null, kind: 'pointer',
      file: { repo: 'acme/web', branch: null, path: '.termag/full-stack/environment.json' },
    };
    mocks.environments.mockResolvedValue([ENV]);
    mocks.sizes.mockResolvedValue({
      enabled: true, default: 'large', defaultSize: 'large',
      sizes: [
        { size: 'small', vcpus: 2, memoryGiB: 8, instanceType: 'm8g.large' },
        { size: 'large', vcpus: 4, memoryGiB: 32, instanceType: 'r8g.xlarge' },
      ],
      disk: { minGiB: 50, maxGiB: 300, defaultGiB: 120, diskGiB: 120 },
    });
    // A remembered repository, as after any start: the first frame falls through to it before the environment list arrives.
    localStorage.setItem('termag-chat-last-start', JSON.stringify({ pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: null, model: 'sonnet' }));
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, environment: 'full-stack',
      size: { for: 'environment:full-stack', value: 'small' }, disk: { for: 'environment:full-stack', value: '200' },
    }));
    resetEnvironmentsForTests(); // a cold reload: no environment list from this tab on the first frame
    await render();
    await flush();
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(document.querySelector('.chat-launch-new-size .box-size-select-button')).not.toBeNull());
    const shown = document.querySelector('.chat-launch-new-size .box-size-select-button')!.textContent?.replace(/\s+/g, ' ').trim();
    expect(shown).toBe('Small · 2 vCPU, 8 GB RAM');
    expect((document.querySelector('.chat-launch-new-disk input') as HTMLInputElement).value).toBe('200');
    // And the draft keeps them, so a later reload still finds them.
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY)!);
    expect(saved.size).toMatchObject({ for: 'environment:full-stack', value: 'small' });
    expect(saved.disk).toMatchObject({ for: 'environment:full-stack', value: '200' });
  });

  it("falls back from a restored box the list no longer has, instead of holding Send on the deleted box", async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ v: 1, box: 'gone-1' }));
    await render();
    await flush();
    // The feed has a list and this box isn't on it: the draft's pick is dropped, not left holding Send.
    expect(boxLabel()).toBe('New box');
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await type('ship it');
    expect(document.querySelector('.chat-compose-why')?.textContent ?? '').not.toContain("isn't available");
    const button = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); });
    await flush();
    expect(mocks.createBox).toHaveBeenCalled();
  });

  it('keeps a restored box through the empty snapshot before the feed has loaded, and finds it when the feed answers', async () => {
    mocks.boxesLoaded = false;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ v: 1, box: 'dev-1' }));
    await render();
    await flush();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await type('ship it');
    // An empty snapshot before the feed's first answer means "not yet", not "the box is gone": the pick is held (Send
    // waits on it) rather than dropped, which a later frame could not undo.
    expect(document.querySelector('.chat-compose-why')?.textContent ?? '').toContain("That box isn't available");
    // The feed answers with the box: the restored pick was kept all along and is found again.
    feed.list = [...boxes, { id: 'dev-1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '' }];
    mocks.boxesLoaded = true;
    await render();
    await flush();
    expect(boxLabel()).toBe('dev');
  });

  it("drops a kept My files choice once the person has taken My files off their boxes, which a create would refuse", async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.myFilesOnBoxes = false;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, scheduled: true, schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 1, cron: '' }, timezone: 'UTC', notes: 'mine' },
    }));
    await render();
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).schedule).not.toHaveProperty('notes');
  });

  it('a repository schedule sends neither a kept notes choice nor a project (Bugbot, Devin, #2353)', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.flags['automations-rework-enabled'] = true;
    mocks.previewSchedule.mockResolvedValue({
      normalised: '30 7 * * *', timezone: 'UTC', next: ['2026-10-22T07:30:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: 60,
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, scheduled: true, schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 1, cron: '' }, timezone: 'UTC', notes: 'project' },
    }));
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'triage the inbox');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createAutomation).toHaveBeenCalledTimes(1);
    const body = mocks.createAutomation.mock.calls[0][0];
    expect(body).not.toHaveProperty('notes');
    expect(body).not.toHaveProperty('userProjectId');
  });

  it('does not write a URL visit\'s ?project=, ?environment= or ?schedule= over the stored picks', async () => {
    mocks.flags['automations-enabled'] = true;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, project: 'kept-project', fromRepository: false, environment: 'kept-env', scheduled: true,
      schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 1, cron: '' }, timezone: 'UTC' },
    }));
    mocks.search = 'project=url-project&environment=url-env&schedule=0';
    await render();
    await flush();
    // The URL's values chose this visit, but are not picks: the stored ones stay for a later plain /new.
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY)!);
    expect(saved.project).toBe('kept-project');
    expect(saved.environment).toBe('kept-env');
    expect(saved.scheduled).toBe(true);
  });

  it("does not write a URL environment visit's size and disk over the stored picks, and a plain visit restores them", async () => {
    const ENV = {
      id: 'e2', name: 'url-env', createdAt: '', updatedAt: '', createdBy: null, updatedBy: null,
      visibility: 'personal' as const, owner: null, kind: 'pointer',
      file: { repo: 'acme/web', branch: null, path: '.termag/url-env/environment.json' },
    };
    const KEPT = {
      id: 'e1', name: 'kept-env', createdAt: '', updatedAt: '', createdBy: null, updatedBy: null,
      visibility: 'personal' as const, owner: null, kind: 'pointer',
      file: { repo: 'acme/web', branch: null, path: '.termag/kept-env/environment.json' },
    };
    mocks.environments.mockResolvedValue([ENV, KEPT]);
    const OPTIONS = {
      enabled: true, default: 'large', defaultSize: 'large',
      sizes: [
        { size: 'small', vcpus: 2, memoryGiB: 8, instanceType: 'm8g.large' },
        { size: 'large', vcpus: 4, memoryGiB: 32, instanceType: 'r8g.xlarge' },
      ],
      disk: { minGiB: 50, maxGiB: 300, defaultGiB: 120, diskGiB: 120 },
    };
    mocks.sizes.mockResolvedValue(OPTIONS);
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, environment: 'kept-env',
      size: { for: 'environment:kept-env', value: 'small' }, disk: { for: 'environment:kept-env', value: '200' },
    }));
    mocks.search = 'environment=url-env';
    await render();
    await flush();
    // The URL names this visit's environment, but the size and disk it sizes the box by are no picks of this visit:
    // the stored ones stay, as the stored environment does, for a later plain /new.
    let saved = JSON.parse(localStorage.getItem(DRAFT_KEY)!);
    expect(saved.environment).toBe('kept-env');
    expect(saved.size).toMatchObject({ for: 'environment:kept-env', value: 'small' });
    expect(saved.disk).toMatchObject({ for: 'environment:kept-env', value: '200' });
    // A plain /new rounds the trip: the stored environment, its size and disk come back as they were left.
    mocks.search = '';
    await remount();
    expect(localStorage.getItem(DRAFT_KEY)).not.toBeNull();
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(document.querySelector('.chat-launch-new-size .box-size-select-button')).not.toBeNull());
    const shown = document.querySelector('.chat-launch-new-size .box-size-select-button')!.textContent?.replace(/\s+/g, ' ').trim();
    expect(shown).toBe('Small · 2 vCPU, 8 GB RAM');
    expect((document.querySelector('.chat-launch-new-disk input') as HTMLInputElement).value).toBe('200');
    saved = JSON.parse(localStorage.getItem(DRAFT_KEY)!);
    expect(saved.environment).toBe('kept-env');
    expect(saved.size).toMatchObject({ for: 'environment:kept-env', value: 'small' });
    expect(saved.disk).toMatchObject({ for: 'environment:kept-env', value: '200' });
  });

  it("keeps a draft environment's size and disk through an empty list cached by an earlier visit", async () => {
    const ENV = {
      id: 'e1', name: 'full-stack', createdAt: '', updatedAt: '', createdBy: null, updatedBy: null,
      visibility: 'personal' as const, owner: null, kind: 'pointer',
      file: { repo: 'acme/web', branch: null, path: '.termag/full-stack/environment.json' },
    };
    const OPTIONS = {
      enabled: true, default: 'large', defaultSize: 'large',
      sizes: [
        { size: 'small', vcpus: 2, memoryGiB: 8, instanceType: 'm8g.large' },
        { size: 'large', vcpus: 4, memoryGiB: 32, instanceType: 'r8g.xlarge' },
      ],
      disk: { minGiB: 50, maxGiB: 300, defaultGiB: 120, diskGiB: 120 },
    };
    // An earlier New session visit read an empty list into this tab: the cache is no proof the draft's environment is gone.
    mocks.environments.mockResolvedValue([]);
    await render();
    await flush();
    // Its environment, size and disk, with a remembered repository the first frame would fall through to.
    mocks.environments.mockResolvedValue([ENV]);
    mocks.sizes.mockResolvedValue(OPTIONS);
    localStorage.setItem('termag-chat-last-start', JSON.stringify({ pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: null, model: 'sonnet' }));
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, environment: 'full-stack',
      size: { for: 'environment:full-stack', value: 'small' }, disk: { for: 'environment:full-stack', value: '200' },
    }));
    await remount();
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(document.querySelector('.chat-launch-new-size .box-size-select-button')).not.toBeNull());
    const shown = document.querySelector('.chat-launch-new-size .box-size-select-button')!.textContent?.replace(/\s+/g, ' ').trim();
    expect(shown).toBe('Small · 2 vCPU, 8 GB RAM');
    expect((document.querySelector('.chat-launch-new-disk input') as HTMLInputElement).value).toBe('200');
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY)!);
    expect(saved.environment).toBe('full-stack');
    expect(saved.size).toMatchObject({ for: 'environment:full-stack', value: 'small' });
    expect(saved.disk).toMatchObject({ for: 'environment:full-stack', value: '200' });
  });

  it("falls back to the repository for size and disk once the loaded list no longer has the draft's environment", async () => {
    const OPTIONS = {
      enabled: true, default: 'large', defaultSize: 'large',
      sizes: [
        { size: 'small', vcpus: 2, memoryGiB: 8, instanceType: 'm8g.large' },
        { size: 'large', vcpus: 4, memoryGiB: 32, instanceType: 'r8g.xlarge' },
      ],
      disk: { minGiB: 50, maxGiB: 300, defaultGiB: 120, diskGiB: 120 },
    };
    mocks.sizes.mockReset();
    mocks.sizes.mockImplementation(async (_repo?: string | null, environment?: string | null) => {
      if (environment) throw new Error('no such environment'); // what the deleted environment's name answers
      return OPTIONS;
    });
    localStorage.setItem('termag-chat-last-start', JSON.stringify({ pick: { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' }, space: null, model: 'sonnet' }));
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, environment: 'gone-env', size: { for: 'environment:gone-env', value: 'small' },
    }));
    // The last environment was deleted: the list loads, and it is empty.
    mocks.environments.mockResolvedValue([]);
    await render();
    await flush();
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    // The empty list is read, not "still loading": the box is sized by the remembered repository, whose controls show.
    await vi.waitFor(() => expect(document.querySelector('.chat-launch-new-size .box-size-select-button')).not.toBeNull());
    expect(mocks.sizes).toHaveBeenLastCalledWith(expect.stringContaining('acme/web'));
    mocks.sizes.mockReset();
    mocks.sizes.mockResolvedValue({ enabled: false, default: null, sizes: [] });
  });

  it('does not bring a restored schedule back after the visit turned it off, on a same-page New automation', async () => {
    mocks.flags['automations-enabled'] = true;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, scheduled: true,
      schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 1, cron: '' }, timezone: 'UTC' },
    }));
    await render();
    await flush();
    expect(scheduleTrigger()?.textContent).toBe('Every day at 07:30');
    // Turned off on the page: that is the visit's choice, and what the draft keeps.
    await pickSchedule('No schedule');
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
    // New automation from the sidebar is this page with ?schedule=1: the URL chooses this visit, but it is no pick, so
    // the visit's own off stays stored instead of the old schedule coming back.
    mocks.search = 'schedule=1';
    await render();
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
  });

  it('saves a schedule the visit turned off and back on, though it matches New automation\'s ?schedule=1', async () => {
    mocks.flags['automations-enabled'] = true;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, scheduled: true,
      schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 1, cron: '' }, timezone: 'UTC' },
    }));
    mocks.search = 'schedule=1';
    await render();
    await flush();
    expect(scheduleTrigger()?.textContent).toBe('Every day at 07:30');
    await pickSchedule('No schedule');
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
    // Back on: an explicit pick of this visit, saved even though it matches the URL's default, so a later plain
    // New session restores the daily schedule.
    await pickSchedule('On a schedule');
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBe(true);
    mocks.search = '';
    await remount();
    expect(scheduleTrigger()?.textContent).toBe('Every day at 07:30');
  });

  it('does not revive an off draft when a no-op click lands on the URL-selected On card', async () => {
    mocks.flags['automations-enabled'] = true;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, scheduled: true,
      schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 1, cron: '' }, timezone: 'UTC' },
    }));
    await render();
    await flush();
    expect(scheduleTrigger()?.textContent).toBe('Every day at 07:30');
    // This visit turns the restored schedule off.
    await pickSchedule('No schedule');
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
    // New automation (?schedule=1) now shows On as the URL's untouched default, the visit's off still stored.
    mocks.search = 'schedule=1';
    await render();
    await flush();
    expect(scheduleTrigger()?.textContent).toBe('Every day at 07:30');
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
    // Clicking the card already showing is no pick of the visit: the stored off stays off.
    await pickSchedule('On a schedule');
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
    // So a later plain New session still opens on No schedule.
    mocks.search = '';
    await render();
    await flush();
    expect(scheduleTrigger()?.textContent).toBe('No schedule');
  });

  it('treats editing the schedule fields as a pick of the On mode, so an off draft is saved as scheduled', async () => {
    mocks.flags['automations-enabled'] = true;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      v: 1, scheduled: true,
      schedule: { schedule: { preset: 'daily', time: '07:30', weekday: 1, cron: '' }, timezone: 'UTC' },
    }));
    await render();
    await flush();
    // This visit turns the restored schedule off.
    await pickSchedule('No schedule');
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
    // New automation (?schedule=1) shows On as the URL's untouched default, the visit's off still stored.
    mocks.search = 'schedule=1';
    await render();
    await flush();
    expect(scheduleTrigger()?.textContent).toBe('Every day at 07:30');
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBeNull();
    // The fields show only while On, so editing one is a pick of On: the visit chose this schedule. The chat's fields
    // are LaunchPad's (#2273): Runs is a Select, its options in a popover.
    await act(async () => { scheduleTrigger()!.click(); });
    await pickPreset('Every hour');
    await act(async () => { [...scheduleDialog()!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Done')!.click(); });
    await flush();
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY)!);
    expect(saved.scheduled).toBe(true);
    expect(saved.schedule.schedule.preset).toBe('hourly');
    // A later plain New session (a fresh mount) opens on the edited schedule.
    mocks.search = '';
    await remount();
    expect(scheduleTrigger()?.textContent).toBe('Every hour');
  });

  it('keeps a same-mount New session press from dropping the schedule mode it just saved', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.search = 'schedule=1';
    await render();
    await flush();
    expect(scheduleTrigger()!.textContent).not.toContain('No schedule');
    // Edit the schedule's fields while On: a pick of this visit, saved as scheduled.
    await act(async () => { scheduleTrigger()!.click(); });
    await pickPreset('Every hour');
    await act(async () => { [...scheduleDialog()!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Done')!.click(); });
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).scheduled).toBe(true);
    // New session in the sidebar drops ?schedule= on the same mounted launcher: the absent parameter is not Off, so the
    // saved mode and fields stay.
    mocks.search = '';
    await render();
    await flush();
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY)!);
    expect(saved.scheduled).toBe(true);
    expect(scheduleTrigger()!.textContent).toBe('Every hour');
    // A reload restores the scheduled draft, not a one-off session.
    await remount();
    expect(scheduleTrigger()!.textContent).toBe('Every hour');
  });
});

describe('NewChat box size (box-default-size)', () => {
  const OPTIONS = {
    enabled: true, default: 'large', defaultSize: 'large',
    sizes: [
      { size: 'small', vcpus: 2, memoryGiB: 8, instanceType: 'm8g.large' },
      { size: 'medium', vcpus: 4, memoryGiB: 16, instanceType: 'm8g.xlarge' },
      { size: 'large', vcpus: 4, memoryGiB: 32, instanceType: 'r8g.xlarge' },
    ],
  };

  async function typePrompt() {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the login');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  /** Picks `repo` in the repository picker, opening it from whatever it shows now. */
  async function chooseRepo(repo: string, current = 'Choose a repository') {
    await act(async () => { buttonByText(current).click(); });
    await flush();
    await act(async () => { buttonByText(repo).click(); });
    await flush();
  }
  async function send() {
    const button = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); });
    await flush();
  }
  async function startOnNewBox() {
    await typePrompt();
    await chooseRepo('acme/web');
    await send();
  }
  const sizeTrigger = () => document.querySelector('.chat-launch-new-size .box-size-select-button') as HTMLButtonElement;
  const sizeShown = () => sizeTrigger().textContent?.replace(/\s+/g, ' ').trim();
  async function pickSize(index: number) {
    // React Aria escapes ids with CSS.escape, which jsdom lacks (as RepoPicker.test.tsx).
    const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
    if (!css?.escape) (globalThis as { CSS?: unknown }).CSS = { ...css, escape: (v: string) => v.replace(/[^\w-]/g, c => `\\${c}`) };
    await act(async () => { sizeTrigger().click(); });
    const options = [...document.querySelectorAll('.box-size-select-popover [role="option"]')] as HTMLElement[];
    await act(async () => { options[index].click(); });
    return options.map(o => o.textContent);
  }

  it('offers a size dropdown under the new box\'s name, the owner\'s default (Large) preselected, and launches at the size picked', async () => {
    mocks.sizes.mockResolvedValue(OPTIONS);
    await render();
    await flush();
    await typePrompt();
    await chooseRepo('acme/web');
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(sizeTrigger()).not.toBeNull());
    expect(sizeShown()).toBe('Large · 4 vCPU, 32 GB RAM');
    expect(await pickSize(0)).toEqual(['Small · 2 vCPU, 8 GB RAM', 'Medium · 4 vCPU, 16 GB RAM', 'Large · 4 vCPU, 32 GB RAM']);
    expect(sizeShown()).toBe('Small · 2 vCPU, 8 GB RAM');
    await send();
    expect(mocks.createBox).toHaveBeenCalledWith(expect.any(String), 'ec2', expect.objectContaining({ size: 'small' }));
    mocks.sizes.mockResolvedValue({ enabled: false, default: null, sizes: [] });
  });

  it('calls a new box whose size was changed by its name, marked new, in the strip and in its choice', async () => {
    mocks.sizes.mockResolvedValue(OPTIONS);
    await render();
    await flush();
    await typePrompt();
    await chooseRepo('acme/web');
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(sizeTrigger()).not.toBeNull());
    const choice = () => document.querySelector('.chat-launch-new [role="radio"]')!;
    const trigger = () => document.querySelector('.chat-launch-box-trigger')!;
    // The box-and-"+" mark leads both; it is named for a screen reader only beside the box's own name.
    const mark = (el: Element) => el.querySelector('.chat-launch-new-mark')!;
    // Nothing changed: New box, marked new, with no line of details (they are in its tooltip).
    expect(boxLabel()).toBe('New box');
    expect(choice().querySelector('.chat-launch-box-name')?.textContent).toBe('New box');
    expect(choice().querySelector('small')).toBeNull();
    for (const el of [trigger(), choice()]) expect(mark(el).getAttribute('aria-hidden')).toBe('true');
    await pickSize(0);
    expect(boxLabel()).toBe('web');
    expect(choice().querySelector('.chat-launch-box-name')?.textContent).toBe('web');
    expect(choice().querySelector('small')).toBeNull();
    for (const el of [trigger(), choice()]) expect(mark(el).getAttribute('aria-label')).toBe('New box');
    mocks.sizes.mockResolvedValue({ enabled: false, default: null, sizes: [] });
  });

  it('opens the new box choice\'s tooltip when the choice takes the keyboard focus, which hangs on the ref LaunchChoice forwards', async () => {
    mocks.sizes.mockResolvedValue(OPTIONS);
    await render();
    await flush();
    await typePrompt();
    await chooseRepo('acme/web');
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(sizeTrigger()).not.toBeNull());
    const choice = document.querySelector('.chat-launch-new [role="radio"]') as HTMLButtonElement;
    // Focusable hangs the tooltip on the choice's button by the ref LaunchChoice forwards; if
    // that stopped reaching the button, every other test would stay green and this would not.
    await act(async () => { choice.focus(); });
    await vi.waitFor(() => expect(document.body.textContent).toContain('A new box of its own'));
    mocks.sizes.mockResolvedValue({ enabled: false, default: null, sizes: [] });
  });

  it('drops a size picked for one repository when the repository changes, so the new one\'s environment.json sizes the box (Bugbot, #883)', async () => {
    mocks.sizes.mockResolvedValue(OPTIONS);
    await render();
    await flush();
    await typePrompt();
    await chooseRepo('acme/web');
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(sizeTrigger()).not.toBeNull());
    await pickSize(0);
    expect(sizeShown()).toBe('Small · 2 vCPU, 8 GB RAM');
    await chooseRepo('acme/api', 'acme/web');
    await vi.waitFor(() => expect(mocks.sizes).toHaveBeenLastCalledWith(expect.stringContaining('acme/api')));
    expect(sizeShown()).toBe('Large · 4 vCPU, 32 GB RAM');
    await send();
    expect(mocks.createBox).toHaveBeenCalledWith(expect.any(String), 'ec2', expect.objectContaining({ size: undefined, repo: expect.stringContaining('acme/api') }));
    mocks.sizes.mockResolvedValue({ enabled: false, default: null, sizes: [] });
  });

  it('sends no size when nothing is picked, with the repository, so the server sizes it as the preselection says', async () => {
    mocks.sizes.mockResolvedValue(OPTIONS);
    await render();
    await flush();
    await startOnNewBox();
    expect(mocks.createBox).toHaveBeenCalledWith(expect.any(String), 'ec2', expect.objectContaining({ size: undefined, repo: expect.stringContaining('acme/web') }));
    mocks.sizes.mockResolvedValue({ enabled: false, default: null, sizes: [] });
  });

  it('asks the server again for the repository picked, whose .termag/environment.json sets the preselection', async () => {
    mocks.sizes.mockResolvedValue(OPTIONS);
    await render();
    await flush();
    expect(mocks.sizes).toHaveBeenLastCalledWith(null);
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    await act(async () => { buttonByText('acme/web').click(); });
    await vi.waitFor(() => expect(mocks.sizes).toHaveBeenLastCalledWith(expect.stringContaining('acme/web')));
    mocks.sizes.mockResolvedValue({ enabled: false, default: null, sizes: [] });
  });

  it('shows no picker while sizes are off', async () => {
    await render();
    await flush();
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    expect(document.querySelector('.chat-launch-new')).not.toBeNull();
    expect(document.querySelector('.box-size-select')).toBeNull();
  });
});

describe('NewChat box disk', () => {
  const DISK = { minGiB: 50, maxGiB: 300, defaultGiB: 120, diskGiB: 120 };
  const OFF = { enabled: false, default: null, sizes: [] };
  const diskInput = () => document.querySelector('.chat-launch-new-disk input') as HTMLInputElement | null;
  async function openDrawer() {
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the login');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    await act(async () => { buttonByText('acme/web').click(); });
    await flush();
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    await vi.waitFor(() => expect(diskInput()).not.toBeNull());
  }
  async function typeDisk(value: string) {
    const el = diskInput()!;
    await act(async () => {
      el.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // LaunchPad's NumberField commits on blur.
    await act(async () => { el.blur(); });
  }
  async function send() {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    const button = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); });
    await flush();
  }
  afterEach(() => { mocks.sizes.mockResolvedValue(OFF); mocks.warmPool.mockResolvedValue({ warm: 0, warming: 0, target: 0 }); });

  it('shows the new box\'s disk, 120 GB, with sizes off too, and launches with the disk typed', async () => {
    mocks.sizes.mockResolvedValue({ ...OFF, disk: DISK });
    await render();
    await flush();
    await openDrawer();
    expect(document.querySelector('.box-size-select')).toBeNull();
    expect(diskInput()!.value).toBe('120');
    expect(document.querySelector('.chat-launch-new-disk')!.textContent).toContain('GB, 50–300');
    await typeDisk('200');
    expect(diskInput()!.value).toBe('200');
    await send();
    expect(mocks.createBox).toHaveBeenCalledWith(expect.any(String), 'ec2', expect.objectContaining({ diskGiB: 200 }));
  });

  it('preselects the repository\'s diskGiB and sends nothing for it, so the server decides', async () => {
    mocks.sizes.mockResolvedValue({ ...OFF, disk: { ...DISK, diskGiB: 250 } });
    await render();
    await flush();
    await openDrawer();
    expect(diskInput()!.value).toBe('250');
    await send();
    expect(mocks.createBox).toHaveBeenCalledWith(expect.any(String), 'ec2', expect.objectContaining({ diskGiB: undefined }));
  });

  it('keeps a disk typed out of range inside it', async () => {
    mocks.sizes.mockResolvedValue({ ...OFF, disk: DISK });
    await render();
    await flush();
    await openDrawer();
    await typeDisk('500');
    expect(diskInput()!.value).toBe('300');
  });

  it('says another disk launches a new box while a warm one is ready', async () => {
    mocks.warmPool.mockResolvedValue({ warm: 1, warming: 0, target: 1 });
    mocks.sizes.mockResolvedValue({ ...OFF, disk: DISK });
    await render();
    await flush();
    await openDrawer();
    expect(document.querySelector('.box-disk-input-note')).toBeNull();
    await typeDisk('200');
    expect(document.querySelector('.box-disk-input-note')?.textContent).toBe('A 200 GB disk means launching a new box, a few minutes; the ready ones have 120 GB.');
  });

  it('shows no disk field for an orchestrator from before disks', async () => {
    await render();
    await flush();
    await act(async () => { (document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement).click(); });
    expect(document.querySelector('.chat-launch-new')).not.toBeNull();
    expect(diskInput()).toBeNull();
  });
});

describe('NewChat composer', () => {
  it('starts a managed Self-hosted chat from the model picker', async () => {
    mocks.models.mockResolvedValue({ providers: { 'pi-chat': [{
      id: 'selfhost', label: 'Self-hosted', models: [{ id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' }],
    }] } });
    mocks.list.mockResolvedValue(catalog);
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    await act(async () => { optionByText('GLM 5.3 Flash').click(); });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Summarize the project');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'box-1',
      initialAgent: { enabled: true, provider: 'pi-chat', backend: 'selfhost', model: 'glm-5.3-flash' },
    }));
    expect(await landed()).toEqual(['/p/proj-1', undefined]);
  });

  /** The permission pill's choice: Full access is what a Gateway pick in a chat needs (#2266). */
  async function chooseFullAccess() {
    const pill = document.querySelector('.chat-permission-btn') as HTMLButtonElement;
    if (pill.getAttribute('aria-expanded') !== 'true') await act(async () => { pill.click(); });
    const option = [...document.querySelectorAll('.chat-permission-option')].find(o => o.textContent?.startsWith('Full access')) as HTMLButtonElement;
    await act(async () => { option.click(); });
  }

  it('starts a chat from a chosen repository and Claude model', async () => {
    let resolveList: (value: unknown) => void = () => {};
    mocks.list.mockReturnValue(new Promise(resolve => { resolveList = resolve; }));
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();

    await act(async () => { buttonByText('Choose a repository').click(); });
    expect(document.body.textContent).toContain('Loading repositories…');
    await act(async () => { resolveList(catalog); });
    expect(document.body.textContent).toContain('acme/web');

    await act(async () => { buttonByText('acme/web').click(); });
    expect(buttonByText('acme/web').getAttribute('aria-expanded')).toBe('false');

    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    expect(document.body.textContent).toContain('Opus 5.5');
    await act(async () => { optionByText('Opus 5.5').click(); });

    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the login');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    await act(async () => { send.click(); });
    await flush();

    // The repository rides along for its default size; no size picked.
    expect(mocks.createBox).toHaveBeenCalledWith('web', 'ec2', { size: undefined, repo: 'https://github.com/acme/web.git' });
    expect(mocks.createProject).toHaveBeenCalledWith({
      name: 'web',
      instanceId: 'box-1',
      initialAgent: { enabled: true, provider: 'claude-chat' },
      replaySessionId: null,
      repoUrl: 'https://github.com/acme/web.git',
      defaultBranch: 'main',
      claudeModel: 'opus',
      chatTrusted: false,
      chatSpace: null,
    });
    expect(await landed()).toEqual(['/p/proj-1', undefined]);
    expect(document.querySelector('.chat-new-space')).not.toBeNull();
    // No space: no tab is opened ahead of the route.
    expect(mocks.openTab).not.toHaveBeenCalled();
  });

  // : leaving New session while the box provisions kept the first message from ever going in. It's
  // handed to the orchestrator right after the create, asking to wait for the chat, and the page never waits on it.
  it('hands the first message to the orchestrator at once, once, and it goes even when the page is gone before the answer', async () => {
    mocks.list.mockResolvedValue(catalog);
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web', status: 'provisioning' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    type Answer = { queued: boolean; held: boolean; position: number };
    let answer: (v: Answer) => void = () => {};
    mocks.sendChat.mockReset().mockImplementation(() => new Promise<Answer>(r => { answer = r; }));
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the flaky test');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    // Sent while the box is still provisioning, with a send id and asking to wait; the session opened without waiting on it.
    expect(mocks.sendChat).toHaveBeenCalledTimes(1);
    const [pid, ws, text, images, , , sendId, opts] = mocks.sendChat.mock.calls[0] as unknown[];
    expect([pid, ws, text, images, opts]).toEqual(['proj-1', 'main', 'fix the flaky test', [], { holdUntilReady: true }]);
    expect(sendId).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(await landed()).toEqual(['/p/proj-1', undefined]);
    // Until it's answered it stays in this browser's queue (the session's view shows it queued).
    expect(readQueued(localStorage, 'proj-1')).toBe('fix the flaky test');
    // The person goes elsewhere before the answer comes: the page is gone, and the send still lands, once.
    act(() => root.unmount());
    await act(async () => { answer({ queued: true, held: true, position: 1 }); });
    await flush();
    expect(readQueued(localStorage, 'proj-1')).toBeNull();
    expect(mocks.sendChat).toHaveBeenCalledTimes(1);
    // For afterEach's unmount.
    root = createRoot(container);
  });

  it('offers no multi-select while multi-repo-projects-enabled is off', async () => {
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    expect(document.body.textContent).toContain('acme/web');
    expect(document.querySelector('[role="listbox"]')!.hasAttribute('aria-multiselectable')).toBe(false);
    expect(document.querySelector('[data-lp-indicator="checkbox"]')).toBeNull();
  });

  it('starts a multi-repo project from two ticked repositories with multi-repo-projects-enabled', async () => {
    mocks.flags['multi-repo-projects-enabled'] = true;
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    await act(async () => { repoRow('acme/web').click(); });
    await act(async () => { repoRow('acme/api').click(); });
    // A row click keeps the menu open; the pill names both.
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    expect(repoRow('acme/web').getAttribute('aria-selected')).toBe('true');
    expect(repoRow('acme/api').getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('.chat-compose-repo-name')?.textContent).toBe('web + api');

    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'wire the api into the web app');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();

    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      name: 'web',
      instanceId: 'box-1',
      repos: [
        { url: 'https://github.com/acme/web.git', defaultBranch: 'main' },
        { url: 'https://github.com/acme/api.git', defaultBranch: 'trunk' },
      ],
    }));
    expect(mocks.createProject.mock.calls[0][0]).not.toHaveProperty('repoUrl');
  });

  it('sizes a new box for a multi-repo project by every ticked repository, not the first alone (Bugbot, #883)', async () => {
    mocks.flags['multi-repo-projects-enabled'] = true;
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    await act(async () => { repoRow('acme/web').click(); });
    await act(async () => { repoRow('acme/api').click(); });
    const both = ['https://github.com/acme/web.git', 'https://github.com/acme/api.git'];
    // The picker's preselection asks for both: the server takes the largest of their environment.json sizes.
    await vi.waitFor(() => expect(mocks.sizes).toHaveBeenLastCalledWith(both));
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'wire the api into the web app');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createBox).toHaveBeenCalledWith(expect.any(String), 'ec2', expect.objectContaining({ repo: both }));
  });

  it('keeps Full access remembered for one repository to that one, not to every repository ticked with it', async () => {
    mocks.flags['multi-repo-projects-enabled'] = true;
    localStorage.setItem('termag-chat-permissions', JSON.stringify({ 'acme/web': 'full' }));
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    await act(async () => { repoRow('acme/web').click(); });
    await act(async () => { repoRow('acme/api').click(); });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'wire them');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ chatTrusted: false, repos: expect.any(Array) }));
    expect(JSON.parse(localStorage.getItem('termag-chat-permissions')!)).toEqual({ 'acme/web': 'full' });
  });

  it('starts an ordinary project from one chosen repository with multi-repo-projects-enabled, after an outside click closes the menu', async () => {
    mocks.flags['multi-repo-projects-enabled'] = true;
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    await act(async () => { repoRow('acme/api').click(); });
    await act(async () => { repoRow('acme/web').click(); });
    await act(async () => { repoRow('acme/api').click(); });
    expect(document.querySelector('.chat-compose-repo-name')?.textContent).toBe('acme/web');
    await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the login');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      name: 'web',
      repoUrl: 'https://github.com/acme/web.git',
      defaultBranch: 'main',
    }));
    expect(mocks.createProject.mock.calls[0][0]).not.toHaveProperty('repos');
  });

  it('opens with the cursor in the message', async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(document.querySelector('textarea.chat-compose-input'));
  });

  it('offers an effort beside the model, and hands it to the new session\'s first message', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });

    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    const range = document.querySelector('.chat-effort input[type="range"]') as HTMLInputElement;
    expect(range).not.toBeNull();
    await act(async () => { optionByText('Opus 5.5').click(); });
    await act(async () => { buttonByText('Opus 5.5').click(); });
    const slider = document.querySelector('.chat-effort input[type="range"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '3');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(buttonByText('Opus 5.5 · Extra high')).toBeTruthy();
    // Picked, not started yet: the next New session opens on them already.
    expect(JSON.parse(localStorage.getItem('termag-chat-last-pick') ?? '{}')).toEqual({ model: 'opus', effort: 'xhigh' });

    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'think hard');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(localStorage.getItem('termag.chatEffort.proj-1|main')).toBe('xhigh');
    expect(JSON.parse(localStorage.getItem('termag-chat-last-start') ?? '{}').effort).toBe('xhigh');
  });

  it('opens on the model and effort last picked, even when no session started with them', async () => {
    localStorage.setItem('termag-chat-last-start', JSON.stringify({ pick: null, space: null, model: 'haiku', effort: 'low' }));
    localStorage.setItem('termag-chat-last-pick', JSON.stringify({ model: 'sonnet', effort: 'max' }));
    await render();
    expect(buttonByText('Sonnet 5.5 · Max')).toBeTruthy();
  });

  it('falls back to the last start\'s model and effort when nothing was picked since', async () => {
    localStorage.setItem('termag-chat-last-start', JSON.stringify({ pick: null, space: null, model: 'haiku', effort: 'low' }));
    await render();
    expect(buttonByText('Haiku 4.5 · Low')).toBeTruthy();
  });

  it('falls back from a remembered Vercel model that became unavailable', async () => {
    localStorage.setItem('termag-chat-last-pick', JSON.stringify({ model: 'vercel:example/blocked' }));
    mocks.models.mockResolvedValue({ providers: { 'codex-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', defaultModel: 'example/ready', models: [
        { id: 'example/blocked', label: 'Blocked Model', vercel: { unavailableReason: 'no-zdr' } },
        { id: 'example/ready', label: 'Ready Model' },
      ],
    }] } });
    await render();
    expect(buttonByText('Sonnet 5.5')).toBeTruthy();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    expect(document.querySelector('.chat-model-results')?.textContent).toContain('Ready Model');
  });

  it('offers no Vercel model for a schedule when the viewer has not saved a gateway key', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.credentials.mockResolvedValue({ github: { boxGate: 'clear' }, vercel: { available: true, key: null } });
    mocks.models.mockResolvedValue({ providers: { 'claude-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }],
    }] } });
    await render();
    await pickSchedule();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    expect(document.querySelector('[role="option"][data-key="vercel:meta/muse-ember"]')).toBeNull();
    expect(document.querySelector('.chat-model-results')?.textContent).not.toContain('Muse Ember');
  });

  it('offers no Vercel model when the gateway flag is only on for a box', async () => {
    // The credentials answer states the person's own access: available comes from the user context only.
    mocks.credentials.mockResolvedValue({
      github: { boxGate: 'clear' },
      vercel: { available: false, key: { hint: '••••abcd', updatedAt: '2026-11-01T00:00:00.000Z' } },
    });
    mocks.models.mockResolvedValue({ providers: { 'claude-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }],
    }] } });
    await render();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    expect(document.querySelector('[role="option"][data-key="codex:meta/muse-ember"]')).toBeNull();
  });

  it('keeps a remembered Vercel pick and Send while the viewer eligibility answer is pending', async () => {
    // The credentials answer decides what the picker offers, not whether Send may go: a new chat waits
    // on no box catalog, so a remembered Vercel pick must not flash to Sonnet or hold Send meanwhile.
    localStorage.setItem('termag-chat-last-pick', JSON.stringify({ model: 'vercel:meta/muse-ember' }));
    mocks.credentials.mockReturnValue(new Promise(() => {}));
    mocks.models.mockResolvedValue({ providers: { 'codex-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }],
    }] } });
    await render();
    expect(buttonByText('Muse Ember')).toBeTruthy();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    // A Gateway pick in a chat is Codex on Vercel: Full access is required (#2266).
    await chooseFullAccess();
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'hello');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    expect(document.querySelector('#chat-new-why')?.textContent ?? '').not.toContain('Checking Vercel models');
  });

  it('keeps the model search open when clicking inside the portalled sort menu', async () => {
    mocks.models.mockResolvedValue({ providers: { 'codex-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }],
    }] } });
    await render();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    const search = document.querySelector<HTMLInputElement>('.chat-model-search input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Muse');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector<HTMLButtonElement>('.vercel-model-sort-button')!.click();
    });
    const popover = document.querySelector('.vercel-model-sort-popover')!;
    expect(popover.closest('form')).toBeNull();
    await act(async () => { popover.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
    expect(document.querySelector('.chat-model-search input')).toBe(search);
    expect(search.value).toBe('Muse');
  });

  it('hides Send while the message is empty, and shows no "say what Claude should do" hint', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });

    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });

    expect(document.querySelector('button[type="submit"]')).toBeNull();
    expect(document.body.textContent).not.toMatch(/say what claude should do/i);

    const input = document.querySelector('textarea')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush();
    expect(mocks.createProject).not.toHaveBeenCalled();

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(send).not.toBeNull();
    expect(send.disabled).toBe(false);
  });

  it('keeps a chosen box that drops out of the list, and never launches a new box for it', async () => {
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '' });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await openBoxDialog();
    const dev = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('dev')) as HTMLButtonElement;
    await act(async () => { dev.click(); });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });

    // The box list reloads without it (a backend restart, say); typing renders again.
    feed.list = [];
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(boxLabel()).toBe('dev');
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).toContain("dev isn't available right now");
    await act(async () => { (document.querySelector('form') as HTMLFormElement).requestSubmit(); });
    expect(mocks.createBox).not.toHaveBeenCalled();
    expect(mocks.createProject).not.toHaveBeenCalled();

    // It comes back: Send goes to it.
    feed.list = [{ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '' }];
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the build now');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createBox).not.toHaveBeenCalled();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1' }));
  });

  it('comes back from a failed start with the box and session name it was sent with', async () => {
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '' });
    mocks.createProject.mockRejectedValueOnce({ response: { status: 409, data: { error: 'Project name already exists' } } });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await openBoxDialog();
    const dev = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('dev')) as HTMLButtonElement;
    await act(async () => { dev.click(); });
    const field = [...document.querySelectorAll('.chat-launch-dialog label')].find(l => l.textContent?.startsWith('Session name'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'login-fix');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('fix the build');
    await backToNew();
    expect(boxLabel()).toBe('dev');
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('fix the build');
    mocks.createProject.mockResolvedValueOnce({ id: 'proj-1' });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'login-fix', instanceId: 'b1' }));
    expect(mocks.createBox).not.toHaveBeenCalled();
  });

  it('says a session from an earlier Send is still starting, with the way to it, after Back out of its page', async () => {
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '' });
    mocks.createProject.mockImplementation(() => new Promise(() => {}));
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await openBoxDialog();
    const dev = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('dev')) as HTMLButtonElement;
    await act(async () => { dev.click(); });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('fix the build');
    const href = mocks.navigate.mock.calls.map(c => c[0]).find(h => typeof h === 'string' && h.startsWith('/starting/')) as string;
    // The browser's Back: New session again, the start still going.
    mocks.navigate.mockClear();
    act(() => { root.unmount(); });
    root = createRoot(container);
    await render();
    await flush();
    const note = [...document.querySelectorAll('.chat-compose-status')].find(n => n.textContent?.includes('still starting'));
    expect(note?.textContent).toBe('web is still starting. Open it');
    await act(async () => { (note!.querySelector('a, [role="link"], span[data-rac]') as HTMLElement ?? note!.lastElementChild as HTMLElement).click(); });
    expect(mocks.navigate).toHaveBeenCalledWith(href);
  });

  it("retries from the starting page on the box this start launched, never a second one", async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject
      .mockRejectedValueOnce({ response: { status: 503, data: { error: "The box's agent isn't connected yet" } } })
      .mockResolvedValueOnce({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await typeAndSendAll('fix the build');
    const failed = await started();
    expect(failed).toMatchObject({ state: 'failed', retry: true });
    // Its failure carries the box, for Back to New session too.
    expect(failed?.state === 'failed' && failed.launched?.id).toBe('box-1');
    expect(retrySessionStart(failed!.id)).toBe(true);
    expect(await landed()).toEqual(['/p/proj-1', undefined]);
    expect(mocks.createBox).toHaveBeenCalledTimes(1);
    expect(mocks.createProject).toHaveBeenLastCalledWith(expect.objectContaining({ instanceId: 'box-1' }));
  });

  it("goes back to New session, never retrying, when the create got no answer: it may have made the session", async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockRejectedValueOnce(new Error('Network Error'));
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await typeAndSendAll('fix the build');
    const failed = await started();
    expect(failed).toMatchObject({ state: 'failed', retry: false, back: true });
    expect(failed?.state === 'failed' && failed.error).toContain("couldn't tell whether it started");
    expect(retrySessionStart(failed!.id)).toBe(false);
    await backToNew();
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('fix the build');
  });

  it('keeps the session name editable after a launched box\'s start was refused, and retries on that box', async () => {
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '' });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject
      .mockRejectedValueOnce({ response: { status: 409, data: { error: 'Project name already exists' } } })
      .mockResolvedValueOnce({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    await backToNew();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Project name already exists');
    // The box it launched is New box's, picked.
    expect(boxLabel()).toBe('New box');

    // The drawer still opens; the box is fixed, the session name is not.
    const trigger = document.querySelector('.chat-launch-box-trigger') as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    await openBoxDialog();
    for (const card of document.querySelectorAll('.chat-launch-box')) expect((card as HTMLButtonElement).disabled).toBe(true);
    const field = [...document.querySelectorAll('.chat-launch-dialog label')].find(l => l.textContent?.startsWith('Session name'))!.querySelector('input')!;
    expect(field.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'web-2');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createBox).toHaveBeenCalledTimes(1);
    expect(mocks.createProject).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'web-2', instanceId: 'box-1' }));
  });

  it('starts on one of your boxes from the drawer instead of launching a new one', async () => {
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '', projects: [{ id: 'p0', name: 'other' }] });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });

    expect(boxLabel()).toBe('New box');
    await openBoxDialog();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Where this session runs');
    // New box's name field sits inside the New box choice while it is picked.
    expect(document.querySelector('.chat-launch-new input[aria-label="Box name"]')).not.toBeNull();
    const dev = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('dev')) as HTMLButtonElement;
    expect(dev.textContent).toContain('Running · 1 session');
    await act(async () => { dev.click(); });
    expect(dev.getAttribute('aria-checked')).toBe('true');
    expect(boxLabel()).toBe('dev');
    // A box name only means something for a new box.
    expect(document.querySelector('input[aria-label="Box name"]')).toBeNull();

    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createBox).not.toHaveBeenCalled();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1', repoUrl: 'https://github.com/acme/web.git' }));
  });

  it('wakes an asleep box when it is picked, and waits for it to be up', async () => {
    boxes.push({ id: 'b2', name: 'big', kind: 'ec2', ec2InstanceId: 'i-big', status: 'hibernated', createdAt: '' });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await openBoxDialog();
    const big = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('big')) as HTMLButtonElement;
    expect(big.textContent).toContain('Hibernated · wakes when you pick it');
    await act(async () => { big.click(); });
    await flush();
    expect(mocks.startBox).toHaveBeenCalledWith('b2');
    // Marked starting at once, so the feed keeps polling it even if the reload fails.
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'b2', status: 'starting' }));
    expect(mocks.reloadBoxes).toHaveBeenCalled();

    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).toContain('Waiting for big to wake up');
  });

  it('says a refused wake did not happen, and tries again when the box is picked again', async () => {
    boxes.push({ id: 'b2', name: 'big', kind: 'ec2', ec2InstanceId: 'i-big', status: 'stopped', createdAt: '' });
    mocks.startBox.mockRejectedValueOnce({ response: { data: { error: 'The box is still stopping' } } });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await openBoxDialog();
    const big = () => [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('big')) as HTMLButtonElement;
    await act(async () => { big().click(); });
    await flush();
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).toContain("big didn't wake up: pick it again to retry, or pick another box");
    expect(document.body.textContent).not.toContain('Waiting for big to wake up');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('The box is still stopping');

    await act(async () => { big().click(); });
    await flush();
    expect(mocks.startBox).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('Waiting for big to wake up');
  });

  it('never wakes, or offers, an asleep box the start route cannot take', async () => {
    boxes.push({ id: 'b3', name: 'ext', kind: 'external', status: 'stopped', createdAt: '' });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await openBoxDialog();
    expect([...document.querySelectorAll('.chat-launch-box-name')].map(b => b.textContent)).toEqual(['New box']);
    expect(mocks.startBox).not.toHaveBeenCalled();
  });

  it('picks a space from a dialog in the drawer, like the box', async () => {
    mocks.listSpaces.mockResolvedValue({
      spaces: [{ id: '1', name: 'notes', description: null, createdAt: '', usedBytes: 0, quotaBytes: 1, role: 'owner', readOnly: false }],
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await flush();

    // The space lives in the drawer under the composer, beside the box.
    expect(document.querySelector('.chat-launch-ask .chat-new-space')).toBeNull();
    expect(document.querySelector('.chat-launch-strip .chat-new-space')).not.toBeNull();
    const space = buttonByText('No space');
    expect(space.className).toContain('chat-launch-trigger');
    expect(space.getAttribute('aria-haspopup')).toBe('dialog');
    expect(document.querySelector('select')).toBeNull();
    expect(document.body.textContent).not.toContain('shared file store');
    expect(buttonByText('Sonnet 5.5')).toBeTruthy();

    await act(async () => { buttonByText('Choose a repository').click(); });
    expect(buttonByText('Choose a repository').getAttribute('aria-expanded')).toBe('true');
    await act(async () => { space.click(); });
    expect(buttonByText('Choose a repository').getAttribute('aria-expanded')).toBe('false');
    expect(document.body.textContent).toContain("This session's box");
    const notes = [...document.querySelectorAll('.chat-space-dialog [role="radio"]')].find(o => o.textContent === 'notes') as HTMLButtonElement;
    await act(async () => { notes.click(); });
    expect(buttonByText('notes').getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.chat-space-dialog')).toBeNull();

    await act(async () => { buttonByText('notes').click(); });
    expect(document.querySelector('[aria-label="Spaces"]')).not.toBeNull();
    await act(async () => { (document.querySelector('.chat-space-dialog .chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    expect(document.querySelector('[aria-label="Spaces"]')).toBeNull();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    expect(document.body.textContent).toContain('Sonnet 5.5');

    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    // A repository outside the company orgs starts Read only, on the permission pill.
    expect(document.querySelector('.chat-permission-btn')?.getAttribute('aria-label')).toBe('Permissions: Read only');
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the login');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();

    expect(mocks.addSpaceBox).toHaveBeenCalledWith('notes', 'box-1');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      repoUrl: 'https://github.com/acme/web.git',
      claudeModel: 'sonnet',
      chatTrusted: false,
      // The chat belongs to the space it started in, for good: its group, chip and memory (plan-outbox #38).
      chatSpace: 'notes',
    }));
    expect(mocks.openTab).toHaveBeenCalledWith({ kind: 'chat', projectId: 'proj-1', workstream: 'main' }, null);
  });

  it('sends the default Sonnet model and a pasted URL when the list has failed', async () => {
    mocks.list.mockRejectedValue(new Error('down'));
    mocks.createBox.mockResolvedValue({ claimed: true, instance: { id: 'box-2', name: 'other' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-2' });
    await render();
    await act(async () => { await Promise.resolve(); });

    await act(async () => { buttonByText('Choose a repository').click(); });
    expect(document.body.textContent).toContain('Could not load repositories');
    const url = document.querySelector('input[aria-label="Repository URL"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(url, 'https://github.com/acme/other');
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'look at the readme');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();

    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      repoUrl: 'https://github.com/acme/other',
      defaultBranch: null,
      claudeModel: 'sonnet',
      chatTrusted: false,
      initialAgent: { enabled: true, provider: 'claude-chat' },
    }));
  });

  it('shows an empty repository list and a failed start', async () => {
    mocks.list.mockResolvedValue({ status: 'ok', groups: [] });
    mocks.createBox.mockRejectedValue({ response: { data: { error: 'No box AMI found' } } });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    expect(document.body.textContent).toContain('No repositories on this account');

    const url = document.querySelector('input[aria-label="Repository URL"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(url, 'git@github.com:acme/web.git');
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    await backToNew();
    expect(document.body.textContent).toContain('No box AMI found');
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('does not start a chat when Enter is pressed in the repository search or URL', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'fix the login');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { buttonByText('acme/web').click(); });

    const search = document.querySelector('input[aria-label="Search repositories"]') as HTMLInputElement;
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => { search.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(true);

    const url = document.querySelector('input[aria-label="Repository URL"]') as HTMLInputElement;
    const urlEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => { url.dispatchEvent(urlEnter); });
    expect(urlEnter.defaultPrevented).toBe(true);
    expect(mocks.createBox).not.toHaveBeenCalled();
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it.each([
    ['Haiku 4.5', 'haiku', { claudeModel: 'haiku' }],
    ['Muse Ember', 'codex:meta/muse-ember', { backend: 'vercel', model: 'meta/muse-ember' }],
  ])('keeps %s selected when the chat becomes a scheduled automation', async (label, model, expectedModel) => {
    mocks.flags['automations-enabled'] = true;
    // The shared chat menu reads codex-chat's Gateway catalog; a scheduled read is box-scoped and uses claude-chat's.
    mocks.models.mockResolvedValue({ providers: {
      'codex-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }] }],
      'claude-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }] }],
    } });
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    const option = document.querySelector<HTMLElement>(`[role="option"][data-key="${model}"]`);
    expect(option).not.toBeNull();
    await act(async () => { option!.click(); });
    await pickSchedule();
    expect(buttonByText(label)).toBeTruthy();
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'triage the inbox');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    const send = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    await act(async () => { send.click(); });
    await flush();
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({
      repoUrl: 'https://github.com/acme/web.git',
      ...expectedModel,
      prompt: 'triage the inbox',
    }));
    expect(mocks.navigate).toHaveBeenCalledWith('/labs/automations/auto-1');
  });

  it('offers Claude Code Gateway models for a new-box Read only automation with Codex off', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.search = 'schedule=1';
    mocks.models.mockResolvedValue({ providers: { 'claude-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }],
    }] } });
    await render();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    const muse = document.querySelector<HTMLElement>('[role="option"][data-key="vercel:meta/muse-ember"]');
    expect(muse).not.toBeNull();
    await act(async () => { muse!.click(); });
    expect(buttonByText('Muse Ember')).toBeTruthy();
    expect(document.querySelector('#chat-new-why')?.textContent).not.toContain('Codex needs Full access');
  });

  it('uses the selected box’s Vercel catalog for an automation and holds an unavailable pick', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.search = 'schedule=1';
    boxes.push(
      { id: 'b1', name: 'eligible', kind: 'ec2', status: 'ready', createdAt: '' },
      { id: 'b2', name: 'other', kind: 'ec2', status: 'ready', createdAt: '' },
    );
    mocks.models.mockImplementation(async (box?: string) => ({ providers: box === 'b1' ? { 'claude-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'meta/muse-ember', label: 'Muse Ember' }],
    }] } : {} }));
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
    });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    async function pickBox(name: string) {
      await openBoxDialog();
      const choice = [...document.querySelectorAll<HTMLButtonElement>('.chat-launch-box')].find(b => b.textContent?.startsWith(name));
      expect(choice).toBeDefined();
      await act(async () => { choice!.click(); });
    }
    await pickBox('eligible');
    expect(mocks.models).toHaveBeenCalledWith('b1');
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    const muse = document.querySelector<HTMLElement>('[role="option"][data-key="vercel:meta/muse-ember"]');
    expect(muse).not.toBeNull();
    await act(async () => { muse!.click(); });
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'triage the inbox');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await pickBox('other');
    expect(mocks.models).toHaveBeenCalledWith('b2');
    const send = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(send().disabled).toBe(true);
    expect(document.querySelector('#chat-new-why')?.textContent).toContain('does not offer the selected Vercel model');
    await pickBox('eligible');
    expect(send().disabled).toBe(false);
    await act(async () => { send().click(); });
    await flush();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'b1', backend: 'vercel', model: 'meta/muse-ember',
    }));
  });

  it('starts on On a schedule with ?schedule=1, and follows the URL when it changes on the mounted page', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
    });
    mocks.search = 'schedule=1';
    await render();
    expect(scheduleTrigger()!.textContent).not.toContain('No schedule');
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement | null)?.textContent ?? '').not.toBe('Send');
    // New session from the sidebar: the same route, without the query.
    mocks.search = '';
    await render();
    expect(scheduleTrigger()!.textContent).toContain('No schedule');
    mocks.search = 'schedule=1';
    await render();
    expect(scheduleTrigger()!.textContent).not.toContain('No schedule');
  });

  // waking the box is the Box section, on by default for a new automation, and says what it costs.
  it('with automations-rework-enabled, a new automation wakes its box by default, said in its Box section', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.flags['automations-rework-enabled'] = true;
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: 60,
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    mocks.search = 'schedule=1';
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { scheduleTrigger()!.click(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    const dialog = scheduleDialog()!;
    const box = dialog.querySelector('.af-box')!;
    expect(box.textContent).toContain('Wake the box for each run');
    expect(box.querySelector('[role="switch"], input[type="checkbox"]')).not.toBeNull();
    expect(box.textContent).toContain('come to about 1 h a day on this schedule, and the box can stay up a while after each. The box costs money while it runs.');
    // Out of Run settings, and out of the schedule's preview line.
    expect(dialog.textContent).not.toContain('Start the box for a run');
    expect(dialog.textContent).not.toContain('would keep the box up');
    await act(async () => { [...dialog.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Done')!.click(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'triage the inbox');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'triage the inbox', wakeBox: true }));
  });

  it('without automations-rework-enabled, a new automation does not wake its box, set in Run settings as before', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.search = 'schedule=1';
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { scheduleTrigger()!.click(); });
    expect(scheduleDialog()!.querySelector('.af-box')).toBeNull();
    // Off by default, as before (Devin, #2312): its checkbox in Run settings, unticked.
    await act(async () => { [...scheduleDialog()!.querySelectorAll('button')].find(b => /Run settings/.test(b.textContent ?? ''))!.click(); });
    const wake = [...scheduleDialog()!.querySelectorAll('label')].find(l => l.textContent?.includes('Start the box for a run'));
    expect(wake).toBeDefined();
    expect(wake!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
  });

  it('opens a new automation on its simple-UI page with simple-ui-automations-enabled', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.flags['simple-ui-automations-enabled'] = true;
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    mocks.search = 'schedule=1';
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'triage the inbox');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'triage the inbox' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/automations/auto-1');
  });

  it('makes the space picked the automation\'s with simple-ui-automations-enabled, so it is listed there', async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.flags['simple-ui-automations-enabled'] = true;
    mocks.listSpaces.mockResolvedValue({
      spaces: [{ id: '1', name: 'notes', description: null, createdAt: '', usedBytes: 0, quotaBytes: 1, role: 'owner', readOnly: false }],
    });
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    // A space's head menu: New automation.
    mocks.search = 'schedule=1&space=notes';
    await render();
    await flush();
    expect(buttonByText('notes')).toBeTruthy();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const message = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message, 'triage the inbox');
      message.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'triage the inbox', spaceName: 'notes' }));
  });
});

describe('New chat defaults', () => {
  async function typeAndSend(text: string) {
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
  }

  it('a session started in No space is recorded as No space for good, and opens no tab ahead of the route (plan-outbox #38)', async () => {
    mocks.listSpaces.mockResolvedValue({
      spaces: [{ id: '1', name: 'notes', description: null, createdAt: '', usedBytes: 0, quotaBytes: 1, role: 'owner', readOnly: false }],
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await flush();
    expect(buttonByText('No space')).toBeTruthy();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ chatSpace: null }));
    expect(mocks.openTab).not.toHaveBeenCalled();
  });

  it('remembers a picked repository and space before the session starts', async () => {
    mocks.listSpaces.mockResolvedValue({
      spaces: [{ id: '1', name: 'notes', description: null, createdAt: '', usedBytes: 0, quotaBytes: 1, role: 'owner', readOnly: false }],
    });
    await render();
    await flush();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/api').click(); });
    await act(async () => { buttonByText('No space').click(); });
    const notes = [...document.querySelectorAll('.chat-space-dialog [role="radio"]')].find(o => o.textContent === 'notes') as HTMLButtonElement;
    await act(async () => { notes.click(); });
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('termag-chat-last-start')!)).toMatchObject({
      pick: { kind: 'listed', fullName: 'acme/api', defaultBranch: 'trunk' }, space: 'notes',
    });
  });

  it('remembers a pasted URL only once it reads as a repository', async () => {
    await render();
    await flush();
    await act(async () => { buttonByText('Choose a repository').click(); });
    const url = document.querySelector('input[aria-label="Repository URL"]') as HTMLInputElement;
    const type = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(url, text);
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await type('https://github.com/acme');
    expect(localStorage.getItem('termag-chat-last-start')).toBeNull();
    await type('https://github.com/acme/other');
    expect(JSON.parse(localStorage.getItem('termag-chat-last-start')!)).toMatchObject({
      pick: { kind: 'pasted', url: 'https://github.com/acme/other' },
    });
  });

  it('opens on the repository, space and model the last session started with', async () => {
    mocks.listSpaces.mockResolvedValue({
      spaces: [{ id: '1', name: 'notes', description: null, createdAt: '', usedBytes: 0, quotaBytes: 1, role: 'owner', readOnly: false }],
    });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'api' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await flush();

    expect(buttonByText('Choose a repository')).toBeTruthy();
    expect(buttonByText('No space')).toBeTruthy();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/api').click(); });
    await act(async () => { buttonByText('No space').click(); });
    const notes = [...document.querySelectorAll('.chat-space-dialog [role="radio"]')].find(o => o.textContent === 'notes') as HTMLButtonElement;
    await act(async () => { notes.click(); });
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    await act(async () => { optionByText('Opus 5.5').click(); });
    await typeAndSend('fix the login');
    expect(mocks.createProject).toHaveBeenCalledTimes(1);

    act(() => { root.unmount(); });
    root = createRoot(container);
    mocks.createProject.mockClear();
    mocks.addSpaceBox.mockClear();
    await render();
    await flush();

    expect(buttonByText('acme/api')).toBeTruthy();
    // The drawer's strip shows the box and the remembered space.
    expect(boxLabel()).toBe('New box');
    expect(buttonByText('notes')).toBeTruthy();
    expect(buttonByText('Opus 5.5')).toBeTruthy();
    await typeAndSend('add a test');
    expect(mocks.addSpaceBox).toHaveBeenCalledWith('notes', 'box-1');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      repoUrl: 'https://github.com/acme/api.git',
      defaultBranch: 'trunk',
      claudeModel: 'opus',
    }));
  });

  it('keeps the picked repository through a start that failed, as it was picked', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockRejectedValue({ response: { data: { error: 'nope' } } });
    await render();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await typeAndSend('fix the login');
    await backToNew();
    expect(document.body.textContent).toContain('nope');

    act(() => { root.unmount(); });
    root = createRoot(container);
    await render();
    expect(buttonByText('acme/web')).toBeTruthy();
  });

  it('opens on a remembered pasted URL with the URL field filled in', async () => {
    localStorage.setItem('termag-chat-last-start', JSON.stringify({ pick: { kind: 'pasted', url: 'https://github.com/acme/other' }, space: null }));
    await render();
    await act(async () => { buttonByText(document.querySelector('.chat-compose-repo-name')!.textContent!.trim()).click(); });
    expect((document.querySelector('input[aria-label="Repository URL"]') as HTMLInputElement).value).toBe('https://github.com/acme/other');
  });
});

describe('New chat trust default', () => {
  const orgCatalog = {
    status: 'ok',
    groups: [
      {
        owner: 'acme', kind: 'user', status: 'ok',
        repos: [{ fullName: 'acme/web', defaultBranch: 'main' }],
      },
      {
        owner: 'example-org', kind: 'org', status: 'ok',
        repos: [{ fullName: 'example-org/webapp', defaultBranch: 'main' }],
      },
      {
        owner: 'example-team', kind: 'org', status: 'ok',
        repos: [{ fullName: 'example-team/termag', defaultBranch: 'main' }],
      },
    ],
  };

  /** The permission pill's choice: 'read' (Read only) or 'full' (Full access). */
  function permission(): string | null {
    return document.querySelector('.chat-permission-btn')?.getAttribute('data-choice') ?? null;
  }

  async function choosePermission(label: 'Read only' | 'Full access') {
    const pill = document.querySelector('.chat-permission-btn') as HTMLButtonElement;
    if (pill.getAttribute('aria-expanded') !== 'true') await act(async () => { pill.click(); });
    const option = [...document.querySelectorAll('.chat-permission-option')].find(o => o.textContent?.startsWith(label)) as HTMLButtonElement;
    await act(async () => { option.click(); });
  }

  async function typeMessage(text: string) {
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function openRepoMenu() {
    const trigger = document.querySelector('button.chat-compose-repo-btn') as HTMLButtonElement;
    if (trigger.getAttribute('aria-expanded') !== 'true') {
      await act(async () => { trigger.click(); });
    }
  }

  async function pasteUrl(url: string) {
    await openRepoMenu();
    const field = document.querySelector('input[aria-label="Repository URL"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, url);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  beforeEach(() => {
    mocks.list.mockResolvedValue(orgCatalog);
  });

  it('creates a listed company-org repository trusted', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'webapp' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });

    await openRepoMenu();
    await act(async () => { buttonByText('example-org/webapp').click(); });
    // A company-org repository starts on Full access, and there is no trust checkbox any more.
    expect(permission()).toBe('full');
    expect(document.querySelector('label.chat-new-trust')).toBeNull();

    await typeMessage('fix the flag');
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      repoUrl: 'https://github.com/example-org/webapp.git',
      chatTrusted: true,
    }));
  });

  it('keeps a company-org repository read-only for that session when Read only is picked', async () => {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'webapp' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await act(async () => { await Promise.resolve(); });

    await openRepoMenu();
    await act(async () => { buttonByText('example-org/webapp').click(); });
    await choosePermission('Read only');
    expect(permission()).toBe('read');

    await typeMessage('just read it');
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      repoUrl: 'https://github.com/example-org/webapp.git',
      chatTrusted: false,
    }));
  });

  it('offers a single Vercel catalog in New Chat and starts on Codex with Full access', async () => {
    const model = { id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro', imageInput: false };
    const catalog = [{ id: 'vercel', label: 'Vercel AI Gateway', models: [model] }];
    mocks.models.mockResolvedValue({ providers: { 'codex-chat': catalog, 'claude-chat': catalog } });
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'webapp' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await openRepoMenu();
    await act(async () => { buttonByText('example-org/webapp').click(); });
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    const choice = document.querySelector<HTMLElement>('[data-key="codex:deepseek/deepseek-v4-pro"]')!;
    expect(choice.textContent).toContain('DeepSeek V4 Pro');
    expect(document.querySelectorAll('.vercel-model-option')).toHaveLength(1);
    await act(async () => { choice.click(); });
    await typeMessage('Read the README');

    const send = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await choosePermission('Read only');
    expect(send.disabled).toBe(true);
    await choosePermission('Full access');
    expect(send.disabled).toBe(false);
    await act(async () => { send.click(); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      chatTrusted: true,
      initialAgent: { enabled: true, provider: 'codex-chat', model: 'deepseek/deepseek-v4-pro' },
    }));
    expect(mocks.sendChat).toHaveBeenCalled();
  });

  it('starts a pasted company-org URL on Full access and every other repository on Read only', async () => {
    await render();
    await act(async () => { await Promise.resolve(); });

    await pasteUrl('https://github.com/example-org/webapp');
    expect(permission()).toBe('full');
    await pasteUrl('git@github.com:example-team/termag.git');
    expect(permission()).toBe('full');
    await pasteUrl('https://github.com/acme/other');
    expect(permission()).toBe('read');

    await openRepoMenu();
    await act(async () => { buttonByText('acme/web').click(); });
    expect(permission()).toBe('read');
    await openRepoMenu();
    await act(async () => { buttonByText('example-team/termag').click(); });
    expect(permission()).toBe('full');
  });

  it('names the permission choice on the pill beside its icon, Read only and Full access alike', async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    const pill = () => document.querySelector('.chat-permission-btn') as HTMLButtonElement;
    await pasteUrl('https://github.com/example-org/webapp');
    expect(pill().textContent).toBe('Full access');
    await pasteUrl('https://github.com/acme/other');
    expect(pill().textContent).toBe('Read only');
    expect(pill().querySelector('svg')).not.toBeNull();
    expect(pill().getAttribute('aria-label')).toBe('Permissions: Read only');
    await act(async () => { pill().click(); });
    const options = [...document.querySelectorAll('.chat-permission-option')].map(o => o.textContent);
    expect(options[0]).toMatch(/^Read only/);
    expect(options[1]).toMatch(/^Full access/);
  });

  it('keeps each repository on its own choice when the repository changes', async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('example-org/webapp').click(); });
    await choosePermission('Read only');
    expect(permission()).toBe('read');

    await act(async () => { buttonByText('example-org/webapp').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    expect(permission()).toBe('read');
    await choosePermission('Full access');
    expect(permission()).toBe('full');

    await act(async () => { buttonByText('acme/web').click(); });
    await act(async () => { buttonByText('example-org/webapp').click(); });
    // webapp was set to Read only above, and opens on it again.
    expect(permission()).toBe('read');
  });

  it('opens on the permission last picked for a repository, and only for that repository', async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    await openRepoMenu();
    await act(async () => { buttonByText('acme/web').click(); });
    expect(permission()).toBe('read');
    await choosePermission('Full access');

    act(() => { root.unmount(); });
    root = createRoot(container);
    await render();
    await act(async () => { await Promise.resolve(); });
    await openRepoMenu();
    await act(async () => { buttonByText('acme/web').click(); });
    expect(permission()).toBe('full');
    // Another repository keeps its own default: Full access did not become global.
    await openRepoMenu();
    await act(async () => { buttonByText('example-org/webapp').click(); });
    expect(permission()).toBe('full');
    await choosePermission('Read only');
    await openRepoMenu();
    await act(async () => { buttonByText('acme/web').click(); });
    expect(permission()).toBe('full');
  });

  describe('Act as an orchestrator', () => {
    function toggle(): HTMLButtonElement | null {
      return document.querySelector('button.chat-orchestrator-btn');
    }

    async function send(text: string) {
      await typeMessage(text);
      await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
      await flush();
    }

    beforeEach(() => {
      localStorage.clear();
      mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'webapp' } });
      mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    });

    it('sits in the bar beside the permissions, off, and changes nothing when left so', async () => {
      await render();
      await openRepoMenu();
      await act(async () => { buttonByText('example-org/webapp').click(); });
      const t = toggle()!;
      expect(t.closest('.chat-compose-pills')).not.toBeNull();
      // With the permissions, apart from the model: a narrow bar gives the two a row of their own (chat.css).
      const extras = t.closest('.chat-compose-extras')!;
      expect(extras.querySelector('.chat-permission-btn')).not.toBeNull();
      expect(extras.querySelector('.chat-compose-model-btn:not(.chat-permission-btn, .chat-orchestrator-btn)')).toBeNull();
      expect(document.querySelector('.chat-new-orchestrator')).toBeNull();
      expect(t.getAttribute('role')).toBe('switch');
      expect(t.getAttribute('aria-checked')).toBe('false');
      expect(t.textContent).toBe('Orchestrator');
      expect(t.querySelector('.chat-switch')).not.toBeNull();

      await send('fix the flag');
      expect(mocks.createProject.mock.calls[0][0]).not.toHaveProperty('chatOrchestrator');
      expect(localStorage.getItem('termag-chat-queued:proj-1')).toBe('fix the flag');
    });

    it('is off on a chosen box with termag setup off, and never asks for an orchestrator chat there', async () => {
      boxes.push({ id: 'b9', name: 'bare', kind: 'ec2', status: 'ready', createdAt: '', setupEnabled: false });
      await render();
      await openRepoMenu();
      await act(async () => { buttonByText('example-org/webapp').click(); });
      expect(toggle()!.getAttribute('aria-disabled')).toBeNull();
      await openBoxDialog();
      const bare = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('bare')) as HTMLButtonElement;
      await act(async () => { bare.click(); });
      await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
      expect(toggle()!.getAttribute('aria-disabled')).toBe('true');
      await act(async () => { toggle()!.click(); });
      expect(toggle()!.getAttribute('aria-checked')).toBe('false');
      // Nothing in the UI says "minimal": setup on or off is the CLI's, the API's and environment.json's.
      expect(document.body.textContent?.toLowerCase()).not.toContain('minimal');
      await send('fix the flag');
      expect(mocks.createProject.mock.calls[0][0]).not.toHaveProperty('chatOrchestrator');
    });

    it('asks for an orchestrator chat when switched on, and leaves the first message as typed', async () => {
      await render();
      await openRepoMenu();
      await act(async () => { buttonByText('example-org/webapp').click(); });
      await act(async () => { toggle()!.click(); });
      expect(toggle()!.getAttribute('aria-checked')).toBe('true');

      await send('ship the release');
      expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ chatTrusted: true, chatOrchestrator: true }));
      expect(localStorage.getItem('termag-chat-queued:proj-1')).toBe('ship the release');
    });

    it("keeps the orchestrator switch on when switching to a GPT model", async () => {
      mocks.models.mockResolvedValue({ providers: { 'codex-chat': [{ id: null, label: 'Default', models: [{ id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] }] }] } });
      await render();
      await openRepoMenu();
      await act(async () => { buttonByText('example-org/webapp').click(); });
      await act(async () => { toggle()!.click(); });
      expect(toggle()!.getAttribute('aria-checked')).toBe('true');
      await act(async () => { buttonByText('Sonnet 5.5').click(); });
      await act(async () => { optionByText('GPT-5.5').click(); });
      expect(toggle()!.getAttribute('aria-checked')).toBe('true');
      // Codex takes images (chat-codex-images-v1): a GPT pick still offers attaching, images only.
      expect(document.querySelector('button[aria-label="Attach files"]')).not.toBeNull();
      await send('ship it');
      const body = mocks.createProject.mock.calls[0][0] as Record<string, unknown>;
      expect(body.chatOrchestrator).toBe(true);
      expect(body.initialAgent).toMatchObject({ provider: 'codex-chat', model: 'gpt-5.5' });
    });

    it('turns off, says why, and grants nothing while the session is Read only', async () => {
      await render();
      await openRepoMenu();
      await act(async () => { buttonByText('example-org/webapp').click(); });
      await act(async () => { toggle()!.click(); });
      await choosePermission('Read only');
      expect(toggle()!.getAttribute('aria-disabled')).toBe('true');
      expect(toggle()!.getAttribute('aria-checked')).toBe('false');
      expect(toggle()!.textContent).toBe('Orchestrator');
      // The reason is in its instant tooltip, on a mouse hover (jsdom has no PointerEvent).
      const hover = new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body });
      Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
      await act(async () => { toggle()!.dispatchEvent(hover); });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Needs Full access');
      await act(async () => { toggle()!.click(); });
      expect(toggle()!.getAttribute('aria-checked')).toBe('false');
      expect(permission()).toBe('read');

      await send('just read it');
      expect(mocks.createProject.mock.calls[0][0]).not.toHaveProperty('chatOrchestrator');
    });

    it('is not offered for a scheduled automation', async () => {
      mocks.flags['automations-enabled'] = true;
      await render();
      await openRepoMenu();
      await act(async () => { buttonByText('example-org/webapp').click(); });
      expect(toggle()).not.toBeNull();
      await pickSchedule();
      expect(toggle()).toBeNull();
    });
  });
});

describe('New chat schedule', () => {
  const preview = {
    normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-27T09:00:00.000Z'],
    minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
  };

  async function chooseRepo(fullName: string) {
    await act(async () => { (document.querySelector('button.chat-compose-repo-btn') as HTMLButtonElement).click(); });
    await act(async () => { buttonByText(fullName).click(); });
  }

  async function typeMessage(text: string) {
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  /** Past the schedule check's 300 ms wait. */
  async function settle() {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
  }

  async function send() {
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
  }

  beforeEach(() => {
    mocks.flags['automations-enabled'] = true;
    mocks.previewSchedule.mockResolvedValue(preview);
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    mocks.list.mockResolvedValue({
      status: 'ok',
      groups: [
        { owner: 'acme', kind: 'user', status: 'ok', repos: [{ fullName: 'acme/web', defaultBranch: 'main' }] },
        { owner: 'example-org', kind: 'org', status: 'ok', repos: [{ fullName: 'example-org/webapp', defaultBranch: 'main' }] },
      ],
    });
  });

  it('is a trigger in the drawer beside the box and the space, and only with automations-enabled', async () => {
    await render();
    const trigger = scheduleTrigger()!;
    expect(trigger.closest('.chat-launch-strip')).not.toBeNull();
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.textContent).toBe('No schedule');
    // The old checkbox under the launcher is gone.
    expect(document.querySelector('input[type="checkbox"]')).toBeNull();

    act(() => { root.unmount(); });
    root = createRoot(container);
    mocks.flags['automations-enabled'] = false;
    await render();
    expect(scheduleTrigger()).toBeNull();
  });

  it('opens the fields inside On a schedule, without the prompt or a permissions select, and names the schedule after Done', async () => {
    await render();
    await chooseRepo('acme/web');
    await pickSchedule('On a schedule', false);
    const dialog = scheduleDialog()!;
    expect(dialog.getAttribute('role')).toBe('dialog');
    const preset = [...dialog.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]')]
      .find(button => button.textContent === 'Weekdays at…');
    expect(preset).toBeDefined();
    expect(dialog.textContent).toContain('Runs on');
    expect(dialog.querySelector('#nc-af-prompt')).toBeNull();
    expect(dialog.querySelector('#nc-af-tier')).toBeNull();
    // Read only on the pill: the read tier's line, and no PR on a change.
    expect(dialog.textContent).toContain('Read-only: Claude can read the repository');
    expect(dialog.textContent).not.toContain('open a draft PR');

    await act(async () => { preset!.click(); });
    await act(async () => { optionByText('Every hour').click(); });
    await act(async () => { buttonByText('Done').click(); });
    expect(scheduleDialog()).toBeNull();
    expect(scheduleTrigger()!.textContent).toBe('Every hour');
    expect(document.querySelector('textarea')!.getAttribute('placeholder')).toContain('What each run should do');
  });

  it('goes back to one session on No schedule, which closes the dialog', async () => {
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await render();
    await chooseRepo('acme/web');
    await pickSchedule();
    expect(scheduleTrigger()!.textContent).toBe('Weekdays at 09:00');
    await pickSchedule('No schedule');
    expect(scheduleDialog()).toBeNull();
    expect(scheduleTrigger()!.textContent).toBe('No schedule');

    await typeMessage('fix the build');
    await send();
    expect(mocks.createAutomation).not.toHaveBeenCalled();
    expect(mocks.createProject).toHaveBeenCalled();
  });

  it('keeps checking the schedule once Done has closed the dialog', async () => {
    await render();
    await chooseRepo('acme/web');
    // Done before the check has had its 300 ms.
    await pickSchedule();
    expect(mocks.previewSchedule).not.toHaveBeenCalled();
    await typeMessage('triage the inbox');
    await settle();
    expect(mocks.previewSchedule).toHaveBeenCalledWith(expect.objectContaining({ schedule: '0 9 * * 1-5' }));
    const submit = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    await send();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ schedule: '0 9 * * 1-5', prompt: 'triage the inbox' }));
  });

  it('holds Send and marks the trigger when the server refuses the schedule', async () => {
    mocks.previewSchedule.mockResolvedValue({ ...preview, minGapMinutes: 5, tooFrequent: 15 });
    await render();
    await chooseRepo('acme/web');
    await pickSchedule();
    await typeMessage('triage the inbox');
    await settle();
    expect(scheduleTrigger()!.getAttribute('aria-invalid')).toBe('true');
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('#chat-new-why')?.textContent).toBe('Pick a schedule the runs can keep, and say what each run should do');
  });

  it('takes its tier from the permission pill', async () => {
    await render();
    await chooseRepo('example-org/webapp');
    await pickSchedule('On a schedule', false);
    // Full access on the pill: the full tier's warning and PR on a change.
    expect(scheduleDialog()!.textContent).toContain('The agent uses automatic tool review');
    expect(scheduleDialog()!.textContent).toContain('open a draft PR');
    await act(async () => { buttonByText('Done').click(); });
    await typeMessage('triage the inbox');
    await settle();
    await send();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ tier: 'full' }));
  });

  it('creates a Full automation with its selected Codex model', async () => {
    mocks.models.mockResolvedValue({ providers: { 'codex-chat': [{ id: null, label: 'Default', models: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }] }] } });
    await render();
    await chooseRepo('example-org/webapp');
    await pickSchedule();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    await act(async () => { optionByText('GPT-6.2 Astra').click(); });
    await typeMessage('check the release');
    await settle();
    await send();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ backend: 'codex', model: 'gpt-6.2-astra', tier: 'full' }));
  });

  it('runs read only when the pill says Read only', async () => {
    await render();
    await chooseRepo('acme/web');
    await pickSchedule();
    await typeMessage('triage the inbox');
    await settle();
    await send();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ tier: 'read' }));
  });
});

describe('New chat on a phone', () => {
  function chrome(mode: ChatChrome['mode']): ChatChrome {
    return { mode, historyOpen: false, openHistory: () => { opened += 1; }, closeHistory: () => {} };
  }
  let opened = 0;

  beforeEach(() => { opened = 0; });

  async function show(mode: ChatChrome['mode'], gate: 'clear' | 'blocked' = 'clear') {
    mocks.credentials.mockResolvedValue({ github: { boxGate: gate } });
    await act(async () => { root.render(<ChatChromeProvider value={chrome(mode)}><NewChat /></ChatChromeProvider>); });
    await act(async () => { await Promise.resolve(); });
  }

  it('opens the conversation list without changing the composer', async () => {
    await show('drawer');
    const chats = buttonByText('Sessions');
    expect(chats.getAttribute('aria-controls')).toBe('chat-conversations');
    expect(chats.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { chats.click(); });
    expect(opened).toBe(1);
    expect(document.querySelector('textarea.chat-compose-input')).not.toBeNull();
    expect(buttonByText('Choose a repository')).toBeTruthy();
  });

  it('opens the list from the GitHub gate as well', async () => {
    await show('drawer', 'blocked');
    expect(document.body.textContent).toContain('Connect GitHub first');
    expect(document.body.textContent).toContain('Every session runs on its own box');
    await act(async () => { buttonByText('Sessions').click(); });
    expect(opened).toBe(1);
  });

  it('leaves the docked composer without a Sessions button', async () => {
    await show('docked');
    expect([...document.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Sessions')).toBe(false);
    expect(document.querySelector('.chat-compose-box')).not.toBeNull();
    expect(document.querySelector('textarea.chat-compose-input')).not.toBeNull();
  });
});

describe('NewChat from an environment', () => {
  const FULL_STACK = {
    id: 'e1', name: 'full-stack', createdAt: '', updatedAt: '', createdBy: null, updatedBy: null, visibility: 'personal' as const, owner: null,
    kind: 'pointer', file: { repo: 'acme/web', branch: null, path: '.termag/full-stack/environment.json' },
  };

  async function typeAndSend() {
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'full-stack' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'wire it up');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const button = document.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); });
    await flush();
  }

  it("opens on ?environment=, names the session after it, and makes the box and project from it, not from the picker", async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    expect(document.querySelector('.chat-launch-environment')?.textContent).toBe('full-stack');
    expect(document.querySelector('.chat-env-trigger')?.textContent).toContain('full-stack');
    expect(mocks.resolved).toHaveBeenCalledWith('e1');
    await typeAndSend();
    expect(mocks.createBox).toHaveBeenCalledWith(expect.stringMatching(/^full-stack/), 'ec2', expect.objectContaining({ environment: 'full-stack', repo: null }));
    const body = mocks.createProject.mock.calls[0][0];
    expect(body).toMatchObject({ name: expect.stringMatching(/^full-stack/), environment: 'full-stack' });
    expect(body).not.toHaveProperty('repoUrl');
    expect(body).not.toHaveProperty('repos');
  });

  it('offers no environment with environment-selection-enabled off: no picker, and ?environment= names none', async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.flags['environment-selection-enabled'] = false;
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    expect(document.querySelector('.chat-launch-environment')).toBeNull();
    expect(document.querySelector('.chat-env-trigger')).toBeNull();
    expect(mocks.environments).not.toHaveBeenCalled();
    expect(mocks.resolved).not.toHaveBeenCalled();
  });

  it('offers no picker with environment-selection-enabled off even with no environment, where it is otherwise shown for New environment', async () => {
    mocks.flags['environment-selection-enabled'] = false;
    await render();
    await flush();
    expect(document.querySelector('.chat-env-trigger')).toBeNull();
  });

  it('offers the picker with environment-selection-enabled on', async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.flags['environment-selection-enabled'] = true;
    await render();
    await flush();
    expect(document.querySelector('.chat-env-trigger')).not.toBeNull();
  });

  it('follows ?environment= when it changes on the mounted page: a later New session has none', async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    expect(document.querySelector('.chat-launch-environment')?.textContent).toBe('full-stack');
    // New session from the sidebar: the same route, without the query.
    mocks.search = '';
    await render();
    await flush();
    expect(document.querySelector('.chat-launch-environment')).toBeNull();
    expect(document.querySelector('.chat-env-trigger')?.textContent).not.toContain('full-stack');
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    expect(document.querySelector('.chat-launch-environment')?.textContent).toBe('full-stack');
  });

  it('grants Full access for the repositories it showed, naming them in the create so the server can hold it to them', async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    const pill = document.querySelector('.chat-permission-btn') as HTMLButtonElement;
    await act(async () => { pill.click(); });
    const full = [...document.querySelectorAll('.chat-permission-option')].find(o => o.textContent?.startsWith('Full access')) as HTMLButtonElement;
    await act(async () => { full.click(); });
    await typeAndSend();
    expect(mocks.createProject.mock.calls[0][0]).toMatchObject({ environment: 'full-stack', chatTrusted: true, environmentRepos: [{ repo: 'acme/web' }, { repo: 'acme/api' }] });
  });

  it("starts a company repository on its default branch on Read only too, and a remembered Full access pick doesn't carry in", async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.resolved.mockResolvedValue({ repos: [{ repo: 'example-org/webapp' }], size: null, warnings: [] });
    // Picked for the repository on its own, earlier: that choice is for the repository picker, not for what an environment names.
    writePermissionPick(localStorage, 'https://github.com/example-org/webapp', 'full');
    expect(readPermissionPick(localStorage, 'https://github.com/example-org/webapp')).toBe('full');
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    expect(document.querySelector('.chat-permission-btn')?.getAttribute('data-choice')).toBe('read');
    await typeAndSend();
    // Read only still names the checkouts: an ask of the project runs them without asking, whenever it comes.
    expect(mocks.createProject.mock.calls[0][0]).toMatchObject({ environment: 'full-stack', chatTrusted: false, environmentRepos: [{ repo: 'example-org/webapp' }] });
  });

  it("starts a company repository on another branch on Read only, names the branch in the menu, and grants Full access for that branch", async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.resolved.mockResolvedValue({ repos: [{ repo: 'example-org/webapp', branch: 'someones-branch' }], size: null, warnings: [] });
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    // example-org/ on its default branch starts on Full access; a branch a shared environment names does not.
    expect(document.querySelector('.chat-permission-btn')?.getAttribute('data-choice')).toBe('read');
    const pill = document.querySelector('.chat-permission-btn') as HTMLButtonElement;
    await act(async () => { pill.click(); });
    expect(document.querySelector('.chat-permission-menu')?.textContent).toContain('example-org/webapp at someones-branch');
    const full = [...document.querySelectorAll('.chat-permission-option')].find(o => o.textContent?.startsWith('Full access')) as HTMLButtonElement;
    await act(async () => { full.click(); });
    await typeAndSend();
    expect(mocks.createProject.mock.calls[0][0]).toMatchObject({ chatTrusted: true, environmentRepos: [{ repo: 'example-org/webapp', branch: 'someones-branch' }] });
  });

  it("says so and reads the repositories again when the create finds they changed since Full access was given", async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    const pill = document.querySelector('.chat-permission-btn') as HTMLButtonElement;
    await act(async () => { pill.click(); });
    const full = [...document.querySelectorAll('.chat-permission-option')].find(o => o.textContent?.startsWith('Full access')) as HTMLButtonElement;
    await act(async () => { full.click(); });
    const reads = mocks.resolved.mock.calls.length;
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'full-stack' } });
    mocks.createProject.mockRejectedValueOnce({ response: { status: 409, data: { error: "full-stack's repositories changed since you looked; read them again before giving Full access", code: 'environment_repos_changed' } } });
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'wire it up');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    await backToNew();
    expect(document.body.textContent).toContain('changed since you looked');
    // Back on the environment it was sent from, which New session picks from ?environment=.
    expect(document.querySelector('.chat-launch-ask')?.textContent).toContain('full-stack');
    // Read again: by the failure, and by New session opening again with the message.
    expect(mocks.resolved.mock.calls.length).toBeGreaterThan(reads);
  });

  it("lists the checkouts it will clone under the heading before Send, Read only included", async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.resolved.mockResolvedValue({ repos: [{ repo: 'acme/web' }, { repo: 'acme/api', branch: 'next', path: 'backend' }], size: null, warnings: [] });
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    expect(document.querySelector('.chat-permission-btn')?.getAttribute('data-choice')).toBe('read');
    expect(document.querySelector('.chat-launch-checkouts')?.textContent).toBe('Clones acme/web, acme/api at next in backend');
  });

  it('asks the server for the size an environment\'s box gets, by its name', async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.search = 'environment=full-stack';
    mocks.sizes.mockClear();
    await render();
    await flush();
    await vi.waitFor(() => expect(mocks.sizes).toHaveBeenLastCalledWith(null, 'full-stack'));
  });

  it("holds Send, saying why, when the environment resolves to no repository", async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    mocks.resolved.mockResolvedValueOnce({ repos: [], size: null, warnings: ["full-stack's file names gitlab/x, which is not a GitHub repository"] });
    mocks.search = 'environment=full-stack';
    await render();
    await flush();
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hi');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('.chat-compose-why')?.textContent).toContain('not a GitHub repository');
  });

  it("renders an environment's page's New session with the environment, and the space slot, on its first frame (no pop-in)", async () => {
    // Neither list has answered yet.
    mocks.environments.mockReturnValue(new Promise(() => {}));
    mocks.listSpaces.mockReturnValue(new Promise(() => {}));
    mocks.resolved.mockReturnValueOnce(new Promise(() => {}));
    mocks.search = 'environment=full-stack';
    mocks.locationState = { environment: FULL_STACK };
    await act(async () => { root.render(<NewChat />); });
    expect(document.querySelector('.chat-launch-environment')?.textContent).toBe('full-stack');
    expect(document.querySelector('.chat-env-trigger')?.textContent).toContain('full-stack');
    expect(document.querySelector('.chat-launch-ask')?.textContent).toContain('What are we doing in');
    // The permission pill holds its place, disabled, while the environment's repositories are read.
    expect((document.querySelector('button.chat-permission-btn') as HTMLButtonElement | null)?.disabled).toBe(true);
    expect(document.querySelector('button.chat-permission-btn')?.getAttribute('data-choice')).toBe('read');
    // The space's trigger holds its place, disabled, until the spaces load.
    const space = document.querySelector('button.chat-space-trigger') as HTMLButtonElement | null;
    expect(space).not.toBeNull();
    expect(space!.disabled).toBe(true);
  });

  it("renders a renamed environment on its first frame, though this tab read the list under its old name", async () => {
    mocks.environments.mockResolvedValue([FULL_STACK]);
    await render();
    await flush();
    act(() => root.unmount());
    root = createRoot(container);
    // Renamed on its page; the list hasn't been read again yet.
    const renamed = { ...FULL_STACK, name: 'whole-stack' };
    mocks.environments.mockReturnValue(new Promise(() => {}));
    mocks.resolved.mockReturnValueOnce(new Promise(() => {}));
    mocks.search = 'environment=whole-stack';
    mocks.locationState = { environment: renamed };
    await act(async () => { root.render(<NewChat />); });
    expect(document.querySelector('.chat-launch-environment')?.textContent).toBe('whole-stack');
  });

  it('offers the environment picker while there are none, on No environment, and leaves the repository picker as it was', async () => {
    await render();
    await flush();
    // Its dialog's New environment is how one gets made from here.
    expect(document.querySelector('.chat-env-trigger')?.textContent).toBe('No environment');
    expect(document.querySelector('.chat-launch-environment')).toBeNull();
    expect(document.querySelector('.chat-launch-ask')?.textContent).not.toContain('What are we doing in');
  });
});
describe('New session as a worktree of a project already on the box', () => {
  const webapp = {
    id: 'p-gon', name: 'webapp', archived: false, instanceId: 'b1', kind: 'normal', role: 'owner',
    repoUrl: 'https://github.com/example-org/webapp.git', repoDefaultBranch: 'main',
    workstreams: [{ id: 'w-main', name: 'main' }, { id: 'w-fix', name: 'fix-the-flag' }],
    workflows: [{ id: 'wf1', type: 'agent', provider: 'claude-chat', workstreamId: 'w-main' }],
  };

  async function onDevWithWebapp(project: Record<string, unknown> = webapp, repo = 'example-org/webapp') {
    mocks.list.mockResolvedValue({
      status: 'ok',
      groups: [
        { owner: 'acme', kind: 'user', status: 'ok', repos: [{ fullName: 'acme/web', defaultBranch: 'main' }] },
        { owner: 'example-org', kind: 'org', status: 'ok', repos: [{ fullName: 'example-org/webapp', defaultBranch: 'main' }] },
      ],
    });
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '', projects: [{ id: project.id as string, name: project.name as string }] });
    mocks.projects.push(project);
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText(repo).click(); });
  }

  const pill = () => document.querySelector('.chat-permission-btn');
  async function choosePermissionHere(label: 'Read only' | 'Full access') {
    const btn = pill() as HTMLButtonElement;
    if (btn.getAttribute('aria-expanded') !== 'true') await act(async () => { btn.click(); });
    const option = [...document.querySelectorAll('.chat-permission-option')].find(o => o.textContent?.startsWith(label)) as HTMLButtonElement;
    await act(async () => { option.click(); });
  }

  const checkout = () => document.querySelector('.chat-checkout-trigger') as HTMLButtonElement | null;

  beforeEach(() => {
    mocks.flags['chat-worktree-sessions-enabled'] = true;
  });

  async function chooseBox(name: string) {
    await openBoxDialog();
    const box = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith(name)) as HTMLButtonElement;
    await act(async () => { box.click(); });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
  }

  /** Picks the worktree (of `of`, webapp by default) and, if given, where it starts, then Done. */
  async function chooseWorktree(start?: string, of = 'webapp') {
    await act(async () => { checkout()!.click(); });
    const option = [...document.querySelectorAll('.chat-checkout-dialog .chat-launch-box')].find(o => o.textContent?.startsWith(of)) as HTMLButtonElement;
    await act(async () => { option.click(); });
    // The dialog stays open on a worktree, for where it starts.
    expect(document.querySelector('.chat-checkout-dialog')).not.toBeNull();
    if (start) {
      const base = [...document.querySelectorAll('.chat-checkout-base-option')].find(o => o.textContent === start) as HTMLButtonElement;
      await act(async () => { base.click(); });
      expect(base.getAttribute('aria-checked')).toBe('true');
    }
    await act(async () => { (document.querySelector('.chat-checkout-dialog .chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
  }

  it('offers no checkout choice while chat-worktree-sessions-enabled is off, and starts its own clone', async () => {
    mocks.flags['chat-worktree-sessions-enabled'] = false;
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    await onDevWithWebapp();
    await chooseBox('dev');
    expect(checkout()).toBeNull();
    expect(document.querySelector('.chat-permission-btn')?.textContent).not.toBe('As webapp');
    await typeAndSendAll('Fix the flag toggle on Safari please');
    expect(mocks.createWorkstream).not.toHaveBeenCalled();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1', repoUrl: 'https://github.com/example-org/webapp.git' }));
  });

  it('offers no checkout choice on a new box, and its own clone by default on a box with the repository', async () => {
    await onDevWithWebapp();
    expect(checkout()).toBeNull();
    await chooseBox('dev');
    expect(checkout()?.textContent).toBe('Own clone');
    // The heading's repository is the menu's trigger.
    await act(async () => { buttonByText('example-org/webapp').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    expect(checkout()).toBeNull();
  });

  it("starts a worktree from a fresh origin/main by default, queues the first message for its chat, and opens it", async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp();
    await chooseBox('dev');
    await chooseWorktree();
    expect(checkout()?.textContent).toBe('Worktree of webapp');
    // webapp is read-only (no trust tick), so its worktree is Read only, fetched or not, and Read only can't orchestrate.
    expect(pill()?.textContent).toBe('Read only');
    expect(document.querySelector('.chat-orchestrator-btn')?.getAttribute('aria-disabled')).toBe('true');

    await typeAndSendAll('Fix the flag toggle on Safari please');
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-gon', {
      name: 'fix-the-flag-toggle-on', baseRef: 'origin/main', fetch: { remoteBranch: 'main', fullAccess: false }, chatSpace: null, newSession: true, session: { readOnly: false }
    });
    expect(localStorage.getItem('termag-chat-queued:p-gon@fix-the-flag-toggle-on')).toBe('Fix the flag toggle on Safari please');
    // The worktree's own chat sends the first message, on the model and effort picked here (the default effort is no entry).
    expect(localStorage.getItem('termag.chatModel.p-gon|fix-the-flag-toggle-on')).toBe('sonnet');
    expect(localStorage.getItem('termag.chatEffort.p-gon|fix-the-flag-toggle-on')).toBeNull();
    expect(await landed()).toEqual(['/p/p-gon?ws=fix-the-flag-toggle-on', undefined]);
  });

  it('asks, as a fresh clone does, for a trusted project\'s worktree from a fresh fetch, on the choice remembered for the repository', async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp({ ...webapp, chatTrusted: true });
    await chooseBox('dev');
    await chooseWorktree();
    // New code nobody on the box has looked at: the permission pill, on Full access for a company repository.
    expect(pill()?.getAttribute('data-choice')).toBe('full');
    await typeAndSendAll('first try');
    expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', {
      name: 'first-try', baseRef: 'origin/main', fetch: { remoteBranch: 'main', fullAccess: true }, chatSpace: null, newSession: true, session: { readOnly: false }
    });
  });

  it("keeps a trusted project's fetched worktree Read only when that is the pick, and remembers it for the repository", async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp({ ...webapp, chatTrusted: true });
    await chooseBox('dev');
    await chooseWorktree();
    await choosePermissionHere('Read only');
    expect(JSON.parse(localStorage.getItem('termag-chat-permissions') ?? '{}')['example-org/webapp']).toBe('read');
    await typeAndSendAll('just look');
    expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', {
      name: 'just-look', baseRef: 'origin/main', fetch: { remoteBranch: 'main', fullAccess: false }, chatSpace: null, newSession: true, session: { readOnly: true }
    });
  });

  it("names a trusted checkout's permissions, from the checkout, for a worktree off it", async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp({ ...webapp, chatTrusted: true });
    await chooseBox('dev');
    await chooseWorktree("webapp's checkout");
    expect(pill()?.textContent).toBe('Full access · from webapp');
    await typeAndSendAll('off the checkout');
    expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', { name: 'off-the-checkout', chatSpace: null, newSession: true, session: { readOnly: false } });
  });

  describe('a worktree session\'s own permissions', () => {
    const worktreePill = () => document.querySelector('.chat-worktree-btn') as HTMLButtonElement | null;
    const orchestratorSwitch = () => document.querySelector('button.chat-orchestrator-btn') as HTMLButtonElement | null;
    beforeEach(() => {
        mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    });

    it("gives a trusted checkout's worktree off its checkout the picker, its orchestrator and the pill, and keeps Read only on the session", async () => {
      await onDevWithWebapp({ ...webapp, chatTrusted: true });
      await chooseBox('dev');
      await chooseWorktree("webapp's checkout");
      expect(document.querySelector('[data-choice="follows"]')).toBeNull();
      expect(pill()?.textContent).toBe('Full access · from webapp');
      expect(worktreePill()?.textContent).toBe('Worktree of webapp');
      expect(orchestratorSwitch()?.getAttribute('aria-disabled')).toBeNull();
      await choosePermissionHere('Read only');
      expect(pill()?.textContent).toBe('Read only');
      // Read only can't orchestrate.
      expect(orchestratorSwitch()?.getAttribute('aria-disabled')).toBe('true');
      await typeAndSendAll('just look');
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', { name: 'just-look', chatSpace: null, newSession: true, session: { readOnly: true } });
    });

    it("keeps a checkout nobody trusted read only, trusted from the session rather than here, and never trusts it", async () => {
      await onDevWithWebapp();
      await chooseBox('dev');
      await chooseWorktree();
      expect(pill()?.textContent).toBe('Read only');
      await act(async () => { (pill() as HTMLButtonElement).click(); });
      const full = [...document.querySelectorAll('.chat-permission-option')].find(o => o.textContent?.startsWith('Full access')) as HTMLButtonElement;
      expect(full.getAttribute('aria-disabled')).toBe('true');
      // From a fresh fetch (the default) it stays read only for good, and says so rather than promising a lift.
      expect(full.textContent).toContain("Not for freshly fetched code from webapp, which isn't trusted: it stays read only.");
      await act(async () => { full.click(); });
      expect(pill()?.textContent).toBe('Read only');
      // It can't orchestrate read only.
      expect(orchestratorSwitch()?.getAttribute('aria-disabled')).toBe('true');
      await typeAndSendAll('fix it');
      // No ceiling of its own: the checkout holds it read only until it's trusted from the session.
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', {
        name: 'fix-it', baseRef: 'origin/main', fetch: { remoteBranch: 'main', fullAccess: false }, chatSpace: null, newSession: true,
        session: { readOnly: false },
      });
    });

    it('sends the orchestrator only once pressed away from the checkout\'s setting', async () => {
      await onDevWithWebapp({ ...webapp, chatTrusted: true });
      await chooseBox('dev');
      await chooseWorktree();
      await act(async () => { orchestratorSwitch()!.click(); });
      expect(orchestratorSwitch()?.getAttribute('aria-checked')).toBe('true');
      await typeAndSendAll('split it');
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', expect.objectContaining({
        fetch: { remoteBranch: 'main', fullAccess: true }, session: { readOnly: false, orchestrator: true },
      }));
    });

    it("sends the orchestrator off when pressed off against a checkout that has it on (Devin on #1880)", async () => {
      await onDevWithWebapp({ ...webapp, chatTrusted: true, chatOrchestrator: true });
      await chooseBox('dev');
      await chooseWorktree();
      expect(orchestratorSwitch()?.getAttribute('aria-checked')).toBe('true');
      await act(async () => { orchestratorSwitch()!.click(); });
      expect(orchestratorSwitch()?.getAttribute('aria-checked')).toBe('false');
      await typeAndSendAll('do it yourself');
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', expect.objectContaining({
        session: { readOnly: false, orchestrator: false },
      }));
    });

    it('keeps an orchestrator press for a session picked Read only off its checkout, for when it gets full access (review on #1880)', async () => {
      await onDevWithWebapp({ ...webapp, chatTrusted: true });
      await chooseBox('dev');
      await chooseWorktree("webapp's checkout");
      await act(async () => { orchestratorSwitch()!.click(); });
      await choosePermissionHere('Read only');
      // Off while read only, but not dropped.
      expect(orchestratorSwitch()?.getAttribute('aria-disabled')).toBe('true');
      expect(orchestratorSwitch()?.getAttribute('aria-checked')).toBe('false');
      await typeAndSendAll('look first');
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', { name: 'look-first', chatSpace: null, newSession: true, session: { readOnly: true, orchestrator: true } });
    });

    it('sends no orchestrator press for a fresh fetch kept Read only: it is read only for good', async () => {
      await onDevWithWebapp({ ...webapp, chatTrusted: true });
      await chooseBox('dev');
      await chooseWorktree();
      await act(async () => { orchestratorSwitch()!.click(); });
      await choosePermissionHere('Read only');
      await typeAndSendAll('just look');
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', expect.objectContaining({
        fetch: { remoteBranch: 'main', fullAccess: false }, session: { readOnly: true },
      }));
    });

    it("never remembers Full access picked off the checkout for the repository, only Read only (review on #1880)", async () => {
      await onDevWithWebapp({ ...webapp, chatTrusted: true });
      await chooseBox('dev');
      await chooseWorktree("webapp's checkout");
      const remembered = () => JSON.parse(localStorage.getItem('termag-chat-permissions') ?? '{}')['example-org/webapp'];
      await choosePermissionHere('Full access');
      expect(remembered()).toBeUndefined();
      await choosePermissionHere('Read only');
      expect(remembered()).toBe('read');
      await choosePermissionHere('Full access');
      expect(pill()?.textContent).toBe('Full access · from webapp');
      // A pick about code already on the box never becomes the default for fresh fetches and clones.
      expect(remembered()).toBe('read');
      // From a fresh fetch, Full access is a choice about the new code, and is remembered.
      await chooseWorktree('origin/main');
      await choosePermissionHere('Full access');
      expect(remembered()).toBe('full');
    });

    it("doesn't carry a pick made off the checkout into a fresh fetch: the fetch starts as a fresh clone would (review on #1880)", async () => {
      const web = {
        ...webapp, id: 'p-web', name: 'web', chatTrusted: true,
        repoUrl: 'https://github.com/acme/web.git',
      };
      await onDevWithWebapp(web, 'acme/web');
      await chooseBox('dev');
      await chooseWorktree("web's checkout", 'web');
      await choosePermissionHere('Full access');
      expect(pill()?.getAttribute('data-choice')).toBe('full');
      await chooseWorktree('origin/main', 'web');
      // acme/web isn't a company repository and nothing is remembered for it: Read only.
      expect(pill()?.getAttribute('data-choice')).toBe('read');
      // Back on the checkout, its own pick holds; and from the fetch again, it starts on Read only again.
      await chooseWorktree("web's checkout", 'web');
      expect(pill()?.getAttribute('data-choice')).toBe('full');
      await chooseWorktree('origin/main', 'web');
      expect(pill()?.getAttribute('data-choice')).toBe('read');
      await typeAndSendAll('fix the login');
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-web', expect.objectContaining({
        fetch: { remoteBranch: 'main', fullAccess: false }, session: { readOnly: true },
      }));
    });

    it("starts the switch on the checkout's orchestrator, and sends nothing for it untouched", async () => {
      await onDevWithWebapp({ ...webapp, chatTrusted: true, chatOrchestrator: true });
      await chooseBox('dev');
      await chooseWorktree();
      expect(orchestratorSwitch()?.getAttribute('aria-checked')).toBe('true');
      await typeAndSendAll('carry on');
      expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', expect.objectContaining({ session: { readOnly: false } }));
    });

    it('switches between the worktree and a new checkout from the pill', async () => {
      mocks.createProject.mockResolvedValue({ id: 'proj-1' });
      await onDevWithWebapp({ ...webapp, chatTrusted: true });
      await chooseBox('dev');
      expect(worktreePill()?.textContent).toBe('New checkout');
      // in the drawer, at its far left, and Runs on at its far right; the bar keeps the model, access and orchestrator.
      const strip = document.querySelector('.chat-launch-strip')!;
      expect(strip.firstElementChild).toBe(worktreePill());
      expect(strip.lastElementChild?.classList.contains('chat-launch-box-trigger')).toBe(true);
      expect(worktreePill()!.closest('.chat-compose-bar')).toBeNull();
      expect(document.querySelector('.chat-compose-bar')?.hasAttribute('data-extras')).toBe(false);
      await act(async () => { worktreePill()!.click(); });
      expect(worktreePill()?.textContent).toBe('Worktree of webapp');
      expect(checkout()?.textContent).toBe('Worktree of webapp');
      await act(async () => { worktreePill()!.click(); });
      expect(worktreePill()?.textContent).toBe('New checkout');
      expect(checkout()?.textContent).toBe('Own clone');
      await typeAndSendAll('a clone please');
      expect(mocks.createWorkstream).not.toHaveBeenCalled();
      expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1' }));
    });

    it('shows no pill where Options offers no worktree', async () => {
      await onDevWithWebapp();
      expect(worktreePill()).toBeNull();
    });
  });

  it('hands the model and effort picked here to the worktree\'s own chat', async () => {
    localStorage.setItem('termag-chat-last-pick', JSON.stringify({ model: 'opus', effort: 'xhigh' }));
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp();
    await chooseBox('dev');
    await chooseWorktree();
    await typeAndSendAll('think hard');
    expect(localStorage.getItem('termag.chatModel.p-gon|think-hard')).toBe('opus');
    expect(localStorage.getItem('termag.chatEffort.p-gon|think-hard')).toBe('xhigh');
    expect(JSON.parse(localStorage.getItem('termag-chat-last-start') ?? '{}').effort).toBe('xhigh');
  });

  it("fetches the repository's real default when the project does not know it, and offers only the checkout when nothing does", async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    // A project made from a pasted URL keeps no default; the repository list says trunk.
    mocks.list.mockResolvedValue({
      status: 'ok',
      groups: [{ owner: 'example-org', kind: 'org', status: 'ok', repos: [{ fullName: 'example-org/webapp', defaultBranch: 'trunk' }] }],
    });
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '', projects: [{ id: 'p-gon', name: 'webapp' }] });
    mocks.projects.push({ ...webapp, repoDefaultBranch: null });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('example-org/webapp').click(); });
    await chooseBox('dev');
    await act(async () => { checkout()!.click(); });
    const option = [...document.querySelectorAll('.chat-checkout-dialog .chat-launch-box')].find(o => o.textContent?.startsWith('webapp')) as HTMLButtonElement;
    await act(async () => { option.click(); });
    expect([...document.querySelectorAll('.chat-checkout-base-option')].map(o => o.textContent)).toEqual(['origin/trunk', "webapp's checkout"]);
    await act(async () => { (document.querySelector('.chat-checkout-dialog .chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('look at trunk');
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-gon', { name: 'look-at-trunk', baseRef: 'origin/trunk', fetch: { remoteBranch: 'trunk', fullAccess: false }, chatSpace: null, newSession: true, session: { readOnly: false } });
  });

  it('offers only the checkout, and fetches nothing, when no default branch is known', async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '', projects: [{ id: 'p-gon', name: 'webapp' }] });
    mocks.projects.push({ ...webapp, repoDefaultBranch: null });
    mocks.list.mockRejectedValue(new Error('down'));
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    const url = document.querySelector('input[aria-label="Repository URL"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(url, 'https://github.com/example-org/webapp');
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await chooseBox('dev');
    await act(async () => { checkout()!.click(); });
    const option = [...document.querySelectorAll('.chat-checkout-dialog .chat-launch-box')].find(o => o.textContent?.startsWith('webapp')) as HTMLButtonElement;
    await act(async () => { option.click(); });
    const bases = [...document.querySelectorAll('.chat-checkout-base-option')];
    expect(bases.map(o => o.textContent)).toEqual(["webapp's checkout"]);
    expect(bases[0].getAttribute('aria-checked')).toBe('true');
    await act(async () => { (document.querySelector('.chat-checkout-dialog .chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('look around');
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-gon', { name: 'look-around', chatSpace: null, newSession: true, session: { readOnly: false } });
  });

  it("counts no extra repository ticks for a worktree: its pick is the one repository's, and it starts one workstream", async () => {
    mocks.flags['multi-repo-projects-enabled'] = true;
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    mocks.list.mockResolvedValue({
      status: 'ok',
      groups: [
        { owner: 'acme', kind: 'user', status: 'ok', repos: [{ fullName: 'acme/web', defaultBranch: 'main' }] },
        { owner: 'example-org', kind: 'org', status: 'ok', repos: [{ fullName: 'example-org/webapp', defaultBranch: 'main' }] },
      ],
    });
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '', projects: [{ id: 'p-gon', name: 'webapp' }] });
    mocks.projects.push({ ...webapp, chatTrusted: true });
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await flush();
    // webapp first, then acme/web, which on its own would start Read only.
    await act(async () => { repoRow('example-org/webapp').click(); });
    await act(async () => { repoRow('acme/web').click(); });
    await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    await chooseBox('dev');
    await chooseWorktree();
    expect(document.querySelector('.chat-compose-repo-name')?.textContent).toBe('example-org/webapp');
    expect(pill()?.getAttribute('data-choice')).toBe('full');
    await typeAndSendAll('one repo only');
    expect(mocks.createWorkstream).toHaveBeenLastCalledWith('p-gon', {
      name: 'one-repo-only', baseRef: 'origin/main', fetch: { remoteBranch: 'main', fullAccess: true }, chatSpace: null, newSession: true, session: { readOnly: false }
    });
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('takes a cleared session name for a worktree as the message\'s first words, not as a missing name', async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp();
    await chooseBox('dev');
    await chooseWorktree("webapp's checkout");
    await openBoxDialog();
    const field = [...document.querySelectorAll('.chat-launch-dialog label')].find(l => l.textContent?.startsWith('Session name'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('check the flag toggle');
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-gon', { name: 'check-the-flag-toggle', chatSpace: null, newSession: true, session: { readOnly: false } });
  });

  it("starts a worktree session in the space picked, as a clone's chat is (Bugbot)", async () => {
    mocks.listSpaces.mockResolvedValue({
      spaces: [{ id: '1', name: 'notes', description: null, createdAt: '', usedBytes: 0, quotaBytes: 1, role: 'owner', readOnly: false }],
    });
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp();
    await flush();
    await chooseBox('dev');
    await chooseWorktree("webapp's checkout");
    await act(async () => { buttonByText('No space').click(); });
    const notes = [...document.querySelectorAll('.chat-space-dialog [role="radio"]')].find(o => o.textContent === 'notes') as HTMLButtonElement;
    await act(async () => { notes.click(); });
    await typeAndSendAll('take notes');
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-gon', { name: 'take-notes', chatSpace: 'notes', newSession: true, session: { readOnly: false } });
  });

  it('takes a typed worktree name with spaces and punctuation, as the workstream name it becomes', async () => {
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp();
    await chooseBox('dev');
    await chooseWorktree("webapp's checkout");
    await openBoxDialog();
    const field = [...document.querySelectorAll('.chat-launch-dialog label')].find(l => l.textContent?.startsWith('Session name'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Fix the login!');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('.chat-launch-dialog .chat-new-error')).toBeNull();
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('go');
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-gon', { name: 'fix-the-login', chatSpace: null, newSession: true, session: { readOnly: false } });
  });

  it("starts from the project's checkout when asked, takes a typed name made unique, and says so when the branch-off fails", async () => {
    mocks.createWorkstream
      .mockRejectedValueOnce({ response: { status: 503, data: { error: 'Box agent is not connected' } } })
      .mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onDevWithWebapp();
    await chooseBox('dev');
    await chooseWorktree("webapp's checkout");
    await openBoxDialog();
    const field = [...document.querySelectorAll('.chat-launch-dialog label')].find(l => l.textContent?.startsWith('Session name'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'fix-the-flag');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('again');
    // Off the checkout, as Branch off… does: no fetch.
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-gon', { name: 'fix-the-flag-2', chatSpace: null, newSession: true, session: { readOnly: false } });
    // Its box's agent not answering may pass on a retry: the starting page offers Retry, which makes it.
    const failed = await started();
    expect(failed).toMatchObject({ state: 'failed', error: 'Box agent is not connected', retry: true });
    expect(retrySessionStart(failed!.id)).toBe(true);
    expect(await landed()).toEqual(['/p/p-gon?ws=fix-the-flag-2', undefined]);
    expect(mocks.createWorkstream).toHaveBeenCalledTimes(2);
  });
});

async function typeAndSendAll(text: string) {
  const input = document.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
  await flush();
}

describe('Runs on: Auto (box-placement-enabled)', () => {
  const view = (over: Record<string, unknown> = {}) => ({
    policy: 'reuse-first', policySource: 'org',
    recommended: { kind: 'box', instanceId: 'b1', reason: ['Last used', 'has web', 'room to spare'] },
    boxes: [
      { instanceId: 'b1', name: 'dev', status: 'ready', connected: true, heat: 'ok', heatReasons: [], load: 0.4, sessions: 2, hasRepos: true, checkoutProjectId: null, lastUsedAt: null },
      { instanceId: 'b2', name: 'busy', status: 'ready', connected: true, heat: 'hot', heatReasons: ['memory 91% (limit 85%)'], load: 1.07, sessions: 1, hasRepos: false, checkoutProjectId: null, lastUsedAt: null },
    ],
    newBox: { source: 'pool' },
    ...over,
  });

  beforeEach(() => {
    mocks.flags['box-placement-enabled'] = true;
    boxes.push(
      { id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', ec2InstanceId: 'i-1', createdAt: '', projects: [] },
      { id: 'b2', name: 'busy', kind: 'ec2', status: 'ready', ec2InstanceId: 'i-2', createdAt: '', projects: [] },
    );
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
  });

  async function onWeb() {
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    // The placement settles its repository first (useBoxPlacement's REPO_SETTLE_MS).
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    await flush();
  }

  const option = (name: string) => [...document.querySelectorAll('.chat-placement-option')].find(o => o.querySelector('.chat-placement-name')?.textContent?.startsWith(name)) as HTMLElement | undefined;

  it('never asks for a placement while the flag is off, and keeps New box as before', async () => {
    mocks.flags['box-placement-enabled'] = false;
    await onWeb();
    expect(mocks.placement).not.toHaveBeenCalled();
    expect(boxLabel()).toBe('New box');
  });

  it('starts on Auto every time, names the box it picked, and starts the session there', async () => {
    mocks.placement.mockResolvedValue(view());
    await onWeb();
    expect(mocks.placement).toHaveBeenLastCalledWith(['acme/web'], null, null);
    // The pill says only Auto; the box it picked and why are in its tooltip.
    expect(boxLabel()).toBe('Runs on: Auto');
    expect(await boxTip()).toContain('Auto: dev · Last used · has web · room to spare');
    await typeAndSendAll('fix the login');
    expect(mocks.createBox).not.toHaveBeenCalled();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1' }));
  });

  it('reads Runs on: Auto with no box while the placement loads, and never holds Send for it', async () => {
    mocks.placement.mockReturnValue(new Promise(() => {}));
    await onWeb();
    expect(boxLabel()).toBe('Runs on: Auto');
    expect(await boxTip()).toContain('Auto: Checking your boxes…');
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'fix the login');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('#chat-new-why')).toBeNull();
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('lists Auto with its reason, your boxes with state, sessions, a meter and the repository, hot ones last, and New box', async () => {
    mocks.placement.mockResolvedValue(view());
    await onWeb();
    await openBoxDialog();
    const names = [...document.querySelectorAll('.chat-placement-option .chat-placement-name')].map(n => n.textContent);
    expect(names).toEqual(['Auto (recommended)', 'dev', 'busy', 'New box']);
    expect(option('Auto')!.textContent).toContain('dev · Last used · has web · room to spare');
    expect(option('Auto')!.getAttribute('aria-selected')).toBe('true');
    expect(option('dev')!.textContent).toContain('Up · 2 sessions · has web');
    expect(option('busy')!.textContent).toContain('Running hot: memory 91% · 1 session');
    expect(option('busy')!.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('100');
    expect(option('New box')!.textContent).toContain('A ready box from the pool');
    const change = [...document.querySelectorAll('.chat-placement-default a')][0] as HTMLAnchorElement;
    expect(change.getAttribute('href')).toBe('/settings#where-new-sessions-run');
    expect(document.querySelector('.chat-placement-default')?.textContent).toBe('Default: reuse a box · Change');
  });

  it('holds an explicit pick of a hot box for this session, and starts there', async () => {
    mocks.placement.mockResolvedValue(view());
    await onWeb();
    await openBoxDialog();
    await act(async () => { option('busy')!.click(); });
    expect(boxLabel()).toBe('Runs on: busy');
    await typeAndSendAll('fix the login');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b2' }));
  });

  it('is New box with no box to reuse, and launches one at Send', async () => {
    mocks.placement.mockResolvedValue(view({ recommended: { kind: 'new', source: 'cold', reason: ['a new box · takes a few minutes'] } }));
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'b9', name: 'web' } });
    await onWeb();
    expect(boxLabel()).toBe('Runs on: Auto');
    expect(await boxTip()).toContain('Auto: New box · a new box · takes a few minutes');
    await typeAndSendAll('fix the login');
    expect(mocks.createBox).toHaveBeenCalled();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b9' }));
  });

  it("says it couldn't check your boxes, picks New box, and asks again on Retry", async () => {
    await onWeb();
    expect(boxLabel()).toBe('Runs on: New box');
    await openBoxDialog();
    expect(document.querySelector('.chat-placement-alert')?.textContent).toContain("Couldn't check your boxes");
    expect(option('New box')!.getAttribute('aria-selected')).toBe('true');
    mocks.placement.mockResolvedValue(view());
    const calls = mocks.placement.mock.calls.length;
    await act(async () => { buttonByText('Retry').click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    await flush();
    expect(mocks.placement.mock.calls.length).toBe(calls + 1);
    expect(boxLabel()).toBe('Runs on: Auto');
    expect(await boxTip()).toContain('Auto: dev · Last used');
  });

  it('asks about a pasted repository only as owner/name, never the URL as typed', async () => {
    mocks.placement.mockResolvedValue(view());
    await render();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { buttonByText('Choose a repository').click(); });
    const url = document.querySelector('input[placeholder^="https://github.com"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(url, 'https://ghp_secret@github.com/acme/web.git');
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    await flush();
    const asked = mocks.placement.mock.calls.flatMap(c => (c as unknown[])[0] as string[]);
    expect(asked.some(r => r.includes('ghp_secret'))).toBe(false);
  });

  it("keeps Auto's answer while New box's size only refreshes where New box comes from", async () => {
    mocks.flags['box-default-size'] = true;
    mocks.sizes.mockResolvedValue({ enabled: true, default: 'large', defaultSize: 'large', sizes: [{ size: 'large', vcpus: 8, memoryGiB: 32, instanceType: 'm8g.2xlarge' }] });
    mocks.placement.mockResolvedValue(view({ recommended: { kind: 'new', source: 'cold', reason: ['a new box · takes a few minutes'] } }));
    await onWeb();
    expect(boxLabel()).toBe('Runs on: Auto');
    expect(await boxTip()).toContain('Auto: New box');
    // The sizes answered and gave New box a size: asked again with it, and never back to checking meanwhile.
    mocks.placement.mockReturnValue(new Promise(() => {}));
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    await flush();
    expect(mocks.placement).toHaveBeenLastCalledWith(['acme/web'], 'large', null);
    expect(await boxTip()).toContain('Auto: New box');
  });

  it('never uses an answer for other repositories: a new pick waits for its own', async () => {
    mocks.placement.mockResolvedValue(view());
    await onWeb();
    expect(await boxTip()).toContain('Auto: dev');
    mocks.placement.mockReturnValue(new Promise(() => {}));
    await act(async () => { buttonByText('acme/web').click(); });
    await act(async () => { buttonByText('acme/api').click(); });
    expect(await boxTip()).toContain('Auto: Checking your boxes…');
  });

  it("waits for a recommended box the box list hasn't got yet, and never launches one instead", async () => {
    boxes.length = 0;
    mocks.placement.mockResolvedValue(view());
    await onWeb();
    expect(boxLabel()).toBe('Runs on: Auto');
    // The reason, with no box named until the list has it.
    expect(await boxTip()).toContain('Auto: Last used · has web');
    expect(mocks.createBox).not.toHaveBeenCalled();
  });

  it('lists a box on its way down', async () => {
    boxes[1].status = 'stopping';
    mocks.placement.mockResolvedValue(view({ boxes: [view().boxes[0], { ...view().boxes[1], status: 'stopping', heat: 'unknown', load: null }] }));
    await onWeb();
    await openBoxDialog();
    expect(option('busy')!.textContent).toContain('Going to sleep · wakes when you start');
  });

  it("opens the session at once on Auto's asleep pick, and leaves the wake to the server", async () => {
    boxes[0].status = 'stopped';
    mocks.placement.mockResolvedValue(view({
      recommended: { kind: 'box', instanceId: 'b1', reason: ['has web', 'asleep · wakes when you start'] },
      boxes: [{ ...view().boxes[0], status: 'stopped', load: null, heat: 'unknown' }],
    }));
    await onWeb();
    expect(document.querySelector('#chat-new-why')).toBeNull();
    await typeAndSendAll('fix the login');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1' }));
    expect(mocks.startBox).not.toHaveBeenCalled();
    expect(mocks.reloadBoxes).toHaveBeenCalled();
    expect(await landed()).toEqual(['/p/proj-1', undefined]);
  });

  it("holds a schedule on Auto's asleep pick, since an automation needs its box up", async () => {
    mocks.flags['automations-enabled'] = true;
    boxes[0].status = 'stopped';
    mocks.placement.mockResolvedValue(view({
      recommended: { kind: 'box', instanceId: 'b1', reason: ['has web', 'asleep · wakes when you start'] },
      boxes: [{ ...view().boxes[0], status: 'stopped', load: null, heat: 'unknown' }],
    }));
    await onWeb();
    await pickSchedule('On a schedule');
    expect(document.querySelector('#chat-new-why')?.textContent).toBe('A schedule needs its box up: pick dev to wake it, or pick another box');
    expect(mocks.createAutomation).not.toHaveBeenCalled();
  });

  it("with box-wake-on-action-enabled, makes a schedule's automation on Auto's asleep pick and leaves the wake to the server", async () => {
    mocks.flags['automations-enabled'] = true;
    mocks.flags['box-wake-on-action-enabled'] = true;
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
    });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    boxes[0].status = 'stopped';
    mocks.placement.mockResolvedValue(view({
      recommended: { kind: 'box', instanceId: 'b1', reason: ['has web', 'asleep · wakes when you start'] },
      boxes: [{ ...view().boxes[0], status: 'stopped', load: null, heat: 'unknown' }],
    }));
    await onWeb();
    await pickSchedule('On a schedule');
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'triage the inbox');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(document.querySelector('#chat-new-why')).toBeNull();
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1', prompt: 'triage the inbox' }));
    expect(mocks.startBox).not.toHaveBeenCalled();
    expect(mocks.reloadBoxes).toHaveBeenCalled();
  });

  it('takes Send while Auto is still checking, and sends once it knows where', async () => {
    let answer: (v: unknown) => void = () => {};
    mocks.placement.mockImplementation(() => new Promise(r => { answer = r; }));
    await onWeb();
    await typeAndSendAll('fix the login');
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(document.querySelector('.chat-compose-status')?.textContent).toBe('Finding a box…');
    // Taken once: a second Enter meanwhile starts no second session.
    const input = document.querySelector('textarea')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await act(async () => { answer(view()); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledTimes(1);
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1' }));
  });

  it('sends on the Sonnet the composer showed when a remembered GLM pick was never offered', async () => {
    // A GLM pick remembered from another composer, while the menus offer none (not loaded yet, or not this person's):
    // the model pill shows Sonnet, so Send goes with Sonnet — never a refusal over a pick that was never on screen.
    boxes.push({ id: 'mext', name: 'ext', kind: 'external', status: 'ready', createdAt: '' });
    localStorage.setItem('termag-chat-last-pick', JSON.stringify({ model: 'selfhost:glm-5.3-flash' }));
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    let answer: (v: unknown) => void = () => {};
    mocks.placement.mockImplementation(() => new Promise(r => { answer = r; }));
    await onWeb();
    expect(buttonByText('Sonnet 5.5')).toBeTruthy();
    await typeAndSendAll('fix the login');
    expect(document.querySelector('.chat-compose-status')?.textContent).toBe('Finding a box…');
    await act(async () => {
      answer(view({
        recommended: { kind: 'box', instanceId: 'mext', reason: ['Last used'] },
        boxes: [...view().boxes, { instanceId: 'mext', name: 'ext', status: 'ready', connected: true, heat: 'ok', heatReasons: [], load: 0.1, sessions: 0, hasRepos: false, checkoutProjectId: null, lastUsedAt: null }],
      }));
    });
    await flush();
    expect(document.body.textContent).not.toContain('GLM runs only on your managed EC2 box');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'mext', initialAgent: { enabled: true, provider: 'claude-chat' }, claudeModel: 'sonnet',
    }));
  });

  it('runs a waiting Send on the model shown at Send when the menu loads a remembered pick meanwhile', async () => {
    // A GLM pick remembered from another composer, with the menus not answered yet: the pill shows Sonnet, so Send
    // goes with Sonnet. The menus then answer while Auto checks and offer that GLM pick — it must not take the
    // message: a pick made after Send is the only thing that changes what a waiting Send runs on (Devin).
    localStorage.setItem('termag-chat-last-pick', JSON.stringify({ model: 'selfhost:glm-5.3-flash' }));
    let loadMenus: (v: unknown) => void = () => {};
    mocks.models.mockImplementation(() => new Promise(r => { loadMenus = r; }));
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    let answer: (v: unknown) => void = () => {};
    mocks.placement.mockImplementation(() => new Promise(r => { answer = r; }));
    await onWeb();
    expect(buttonByText('Sonnet 5.5')).toBeTruthy();
    await typeAndSendAll('fix the login');
    expect(document.querySelector('.chat-compose-status')?.textContent).toBe('Finding a box…');
    await act(async () => { loadMenus({ providers: { 'pi-chat': [{
      id: 'selfhost', label: 'Self-hosted', models: [{ id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' }],
    }] } }); });
    await flush();
    await act(async () => { answer(view()); });
    await flush();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'b1', initialAgent: { enabled: true, provider: 'claude-chat' }, claudeModel: 'sonnet',
    }));
  });

  it('holds a GLM Send when Auto lands on a box that cannot run it', async () => {
    mocks.models.mockResolvedValue({ providers: { 'pi-chat': [{
      id: 'selfhost', label: 'Self-hosted', models: [{ id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' }],
    }] } });
    boxes.push({ id: 'mext', name: 'ext', kind: 'external', status: 'ready', createdAt: '' });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    let answer: (v: unknown) => void = () => {};
    mocks.placement.mockImplementation(() => new Promise(r => { answer = r; }));
    await onWeb();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    await act(async () => { optionByText('GLM 5.3 Flash').click(); });
    await typeAndSendAll('fix the login');
    await act(async () => {
      answer(view({
        recommended: { kind: 'box', instanceId: 'mext', reason: ['Last used'] },
        boxes: [...view().boxes, { instanceId: 'mext', name: 'ext', status: 'ready', connected: true, heat: 'ok', heatReasons: [], load: 0.1, sessions: 0, hasRepos: false, checkoutProjectId: null, lastUsedAt: null }],
      }));
    });
    await flush();
    expect(document.body.textContent).toContain('GLM runs only on your managed EC2 box');
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('runs a queued Send as a schedule on the model its menu shows, never the queued GLM', async () => {
    // Send was taken on GLM while Auto checked; switching the form to a schedule leaves GLM out of its menu, so the
    // composer and the automation must agree — never a shown GLM whose backend startSchedule drops (Devin), and never
    // the chat's GLM-box refusal on a send the schedule would run as Sonnet (Cursor).
    mocks.flags['automations-enabled'] = true;
    boxes.push({ id: 'mext', name: 'ext', kind: 'external', status: 'ready', createdAt: '' });
    mocks.models.mockResolvedValue({ providers: { 'pi-chat': [{
      id: 'selfhost', label: 'Self-hosted', models: [{ id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' }],
    }] } });
    mocks.previewSchedule.mockResolvedValue({
      normalised: '0 9 * * 1-5', timezone: 'UTC', next: ['2026-10-22T09:00:00.000Z'],
      minGapMinutes: 1440, tooFrequent: null, keepsBoxUpMinutesPerDay: null,
    });
    mocks.createAutomation.mockResolvedValue({ project: { id: 'auto-1' } });
    let answer: (v: unknown) => void = () => {};
    mocks.placement.mockImplementation(() => new Promise(r => { answer = r; }));
    await onWeb();
    await act(async () => { buttonByText('Sonnet 5.5').click(); });
    await act(async () => { optionByText('GLM 5.3 Flash').click(); });
    await typeAndSendAll('triage the inbox');
    expect(document.querySelector('.chat-compose-status')?.textContent).toBe('Finding a box…');
    await pickSchedule('On a schedule');
    await act(async () => { await new Promise(r => setTimeout(r, 400)); });
    // The composer shows the model the schedule will run, not the GLM pick queued for the chat.
    expect(buttonByText('Sonnet 5.5')).toBeTruthy();
    await act(async () => {
      answer(view({
        recommended: { kind: 'box', instanceId: 'mext', reason: ['Last used'] },
        boxes: [...view().boxes, { instanceId: 'mext', name: 'ext', status: 'ready', connected: true, heat: 'ok', heatReasons: [], load: 0.1, sessions: 0, hasRepos: false, checkoutProjectId: null, lastUsedAt: null }],
      }));
    });
    await flush();
    // Auto landed on an external box: the shown Sonnet automation runs there, not the chat's GLM refusal.
    expect(document.body.textContent).not.toContain('GLM runs only on your managed EC2 box');
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(mocks.createAutomation).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'mext', claudeModel: 'sonnet', prompt: 'triage the inbox',
    }));
    expect(mocks.createAutomation.mock.calls[0][0]).not.toHaveProperty('backend');
  });

  it('leaves a note in the session for a hot box picked by hand, never a gate', async () => {
    mocks.placement.mockResolvedValue(view());
    await onWeb();
    await openBoxDialog();
    await act(async () => { option('busy')!.click(); });
    await typeAndSendAll('fix the login');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b2' }));
    expect(localStorage.getItem('termag-chat-hot-box:proj-1|main')).toBe('busy is running hot (memory 91%). Auto would pick dev next time.');
  });

  it("never wakes Auto's asleep pick while composing", async () => {
    boxes[0].status = 'stopped';
    mocks.placement.mockResolvedValue(view({
      recommended: { kind: 'box', instanceId: 'b1', reason: ['has web', 'asleep · wakes when you start'] },
      boxes: [{ ...view().boxes[0], status: 'stopped', load: null, heat: 'unknown' }],
    }));
    await onWeb();
    expect(await boxTip()).toContain('Auto: dev · has web · asleep · wakes when you start');
    expect(mocks.startBox).not.toHaveBeenCalled();
  });

  it("with box-wake-on-action-enabled, wakes Auto's asleep pick a moment after you type, once, and claims no new box", async () => {
    mocks.flags['box-wake-on-action-enabled'] = true;
    mocks.startBox.mockResolvedValue({ ok: true, status: 'starting' });
    boxes[0].status = 'stopped';
    mocks.placement.mockResolvedValue(view({
      recommended: { kind: 'box', instanceId: 'b1', reason: ['has web', 'asleep · wakes when you start'] },
      boxes: [{ ...view().boxes[0], status: 'stopped', load: null, heat: 'unknown' }],
    }));
    await onWeb();
    expect(mocks.startBox).not.toHaveBeenCalled();
    const input = document.querySelector('textarea')!;
    for (const text of ['f', 'fi', 'fix']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 900)); });
    expect(mocks.startBox).toHaveBeenCalledTimes(1);
    expect(mocks.startBox).toHaveBeenCalledWith('b1');
    expect(mocks.createBox).not.toHaveBeenCalled();
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it("keeps the draft a new checkout once Auto's box it woke while you typed is up, as Send on the parked box would have", async () => {
    mocks.flags['chat-worktree-sessions-enabled'] = true;
    mocks.flags['box-wake-on-action-enabled'] = true;
    mocks.projects.push({
      id: 'p-web', name: 'web', archived: false, instanceId: 'b1', kind: 'normal', role: 'owner',
      repoUrl: 'https://github.com/acme/web.git', repoDefaultBranch: 'main',
      workstreams: [{ id: 'w-main', name: 'main' }],
      workflows: [{ id: 'wf1', type: 'agent', provider: 'claude-chat', workstreamId: 'w-main' }],
    });
    boxes[0].status = 'stopped';
    mocks.placement.mockResolvedValue(view({
      recommended: { kind: 'box', instanceId: 'b1', reason: ['has web', 'asleep · wakes when you start'] },
      boxes: [{ ...view().boxes[0], status: 'stopped', load: null, heat: 'unknown', checkoutProjectId: 'p-web' }, view().boxes[1]],
    }));
    await onWeb();
    const input = document.querySelector('textarea')!;
    const typeText = async (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await typeText('fix');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 900)); });
    expect(mocks.startBox).toHaveBeenCalledWith('b1');
    const readsBefore = mocks.placement.mock.calls.length;
    // The box comes up while the draft is still being written: a new list, as the feed's reload gives, so the placement
    // is read again (its boxesKey).
    feed.list = boxes.map((b, i) => (i === 0 ? { ...b, status: 'ready' } : b));
    mocks.placement.mockResolvedValue(view({ boxes: [{ ...view().boxes[0], checkoutProjectId: 'p-web' }, view().boxes[1]] }));
    await typeText('fix the login');
    // The placement reads the new list after its settle (useBoxPlacement's REPO_SETTLE_MS), answering ready.
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    await flush();
    expect(mocks.placement.mock.calls.length).toBeGreaterThan(readsBefore);
    await act(async () => { (document.querySelector('button[type="submit"]') as HTMLButtonElement).click(); });
    await flush();
    expect(mocks.createWorkstream).not.toHaveBeenCalled();
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'b1' }));
  });

  it("moves the checkout and the environment under Options, and defaults to a worktree of Auto's box's checkout", async () => {
    mocks.flags['chat-worktree-sessions-enabled'] = true;
    mocks.projects.push({
      id: 'p-web', name: 'web', archived: false, instanceId: 'b1', kind: 'normal', role: 'owner',
      repoUrl: 'https://github.com/acme/web.git', repoDefaultBranch: 'main',
      workstreams: [{ id: 'w-main', name: 'main' }],
      workflows: [{ id: 'wf1', type: 'agent', provider: 'claude-chat', workstreamId: 'w-main' }],
    });
    mocks.placement.mockResolvedValue(view({ boxes: [{ ...view().boxes[0], checkoutProjectId: 'p-web' }, view().boxes[1]] }));
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await onWeb();
    // Not in the strip any more.
    expect(document.querySelector('.chat-launch-strip .chat-checkout-trigger')).toBeNull();
    await openBoxDialog();
    await act(async () => { buttonByText('Options').click(); });
    expect(document.querySelector('.chat-placement-options .chat-checkout-trigger')?.textContent).toBe('Worktree of web');
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    await typeAndSendAll('fix the login');
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-web', expect.objectContaining({ baseRef: 'origin/main', fetch: expect.objectContaining({ remoteBranch: 'main' }) }));
  });
});

describe('New session from a project (user-projects-enabled)', () => {
  const repo = (fullName: string, defaultBranch: string | null = 'main') => ({
    repoKey: fullName.toLowerCase(), name: fullName.split('/')[1], url: `https://github.com/${fullName}.git`, defaultBranch,
  });
  const up = (id: string, name: string, repos: ReturnType<typeof repo>[] = [], archived = false) => ({
    id, name, repos, archived, lastActiveAt: '2026-11-12T00:00:00Z', filesSpace: null, checkouts: [],
  });
  const WEB = up('up-web', 'web', [repo('acme/web')]);
  const BOTH = up('up-both', 'web and api', [repo('acme/web'), repo('acme/api', 'trunk')]);
  const SCRATCH = up('up-scratch', 'My scratch');

  // The words, without the project's icon before its name (its letters are aria-hidden).
  const words = (el: Element | null) => {
    if (!el) return undefined;
    const copy = el.cloneNode(true) as Element;
    copy.querySelectorAll('.chat-project-trigger-glyph').forEach(n => n.remove());
    return copy.textContent;
  };
  const ask = () => words(document.querySelector('.chat-launch-ask'));
  const pillText = () => words(document.querySelector('.chat-launch-ask .chat-compose-repo-btn'));
  const option = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find(o => o.querySelector('[slot="label"]')?.textContent === label)!;

  beforeEach(() => {
    mocks.flags['user-projects-enabled'] = true;
    mocks.userProjects.mockResolvedValue([WEB, BOTH, SCRATCH, up('up-old', 'old', [repo('acme/old')], true)]);
    mocks.createBox.mockResolvedValue({ claimed: false, instance: { id: 'box-1', name: 'web' } });
    mocks.createProject.mockResolvedValue({ id: 'proj-1' });
    const css = globalThis as { CSS?: { escape?: (v: string) => string } };
    css.CSS ??= {};
    css.CSS.escape ??= (v: string) => v.replace(/[^\w-]/g, c => `\\${c}`);
  });

  async function open() {
    await render();
    await flush();
  }

  async function pickProject(label: string) {
    await act(async () => { (document.querySelector('.chat-launch-ask .chat-compose-repo-btn') as HTMLButtonElement).click(); });
    // New project… is a pinned button under the list; the rest are its rows.
    const pinned = [...document.querySelectorAll<HTMLButtonElement>('.chat-project-actions button')].find(b => b.textContent?.startsWith(label));
    await act(async () => { (pinned ?? option(label)).click(); });
  }

  it('is exactly today\'s repository picker with the flag off, and never reads projects', async () => {
    mocks.flags['user-projects-enabled'] = false;
    await open();
    expect(mocks.userProjects).not.toHaveBeenCalled();
    expect(pillText()).toBe('Choose a repository');
  });

  it('opens on the most recently active project, with nothing under the question, and starts there', async () => {
    await open();
    expect(ask()).toBe('What are we doing in web?');
    expect(document.querySelector('.chat-launch-project-repos')).toBeNull();
    await typeAndSendAll('fix the login');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({
      name: 'web', instanceId: 'box-1', repoUrl: 'https://github.com/acme/web.git', defaultBranch: 'main', userProjectId: 'up-web',
    }));
    expect(await landed()).toEqual(['/p/proj-1', undefined]);
  });

  it('opens on the project ?project= names (a project\'s New session here)', async () => {
    mocks.search = 'project=up-both';
    await open();
    expect(ask()).toBe('What are we doing in web and api?');
  });

  async function reopenLauncher() {
    act(() => root.unmount());
    root = createRoot(container);
    await open();
  }

  it('remembers an explicit picker choice after sending and returning from a different project', async () => {
    await open();
    // Click even though this project is already the activity default.
    await pickProject('web');
    await typeAndSendAll('fix the login');
    expect(await landed()).toEqual(['/p/proj-1', undefined]);

    // Model returning from a conversation in web and api with that project now first in the server feed.
    mocks.userProjects.mockResolvedValue([BOTH, WEB, SCRATCH]);
    await reopenLauncher();
    expect(pillText()).toBe('web');

    mocks.search = 'project=up-both';
    await reopenLauncher();
    expect(pillText()).toBe('web and api');
    mocks.search = 'project=missing';
    await reopenLauncher();
    expect(pillText()).toBe('web and api');
    mocks.search = '';
    await reopenLauncher();
    expect(pillText()).toBe('web');

    mocks.userProjects.mockResolvedValue([BOTH, { ...WEB, archived: true }, SCRATCH]);
    await reopenLauncher();
    expect(pillText()).toBe('web and api');
  });

  it('gives a saved draft priority over a newer picker choice and scopes the choice to the account', async () => {
    await open();
    await pickProject('web and api');
    const draft = localStorage.getItem('termag-chat-new-draft:u1')!;
    await pickProject('My scratch');

    localStorage.setItem('termag-chat-new-draft:u1', draft);
    await reopenLauncher();
    expect(pillText()).toBe('web and api');

    localStorage.removeItem('termag-chat-new-draft:u1');
    await reopenLauncher();
    expect(pillText()).toBe('My scratch');

    mocks.userId = 'u2';
    await reopenLauncher();
    expect(pillText()).toBe('web');
  });

  it('keeps an explicit reselect of the ?project= project over an older, unsent draft', async () => {
    // An unsent draft on My scratch.
    await open();
    await pickProject('My scratch');
    // New session here on web and api: the URL opens it, and picking it again is this visit's explicit choice.
    mocks.search = 'project=up-both';
    await reopenLauncher();
    expect(pillText()).toBe('web and api');
    await pickProject('web and api');
    // A conversation visit without sending keeps the draft: New session then opens on the explicit choice, not the draft.
    mocks.search = '';
    await reopenLauncher();
    expect(pillText()).toBe('web and api');
  });

  it('remembers a project explicitly restored and picked from the menu', async () => {
    const restored = up('up-old', 'old', [repo('acme/old')]);
    mocks.updateUserProject.mockResolvedValueOnce(restored);
    await open();
    await act(async () => { (document.querySelector('.chat-launch-ask .chat-compose-repo-btn') as HTMLButtonElement).click(); });
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'old');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { option('old').click(); });
    expect(pillText()).toBe('old');

    localStorage.removeItem('termag-chat-new-draft:u1');
    mocks.userProjects.mockResolvedValue([WEB, BOTH, restored]);
    await reopenLauncher();
    expect(pillText()).toBe('old');
  });

  it("sends a multi-repository project's repositories, and names the checkout after its first", async () => {
    mocks.flags['multi-repo-projects-enabled'] = true;
    await open();
    await pickProject('web and api');
    await typeAndSendAll('wire the api into the web app');
    const body = mocks.createProject.mock.calls[0][0];
    expect(body).toMatchObject({ name: 'web', userProjectId: 'up-both', repos: [{ url: 'https://github.com/acme/web.git', defaultBranch: 'main' }, { url: 'https://github.com/acme/api.git', defaultBranch: 'trunk' }] });
    expect(body.repoUrl).toBeUndefined();
  });

  it("defaults a new empty checkout of the owner's project to Full access", async () => {
    await open();
    await pickProject('My scratch');
    expect(ask()).toBe('What are we doing in My scratch?');
    await typeAndSendAll('sketch an outline');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ name: 'my-scratch', repoUrl: null, defaultBranch: null, userProjectId: 'up-scratch', chatTrusted: true }));
  });

  it('honors an explicit Read only choice for a new empty checkout', async () => {
    await open();
    await pickProject('My scratch');
    await act(async () => { (document.querySelector('.chat-permission-btn') as HTMLButtonElement).click(); });
    const read = [...document.querySelectorAll<HTMLButtonElement>('.chat-permission-option')].find(option => option.textContent?.startsWith('Read only'));
    expect(read).toBeDefined();
    await act(async () => { read!.click(); });
    await typeAndSendAll('sketch an outline');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ userProjectId: 'up-scratch', chatTrusted: false }));
  });

  it("sends a project's ssh URL as the project keeps it", async () => {
    mocks.userProjects.mockResolvedValue([up('up-ssh', 'private', [{ repoKey: 'acme/private', name: 'private', url: 'git@github.com:acme/private.git', defaultBranch: 'main' }])]);
    await open();
    await typeAndSendAll('look around');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ repoUrl: 'git@github.com:acme/private.git', defaultBranch: 'main', userProjectId: 'up-ssh' }));
  });

  it('holds Send for a multi-repository project while multi-repo projects are off, saying why', async () => {
    await open();
    await pickProject('web and api');
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'wire them up');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('.chat-compose-why')?.textContent).toBe("web and api has several repositories, which aren't on for you: pick another project, or start from a repository");
    expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('never names a checkout after a reserved name', async () => {
    mocks.userProjects.mockResolvedValue([up('up-mt', 'MetaTerm')]);
    await open();
    await typeAndSendAll('hello');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ name: 'metaterm-2', userProjectId: 'up-mt' }));
  });

  it('tries the next suffix once when the checkout name is taken (an archived checkout, or one made meanwhile)', async () => {
    mocks.createProject
      .mockRejectedValueOnce({ response: { status: 409, data: { error: 'An archived checkout is named web', code: 'checkout_name_taken' } } })
      .mockResolvedValueOnce({ id: 'proj-2' });
    await open();
    await typeAndSendAll('fix the login');
    expect(mocks.createProject.mock.calls.map(c => c[0].name)).toEqual(['web', 'web-2']);
    expect(await landed()).toEqual(['/p/proj-2', undefined]);
  });

  it('recovers on its own from a repository start too, whose name Runs on: Auto chose, past archived names till one is free', async () => {
    // Projects unreadable, so New session reads the repository picker and the create names no project: the start
    // whose 409 an archived checkout's name once left on the screen. A repository create's archived refusal is
    // archived-name-taken, and a repository start can meet it again and again — one archived checkout per suffix —
    // interleaved with a checkout_name_taken (a name made meanwhile), and still land. The chat projects hold web and
    // web-2, so the auto name is web-3 — which an archived checkout holds, as does the next suffix over.
    mocks.userProjects.mockRejectedValue(new Error('down'));
    mocks.projects.push({ id: 'p-web', name: 'web' }, { id: 'p-web-2', name: 'web-2' });
    const archived = (n: number) => ({ response: { status: 409, data: { error: `An archived project named web-${n} is on this box`, code: 'archived-name-taken', archived: { id: `p-archived-${n}`, name: `web-${n}`, archivedAt: '2026-12-01T00:00:00Z', repoUrl: 'https://github.com/acme/web.git', workstreams: 1 } } } });
    mocks.createProject
      .mockRejectedValueOnce(archived(3))
      .mockRejectedValueOnce({ response: { status: 409, data: { error: 'An archived checkout is named web-4', code: 'checkout_name_taken' } } })
      .mockRejectedValueOnce(archived(5))
      .mockResolvedValueOnce({ id: 'proj-2' });
    await open();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await typeAndSendAll('fix the login');
    // The suffix continues the run the auto-naming started (web-3 → web-6), never a nested web-3-2.
    expect(mocks.createProject.mock.calls.map(c => c[0].name)).toEqual(['web-3', 'web-4', 'web-5', 'web-6']);
    expect(mocks.createProject.mock.calls[0][0].userProjectId).toBeUndefined();
    expect(await landed()).toEqual(['/p/proj-2', undefined]);
  });

  it('says the first refusal when every suffix it tries is taken too', async () => {
    mocks.userProjects.mockRejectedValue(new Error('down'));
    mocks.projects.push({ id: 'p-web', name: 'web' }, { id: 'p-web-2', name: 'web-2' });
    const taken = (n: number, code = 'checkout_name_taken') => ({ response: { status: 409, data: { error: `An archived checkout is named web-${n}`, code } } });
    mocks.createProject
      .mockRejectedValueOnce(taken(3, 'archived-name-taken')).mockRejectedValueOnce(taken(4)).mockRejectedValueOnce(taken(5))
      .mockRejectedValueOnce(taken(6)).mockRejectedValueOnce(taken(7)).mockRejectedValueOnce(taken(8));
    await open();
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await typeAndSendAll('fix the login');
    expect(mocks.createProject.mock.calls.map(c => c[0].name)).toEqual(['web-3', 'web-4', 'web-5', 'web-6', 'web-7']);
    await backToNew();
    expect(document.querySelector('.chat-compose-error')?.textContent).toContain('An archived checkout is named web-3');
  });

  it('says so, reads the projects again and opens the menu when the project was archived elsewhere', async () => {
    mocks.createProject.mockRejectedValueOnce({ response: { status: 409, data: { error: 'That project is archived', code: 'user_project_archived' } } });
    await open();
    expect(mocks.userProjects).toHaveBeenCalledTimes(1);
    await typeAndSendAll('fix the login');
    await backToNew();
    expect(document.querySelector('.chat-compose-error')?.textContent).toBe('web was archived. Pick another project.');
    // Read again: New session opening again with the message, and the failure's own read.
    expect(mocks.userProjects.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.querySelector('[role="listbox"][aria-label="Projects"]')).not.toBeNull();
  });

  it("keeps the project picked when its repositories changed elsewhere, reads them again, and the next Send sends them", async () => {
    // Not the most recent project, so falling back to the default would switch it.
    mocks.createProject.mockRejectedValueOnce({ response: { status: 409, data: { error: 'no', code: 'user_project_repos_mismatch' } } });
    await open();
    await pickProject('web and api');
    mocks.flags['multi-repo-projects-enabled'] = true;
    mocks.userProjects.mockResolvedValue([WEB, { ...BOTH, repos: [...BOTH.repos, repo('acme/docs')] }, SCRATCH]);
    await render();
    await typeAndSendAll('wire them up');
    await backToNew();
    expect(document.querySelector('.chat-compose-error')?.textContent).toBe("web and api's repositories changed since this page read them. Check them and send again.");
    expect(ask()).toBe('What are we doing in web and api?');
    expect(document.querySelector('[role="listbox"][aria-label="Projects"]')).toBeNull();
    mocks.createProject.mockResolvedValueOnce({ id: 'proj-2' });
    await typeAndSendAll('wire them up');
    expect(mocks.createProject.mock.calls[1][0]).toMatchObject({ userProjectId: 'up-both', repos: [{ url: 'https://github.com/acme/web.git' }, { url: 'https://github.com/acme/api.git' }, { url: 'https://github.com/acme/docs.git' }] });
  });

  it("starts a trusted checkout's fresh fetch of a non-company repository on Read only with nothing remembered", async () => {
    // Its tip's hooks and MCP config are new code: as a fresh clone of acme/web would, it never starts on Full access.
    mocks.flags['chat-worktree-sessions-enabled'] = true;
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '', projects: [{ id: 'p-web', name: 'web' }] });
    mocks.projects.push({
      id: 'p-web', name: 'web', archived: false, instanceId: 'b1', kind: 'normal', role: 'owner', userProjectId: 'up-web', repoKeys: ['acme/web'],
      repoUrl: 'https://github.com/acme/web.git', repoDefaultBranch: 'main', chatTrusted: true,
      workstreams: [{ id: 'w-main', name: 'main' }], workflows: [{ id: 'wf1', type: 'agent', provider: 'claude-chat', workstreamId: 'w-main' }],
    });
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await open();
    await openBoxDialog();
    const box = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('dev')) as HTMLButtonElement;
    await act(async () => { box.click(); });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    expect(document.querySelector('.chat-permission-btn')?.getAttribute('data-choice')).toBe('read');
    await typeAndSendAll('fix the login');
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-web', expect.objectContaining({
      fetch: { remoteBranch: 'main', fullAccess: false }, session: { readOnly: true },
    }));
  });

  it('is a worktree of the project\'s checkout on a box that has one, from a fresh fetch, with no clone', async () => {
    mocks.flags['chat-worktree-sessions-enabled'] = true;
    boxes.push({ id: 'b1', name: 'dev', kind: 'ec2', status: 'ready', createdAt: '', projects: [{ id: 'p-web', name: 'web' }] });
    const checkout = {
      id: 'p-web', name: 'web', archived: false, instanceId: 'b1', kind: 'normal', role: 'owner', userProjectId: 'up-web', repoKeys: ['acme/web'],
      repoUrl: 'https://github.com/acme/web.git', repoDefaultBranch: 'main',
      workstreams: [{ id: 'w-main', name: 'main' }], workflows: [{ id: 'wf1', type: 'agent', provider: 'claude-chat', workstreamId: 'w-main' }],
    };
    // Another project's checkout of the same repository on the same box is never the default.
    mocks.projects.push({ ...checkout, id: 'p-other', name: 'web-other', userProjectId: 'up-other' }, checkout);
    mocks.createWorkstream.mockImplementation(async (_pid: string, body: { name: string }) => ({ id: 'w-new', name: body.name }));
    await open();
    await openBoxDialog();
    const box = [...document.querySelectorAll('.chat-launch-box')].find(b => b.textContent?.startsWith('dev')) as HTMLButtonElement;
    await act(async () => { box.click(); });
    await act(async () => { (document.querySelector('.chat-launch-dialog-actions button') as HTMLButtonElement).click(); });
    expect(document.querySelector('.chat-checkout-trigger')?.textContent).toBe('Worktree of web');
    await typeAndSendAll('fix the login');
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(mocks.createWorkstream).toHaveBeenCalledWith('p-web', expect.objectContaining({ baseRef: 'origin/main', fetch: expect.objectContaining({ remoteBranch: 'main' }) }));
  });

  it('asks Runs on: Auto about the project', async () => {
    mocks.flags['box-placement-enabled'] = true;
    await open();
    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    expect(mocks.placement).toHaveBeenLastCalledWith(['acme/web'], null, 'up-web');
  });

  it('has no From a repository… in the project menu', async () => {
    await open();
    await act(async () => { (document.querySelector('.chat-launch-ask .chat-compose-repo-btn') as HTMLButtonElement).click(); });
    expect(document.querySelector('[role="listbox"][aria-label="Projects"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('From a repository');
  });

  it("falls back to the repository picker, with a note, when projects can't be read; Send works as before", async () => {
    mocks.userProjects.mockRejectedValue(new Error('down'));
    await open();
    expect(document.querySelector('.chat-launch-project-note')?.textContent).toContain("Couldn't load your projects; pick a repository.");
    await act(async () => { buttonByText('Choose a repository').click(); });
    await act(async () => { buttonByText('acme/web').click(); });
    await typeAndSendAll('fix the login');
    expect(mocks.createProject.mock.calls[0][0].userProjectId).toBeUndefined();
  });

  it("opens New project on a typed name that matches nothing, makes nothing itself, and picks what the dialog made; Send makes its first checkout", async () => {
    mocks.createUserProject.mockReset();
    const dialogs: OpenNewProject[] = [];
    await act(async () => {
      root.render(<NewProjectContext.Provider value={o => { dialogs.push(o ?? {}); }}><NewChat /></NewProjectContext.Provider>);
    });
    await flush();
    await act(async () => { (document.querySelector('.chat-launch-ask .chat-compose-repo-btn') as HTMLButtonElement).click(); });
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Release notes');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    expect(dialogs.map(d => d.name)).toEqual(['Release notes']);
    expect(mocks.createUserProject).not.toHaveBeenCalled();
    // What the dialog made (NewProjectDialog.test.tsx covers making it): picked, with the cursor in the message.
    await act(async () => { dialogs[0].onCreated?.(up('up-notes', 'Release notes')); });
    await act(async () => { await new Promise(r => setTimeout(r, 5)); });
    expect(ask()).toBe('What are we doing in Release notes?');
    expect(document.activeElement).toBe(document.querySelector('textarea'));
    expect(mocks.createBox).not.toHaveBeenCalled();
    expect(mocks.createProject).not.toHaveBeenCalled();
    await typeAndSendAll('draft the notes');
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ name: 'release-notes', userProjectId: 'up-notes', repoUrl: null }));
  });

  it('remembers a project New project made, so a later New session opens on it', async () => {
    const dialogs: OpenNewProject[] = [];
    await act(async () => {
      root.render(<NewProjectContext.Provider value={o => { dialogs.push(o ?? {}); }}><NewChat /></NewProjectContext.Provider>);
    });
    await flush();
    await act(async () => { (document.querySelector('.chat-launch-ask .chat-compose-repo-btn') as HTMLButtonElement).click(); });
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Release notes');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    const made = up('up-notes', 'Release notes');
    await act(async () => { dialogs[0].onCreated?.(made); });
    expect(ask()).toBe('What are we doing in Release notes?');

    // Send clears the draft and the feed lists the new project after web: New session still opens on it.
    localStorage.removeItem('termag-chat-new-draft:u1');
    mocks.userProjects.mockResolvedValue([WEB, BOTH, SCRATCH, made]);
    await reopenLauncher();
    expect(pillText()).toBe('Release notes');
  });

  it('puts the cursor in the message once a project is picked', async () => {
    await open();
    await pickProject('My scratch');
    await act(async () => { await new Promise(r => setTimeout(r, 5)); });
    expect(document.activeElement).toBe(document.querySelector('textarea'));
  });

  it('keeps the picker, not first run, when every project is archived: they are restored from its search (Bugbot)', async () => {
    mocks.userProjects.mockResolvedValue([up('up-old', 'old', [repo('acme/old')], true)]);
    await act(async () => { root.render(<NewProjectContext.Provider value={() => {}}><NewChat /></NewProjectContext.Provider>); });
    await flush();
    expect(document.querySelector('.chat-first-project')).toBeNull();
    expect(pillText()).toBe('Pick a project');
    await act(async () => { (document.querySelector('.chat-launch-ask .chat-compose-repo-btn') as HTMLButtonElement).click(); });
    expect(document.querySelector('.chat-project-nomatch-title')?.textContent).toBe('Your projects are all archived');
  });

  it('shows the two ways to start in place of the sentence with no projects at all, and picks what the dialog made', async () => {
    mocks.userProjects.mockResolvedValue([]);
    const opened: OpenNewProject[] = [];
    await act(async () => { root.render(<NewProjectContext.Provider value={o => { opened.push(o ?? {}); }}><NewChat /></NewProjectContext.Provider>); });
    await flush();
    expect(document.querySelector('.chat-launch-ask')).toBeNull();
    expect(document.querySelector('.chat-first-project h2')?.textContent).toBe('Start your first project');
    await act(async () => { (document.querySelectorAll('.chat-first-project-start')[1] as HTMLButtonElement).click(); });
    expect(opened.map(o => o.kind)).toEqual(['empty']);
    await act(async () => { opened[0].onCreated?.(up('up-plan', 'Q4 planning')); });
    await act(async () => { await new Promise(r => setTimeout(r, 5)); });
    expect(document.querySelector('.chat-first-project')).toBeNull();
    expect(ask()).toBe('What are we doing in Q4 planning?');
    expect(document.activeElement).toBe(document.querySelector('textarea'));
  });

  it('reads Pick a project with none yet, and Send waits for one', async () => {
    mocks.userProjects.mockResolvedValue([]);
    await open();
    expect(pillText()).toBe('Pick a project');
    const input = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('.chat-compose-why')?.textContent).toBe('Pick a project, or start from a repository');
  });
});
