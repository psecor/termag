// @vitest-environment jsdom
// Open on a waiting agent above the composer (AgentsNeedYou.tsx): an ask this chat
// sent opens its agent tab only where the side panel draws agent tabs, which it does with subagents on
// (SidePanel.tsx agentChat); without, Open goes to the ask's own chat rather than a panel that never shows it.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';
import type { InboxRow } from '../../mobile/inbox';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  flags: {} as Record<string, boolean>,
  noBoxes: [] as unknown[],
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: vi.fn(), reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn(), agents: vi.fn(() => new Promise(() => {})), asks: vi.fn(() => new Promise(() => {})) },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../flags', async importOriginal => {
  const real = await importOriginal<typeof import('../../flags')>();
  return { ...real, useFlag: (key: string, fallback: boolean) => mocks.flags[key] ?? fallback };
});
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn() }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: { subscribe: () => () => {}, getSnapshot: () => mocks.noBoxes, hasLoaded: () => true, isGone: () => false, lookFor: () => {} },
}));
vi.mock('../../chat/chatEvents', () => ({ chatEvents: { subscribe: () => () => {}, subscribeReconnect: () => () => {} } }));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));
vi.mock('../../chat/useChatAgents', () => ({ useChatAgents: () => null }));
// The strip itself is AgentsNeedYou.test.tsx's: here, one Open on an ask this chat sent.
const ask = { key: 'p1|ask-t1', projectId: 'p1', workstream: 'ask-t1', askThreadId: 't1', askParent: { projectId: 'p1', workstream: 'main' } } as unknown as InboxRow;
vi.mock('./AgentsNeedYou', () => ({
  AgentsNeedYou: ({ onOpen }: { onOpen: (r: InboxRow) => void }) => <button type="button" className="test-open" onClick={() => onOpen(ask)}>Open</button>,
}));

import { SdkChatView } from './SdkChatView';
import { ChatChromeProvider } from './chatChrome';
import { FLAGS } from '../../flags';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

let root: Root;
let container: HTMLDivElement;
let where = '';
function Where() { const l = useLocation(); where = `${l.pathname}${l.search}`; return null; }

async function render(showAgent: (agent: unknown) => void) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const chrome = { mode: 'docked' as const, historyOpen: false, openHistory: () => {}, closeHistory: () => {}, refresh: true, sidePanel: { open: false, toggle: () => {}, showAgent } };
  await act(async () => {
    root.render(<MemoryRouter initialEntries={['/p/p1']}><ChatChromeProvider value={chrome}><SdkChatView project={project} workstream="main" /></ChatChromeProvider><Where /></MemoryRouter>);
  });
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.history.mockImplementation(() => new Promise(() => {}));
  where = '';
});
afterEach(() => {
  if (container?.isConnected) { act(() => root.unmount()); container.remove(); }
});

const open = () => act(() => { (container.querySelector('.test-open') as HTMLButtonElement).click(); });

describe('SdkChatView: Open on a waiting ask this chat sent', () => {
  it("goes to the ask's chat where the panel draws no agent tabs (subagents off)", async () => {
    mocks.flags = { [FLAGS.chatAgentsPanel]: true, [FLAGS.chatSubagents]: false };
    const showAgent = vi.fn<(agent: unknown) => void>();
    await render(showAgent);
    open();
    expect(showAgent).not.toHaveBeenCalled();
    expect(where).toBe('/p/p1?ws=ask-t1');
  });

  it('opens its agent tab with subagents on', async () => {
    mocks.flags = { [FLAGS.chatAgentsPanel]: true, [FLAGS.chatSubagents]: true };
    const showAgent = vi.fn<(agent: unknown) => void>();
    await render(showAgent);
    open();
    expect(showAgent).toHaveBeenCalledWith(expect.objectContaining({ chat: 'p1|main', id: expect.stringContaining('t1') }));
    expect(where).toBe('/p/p1');
  });
});
