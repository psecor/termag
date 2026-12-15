// @vitest-environment jsdom
// The phone's Sessions button says how many sessions need you.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxRow } from '../../mobile/inbox';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { ChatChromeProvider, ChatHistoryButton, type ChatChrome } from './chatChrome';
import { chatHref } from '../../chat/simpleChat';

let data: { rows: InboxRow[]; live: Map<string, unknown>; setupOf: Map<string, string>; unseen: Set<string>; links?: unknown[] } | null;
vi.mock('./simpleData', () => ({ useSimpleDataIfAny: () => data }));
const pinned = vi.hoisted(() => ({ ids: [] as string[], wanted: [] as boolean[] }));
// As the real hook: unwanted, it reads no pins (and asks the server for none).
vi.mock('../../chat/sessionPins', () => ({ useSessionPins: (_given: unknown, wanted = true) => {
  pinned.wanted.push(wanted);
  return { pins: wanted ? pinned.ids.map(workstreamId => ({ workstreamId })) : [] };
} }));
const sidebar = vi.hoisted(() => ({ show: 'tabs' as 'tabs' | 'projects' }));
vi.mock('../../chat/sidebarView', async importOriginal => ({
  ...(await importOriginal<typeof import('../../chat/sidebarView')>()),
  useSidebarView: () => ({ show: sidebar.show }),
}));
const flagsOn = vi.hoisted(() => new Set<string>());
vi.mock('../../flags', async importOriginal => ({
  ...(await importOriginal<typeof import('../../flags')>()),
  useFlag: (key: string, fallback: boolean) => (flagsOn.has(key) ? true : fallback),
}));

function row(id: string, status: InboxRow['status'], waitingReason: InboxRow['waitingReason'] = null): InboxRow {
  return {
    key: `${id}|main`, projectId: id, projectName: id, workstream: 'main', owner: 'ada', shared: false, provider: 'claude-chat',
    instanceId: 'box-1', kind: 'normal', pinned: false, status, waitingReason, updatedAt: null, message: null,
    contextTokens: null, rateLimited: null, review: null, ring: null, band: 'other',
  } as InboxRow;
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  data = { rows: [], live: new Map(), setupOf: new Map(), unseen: new Set() };
  flagsOn.clear();
  pinned.ids = [];
  pinned.wanted = [];
  sidebar.show = 'tabs';
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function show(mode: ChatChrome['mode'] = 'drawer', at?: string) {
  const value: ChatChrome = { mode, historyOpen: false, openHistory: () => {}, closeHistory: () => {} };
  const button = <ChatChromeProvider value={value}><ChatHistoryButton /></ChatChromeProvider>;
  act(() => root.render(at ? <MemoryRouter key={at} initialEntries={[at]}>{button}</MemoryRouter> : button));
}
const button = () => host.querySelector('button');

describe('ChatHistoryButton', () => {
  it('shows how many sessions need you, and says so in its name', () => {
    data!.rows = [row('a', 'waiting', 'approval'), row('b', 'waiting'), row('c', 'working'), row('d', 'idle'), row('e', 'not_running')];
    show();
    expect(button()?.textContent).toBe('Sessions2');
    expect(button()?.getAttribute('aria-label')).toBe('Sessions, 2 sessions need you');
    expect(host.querySelector('.chat-history-count')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('says one session needs you in the singular', () => {
    data!.rows = [row('a', 'waiting'), row('d', 'idle')];
    show();
    expect(button()?.getAttribute('aria-label')).toBe('Sessions, 1 session needs you');
  });

  it('shows no count when nothing needs you, or without the page\'s data', () => {
    data!.rows = [row('c', 'working'), row('d', 'idle')];
    show();
    expect(host.querySelector('.chat-history-count')).toBeNull();
    expect(button()?.hasAttribute('aria-label')).toBe(false);
    data = null;
    show();
    expect(host.querySelector('.chat-history-count')).toBeNull();
  });

  it('is not there while the list sits beside the chat', () => {
    data!.rows = [row('a', 'waiting')];
    show('docked');
    expect(button()).toBeNull();
  });

  describe('with chat-agents-panel-enabled', () => {
    const askOf = (child: string, parent: string) => ({ projectId: child, workstream: 'main', parentProjectId: parent, parentWorkstream: 'main' });

    it('counts a session once for its asks that need you', () => {
      flagsOn.add('chat-agents-panel-enabled');
      data!.rows = [row('a', 'idle'), row('b', 'waiting', 'approval'), row('c', 'waiting')];
      data!.links = [askOf('b', 'a'), askOf('c', 'a')];
      show();
      expect(button()?.textContent).toBe('Sessions1');
    });

    it('counts the open ask as its own row, as the list keeps it: a failure there needs you', () => {
      flagsOn.add('chat-agents-panel-enabled');
      data!.rows = [row('a', 'idle'), row('b', 'idle')];
      data!.links = [askOf('b', 'a')];
      data!.live.set('b|main', { tone: 'error', text: 'Failed', preview: null });
      // One router, moved in place, as the app moves from chat to chat: the count follows the route.
      let go: (to: string) => void = () => {};
      function Nav() { go = useNavigate(); return null; }
      const value: ChatChrome = { mode: 'drawer', historyOpen: false, openHistory: () => {}, closeHistory: () => {} };
      act(() => root.render(
        <MemoryRouter initialEntries={[chatHref('b', 'main')]}><Nav /><ChatChromeProvider value={value}><ChatHistoryButton /></ChatChromeProvider></MemoryRouter>,
      ));
      expect(button()?.textContent).toBe('Sessions1');
      act(() => go(chatHref('a', 'main')));
      expect(button()?.textContent).toBe('Sessions');
      act(() => go(chatHref('b', 'main')));
      expect(button()?.textContent).toBe('Sessions1');
    });

    it('wants the pins only for the Projects view with the flag on, so nothing else loads them', () => {
      const at = () => {
        pinned.wanted = [];
        const value: ChatChrome = { mode: 'drawer', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, refresh: true };
        act(() => root.render(<MemoryRouter><ChatChromeProvider value={value}><ChatHistoryButton /></ChatChromeProvider></MemoryRouter>));
        return pinned.wanted;
      };
      sidebar.show = 'projects';
      expect(at()).not.toContain(true);
      flagsOn.add('chat-agents-panel-enabled');
      expect(at()).toContain(true);
      sidebar.show = 'tabs';
      expect(at()).not.toContain(true);
    });

    it('counts a pinned ask as its own row in the Projects view, as that list keeps it, and not in the tabs view', () => {
      flagsOn.add('chat-agents-panel-enabled');
      data!.rows = [row('a', 'idle'), { ...row('b', 'idle'), workstreamId: 'ws-b' }];
      data!.links = [askOf('b', 'a')];
      data!.live.set('b|main', { tone: 'error', text: 'Failed', preview: null });
      pinned.ids = ['ws-b'];
      const at = (refresh: boolean) => {
        const value: ChatChrome = { mode: 'drawer', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, refresh };
        act(() => root.render(<MemoryRouter><ChatChromeProvider value={value}><ChatHistoryButton /></ChatChromeProvider></MemoryRouter>));
      };
      at(true);
      expect(button()?.textContent).toBe('Sessions');
      sidebar.show = 'projects';
      at(true);
      expect(button()?.textContent).toBe('Sessions1');
      at(false);
      expect(button()?.textContent).toBe('Sessions');
    });
  });
});
