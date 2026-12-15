// @vitest-environment jsdom
// The side panel's Agents tab: an agent the
// server still has going reads Needs you once its own chat's sidebar row waits
// on the person, as the strip above the composer says (agentsWaiting.ts
// withWaitingState), with the rows read from the simple UI's data.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';
import type { ChatAgent, ChatAgentsPage } from '../../chat/chatAgents';
import type { InboxRow } from '../../mobile/inbox';
import { AgentsTab } from './AgentsTab';

let data: { rows: Array<Pick<InboxRow, 'key' | 'status'>> } | null = null;
vi.mock('./simpleData', () => ({ useSimpleDataIfAny: () => data }));
let page: ChatAgentsPage | null = null;
vi.mock('../../chat/useChatAgents', () => ({ useChatAgents: () => page }));
vi.mock('../../services/api', () => ({ chatApi: { agents: vi.fn() } }));
vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ statusMap: {} }) }));

const agent = (id: string, workstream: string): ChatAgent => ({
  kind: 'ask', id, title: `Ask ${id}`, chat: { projectId: 'p1', workstream }, state: 'working',
  model: null, provider: null, costUsd: null, createdAt: '2026-11-24T10:00:00Z', endedAt: null,
});
const project = { id: 'p1', role: 'owner' } as unknown as Project;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  page = { agents: [agent('a', 'ask-a'), agent('b', 'ask-b')], next: null, counts: { total: 2, active: 2, costUsd: 0 } };
  data = null;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = () => act(() => root.render(<MemoryRouter><AgentsTab project={project} workstream="main" /></MemoryRouter>));
const labels = () => [...host.querySelectorAll('.agent-row')].map(b => b.getAttribute('aria-label'));

describe('AgentsTab', () => {
  it("reads an agent whose own chat waits on you as Needs you, from the sidebar's rows", () => {
    data = { rows: [{ key: 'p1|ask-a', status: 'waiting' }, { key: 'p1|ask-b', status: 'working' }] };
    render();
    expect(labels()).toEqual(['Ask a: ask · needs you. No turn counted yet. Open the ask', 'Ask b: ask · working. No turn counted yet. Open the ask']);
  });

  it("is the server's word outside the simple UI's data", () => {
    render();
    expect(labels()).toEqual(['Ask a: ask · working. No turn counted yet. Open the ask', 'Ask b: ask · working. No turn counted yet. Open the ask']);
  });
});
