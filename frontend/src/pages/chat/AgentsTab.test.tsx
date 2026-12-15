// @vitest-environment jsdom
// The side panel's Agents tab: where its rows go, how often it reads, and Show more.
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskView } from '../../chat/asks';
import type { ChatAgent, ChatAgentsPage } from '../../chat/chatAgents';

const mocks = vi.hoisted(() => ({
  agents: vi.fn(),
  first: null as ChatAgentsPage | null,
  firstArgs: [] as unknown[],
  statusMap: {} as Record<string, { status: string }>,
}));
vi.mock('../../services/api', () => ({ chatApi: { agents: mocks.agents } }));
vi.mock('../../chat/useChatAgents', () => ({
  useChatAgents: (...args: unknown[]) => { mocks.firstArgs = args; return mocks.first; },
}));
vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ statusMap: mocks.statusMap }) }));

import { AgentsTab } from './AgentsTab';
import { askStore, askTabId } from '../../chat/askStore';
import { resetAgentGroupsForTests } from '../../chat/agentGroups';
import { subagentStore } from '../../chat/subagentStore';
import type { SubagentView } from '../../chat/subagents';

const chat = 'p1|main';
const project = { id: 'p1', name: 'demo', instanceId: 'box-1', ownerUsername: 'ada', role: 'owner', workstreams: [], workflows: [] } as never;
// Newest first by letter, as the route orders them (createdAt desc): a is the newest.
const ask = (id: string, over: Partial<ChatAgent> = {}): ChatAgent => ({
  kind: 'ask', id, title: `Ask ${id}`, chat: { projectId: 'p9', workstream: `ask-${id}` }, state: 'done', model: null, provider: null,
  costUsd: 0.1, createdAt: `2026-11-24T00:00:${String(50 - (id.charCodeAt(0) - 97)).padStart(2, '0')}Z`, endedAt: '2026-11-24T00:01:00Z', ...over,
});
const page = (agents: ChatAgent[], next: string | null): ChatAgentsPage => ({ agents, next, counts: { total: 3, active: 0, costUsd: 0.3 } });

let root: Root;
let host: HTMLDivElement;
let where = '';
function Where() { where = useLocation().pathname + useLocation().search; return null; }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  vi.clearAllMocks();
  localStorage.clear();
  resetAgentGroupsForTests();
  mocks.first = null;
  mocks.statusMap = {};
  where = '';
});
afterEach(() => { act(() => root.unmount()); host.remove(); askStore.publish(chat, null); subagentStore.publish(chat, null); });

const render = async (openAgent?: (a: unknown) => void) => {
  await act(async () => {
    root.render(<MemoryRouter initialEntries={['/chat/p1']}><Where /><AgentsTab project={project} workstream="main" openAgent={openAgent} /></MemoryRouter>);
  });
};
const rows = () => [...host.querySelectorAll('.agent-row-name')].map(e => e.textContent);
const press = async (name: string) => {
  const row = [...host.querySelectorAll<HTMLElement>('.agent-row')].find(r => r.querySelector('.agent-row-name')?.textContent === name)!;
  await act(async () => { row.click(); });
};

