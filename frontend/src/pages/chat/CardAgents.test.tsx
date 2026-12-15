// @vitest-environment jsdom
// The context card's one agents list: an ask's own
// agents under it, what each row says to a screen reader, and a row with
// nowhere to go.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatAgent, ChatAgentsPage } from '../../chat/chatAgents';
import type { SubagentView } from '../../chat/subagents';
import type { ToolItem } from '../../chat/toolRuns';
import { CardAgentsSection } from './CardAgents';
import { resetAgentGroupsForTests } from '../../chat/agentGroups';
import type { SubagentsUi } from './Subagents';

const mocks = vi.hoisted(() => ({ nested: true, history: vi.fn(), asks: vi.fn() }));
// The flags module wholly mocked (not importActual): a flag's key is its name, and only the nested one is read.
vi.mock('../../flags', () => ({
  FLAGS: new Proxy({}, { get: (_t, name) => (name === 'chatNestedAgents' ? 'chat-nested-agents-enabled' : String(name)) }),
  useFlag: <T,>(key: string, fallback: T) => (key === 'chat-nested-agents-enabled' ? mocks.nested as T : fallback),
}));
vi.mock('../../services/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/api')>();
  return { ...actual, chatApi: { ...actual.chatApi, history: mocks.history, asks: mocks.asks } };
});

const agent = (over: Partial<ChatAgent>): ChatAgent => ({
  kind: 'ask', id: 't1', title: 'Check the build', chat: { projectId: 'p4', workstream: 'ask-t1' }, state: 'working', model: null, provider: null,
  costUsd: 0.42, createdAt: '2026-11-24T13:00:00.000Z', endedAt: null, ...over,
});
const page = (agents: ChatAgent[]): ChatAgentsPage => ({ agents, next: null, counts: { total: agents.length, active: 1, costUsd: 0.42 } });
const call = (id: string, description: string) => ({ type: 'tool_use', id, name: 'Agent', input: { description, prompt: 'go', subagent_type: 'general-purpose' } });

function Where() {
  const at = useLocation();
  return <div className="where">{at.pathname + at.search}</div>;
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
  localStorage.clear();
  resetAgentGroupsForTests();
  mocks.nested = true;
  mocks.history.mockReset(); mocks.asks.mockReset();
  mocks.history.mockImplementation((_p: string, ws: string) => Promise.resolve(ws === 'ask-t1' ? {
    sessionId: null, running: false,
    entries: [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'build' } },
      { type: 'assistant', message: { id: 'm1', content: [call('f', 'Its own subagent')] } },
    ],
  } : { sessionId: null, running: false, entries: [] }));
  mocks.asks.mockResolvedValue({ threads: [] });
});
afterEach(() => { act(() => root.unmount()); });

const render = (el: React.ReactNode) => act(() => root.render(
  <MemoryRouter initialEntries={['/x']}><Routes><Route path="*" element={<>{el}<Where /></>} /></Routes></MemoryRouter>,
));
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const rows = () => [...host.querySelectorAll<HTMLButtonElement>('.agent-row')];

