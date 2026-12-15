// @vitest-environment jsdom
// The sidebar's Projects view: its states and folds.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxRow } from '../../mobile/inbox';
import type { Project } from '../../types';
import { resetSidebarViewForTests, setSidebarView, SIDEBAR_VIEW_KEY } from '../../chat/sidebarView';
import { PROJECT_FOLDS_KEY } from '../../chat/sidebarGroups';
import { revealProject } from '../../chat/revealProject';
import { ChatChromeProvider } from './chatChrome';
import { ProjectsList } from './ProjectsList';
import { NewProjectContext } from './NewProjectHost';
import { statusKey } from '../../utils/statusKey';
import { sessionName } from '../../utils/sessionName';
import { chatsApi, teamProjectsApi, usageSpendApi, workstreamsApi } from '../../services/api';
import { resetSessionSpendForTests } from '../../usage/useSessionSpend';
import { snackbarQueue } from '@launchpad-ui/components';
import { useRailProjects } from '../../chat/sidebarRail';
import { chatLiveKey } from '../../chat/chatLiveStatus';
import { NOT_RUNNING_SECTION } from '../../chat/sidebarLayout';
import { resetUnfoldedRuns } from '../../chat/automationRunGroups';

// session-spend-enabled (T11b): off unless a test turns it on.
const spendMock = vi.hoisted(() => ({ on: false }));
// The person's boxes (services/boxFeed.ts): none unless a test lists some.
const boxesMock = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../../services/boxFeed', () => ({ boxFeed: { subscribe: () => () => {}, getSnapshot: () => boxesMock.list, reload: async () => {} } }));

interface ProjectsState {
  projects: Project[];
  statusMap?: Record<string, unknown>;
  projectsLoaded: boolean;
  projectsLoadFailed?: boolean;
  projectsRefreshFailed?: boolean;
  reloadProjects: () => Promise<void>;
}
let projectsState: ProjectsState;
vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ statusMap: {}, ...projectsState }) }));

const automationIndex = new Map<string, { timezone?: string }>();
// The simple UI's automations (chat/useAutomations.tsx): its pages and its list, off unless a test turns them on;
// automations-enabled; and whether the list asked for the automation index (useAutomationIndex's `wanted`).
const automationsMock = vi.hoisted(() => ({ pages: false, list: null as null | unknown[], flag: false, indexWanted: false }));
vi.mock('../../chat/automationRunGroups', async importOriginal => ({
  ...await importOriginal<typeof import('../../chat/automationRunGroups')>(),
  useAutomationIndex: (wanted: boolean) => { automationsMock.indexWanted = wanted; return automationIndex; },
}));
vi.mock('../../chat/useAutomations', () => ({
  useAutomationsEnabled: () => automationsMock.pages,
  useAutomations: () => ({ enabled: automationsMock.pages, list: automationsMock.list, error: null, reload: async () => {} }),
}));

const mocks = vi.hoisted(() => ({
  projectsOn: false,
  sessionIconsOn: false,
  userProjects: null as null | Array<{ id: string; name: string; archived: boolean; lastActiveAt: string; checkouts?: Array<{ sessions: number; archived: boolean }>; team?: boolean; role?: string; added?: { by: string | null } }>,
  teamOn: false,
  prs: null as unknown,
}));
vi.mock('../../flags', async importOriginal => {
  const actual = await importOriginal<typeof import('../../flags')>();
  return {
    ...actual,
    useFlag: <T,>(key: string, fallback: T) => (key === 'user-projects-enabled' ? mocks.projectsOn as T
      : key === 'project-icon-emoji-enabled' ? mocks.sessionIconsOn as T
      : key === 'automations-enabled' ? automationsMock.flag as T
      : key === 'chat-agents-panel-enabled' ? linksMock.agentsPanel as T
      : key === 'agent-processes-enabled' ? mocks.teamOn as T
      : key === 'session-spend-enabled' ? spendMock.on as T : fallback),
  };
});
vi.mock('../dashboard/useDashboardData', () => ({
  usePolled: () => ({ data: mocks.prs, loading: false, error: null, refresh: () => {} }),
}));

// The server's pins (chat/sessionPins.ts), and Archived as the bottom row's section, stand in here.
const pinned = vi.hoisted(() => ({
  pins: [] as Array<{ workstreamId: string; projectId: string; workstream: string; pinnedAt: string }>,
  pin: vi.fn(async () => true),
  unpin: vi.fn(async () => true),
  archived: 0,
  settled: true,
}));
vi.mock('../../chat/sessionPins', () => ({
  useSessionPins: () => ({
    enabled: mocks.projectsOn, pins: pinned.pins, settled: pinned.settled, failed: false, offOnServer: false,
    isPinned: (id: string | null | undefined) => pinned.pins.some(p => p.workstreamId === id),
    pin: pinned.pin, unpin: pinned.unpin, reload: async () => {},
  }),
}));
vi.mock('./ArchivedChats', async () => {
  const React = await import('react');
  return {
    ArchivedChats: ({ dock }: { dock?: { open: boolean; onCount: (n: number) => void; sessions?: React.ReactNode[] } }) => {
      const count = dock?.onCount;
      React.useEffect(() => { count?.(pinned.archived); }, [count]);
      return dock?.open ? React.createElement('ul', { className: 'archived-stub' }, ...(dock.sessions ?? [])) : null;
    },
  };
});

let rows: InboxRow[];
const spacesMock = vi.hoisted(() => ({ spaces: [] as Array<{ id: string; name: string; role: string }>, loaded: true }));
// The asks and spawns the sessions nest by (simpleData.tsx links).
const linksMock = vi.hoisted(() => ({
  links: [] as Array<{ projectId: string; workstream: string; parentProjectId: string; parentWorkstream: string }>,
  agentsPanel: false,
  setUnseen: vi.fn(),
}));
// The open chats' live statuses (chat/chatLiveStatus.ts), by chatLiveKey; empty unless a test sets one.
const liveMock = vi.hoisted(() => ({ map: new Map<string, { tone: string; text: string; preview: string | null }>() }));
const simpleData = () => ({
    items: { state: { items: [] }, open: () => {} }, rows, live: liveMock.map, setupOf: new Map(), links: linksMock.links, setUnseen: linksMock.setUnseen, unseen: new Set(), activeTab: null,
    spaces: { loaded: spacesMock.loaded, spaces: spacesMock.spaces, index: new Map(), current: true, colorOf: () => null },
    userProjects: { list: mocks.userProjects, failed: false, settled: true, reload: async () => {} },
  });
vi.mock('./simpleData', () => ({ useSimpleData: () => simpleData(), useSimpleDataIfAny: () => simpleData(), useProjectsDataIfAny: () => simpleData() }));

// Touched a minute ago, for the sessions Older (chat/sidebarLayout.ts) must leave where they are.
const JUST_NOW = new Date(Date.now() - 60_000).toISOString();

function project(id: string, repoKeys: string[], provider = 'claude-chat', lastActiveAt = '2026-11-10T12:00:00Z'): Project {
  return {
    id, name: id, archived: false, repoKeys, lastActiveAt,
    workstreams: [{ id: `${id}-main`, name: 'main', lastActiveAt: '2026-11-10T12:00:00Z' }],
    workflows: [{ id: `${id}-wf`, type: 'agent', provider, workstreamId: `${id}-main` }],
  } as unknown as Project;
}

function row(projectId: string, status: InboxRow['status'] = 'idle'): InboxRow {
  return {
    key: `${projectId}|main`, projectId, projectName: projectId, workstream: 'main', owner: 'ada', shared: false,
    provider: 'claude-chat', instanceId: 'box-1', kind: 'normal', pinned: false, status, waitingReason: null,
    updatedAt: '2026-11-10T12:00:00Z', message: null, contextTokens: null, rateLimited: null, review: null, ring: null, band: 'other',
  } as InboxRow;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.projectsOn = false;
  mocks.sessionIconsOn = false;
  mocks.userProjects = null;
  mocks.teamOn = false;
  automationsMock.pages = false;
  automationsMock.list = null;
  automationsMock.flag = false;
  automationsMock.indexWanted = false;
  resetUnfoldedRuns();
  mocks.prs = null;
  pinned.pins = [];
  pinned.archived = 0;
  pinned.settled = true;
  spacesMock.spaces = [];
  spacesMock.loaded = true;
  linksMock.links = [];
  linksMock.agentsPanel = false;
  boxesMock.list = [];
  pinned.pin.mockClear();
  localStorage.clear();
  resetSidebarViewForTests();
  // The fixture's sessions are days old: Older moves nothing unless a test asks it to.
  setSidebarView({ olderDays: 0 });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  rows = [row('termag'), row('scratch')];
  projectsState = {
    // termag was active last, so its group comes first.
    projects: [project('termag', ['example-org/termag'], 'claude-chat', '2026-11-10T12:30:00Z'), project('scratch', [], 'claude')],
    projectsLoaded: true,
    reloadProjects: vi.fn(async () => {}),
  };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  spendMock.on = false;
  resetSessionSpendForTests();
});

let at = '';
function Where() { const l = useLocation(); at = `${l.pathname}${l.search}`; return null; }

function show(path = '/') {
  act(() => root.render(
    <ChatChromeProvider value={{ mode: 'docked', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, refresh: true }}>
      <MemoryRouter initialEntries={[path]}><ProjectsList /><Where /></MemoryRouter>
    </ChatChromeProvider>,
  ));
}

const text = () => host.textContent ?? '';
// A group's name: today's head (flag off), or the redesign's (user-projects-enabled).
const groupNames = () => [...host.querySelectorAll('.chat-group-name, .pj-name')].map(n => n.textContent);
// A row's name: the tabs' own row (flag off), or a card's title (user-projects-enabled).
const rowNames = () => [...host.querySelectorAll('.chat-item .chat-item-name, .sc .sc-title')].map(n => n.textContent);
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === name)!;
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });

describe('ProjectsList, each session\'s own spend (T11b)', () => {
  it('shows each row its figure, and whose it is and since when in the row\'s own tip, in the list rows and in the cards, with one read (Devin on #2552)', async () => {
    spendMock.on = true;
    const read = vi.spyOn(usageSpendApi, 'sessions').mockResolvedValue({ 'termag-main': 12.3, 'scratch-main': 0 });
    rows = [{ ...row('termag'), workstreamId: 'termag-main' }, { ...row('scratch'), workstreamId: 'scratch-main' }];
    for (const cards of [false, true]) {
      mocks.projectsOn = cards;
      await act(async () => { show(); });
      await act(async () => {});
      const figures = [...host.querySelectorAll('.chat-row-spend')].map(e => e.textContent);
      expect(figures.sort()).toEqual(['$12', '–']);
      const link = [...host.querySelectorAll<HTMLElement>(cards ? 'a.sc' : 'a.chat-item')].find(a => a.textContent?.includes('$12'))!;
      // A bare "$12" on the row; its tip says it is that chat's, and since when.
      expect(link.getAttribute('data-tip')).toContain('This chat: $12 spent since ');
      expect(link.getAttribute('data-tip')).toContain(', its first day. An estimate at list prices');
    }
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRestore();
  });

  it('shows nothing while the flag is off, and asks nothing', async () => {
    const read = vi.spyOn(usageSpendApi, 'sessions');
    rows = [{ ...row('termag'), workstreamId: 'termag-main' }];
    await act(async () => { show(); });
    expect(host.querySelector('.chat-row-spend')).toBeNull();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });
});

