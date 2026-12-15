// @vitest-environment jsdom
// A new session whose first message New session handed to the orchestrator shows it wherever it's opened,
// while its project is still being set up and its box isn't up: held on the orchestrator, "sent as soon as Claude is
// ready", in every tab, never sent again from this one. And anything queued in this browser goes to the
// orchestrator as soon as the history says a send there is taken, rather than waiting here for the box.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  models: vi.fn(),
  noBoxes: [] as unknown[],
  publish: vi.fn(),
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  providersApi: { models: mocks.models },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn(async () => {}) }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: {
    subscribe: () => () => {},
    getSnapshot: () => mocks.noBoxes,
    hasLoaded: () => true,
    isGone: () => false,
    lookFor: () => {},
    reload: async () => {},
  },
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: () => () => {}, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/chatLiveStatus', async importOriginal => ({
  ...(await importOriginal<typeof import('../../chat/chatLiveStatus')>()),
  publishChatStatus: mocks.publish,
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

import { SdkChatView } from './SdkChatView';
import { resetBackendChoicesForTests } from '../../providers/useBackendChoices';
import { readQueued, writeQueued } from '../../chat/newChat';
import { SETTLED_EVENT } from '../../chat/useQueuedMessage';

/** A new session's checkout, still being cloned on a box that's still coming up. */
const settingUp = {
  id: 'p1', name: 'web', instanceId: 'box-1', repoUrl: 'https://github.com/acme/web', setupStatus: 'cloning', setupError: null, role: 'owner',
  workflows: [{ type: 'agent', provider: 'claude-chat' }], workstreams: [{ id: 'w1', name: 'main' }],
} as unknown as Project;

/** The history's answer while the chat isn't up (backend routes/chat.ts withWaiting). */
function notUpYet(held: Array<{ id: string; text: string }>) {
  return Object.assign(new Error('409'), {
    response: { status: 409, data: { error: 'The project is still being set up', code: 'setup', continuation: { takesSends: true, ...(held.length ? { held: held.map(m => ({ ...m, error: null, mine: true })) } : {}) } } },
  });
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function render(project: Project) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>);
  });
  await flush();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.send.mockReset();
  mocks.publish.mockReset();
  mocks.send.mockResolvedValue({ queued: true, held: true, position: 1 });
  mocks.models.mockReset();
  mocks.models.mockResolvedValue({ providers: {} });
  resetBackendChoicesForTests();
});
afterEach(() => { if (container?.isConnected) { act(() => root.unmount()); container.remove(); } });

describe('a new session whose first message waits on the orchestrator', () => {
  it('shows it held while the project is still set up, as starting, and sends nothing from this tab', async () => {
    mocks.history.mockRejectedValue(notUpYet([{ id: 'h1', text: 'fix the flaky test' }]));
    await render(settingUp);
    const pending = [...document.querySelectorAll('[data-held-id="h1"]')];
    expect(pending).toHaveLength(1);
    expect(pending[0].textContent).toContain('fix the flaky test');
    expect(pending[0].textContent).toContain('sent as soon as Claude is ready');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('hands what this browser queued to the orchestrator as soon as the history says a send is taken, once', async () => {
    // New session's hand-off failed (offline for a moment): the message waits in this browser's queue, at the effort picked there.
    writeQueued(localStorage, 'p1', 'fix the flaky test');
    localStorage.setItem('termag.chatEffort.p1|main', 'high');
    mocks.history.mockRejectedValue(notUpYet([]));
    await render(settingUp);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0].slice(0, 3)).toEqual(['p1', 'main', 'fix the flaky test']);
    expect(mocks.send.mock.calls[0][7]).toEqual({ holdUntilReady: true });
    // Before the history says what the chat offers, the pick goes; the server drops it for a chat that takes none (Bugbot, Devin on #1976).
    expect(mocks.send.mock.calls[0][5]).toBe('high');
    expect(readQueued(localStorage, 'p1')).toBeNull();
  });

  it('keeps showing what waits through a failed read that says nothing of it (Bugbot on #1976)', async () => {
    mocks.history.mockRejectedValueOnce(notUpYet([{ id: 'h1', text: 'fix the flaky test' }]));
    mocks.history.mockRejectedValue(Object.assign(new Error('502'), { response: { status: 502, data: { error: 'Bad gateway' } } }));
    await render(settingUp);
    expect(document.querySelectorAll('[data-held-id="h1"]')).toHaveLength(1);
    // Read again (a hand-off settled), and that read fails with nothing about the chat: what waits stays on screen.
    await act(async () => { window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: 'p1' })); });
    await flush();
    expect(mocks.history.mock.calls.length).toBeGreaterThan(1);
    expect(document.querySelectorAll('[data-held-id="h1"]')).toHaveLength(1);
  });
});

describe('a session whose project setup failed', () => {
  it('publishes Not running, not Working · setting up, so its sidebar row shows no spinner', async () => {
    // No repository to show a clone step for: cloneTile calls it 'setup failed'.
    const failed = { ...settingUp, repoUrl: null, setupStatus: 'failed', setupError: 'boom' } as unknown as Project;
    mocks.history.mockRejectedValue(notUpYet([]));
    await render(failed);
    const published = mocks.publish.mock.calls.map(c => c[1]).filter(Boolean);
    expect(published.length).toBeGreaterThan(0);
    expect(published.every(st => st.tone === 'off' && st.text.startsWith('Not running'))).toBe(true);
  });

  it('still publishes Working · setting up while the clone is under way', async () => {
    mocks.history.mockRejectedValue(notUpYet([]));
    await render(settingUp);
    expect(mocks.publish.mock.calls.map(c => c[1]).filter(Boolean).some(st => st.tone === 'setup')).toBe(true);
  });
});