describe('the card\'s agents', () => {
  it('nest what an ask\'s own session runs under it, and a nested row opens that session', async () => {
    render(<CardAgentsSection subagents={[]} subagentsUi={null} page={page([agent({})])} asksUi={null} />);
    await flush();
    expect(mocks.history).toHaveBeenCalledWith('p4', 'ask-t1');
    expect([...host.querySelectorAll('.agent-row-children .agent-row-name')].map(e => e.textContent)).toEqual(['Its own subagent']);
    act(() => host.querySelector<HTMLButtonElement>('.agent-row-children .agent-row')!.click());
    expect(host.querySelector('.where')?.textContent).toContain('ask-t1');
  });

  it('nest nothing with nested agents off', async () => {
    mocks.nested = false;
    render(<CardAgentsSection subagents={[]} subagentsUi={null} page={page([agent({})])} asksUi={null} />);
    await flush();
    expect(mocks.history).not.toHaveBeenCalled();
    expect(host.querySelector('.agent-row-children')).toBeNull();
  });

  it('say their dollars, or that none are counted yet, in their accessible names', () => {
    mocks.nested = false;
    render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null}
      page={page([agent({}), agent({ kind: 'session', id: 's1', title: 'Fix it', costUsd: null, chat: { projectId: 'p1', workstream: 'ws-s1' } })])} />);
    expect(rows().map(b => b.getAttribute('aria-label'))).toEqual([
      'Check the build: ask · working. $0.42 so far. Open the ask',
      'Fix it: session · working. No turn counted yet. Open its session',
    ]);
  });

  it('say a subagent\'s tokens in its accessible name', () => {
    const outerCall: ToolItem = { kind: 'tool', key: 'tool:o', id: 'o', name: 'Agent', input: { description: 'Look around' }, inputJson: '', result: null, isError: false, done: true };
    const view = {
      id: 'o', call: outerCall, description: 'Look around', agentType: null, prompt: null, background: false, status: 'done', step: null,
      tokens: 2400, toolUses: null, durationMs: null, model: null, report: null, agentId: null, items: [], nested: { items: [], subagents: {}, running: false },
    } as unknown as SubagentView;
    const ui: SubagentsUi = { byId: new Map([['o', view]]), open: vi.fn(), shownId: null };
    render(<CardAgentsSection subagents={[view]} subagentsUi={ui} page={null} asksUi={null} />);
    expect(rows()[0].getAttribute('aria-label')).toContain('2.4k tokens.');
    expect(host.querySelector('.agent-row-cost')?.getAttribute('title')).toBeNull();
  });

  it('disable a spawned session whose session was never made: there is nowhere to open', () => {
    mocks.nested = false;
    render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null} page={page([agent({ kind: 'session', id: 's1', chat: null, state: 'failed' })])} />);
    const row = rows()[0];
    expect(row.disabled || row.getAttribute('aria-disabled') === 'true' || row.hasAttribute('data-disabled')).toBe(true);
    expect(row.getAttribute('aria-label')).toContain('Nothing to open yet');
  });

  // The card's rows are grouped as the panel tab's are (chat/agentGroups.ts), and the two share the prefs: each
  // group folds, and the grip's arrow keys or a drag reorder the groups, both kept for the browser.
  describe('the status groups', () => {
    const groups = () => [...host.querySelectorAll('.agents-tab-group')].map(g => ({
      name: g.querySelector('.agents-tab-group-name')?.textContent,
      rows: [...g.querySelectorAll('.agent-row-name')].map(e => e.textContent),
    }));
    const toggle = async (name: string) => {
      const t = [...host.querySelectorAll<HTMLElement>('.agents-tab-group-toggle')].find(b => b.querySelector('.agents-tab-group-name')?.textContent === name)!;
      await act(async () => { t.click(); });
    };
    beforeEach(() => { mocks.nested = false; });

    it('render nothing while the first read is out, and not crash on the rows arriving (the hooks run every render)', () => {
      // The card mounts before the first agents read lands (page null, no subagents), and stays mounted under it:
      // grouping hooks after the empty-state return would be a changed hook count once rows arrive.
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null} page={null} />);
      expect(host.querySelector('.ctx-agents')).toBeNull();
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null} page={page([agent({ id: 't1', state: 'working', endedAt: null })])} />);
      expect(groups()).toEqual([{ name: 'Running', rows: ['Check the build'] }]);
    });

    it('group the rows by where each stands, in the default order, hiding an empty group', () => {
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null} page={page([
        agent({ id: 't1', state: 'working', endedAt: null }),
        agent({ id: 't2', title: 'Errored one', state: 'failed' }),
        agent({ id: 't3', title: 'Done one', state: 'done' }),
        agent({ id: 't4', title: 'Dropped one', state: 'canceled' }),
      ])} />);
      expect(groups()).toEqual([
        { name: 'Running', rows: ['Check the build'] },
        { name: 'Errored', rows: ['Errored one'] },
        { name: 'Completed', rows: ['Done one'] },
        { name: 'Canceled', rows: ['Dropped one'] },
      ]);
      // One the end sweep stamped with its state still going reads Canceled, as its mark does.
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null}
        page={page([agent({ id: 't5', title: 'Swept one', state: 'working', endedAt: '2026-11-24T00:02:00Z' })])} />);
      expect(groups()).toEqual([{ name: 'Canceled', rows: ['Swept one'] }]);
    });

    it('fold a group on its head, and keep the fold across a render, shared with the panel tab', async () => {
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null}
        page={page([agent({ id: 't1', title: 'Done one', state: 'done' }), agent({ id: 't2', state: 'working', endedAt: null })])} />);
      await toggle('Completed');
      expect(groups()).toEqual([{ name: 'Running', rows: ['Check the build'] }, { name: 'Completed', rows: [] }]);
      expect([...host.querySelectorAll('.agents-tab-group-toggle')].map(t => t.getAttribute('aria-expanded'))).toEqual(['true', 'false']);
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null}
        page={page([agent({ id: 't1', title: 'Done one', state: 'done' }), agent({ id: 't2', state: 'working', endedAt: null })])} />);
      expect(groups()).toEqual([{ name: 'Running', rows: ['Check the build'] }, { name: 'Completed', rows: [] }]);
      await toggle('Completed');
      expect(groups().find(g => g.name === 'Completed')?.rows).toEqual(['Done one']);
    });

    it('move a group on its grip\'s arrow keys, past the next shown group only', () => {
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null}
        page={page([agent({ id: 't1', title: 'Done one', state: 'done' }), agent({ id: 't2', title: 'Errored one', state: 'failed' })])} />);
      const grip = () => [...host.querySelectorAll<HTMLElement>('.agents-tab-group-grip')].find(g => g.getAttribute('aria-label')?.includes('Errored'))!;
      // Already first: up goes nowhere, never into the empty groups hidden between.
      act(() => { grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
      expect(groups().map(g => g.name)).toEqual(['Errored', 'Completed']);
      act(() => { grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
      expect(groups().map(g => g.name)).toEqual(['Completed', 'Errored']);
      act(() => { grip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
      expect(groups().map(g => g.name)).toEqual(['Errored', 'Completed']);
    });

    it('drop a dragged group before or after its target by the half it lands on', () => {
      render(<CardAgentsSection subagents={[]} subagentsUi={null} asksUi={null}
        page={page([agent({ id: 't1', title: 'Done one', state: 'done' }), agent({ id: 't2', title: 'Errored one', state: 'failed' })])} />);
      const fire = (el: Element, type: string, props: MouseEventInit = {}) => {
        const e = new MouseEvent(type, { bubbles: true, ...props });
        Object.defineProperty(e, 'dataTransfer', { value: { setData: vi.fn(), effectAllowed: '' } });
        el.dispatchEvent(e);
      };
      const grip = [...host.querySelectorAll<HTMLElement>('.agents-tab-group-grip')].find(g => g.getAttribute('aria-label')?.includes('Errored'))!;
      const completed = [...host.querySelectorAll<HTMLElement>('.agents-tab-group')].find(g => g.querySelector('.agents-tab-group-name')?.textContent === 'Completed')!;
      act(() => { fire(grip, 'dragstart'); });
      // jsdom's rects are all zero: clientY past the middle lands after, so a downward drop moves the group.
      act(() => { fire(completed, 'drop', { clientY: 1 }); });
      expect(groups().map(g => g.name)).toEqual(['Completed', 'Errored']);
    });
  });
});