describe('ProjectsList', () => {
  it('shows the loading row while the list loads, never "No sessions"', () => {
    projectsState = { ...projectsState, projects: [], projectsLoaded: false };
    rows = [];
    show();
    expect(text()).toContain('Loading…');
    expect(text()).not.toContain('No sessions');
  });

  it('says there are no sessions yet, with New session, once the list loads empty', () => {
    projectsState = { ...projectsState, projects: [] };
    rows = [];
    show();
    expect(text()).toContain('No sessions yet');
    expect(button('New session')).toBeTruthy();
    expect(text()).not.toContain('Loading…');
  });

  it("keeps the last list under a one-line alert when a refresh fails, and Retry reloads", () => {
    projectsState = { ...projectsState, projectsRefreshFailed: true };
    show();
    expect(text()).toContain("Couldn't refresh your sessions");
    expect(rowNames()).toEqual(['termag', 'scratch']);
    click(button('Retry'));
    expect(projectsState.reloadProjects).toHaveBeenCalledTimes(1);
  });

  it('shows the alert and Retry alone when no list ever loaded', () => {
    projectsState = { ...projectsState, projects: [], projectsLoaded: false, projectsLoadFailed: true };
    rows = [];
    show();
    expect(text()).toContain("Couldn't refresh your sessions");
    expect(button('Retry')).toBeTruthy();
    expect(text()).not.toContain('Loading…');
    expect(text()).not.toContain('No sessions yet');
    expect(groupNames()).toEqual([]);
  });

  it("says Nothing running when the filter hides every session, and its link turns the filter back on", () => {
    rows = [row('termag', 'not_running'), row('scratch', 'not_running')];
    setSidebarView({ show: 'projects', showIdle: false });
    show();
    expect(text()).toContain('Nothing running');
    expect(groupNames()).toEqual([]);
    const link = [...host.querySelectorAll('[role="link"], a')].find(a => a.textContent === "Show sessions that aren't running")!;
    click(link);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_KEY)!).showIdle).toBe(true);
    expect(groupNames()).toEqual(['termag', 'No repo']);
  });

  it('keeps a fold across a re-render and a reload, and still shows the open session', () => {
    show();
    click(host.querySelector('[data-group="repos:example-org/termag"] .chat-group-toggle')!);
    expect(rowNames()).toEqual(['scratch']);
    rows = [row('termag'), row('scratch'), { ...row('scratch'), key: 'scratch|two', workstream: 'two' }];
    show();
    expect(host.querySelector('[data-group="repos:example-org/termag"]')?.hasAttribute('data-folded')).toBe(true);
    expect(JSON.parse(localStorage.getItem(PROJECT_FOLDS_KEY)!)).toEqual({ 'repos:example-org/termag': true });
    act(() => root.unmount());
    root = createRoot(host);
    show('/p/termag');
    expect(rowNames()).toContain('termag');
    expect(host.querySelector('.chat-item.active')?.getAttribute('aria-current')).toBe('page');
  });

  it("names an untitled automation run by its automation and the run's time in the automation's zone", () => {
    automationIndex.set('nightly', { timezone: 'America/Los_Angeles' });
    rows = [{ ...row('nightly'), key: 'nightly|run-20261110-0900', workstream: 'run-20261110-0900', kind: 'automation' }];
    projectsState = { ...projectsState, projects: [project('nightly', [])] };
    localStorage.setItem(PROJECT_FOLDS_KEY, JSON.stringify({ automations: false }));
    show();
    // 09:00 UTC is 01:00 in Los Angeles in November, as Tabs says.
    expect(rowNames()).toEqual([expect.stringMatching(/^nightly · .*01:00/)]);
    automationIndex.clear();
  });

  describe('Automations lists automations, not runs', () => {
    const runRow = (projectId: string, workstream: string, status: InboxRow['status'] = 'idle'): InboxRow =>
      ({ ...row(projectId, status), key: `${projectId}|${workstream}`, workstream, workstreamId: `${projectId}-${workstream}`, kind: 'automation' } as InboxRow);
    // Half-hourly, as a babysitter: twelve runs, 10:00 to 15:30.
    const babysitter = () => Array.from({ length: 12 }, (_, i) => runRow('babysitter', `run-20261116-${String(10 + Math.floor(i / 2)).padStart(2, '0')}${i % 2 ? '30' : '00'}`)).reverse();
    const automation = (projectId: string, over: Record<string, unknown> = {}) => ({
      id: `a-${projectId}`, projectId, projectName: projectId, schedule: '*/30 * * * *', timezone: 'UTC', enabled: true, pausedReason: null,
      nextRunAt: null, lastRun: null, archived: false, owner: true, ...over,
    });
    const dockButton = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.sb-dock button')].find(b => b.getAttribute('aria-label')?.startsWith(name));
    const section = () => host.querySelector('[data-dock="automations"]');
    const titles = () => [...(section()?.querySelectorAll('.sc .sc-title') ?? [])].map(n => n.childNodes[0]?.textContent);
    const card = (name: string) => [...(section()?.querySelectorAll<HTMLAnchorElement>('.sc') ?? [])].find(a => a.querySelector('.sc-title')?.childNodes[0]?.textContent === name);

    beforeEach(() => {
      mocks.projectsOn = true;
      automationsMock.pages = true;
      automationsMock.list = [automation('babysitter')];
      projectsState = { ...projectsState, projects: [project('termag', ['example-org/termag']), project('babysitter', ['example-org/observability'])] };
      rows = [row('termag'), ...babysitter()];
    });

    it("is one card per automation, with its schedule and runs; the bottom row's count is automations", () => {
      show();
      expect(dockButton('Automations')?.getAttribute('aria-label')).toBe('Automations, 1');
      click(dockButton('Automations')!);
      expect(titles()).toEqual(['babysitter']);
      expect(card('babysitter')?.querySelector('.sc-detail')?.textContent).toBe(' · every 30 min · 12 runs');
      // No run is a card of its own, here or in the list.
      expect(rowNames().filter(n => n?.includes('Mon'))).toEqual([]);
    });

    it("opens the automation's page, the simple UI's, else the full UI's", () => {
      show();
      click(dockButton('Automations')!);
      expect(card('babysitter')?.getAttribute('href')).toBe('/automations/babysitter');
      expect(card('babysitter')?.getAttribute('data-tip')).toMatch(/Its last run finished/);
      automationsMock.pages = false;
      show();
      expect(card('babysitter')?.getAttribute('href')).toBe('/labs/automations/babysitter');
    });

    it('shows its newest runs under it, newest first and named by when they ran, then Show all on its page', () => {
      show();
      click(dockButton('Automations')!);
      const chevron = section()!.querySelector<HTMLButtonElement>('button[aria-label="Show the runs of babysitter"]')!;
      click(chevron);
      const runs = [...section()!.querySelectorAll('.sc .sc-title')].slice(1).map(n => n.textContent);
      expect(runs).toHaveLength(10);
      expect(runs[0]).toMatch(/15:30/);
      expect(runs[1]).toMatch(/15:00/);
      // Under its automation a run isn't called by the automation's name.
      expect(runs[0]).not.toMatch(/babysitter/);
      expect(section()!.querySelector('.sb-runs-all')?.textContent).toBe('Show all 12 runs');
      click(section()!.querySelector('button[aria-label="Hide the runs of babysitter"]')!);
      expect(titles()).toEqual(['babysitter']);
    });

    it('marks a working run on its card and on the folded button', () => {
      rows = [row('termag'), runRow('babysitter', 'run-20261116-1630', 'working'), ...babysitter()];
      show();
      expect(dockButton('Automations')?.hasAttribute('data-live')).toBe(true);
      expect(dockButton('Automations')?.getAttribute('aria-label')).toBe('Automations, 1, a run is working');
      click(dockButton('Automations')!);
      expect(card('babysitter')?.dataset.state).toBe('working');
      expect(card('babysitter')?.querySelector('.sc-detail')?.textContent).toBe(' · every 30 min · 1 running · 13 runs');
      expect(card('babysitter')?.getAttribute('data-tip')).toMatch(/A run is working/);
    });

    it("leaves a run that needs you in Needs you, and says a paused automation is at rest", () => {
      automationsMock.list = [automation('babysitter', { pausedReason: 'consecutive_failures' })];
      rows = [row('termag'), { ...runRow('babysitter', 'run-20261116-1630', 'waiting'), waitingReason: 'user_input' } as InboxRow, ...babysitter()];
      show();
      expect(groupNames()[0]).toBe('Needs you');
      expect(host.querySelector('[data-group="needs-you"] .sc-title')?.textContent).toMatch(/^babysitter · .*16:30/);
      click(dockButton('Automations')!);
      expect(card('babysitter')?.dataset.state).toBe('off');
      expect(card('babysitter')?.getAttribute('data-tip')).toContain('The scheduler paused it: it kept failing. Resume clears the pause.');
      expect(card('babysitter')?.querySelector('.sc-detail')?.textContent).toBe(' · paused: kept failing · 13 runs');
      // Show all says the same count as the card: its page has every run (Bugbot, #1966).
      click(section()!.querySelector('button[aria-label="Show the runs of babysitter"]')!);
      expect(section()!.querySelector('.sb-runs-all')?.textContent).toBe('Show all 13 runs');
    });

    it("has Show its runs and Hide its runs in its menu, for a phone's long press", async () => {
      show();
      click(dockButton('Automations')!);
      const item = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent?.includes(text));
      await act(async () => { card('babysitter')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      expect([...document.querySelectorAll('[role="menuitem"]')].map(i => i.textContent)).toEqual(['Open', 'Open in new browser tab', 'Show its runs']);
      await act(async () => { item('Show its runs')!.click(); });
      expect(titles()).toHaveLength(11);
      await act(async () => { card('babysitter')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      await act(async () => { item('Hide its runs')!.click(); });
      expect(titles()).toEqual(['babysitter']);
    });

    it("reads the automations before any run when the simple UI's list is off", () => {
      automationsMock.pages = false;
      automationsMock.flag = true;
      rows = [row('termag')];
      automationIndex.set('weekly', automation('weekly', { schedule: '0 9 * * 1' }));
      show();
      expect(automationsMock.indexWanted).toBe(true);
      click(dockButton('Automations')!);
      expect(titles()).toEqual(['weekly']);
      expect(card('weekly')?.getAttribute('href')).toBe('/labs/automations/weekly');
      automationIndex.clear();
      // Not for someone without automations, and not with the flag off.
      automationsMock.flag = false;
      show();
      expect(automationsMock.indexWanted).toBe(false);
    });

    it('nests what a run started under that run, once, and counts it as no run (Bugbot, #1966)', () => {
      const ask = { ...runRow('babysitter', 'ask-t1'), sessionTitle: 'Check the flaky test' } as InboxRow;
      rows = [row('termag'), ...babysitter(), ask];
      linksMock.links = [{ projectId: 'babysitter', workstream: 'ask-t1', parentProjectId: 'babysitter', parentWorkstream: 'run-20261116-1530' }];
      show('/p/babysitter?ws=run-20261116-1530');
      click(dockButton('Automations')!);
      expect(card('babysitter')?.querySelector('.sc-detail')?.textContent).toBe(' · every 30 min · 12 runs');
      const shown = titles();
      expect(shown.filter(t => t === 'Check the flaky test')).toHaveLength(1);
      // Right under the run that started it.
      expect(shown.slice(0, 3)).toEqual(['babysitter', expect.stringMatching(/15:30/), 'Check the flaky test']);
      expect(section()!.querySelector('.sb-runs-all')?.textContent).toBe('Show all 12 runs');
    });

    it('put away, shows only the session on screen under its automation, not its whole run (Bugbot, #1966)', () => {
      const ask = { ...runRow('babysitter', 'ask-t1'), sessionTitle: 'Check the flaky test' } as InboxRow;
      rows = [row('termag'), ...babysitter(), ask];
      linksMock.links = [{ projectId: 'babysitter', workstream: 'ask-t1', parentProjectId: 'babysitter', parentWorkstream: 'run-20261116-1530' }];
      show('/p/babysitter?ws=ask-t1');
      expect(titles()).toEqual(['babysitter', 'Check the flaky test']);
    });

    it('lists an automation before its first run', () => {
      automationsMock.list = [automation('babysitter'), automation('weekly', { schedule: '0 9 * * 1' })];
      show();
      expect(dockButton('Automations')?.getAttribute('aria-label')).toBe('Automations, 2');
      click(dockButton('Automations')!);
      expect(titles()).toEqual(['babysitter', 'weekly']);
      expect(card('weekly')?.querySelector('.sc-detail')?.textContent).toMatch(/no runs yet$/);
    });

    it('put away, still shows the run on screen under its automation, and the automation whose page is open', () => {
      show('/p/babysitter?ws=run-20261116-1300');
      expect(titles()).toEqual(['babysitter', expect.stringMatching(/13:00/)]);
      act(() => root.unmount());
      root = createRoot(host);
      const scroll = vi.fn();
      Element.prototype.scrollIntoView = scroll;
      show('/automations/a-babysitter');
      expect(titles()).toEqual(['babysitter']);
      expect(card('babysitter')?.getAttribute('aria-current')).toBe('page');
      // Brought into view, as the open session's card is (Bugbot, #1966).
      expect(scroll.mock.contexts.some(el => (el as Element).closest?.('[data-dock="automations"]'))).toBe(true);
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    });

    it("tells a screen reader its head's count is automations", () => {
      automationsMock.list = [automation('babysitter'), automation('weekly', { schedule: '0 9 * * 1' })];
      show();
      click(dockButton('Automations')!);
      expect(section()!.querySelector('.pj-head .chat-sr')?.textContent).toBe(', 2 automations');
    });

    it('keeps the run list as it was with the flag off', () => {
      mocks.projectsOn = false;
      localStorage.setItem(PROJECT_FOLDS_KEY, JSON.stringify({ automations: false }));
      show();
      expect(rowNames().filter(n => n?.startsWith('babysitter ·'))).toHaveLength(12);
    });
  });

  it('gives each group its own list id, however alike their repositories read', () => {
    rows = [row('a'), row('b')];
    projectsState = { ...projectsState, projects: [project('a', ['foo-bar/baz']), project('b', ['foo/bar-baz'])] };
    show();
    const ids = [...host.querySelectorAll('.chat-group-list')].map(l => l.id);
    expect(new Set(ids).size).toBe(2);
    for (const t of host.querySelectorAll('.chat-group-toggle')) expect(ids).toContain(t.getAttribute('aria-controls'));
  });

  it('scrolls the open session into view once its row arrives, after a reload', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    rows = [];
    projectsState = { ...projectsState, projects: [], projectsLoaded: false };
    show('/p/termag');
    expect(scroll).not.toHaveBeenCalled();
    rows = [row('termag'), row('scratch')];
    projectsState = { ...projectsState, projects: [project('termag', ['example-org/termag']), project('scratch', [])], projectsLoaded: true };
    show('/p/termag');
    expect(scroll).toHaveBeenCalledTimes(1);
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("tags a session Lab's agent pane drives, and links every row to its chat", () => {
    show();
    const scratch = [...host.querySelectorAll('.chat-item')].find(a => a.querySelector('.chat-item-name')?.textContent === 'scratch')!;
    expect(scratch.querySelector('.chat-item-tag')?.textContent).toBe('Lab');
    expect(scratch.getAttribute('href')).toBe('/p/scratch');
    const termag = [...host.querySelectorAll('.chat-item')].find(a => a.querySelector('.chat-item-name')?.textContent === 'termag')!;
    expect(termag.querySelector('.chat-item-tag')).toBeNull();
  });
});

describe('ProjectsList under user-projects-enabled', () => {
  const withProject = (p: Project, userProjectId: string) => ({ ...p, userProjectId }) as Project;
  // New project's host (NewProjectHost.tsx), as ChatApp has it: the row opens its dialog.
  function showWithNewProject(open: () => void) {
    act(() => root.render(
      <ChatChromeProvider value={{ mode: 'docked', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, refresh: true }}>
        <NewProjectContext.Provider value={open}><MemoryRouter initialEntries={['/']}><ProjectsList /><Where /></MemoryRouter></NewProjectContext.Provider>
      </ChatChromeProvider>,
    ));
  }
  const pr = (projectId: string, number: number, mergedAt: string | null = null) => ({
    kind: 'pr', repo: 'example-org/termag', number, mergedAt, workstream: { projectId, workstream: 'main' },
  });

  beforeEach(() => {
    mocks.projectsOn = true;
    projectsState = {
      ...projectsState,
      projects: [withProject(project('termag', ['example-org/termag'], 'claude-chat', '2026-11-10T12:30:00Z'), 'up-t'), project('scratch', [], 'claude')],
    };
  });

  it('ends the projects with a quiet New project row that opens the dialog', () => {
    const open = vi.fn();
    showWithNewProject(open);
    const row = host.querySelector<HTMLButtonElement>('.sb-new-project button')!;
    expect(row.textContent?.trim()).toBe('New project');
    // After the last project's group, before the bottom row.
    const items = [...host.querySelectorAll('.chat-projects > li')];
    const at = items.findIndex(li => li.classList.contains('sb-new-project'));
    expect(items.slice(0, at).some(li => li.classList.contains('chat-group'))).toBe(true);
    expect(items.slice(at + 1).some(li => li.matches('.chat-group:not(.sb-archived)'))).toBe(false);
    click(row);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('has no New project row without the dialog (outside its host)', () => {
    show();
    expect(host.querySelector('.sb-new-project')).toBeNull();
  });

  it("keeps the repository sets' names until the projects are read, then names the groups by project", () => {
    show();
    expect(groupNames()).toEqual(['termag', 'No repo']);
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    show();
    expect(groupNames()).toEqual(['Termag web', 'No repo']);
    expect(host.querySelector('[data-group="userproject:up-t"]')).toBeTruthy();
  });

  it('shows a project with no sessions yet as its head alone, which starts a session in it', () => {
    mocks.userProjects = [
      { id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' },
      { id: 'up-new', name: 'Brand new', archived: false, lastActiveAt: '2026-11-10T11:00:00Z' },
      { id: 'up-old', name: 'Put away', archived: true, lastActiveAt: '2026-11-10T13:00:00Z' },
    ];
    show();
    expect(groupNames()).toEqual(['Termag web', 'No repo', 'Brand new']);
    const fresh = host.querySelector('[data-group="userproject:up-new"]')!;
    // No "No sessions yet" row and no count: the head says it to a screen reader. Its + is with the head's other
    // controls, shown on hover or focus in the same place, not a resting mark that moves when they show.
    expect(fresh.querySelector('.pj-head')?.hasAttribute('data-empty')).toBe(true);
    expect(fresh.querySelector('.pj-count')).toBeNull();
    expect(fresh.querySelector('.pj-over [aria-label="New session in Brand new"]')).toBeTruthy();
    expect(fresh.querySelector('.pj-fold')?.textContent).toContain('no sessions yet: start one');
    expect(fresh.textContent).not.toContain('New session here');
    click(fresh.querySelector('.pj-fold')!);
    expect(at).toBe('/new?project=up-new');
    // A fold kept from before (an empty project has nothing to fold) doesn't take that away.
    localStorage.setItem(PROJECT_FOLDS_KEY, JSON.stringify({ 'userproject:up-new': true }));
    act(() => root.unmount());
    root = createRoot(host);
    show();
    const kept = host.querySelector('[data-group="userproject:up-new"]')!;
    expect(kept.querySelector('.pj-head')?.hasAttribute('data-empty')).toBe(true);
    expect(kept.querySelector('.pj-chev')).toBeNull();
    click(kept.querySelector('.pj-fold')!);
    expect(at).toBe('/new?project=up-new');
  });

  it('puts team projects in a section of their own after the person\'s, marked, with a "new" dot until opened (T9)', async () => {
    mocks.teamOn = true;
    mocks.userProjects = [
      { id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' },
      { id: 'up-team', name: 'Team thing', archived: false, lastActiveAt: '2026-11-10T13:00:00Z', team: true, role: 'editor', added: { by: 'Alice' } },
    ];
    const seen = vi.spyOn(teamProjectsApi, 'seen').mockResolvedValue({});
    show();
    expect(groupNames()).toEqual(['Termag web', 'No repo', 'Team thing']);
    const head = host.querySelector('.sb-team-head')!;
    expect(head.textContent).toBe('Team projects');
    expect(head.nextElementSibling?.getAttribute('data-group')).toBe('userproject:up-team');
    const team = host.querySelector('[data-group="userproject:up-team"]')!;
    expect(team.querySelector('.pj-team')).toBeTruthy();
    expect(team.querySelector('.pj-added')?.getAttribute('data-tip')).toBe('New: Alice added you');
    expect(team.querySelector('.pj-fold')?.textContent).toContain('team project, new: alice added you');
    expect(host.querySelector('[data-group="userproject:up-t"] .pj-team')).toBeNull();
    await act(async () => { click(team.querySelector('.pj-fold')!); });
    expect(seen).toHaveBeenCalledWith('up-team');
    // Without agent-processes-enabled it's a plain project, in its place.
    mocks.teamOn = false;
    show();
    expect(groupNames()).toEqual(['Team thing', 'Termag web', 'No repo']);
    expect(host.querySelector('.sb-team-head, .pj-team, .pj-added')).toBeNull();
    seen.mockRestore();
  });

  it("marks a new team project seen from its + too, and again after someone adds the person back (Bugbot)", async () => {
    mocks.teamOn = true;
    const team = (added: boolean) => [{ id: 'up-team', name: 'Team thing', archived: false, lastActiveAt: '2026-11-10T13:00:00Z', team: true, role: 'editor', ...(added ? { added: { by: 'Alice' } } : {}) }];
    mocks.userProjects = team(true);
    const seen = vi.spyOn(teamProjectsApi, 'seen').mockResolvedValue({});
    show();
    const plus = () => host.querySelector<HTMLElement>('[data-group="userproject:up-team"] [aria-label="New session in Team thing"]')!;
    await act(async () => { click(plus()); });
    expect(seen).toHaveBeenCalledTimes(1);
    // Seen, then removed and added back: new again, and marked seen again.
    mocks.userProjects = team(false);
    show();
    mocks.userProjects = team(true);
    show();
    await act(async () => { click(host.querySelector('[data-group="userproject:up-team"] .pj-fold')!); });
    expect(seen).toHaveBeenCalledTimes(2);
    seen.mockRestore();
  });

  it("doesn't call a project with sessions empty while the project list hasn't put them under it", () => {
    projectsState = { ...projectsState, projects: [project('termag', ['example-org/termag'], 'claude-chat', '2026-11-10T12:30:00Z'), project('scratch', [], 'claude')] };
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z', checkouts: [{ sessions: 1, archived: false }] }];
    show();
    expect(groupNames()).toEqual(['termag', 'No repo']);
    expect(host.querySelector('.pj-head[data-empty]')).toBeNull();
  });

  it("offers projects without sessions instead of the empty list's New session", () => {
    rows = [];
    projectsState = { ...projectsState, projects: [] };
    mocks.userProjects = [{ id: 'up-new', name: 'Brand new', archived: false, lastActiveAt: '2026-11-10T11:00:00Z' }];
    show();
    expect(groupNames()).toEqual(['Brand new']);
    expect(host.querySelector('.chat-projects-empty')).toBeNull();
  });

  it("shows a project's open PRs, and the count opens the session with one", () => {
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    mocks.prs = { connected: true, lanes: [{ id: 'mine', label: 'Mine', rows: [pr('termag', 1), pr('termag', 2), pr('termag', 3, '2026-11-10T10:00:00Z')] }] };
    show();
    const head = host.querySelector('[data-group="userproject:up-t"] .pj-head')!;
    const count = head.querySelector<HTMLButtonElement>('.chat-group-prs')!;
    expect(count.textContent).toBe('2 PRs');
    expect(count.getAttribute('aria-label')).toBe('2 PRs open in Termag web: open the latest session with one');
    click(count);
    expect(at).toBe('/p/termag');
    expect(host.querySelector('[data-group="no-repo"] .chat-group-prs')).toBeNull();
  });

  it("unfolds, shows and focuses a project's group when the header reveals it", async () => {
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    localStorage.setItem(PROJECT_FOLDS_KEY, JSON.stringify({ 'userproject:up-t': true }));
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    show();
    expect(host.querySelector('[data-group="userproject:up-t"]')?.hasAttribute('data-folded')).toBe(true);
    await act(async () => { revealProject('up-t'); });
    const group = host.querySelector('[data-group="userproject:up-t"]')!;
    expect(group.hasAttribute('data-folded')).toBe(false);
    expect(document.activeElement).toBe(group.querySelector('.chat-projects-fold'));
    expect(scroll).toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(PROJECT_FOLDS_KEY)!)).toEqual({ 'userproject:up-t': false });
    // One with no group to show does nothing.
    await act(async () => { revealProject('up-gone'); });
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('takes a reveal sent before it was shown (the header switched the sidebar from Tabs)', () => {
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    localStorage.setItem(PROJECT_FOLDS_KEY, JSON.stringify({ 'userproject:up-t': true }));
    revealProject('up-t');
    show();
    const group = host.querySelector('[data-group="userproject:up-t"]')!;
    expect(group.hasAttribute('data-folded')).toBe(false);
    expect(document.activeElement).toBe(group.querySelector('.chat-projects-fold'));
  });

  it("gives a project's head its menu, from its ⋯ or a right click, and a repository set's none", async () => {
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    show();
    const head = host.querySelector('[data-group="userproject:up-t"] .pj-head')!;
    expect(head.querySelector('.chat-project-menu')?.getAttribute('aria-label')).toBe('Options for Termag web');
    expect(host.querySelector('[data-group="no-repo"] .chat-project-menu')).toBeNull();
    await act(async () => { head.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    expect([...document.querySelectorAll('[role="menuitem"]')].map(i => i.querySelector('[slot="label"]')?.textContent))
      .toEqual(['New session here', 'Project settings…', 'Archive project…']);
  });

  it("keeps a project's dialog open when its group goes away (an archive takes it)", async () => {
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    show();
    const head = host.querySelector('[data-group="userproject:up-t"] .pj-head')!;
    await act(async () => { head.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    await act(async () => { ([...document.querySelectorAll('[role="menuitem"]')][1] as HTMLElement).click(); });
    expect(document.querySelector('.chat-ps-dialog')).toBeTruthy();
    // A settings row opens its own dialog in the settings' place (ProjectDialogs' onSwitch).
    await act(async () => { ([...document.querySelectorAll<HTMLButtonElement>('.chat-ps-dialog button')].find(b => b.textContent === 'Rename…')!).click(); });
    expect(document.querySelector('.chat-ps-dialog')).toBeNull();
    expect(document.querySelector('.chat-project-dialog')).toBeTruthy();
    // The project archived: its group is gone, the dialog stays.
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: true, lastActiveAt: '2026-11-10T12:30:00Z' }];
    show();
    expect(host.querySelector('[data-group="userproject:up-t"]')).toBeNull();
    expect(document.querySelector('.chat-project-dialog')).toBeTruthy();
  });

  describe('Pinned, Older and the bottom row (chat/sidebarLayout.ts)', () => {
    const ws = (projectId: string, workstream: string, status: InboxRow['status'] = 'not_running') =>
      ({ ...row(projectId, status), key: `${projectId}|${workstream}`, workstream, workstreamId: `t-${workstream}` });
    // main was touched just now; a, b and c days ago.
    const termag = () => ({ ...project('termag', ['example-org/termag'], 'claude-chat', '2026-11-10T12:30:00Z'), userProjectId: 'up-t',
      workstreams: ['main', 'a', 'b', 'c'].map(name => ({ id: `t-${name}`, name, lastActiveAt: name === 'main' ? JUST_NOW : '2026-11-01T12:00:00Z' })) }) as unknown as Project;

    beforeEach(() => {
      mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
      projectsState = { ...projectsState, projects: [termag()] };
      rows = [ws('termag', 'main', 'working'), ws('termag', 'a'), ws('termag', 'b'), ws('termag', 'c')];
      setSidebarView({ olderDays: 3 });
    });
    const group = (key = 'userproject:up-t') => host.querySelector(`[data-group="${key}"]`)!;
    const names = (key?: string) => [...(group(key)?.querySelectorAll('.sc .sc-title') ?? [])].map(n => n.textContent);
    const dockButton = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.sb-dock button')].find(b => b.getAttribute('aria-label')?.startsWith(name));

    it("moves what you haven't touched in 3 days to Older, behind its button in the bottom row", () => {
      show();
      expect(names()).toEqual(['termag']);
      // A head counts what it lists.
      expect(group().querySelector('.pj-count')?.textContent).toBe('1');
      expect(dockButton('Older')?.getAttribute('aria-label')).toBe('Older, 3');
      expect(host.querySelector('[data-dock="older"]')).toBeNull();
    });

    it("goes by how recently a session was active, not when it was started: one used today stays, a box parking moves nothing out", () => {
      const fiveAgo = new Date(Date.now() - 5 * 60_000).toISOString();
      const own = (r: InboxRow) => [statusKey(r.instanceId, sessionName(r.owner, r.projectName, 'agent', r.workstream)), { status: r.status, updatedAt: r.updatedAt }];
      // All three started on 11-01. a finished a turn five minutes ago; b's box parked five minutes ago, its last
      // turn on 11-01; c has no status of its own.
      const a = { ...ws('termag', 'a', 'idle'), updatedAt: fiveAgo, statusSince: fiveAgo, stoppedAt: fiveAgo };
      const b = { ...ws('termag', 'b'), updatedAt: fiveAgo, statusSince: fiveAgo, stoppedAt: '2026-11-01T13:00:00Z' };
      rows = [ws('termag', 'main', 'working'), a, b, ws('termag', 'c')];
      projectsState = { ...projectsState, statusMap: Object.fromEntries([a, b].map(own)) };
      show();
      expect(names()).toEqual(['termag', 'a']);
      expect(dockButton('Older')?.getAttribute('aria-label')).toBe('Older, 2');
      click(dockButton('Older')!);
      expect(names('older')).toEqual(['b', 'c']);
    });

    it('keeps a session out of Older while an ask it started, out of the list, was active lately (chat-agents-panel-enabled, Bugbot)', () => {
      const fiveAgo = new Date(Date.now() - 5 * 60_000).toISOString();
      const own = (r: InboxRow) => [statusKey(r.instanceId, sessionName(r.owner, r.projectName, 'agent', r.workstream)), { status: r.status, updatedAt: r.updatedAt }];
      // a's ask (c) finished a turn five minutes ago; a and b haven't been touched since 11-01.
      const c = { ...ws('termag', 'c', 'idle'), updatedAt: fiveAgo, statusSince: fiveAgo, stoppedAt: fiveAgo };
      rows = [ws('termag', 'main', 'working'), ws('termag', 'a'), ws('termag', 'b'), c];
      projectsState = { ...projectsState, statusMap: Object.fromEntries([c].map(own)) };
      linksMock.links = [{ projectId: 'termag', workstream: 'c', parentProjectId: 'termag', parentWorkstream: 'a' }];
      linksMock.agentsPanel = true;
      show();
      expect(names()).toEqual(['termag', 'a']);
      click(dockButton('Older')!);
      expect(names('older')).toEqual(['b']);
    });

    it('opens Older at the end of the list from its button, and keeps it open in this browser', () => {
      show();
      click(dockButton('Older')!);
      expect(names('older')).toEqual(['a', 'b', 'c']);
      expect(group('older').querySelector('.pj-name')?.textContent).toBe('Older');
      expect(JSON.parse(localStorage.getItem('termag.chat.sidebarDock')!)).toEqual(['older']);
      act(() => root.unmount());
      root = createRoot(host);
      show();
      expect(names('older')).toHaveLength(3);
      // Its head puts it away again.
      click(group('older').querySelector('.pj-fold')!);
      expect(host.querySelector('[data-dock="older"]')).toBeNull();
    });

    it('never moves the session on screen, and moves nothing after Never', () => {
      show('/p/termag?ws=b');
      expect(names()).toHaveLength(2);
      expect(dockButton('Older')?.getAttribute('aria-label')).toBe('Older, 2');
      setSidebarView({ olderDays: 0 });
      show();
      expect(names()).toHaveLength(4);
      expect(dockButton('Older')).toBeUndefined();
    });

    it("keeps today's list with the flag off: no Older, no bottom row", () => {
      mocks.projectsOn = false;
      show();
      expect(host.querySelector('.sb-dock')).toBeNull();
      expect(host.querySelectorAll('.chat-item')).toHaveLength(4);
    });

    it("puts pins above Needs you, in the server's order, and a pinned session never in Older", () => {
      pinned.pins = [
        { workstreamId: 't-c', projectId: 'termag', workstream: 'c', pinnedAt: '2026-11-13T10:00:00Z' },
        { workstreamId: 't-a', projectId: 'termag', workstream: 'a', pinnedAt: '2026-11-13T11:00:00Z' },
      ];
      rows = [...rows, { ...ws('termag', 'q', 'waiting'), waitingReason: 'approval' }];
      show();
      expect(groupNames().slice(0, 2)).toEqual(['Pinned', 'Needs you']);
      expect([...group('pinned').querySelectorAll('.sc')].map(c => c.getAttribute('href'))).toEqual(['/p/termag?ws=c', '/p/termag?ws=a']);
      expect(dockButton('Older')?.getAttribute('aria-label')).toBe('Older, 1');
    });

    it('waits for the server\'s pins before placing anything, so nothing jumps into Pinned', () => {
      pinned.settled = false;
      show();
      expect(text()).toContain('Loading…');
      expect(host.querySelector('.sc')).toBeNull();
      // Nor the empty states beside it, with nothing listed at all.
      rows = [];
      projectsState = { ...projectsState, projects: [] };
      mocks.userProjects = [];
      show();
      expect(text()).toContain('Loading…');
      expect(text()).not.toContain('No sessions yet');
      pinned.settled = true;
      show();
      expect(text()).toContain('No sessions yet');
      expect(host.querySelector('.sb-dock')).toBeNull();
    });

    it("pins and unpins from a card's menu", async () => {
      show();
      const card = () => [...host.querySelectorAll('.sc-li')].find(li => li.querySelector('.sc')?.getAttribute('href') === '/p/termag')!;
      await act(async () => { card().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      const item = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent?.includes(text));
      await act(async () => { item('Pin to top')!.click(); });
      expect(pinned.pin).toHaveBeenCalledWith({ workstreamId: 't-main', projectId: 'termag', workstream: 'main' });
      pinned.pins = [{ workstreamId: 't-main', projectId: 'termag', workstream: 'main', pinnedAt: '2026-11-13T10:00:00Z' }];
      show();
      await act(async () => { card().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      await act(async () => { item('Unpin')!.click(); });
      expect(pinned.unpin).toHaveBeenCalledWith('t-main');
    });

    it('moves Shared with me, Automations and Archived to the bottom row, each opening its section', () => {
      pinned.archived = 2;
      rows = [...rows, { ...ws('peter', 'main', 'idle'), shared: true, owner: 'peter' }];
      projectsState = { ...projectsState, projects: [termag(), project('peter', ['example-org/termag'])] };
      show();
      expect(host.querySelector('[data-project-group="shared"]')).toBeNull();
      expect(dockButton('Shared with me')?.getAttribute('aria-label')).toBe('Shared with me, 1');
      expect(dockButton('Archived')?.getAttribute('aria-label')).toBe('Archived, 2');
      click(dockButton('Archived')!);
      expect(host.querySelector('[data-dock="archived"] .pj-name')?.textContent).toBe('Archived');
      // Its head lists nothing itself (ArchivedRows does), so nothing of it is "up in Needs you".
      expect(host.querySelector('[data-dock="archived"] .pj-head .chat-sr')?.textContent).toBe(', 2 archived');
      expect(host.querySelector('.archived-stub')).toBeTruthy();
      click(dockButton('Shared with me')!);
      expect(host.querySelector('[data-dock="shared"] .sc')).toBeTruthy();
    });

    it('groups by Status: Working and Idle in their colours, with Pinned and Needs you as they are, and Not running in the bottom row', () => {
      setSidebarView({ olderDays: 0, groupBy: 'status' });
      rows = [ws('termag', 'main', 'working'), ws('termag', 'a', 'idle'), ws('termag', 'b'), { ...ws('termag', 'q', 'waiting'), waitingReason: 'approval' }];
      show();
      expect(groupNames()).toEqual(['Needs you', 'Working', 'Idle']);
      expect([...host.querySelectorAll('.pj-head')].map(h => h.getAttribute('data-tone'))).toEqual(['needs', 'working', 'idle']);
      expect(names('status:recent')).toEqual(['a']);
    });

    // : a working ask sat alone at the top of Working, cut off from its idle parent in Idle.
    it('groups by Status with a session and what it started together, nested, in the most active section', () => {
      setSidebarView({ olderDays: 0, groupBy: 'status' });
      rows = [ws('termag', 'main', 'idle'), ws('termag', 'a', 'working'), ws('termag', 'b', 'idle'), ws('termag', 'c', 'idle')];
      linksMock.links = ['a', 'b'].map(w => ({ projectId: 'termag', workstream: w, parentProjectId: 'termag', parentWorkstream: 'main' }));
      show();
      expect(groupNames()).toEqual(['Working', 'Idle']);
      const cards = (key: string) => [...group(key).querySelectorAll<HTMLElement>('.sc-wrap')]
        .map(w => `${w.style.getPropertyValue('--sc-depth') || '0'}:${w.querySelector('.sc-title')?.textContent}`);
      expect(cards('status:working')).toEqual(['0:termag', '1:a', '1:b']);
      expect(cards('status:recent')).toEqual(['0:c']);
      // Each card still shows its own status: the parent and b are idle, a works.
      expect([...group('status:working').querySelectorAll<HTMLElement>('.sc')].map(c => c.dataset.state)).toEqual(['done', 'working', 'done']);
      // Once a is done too, the tree is Idle, still nested.
      rows = rows.map(r => (r.workstream === 'a' ? { ...r, status: 'idle' as const } : r));
      show();
      expect(groupNames()).toEqual(['Idle']);
      expect(cards('status:recent')).toEqual(['0:termag', '1:a', '1:b', '0:c']);
    });

    // : "clicking on subagent sometimes moves it to not running". Its box had parked: the card read Idle
    // (the hooks' last word) until it was opened, then Not running (its chat's line), and moved to the end of the list.
    it('files a session on a parked box under Not running whether it is open or not, so opening it moves nothing', () => {
      setSidebarView({ olderDays: 0, groupBy: 'status' });
      projectsState = { ...projectsState, projects: [{ ...termag(), instanceId: 'box-p' } as Project] };
      boxesMock.list = [{ id: 'box-p', name: 'termag-7', kind: 'ec2', status: 'stopped', ec2InstanceId: 'i-7' }];
      rows = [ws('termag', 'main', 'working'), { ...ws('termag', 'a', 'idle'), instanceId: 'box-p' }];
      const notRunning = () => dockButton('Not running')?.getAttribute('aria-label');
      try {
        show();
        expect(groupNames()).toEqual(['Working']);
        expect(notRunning()).toBe('Not running, 1');
        // Its clock counts from when the box went down, not from its last turn days ago.
        boxesMock.list = [{ ...(boxesMock.list[0] as object), downSince: new Date(Date.now() - 5 * 60_000).toISOString() }];
        act(() => { dockButton('Not running')!.click(); });
        expect(group(NOT_RUNNING_SECTION).querySelector('.sc-chip')?.textContent).toBe('5m');
        act(() => { dockButton('Not running')!.click(); });
        // Open it: its chat says the box is down, and it stays where it was (the bottom row's section shows it, folded).
        liveMock.map.set(chatLiveKey('termag', 'a'), { tone: 'off', text: 'Not running · box is stopped, sending a message starts it', preview: null });
        // A fresh router, so the route is the session's (a MemoryRouter keeps its first entry across renders).
        act(() => root.unmount());
        root = createRoot(host);
        show('/p/termag?ws=a');
        expect(notRunning()).toBe('Not running, 1');
        expect(group(NOT_RUNNING_SECTION).querySelector<HTMLElement>('.sc')?.dataset.state).toBe('off');
        // Nor when the chat couldn't reach the box at all: that's the box being down, not a turn that needs you.
        liveMock.map.set(chatLiveKey('termag', 'a'), { tone: 'error', text: "Needs you · The box's agent is offline", preview: null });
        show('/p/termag?ws=a');
        expect(groupNames()).toEqual(['Working', 'Not running']);
        // Sending a message starts the box: that is newer, and it's Working.
        liveMock.map.set(chatLiveKey('termag', 'a'), { tone: 'working', text: 'Working · starting the box…', preview: null });
        show('/p/termag?ws=a');
        expect(names('status:working')).toEqual(['termag', 'a']);
        // Once its box is up again, it's Idle.
        boxesMock.list = [{ id: 'box-p', name: 'termag-7', kind: 'ec2', status: 'ready', ec2InstanceId: 'i-7' }];
        liveMock.map.clear();
        show();
        expect(groupNames()).toEqual(['Working', 'Idle']);
        expect(notRunning()).toBeUndefined();
      } finally {
        liveMock.map.clear();
      }
    });

    // From review: "not running should go in the bottom button bar when it's collapsed".
    it("folds Group by Status's Not running into the bottom row, opens it at the list's end, and folds it back", () => {
      setSidebarView({ olderDays: 0, groupBy: 'status' });
      rows = [ws('termag', 'main', 'working'), ws('termag', 'a', 'idle'), ws('termag', 'b'), ws('termag', 'c')];
      show();
      // Folded to start: a button with its count, between Automations and Older, and no section in the list.
      expect(host.querySelector(`[data-group="${NOT_RUNNING_SECTION}"]`)).toBeNull();
      expect(dockButton('Not running')?.getAttribute('aria-label')).toBe('Not running, 2');
      expect(dockButton('Not running')?.querySelector('[data-icon], svg')).toBeTruthy();
      click(dockButton('Not running')!);
      // Open: its section at the end of the list, in its own colour, and the button pressed.
      expect(groupNames()).toEqual(['Working', 'Idle', 'Not running']);
      expect(group(NOT_RUNNING_SECTION).getAttribute('data-dock')).toBe('not-running');
      expect(group(NOT_RUNNING_SECTION).querySelector('.pj-head')?.getAttribute('data-tone')).toBe('off');
      expect(names(NOT_RUNNING_SECTION)).toEqual(['b', 'c']);
      expect(dockButton('Not running')?.getAttribute('aria-pressed')).toBe('true');
      expect(JSON.parse(localStorage.getItem('termag.chat.sidebarDock')!)).toEqual(['not-running']);
      // Its head's fold sends it back to the button.
      click(group(NOT_RUNNING_SECTION).querySelector('.pj-fold')!);
      expect(host.querySelector(`[data-group="${NOT_RUNNING_SECTION}"]`)).toBeNull();
      expect(dockButton('Not running')?.getAttribute('aria-label')).toBe('Not running, 2');
      // Folded, it still shows the session on screen, as Older does.
      act(() => root.unmount());
      root = createRoot(host);
      show('/p/termag?ws=b');
      expect(names(NOT_RUNNING_SECTION)).toEqual(['b']);
    });

    it('has no Not running button under Group by Project, where not running is only a mark', () => {
      setSidebarView({ olderDays: 0, groupBy: 'project' });
      rows = [ws('termag', 'main', 'working'), ws('termag', 'b')];
      show();
      expect(dockButton('Not running')).toBeUndefined();
      expect(names()).toEqual(['termag', 'b']);
    });

    it("groups by Space: each space, an empty one as a head that starts a session in it, then No space; a space's head has + and its menu", () => {
      setSidebarView({ olderDays: 0, groupBy: 'space' });
      spacesMock.spaces = [{ id: 'sp-1', name: 'Simple UI', role: 'owner' }, { id: 'sp-2', name: 'Desktop', role: 'owner' }];
      rows = [{ ...ws('termag', 'main', 'working'), spaceId: 'sp-1', spaceFixed: true }, ws('termag', 'a', 'idle')];
      show();
      expect(groupNames()).toEqual(['Desktop', 'Simple UI', 'No space']);
      expect(group('space:Simple UI').querySelector('.pj-over [aria-label="New session in Simple UI"]')).toBeTruthy();
      expect(group('space:Simple UI').querySelector('.pj-space-menu')).toBeTruthy();
      const desktop = group('space:Desktop').querySelector('.pj-head')!;
      expect(desktop.hasAttribute('data-empty')).toBe(true);
      click(desktop.querySelector('.pj-fold')!);
      expect(at).toBe('/new?space=Desktop');
      expect(names('space:(none)')).toEqual(['a']);
      // Spaces mix projects, so a card keeps its project's icon, as by Status.
      expect(host.querySelector('.sc .pg')).toBeTruthy();
      expect(host.querySelector('.sc .sc-model-icon')).toBeNull();
      // Until the spaces are read, nothing is placed (it would all be under No space, then move).
      spacesMock.loaded = false;
      show();
      expect(text()).toContain('Loading…');
      expect(host.querySelector('.sc')).toBeNull();
      spacesMock.loaded = true;
      // A space's session up in Needs you counts on its head; with sessions that aren't running hidden, an empty space goes.
      rows = [{ ...ws('termag', 'q', 'waiting'), waitingReason: 'approval', spaceId: 'sp-2', spaceFixed: true }, ws('termag', 'a', 'idle')];
      show();
      expect(group('space:Desktop').querySelector('.pj-fold')?.textContent).toContain('1 elsewhere');
      // A space you only view can't start one, and still says where its sessions are, with no 0 on its head.
      spacesMock.spaces = [{ id: 'sp-1', name: 'Simple UI', role: 'owner' }, { id: 'sp-2', name: 'Desktop', role: 'viewer' }];
      show();
      expect(group('space:Desktop').querySelector('.pj-fold')?.textContent).toContain('none here, 1 elsewhere');
      expect(group('space:Desktop').querySelector('.pj-count')).toBeNull();
      spacesMock.spaces = [{ id: 'sp-1', name: 'Simple UI', role: 'owner' }, { id: 'sp-2', name: 'Desktop', role: 'owner' }];
      setSidebarView({ showIdle: false });
      show();
      expect(group('space:Desktop')).toBeNull();
      setSidebarView({ showIdle: true });
      show();
      // No space has its menu but no +: New session with no space named would preselect the last one used.
      expect(group('space:(none)').querySelector('.pj-over [aria-label="New session in No space"]')).toBeNull();
      expect(group('space:(none)').querySelector('.pj-space-menu')).toBeTruthy();
    });

    it("switches to Group by Project when the header reveals a project, and shows New session when there's nothing", async () => {
      setSidebarView({ olderDays: 0, groupBy: 'status' });
      show();
      await act(async () => { revealProject('up-t'); });
      expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_KEY)!).groupBy).toBe('project');
      expect(group('userproject:up-t')).toBeTruthy();
      // Only an empty project, grouped by Status: there are no heads, so the empty state shows.
      setSidebarView({ groupBy: 'status' });
      rows = [];
      projectsState = { ...projectsState, projects: [] };
      mocks.userProjects = [{ id: 'up-new', name: 'Brand new', archived: false, lastActiveAt: '2026-11-10T11:00:00Z' }];
      show();
      expect(host.querySelector('.chat-projects-empty')).toBeTruthy();
      // Nor does a space you only view stand in for it.
      setSidebarView({ groupBy: 'space' });
      mocks.userProjects = [];
      spacesMock.spaces = [{ id: 'sp-1', name: 'docs', role: 'viewer' }];
      show();
      expect(host.querySelector('.chat-projects-empty')).toBeTruthy();
    });

    it("shows the session on screen in its section while the section is closed, and counts only what a section lists", () => {
      rows = [...rows, { ...ws('peter', 'main', 'idle'), shared: true, owner: 'peter' }, { ...ws('peter', 'aurora', 'idle'), shared: true, owner: 'peter' }];
      projectsState = { ...projectsState, projects: [termag(), project('peter', ['example-org/termag'])] };
      pinned.pins = [{ workstreamId: 't-aurora', projectId: 'peter', workstream: 'aurora', pinnedAt: '2026-11-13T10:00:00Z' }];
      show('/p/peter');
      // One shared session is pinned: Shared lists the other, and says one.
      expect(dockButton('Shared with me')?.getAttribute('aria-label')).toBe('Shared with me, 1');
      // Closed, Shared still shows the one on screen.
      expect([...group('shared').querySelectorAll('.sc')].map(c => c.getAttribute('aria-current'))).toEqual(['page']);
      expect(dockButton('Shared with me')?.getAttribute('aria-pressed')).not.toBe('true');
      // Its head says the rest are still put away.
      expect(group('shared').querySelector('.pj-fold')?.getAttribute('aria-expanded')).toBe('false');
      expect(group('shared').hasAttribute('data-folded')).toBe(true);
    });
  });

  it('shows no PR count, and names by repository, with the flag off', () => {
    mocks.projectsOn = false;
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    mocks.prs = { connected: true, lanes: [{ id: 'mine', label: 'Mine', rows: [pr('termag', 1)] }] };
    show();
    expect(groupNames()).toEqual(['termag', 'No repo']);
    expect(host.querySelector('.chat-group-prs')).toBeNull();
  });
});

describe('ProjectsList: session cards (user-projects-enabled)', () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  // The session's own status, as the status socket keeps it (a row's statusSince comes only from one).
  const ownStatusOf = (list: InboxRow[]) => Object.fromEntries(list.map(r => [
    statusKey(r.instanceId, sessionName(r.owner, r.projectName, 'agent', r.workstream)), { status: r.status, updatedAt: r.updatedAt },
  ]));
  beforeEach(() => {
    rows = [{ ...row('termag'), statusSince: minutesAgo(14) }];
    // Touched just now, so the quiet fold (chat/quietFold.ts) leaves it out.
    const recent = project('termag', ['example-org/termag']);
    recent.workstreams = recent.workstreams.map(w => ({ ...w, lastActiveAt: minutesAgo(14) }));
    projectsState = { ...projectsState, projects: [recent], statusMap: ownStatusOf(rows) };
  });

  // an open chat on a parked box read Not running, so Group by Status filed a session that waits on you there.
  it("keeps a parked open chat that waits on you in Needs you, with its own words and clock, not Not running's", () => {
    mocks.projectsOn = true;
    // The agent came to rest 4 hours ago; its review finished (or asked) 9 minutes ago and waits on you. The box has
    // since parked. The chip counts from the review, as it does for a chat that isn't open.
    const parked = { tone: 'off', text: 'Not running · box is stopped, sending a message starts it', preview: null };
    const reviews = [{ ring: 'done', review: { pr: 12, doneAt: minutesAgo(9) } }, { ring: 'waiting', review: { pr: 12, at: minutesAgo(9) } }] as const;
    try {
      setSidebarView({ groupBy: 'status', showIdle: true, olderDays: 0 });
      for (const r of reviews) {
        rows = [{ ...row('termag'), statusSince: minutesAgo(240), updatedAt: minutesAgo(240), ring: r.ring, band: 'attention',
          review: r.review as unknown as InboxRow['review'] }];
        projectsState = { ...projectsState, statusMap: ownStatusOf(rows) };
        liveMock.map.set(chatLiveKey('termag', 'main'), parked);
        show('/p/termag');
        expect(groupNames(), r.ring).toEqual(['Needs you']);
        const card = host.querySelector<HTMLElement>('[data-group="needs-you"] .sc')!;
        expect(card.querySelector('.sc-chip')?.textContent, r.ring).toBe('9m');
        expect(card.dataset.tip, r.ring).toContain('Needs you · ');
        expect(card.dataset.tip, r.ring).not.toContain('Not running');
      }
      // With the box up, the review still leads: the open chat knows nothing of it.
      liveMock.map.set(chatLiveKey('termag', 'main'), { tone: 'idle', text: 'Idle · your turn', preview: null });
      show('/p/termag');
      expect(groupNames()).toEqual(['Needs you']);
    } finally {
      liveMock.map.clear();
    }
  });

  // From review: "if I have a session in Idle and i click to a different session, that section header changes to
  // Needs you.... why????" His Review with Devin had finished in a review pane, unseen. A card keeps its section when
  // you open it or leave it.
  it('keeps a session in the same section open or not: a review it holds needs you either way, until it is looked at', () => {
    mocks.projectsOn = true;
    const other = { ...row('termag'), key: 'termag|b', workstream: 'b', statusSince: minutesAgo(30), updatedAt: minutesAgo(30) };
    const ready = { ...row('termag'), statusSince: minutesAgo(240), updatedAt: minutesAgo(240), ring: 'done' as const, band: 'attention' as const,
      review: { pr: 1463, state: 'done', doneAt: minutesAgo(9) } as unknown as InboxRow['review'] };
    const idle = { tone: 'idle', text: 'Idle · your turn', preview: null };
    const at = (path: string, open: string | null) => {
      liveMock.map.clear();
      if (open) liveMock.map.set(chatLiveKey('termag', open), idle);
      act(() => root.unmount());
      root = createRoot(host);
      show(path);
      return Object.fromEntries([...host.querySelectorAll<HTMLElement>('.chat-group')].map(g => [g.dataset.group,
        [...g.querySelectorAll('.sc .sc-title')].map(n => n.textContent)]).filter(([, names]) => (names as string[]).length));
    };
    try {
      setSidebarView({ groupBy: 'status', showIdle: true, olderDays: 0 });
      rows = [ready, other];
      projectsState = { ...projectsState, statusMap: ownStatusOf(rows) };
      // Open it, then click to the other session: Needs you both times, with the review's words and clock.
      expect(at('/p/termag', 'main')).toEqual({ 'needs-you': ['termag'], 'status:recent': ['b'] });
      const card = host.querySelector<HTMLElement>('[data-group="needs-you"] .sc')!;
      expect(card.dataset.tip).toContain('Needs you · review #1463 ready');
      expect(card.querySelector('.sc-chip')?.textContent).toBe('9m');
      expect(at('/p/termag?ws=b', 'b')).toEqual({ 'needs-you': ['termag'], 'status:recent': ['b'] });
      expect(host.querySelector('[data-group="needs-you"] .sc .sc-chip')?.textContent).toBe('9m');
      // Looked at (the Review tab marks it seen; the sweep drops the ring): Idle, open or not.
      rows = [{ ...ready, ring: null, band: 'other' }, other];
      expect(at('/p/termag', 'main')).toEqual({ 'status:recent': ['termag', 'b'] });
      expect(at('/p/termag?ws=b', 'b')).toEqual({ 'status:recent': ['termag', 'b'] });
    } finally {
      liveMock.map.clear();
    }
  });

  it("never shows its project's time: a session with no status of its own has no time on its chip", () => {
    mocks.projectsOn = true;
    // buildRows gives a row with no status its project's lastActiveAt, a minute ago here.
    rows = [{ ...row('termag', 'not_running'), updatedAt: minutesAgo(1), statusSince: null }];
    projectsState = { ...projectsState, statusMap: {} };
    setSidebarView({ showIdle: true });
    show();
    const card = host.querySelector<HTMLElement>('.sc')!;
    expect(card.querySelector('.sc-chip')?.getAttribute('data-kind')).toBe('off');
    expect(card.querySelector('.sc-chip-time')).toBeNull();
    expect(card.dataset.tip).toContain('Not running: ');
    expect(card.dataset.tip).not.toContain('Not running for');
  });

  it("draws a session as a card: the model's mark, the title, the time in its status", () => {
    mocks.projectsOn = true;
    show();
    const card = host.querySelector<HTMLElement>('.sc')!;
    expect(card.querySelector('.sc-title')?.textContent).toBe('termag');
    expect(card.querySelector('.sc-chip')?.textContent).toBe('14m');
    // The time is its own box beside the mark's, so the two centre on one line (sessionCard.css).
    expect(card.querySelector('.sc-chip > .sc-chip-mark + .sc-chip-time')?.textContent).toBe('14m');
    expect(card.querySelector('.sc-chip')?.getAttribute('data-kind')).toBe('done');
    // under its project's head the card's icon is the model's (the project's would repeat the head's).
    // (a user took the Claude mark for a "stopped" indicator): its tooltip names it as the model, and a screen reader
    // hears the model too (the icon is aria-hidden).
    expect(card.querySelector('.pg')).toBeNull();
    expect(card.querySelector('.sc-l1 > .sc-model-icon[data-maker="claude"]')?.getAttribute('data-tip')).toBe('Model: Claude');
    expect(card.querySelector(':scope > .chat-sr')?.textContent).toBe(', Idle, runs on Claude');
    expect(card.dataset.tip).toContain('Idle for 14m: it finished its turn');
    // Compact is the first line alone; the tabs' rows are gone.
    expect(card.querySelector('.sc-l2')).toBeNull();
    expect(host.querySelector('.chat-item')).toBeNull();
  });

  it("adds Standard's line: the branch and the PR", () => {
    mocks.projectsOn = true;
    mocks.prs = { connected: true, lanes: [{ id: 'mine', label: 'Mine', rows: [
      { kind: 'pr', repo: 'example-org/termag', number: 1802, mergedAt: null, workstream: { projectId: 'termag', workstream: 'main' } },
    ] }] };
    setSidebarView({ density: 'standard' });
    show();
    const card = host.querySelector('.sc')!;
    expect(card.getAttribute('data-density')).toBe('standard');
    expect(card.querySelector('.sc-branch')?.textContent).toBe('main');
    expect(card.querySelector('.sc-pr')?.textContent).toBe('#1802');
  });

  it("counts a project's open PRs, two on one session as two, in its icon's tooltip", () => {
    mocks.projectsOn = true;
    const open = (number: number) => ({ kind: 'pr', repo: 'example-org/termag', number, mergedAt: null, workstream: { projectId: 'termag', workstream: 'main' } });
    mocks.prs = { connected: true, lanes: [{ id: 'mine', label: 'Mine', rows: [open(1802), open(1803)] }] };
    // By status, where the card keeps its project's icon.
    setSidebarView({ groupBy: 'status' });
    show();
    expect(host.querySelector('.sc .pg')?.getAttribute('data-tip')).toContain('1 session · 2 PRs');
  });

  // : "when grouped by project, showing the project icon on the sessions is redundant anyways".
  it("shows the model as a card's icon under its project's head, in either density, and nowhere else on the card", () => {
    mocks.projectsOn = true;
    setSidebarView({ density: 'standard' });
    show();
    const cards = [...host.querySelectorAll<HTMLElement>('.sc')];
    expect(cards.map(c => c.querySelector('.sc-l1 > .sc-model-icon')?.getAttribute('data-maker'))).toEqual(['claude']);
    expect(host.querySelector('.sc .pg, .sc .sc-model')).toBeNull();
    // The heads keep their projects' icons.
    expect(host.querySelector('.pj-head .pg-letter')?.textContent).toBe('T');
  });

  // Devin, #1982: a child from another project nests under its parent's head, where its icon repeats nothing.
  it("keeps the project icon on a session from another project nested under a parent's head", () => {
    mocks.projectsOn = true;
    projectsState = { ...projectsState, projects: [...projectsState.projects, project('desk', ['example-org/termag-desktop'])] };
    rows = [rows[0], { ...row('desk'), key: 'desk|ask-1', workstream: 'ask-1', statusSince: minutesAgo(5) }];
    linksMock.links = [{ projectId: 'desk', workstream: 'ask-1', parentProjectId: 'termag', parentWorkstream: 'main' }];
    show();
    const icons = [...host.querySelectorAll<HTMLElement>('.sc')]
      .map(c => [c.querySelector('.sc-title')?.textContent, c.querySelector('.sc-l1 > .sc-model-icon') ? 'model' : c.querySelector('.pg-letter')?.textContent]);
    expect(icons).toEqual([['termag', 'model'], ['ask-1', 'T']]);
  });

  it('keeps the project icon where projects mix: Standard names the model, muted, Compact leaves it to the tooltip', () => {
    mocks.projectsOn = true;
    // A session on another engine: the row's harness names it (chat/modelMark.ts).
    rows = [{ ...rows[0], provider: 'cursor-chat' }];
    setSidebarView({ groupBy: 'status' });
    show();
    const termag = () => [...host.querySelectorAll<HTMLElement>('.sc')].find(c => c.querySelector('.sc-title')?.textContent === 'termag')!;
    expect(termag().querySelector('.pg-letter')?.textContent).toBe('T');
    expect(termag().querySelector('.pg')?.getAttribute('data-tip')).toContain('Model: Cursor');
    expect(host.querySelector('.sc .sc-model-icon, .sc .sc-model')).toBeNull();
    expect(termag().querySelector(':scope > .chat-sr')?.textContent).toBe(', Idle, runs on Cursor');
    act(() => setSidebarView({ density: 'standard' }));
    const named = [...host.querySelectorAll<HTMLElement>('.sc .sc-l2 > .sc-model:last-child')];
    expect(named.map(n => [n.dataset.maker, n.textContent, n.dataset.tip])).toEqual([['cursor', 'Cursor', 'Model: Cursor']]);
  });

  it("keeps the project icon in Needs you under Group by Project, where sessions of several projects mix", () => {
    mocks.projectsOn = true;
    rows = [{ ...row('termag', 'waiting'), waitingReason: 'approval', statusSince: minutesAgo(3) }, { ...rows[0], key: 'termag|b', workstream: 'b' }];
    show();
    expect(host.querySelector('[data-group="needs-you"] .sc .pg-letter')?.textContent).toBe('T');
    expect(host.querySelector('[data-group="needs-you"] .sc-model-icon')).toBeNull();
    expect(host.querySelector('.chat-group:not([data-group="needs-you"]) .sc .sc-model-icon')).toBeTruthy();
  });

  it('marks the open session with aria-current, and nests what it started', () => {
    mocks.projectsOn = true;
    show('/p/termag');
    expect(host.querySelector('.sc')?.getAttribute('aria-current')).toBe('page');
  });

  it("draws heads: Needs you in its colour, a project's icon, name and count, and its controls over its end", () => {
    mocks.projectsOn = true;
    mocks.userProjects = [{ id: 'up-t', name: 'Termag web', archived: false, lastActiveAt: '2026-11-10T12:30:00Z' }];
    const recent = projectsState.projects[0];
    projectsState = { ...projectsState, projects: [{ ...recent, userProjectId: 'up-t' } as Project] };
    rows = [{ ...row('termag', 'waiting'), waitingReason: 'approval', statusSince: minutesAgo(3) }, { ...rows[0], key: 'termag|b', workstream: 'b' }];
    show();
    expect(host.querySelector('[data-group="needs-you"] .pj-head')?.getAttribute('data-tone')).toBe('needs');
    const head = host.querySelector('[data-group="userproject:up-t"] .pj-head')!;
    expect(head.querySelector('.pj-name')?.textContent).toBe('Termag web');
    // It counts what it lists: the session up in Needs you is counted there.
    expect(head.querySelector('.pj-count')?.textContent).toBe('1');
    expect(head.querySelector('.pj-icon .pg-letter')?.textContent).toBe('T');
    expect(head.querySelector('.pj-over [aria-label="New session in Termag web"]')).toBeTruthy();
    expect(head.querySelector('.pj-over .chat-project-menu')).toBeTruthy();
    expect(head.querySelector('.pj-over .pj-chev')).toBeTruthy();
    // Today's head is gone under the flag.
    expect(host.querySelector('.chat-group-head')).toBeNull();
  });

  it("keeps the tabs' own rows with the flag off", () => {
    show();
    expect(host.querySelector('.sc')).toBeNull();
    expect(rowNames()).toEqual(['termag']);
    expect(host.querySelector('.chat-item .chat-status-mark, .chat-item [class*="status"]')).toBeTruthy();
    expect(host.querySelector('.chat-group-head .chat-group-count')).toBeTruthy();
    expect(host.querySelector('.pj-head')).toBeNull();
  });
});

describe('ProjectsList: Sort by recent activity (user-projects-enabled, chat/sidebarSort.ts)', () => {
  const T = (hhmm: string) => `2026-11-10T${hhmm}:00Z`;
  // termag's sessions started at 10:00 (a), 11:00 (b) and 09:00 (c); its checkout was last active at 12:45.
  const termag = () => ({ ...project('termag', ['example-org/termag'], 'claude-chat', T('12:45')),
    workstreams: [['a', '10:00'], ['b', '11:00'], ['c', '09:00']].map(([name, at]) => ({ id: `t-${name}`, name, lastActiveAt: T(at) })) }) as unknown as Project;
  const scratch = (lastActiveAt = T('12:00')) => ({ ...project('scratch', [], 'claude', lastActiveAt),
    workstreams: [{ id: 's-main', name: 'main', lastActiveAt: T('08:00') }] }) as unknown as Project;
  // A session; with `since`, it has a status of its own that entered its state then. Without, it reads its
  // project's time, as buildRows gives a session no status has been posted for.
  const ws = (projectId: string, workstream: string, status: InboxRow['status'] = 'idle', since?: string, stoppedAt?: string): InboxRow => ({
    ...row(projectId, status), key: `${projectId}|${workstream}`, workstream, workstreamId: `${projectId}-${workstream}`,
    updatedAt: since ?? (projectId === 'termag' ? T('12:45') : T('12:00')), statusSince: since ?? null, stoppedAt: stoppedAt ?? null,
  });
  const ownStatus = (r: InboxRow) => r.statusSince != null;
  const setRows = (list: InboxRow[]) => {
    rows = list;
    projectsState = {
      ...projectsState,
      statusMap: Object.fromEntries(list.filter(ownStatus).map(r => [statusKey(r.instanceId, sessionName(r.owner, r.projectName, 'agent', r.workstream)), { status: r.status, updatedAt: r.updatedAt }])),
    };
  };
  const group = (key: string) => host.querySelector(`[data-group="${key}"]`);
  const names = (key: string) => [...(group(key)?.querySelectorAll('.sc .sc-title') ?? [])].map(n => n.textContent);
  const list = () => host.querySelector('.chat-projects')!;
  const pointer = (type: 'pointerover' | 'pointerout') => act(() => { list().dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body })); });
  const TERMAG = 'repos:example-org/termag';

  beforeEach(() => {
    mocks.projectsOn = true;
    setSidebarView({ olderDays: 0, sort: 'recent' });
    projectsState = { ...projectsState, projects: [termag(), scratch()] };
    setRows([ws('termag', 'a', 'idle', T('12:30')), ws('termag', 'b'), ws('termag', 'c', 'idle', T('12:10')), ws('scratch', 'main', 'idle', T('12:20'))]);
  });

  it("puts each session by its own activity, never its project's, where Created has the newest started first", () => {
    show();
    // b has no status of its own: its row carries its project's 12:45, which is a's or c's, not b's.
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
    act(() => setSidebarView({ sort: 'created' }));
    expect(names(TERMAG)).toEqual(['b', 'a', 'c']);
  });

  it("sorts a session by its own activity, never by an ask of its that's out of the list (chat-agents-panel-enabled, Bugbot)", () => {
    // c's ask d works now; c itself was last active at 12:10, after a's 12:30.
    setRows([...rows, ws('termag', 'd', 'working', T('12:40'))]);
    linksMock.links = [{ projectId: 'termag', workstream: 'd', parentProjectId: 'termag', parentWorkstream: 'c' }];
    linksMock.agentsPanel = true;
    show();
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
  });

  it('orders the groups by their most recently active session, a working one first', () => {
    show();
    expect(groupNames()).toEqual(['termag', 'No repo']);
    setRows([...rows.slice(0, 3), ws('scratch', 'main', 'working', T('08:30'))]);
    show();
    expect(groupNames()).toEqual(['No repo', 'termag']);
    // Created: by the checkouts' activity, as before.
    act(() => setSidebarView({ sort: 'created' }));
    expect(groupNames()).toEqual(['termag', 'No repo']);
  });

  it("orders Group by Status's sections by their newest session too", () => {
    setSidebarView({ groupBy: 'status' });
    // c's last turn ended at 12:40, and its box parked at 12:50.
    setRows([ws('termag', 'a', 'idle', T('12:30')), ws('termag', 'b', 'not_running'), ws('termag', 'c', 'not_running', T('12:50'), T('12:40')), ws('scratch', 'main', 'idle', T('12:20'))]);
    show();
    // Not running is the bottom row's (opened here at the list's end), and still sorts its own sessions by activity.
    act(() => { [...host.querySelectorAll<HTMLButtonElement>('.sb-dock button')].find(b => b.getAttribute('aria-label')?.startsWith('Not running'))!.click(); });
    expect(groupNames()).toEqual(['Idle', 'Not running']);
    expect(names('status:off')).toEqual(['c', 'b']);
    // scratch's main is called by its project.
    expect(names('status:recent')).toEqual(['a', 'scratch']);
    act(() => setSidebarView({ sort: 'created' }));
    expect(groupNames()).toEqual(['Idle', 'Not running']);
  });

  it("doesn't count a box parking as activity: a session that stopped running keeps its last turn's time", () => {
    // b's box parked just now; its last turn ended at 10:30, before a's (12:30) and c's (12:10).
    setRows([rows[0], ws('termag', 'b', 'not_running', T('12:59'), T('10:30')), rows[2], rows[3]]);
    show();
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
  });

  it('keeps Needs you longest wait first', () => {
    setRows([{ ...ws('termag', 'a', 'waiting', T('12:30')), waitingReason: 'approval' }, { ...ws('termag', 'c', 'waiting', T('12:10')), waitingReason: 'approval' }, ws('termag', 'b')]);
    show();
    expect(names('needs-you')).toEqual(['c', 'a']);
  });

  it('holds the order while the pointer is over the list, and applies it once the pointer leaves', () => {
    show();
    pointer('pointerover');
    setRows([rows[0], ws('termag', 'b', 'idle', T('12:50')), rows[2], rows[3]]);
    show();
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
    // A new session slots in beside its neighbour, and nothing else moves.
    projectsState = { ...projectsState, projects: [termag(), scratch()].map(p => (p.id === 'termag'
      ? { ...p, workstreams: [...p.workstreams, { id: 't-d', name: 'd', lastActiveAt: T('12:55') }] } as Project : p)) };
    setRows([...rows, ws('termag', 'd', 'idle', T('12:55'))]);
    show();
    expect(names(TERMAG)).toEqual(['d', 'a', 'c', 'b']);
    pointer('pointerout');
    expect(names(TERMAG)).toEqual(['d', 'b', 'a', 'c']);
  });

  it('holds the order while keyboard focus is in the list', () => {
    show();
    const card = group(TERMAG)!.querySelector<HTMLElement>('.sc')!;
    act(() => { card.focus(); card.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })); });
    setRows([rows[0], ws('termag', 'b', 'idle', T('12:50')), rows[2], rows[3]]);
    show();
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    act(() => { outside.focus(); });
    expect(names(TERMAG)).toEqual(['b', 'a', 'c']);
    outside.remove();
  });

  it('holds the order while a menu from the list is open', async () => {
    show();
    click(group(TERMAG)!.querySelector('.chat-item-menu')!);
    setRows([rows[0], ws('termag', 'b', 'idle', T('12:50')), rows[2], rows[3]]);
    show();
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
    expect(host.ownerDocument.querySelector('.chat-ctx-menu')).toBeTruthy();
    // React Aria moves focus into a menu a click with no pointer opened a frame late.
    await act(async () => { await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))); });
    act(() => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(host.ownerDocument.querySelector('.chat-ctx-menu')).toBeNull();
    act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
    expect(names(TERMAG)).toEqual(['b', 'a', 'c']);
  });

  it('never moves the open session for its own activity', () => {
    show('/p/termag?ws=c');
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
    // Working in it would put it first; it keeps its place. Another session's activity still moves that one.
    setRows([rows[0], rows[1], ws('termag', 'c', 'working', T('12:58')), rows[3]]);
    show();
    expect(names(TERMAG)).toEqual(['a', 'c', 'b']);
    setRows([rows[0], ws('termag', 'b', 'idle', T('12:50')), rows[2], rows[3]]);
    show();
    expect(names(TERMAG)).toEqual(['b', 'a', 'c']);
  });

  it('changes nothing under Created: no hold while the pointer is over the list', () => {
    setSidebarView({ sort: 'created' });
    show();
    pointer('pointerover');
    projectsState = { ...projectsState, projects: [termag(), scratch(T('13:00'))] };
    show();
    expect(groupNames()).toEqual(['No repo', 'termag']);
  });
});