describe('the Agents tab', () => {
  it('opens an ask the chat holds in its tab, and one it no longer holds in its chat', async () => {
    mocks.first = page([ask('a1'), ask('a2')], null);
    askStore.publish(chat, new Map([['a1', { thread: 'a1' } as AskView]]));
    const openAgent = vi.fn();
    await render(openAgent);
    await press('Ask a1');
    expect(openAgent).toHaveBeenCalledWith({ chat, id: askTabId('a1'), title: 'Ask a1' });
    await press('Ask a2');
    expect(openAgent).toHaveBeenCalledTimes(1);
    expect(where).toContain('p9');
  });

  it('opens every ask in its chat where the panel shows no agent tabs (a phone\'s overlay)', async () => {
    mocks.first = page([ask('a1')], null);
    askStore.publish(chat, new Map([['a1', { thread: 'a1' } as AskView]]));
    await render(undefined);
    await press('Ask a1');
    expect(where).toContain('p9');
  });

  it('reads as often as the card does while the session works', async () => {
    mocks.first = page([], null);
    await render();
    expect(mocks.firstArgs[2]).toBe(false);
    mocks.statusMap = { 'box-1|ada-demo-agent': { status: 'working' } };
    await render();
    expect(mocks.firstArgs[2]).toBe(true);
  });

  // The route over `all`, newest first, two to a page: a keyset cursor (createdAt, id), as chatAgents.ts pages.
  let all: ChatAgent[] = [];
  const cursorOf = (a: ChatAgent) => `${Date.parse(a.createdAt)}.${a.id}`;
  const after = (cursor: string | undefined) => {
    if (!cursor) return all;
    const dot = cursor.indexOf('.');
    const at = Number(cursor.slice(0, dot));
    const id = cursor.slice(dot + 1);
    return all.filter(a => Date.parse(a.createdAt) < at || (Date.parse(a.createdAt) === at && a.id < id));
  };
  const read = (cursor?: string, limit = 2): ChatAgentsPage => {
    const rest = after(cursor);
    const got = rest.slice(0, limit);
    return { agents: got, next: rest.length > limit ? cursorOf(got[got.length - 1]) : null, counts: { total: all.length, active: 0, costUsd: 0 } };
  };
  const serve = async (agents: ChatAgent[]) => {
    all = agents;
    mocks.first = read();
    await render();
  };
  const showMore = async () => { await act(async () => { host.querySelector<HTMLElement>('.agents-tab-more')!.click(); }); };
  const moreShown = () => host.querySelector('.agents-tab-more') != null;
  beforeEach(() => {
    all = [];
    mocks.agents.mockImplementation(async (_p: string, _w: string, o: { cursor?: string; limit?: number }) => read(o.cursor, o.limit));
  });

  it('reads one page on from the end of the later pages while the first page holds', async () => {
    await serve([ask('a'), ask('b'), ask('c'), ask('d'), ask('e'), ask('f'), ask('g')]);
    await showMore();
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
    mocks.agents.mockClear();
    // Nothing moved: no re-read of c and d, however many pages are held, so Show more never stops at the re-read's cap.
    await showMore();
    expect(mocks.agents.mock.calls).toEqual([['p1', 'main', { cursor: cursorOf(ask('d')) }]]);
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d', 'Ask e', 'Ask f']);
    expect(moreShown()).toBe(true);
  });

  it('shows a row the first page pushed past it while the later pages are read again, and if that read fails', async () => {
    await serve([ask('b'), ask('c'), ask('d')]);
    await showMore();
    expect(rows()).toEqual(['Ask b', 'Ask c', 'Ask d']);
    expect(moreShown()).toBe(false);
    // A new ask pushes c past the first page, and the read of the later pages fails: c stays, where the route has it.
    mocks.agents.mockRejectedValue(new Error('Network Error'));
    await serve([ask('a'), ask('b'), ask('c'), ask('d')]);
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
  });

  it('reads the later pages again when how many are going changes, so an older one that finished says so', async () => {
    all = [ask('a'), ask('b'), ask('c'), ask('d', { endedAt: null })];
    const going = { ...read(), counts: { total: 4, active: 1, costUsd: 0 } };
    mocks.first = going;
    await render();
    await showMore();
    mocks.agents.mockClear();
    // d, on the later page, finished: the first page holds the same rows, one fewer going.
    all = [ask('a'), ask('b'), ask('c'), ask('d')];
    mocks.first = { ...going, counts: { ...going.counts, active: 0 } };
    await render();
    expect(mocks.agents).toHaveBeenCalledWith('p1', 'main', expect.objectContaining({ cursor: cursorOf(ask('b')) }));
  });

  it('keeps the rows past where a capped re-read got to, and Show more goes on from them', async () => {
    const many = Array.from({ length: 300 }, (_, i) => ask(`n${String(300 - i).padStart(4, '0')}`, { createdAt: new Date(Date.UTC(2026, 10, 24) - i * 1000).toISOString() }));
    // A route that pages at most 20 at a time, so the re-read's five pages hold fewer than are shown.
    mocks.agents.mockImplementation(async (_p: string, _w: string, o: { cursor?: string; limit?: number }) => read(o.cursor, Math.min(o.limit ?? 20, 20)));
    await serve(many.slice(1));
    for (let i = 0; i < 7; i++) await showMore();
    expect(rows()).toHaveLength(2 + 140);
    // A newer one: the re-read (one page of the pushed row, then four of 20) stops short of the 140 held.
    await serve(many);
    expect(rows()).toHaveLength(2 + 141);
    expect(moreShown()).toBe(true);
    await showMore();
    expect(rows()).toHaveLength(2 + 141 + 20);
  });

  it('says Show more again once a re-read of the later pages lands after a Show more failed', async () => {
    await serve([ask('a'), ask('b', { endedAt: null }), ask('c'), ask('d'), ask('e'), ask('f')]);
    await showMore();
    mocks.agents.mockRejectedValueOnce(new Error('Network Error'));
    await showMore();
    const label = () => host.querySelector('.agents-tab-more')?.textContent;
    expect(label()).toContain('Couldn’t load more');
    // b finished: the later pages are read again, and that read lands.
    mocks.first = { ...read(), counts: { ...read().counts, active: 1 } };
    await render();
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
    expect(label()).toBe('Show more');
  });

  it("doesn't grow the later pages when they are read again with nothing moved", async () => {
    await serve([ask('a'), ask('b', { endedAt: null }), ask('c'), ask('d'), ask('e'), ask('f')]);
    // The route's own page of 50 when Show more asks for no limit: here two, so c and d are past the first page.
    mocks.agents.mockImplementation(async (_p: string, _w: string, o: { cursor?: string; limit?: number }) => read(o.cursor, o.limit ?? 2));
    await showMore();
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
    // b finished: the re-read asks for 200 from the first page's end, and keeps only through d.
    all = [ask('a'), ask('b'), ask('c'), ask('d'), ask('e'), ask('f')];
    mocks.first = { ...read(), counts: { ...read().counts, active: 1 } };
    await render();
    mocks.first = { ...read(), counts: { ...read().counts, active: 0 } };
    await render();
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
    await showMore();
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d', 'Ask e', 'Ask f']);
  });

  it('goes on after the row that took the place of a last held row that retired, not from past what the re-read read', async () => {
    const letters = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
    await serve(letters.map(l => ask(l)));
    await showMore();
    await showMore();
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d', 'Ask e', 'Ask f']);
    // e and f, the last held, retired: the re-read of four from b's end reads c, d, g and h, and keeps through g, the
    // row in f's place, so as many show as did.
    await serve(letters.filter(l => l !== 'e' && l !== 'f').map(l => ask(l)));
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d', 'Ask g']);
    mocks.agents.mockClear();
    await showMore();
    expect(mocks.agents.mock.calls).toEqual([['p1', 'main', { cursor: cursorOf(ask('g')) }]]);
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d', 'Ask g', 'Ask h', 'Ask i']);
  });

  it('keeps the rows a newer agent pushes past the first page after Show more', async () => {
    await serve([ask('b'), ask('c'), ask('d')]);
    await showMore();
    expect(rows()).toEqual(['Ask b', 'Ask c', 'Ask d']);
    // A new ask: the first page is now a and b, and c is past it, before d.
    await serve([ask('a'), ask('b'), ask('c'), ask('d')]);
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
    expect(moreShown()).toBe(false);
  });

  it('keeps a row a newer agent pushes past the first page while Show more is still reading', async () => {
    let resolve!: (p: ChatAgentsPage) => void;
    mocks.agents.mockImplementationOnce(() => new Promise<ChatAgentsPage>(r => { resolve = r; }));
    await serve([ask('b'), ask('c'), ask('d')]);
    await showMore();
    expect(mocks.agents).toHaveBeenCalledWith('p1', 'main', { cursor: cursorOf(ask('c')) });
    await serve([ask('a'), ask('b'), ask('c'), ask('d')]);
    // The read from the old end answers late, and is not the one shown.
    await act(async () => { resolve(page([ask('d')], null)); });
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
  });

  it('drops a row that leaves the first page without being pushed past it (a retired spawn)', async () => {
    await serve([ask('b'), ask('c'), ask('d'), ask('e')]);
    await showMore();
    expect(rows()).toEqual(['Ask b', 'Ask c', 'Ask d', 'Ask e']);
    // c retired: the first page is b and d now, and c, newer than d, is gone, not pushed.
    await serve([ask('b'), ask('d'), ask('e')]);
    expect(rows()).toEqual(['Ask b', 'Ask d', 'Ask e']);
  });

  it('drops a retired spawn a later page held, and keeps Show more only while there are more', async () => {
    await serve([ask('a'), ask('b'), ask('c'), ask('d'), ask('e')]);
    await showMore();
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask d']);
    expect(moreShown()).toBe(true);
    // d, on the second page, retired: the first page holds the same rows, one fewer in all.
    await serve([ask('a'), ask('b'), ask('c'), ask('e')]);
    expect(rows()).toEqual(['Ask a', 'Ask b', 'Ask c', 'Ask e']);
    expect(moreShown()).toBe(false);
    // c and e retired too: the first page holds them all, and the later pages and Show more go.
    await serve([ask('a'), ask('b')]);
    expect(rows()).toEqual(['Ask a', 'Ask b']);
    expect(moreShown()).toBe(false);
  });

  it('drops the older spawn of a respawned child that was the first page\'s last row', async () => {
    const spawn = (id: string, title: string) => ask(id, { kind: 'session', title });
    await serve([ask('b'), spawn('c', 'Child'), ask('d'), ask('e')]);
    await showMore();
    expect(rows()).toEqual(['Ask b', 'Child', 'Ask d', 'Ask e']);
    // The child respawned: the route lists only its newest spawn, a, so c is gone, though older than b.
    await serve([spawn('a', 'Child again'), ask('b'), ask('d'), ask('e')]);
    expect(rows()).toEqual(['Child again', 'Ask b', 'Ask d', 'Ask e']);
  });

  it("offers Keep as a session only for a chat the route says can be kept, not an archived one", async () => {
    mocks.first = page([ask('a1', { kept: false }), ask('a2', { kept: false, keepable: false })], null);
    await render();
    // Per row, in order: a1 has the button, the archived a2 none.
    const keeps = [...host.querySelectorAll('.agents-tab-row')].map(r => [r.querySelector('.agent-row-name')?.textContent, r.querySelector('.agents-tab-keep') != null]);
    expect(keeps).toEqual([['Ask a1', true], ['Ask a2', false]]);
  });

  it('disables a row with nowhere to open', async () => {
    mocks.first = page([
      ask('a', { kind: 'session', title: 'Never made', chat: null }),
      ask('b', { title: 'No chat', chat: null }),
    ], null);
    subagentStore.publish(chat, [{ id: 's1', description: 'Sub one', status: 'done', tokens: null, durationMs: 1000, call: {}, report: null } as unknown as SubagentView]);
    await render(undefined);
    const disabled = [...host.querySelectorAll<HTMLButtonElement>('.agent-row')].map(r => [r.querySelector('.agent-row-name')?.textContent, r.disabled]);
    expect(disabled).toEqual([['Sub one', true], ['Never made', true], ['No chat', true]]);
    // With agent tabs, the ask with no chat still opens its tab, and the subagent its transcript.
    await render(vi.fn());
    const enabled = [...host.querySelectorAll<HTMLButtonElement>('.agent-row')].map(r => r.disabled);
    expect(enabled).toEqual([false, true, false]);
  });

  // The tab's status groups (chat/agentGroups.ts): Running, Errored, Completed, Canceled; each folds, and the
  // grip's arrow keys reorder them, both kept for the browser.
  describe('the status groups', () => {
    const groups = () => [...host.querySelectorAll('.agents-tab-group')].map(g => ({
      name: g.querySelector('.agents-tab-group-name')?.textContent,
      rows: [...g.querySelectorAll('.agent-row-name')].map(e => e.textContent),
    }));
    const toggle = async (name: string) => {
      const t = [...host.querySelectorAll<HTMLElement>('.agents-tab-group-toggle')].find(b => b.querySelector('.agents-tab-group-name')?.textContent === name)!;
      await act(async () => { t.click(); });
    };

    it('lists the agents under their status\'s group, in the default order, hiding an empty one', async () => {
      mocks.first = page([
        ask('a', { state: 'working', endedAt: null }),
        ask('b', { state: 'failed' }),
        ask('c' /* done */),
        ask('d', { state: 'canceled' }),
      ], null);
      await render();
      expect(groups()).toEqual([
        { name: 'Running', rows: ['Ask a'] },
        { name: 'Errored', rows: ['Ask b'] },
        { name: 'Completed', rows: ['Ask c'] },
        { name: 'Canceled', rows: ['Ask d'] },
      ]);
      // One the end sweep stamped with its state still going reads Canceled, as its mark does.
      mocks.first = page([ask('e', { state: 'working', endedAt: '2026-11-24T00:02:00Z' })], null);
      await render();
      expect(groups()).toEqual([{ name: 'Canceled', rows: ['Ask e'] }]);
    });

    it('folds a group on its head, and keeps the fold across a render', async () => {
      mocks.first = page([ask('a'), ask('b', { state: 'working', endedAt: null })], null);
      await render();
      await toggle('Completed');
      expect(groups()).toEqual([{ name: 'Running', rows: ['Ask b'] }, { name: 'Completed', rows: [] }]);
      expect([...host.querySelectorAll('.agents-tab-group-toggle')].map(t => t.getAttribute('aria-expanded'))).toEqual(['true', 'false']);
      await render();
      expect(groups()).toEqual([{ name: 'Running', rows: ['Ask b'] }, { name: 'Completed', rows: [] }]);
      await toggle('Completed');
      expect(groups().find(g => g.name === 'Completed')?.rows).toEqual(['Ask a']);
    });

    it('moves a group on its grip\'s arrow keys, past the next shown group only', async () => {
      mocks.first = page([ask('a'), ask('b', { state: 'failed' })], null);
      await render();
      const grip = () => [...host.querySelectorAll<HTMLElement>('.agents-tab-group-grip')].find(g => g.getAttribute('aria-label')?.includes('Errored'))!;
      // Already first: up goes nowhere, never into the empty groups hidden between.
      await act(async () => { grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
      expect(groups().map(g => g.name)).toEqual(['Errored', 'Completed']);
      await act(async () => { grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
      expect(groups().map(g => g.name)).toEqual(['Completed', 'Errored']);
      await act(async () => { grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
      expect(groups().map(g => g.name)).toEqual(['Errored', 'Completed']);
      // The order is kept across a render: a group that shows later takes the place it was moved to.
      await act(async () => { grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
      mocks.first = page([ask('a'), ask('b', { state: 'failed' }), ask('c', { state: 'working', endedAt: null })], null);
      await render();
      expect(groups().map(g => g.name)).toEqual(['Running', 'Completed', 'Errored']);
    });

    it('drops a dragged group before or after its target by the half it lands on', async () => {
      mocks.first = page([ask('a'), ask('b', { state: 'failed' })], null);
      await render();
      const fire = (el: Element, type: string, props: MouseEventInit = {}) => {
        const e = new MouseEvent(type, { bubbles: true, ...props });
        Object.defineProperty(e, 'dataTransfer', { value: { setData: vi.fn(), effectAllowed: '' } });
        el.dispatchEvent(e);
      };
      const grip = [...host.querySelectorAll<HTMLElement>('.agents-tab-group-grip')].find(g => g.getAttribute('aria-label')?.includes('Errored'))!;
      const completed = [...host.querySelectorAll<HTMLElement>('.agents-tab-group')].find(g => g.querySelector('.agents-tab-group-name')?.textContent === 'Completed')!;
      await act(async () => { fire(grip, 'dragstart'); });
      // jsdom's rects are all zero: clientY past the middle lands after, so a downward drop moves the group.
      await act(async () => { fire(completed, 'drop', { clientY: 1 }); });
      expect(groups().map(g => g.name)).toEqual(['Completed', 'Errored']);
    });
  });
});