describe('ProjectsList: archived sessions (user-projects-enabled)', () => {
  // An archived worktree session (Workstream.explorerArchivedAt), beside a live one in the same project.
  const archived = (status: InboxRow['status'] = 'idle'): InboxRow => ({
    ...row('termag', status), key: 'termag|cmdk', workstream: 'cmdk', workstreamId: 'termag-cmdk', sessionTitle: '⌘K on phones', explorerArchived: true,
  });
  const titles = (sel: string) => [...host.querySelectorAll(`${sel} .sc .sc-title`)].map(n => n.textContent);
  const archivedButton = () => [...host.querySelectorAll<HTMLButtonElement>('.sb-dock button')].find(b => b.getAttribute('aria-label')?.startsWith('Archived'));
  beforeEach(() => {
    projectsState = { ...projectsState, projects: [project('termag', ['example-org/termag'])] };
  });

  it('leaves its project for Archived, counted on the bottom row, with Unarchive on its card', async () => {
    mocks.projectsOn = true;
    pinned.archived = 1;
    rows = [row('termag'), archived()];
    const spy = vi.spyOn(workstreamsApi, 'explorerArchive').mockResolvedValue({ id: 'termag-cmdk', explorerArchivedAt: null });
    show();
    expect(titles('[data-project-group="project"]')).toEqual(['termag']);
    // One archived chat (ArchivedChats counts it) and this session.
    expect(archivedButton()?.getAttribute('aria-label')).toBe('Archived, 2');
    act(() => { archivedButton()!.click(); });
    expect(titles('.archived-stub')).toEqual(['⌘K on phones']);
    const unarchive = host.querySelector<HTMLButtonElement>('.archived-stub [aria-label^="Unarchive ⌘K on phones"]')!;
    await act(async () => { unarchive.click(); });
    expect(spy).toHaveBeenCalledWith('termag', 'termag-cmdk', false);
    spy.mockRestore();
  });

  it('stays where it is while it works or needs you, as Files shows it', () => {
    mocks.projectsOn = true;
    rows = [row('termag'), archived('working')];
    show();
    expect(titles('[data-project-group="project"]')).toEqual(expect.arrayContaining(['⌘K on phones']));
  });

  it('stays where it is while it is open', () => {
    mocks.projectsOn = true;
    rows = [row('termag'), archived()];
    show('/p/termag?ws=cmdk');
    expect(titles('[data-project-group="project"]')).toEqual(expect.arrayContaining(['⌘K on phones']));
  });

  it("stays where it is when it's shared: only its owner can unarchive it", () => {
    mocks.projectsOn = true;
    rows = [{ ...archived(), shared: true, owner: 'peter' }];
    show();
    // Nothing goes to Archived; it's still under Shared with me.
    expect(host.querySelector('.sb-dock [aria-label^="Archived"]')).toBeNull();
    expect(host.querySelector('.sb-dock [aria-label^="Shared with me"]')?.getAttribute('aria-label')).toBe('Shared with me, 1');
  });

  it('stays with an ask under it that works', () => {
    mocks.projectsOn = true;
    const ask = (status: InboxRow['status']): InboxRow => ({
      ...row('termag', status), key: 'termag|ask-1', workstream: 'ask-1', workstreamId: 'termag-ask-1', sessionTitle: 'Survey the callers',
      askParent: { projectId: 'termag', workstream: 'cmdk' },
    });
    rows = [row('termag'), archived(), ask('working')];
    linksMock.links = [{ projectId: 'termag', workstream: 'ask-1', parentProjectId: 'termag', parentWorkstream: 'cmdk' }];
    show();
    expect(titles('[data-project-group="project"]')).toEqual(expect.arrayContaining(['⌘K on phones', 'Survey the callers']));
  });

  it('takes the sessions under it to Archived, nested there, with Unarchive only on the archived one', () => {
    mocks.projectsOn = true;
    const ask: InboxRow = {
      ...row('termag'), key: 'termag|ask-1', workstream: 'ask-1', workstreamId: 'termag-ask-1', sessionTitle: 'Survey the callers',
      askParent: { projectId: 'termag', workstream: 'cmdk' },
    };
    rows = [row('termag'), archived(), ask];
    linksMock.links = [{ projectId: 'termag', workstream: 'ask-1', parentProjectId: 'termag', parentWorkstream: 'cmdk' }];
    show();
    expect(titles('[data-project-group="project"]')).toEqual(['termag']);
    act(() => { archivedButton()!.click(); });
    expect(titles('.archived-stub')).toEqual(['⌘K on phones', 'Survey the callers']);
    expect(host.querySelectorAll('.archived-stub [aria-label^="Unarchive"]')).toHaveLength(1);
  });

  it('offers no Unarchive on a session under an archived one, even one archived itself: it comes back with its parent', async () => {
    mocks.projectsOn = true;
    const ask: InboxRow = {
      ...row('termag'), key: 'termag|ask-1', workstream: 'ask-1', workstreamId: 'termag-ask-1', sessionTitle: 'Survey the callers',
      askParent: { projectId: 'termag', workstream: 'cmdk' }, explorerArchived: true,
    };
    rows = [row('termag'), archived(), ask];
    linksMock.links = [{ projectId: 'termag', workstream: 'ask-1', parentProjectId: 'termag', parentWorkstream: 'cmdk' }];
    show();
    act(() => { archivedButton()!.click(); });
    expect([...host.querySelectorAll('.archived-stub [aria-label^="Unarchive"]')].map(b => b.getAttribute('aria-label'))).toEqual([
      expect.stringMatching(/^Unarchive ⌘K on phones/),
    ]);
    // Its Unarchive clears both marks, so the pair comes back together.
    const spy = vi.spyOn(workstreamsApi, 'explorerArchive').mockResolvedValue({ id: 'x', explorerArchivedAt: null });
    await act(async () => { host.querySelector<HTMLButtonElement>('.archived-stub [aria-label^="Unarchive"]')!.click(); });
    expect(spy.mock.calls.map(c => c[1]).sort()).toEqual(['termag-ask-1', 'termag-cmdk']);
    spy.mockRestore();
  });

  it('stays where it is with the flag off', () => {
    rows = [row('termag'), archived()];
    show();
    expect([...host.querySelectorAll('.chat-item-name')].map(n => n.textContent)).toContain('⌘K on phones');
  });
});

describe('ProjectsList: a card\'s hover actions (user-projects-enabled)', () => {
  const worktree = (): InboxRow => ({ ...row('termag'), key: 'termag|cmdk', workstream: 'cmdk', workstreamId: 'termag-cmdk', sessionTitle: '⌘K on phones' });
  const over = (title: string) => host.querySelector<HTMLElement>(`.sc-wrap:has([data-tip*="${title}"]) .sc-over`)
    ?? [...host.querySelectorAll<HTMLElement>('.sc-wrap')].find(w => w.querySelector('.sc-title')?.textContent === title)?.querySelector<HTMLElement>('.sc-over') ?? null;
  const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
  // The toasts are LaunchPad's one snackbar queue: none carries over to the next test.
  afterEach(() => { act(() => { for (const t of snackbarQueue.visibleToasts) snackbarQueue.close(t.key); }); });
  beforeEach(() => {
    mocks.projectsOn = true;
    const p = project('termag', ['example-org/termag']);
    p.workstreams = [...p.workstreams, { id: 'termag-cmdk', name: 'cmdk', lastActiveAt: '2026-11-10T12:00:00Z' } as never];
    projectsState = { ...projectsState, projects: [p, project('solo', ['example-org/solo'])] };
  });

  it('offers Pin, Archive and ⋯, in that order, floating over the card', () => {
    rows = [row('termag'), worktree()];
    show();
    const labels = [...over('⌘K on phones')!.querySelectorAll('button')].map(b => b.getAttribute('aria-label'));
    expect(labels).toEqual([expect.stringMatching(/^Pin .* to top$/), expect.stringMatching(/^Archive /), expect.stringMatching(/^Options for /)]);
  });

  it('pins from the card', () => {
    rows = [row('termag'), worktree()];
    show();
    act(() => { over('⌘K on phones')!.querySelector<HTMLButtonElement>('[aria-label^="Pin "]')!.click(); });
    expect(pinned.pin).toHaveBeenCalledWith({ workstreamId: 'termag-cmdk', projectId: 'termag', workstream: 'cmdk' });
  });

  it("archives a worktree session with its archive mark, in one click, and never asks", async () => {
    rows = [row('termag'), worktree()];
    const mark = vi.spyOn(workstreamsApi, 'explorerArchive').mockResolvedValue({ id: 'termag-cmdk', explorerArchivedAt: 'now' });
    const plan = vi.spyOn(chatsApi, 'archivePlan');
    show();
    await act(async () => { over('⌘K on phones')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    await flush();
    expect(mark).toHaveBeenCalledWith('termag', 'termag-cmdk', true);
    expect(plan).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Archived ⌘K on phones');
    // Undo clears the mark.
    const undo = [...document.querySelectorAll<HTMLButtonElement>('.sb-toast button')].find(b => b.textContent === 'Undo')!;
    await act(async () => { undo.click(); });
    await flush();
    expect(mark).toHaveBeenLastCalledWith('termag', 'termag-cmdk', false);
    mark.mockRestore(); plan.mockRestore();
  });

  it("archives a checkout's last session through the chat archive, asking only when its dry run says the box stops", async () => {
    rows = [{ ...row('solo'), workstreamId: 'solo-main' }];
    const plan = vi.spyOn(chatsApi, 'archivePlan').mockResolvedValue({ box: { action: null, reason: 'other projects still use this box' } });
    const archive = vi.spyOn(chatsApi, 'archive').mockResolvedValue({ archived: true, box: { action: null, reason: 'other projects still use this box' } });
    show();
    await act(async () => { over('solo')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    await flush();
    expect(plan).toHaveBeenCalledWith('solo');
    expect(archive).toHaveBeenCalledWith('solo');
    expect(document.querySelector('.chat-archived-confirm-dialog')).toBeNull();
    expect(document.body.textContent).toContain('Archived solo');

    archive.mockClear();
    plan.mockResolvedValue({ box: { action: 'stop', id: 'b1', name: 'demo-box' } });
    await act(async () => { over('solo')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    await flush();
    expect(archive).not.toHaveBeenCalled();
    expect(document.querySelector('.chat-archived-confirm-dialog')?.textContent).toContain('the only thing on its box, demo-box');
    plan.mockRestore(); archive.mockRestore();
  });

  it("undoes a chat archive by reopening it once the list has it back, and says so while its box comes back", async () => {
    rows = [{ ...row('solo'), workstreamId: 'solo-main' }];
    const reload = vi.fn(async () => {});
    projectsState = { ...projectsState, reloadProjects: reload };
    const plan = vi.spyOn(chatsApi, 'archivePlan').mockResolvedValue({ box: { action: null, reason: 'a self-managed host is not powered from termag' } });
    const archive = vi.spyOn(chatsApi, 'archive').mockResolvedValue({ archived: true, box: { action: null, reason: 'a self-managed host is not powered from termag' } });
    const reopen = vi.spyOn(chatsApi, 'reopen').mockResolvedValue({ reopened: false, pending: true, box: null });
    show();
    await act(async () => { over('solo')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    await flush();
    const undo = () => [...document.querySelectorAll<HTMLButtonElement>('.sb-toast button')].find(b => b.textContent === 'Undo')!;
    reload.mockClear();
    await act(async () => { undo().click(); });
    await flush();
    expect(reopen).toHaveBeenCalledWith('solo');
    // Still pending (the box's agent isn't back): it says so, and the list isn't read yet.
    expect(document.body.textContent).toContain('Bringing solo back');
    expect(reload).not.toHaveBeenCalled();
    plan.mockRestore(); archive.mockRestore(); reopen.mockRestore();
  });

  it("undoes a chat archive: reopened, the list read again, the session opened again when it was on screen", async () => {
    rows = [{ ...row('solo'), workstreamId: 'solo-main' }];
    const reload = vi.fn(async () => {});
    projectsState = { ...projectsState, reloadProjects: reload };
    const plan = vi.spyOn(chatsApi, 'archivePlan').mockResolvedValue({ box: { action: null, reason: 'other projects still use this box' } });
    const archive = vi.spyOn(chatsApi, 'archive').mockResolvedValue({ archived: true, box: { action: null, reason: 'other projects still use this box' } });
    const reopen = vi.spyOn(chatsApi, 'reopen').mockResolvedValue({ reopened: true, box: null });
    show('/p/solo');
    await act(async () => { over('solo')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    await flush();
    // It was on screen, so it left for the home.
    expect(at).toBe('/');
    reload.mockClear();
    const undo = [...document.querySelectorAll<HTMLButtonElement>('.sb-toast button')].find(b => b.textContent === 'Undo')!;
    await act(async () => { undo.click(); });
    await flush();
    expect(reopen).toHaveBeenCalledWith('solo');
    expect(reload).toHaveBeenCalled();
    expect(at).toBe('/p/solo');
    plan.mockRestore(); archive.mockRestore(); reopen.mockRestore();
  });

  it("doesn't take the person back to an undone session once they've gone somewhere else", async () => {
    rows = [row('termag'), worktree()];
    const mark = vi.spyOn(workstreamsApi, 'explorerArchive').mockResolvedValue({ id: 'termag-cmdk', explorerArchivedAt: null });
    show('/p/termag?ws=cmdk');
    await act(async () => { over('⌘K on phones')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    await flush();
    expect(at).toBe('/');
    // They open another session before pressing Undo.
    await act(async () => { host.querySelector<HTMLAnchorElement>('.sc[href$="/p/termag"]')!.click(); });
    expect(at).toBe('/p/termag');
    const undo = [...document.querySelectorAll<HTMLButtonElement>('.sb-toast button')].find(b => b.textContent === 'Undo')!;
    await act(async () => { undo.click(); });
    await flush();
    expect(mark).toHaveBeenLastCalledWith('termag', 'termag-cmdk', false);
    expect(at).toBe('/p/termag');
    mark.mockRestore();
  });

  it("asks before archiving when the dry run can't be read, since the box may stop", async () => {
    rows = [{ ...row('solo'), workstreamId: 'solo-main' }];
    const plan = vi.spyOn(chatsApi, 'archivePlan').mockRejectedValue(new Error('503'));
    const archive = vi.spyOn(chatsApi, 'archive');
    show();
    await act(async () => { over('solo')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    await flush();
    expect(archive).not.toHaveBeenCalled();
    expect(document.querySelector('.chat-archived-confirm-dialog')?.textContent).toContain("Couldn't check");
    plan.mockRestore(); archive.mockRestore();
  });

  it('lets go of a card whose confirm another one replaced', async () => {
    rows = [{ ...row('solo'), workstreamId: 'solo-main' }, { ...row('duo'), workstreamId: 'duo-main' }];
    projectsState = { ...projectsState, projects: [...projectsState.projects, project('duo', ['example-org/duo'])] };
    const plan = vi.spyOn(chatsApi, 'archivePlan').mockResolvedValue({ box: { action: 'stop', id: 'b1', name: 'demo-box' } });
    show();
    const archiveOf = (title: string) => over(title)!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!;
    await act(async () => { archiveOf('solo').click(); archiveOf('duo').click(); });
    await flush();
    // duo's confirm replaced solo's: solo's Archive works again.
    expect(archiveOf('solo').disabled).toBe(false);
    plan.mockRestore();
  });

  it("archives once however fast it's clicked", async () => {
    rows = [row('termag'), worktree()];
    let land: () => void = () => {};
    const mark = vi.spyOn(workstreamsApi, 'explorerArchive').mockImplementation(() => new Promise(r => { land = () => r({ id: 'termag-cmdk', explorerArchivedAt: 'now' }); }));
    show();
    const button = over('⌘K on phones')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!;
    act(() => { button.click(); button.click(); });
    expect(mark).toHaveBeenCalledTimes(1);
    await act(async () => { land(); });
    mark.mockRestore();
  });

  it("uses the session's own mark, not the chat archive, beside a sibling that's archived but still working", () => {
    rows = [{ ...row('termag'), workstreamId: 'termag-main' }, { ...worktree(), status: 'working', explorerArchived: true }];
    const plan = vi.spyOn(chatsApi, 'archivePlan');
    const mark = vi.spyOn(workstreamsApi, 'explorerArchive').mockResolvedValue({ id: 'termag-main', explorerArchivedAt: 'now' });
    show();
    act(() => { over('termag')!.querySelector<HTMLButtonElement>('[aria-label^="Archive "]')!.click(); });
    expect(plan).not.toHaveBeenCalled();
    expect(mark).toHaveBeenCalledWith('termag', 'termag-main', true);
    plan.mockRestore(); mark.mockRestore();
  });

  it("offers no Archive on a session that isn't the person's", () => {
    rows = [{ ...worktree(), shared: true, owner: 'peter' }];
    show();
    expect(host.querySelector('.sc-over [aria-label^="Archive "]')).toBeNull();
  });
});

describe("ProjectsList: a card's session menu (user-projects-enabled)", () => {
  const worktree = (over: Partial<InboxRow> = {}): InboxRow => ({
    ...row('termag'), key: 'termag|cmdk', workstream: 'cmdk', workstreamId: 'termag-cmdk', sessionTitle: '⌘K on phones',
    stoppedAt: new Date(Date.now() - 10 * 60_000).toISOString(), ...over,
  });
  const card = () => [...host.querySelectorAll<HTMLElement>('.sc-wrap')].find(w => w.querySelector('.sc-title')?.textContent === '⌘K on phones')!;
  const openMenu = () => act(() => { card().querySelector<HTMLButtonElement>('.item-menu-btn')!.click(); });
  const items = () => [...document.querySelectorAll('.chat-ctx-menu [role="menuitem"]')].map(i => i.querySelector('.chat-add-label')?.textContent);
  const pick = (label: string) => act(() => {
    [...document.querySelectorAll<HTMLElement>('.chat-ctx-menu [role="menuitem"]')].find(i => i.querySelector('.chat-add-label')?.textContent === label)!.click();
  });
  beforeEach(() => {
    mocks.projectsOn = true;
    linksMock.setUnseen.mockClear();
    const p = project('termag', ['example-org/termag']);
    p.workstreams = [...p.workstreams, { id: 'termag-cmdk', name: 'cmdk', lastActiveAt: '2026-11-10T12:00:00Z' } as never];
    projectsState = { ...projectsState, projects: [p] };
  });

  it('is about the session: Rename, Pin, Mark as unread, Copy link, Archive, and no tab words', () => {
    rows = [row('termag'), worktree()];
    show();
    openMenu();
    expect(items()).toEqual(['Rename…', 'Pin to top', 'Mark as unread', 'Copy link', 'Archive']);
  });

  it('marks it unread, and read again', () => {
    rows = [row('termag'), worktree()];
    show();
    openMenu();
    pick('Mark as unread');
    expect(linksMock.setUnseen).toHaveBeenCalledWith(expect.objectContaining({ key: 'termag|cmdk' }), true);
  });

  it.each([false, true])('gates Change icon on the emoji flag (%s)', enabled => {
    mocks.sessionIconsOn = enabled;
    rows = [row('termag'), worktree()];
    show(); openMenu();
    expect(items().includes('Change icon…')).toBe(enabled);
    if (enabled) {
      expect(items().slice(0, 2)).toEqual(['Rename…', 'Change icon…']);
      pick('Change icon…');
      expect(document.querySelector('[aria-label="Change icon for ⌘K on phones"]')).not.toBeNull();
    }
  });

  it.each([{ shared: true }, { kind: 'cloud' as const }])('does not offer Change icon where Rename is hidden: %j', over => {
    mocks.sessionIconsOn = true;
    rows = [row('termag'), worktree(over)];
    show();
    if (over.shared) click([...host.querySelectorAll('button')].find(b => b.getAttribute('aria-label')?.startsWith('Shared with me'))!);
    openMenu();
    expect(items()).not.toContain('Rename…');
    expect(items()).not.toContain('Change icon…');
  });

  it.each([
    { choice: 'emoji' as const, emoji: '🚀', imageId: null, src: null },
    { choice: 'image' as const, imageId: 'i1', src: 'data:image/png;base64,cG5n' },
  ])('renders a saved session icon even with its feature flag off: %j', icon => {
    rows = [row('termag'), worktree({ icon })];
    show();
    if (icon.choice === 'emoji') expect(card().querySelector('.pg-emoji')?.textContent).toBe('🚀');
    else expect(card().querySelector('img')?.getAttribute('src')).toBe(icon.src);
    expect(card().querySelector('.sc-chip')).not.toBeNull();
  });

  // a session's own icon takes its glyph slot, where the model's mark would be, so the model moves to the card's text.
  const own = { choice: 'emoji' as const, emoji: '🚀', imageId: null, src: null };
  const sc = () => card().querySelector<HTMLElement>('.sc')!;

  it("names the model in Standard's second line when the session has its own icon", () => {
    setSidebarView({ density: 'standard' });
    rows = [row('termag'), worktree({ icon: own })];
    show();
    expect(sc().querySelector('.pg-emoji')?.textContent).toBe('🚀');
    expect(sc().querySelector('.sc-l2 > .sc-model')?.textContent).toBe('Claude');
    expect(sc().querySelector('.sc-model-icon')).toBeNull();
    expect(sc().dataset.tip).toContain('Model: Claude');
    expect(sc().querySelector(':scope > .chat-sr')?.textContent).toContain('runs on Claude');
  });

  it("puts the model in the card's tooltip in Compact, where there is no second line", () => {
    rows = [row('termag'), worktree({ icon: own })];
    show();
    expect(sc().querySelector('.sc-l2')).toBeNull();
    expect(sc().dataset.tip).toContain('Model: Claude');
  });

  it.each(['standard', 'compact'] as const)("leaves a card without its own icon as it was, %s: the model's mark, no model line or tip", density => {
    setSidebarView({ density });
    rows = [row('termag'), worktree()];
    show();
    expect(sc().querySelector('.sc-l1 > .sc-model-icon')).not.toBeNull();
    expect(sc().querySelector('.sc-model')).toBeNull();
    expect(sc().dataset.tip).not.toContain('Model:');
  });

  it('renames it from a dialog, as a person\'s title', async () => {
    rows = [row('termag'), worktree()];
    const rename = vi.spyOn(chatsApi, 'rename').mockResolvedValue({ title: 'Phone ⌘K', titleAt: 'now', titleSource: 'person' });
    show();
    openMenu();
    pick('Rename…');
    const input = document.querySelector<HTMLInputElement>('.chat-project-name-field input')!;
    expect(input.value).toBe('⌘K on phones');
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'Phone ⌘K');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { document.querySelector<HTMLFormElement>('.chat-project-dialog form')!.requestSubmit(); });
    expect(rename).toHaveBeenCalledWith('termag', 'cmdk', 'Phone ⌘K');
    rename.mockRestore();
  });

  it("keeps a title as it is but makes it the person's, so Claude's next one doesn't replace it", async () => {
    rows = [row('termag'), worktree({ sessionTitleSource: 'claude' })];
    const rename = vi.spyOn(chatsApi, 'rename').mockResolvedValue({ title: '⌘K on phones', titleAt: 'now', titleSource: 'person' });
    show();
    openMenu();
    pick('Rename…');
    await act(async () => { document.querySelector<HTMLFormElement>('.chat-project-dialog form')!.requestSubmit(); });
    expect(rename).toHaveBeenCalledWith('termag', 'cmdk', '⌘K on phones');
    rename.mockRestore();
  });

  it('copies its link', async () => {
    rows = [row('termag'), worktree()];
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    show();
    openMenu();
    await act(async () => { pick('Copy link'); });
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/\/p\/termag\?ws=cmdk$/));
  });

  it("can't mark the session on screen unread: looking at it marks it seen", () => {
    rows = [row('termag'), worktree()];
    show('/p/termag?ws=cmdk');
    openMenu();
    const unread = [...document.querySelectorAll<HTMLElement>('.chat-ctx-menu [role="menuitem"]')].find(i => i.querySelector('.chat-add-label')?.textContent === 'Mark as unread')!;
    expect(unread.getAttribute('aria-disabled')).toBe('true');
    expect(unread.textContent).toContain("It's on screen");
  });

  it("can't mark a working session unread yet, and says why", () => {
    rows = [row('termag'), worktree({ status: 'working' })];
    show();
    openMenu();
    const unread = [...document.querySelectorAll<HTMLElement>('.chat-ctx-menu [role="menuitem"]')].find(i => i.querySelector('.chat-add-label')?.textContent === 'Mark as unread')!;
    expect(unread.getAttribute('aria-disabled')).toBe('true');
    expect(unread.textContent).toContain('Once it has finished its turn');
  });
});

describe("ProjectsList: the list's keys (user-projects-enabled)", () => {
  const worktree = (name: string, title: string): InboxRow => ({ ...row('termag'), key: `termag|${name}`, workstream: name, workstreamId: `termag-${name}`, sessionTitle: title });
  const cardOf = (title: string) => [...host.querySelectorAll<HTMLElement>('.sc')].find(c => c.querySelector('.sc-title')?.textContent === title)!;
  const press = (key: string, at: Element = document.activeElement!) => act(() => { at.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
  const focused = () => document.activeElement?.querySelector('.sc-title')?.textContent;
  beforeEach(() => {
    mocks.projectsOn = true;
    const p = project('termag', ['example-org/termag']);
    p.workstreams = [...p.workstreams, ...['a', 'b'].map(n => ({ id: `termag-${n}`, name: n, lastActiveAt: '2026-11-10T12:00:00Z' } as never))];
    projectsState = { ...projectsState, projects: [p] };
    rows = [{ ...row('termag'), workstreamId: 'termag-main', sessionTitle: 'Main' }, worktree('a', 'Alpha'), worktree('b', 'Beta')];
  });

  it('moves focus with j and k, and only while focus is in the list', () => {
    show();
    const titles = [...host.querySelectorAll('.sc .sc-title')].map(t => t.textContent);
    cardOf(titles[0]!).focus();
    press('j');
    expect(focused()).toBe(titles[1]);
    press('ArrowDown');
    expect(focused()).toBe(titles[2]);
    press('k');
    expect(focused()).toBe(titles[1]);
    // Typed anywhere else, the keys do nothing.
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    press('j', input);
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it('archives the focused card with e, and pins it with p', async () => {
    const mark = vi.spyOn(workstreamsApi, 'explorerArchive').mockResolvedValue({ id: 'termag-a', explorerArchivedAt: 'now' });
    show();
    cardOf('Alpha').focus();
    await act(async () => { cardOf('Alpha').dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true })); });
    expect(mark).toHaveBeenCalledWith('termag', 'termag-a', true);
    // Focus stays on it until it has left the list (useListKeys.test.tsx follows it on from there).
    expect(focused()).toBe('Alpha');
    cardOf('Beta').focus();
    press('p');
    expect(pinned.pin).toHaveBeenCalledWith({ workstreamId: 'termag-b', projectId: 'termag', workstream: 'b' });
    mark.mockRestore();
  });

  it("goes no further than the ends from a head, and reaches the list's keys from a card's own buttons", () => {
    show();
    const titles = [...host.querySelectorAll('.sc .sc-title')].map(t => t.textContent);
    const head = host.querySelector<HTMLElement>('.pj-fold')!;
    head.focus();
    press('k');
    // Nothing above the first head: focus stays on it.
    expect(document.activeElement).toBe(head);
    // From a card's floating Pin (a React Aria button), j still moves on.
    const pin = [...host.querySelectorAll<HTMLElement>('.sc-wrap')].find(w => w.querySelector('.sc-title')?.textContent === titles[0])!.querySelector<HTMLElement>('.sc-pin')!;
    pin.focus();
    press('j');
    expect(focused()).toBe(titles[1]);
  });

  it('publishes the project heads it draws for the collapsed rail', () => {
    let seen: readonly string[] | null = null;
    function Probe() { seen = useRailProjects(); return null; }
    const probe = document.createElement('div');
    const probeRoot = createRoot(probe);
    act(() => probeRoot.render(<Probe />));
    mocks.userProjects = [{ id: 'up-t', name: 'termag', archived: false, lastActiveAt: '2026-11-10T12:00:00Z' }];
    projectsState.projects.forEach(p => { (p as { userProjectId?: string }).userProjectId = 'up-t'; });
    show();
    expect(seen).toEqual(['up-t']);
    act(() => probeRoot.unmount());
  });

  it('tells a screen reader the keys', () => {
    show();
    const list = host.querySelector('.chat-projects')!;
    expect(document.getElementById(list.getAttribute('aria-describedby')!)?.textContent).toContain('j and k move between sessions');
  });
});
